import { createHash } from "node:crypto";
import { inScope, terminalChoiceError, terminalFilter, type Terminals } from "@/lib/scope";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { AuditSnapshot } from "@/lib/audit-diff";
import { asSort, pageCount, type SortDir } from "@/lib/paging";
import { loadWindow, windowsOverlap } from "@/lib/schedule";
import { alertThresholds } from "@/lib/thresholds";
import { trailerFit, type TrailerFit } from "@/lib/trailer-fit";
import { complianceState, statusLabel, trailerBlocker } from "@/lib/trailer-clearance";
import { OWNERSHIPS, validateTrailer, type TrailerValues } from "@/lib/trailer-forms";
import { ymdOf } from "@/lib/fleet-forms";
import { trailerLabel } from "@/truelane/constants/trailerData";
import { trailerInScope, truckInScope } from "@/server/partners/fuel-scope";
import { cleanTerminalName, terminalNames } from "./terminal-list";
import { dwell } from "@/lib/telematics";
import { recordAudit } from "./audit";
import { num, numOrNull } from "./convert";
import { currentActor } from "./identity";
import { vinClashOnDesk } from "./fleet";
import { lockWorkspace, roomFor } from "./plan";
import { allowedFor } from "./scope";
import { inTerminal } from "./terminal-sql";
import { getThresholds } from "./thresholds";
import { currentWorkspaceId } from "./workspace";

/**
 * The trailer registry: add and change a trailer, archive it, hook it to a tractor, put it on a load. Every change is one transaction with its audit event, and the event
 * carries the trailer's id so its history is found by id. A trailer is a unit of its own (its number, plate, compliance dates and place) and a tractor pulls one at a time.
 */
export type SaveResult = { ok: true; id: string; changed: boolean } | { ok: false; errors?: Partial<Record<keyof TrailerValues, string>>; error?: string };
export type ActResult = { ok: true } | { ok: false; error: string };

const OPEN_LOAD = ["draft", "accepted", "in_progress"];
const ymd = ymdOf;
const yesNo = (b: boolean) => (b ? "yes" : "");
const isUnique = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

type TrailerRow = NonNullable<Awaited<ReturnType<typeof prisma.trailer.findFirst>>>;

/** A stored trailer as the form's own values, so "nothing changed" and the before/after of the audit are read the same way a save is. */
export function valuesOf(t: TrailerRow): TrailerValues {
  const n = (d: unknown) => (d == null ? "" : String(num(d as never)));
  return {
    number: t.number,
    type: t.type ?? "",
    year: t.year == null ? "" : String(t.year),
    plate: t.plate ?? "",
    plateState: t.plateState ?? "",
    vin: t.vin ?? "",
    ownership: t.ownership,
    lengthFt: n(t.lengthFt),
    widthIn: n(t.widthIn),
    tareLbs: t.tareLbs == null ? "" : String(t.tareLbs),
    maxPayloadLbs: t.maxPayloadLbs == null ? "" : String(t.maxPayloadLbs),
    axles: t.axles == null ? "" : String(t.axles),
    hasLiftgate: yesNo(t.hasLiftgate),
    hasETrack: yesNo(t.hasETrack),
    status: t.status,
    terminal: t.terminal ?? "",
    location: t.location ?? "",
    registrationExpiry: ymd(t.registrationExpiry),
    inspectionExpiry: ymd(t.inspectionExpiry),
    notes: t.notes ?? ""
  };
}

function snapshot(v: TrailerValues): AuditSnapshot {
  return {
    Number: v.number,
    Type: v.type ? trailerLabel(v.type) : null,
    Year: v.year || null,
    Plate: v.plate ? `${v.plate}${v.plateState ? ` (${v.plateState})` : ""}` : null,
    VIN: v.vin || null,
    Ownership: OWNERSHIPS.find((o) => o.key === v.ownership)?.label ?? v.ownership,
    "Length (ft)": v.lengthFt || null,
    "Width (in)": v.widthIn || null,
    "Empty weight (lb)": v.tareLbs || null,
    "Payload (lb)": v.maxPayloadLbs || null,
    Axles: v.axles || null,
    Liftgate: v.hasLiftgate === "yes" ? "Yes" : null,
    "E-track": v.hasETrack === "yes" ? "Yes" : null,
    Status: statusLabel(v.status),
    Terminal: v.terminal || null,
    Location: v.location || null,
    "Registration good through": v.registrationExpiry || null,
    "Inspection good through": v.inspectionExpiry || null,
    Notes: v.notes || null
  };
}

function dataOf(v: TrailerValues, n: { year: number | null; lengthFt: number | null; widthIn: number | null; tareLbs: number | null; maxPayloadLbs: number | null; axles: number | null; registrationExpiry: Date | null; inspectionExpiry: Date | null }) {
  return {
    number: v.number,
    type: v.type || null,
    year: n.year,
    plate: v.plate || null,
    plateState: v.plateState || null,
    vin: v.vin || null,
    ownership: v.ownership,
    lengthFt: n.lengthFt,
    widthIn: n.widthIn,
    tareLbs: n.tareLbs,
    maxPayloadLbs: n.maxPayloadLbs,
    axles: n.axles,
    hasLiftgate: v.hasLiftgate === "yes",
    hasETrack: v.hasETrack === "yes",
    status: v.status,
    terminal: v.terminal || null,
    location: v.location || null,
    registrationExpiry: n.registrationExpiry,
    inspectionExpiry: n.inspectionExpiry,
    notes: v.notes || null
  };
}

const NUMBER_TAKEN = { number: "A trailer with that number is already in service." };
export const TRAILER_CHANGED_SINCE_OPENED = "This trailer changed since you opened it. Your typing is kept: reopen to see the new values.";

const fingerprintOf = (v: Record<string, string>) => createHash("sha256").update(JSON.stringify(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))).digest("hex").slice(0, 24);

/** What the trailer form opened with, over the form's fields only (hooks/dwell/position writes never trip a false conflict). */
export function trailerFormFingerprint(t: TrailerRow): string {
  return fingerprintOf({ ...valuesOf(t) });
}

export async function lockTrailer(tx: Prisma.TransactionClient, workspaceId: string, id: string): Promise<void> {
  await tx.$queryRaw`select id from trailers where id = ${id} and workspace_id = ${workspaceId} for update`;
}

async function trailerNumberTaken(tx: Prisma.TransactionClient, workspaceId: string, number: string, exceptId: string | null): Promise<boolean> {
  return (await tx.trailer.count({ where: { workspaceId, archivedAt: null, number: { equals: number, mode: "insensitive" }, ...(exceptId ? { id: { not: exceptId } } : {}) } })) > 0;
}

/**
 * Trailers plan 1.2 (Q1 = A): the terminals a trailer may be put in by this person: the active list, held to their limit. `limited` says the form offers no "None" (a trailer with no terminal is
 * outside every limit, so they would lose it).
 */
export async function trailerTerminalChoices(workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<{ names: string[]; limited: boolean }> {
  const al = await allowedFor(workspaceId, allowed);
  const names = await terminalNames(workspaceId);
  return { names: names.filter((n) => inScope(al, n)), limited: al != null };
}

export async function saveTrailer(raw: Record<string, unknown>, id: string | null, now = new Date(), workspaceId = currentWorkspaceId(), opts: { allowed?: Terminals } = {}): Promise<SaveResult> {
  const check = validateTrailer(raw);
  if (!check.ok) return { ok: false, errors: check.errors };
  const openedAs = typeof raw.fingerprint === "string" && raw.fingerprint ? raw.fingerprint : null;
  const v = check.value;
  const al = await allowedFor(workspaceId, opts.allowed);
  const prevMeta = id == null ? null : await prisma.trailer.findFirst({ where: { id, workspaceId, ...trailerInScope(al) }, select: { terminal: true } });
  if (id != null && !prevMeta) return { ok: false, error: "That trailer does not exist." };
  const typedTerminal = cleanTerminalName(v.terminal);
  if (typedTerminal) {
    const listed = await prisma.terminal.findFirst({ where: { workspaceId, archivedAt: null, name: { equals: typedTerminal, mode: "insensitive" } }, select: { name: true } });
    if (listed) v.terminal = listed.name;
    else if (prevMeta?.terminal && prevMeta.terminal.toLowerCase() === typedTerminal.toLowerCase()) v.terminal = prevMeta.terminal;
    else return { ok: false, errors: { terminal: "That terminal is not on the list. An admin adds terminals in Settings." } };
  } else v.terminal = "";
  const outside = terminalChoiceError(al, v.terminal);
  if (outside) return { ok: false, errors: { terminal: outside } };
  const data = dataOf(v, check.numbers);
  const after = snapshot(v);
  try {
    if (id == null) {
      return await prisma.$transaction(async (tx): Promise<SaveResult> => {
        // A plan holds twice as many trailers as trucks; the count and number check run under the workspace lock so two adds cannot race.
        await lockWorkspace(tx, workspaceId);
        const room = await roomFor("trailer", 1, workspaceId, tx);
        if (!room.ok) return { ok: false, error: room.message };
        if (await trailerNumberTaken(tx, workspaceId, v.number, null)) return { ok: false, errors: NUMBER_TAKEN };
        const vinTaken = await vinClashOnDesk(tx, workspaceId, v.vin, al, {});
        if (vinTaken) return { ok: false, errors: { vin: vinTaken } };
        const t = await tx.trailer.create({ data: { workspaceId, ...data } });
        await recordAudit({ entity: "trailer", entityId: t.id, action: "trailer_added", summary: `${v.number} added as a trailer`, before: null, after, at: now, workspaceId }, tx);
        return { ok: true, id: t.id, changed: true };
      });
    }
    return await prisma.$transaction(async (tx): Promise<SaveResult> => {
      await lockWorkspace(tx, workspaceId);
      await lockTrailer(tx, workspaceId, id);
      const prev = await tx.trailer.findFirst({ where: { id, workspaceId, ...trailerInScope(al) } });
      if (!prev) return { ok: false, error: "That trailer does not exist." };
      if (openedAs && openedAs !== trailerFormFingerprint(prev)) return { ok: false, error: TRAILER_CHANGED_SINCE_OPENED };
      if (await trailerNumberTaken(tx, workspaceId, v.number, id)) return { ok: false, errors: NUMBER_TAKEN };
      const vinTaken = await vinClashOnDesk(tx, workspaceId, v.vin, al, { trailerId: id });
      if (vinTaken) return { ok: false, errors: { vin: vinTaken } };
      const before = snapshot(valuesOf(prev));
      const moved = Object.keys(after).filter((k) => String(before[k] ?? "") !== String(after[k] ?? ""));
      if (moved.length === 0) return { ok: true, id, changed: false };
      await tx.trailer.update({ where: { id }, data });
      await recordAudit({ entity: "trailer", entityId: id, action: "trailer_changed", summary: `${v.number}: changed ${moved.join(", ").toLowerCase()}`, before, after, at: now, workspaceId }, tx);
      return { ok: true, id, changed: true };
    });
  } catch (e) {
    if (isUnique(e)) return { ok: false, errors: NUMBER_TAKEN };
    throw e;
  }
}

/** Archive a trailer (out of new work, history kept) or restore it. One on an open load cannot be archived; archiving ends any running stay and unhooks it (Q3 = A). */
export async function setTrailerArchived(id: string, archived: boolean, now = new Date(), workspaceId = currentWorkspaceId(), opts: { allowed?: Terminals } = {}): Promise<ActResult> {
  const al = await allowedFor(workspaceId, opts.allowed);
  try {
    return await prisma.$transaction(async (tx): Promise<ActResult> => {
      await lockWorkspace(tx, workspaceId);
      await lockTrailer(tx, workspaceId, id);
      const t = await tx.trailer.findFirst({
        where: { id, workspaceId, ...trailerInScope(al) },
        include: { currentVehicle: { select: { id: true, name: true, lastLat: true, lastLng: true, lastLocatedAt: true } }, loads: { where: { deletedAt: null, status: { in: OPEN_LOAD } }, select: { loadNumber: true } } }
      });
      if (!t) return { ok: false, error: "That trailer does not exist." };
      if (archived) {
        if (t.archivedAt) return { ok: true };
        if (t.loads.length > 0) return { ok: false, error: `${t.number} is on ${t.loads.map((l) => l.loadNumber ?? "a load").join(", ")}. Take it off first.` };
        const hadDwell = t.dwellWaived || t.dwellRateOverride != null || t.dwellDaysOverride != null;
        const dropCoords = t.currentVehicleId && t.currentVehicle?.lastLat != null && t.currentVehicle?.lastLng != null ? { lastLat: t.currentVehicle.lastLat, lastLng: t.currentVehicle.lastLng, lastLocatedAt: t.currentVehicle.lastLocatedAt } : {};
        await tx.trailer.update({
          where: { id },
          data: { archivedAt: now, currentVehicleId: null, unhookedAt: null, dwellRateOverride: null, dwellDaysOverride: null, dwellWaived: false, dwellOverrideNote: null, dwellOverrideBy: null, dwellOverrideAt: null, ...dropCoords }
        });
        if (t.currentVehicleId) {
          await tx.trailerMove.create({ data: { workspaceId, trailerId: id, vehicleId: t.currentVehicleId, kind: "dropped", at: now, lat: t.currentVehicle?.lastLat ?? null, lng: t.currentVehicle?.lastLng ?? null, byName: currentActor() } });
          await recordAudit({ entity: "trailer", entityId: id, action: "trailer_unhooked", summary: `${t.number} unhooked from ${t.currentVehicle?.name ?? "its tractor"} when archived`, before: { Tractor: t.currentVehicle?.name ?? null }, after: { Tractor: null }, at: now, workspaceId }, tx);
        }
        if (hadDwell) {
          await recordAudit(
            {
              entity: "trailer",
              entityId: id,
              action: "dwell_reset",
              summary: `${t.number}: dwell figure cleared when archived`,
              before: { Rate: t.dwellRateOverride == null ? null : String(t.dwellRateOverride), Days: t.dwellDaysOverride == null ? null : String(t.dwellDaysOverride), Waived: t.dwellWaived ? "Yes" : "No", ...(t.unhookedAt ? { "Stay began": t.unhookedAt.toISOString() } : {}) },
              after: null,
              at: now,
              workspaceId
            },
            tx
          );
        }
        await recordAudit(
          { entity: "trailer", entityId: id, action: "trailer_archived", summary: `${t.number} archived${t.currentVehicle ? `; unhooked from ${t.currentVehicle.name}` : ""}`, before: { Status: "In service" }, after: { Status: "Archived" }, at: now, workspaceId },
          tx
        );
        return { ok: true };
      }
      if (!t.archivedAt) return { ok: true };
      if (await trailerNumberTaken(tx, workspaceId, t.number, id)) return { ok: false, error: `Another trailer numbered ${t.number} is in service.` };
      const room = await roomFor("trailer", 1, workspaceId, tx);
      if (!room.ok) return { ok: false, error: room.message };
      await tx.trailer.update({ where: { id }, data: { archivedAt: null, unhookedAt: null } });
      await recordAudit({ entity: "trailer", entityId: id, action: "trailer_restored", summary: `${t.number} restored`, before: { Status: "Archived" }, after: { Status: "In service" }, at: now, workspaceId }, tx);
      return { ok: true };
    });
  } catch (e) {
    if (isUnique(e)) return { ok: false, error: `Another trailer numbered that number is in service.` };
    throw e;
  }
}

/** Hook a trailer to a tractor, or (with no tractor) unhook it. A tractor pulls one trailer at a time; direct re-hook is refused (Q2 = A). */
export async function hookTrailer(id: string, vehicleId: string | null, now = new Date(), workspaceId = currentWorkspaceId(), opts: { allowed?: Terminals } = {}): Promise<ActResult> {
  const al = await allowedFor(workspaceId, opts.allowed);
  try {
    return await prisma.$transaction(async (tx): Promise<ActResult> => {
      await lockWorkspace(tx, workspaceId);
      if (vehicleId != null) await tx.$queryRaw`select id from vehicles where id = ${vehicleId} and workspace_id = ${workspaceId} for share`;
      await lockTrailer(tx, workspaceId, id);
      const t = await tx.trailer.findFirst({
        where: { id, workspaceId, archivedAt: null, ...trailerInScope(al) },
        include: { currentVehicle: { select: { id: true, name: true, terminal: true, lastLat: true, lastLng: true, lastLocatedAt: true } } }
      });
      if (!t) return { ok: false, error: "That trailer is not available." };
      if (vehicleId == null) {
        if (!t.currentVehicleId) return { ok: true };
        const tractor = t.currentVehicle;
        const where = tractor?.lastLat != null && tractor.lastLng != null ? { lastLat: tractor.lastLat, lastLng: tractor.lastLng, lastLocatedAt: tractor.lastLocatedAt } : {};
        const hadDwell = t.dwellWaived || t.dwellRateOverride != null || t.dwellDaysOverride != null;
        await tx.trailer.update({
          where: { id },
          data: { currentVehicleId: null, unhookedAt: now, dwellRateOverride: null, dwellDaysOverride: null, dwellWaived: false, dwellOverrideNote: null, dwellOverrideBy: null, dwellOverrideAt: null, ...where }
        });
        await tx.trailerMove.create({ data: { workspaceId, trailerId: id, vehicleId: t.currentVehicleId, kind: "dropped", at: now, lat: tractor?.lastLat ?? null, lng: tractor?.lastLng ?? null, byName: currentActor() } });
        if (hadDwell) {
          await recordAudit(
            {
              entity: "trailer",
              entityId: id,
              action: "dwell_reset",
              summary: `${t.number}: dwell figure cleared when unhooked`,
              before: { Rate: t.dwellRateOverride == null ? null : String(t.dwellRateOverride), Days: t.dwellDaysOverride == null ? null : String(t.dwellDaysOverride), Waived: t.dwellWaived ? "Yes" : "No", ...(t.unhookedAt ? { "Stay began": t.unhookedAt.toISOString() } : {}) },
              after: null,
              at: now,
              workspaceId
            },
            tx
          );
        }
        await recordAudit({ entity: "trailer", entityId: id, action: "trailer_unhooked", summary: `${t.number} unhooked from ${tractor?.name ?? "its tractor"}`, before: { Tractor: tractor?.name ?? null }, after: { Tractor: null }, at: now, workspaceId }, tx);
        return { ok: true };
      }
      const truck = await tx.vehicle.findFirst({ where: { id: vehicleId, workspaceId, archivedAt: null, ...truckInScope(al) }, select: { id: true, name: true, lastLat: true, lastLng: true, lastLocatedAt: true } });
      if (!truck) return { ok: false, error: "That tractor is not available." };
      if (t.currentVehicleId === truck.id) return { ok: true };
      if (t.currentVehicleId && t.currentVehicleId !== truck.id) {
        const curLabel = t.currentVehicle?.name && inScope(al, t.currentVehicle.terminal) ? t.currentVehicle.name : "another tractor";
        return { ok: false, error: `${t.number} is hooked to ${curLabel}. Unhook it first.` };
      }
      const other = await tx.trailer.findFirst({ where: { workspaceId, archivedAt: null, currentVehicleId: truck.id, id: { not: id } }, select: { number: true, terminal: true } });
      if (other) {
        const label = inScope(al, other.terminal) ? other.number : "another trailer";
        return { ok: false, error: `${truck.name ?? "That tractor"} already pulls ${label}. Unhook it first.` };
      }
      const where = truck.lastLat != null && truck.lastLng != null ? { lastLat: truck.lastLat, lastLng: truck.lastLng, lastLocatedAt: truck.lastLocatedAt } : {};
      const hadDwellFigure = t.dwellWaived || t.dwellRateOverride != null || t.dwellDaysOverride != null;
      await tx.trailerMove.create({ data: { workspaceId, trailerId: id, vehicleId: truck.id, kind: "hooked", at: now, lat: truck.lastLat ?? null, lng: truck.lastLng ?? null, byName: currentActor() } });
      await tx.trailer.update({ where: { id }, data: { currentVehicleId: truck.id, hookedAt: now, unhookedAt: null, dwellRateOverride: null, dwellDaysOverride: null, dwellWaived: false, dwellOverrideNote: null, dwellOverrideBy: null, dwellOverrideAt: null, ...where } });
      if (hadDwellFigure) {
        await recordAudit(
          {
            entity: "trailer",
            entityId: id,
            action: "dwell_reset",
            summary: `${t.number}: dwell figure cleared when hooked to ${truck.name ?? "a tractor"}`,
            before: { Rate: t.dwellRateOverride == null ? null : String(t.dwellRateOverride), Days: t.dwellDaysOverride == null ? null : String(t.dwellDaysOverride), Waived: t.dwellWaived ? "Yes" : "No", ...(t.unhookedAt ? { "Stay began": t.unhookedAt.toISOString() } : {}) },
            after: null,
            at: now,
            workspaceId
          },
          tx
        );
      }
      await recordAudit({ entity: "trailer", entityId: id, action: "trailer_hooked", summary: `${t.number} hooked to ${truck.name ?? "a tractor"}`, before: { Tractor: null }, after: { Tractor: truck.name ?? null }, at: now, workspaceId }, tx);
      return { ok: true };
    });
  } catch (e) {
    if (isUnique(e)) return { ok: false, error: `That tractor already pulls a trailer. Unhook it first.` };
    throw e;
  }
}

export type AssignTrailerResult = { ok: true; warnings: string[] } | { ok: false; error: string };

/**
 * Put a trailer on a load, or (with no trailer) take it off. The trailer must be able to take the load (trailer-fit.ts: the kind, the weight, the length, its state and
 * its dates) and must not already be on another open load at the same time. A load with no kind of trailer typed takes the trailer's kind.
 */
export async function assignTrailerToLoad(loadId: string, trailerId: string | null, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<AssignTrailerResult> {
  const scope = await allowedFor(workspaceId, allowed);
  const soon = trailerId == null ? 0 : alertThresholds(await getThresholds(workspaceId)).clearanceDays;
  return prisma.$transaction(async (tx) => {
    await lockWorkspace(tx, workspaceId);
    const load = await tx.load.findFirst({ where: { id: loadId, workspaceId, deletedAt: null, status: { in: OPEN_LOAD }, ...inTerminal(scope) }, include: { stops: true, trailer: { select: { id: true, number: true } } } });
    if (!load) return { ok: false, error: "That load is not open." };
    if (trailerId == null) {
      if (!load.trailerId) return { ok: true, warnings: [] };
      const was = load.trailer?.number ?? "the trailer";
      const out = await tx.load.updateMany({ where: { id: loadId, workspaceId, deletedAt: null, status: { in: OPEN_LOAD }, trailerId: load.trailerId, ...inTerminal(scope) }, data: { trailerId: null, updatedAt: now } });
      if (out.count !== 1) return { ok: false, error: "That load changed while you were taking the trailer off. Reload it." };
      await recordAudit({ entity: "trailer", entityId: load.trailerId, action: "trailer_assigned", loadId, loadNumber: load.loadNumber, summary: `${was} taken off ${load.loadNumber ?? "a load"}`, before: { Trailer: was }, after: { Trailer: null }, at: now, workspaceId }, tx);
      return { ok: true, warnings: [] };
    }
    const trailer = await tx.trailer.findFirst({ where: { id: trailerId, workspaceId, archivedAt: null, ...(scope != null ? { terminal: terminalFilter(scope) } : {}) } });
    if (!trailer) return { ok: false, error: "That trailer is not available." };
    if (load.trailerId === trailer.id) return { ok: true, warnings: [] };
    const fit: TrailerFit = trailerFit(
      { trailerType: load.trailerType, weightLbs: load.weightLbs, lengthFt: numOrNull(load.lengthFt), minTrailerYear: load.minTrailerYear, vehicleId: load.vehicleId },
      { number: trailer.number, type: trailer.type, year: trailer.year, maxPayloadLbs: trailer.maxPayloadLbs, lengthFt: numOrNull(trailer.lengthFt), currentVehicleId: trailer.currentVehicleId, status: trailer.status, registrationExpiry: trailer.registrationExpiry, inspectionExpiry: trailer.inspectionExpiry },
      now,
      soon
    );
    if (fit.blocker) return { ok: false, error: fit.blocker };
    const window = loadWindow(load.stops);
    if (window) {
      const others = await tx.load.findMany({ where: { workspaceId, trailerId: trailer.id, id: { not: loadId }, deletedAt: null, status: { in: OPEN_LOAD } }, select: { loadNumber: true, stops: { select: { timeWindowEarliest: true, timeWindowLatest: true } } } });
      for (const o of others) {
        const w = loadWindow(o.stops);
        if (w && windowsOverlap(window, w)) return { ok: false, error: `${trailer.number} is already on ${o.loadNumber ?? "another load"} at that time.` };
      }
    }
    const out = await tx.load.updateMany({
      where: { id: loadId, workspaceId, deletedAt: null, status: { in: OPEN_LOAD }, trailerId: load.trailerId, ...inTerminal(scope) },
      data: { trailerId: trailer.id, updatedAt: now, ...(load.trailerType ? {} : trailer.type ? { trailerType: trailer.type } : {}) }
    });
    if (out.count !== 1) return { ok: false, error: "That load changed while you were updating its trailer. Reload it." };
    await recordAudit({ entity: "trailer", entityId: trailer.id, action: "trailer_assigned", loadId, loadNumber: load.loadNumber, summary: `${trailer.number} put on ${load.loadNumber ?? "a load"}`, before: { Trailer: load.trailer?.number ?? null }, after: { Trailer: trailer.number }, at: now, workspaceId }, tx);
    return { ok: true, warnings: fit.warnings };
  });
}

// ── Reading ────────────────────────────────────────────────────────────────────────────────────

export const TRAILER_PAGE_SIZE = 50;
export const TRAILER_SORTS = ["number", "type", "year", "length", "status", "terminal", "sitting", "registration", "inspection"] as const;
export type TrailerSort = (typeof TRAILER_SORTS)[number];
export const COMPLIANCE_FILTERS = ["lapsed", "soon", "ok"] as const;
export const SITTING_FILTERS = ["over", "hooked", "loaded", "dropped"] as const;
export type SittingFilter = (typeof SITTING_FILTERS)[number];

/** In-service dropped trailers sitting past the company's free time with no open load (waived trailers included). */
export function pastFreeTimeWhere(now: Date, freeHours: number): Prisma.TrailerWhereInput {
  const cutoff = new Date(now.getTime() - freeHours * 3_600_000);
  return {
    archivedAt: null,
    currentVehicleId: null,
    unhookedAt: { lt: cutoff },
    loads: { none: { deletedAt: null, status: { in: OPEN_LOAD } } }
  };
}

function sittingWhere(kind: string | undefined, now: Date, freeHours: number): Prisma.TrailerWhereInput {
  switch (kind) {
    case "over": return pastFreeTimeWhere(now, freeHours);
    case "hooked": return { archivedAt: null, currentVehicleId: { not: null } };
    case "loaded": return { archivedAt: null, loads: { some: { deletedAt: null, status: { in: OPEN_LOAD } } } };
    case "dropped": return { archivedAt: null, currentVehicleId: null, unhookedAt: { not: null } };
    default: return {};
  }
}

const order = (key: TrailerSort, dir: SortDir): Prisma.TrailerOrderByWithRelationInput[] => {
  const nulls = "last" as const;
  switch (key) {
    case "type": return [{ type: { sort: dir, nulls } }];
    case "year": return [{ year: { sort: dir, nulls } }];
    case "length": return [{ lengthFt: { sort: dir, nulls } }];
    case "status": return [{ status: dir }];
    case "terminal": return [{ terminal: { sort: dir, nulls } }];
    case "sitting": return [{ unhookedAt: { sort: dir, nulls } }, { number: "asc" }];
    case "registration": return [{ registrationExpiry: { sort: dir, nulls } }];
    case "inspection": return [{ inspectionExpiry: { sort: dir, nulls } }];
    default: return [{ number: dir }];
  }
};

export type TrailerPageQuery = { q?: string; sort?: string; page?: number; pageSize?: number; terminal?: Terminals; type?: string; status?: string; ownership?: string; compliance?: string; sitting?: string; archived?: boolean; /** Only these trailers (the ones inside a radius search). */ onlyIds?: string[] };

/** The compliance filter as a where clause: lapsed is a date in the past, soon a date within the window, ok neither. */
function complianceWhere(kind: string | undefined, now: Date, days: number): Prisma.TrailerWhereInput {
  const soonBy = new Date(now.getTime() + days * 86_400_000);
  const lapsed: Prisma.TrailerWhereInput = { OR: [{ registrationExpiry: { lt: now } }, { inspectionExpiry: { lt: now } }] };
  const soon: Prisma.TrailerWhereInput = { OR: [{ registrationExpiry: { gte: now, lte: soonBy } }, { inspectionExpiry: { gte: now, lte: soonBy } }] };
  if (kind === "lapsed") return lapsed;
  if (kind === "soon") return { AND: [{ NOT: lapsed }, soon] };
  if (kind === "ok") return { AND: [{ NOT: lapsed }, { NOT: soon }] };
  return {};
}

const terms = (q: string) => q.split(/\s+/).filter(Boolean).slice(0, 6);
const has = (field: "number" | "plate" | "vin", t: string) => ({ [field]: { contains: t, mode: "insensitive" as const } });

export async function listTrailersPage(query: TrailerPageQuery = {}, now = new Date(), workspaceId = currentWorkspaceId()) {
  const sort = asSort(query.sort, TRAILER_SORTS, { key: "number", dir: "asc" });
  const pageSize = query.pageSize ?? TRAILER_PAGE_SIZE;
  const q = query.q?.trim() ?? "";
  const company = await getThresholds(workspaceId);
  const days = alertThresholds(company).clearanceDays;
  const where: Prisma.TrailerWhereInput = {
    workspaceId,
    archivedAt: query.archived ? { not: null } : null,
    ...(query.onlyIds ? { id: { in: query.onlyIds } } : {}),
    ...(query.terminal != null ? { terminal: terminalFilter(query.terminal) } : {}),
    ...(query.type ? { type: query.type } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.ownership ? { ownership: query.ownership } : {}),
    ...(q ? { AND: terms(q).map((t) => ({ OR: [has("number", t), has("plate", t), has("vin", t)] })) } : {}),
    ...(query.compliance ? { AND: [complianceWhere(query.compliance, now, days)] } : {}),
    ...(query.sitting ? { AND: [sittingWhere(query.sitting, now, company.dwellFreeHours)] } : {})
  };
  const total = await prisma.trailer.count({ where });
  const pages = pageCount(total, pageSize);
  const page = Math.min(Math.max(1, query.page ?? 1), pages);
  const trailers = await prisma.trailer.findMany({
    where,
    include: { currentVehicle: { select: { id: true, name: true } }, loads: { where: { deletedAt: null, status: { in: OPEN_LOAD } }, select: { id: true, loadNumber: true }, take: 2 } },
    orderBy: [...order(sort.key, sort.dir), { id: "asc" }],
    skip: (page - 1) * pageSize,
    take: pageSize
  });
  const rows = trailers.map((t) => ({
    id: t.id,
    number: t.number,
    type: t.type,
    year: t.year,
    vin: t.vin,
    lengthFt: numOrNull(t.lengthFt),
    unhookedAt: t.unhookedAt,
    plate: t.plate,
    plateState: t.plateState,
    ownership: t.ownership,
    status: t.status,
    terminal: t.terminal,
    location: t.location,
    hookedTo: t.currentVehicle?.name ?? null,
    onLoads: t.loads,
    registrationExpiry: t.registrationExpiry,
    inspectionExpiry: t.inspectionExpiry,
    compliance: complianceState(t, now, days),
    blocker: trailerBlocker(t, now),
    archived: t.archivedAt != null,
    // How long it has sat since it was dropped and what that owes: the company's terms, unless a person typed a figure for this stay (which always wins).
    dwell: t.currentVehicleId ? null : dwell(t.unhookedAt, now.getTime(), { freeHours: company.dwellFreeHours, perDay: company.dwellPerDayRate }, t.loads.length > 0, { ratePerDay: numOrNull(t.dwellRateOverride), billableDays: numOrNull(t.dwellDaysOverride), waived: t.dwellWaived }),
    dwellTyped: { rate: numOrNull(t.dwellRateOverride), days: numOrNull(t.dwellDaysOverride), waived: t.dwellWaived, by: t.dwellOverrideBy, note: t.dwellOverrideNote }
  }));
  return { rows, total, page, pages, pageSize, sort, q, dwellTerms: { freeHours: company.dwellFreeHours, perDay: company.dwellPerDayRate } };
}

export type TrailerFleetStats = {
  inService: number;
  hooked: number;
  hookedPct: number;
  onLoad: number;
  onLoadPct: number;
  dropped: number;
  pastFree: number;
  waivedPastFree: number;
  tractors: number;
  trailersPerTractor: number | null;
};

/** Live utilization counts for the /trailers strip in the caller's current terminal scope. */
export async function trailerFleetStats(workspaceId = currentWorkspaceId(), terminal?: Terminals, now = new Date()): Promise<TrailerFleetStats> {
  const al = await allowedFor(workspaceId, terminal);
  const company = await getThresholds(workspaceId);
  const term = al != null ? { terminal: terminalFilter(al) } : {};
  const base: Prisma.TrailerWhereInput = { workspaceId, archivedAt: null, ...term };
  const pastWhere = pastFreeTimeWhere(now, company.dwellFreeHours);
  const [inService, hooked, onLoad, dropped, pastFree, waivedPastFree, tractors] = await Promise.all([
    prisma.trailer.count({ where: base }),
    prisma.trailer.count({ where: { ...base, currentVehicleId: { not: null } } }),
    prisma.trailer.count({ where: { ...base, loads: { some: { deletedAt: null, status: { in: OPEN_LOAD } } } } }),
    prisma.trailer.count({ where: { ...base, currentVehicleId: null, unhookedAt: { not: null } } }),
    prisma.trailer.count({ where: { ...base, ...pastWhere } }),
    prisma.trailer.count({ where: { ...base, ...pastWhere, dwellWaived: true } }),
    prisma.vehicle.count({ where: { workspaceId, archivedAt: null, ...term } })
  ]);
  const pct = (part: number) => (inService > 0 ? new Prisma.Decimal(part).div(inService).times(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber() : 0);
  return {
    inService,
    hooked,
    hookedPct: pct(hooked),
    onLoad,
    onLoadPct: pct(onLoad),
    dropped,
    pastFree,
    waivedPastFree,
    tractors,
    trailersPerTractor: tractors > 0 ? new Prisma.Decimal(inService).div(tractors).toDecimalPlaces(1, Prisma.Decimal.ROUND_HALF_UP).toNumber() : null
  };
}

export async function getTrailerDetail(id: string, workspaceId = currentWorkspaceId(), allowed?: Terminals) {
  const al = await allowedFor(workspaceId, allowed);
  const t = await prisma.trailer.findFirst({
    where: { id, workspaceId, ...trailerInScope(al) },
    include: { currentVehicle: { select: { id: true, name: true } }, loads: { where: { deletedAt: null, status: { in: OPEN_LOAD } }, orderBy: { scheduledDate: "asc" }, select: { id: true, loadNumber: true, status: true, scheduledDate: true, originAddress: true, destinationAddress: true } } }
  });
  return t ? { ...t, fingerprint: trailerFormFingerprint(t) } : null;
}

/** Trailers that could take a kind of load now: in service, available, with no date lapsed and not on an open load. For the Quote's "trailers available". */
export async function countTrailersAvailable(trailerType: string | null, terminal: Terminals, now = new Date(), workspaceId = currentWorkspaceId()): Promise<number> {
  return prisma.trailer.count({
    where: {
      workspaceId,
      archivedAt: null,
      status: "available",
      ...(trailerType ? { type: trailerType } : {}),
      ...(terminal != null ? { terminal: terminalFilter(terminal) } : {}),
      AND: [{ OR: [{ registrationExpiry: null }, { registrationExpiry: { gte: now } }] }, { OR: [{ inspectionExpiry: null }, { inspectionExpiry: { gte: now } }] }],
      loads: { none: { deletedAt: null, status: { in: OPEN_LOAD } } }
    }
  });
}
