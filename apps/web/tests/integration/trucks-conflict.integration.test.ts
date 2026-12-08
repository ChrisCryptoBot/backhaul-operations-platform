import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { assignDriver } from "@/server/tl/dispatch";
import { COST_PROFILE_CHANGED_SINCE_OPENED, TRUCK_CHANGED_SINCE_OPENED, costProfileFingerprint, saveCostProfile, saveTruck, setTruckArchived, truckFormFingerprint } from "@/server/tl/fleet";
import { commitImport } from "@/server/tl/import";
import { importEldFleet } from "@/server/partners/eld-import";
import { saveKeysAndConnect } from "@/server/partners/setup";
import { syncEld } from "@/server/partners/eld";
import { currentWorkspaceId } from "@/server/tl/workspace";

/**
 * Trucks plan Phase 2: two people on one truck. A save from a form opened before someone else's save is refused with the typing kept; the first two saves of a cost profile cannot both
 * create; an archive and an assignment at the same moment never leave an open load on an archived truck; one name is one truck in service; two ELD imports add the fleet once.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/trucks-conflict.integration.test.ts
 * Works in the default workspace with its own trucks, drivers and loads (named "TKC "), plus a workspace of its own for the ELD import; removes them afterwards.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const TAG = "TKC ";
const NOW = new Date("2026-12-07T18:00:00Z");
const ELD_WS = "tkc-eld";
const ENV_KEYS = ["DESK_CREDENTIAL_KEY", "DESK_AUTH", "DESK_PARTNER_SANDBOX", "MOTIVE_API_KEY", "MOTIVE_WEBHOOK_SECRET"];
const PROFILE = { monthlyInsurance: "800", monthlyAuthority: "100", monthlyPhoneSubscriptions: "60", monthlyLoanPayment: "0", estimatedMonthlyMiles: "7000", maintenanceReservePerMile: "0.15", tireReservePerMile: "0.04", lastFuelPricePerGallon: "3.9", driverHourlyTarget: "25", archetype: "solo_owner" };

describe.skipIf(!run)("Trucks plan Phase 2: conflicts and races", () => {
  const ws = currentWorkspaceId();
  const saved: Record<string, string | undefined> = {};
  const realFetch = globalThis.fetch;
  const form = (name: string, over: Record<string, unknown> = {}) => ({ name: `${TAG}${name}`, type: "box_truck", mpg: "10", fuelType: "diesel", ...over });
  const truck = async (name: string, data: Record<string, unknown> = {}) => (await prisma.vehicle.create({ data: { workspaceId: ws, name: `${TAG}${name}`, type: "box_truck", mpg: 10, fuelType: "diesel", ...data } as never })).id;

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.DESK_CREDENTIAL_KEY = randomBytes(32).toString("base64");
    globalThis.fetch = (() => {
      throw new Error("the desk tried to reach the network");
    }) as unknown as typeof fetch;
    await prisma.workspace.deleteMany({ where: { id: ELD_WS } });
    await prisma.workspace.create({ data: { id: ELD_WS, name: ELD_WS, plan: "enterprise" } });
    await prisma.terminal.deleteMany({ where: { workspaceId: ws, name: { in: ["TKC Dal", "TKC Hou"] } } });
    for (const name of ["TKC Dal", "TKC Hou"]) {
      await prisma.terminal.create({ data: { workspaceId: ws, name } });
    }
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    for (const k of ENV_KEYS) (saved[k] == null ? delete process.env[k] : (process.env[k] = saved[k]));
    const trucks = (await prisma.vehicle.findMany({ where: { workspaceId: ws, name: { startsWith: TAG } }, select: { id: true } })).map((v) => v.id);
    const drivers = (await prisma.driver.findMany({ where: { workspaceId: ws, name: { startsWith: TAG } }, select: { id: true } })).map((d) => d.id);
    const loads = (await prisma.load.findMany({ where: { workspaceId: ws, loadNumber: { startsWith: "TKC-" } }, select: { id: true } })).map((l) => l.id);
    await prisma.bridgeOutbox.deleteMany({ where: { loadId: { in: loads } } });
    await prisma.assignmentEvent.deleteMany({ where: { loadId: { in: loads } } });
    await prisma.assignment.deleteMany({ where: { loadId: { in: loads } } });
    await prisma.auditEvent.deleteMany({ where: { workspaceId: ws, OR: [{ entityId: { in: [...trucks, ...drivers] } }, { loadId: { in: loads } }, { summary: { contains: TAG } }, { summary: { contains: "tkc.csv" } }] } });
    await prisma.load.deleteMany({ where: { id: { in: loads } } });
    await prisma.driver.deleteMany({ where: { id: { in: drivers } } });
    await prisma.trailer.deleteMany({ where: { workspaceId: ws, number: { startsWith: TAG } } });
    await prisma.costProfile.deleteMany({ where: { vehicleId: { in: trucks } } });
    await prisma.vehicle.deleteMany({ where: { id: { in: trucks } } });
    await prisma.terminal.deleteMany({ where: { workspaceId: ws, name: { startsWith: "TKC " } } });
    await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: ELD_WS } });
    await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspaceId: ELD_WS } }, { driver: { workspaceId: ELD_WS } }] } });
    await prisma.workspace.deleteMany({ where: { id: ELD_WS } });
  });

  test("2.1 two saves of a truck from one opening: the second is refused, and nothing of it is written", async () => {
    const id = await truck("Twin");
    const opened = truckFormFingerprint(await prisma.vehicle.findUniqueOrThrow({ where: { id } }));
    expect(await saveTruck(form("Twin", { mpg: "9", fingerprint: opened }), id, NOW, { allowed: null })).toMatchObject({ ok: true, changed: true });
    expect(await saveTruck(form("Twin", { mpg: "11", fingerprint: opened }), id, NOW, { allowed: null })).toEqual({ ok: false, error: TRUCK_CHANGED_SINCE_OPENED });
    expect(Number((await prisma.vehicle.findUniqueOrThrow({ where: { id } })).mpg)).toBe(9);
    // Reopened: it saves.
    const again = truckFormFingerprint(await prisma.vehicle.findUniqueOrThrow({ where: { id } }));
    expect(await saveTruck(form("Twin", { mpg: "11", fingerprint: again }), id, NOW, { allowed: null })).toMatchObject({ ok: true, changed: true });
  });

  test("2.1 an ELD sync between opening and saving is not a conflict: position, hours and idle are not the form's", async () => {
    const id = await truck("Synced");
    const opened = truckFormFingerprint(await prisma.vehicle.findUniqueOrThrow({ where: { id } }));
    await prisma.vehicle.update({ where: { id }, data: { lastLat: 32.7767, lastLng: -96.797, lastLocatedAt: NOW, vin: null } as never });
    expect(await saveTruck(form("Synced", { mpg: "8", fingerprint: opened }), id, NOW, { allowed: null })).toMatchObject({ ok: true, changed: true });
  });

  test("2.2 two cost-profile saves from one opening: the second is refused and the floor is the first's", async () => {
    const id = await truck("Costs");
    expect(await saveCostProfile(id, PROFILE, NOW, { allowed: null })).toMatchObject({ ok: true });
    const opened = costProfileFingerprint((await prisma.costProfile.findUniqueOrThrow({ where: { vehicleId: id } })) as never);
    const first = await saveCostProfile(id, { ...PROFILE, estimatedMonthlyMiles: "7000", monthlyInsurance: "900", fingerprint: opened }, NOW, { allowed: null });
    expect(first).toMatchObject({ ok: true, changed: true });
    expect(await saveCostProfile(id, { ...PROFILE, estimatedMonthlyMiles: "9000", fingerprint: opened }, NOW, { allowed: null })).toEqual({ ok: false, error: COST_PROFILE_CHANGED_SINCE_OPENED });
    const p = await prisma.costProfile.findUniqueOrThrow({ where: { vehicleId: id } });
    expect(Number(p.estimatedMonthlyMiles)).toBe(7000);
    expect(Number(p.monthlyInsurance)).toBe(900);
  });

  test("2.2 two first saves on a new truck at once: one creates, the other is refused, no unique-key error", async () => {
    const id = await truck("Fresh");
    const both = await Promise.all([saveCostProfile(id, { ...PROFILE, fingerprint: "none" }, NOW, { allowed: null }), saveCostProfile(id, { ...PROFILE, estimatedMonthlyMiles: "9000", fingerprint: "none" }, NOW, { allowed: null })]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.filter((r) => !r.ok)).toEqual([{ ok: false, error: COST_PROFILE_CHANGED_SINCE_OPENED }]);
    expect(await prisma.costProfile.count({ where: { vehicleId: id } })).toBe(1);
    // With no fingerprint (a script), both go through in turn: the second reads the first's row and updates it.
    const id2 = await truck("Fresh two");
    const plain = await Promise.all([saveCostProfile(id2, PROFILE, NOW, { allowed: null }), saveCostProfile(id2, { ...PROFILE, estimatedMonthlyMiles: "9000" }, NOW, { allowed: null })]);
    expect(plain.every((r) => r.ok)).toBe(true);
    expect(await prisma.costProfile.count({ where: { vehicleId: id2 } })).toBe(1);
  });

  test("2.3 an archive racing an assignment never leaves an open load on an archived truck", async () => {
    for (let i = 0; i < 4; i++) {
      const tid = await truck(`Race ${i}`);
      const d = await prisma.driver.create({ data: { workspaceId: ws, name: `${TAG}Driver ${i}`, cdlExpiry: new Date("2031-01-31"), medicalCardExpiry: new Date("2031-01-31"), assignedVehicleId: tid } });
      const l = await prisma.load.create({ data: { workspaceId: ws, loadNumber: `TKC-${i}`, status: "accepted", quotedRevenue: 900, loadedMiles: 200, scheduledDate: NOW } });
      await Promise.allSettled([assignDriver({ loadId: l.id, driverId: d.id, pay: { kind: "cpm", rate: 0.6 }, overrideReason: "race test", allowed: null, seesPay: true }, NOW, ws), setTruckArchived(tid, true, NOW, { allowed: null })]);
      const [t, load] = await Promise.all([prisma.vehicle.findUniqueOrThrow({ where: { id: tid } }), prisma.load.findUniqueOrThrow({ where: { id: l.id } })]);
      expect(t.archivedAt != null && load.vehicleId === tid).toBe(false);
    }
  });

  test("2.3 a restore that would make two trucks of one name in service is refused", async () => {
    const old = await truck("Same", { archivedAt: NOW, active: false });
    await truck("Same");
    expect(await setTruckArchived(old, false, NOW, { allowed: null })).toMatchObject({ ok: false, error: expect.stringContaining("Another truck in service is named") });
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: old } })).archivedAt).not.toBeNull();
  });

  test("2.4 two adds of one name at once, and two files of one name at once: one truck", async () => {
    const adds = await Promise.all([saveTruck(form("Dup add"), null, NOW, { allowed: null }), saveTruck(form("dup ADD"), null, NOW, { allowed: null })]);
    expect(adds.filter((r) => r.ok)).toHaveLength(1);
    expect(adds.find((r) => !r.ok)).toMatchObject({ errors: { name: "A truck with that name already exists." } });
    const file = `Name,Type\n${TAG}Dup file,box_truck\n`;
    const files = await Promise.all([commitImport("trucks", file, "tkc.csv", NOW, ws, { allowed: null }), commitImport("trucks", file, "tkc.csv", NOW, ws, { allowed: null })]);
    expect(files.filter((r) => r.ok)).toHaveLength(1);
    expect(await prisma.vehicle.count({ where: { workspaceId: ws, archivedAt: null, name: { equals: `${TAG}Dup file`, mode: "insensitive" } } })).toBe(1);
  });

  test("2.5 two ELD imports at once add the company's fleet once", async () => {
    expect(await saveKeysAndConnect("motive", { MOTIVE_API_KEY: "sandbox_motive_key_0101" }, NOW, ELD_WS)).toMatchObject({ ok: true, sandbox: true, connected: true });
    const both = await Promise.all([importEldFleet(NOW, ELD_WS), importEldFleet(NOW, ELD_WS)]);
    expect(both.every((r) => r.ok)).toBe(true);
    const trucks = await prisma.vehicle.findMany({ where: { workspaceId: ELD_WS }, select: { eldVehicleId: true } });
    expect(new Set(trucks.map((t) => t.eldVehicleId)).size).toBe(trucks.length);
    const added = both.reduce((n, r) => n + (r.ok ? r.trucks : 0), 0);
    expect(added).toBe(trucks.length);
    const rows = await prisma.auditEvent.findMany({ where: { workspaceId: ELD_WS, action: "eld_fleet_imported" } });
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0]!.after)).toContain("Trucks added");
  });

  test("4.1 a sync never puts a VIN on a second truck: it is left off and counted", async () => {
    const trucks = await prisma.vehicle.findMany({ where: { workspaceId: ELD_WS, vin: { not: null } }, orderBy: { name: "asc" }, take: 2 });
    expect(trucks).toHaveLength(2);
    const [a, b] = trucks as [(typeof trucks)[number], (typeof trucks)[number]];
    // The desk typed a's VIN on a hand-made truck (archived), and a lost its own: the ELD will offer a's VIN back to a.
    await prisma.vehicle.create({ data: { workspaceId: ELD_WS, name: "TKC hand-made", vin: a.vin!.toLowerCase(), archivedAt: NOW, active: false } });
    await prisma.vehicle.update({ where: { id: a.id }, data: { vin: null } });
    expect(await syncEld(NOW, ELD_WS)).toMatchObject({ ok: true });
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: a.id } })).vin).toBeNull();
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: b.id } })).vin).toBe(b.vin);
    // Every sync here is written at the test's clock, so the rows are told apart by what they say.
    const rows = await prisma.auditEvent.findMany({ where: { workspaceId: ELD_WS, action: "hos_synced" } });
    expect(rows.filter((r) => (r.after as Record<string, string> | null)?.["VIN left off (already on another truck)"] === "1")).toHaveLength(1);
  });

  test("2.8 refusing to archive a truck that still pulls an in-service trailer, without naming an out-of-scope trailer", async () => {
    const tid = await truck("Puller", { terminal: "TKC Dal" });
    await prisma.trailer.create({ data: { workspaceId: ws, number: `${TAG}HouTr`, terminal: "TKC Hou", currentVehicleId: tid } });
    const scoped = await setTruckArchived(tid, true, NOW, { allowed: ["TKC Dal"] });
    expect(scoped).toEqual({ ok: false, error: `${TAG}Puller still pulls a trailer. Unhook it first.` });
    const full = await setTruckArchived(tid, true, NOW, { allowed: null });
    expect(full).toEqual({ ok: false, error: `${TAG}Puller still pulls ${TAG}HouTr. Unhook it first.` });
    expect((await prisma.vehicle.findUniqueOrThrow({ where: { id: tid } })).archivedAt).toBeNull();
  });

  test("4.2 Q7: a truck cannot take a VIN held by an archived or in-service trailer, scope-privately", async () => {
    const vin = "3AKJHHDR7MSMN9012";
    await prisma.trailer.create({ data: { workspaceId: ws, number: `${TAG}HouVinTr`, terminal: "TKC Hou", vin, archivedAt: NOW } });
    const dalErr = await saveTruck(form("DalCrossVin", { terminal: "TKC Dal", vin }), null, NOW, { allowed: ["TKC Dal"] });
    expect(dalErr).toEqual({ ok: false, errors: { vin: "That VIN is already on another trailer on this desk." } });
    expect(JSON.stringify(dalErr)).not.toContain("HouVinTr");
    const adminErr = await saveTruck(form("AdmCrossVin", { terminal: "TKC Dal", vin }), null, NOW, { allowed: null });
    expect(adminErr).toEqual({ ok: false, errors: { vin: `That VIN is already on ${TAG}HouVinTr, which is archived. Restore it instead of adding it again.` } });
  });
});
