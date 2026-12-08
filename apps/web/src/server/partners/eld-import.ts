import { prisma } from "@/lib/db";
import { normalizeVin } from "@/lib/fleet-forms";
import { recordAudit } from "@/server/tl/audit";
import { allocateDriverCodes } from "@/server/tl/driver-codes";
import { lockWorkspace, roomFor, unitUse } from "@/server/tl/plan";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { callPartner, providerName } from "./call";
import { syncEld } from "./eld";

/**
 * One-click onboarding: when a fleet's ELD is connected, read everything the company has (its vehicles and the people who drive them) and add what the desk does not have yet as trucks and
 * drivers, then read where they are so the radar lights up at once. Nothing the desk already has is touched, and a person's typed figure is never overwritten: a truck or driver is matched by
 * the ELD's id, else its VIN, else its name, and a match is left alone. The plan's limits hold (it imports as many as fit and says how many it left out). Idempotent: a second run adds nothing.
 */
export type ImportEldResult =
  | { ok: true; provider: string; trucks: number; drivers: number; skippedTrucks: number; skippedDrivers: number; /** Units the ELD listed twice, left out (Trucks plan 2.5). */ duplicates: number; onMap: number }
  | { ok: false; error: string; code?: string };

const room = (u: { limit: number | null; used: number }, want: number) => (u.limit == null ? want : Math.max(0, Math.min(want, u.limit - u.used)));
const key = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase() || null;
/** A VIN as stored: no spaces, upper case; null when there is none. */
export const normVin = (v: string | null | undefined): string | null => normalizeVin(v) || null;

/** The roster with each unit once: an item is dropped when any of its keys (taken in order) was already seen. */
export function uniqueBy<T>(items: readonly T[], keys: Array<(t: T) => string | null | undefined>): { kept: T[]; dropped: number } {
  const seen = keys.map(() => new Set<string>());
  const kept: T[] = [];
  for (const it of items) {
    const ks = keys.map((k) => k(it) ?? null);
    if (ks.some((k, i) => k != null && seen[i]!.has(k))) continue;
    ks.forEach((k, i) => k != null && seen[i]!.add(k));
    kept.push(it);
  }
  return { kept, dropped: items.length - kept.length };
}

export async function importEldFleet(now = new Date(), workspaceId = currentWorkspaceId()): Promise<ImportEldResult> {
  const { provider, result } = await callPartner("eld", null, { vehicles: [], discover: true }, workspaceId);
  if (!result.ok) return { ok: false, error: result.message ?? "The ELD could not be reached.", code: result.code };
  const roster = result.data.roster;
  if (!roster) return { ok: false, error: `${providerName(provider)} did not list its fleet.` };

  // Trucks plan 2.5: the roster is de-duplicated first (an ELD can list one unit twice): a vehicle by its ELD id, then its VIN, then its number; a person by their ELD id, then their name.
  const { kept: vehicles, dropped: dupTrucks } = uniqueBy(roster.vehicles, [(v) => v.eldVehicleId, (v) => normVin(v.vin), (v) => key(v.number)]);
  const { kept: drivers, dropped: dupDrivers } = uniqueBy(roster.drivers, [(d) => d.eldDriverId, (d) => key(d.name)]);

  const name = providerName(provider);
  const counts = await prisma.$transaction(
    async (tx) => {
      // What the desk has, and the plan's counts, are read under the workspace lock (Trucks plan 2.5): two imports at once cannot both add the same fleet.
      await lockWorkspace(tx, workspaceId);
      const [trucks, people, truckUse, driverUse] = await Promise.all([
        tx.vehicle.findMany({ where: { workspaceId }, select: { id: true, name: true, eldVehicleId: true, vin: true } }),
        tx.driver.findMany({ where: { workspaceId }, select: { id: true, name: true, eldDriverId: true } }),
        unitUse("truck", workspaceId, tx),
        unitUse("driver", workspaceId, tx)
      ]);
      const haveTruck = (v: (typeof vehicles)[number]) => trucks.some((t) => (t.eldVehicleId != null && t.eldVehicleId === v.eldVehicleId) || (t.vin != null && normVin(v.vin) != null && normVin(t.vin) === normVin(v.vin)) || (t.name != null && key(t.name) === key(v.number)));
      const haveDriver = (d: (typeof drivers)[number]) => people.some((p) => (p.eldDriverId != null && p.eldDriverId === d.eldDriverId) || key(p.name) === key(d.name));
      const newTrucks = vehicles.filter((v) => !haveTruck(v));
      const newDrivers = drivers.filter((d) => !haveDriver(d));
      // As many as the plan has room for, then the authoritative check for exactly that many, under the lock, before anything is created.
      let takeTrucks = newTrucks.slice(0, room(truckUse, newTrucks.length));
      if (takeTrucks.length > 0 && !(await roomFor("truck", takeTrucks.length, workspaceId, tx)).ok) takeTrucks = [];
      let takeDrivers = newDrivers.slice(0, room(driverUse, newDrivers.length));
      if (takeDrivers.length > 0 && !(await roomFor("driver", takeDrivers.length, workspaceId, tx)).ok) takeDrivers = [];

      const made = new Map<string, string>(); // the company's vehicle id -> the desk truck
      const created: Array<{ id: string; name: string }> = [];
      for (const v of takeTrucks) {
        // A unit whose VIN any truck on the desk holds (archived ones too) matched above and is not here, so the VIN stored is never a second copy.
        const t = await tx.vehicle.create({ data: { workspaceId, name: v.number, make: v.make, model: v.model, year: v.year, vin: normVin(v.vin), eldProvider: provider, eldVehicleId: v.eldVehicleId } });
        made.set(v.eldVehicleId, t.id);
        created.push({ id: t.id, name: v.number });
      }
      const deskTruckOf = (eldId: string | null | undefined) => (eldId == null ? null : (made.get(eldId) ?? trucks.find((t) => t.eldVehicleId === eldId)?.id ?? null));

      const codes = await allocateDriverCodes(tx, workspaceId, takeDrivers.map((d) => d.name));
      for (const [i, d] of takeDrivers.entries()) {
        await tx.driver.create({
          data: { workspaceId, name: d.name, code: codes[i]!, licenseNumber: d.licenseNumber, eldDriverId: d.eldDriverId, assignedVehicleId: deskTruckOf(d.eldVehicleId), hosDriveMinutes: d.driveMinutes, hosShiftMinutes: d.shiftMinutes, hosCycleMinutes: d.cycleMinutes, hosSyncedAt: now }
        });
      }
      const dupes = dupTrucks + dupDrivers;
      if (takeTrucks.length > 0 || takeDrivers.length > 0) {
        // Q7: one summary row, with the trucks it made by id and name.
        await recordAudit(
          {
            entity: "fleet",
            action: "eld_fleet_imported",
            summary: `Imported ${takeTrucks.length} ${takeTrucks.length === 1 ? "truck" : "trucks"} and ${takeDrivers.length} ${takeDrivers.length === 1 ? "driver" : "drivers"} from ${name}`,
            before: null,
            after: {
              Trucks: String(takeTrucks.length),
              Drivers: String(takeDrivers.length),
              "Left out (plan limit)": String(newTrucks.length - takeTrucks.length + (newDrivers.length - takeDrivers.length)),
              ...(dupes > 0 ? { "Left out (listed twice)": String(dupes) } : {}),
              ...(created.length > 0 ? { "Trucks added": created.map((t) => `${t.name} (${t.id})`).join(", ") } : {})
            },
            at: now,
            workspaceId
          },
          tx
        );
      }
      return { trucks: takeTrucks.length, drivers: takeDrivers.length, skippedTrucks: newTrucks.length - takeTrucks.length, skippedDrivers: newDrivers.length - takeDrivers.length, duplicates: dupes };
    },
    { timeout: 60_000 }
  );

  // Where they are, at once, so the radar has something to show the moment the key is entered.
  const read = await syncEld(now, workspaceId);
  const onMap = read.ok ? await prisma.vehicle.count({ where: { workspaceId, archivedAt: null, eldProvider: provider, lastLat: { not: null } } }) : 0;
  return { ok: true, provider, ...counts, onMap };
}
