import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { UnitKind } from "@/lib/plans";
import { IMPORT_MAX_ROWS, checkDriverRows, checkTrailerRows, checkTruckRows, driverKey, parseCsv, type ImportCheck, type ImportKind, type ProblemRow, type TrailerImport, type TruckImport, type DriverImport } from "@/lib/import-csv";
import { saveTruckHomeCoordinates } from "@/server/geo/persist";
import { recordAudit } from "./audit";
import { allDeskVins } from "./fleet";
import { lockWorkspace, roomFor, unitUse } from "./plan";
import { currentWorkspaceId } from "./workspace";
import { allocateDriverCodes } from "./driver-codes";
import { cleanTerminalName, terminalNames } from "./terminal-list";
import { allowedFor } from "./scope";
import { truckInScope } from "@/server/partners/fuel-scope";
import { inScope, termList, type Terminals } from "@/lib/scope";

/**
 * Bulk import of trucks and drivers. The file is read and checked here, on the server, every time: the preview a person sees and the import that follows both run
 * the same check against the database as it is then, so a preview that was true a minute ago cannot write a duplicate. Rows that pass are written 500 at a time
 * inside one transaction with ONE audit event (`import_completed`), not one per row; rows that do not are left out and reported. Nothing is geocoded here: a
 * truck's home base is located afterwards, a few at a time (`locateHomeBases`).
 */
export const IMPORT_CHUNK = 500;

const UNIT_OF = { trucks: "truck", drivers: "driver", trailers: "trailer" } as const satisfies Record<ImportKind, UnitKind>;

type Read = { ok: false; error: string } | { ok: true; table: string[][]; trucks?: ImportCheck<TruckImport>; drivers?: ImportCheck<DriverImport & { truckId: string }>; trailers?: ImportCheck<TrailerImport> };

/** `canSetPayrollId`: whether the person importing may set payroll ids (payout, Payroll plan Phase 2); a row carrying one from anyone else is refused, not silently dropped. */
export type ImportOpts = { canSetPayrollId?: boolean; /** Stands in for the request's terminal limit in tests. */ allowed?: Terminals };

async function read(kind: ImportKind, text: string, workspaceId: string, opts: ImportOpts = {}): Promise<Read> {
  const table = parseCsv(text);
  if (table.length === 0 || (table[0] ?? []).every((c) => c.trim() === "")) return { ok: false, error: "That file is empty. It needs a header row and one row per line." };
  if (kind === "trucks") {
    const [inService, listed, al, vins] = await Promise.all([
      prisma.vehicle.findMany({ where: { workspaceId, archivedAt: null }, select: { name: true } }),
      terminalNames(workspaceId),
      allowedFor(workspaceId, opts.allowed),
      allDeskVins(workspaceId)
    ]);
    // Trucks plan Q1 and 1.2: a row names a terminal on the list, and one of the person's own when they are limited.
    return { ok: true, table, trucks: checkTruckRows(table, new Set(inService.map((v) => (v.name ?? "").replace(/\s+/g, " ").trim().toLowerCase())), new Set(listed.map((n) => n.toLowerCase())), { terminals: termList(al) }, vins) };
  }
  if (kind === "trailers") {
    const [inService, listed, al, vins] = await Promise.all([
      prisma.trailer.findMany({ where: { workspaceId, archivedAt: null }, select: { number: true } }),
      terminalNames(workspaceId),
      allowedFor(workspaceId, opts.allowed),
      allDeskVins(workspaceId)
    ]);
    // Trailers plan Q1, 1.2 and 4.2 (Q7): terminals from list + scope, and VINs checked across both trucks and trailers.
    return { ok: true, table, trailers: checkTrailerRows(table, new Set(inService.map((t) => t.number.toLowerCase())), new Set(listed.map((n) => n.toLowerCase())), { terminals: termList(al) }, vins) };
  }
  const [trucks, drivers, listed, al] = await Promise.all([
    prisma.vehicle.findMany({ where: { workspaceId, archivedAt: null }, select: { id: true, name: true, terminal: true } }),
    prisma.driver.findMany({ where: { workspaceId }, select: { name: true, phone: true, payrollEmployeeId: true } }),
    terminalNames(workspaceId),
    allowedFor(workspaceId, opts.allowed)
  ]);
  // Drivers plan 3.1: a truck is named only among those the person may hand out (theirs, or based nowhere); every driver is still read, so a duplicate is caught wherever it is.
  const inReach = (t: { terminal: string | null }) => !t.terminal || inScope(al, t.terminal);
  const byName = new Map(trucks.filter((t) => t.name && inReach(t)).map((t) => [t.name!.toLowerCase(), t.id]));
  const trucksElsewhere = new Set(trucks.filter((t) => t.name && !inReach(t)).map((t) => t.name!.toLowerCase()));
  return { ok: true, table, drivers: checkDriverRows(table, byName, new Set(drivers.map((d) => driverKey(d.name, d.phone ?? ""))), new Set(listed.map((n) => n.toLowerCase())), { canSet: opts.canSetPayrollId === true, existingIds: new Set(drivers.flatMap((d) => (d.payrollEmployeeId ? [d.payrollEmployeeId] : []))) }, { terminals: termList(al), trucksElsewhere }) };
}

export type ImportPreview =
  | { ok: false; error: string }
  | {
      ok: true;
      kind: ImportKind;
      /** Rows with something in them. */
      total: number;
      /** Rows that will be imported. */
      ready: number;
      problemCount: number;
      problems: ProblemRow[];
      /** The file's own header cells, for the problem file. */
      fileHeader: string[];
      /** What the plan holds of this kind, what is in service, and whether the rows that will be imported would take it past the limit. */
      room: { used: number; limit: number | null; over: boolean; message: string | null };
      matched: Array<{ column: string; field: string }>;
      unknown: string[];
    };

const NOT_USABLE = (check: ImportCheck<unknown>): string | null =>
  check.tooMany ? `That file has more than ${IMPORT_MAX_ROWS.toLocaleString("en-US")} rows. Split it and load the parts one at a time.` : check.header.missing.length > 0 ? `The file needs a ${check.header.missing.join(" and ")} column.` : null;

export async function previewImport(kind: ImportKind, text: string, workspaceId = currentWorkspaceId(), opts: ImportOpts = {}): Promise<ImportPreview> {
  const r = await read(kind, text, workspaceId, opts);
  if (!r.ok) return r;
  const check = (r.trucks ?? r.drivers ?? r.trailers)!;
  const refused = NOT_USABLE(check);
  if (refused) return { ok: false, error: refused };
  const [use, room] = await Promise.all([unitUse(UNIT_OF[kind], workspaceId), roomFor(UNIT_OF[kind], check.good.length, workspaceId)]);
  return { ok: true, kind, total: check.total, ready: check.good.length, problemCount: check.problemCount, problems: check.problems, fileHeader: r.table[0] ?? [], room: { used: use.used, limit: use.limit, over: !room.ok, message: room.ok ? null : room.message }, matched: check.header.matched, unknown: check.header.unknown };
}

export type ImportResult = { ok: true; created: number; skipped: number; kind: ImportKind } | { ok: false; error: string };

/**
 * Trucks plan 2.4 (Q3 = A) and 4.1: a file's truck names (in service) and VINs (on any truck, archived ones too), read again inside the writing transaction after lockWorkspace, so a truck
 * added (or another file loaded) since the preview cannot give two trucks one name or one VIN. The refusal, or null.
 */
async function vinsTakenInTx(tx: Prisma.TransactionClient, workspaceId: string, rawVins: readonly string[]): Promise<boolean> {
  const vins = rawVins.filter(Boolean);
  if (vins.length === 0) return false;
  const [vCount, tCount] = await Promise.all([
    tx.vehicle.count({ where: { workspaceId, vin: { in: vins, mode: "insensitive" } } }),
    tx.trailer.count({ where: { workspaceId, vin: { in: vins, mode: "insensitive" } } })
  ]);
  return vCount + tCount > 0;
}

async function truckRowsTaken(tx: Prisma.TransactionClient, workspaceId: string, rows: ReadonlyArray<{ name: string; vin: string }>): Promise<string | null> {
  const key = (n: string | null) => (n ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const wanted = new Map(rows.map((v) => [key(v.name), v.name] as const));
  const taken = (await tx.vehicle.findMany({ where: { workspaceId, archivedAt: null }, select: { name: true } })).flatMap((v) => wanted.get(key(v.name)) ?? []);
  if (taken.length > 0) return `${taken.slice(0, 3).join(", ")}${taken.length > 3 ? ` and ${taken.length - 3} more` : ""} ${taken.length === 1 ? "was" : "were"} added while this file was loading. Load it again to see which rows are left out.`;
  if (await vinsTakenInTx(tx, workspaceId, rows.map((v) => v.vin))) return "A VIN in this file was put on another unit while it was loading. Load it again to see which rows are left out.";
  return null;
}

/** Trailers plan 2.7 & 4.2: re-check in-service trailer numbers and workspace-wide VINs inside the locked import transaction so concurrent adds/imports cannot race. */
async function trailerRowsTaken(tx: Prisma.TransactionClient, workspaceId: string, rows: ReadonlyArray<{ number: string; vin: string }>): Promise<string | null> {
  const key = (n: string) => n.replace(/\s+/g, " ").trim().toLowerCase();
  const wanted = new Map(rows.map((t) => [key(t.number), t.number] as const));
  const taken = (await tx.trailer.findMany({ where: { workspaceId, archivedAt: null }, select: { number: true } })).flatMap((t) => wanted.get(key(t.number)) ?? []);
  if (taken.length > 0) return `${taken.slice(0, 3).join(", ")}${taken.length > 3 ? ` and ${taken.length - 3} more` : ""} ${taken.length === 1 ? "was" : "were"} added while this file was loading. Load it again to see which rows are left out.`;
  if (await vinsTakenInTx(tx, workspaceId, rows.map((t) => t.vin))) return "A VIN in this file was put on another unit while it was loading. Load it again to see which rows are left out.";
  return null;
}

const truckInsertRow = (workspaceId: string, termOf: (t: string | null | undefined) => string | null, { values: v, mpg, specs }: TruckImport) => ({
  workspaceId, name: v.name, type: v.type || null, mpg, fuelType: v.fuelType || null, homeBaseAddress: v.homeBaseAddress || null, terminal: termOf(v.terminal), make: v.make || null, model: v.model || null, year: specs.year, payloadLbs: specs.payloadLbs, maxLengthFt: specs.maxLengthFt, maxWidthFt: specs.maxWidthFt, maxHeightIn: specs.maxHeightIn, tankCapacityGallons: specs.tankGallons, hasLiftgate: v.hasLiftgate === "yes", hasRamp: v.hasRamp === "yes", hasPalletJack: v.hasPalletJack === "yes", vin: v.vin || null
});

const trailerInsertRow = (workspaceId: string, termOf: (t: string | null | undefined) => string | null, { values: v, numbers: n }: TrailerImport) => ({
  id: randomUUID(), workspaceId, number: v.number, type: v.type || null, year: n.year, plate: v.plate || null, plateState: v.plateState || null, vin: v.vin || null, ownership: v.ownership, lengthFt: n.lengthFt, widthIn: n.widthIn, tareLbs: n.tareLbs, maxPayloadLbs: n.maxPayloadLbs, axles: n.axles, hasLiftgate: v.hasLiftgate === "yes", hasETrack: v.hasETrack === "yes", status: v.status, terminal: termOf(v.terminal), location: v.location || null, registrationExpiry: n.registrationExpiry, inspectionExpiry: n.inspectionExpiry, notes: v.notes || null
});

const driverInsertRow = (workspaceId: string, termOf: (t: string | null | undefined) => string | null, code: string, d: DriverImport & { truckId: string }) => ({
  workspaceId, code, name: d.values.name, phone: d.values.phone || null, email: d.values.email || null, cdlClass: d.values.cdlClass || null, cdlExpiry: d.cdlExpiry, medicalCardExpiry: d.medicalCardExpiry, licenseNeed: d.values.licenseNeed || null, hiredOn: d.hiredOn, mvrReviewedOn: d.mvrReviewedOn, clearinghouseQueriedOn: d.clearinghouseQueriedOn, assignedVehicleId: d.truckId || null, defaultPayKind: d.values.payKind || null, defaultPayRate: d.payRate, terminal: termOf(d.values.terminal), payArrangement: d.values.payArrangement || null, payrollEmployeeId: d.payrollEmployeeId || null
});

export async function commitImport(kind: ImportKind, text: string, fileName: string, now = new Date(), workspaceId = currentWorkspaceId(), opts: ImportOpts = {}): Promise<ImportResult> {
  const r = await read(kind, text, workspaceId, opts);
  if (!r.ok) return r;
  const check = (r.trucks ?? r.drivers ?? r.trailers)!;
  const refused = NOT_USABLE(check);
  if (refused) return { ok: false, error: refused };
  if (check.good.length === 0) return { ok: false, error: "No row in that file can be imported. Fix the problems listed and load it again." };
  const skipped = check.problemCount;
  const file = fileName.trim().slice(0, 120) || `${kind}.csv`;
  const overLimit = await prisma.$transaction(
    async (tx) => {
      // A plan holds only so many trucks, and twice as many drivers and trailers: a file that would take the fleet past it is refused whole (nothing written), with the number it
      // would add. The count is taken with the workspace locked, in the transaction that writes.
      await lockWorkspace(tx, workspaceId);
      const room = await roomFor(UNIT_OF[kind], check.good.length, workspaceId, tx);
      if (!room.ok) return `${room.message} This file has ${check.good.length.toLocaleString("en-US")} to add.`;
      const raced = r.trucks
        ? await truckRowsTaken(tx, workspaceId, r.trucks.good.map(({ item }) => item.values))
        : r.trailers
          ? await trailerRowsTaken(tx, workspaceId, r.trailers.good.map(({ item }) => item.values))
          : null;
      if (raced) return raced;
      // Drivers plan 3.2, Trucks plan Q1 and Trailers plan Q1: a row names a terminal already on the list (checked above), so its spelling is read from the list; nothing is added for them.
      const canon = new Map((await terminalNames(workspaceId, tx)).map((n) => [n.toLowerCase(), n] as const));
      const termOf = (t: string | null | undefined) => canon.get(cleanTerminalName(t).toLowerCase()) ?? null;
      let addedTrailers: Array<{ id: string; number: string }> = [];
      if (r.trucks) {
        const rows = r.trucks.good.map(({ item }) => truckInsertRow(workspaceId, termOf, item));
        for (let i = 0; i < rows.length; i += IMPORT_CHUNK) await tx.vehicle.createMany({ data: rows.slice(i, i + IMPORT_CHUNK) });
      } else if (r.trailers) {
        const rows = r.trailers.good.map(({ item }) => trailerInsertRow(workspaceId, termOf, item));
        addedTrailers = rows.map((row) => ({ id: row.id, number: row.number }));
        for (let i = 0; i < rows.length; i += IMPORT_CHUNK) await tx.trailer.createMany({ data: rows.slice(i, i + IMPORT_CHUNK) });
      } else if (r.drivers) {
        const codes = await allocateDriverCodes(tx, workspaceId, r.drivers.good.map(({ item: d }) => d.values.name));
        const rows = r.drivers.good.map(({ item: d }, i) => driverInsertRow(workspaceId, termOf, codes[i]!, d));
        for (let i = 0; i < rows.length; i += IMPORT_CHUNK) await tx.driver.createMany({ data: rows.slice(i, i + IMPORT_CHUNK) });
      }
      const n = check.good.length;
      const noun = kind === "trucks" ? (n === 1 ? "truck" : "trucks") : kind === "trailers" ? (n === 1 ? "trailer" : "trailers") : n === 1 ? "driver" : "drivers";
      await recordAudit(
        {
          entity: "fleet",
          action: "import_completed",
          summary: `${n.toLocaleString("en-US")} ${noun} imported from ${file}${skipped > 0 ? `; ${skipped.toLocaleString("en-US")} ${skipped === 1 ? "row" : "rows"} left out` : ""}`,
          before: null,
          after: {
            File: file,
            "Rows read": String(check.total),
            Imported: String(n),
            "Left out": String(skipped),
            ...(addedTrailers.length > 0 ? { "Trailers added": addedTrailers.map((t) => `${t.number} (${t.id})`).join(", ") } : {})
          },
          at: now,
          workspaceId
        },
        tx
      );
      return null;
    },
    { timeout: 120_000, maxWait: 10_000 }
  );
  if (overLimit) return { ok: false, error: overLimit };
  return { ok: true, created: check.good.length, skipped, kind };
}

// ── Locating home bases, afterwards and a few at a time ───────────────────────────────────────

/** Trucks in service with a home base address and no point on the map yet, inside the person's terminals (Trucks plan 1.3; `allowed` stands in for the request's limit in tests). */
export const toLocate = async (workspaceId = currentWorkspaceId(), allowed?: Terminals) =>
  prisma.vehicle.count({ where: { workspaceId, archivedAt: null, homeBaseAddress: { not: null }, homeBaseLat: null, ...truckInScope(await allowedFor(workspaceId, allowed)) } });

export const LOCATE_BATCH = 25;
const LOCATE_PARALLEL = 5;

export type LocateResult = { tried: number; located: number; remaining: number; /** Hand back as `after` for the next batch; null when there is no more to try. */ next: string | null };

/**
 * Find the next few trucks' home bases (the permanent geocoder, at most five at a time, a batch of 25) and keep them. `after` is the id the last batch ended on, so
 * a base the map cannot find is tried once and the loop moves on instead of asking for it again forever. Each call is short; a screen calls it until `next` is null.
 */
export async function locateHomeBases(after: string | null, workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<LocateResult> {
  // Trucks plan 1.3: only the person's own trucks are looked up (and paid for); one outside their terminals is not theirs to locate.
  const al = await allowedFor(workspaceId, allowed);
  const batch = await prisma.vehicle.findMany({
    where: { workspaceId, archivedAt: null, homeBaseAddress: { not: null }, homeBaseLat: null, ...truckInScope(al), ...(after ? { id: { gt: after } } : {}) },
    select: { id: true },
    orderBy: { id: "asc" },
    take: LOCATE_BATCH
  });
  let located = 0;
  for (let i = 0; i < batch.length; i += LOCATE_PARALLEL) {
    const found = await Promise.all(batch.slice(i, i + LOCATE_PARALLEL).map((t) => saveTruckHomeCoordinates(t.id, workspaceId)));
    located += found.filter(Boolean).length;
  }
  return { tried: batch.length, located, remaining: await toLocate(workspaceId, al), next: batch.length === LOCATE_BATCH ? batch[batch.length - 1]!.id : null };
}
