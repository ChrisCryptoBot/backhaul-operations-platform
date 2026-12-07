import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { IMPORT_MAX_ROWS, parseCsv, type ProblemRow } from "@/lib/import-csv";
import { autoMap, checkLoadRows, cleanMap, importChannel, missingFields, paymentOf, STOP_TIME_FIELDS, type ColumnMap, type LoadCheck, type LoadFieldKey } from "@/lib/load-import";
import { recordAudit } from "./audit";
import { customersByName } from "./customers";
import { lockWorkspace } from "./plan";
import { currentWorkspaceId } from "./workspace";
import { workspaceTimezone } from "./zone";
import { ensureInvoiceRecords, voidImportedInvoices } from "./invoice-records";
import { inScope, type Terminals } from "@/lib/scope";
import { allowedFor } from "./scope";
import { inTerminal } from "./terminal-sql";

/**
 * Loading a carrier's finished loads from a file. The file is read and checked here, on the server, every time: the preview a person sees and the import that follows both run the same check against the
 * desk as it is then, so a preview that was true a minute ago cannot write a duplicate. The rows that pass are written 500 at a time inside one transaction, with the workspace locked and the duplicate
 * check made again under the lock (two clicks at once write once), and ONE audit event that names the batch. Every imported load carries `channel = "import:<batch>"`, so a batch can be found, counted
 * and taken away again. lib/load-import.ts says what a row means and what an imported load is (and is not).
 */
export const LOAD_IMPORT_CHUNK = 500;

export type LoadImportMap = Partial<Record<LoadFieldKey, number | null>>;

type Context = { table: string[][]; map: ColumnMap; check: LoadCheck };

/** The loads already on the desk with these numbers, by lower-cased number and then the customers that hold it ("" is a load with no customer). A deleted load and a saved quote are not loads. */
async function existingFor(numbers: string[], workspaceId: string, db: Pick<typeof prisma, "$queryRaw"> = prisma): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const unique = [...new Set(numbers.map((n) => n.toLowerCase()).filter((n) => n !== ""))];
  for (let i = 0; i < unique.length; i += 5_000) {
    const rows = await db.$queryRaw<Array<{ n: string; b: string }>>`
      select lower(load_number) as n, lower(coalesce(broker_name, '')) as b from loads
      where workspace_id = ${workspaceId} and deleted_at is null and status <> 'quote' and lower(load_number) = any(${unique.slice(i, i + 5_000)})`;
    for (const r of rows) out.set(r.n, (out.get(r.n) ?? new Set()).add(r.b));
  }
  return out;
}

/** Of these invoice numbers, the ones already on an invoice on the desk that is not void (a void invoice's number is free again: the unique index covers live ones only). Exact, as stored. */
async function takenNumbersFor(numbers: string[], workspaceId: string, db: Pick<typeof prisma, "invoice"> = prisma): Promise<Set<string>> {
  const unique = [...new Set(numbers.filter((n) => n !== ""))];
  const out = new Set<string>();
  for (let i = 0; i < unique.length; i += 5_000) {
    const rows = await db.invoice.findMany({ where: { workspaceId, number: { in: unique.slice(i, i + 5_000) }, status: { not: "void" } }, select: { number: true } });
    for (const r of rows) out.add(r.number);
  }
  return out;
}

/**
 * The number an imported invoice is kept under (Invoices review 2.5, Chris Q-2B): the file's own when it has one; else IMP- and the load number, so the record can be credited, paid and
 * found; else (that is already taken, on the desk or by another row of this file) IMP- and the load's id, which nothing else holds.
 */
export function importInvoiceNumber(d: { invoiceNumber: string | null; loadNumber: string }, loadId: string, taken: ReadonlySet<string>): string {
  if (d.invoiceNumber) return d.invoiceNumber;
  const mine = `IMP-${d.loadNumber}`;
  return taken.has(mine) ? `IMP-${loadId}` : mine;
}

async function read(text: string, mapping: LoadImportMap | null, workspaceId: string): Promise<{ ok: false; error: string } | ({ ok: true } & Context)> {
  const table = parseCsv(text);
  if (table.length === 0 || (table[0] ?? []).every((c) => c.trim() === "")) return { ok: false, error: "That file is empty. It needs a header row and one row per load." };
  const header = table[0]!;
  const map = mapping ? cleanMap(mapping, header.length) : autoMap(header);
  const noCheck: LoadCheck = { total: 0, good: [], problems: [], problemCount: 0, duplicates: 0, tooMany: false, summary: { revenue: 0, miles: 0, first: null, last: null, invoiced: 0, paid: 0, withTruck: 0, truckNames: 0, withWaits: 0, arrivalOnly: 0 } };
  if (missingFields(map).length > 0) return { ok: true, table, map, check: noCheck };
  const numberAt = map.loadNumber!;
  const invoiceAt = map.invoiceNumber;
  const [existing, trucks, zone, takenNumbers] = await Promise.all([
    existingFor(table.slice(1).map((r) => (r[numberAt] ?? "").trim()), workspaceId),
    prisma.vehicle.findMany({ where: { workspaceId, archivedAt: null }, select: { name: true } }),
    workspaceTimezone(workspaceId),
    invoiceAt == null ? Promise.resolve(new Set<string>()) : takenNumbersFor(table.slice(1).map((r) => (r[invoiceAt] ?? "").trim().replace(/\s+/g, " ")), workspaceId)
  ]);
  // The times in a file are the carrier's own wall clock, so they are read on the workspace's zone (stored on the workspace, never a cookie).
  const check = checkLoadRows(table, map, { existing, trucks: new Set(trucks.flatMap((t) => (t.name ? [t.name.toLowerCase()] : []))), zone, takenNumbers });
  return { ok: true, table, map, check };
}

/** What the screen shows before anything is written. Everything is plain data (no dates as objects). */
export type LoadImportPreview =
  | { ok: false; error: string }
  | {
      ok: true;
      fileHeader: string[];
      /** The first row of the file, to show beside each match. */
      firstRow: string[];
      /** The match in force: the desk's field and the file column it reads (an index into `fileHeader`), null when none. */
      map: Record<LoadFieldKey, number | null>;
      /** Required fields with no column: nothing can be checked until each has one. */
      missing: Array<{ key: LoadFieldKey; label: string }>;
      total: number;
      ready: number;
      duplicates: number;
      problemCount: number;
      problems: ProblemRow[];
      tooMany: boolean;
      /** The first few good rows as they will land, and what the good rows add up to. */
      sample: Array<{ line: number; loadNumber: string; customer: string | null; lane: string; delivered: string; miles: number; revenue: number; truck: string | null; billing: "paid" | "invoiced" | "not billed" }>;
      summary: { revenue: number; miles: number; first: string | null; last: string | null; invoiced: number; paid: number; notBilled: number; withTruck: number; truckNames: number; withWaits: number; arrivalOnly: number };
      /** Whether the match reads any stop-time column: when it does not, no load will carry a wait and detention cannot be checked on any of them. */
      readsStopTimes: boolean;
    };

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

export async function previewLoadImport(text: string, mapping: LoadImportMap | null = null, workspaceId = currentWorkspaceId()): Promise<LoadImportPreview> {
  const r = await read(text, mapping, workspaceId);
  if (!r.ok) return r;
  const c = r.check;
  if (c.tooMany) return { ok: false, error: `That file has more than ${IMPORT_MAX_ROWS.toLocaleString("en-US")} rows. Split it and load the parts one at a time.` };
  const missing = missingFields(r.map).map((f) => ({ key: f.key, label: f.label }));
  return {
    ok: true,
    fileHeader: r.table[0] ?? [],
    firstRow: r.table[1] ?? [],
    map: r.map,
    missing,
    total: c.total,
    ready: c.good.length,
    duplicates: c.duplicates,
    problemCount: c.problemCount,
    problems: c.problems,
    tooMany: false,
    sample: c.good.slice(0, 8).map(({ line, item }) => ({ line, loadNumber: item.loadNumber, customer: item.customer, lane: `${item.origin} to ${item.destination}`, delivered: day(item.completedAt)!, miles: item.loadedMiles, revenue: item.revenue + (item.fuelSurcharge ?? 0), truck: item.truck, billing: paymentOf(item).status ?? "not billed" })),
    summary: { revenue: c.summary.revenue, miles: c.summary.miles, first: day(c.summary.first), last: day(c.summary.last), invoiced: c.summary.invoiced, paid: c.summary.paid, notBilled: c.good.length - c.summary.invoiced, withTruck: c.summary.withTruck, truckNames: c.summary.truckNames, withWaits: c.summary.withWaits, arrivalOnly: c.summary.arrivalOnly },
    readsStopTimes: STOP_TIME_FIELDS.some((k) => r.map[k] != null)
  };
}

export type LoadImportResult = { ok: true; created: number; duplicates: number; skipped: number; batchId: string; withoutTruck: number } | { ok: false; error: string };

export async function commitLoadImport(text: string, mapping: LoadImportMap | null, fileName: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<LoadImportResult> {
  const r = await read(text, mapping, workspaceId);
  if (!r.ok) return r;
  if (missingFields(r.map).length > 0) return { ok: false, error: `Match a column to ${missingFields(r.map).map((f) => f.label).join(", ")} first.` };
  if (r.check.tooMany) return { ok: false, error: `That file has more than ${IMPORT_MAX_ROWS.toLocaleString("en-US")} rows. Split it and load the parts one at a time.` };
  if (r.check.good.length === 0) return { ok: false, error: r.check.duplicates > 0 ? (r.check.problemCount === 0 ? "Every load in that file is already on the desk." : "Every load in that file that could be read is already on the desk. The rows with problems are listed.") : "No row in that file can be imported. Fix the problems listed and load it again." };
  const file = fileName.trim().slice(0, 120) || "loads.csv";
  const batchId = randomUUID().replace(/-/g, "").slice(0, 16);
  const mark = importChannel(batchId);
  // A truck named in the file is matched only among the trucks this person works with: a member limited to some terminals does not put loads on another terminal's truck.
  const scope = await allowedFor(workspaceId, allowed);
  const trucks = (await prisma.vehicle.findMany({ where: { workspaceId, archivedAt: null }, select: { id: true, name: true, terminal: true } })).filter((t) => inScope(scope, t.terminal));
  const truckOf = new Map(trucks.flatMap((t) => (t.name ? [[t.name.toLowerCase(), t.id] as const] : [])));

  const out = await prisma.$transaction(
    async (tx) => {
      await lockWorkspace(tx, workspaceId);
      // Again under the lock: a second click (or another person's import) that landed first is seen now.
      const existing = await existingFor(r.check.good.map((g) => g.item.loadNumber), workspaceId, tx);
      const held = (n: string, customer: string | null) => {
        const h = existing.get(n.toLowerCase());
        return h != null && (h.has("") || customer == null || h.has(customer.toLowerCase()));
      };
      // The invoice numbers too (Invoices review 2.5): a file's own number taken since the preview leaves its row out with the other late arrivals; IMP- numbers step around one.
      const imp = r.check.good.filter((g) => !g.item.invoiceNumber && paymentOf(g.item).status != null).map((g) => `IMP-${g.item.loadNumber}`);
      const taken = await takenNumbersFor([...r.check.good.flatMap((g) => (g.item.invoiceNumber ? [g.item.invoiceNumber] : [])), ...imp], workspaceId, tx);
      const rows = r.check.good.filter((g) => !held(g.item.loadNumber, g.item.customer) && !(g.item.invoiceNumber && taken.has(g.item.invoiceNumber)));
      const raced = r.check.good.length - rows.length;
      // The file's own numbers are this file's now: an IMP- number may not land on one of them, nor on another row's IMP- number.
      for (const g of rows) if (g.item.invoiceNumber) taken.add(g.item.invoiceNumber);
      // Everything in the file landed first through another click: nothing to write, and nothing to say it was written.
      if (rows.length === 0) return null;
      let withoutTruck = 0;
      // The customers on the desk, read once for the whole file (never a question per row): a row whose customer has a record links to it and takes its spelling.
      const known = await customersByName(workspaceId, tx);
      // Each load gets its id here, so the stops its file carried times for can be written against it in the same transaction.
      const stops: Array<{ loadId: string; stopSequence: number; addressString: string; stopType: string; stopRole: string; arrivedAt: Date | null; waitMinutes: number | null }> = [];
      const data = rows.map(({ item: d }) => {
        const pay = paymentOf(d);
        const vehicleId = d.truck ? (truckOf.get(d.truck.toLowerCase()) ?? null) : null;
        if (d.truck && !vehicleId) withoutTruck += 1;
        const id = randomUUID();
        const invoiceNumber = pay.status ? importInvoiceNumber(d, id, taken) : null;
        if (invoiceNumber) taken.add(invoiceNumber);
        // No coordinates and no time window: an import spends no map allowance, and a stop with no window is never on-time or late.
        for (const s of d.stops) stops.push({ loadId: id, stopSequence: s.role === "pickup" ? 1 : 2, addressString: s.address, stopType: s.role, stopRole: s.role, arrivedAt: s.arrivedAt, waitMinutes: s.waitMinutes });
        return {
          id,
          workspaceId,
          loadNumber: d.loadNumber,
          status: "completed",
          brokerName: (d.customer ? known.get(d.customer.trim().toLowerCase())?.name : undefined) ?? d.customer,
          customerId: (d.customer ? known.get(d.customer.trim().toLowerCase())?.id : undefined) ?? null,
          originAddress: d.origin,
          destinationAddress: d.destination,
          scheduledDate: d.pickupAt,
          completedAt: d.completedAt,
          // The load is as old as its pickup (or delivery), so lead time and the weeks it falls in are the real ones.
          createdAt: d.pickupAt ?? d.completedAt,
          loadedMiles: d.loadedMiles,
          pickupDeadheadMiles: d.pickupEmptyMiles,
          returnDeadheadMiles: d.returnEmptyMiles,
          quotedRevenue: d.revenue,
          actualRevenue: d.revenue,
          fuelSurcharge: d.fuelSurcharge,
          vehicleId,
          channel: mark,
          paymentStatus: pay.status,
          invoiceNumber,
          invoicedAt: pay.invoicedAt,
          invoicedAmount: pay.invoicedAmount,
          paidAt: pay.paidAt,
          paidAmount: pay.paidAmount
        };
      });
      for (let i = 0; i < data.length; i += LOAD_IMPORT_CHUNK) await tx.load.createMany({ data: data.slice(i, i + LOAD_IMPORT_CHUNK) });
      for (let i = 0; i < stops.length; i += LOAD_IMPORT_CHUNK * 2) await tx.stop.createMany({ data: stops.slice(i, i + LOAD_IMPORT_CHUNK * 2) });
      // Invoices written in bulk get their records too, under the file's number or IMP- (Invoices review 2.5), so an imported invoice can be paid, credited and chased like any other.
      await ensureInvoiceRecords(tx, workspaceId);
      const n = data.length;
      const dup = r.check.duplicates + raced;
      await recordAudit(
        {
          entity: "load",
          entityId: batchId,
          action: "loads_import_completed",
          summary: `${n.toLocaleString("en-US")} finished ${n === 1 ? "load" : "loads"} imported from ${file}${dup > 0 ? `; ${dup.toLocaleString("en-US")} already on the desk` : ""}${r.check.problemCount > 0 ? `; ${r.check.problemCount.toLocaleString("en-US")} ${r.check.problemCount === 1 ? "row" : "rows"} left out` : ""}`,
          before: null,
          after: { File: file, "Rows read": String(r.check.total), Imported: String(n), "Already on the desk": String(dup), "Left out": String(r.check.problemCount), "Trucks not found": String(withoutTruck), "With a wait at a stop": String(rows.filter((g) => g.item.stops.some((s) => s.waitMinutes != null)).length) },
          at: now,
          workspaceId
        },
        tx
      );
      return { created: n, duplicates: dup, withoutTruck };
    },
    { timeout: 120_000, maxWait: 10_000 }
  );
  if (out == null) return { ok: false, error: "Every load in that file is already on the desk." };
  return { ok: true, created: out.created, duplicates: out.duplicates, skipped: r.check.problemCount, batchId, withoutTruck: out.withoutTruck };
}

export type LoadImportBatch = { batchId: string; at: Date; summary: string; actor: string; loads: number; removed: boolean };

/** The imports done on this desk, newest first, with how many of their loads are still on it. */
export async function listLoadImports(limit = 10, workspaceId = currentWorkspaceId()): Promise<LoadImportBatch[]> {
  const events = await prisma.auditEvent.findMany({ where: { workspaceId, action: { in: ["loads_import_completed", "loads_import_removed"] } }, orderBy: { createdAt: "desc" }, take: limit * 3, select: { entityId: true, action: true, summary: true, actor: true, createdAt: true } });
  const removed = new Set(events.filter((e) => e.action === "loads_import_removed").map((e) => e.entityId));
  const done = events.filter((e) => e.action === "loads_import_completed" && e.entityId).slice(0, limit);
  if (done.length === 0) return [];
  const counts = await prisma.load.groupBy({ by: ["channel"], where: { workspaceId, deletedAt: null, channel: { in: done.map((e) => importChannel(e.entityId!)) } }, _count: { _all: true } });
  const left = new Map(counts.map((c) => [c.channel, c._count._all]));
  return done.map((e) => ({ batchId: e.entityId!, at: e.createdAt, summary: e.summary, actor: e.actor, loads: left.get(importChannel(e.entityId!)) ?? 0, removed: removed.has(e.entityId) }));
}

export type RemoveImportResult = { ok: true; removed: number } | { ok: false; error: string };

/**
 * Take a whole import away again: every load of the batch still on the desk is deleted (the way a deleted load is: it can be restored from the Deleted loads list). The batch has to be one this desk made.
 * The billing the file itself brought (the invoice records and payments the import wrote) goes with it: those records are voided, and come back if a load is restored.
 * All or nothing (Chris 2026-12-05): not once anything happened to one of its loads on the desk after the import (a driver statement, an invoice or supplemental the desk
 * issued, a payment recorded on the desk), and not by someone who cannot reach every load of it (another terminal's loads are theirs).
 */
export async function removeLoadImport(batchId: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<RemoveImportResult> {
  if (!/^[0-9a-f]{16}$/.test(batchId)) return { ok: false, error: "That import is not on this desk." };
  const made = await prisma.auditEvent.findFirst({ where: { workspaceId, action: "loads_import_completed", entityId: batchId }, select: { id: true } });
  if (!made) return { ok: false, error: "That import is not on this desk." };
  const scope = await allowedFor(workspaceId, allowed);
  return prisma.$transaction(async (tx) => {
    await lockWorkspace(tx, workspaceId);
    const batch = { workspaceId, channel: importChannel(batchId), deletedAt: null };
    const [{ n: worked } = { n: 0 }] = await tx.$queryRaw<Array<{ n: number }>>`
      select count(*)::int as n from loads l
      where l.workspace_id = ${workspaceId} and l.channel = ${importChannel(batchId)} and l.deleted_at is null and (
        exists (select 1 from settlement_loads sl where sl.load_id = l.id)
        or exists (select 1 from settlement_legs sg where sg.load_id = l.id)
        or exists (select 1 from invoice_loads il join invoices i on i.id = il.invoice_id where il.load_id = l.id and i.status <> 'void' and i.id <> 'ini_' || l.id)
        or exists (select 1 from invoice_lines ln join invoices i on i.id = ln.invoice_id where ln.load_id = l.id and i.status <> 'void' and i.id <> 'ini_' || l.id)
        or exists (select 1 from invoice_payments p where p.invoice_id = 'ini_' || l.id and p.source <> 'import'))`;
    if (worked > 0) {
      return { ok: false as const, error: `${worked.toLocaleString("en-US")} ${worked === 1 ? "load of this import has" : "loads of this import have"} been billed, paid or put on a driver statement on the desk since it came in, so the import stays as it is. Delete the other loads one by one, or take those back first.` };
    }
    if (scope != null) {
      const [all, mine] = await Promise.all([tx.load.count({ where: batch }), tx.load.count({ where: { ...batch, ...inTerminal(scope) } })]);
      if (mine < all) return { ok: false as const, error: "Some loads of this import are on another terminal's trucks or drivers. Someone who works every terminal can remove it." };
    }
    const ids = (await tx.load.findMany({ where: batch, select: { id: true } })).map((l) => l.id);
    if (ids.length === 0) return { ok: false as const, error: "Nothing of that import is left on the desk." };
    const voided = await voidImportedInvoices(tx, workspaceId, ids, now);
    const res = await tx.load.updateMany({ where: { ...batch, id: { in: ids }, settlement: { is: null }, legs: { none: { settlementLeg: { isNot: null } } } }, data: { deletedAt: now } });
    if (res.count !== ids.length) throw new Error("An imported load was put on a driver statement while the import was being removed.");
    await recordAudit({ entity: "load", entityId: batchId, action: "loads_import_removed", summary: `${res.count.toLocaleString("en-US")} imported ${res.count === 1 ? "load" : "loads"} removed${voided > 0 ? `, with the ${voided.toLocaleString("en-US")} ${voided === 1 ? "invoice" : "invoices"} the file brought` : ""}`, before: null, after: { Removed: String(res.count), ...(voided > 0 ? { "Imported invoices voided": String(voided) } : {}) }, at: now, workspaceId }, tx);
    return { ok: true as const, removed: res.count };
  });
}

