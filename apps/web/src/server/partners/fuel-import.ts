import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { autoFuelMap, checkFuelRows, cleanFuelMap, missingFuelFields, type FuelCheck, type FuelFieldKey, type FuelMap } from "@/lib/fuel-csv";
import { FLAG_CODES, type FlagCode } from "@/lib/fuel-exceptions";
import { nextStatus, type FuelProduct } from "@/lib/fuel-normalize";
import { IMPORT_MAX_ROWS, parseCsv, type ProblemRow } from "@/lib/import-csv";
import { recordAudit } from "@/server/tl/audit";
import { lockWorkspace } from "@/server/tl/plan";
import { quarterOf } from "@/lib/ifta-return";
import { filedQuarters, filedRefusal } from "./ifta-lock";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { workspaceTimezone } from "@/server/tl/zone";
import { loadTiesFor } from "./fuel-store";
import { allowedFor } from "@/server/tl/scope";
import { inScope, type Terminals } from "@/lib/scope";
import { pairFills } from "@/lib/fuel-match";
import { num, numOrNull } from "@/server/tl/convert";
import { providerName } from "./call";
import { flagsIfKept } from "./fuel-flags";

/**
 * Loading fuel purchases from a CSV file (lib/fuel-csv.ts says what a file means). The same safety as the load and tracker importers: the file is read and checked on the server every time,
 * the purchases that pass are written in one transaction with the workspace locked and the duplicate check made again under the lock, and ONE audit event names the batch so the file can be
 * taken away whole. Each purchase is kept under the provider "csv" with its batch, tied to the truck's load it was bought on as a card's purchase is, and read by every screen exactly like one.
 */
export const FUEL_IMPORT_PROVIDER = "csv";
export const FUEL_IMPORT_CHUNK = 500;
const DAY = 86_400_000;

export type FuelImportMap = Partial<Record<FuelFieldKey, number | null>>;

const squash = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/** The purchase keys already kept from files in this fleet. */
async function existingKeys(workspaceId: string, db: Pick<typeof prisma, "$queryRaw"> = prisma): Promise<Set<string>> {
  const rows = await db.$queryRaw<Array<{ k: string }>>`select external_id as k from fuel_transactions where workspace_id = ${workspaceId} and provider = ${FUEL_IMPORT_PROVIDER}`;
  return new Set(rows.map((r) => r.k));
}

/**
 * The rows of the file that are a fill a card company already gave the desk (Fuel review 1.3): on the same truck and day, with the charge and gallons agreeing (lib/fuel-match.ts). Keyed by the
 * row's place in `good`, with the company that has it. Read again under the lock at commit.
 */
async function onCard(workspaceId: string, good: FuelCheck["good"], db: Pick<typeof prisma, "fuelTransaction"> = prisma): Promise<Map<number, string>> {
  const rows = good.map((g, i) => ({ g, i })).filter((x) => x.g.item.truckId != null);
  if (rows.length === 0) return new Map();
  const kept = await db.fuelTransaction.findMany({
    where: { workspaceId, provider: { not: FUEL_IMPORT_PROVIDER }, vehicleId: { in: [...new Set(rows.map((x) => x.g.item.truckId!))] }, postedAt: { in: [...new Set(rows.map((x) => x.g.item.on))].map((d) => new Date(`${d}T12:00:00Z`)) } },
    select: { vehicleId: true, postedAt: true, gallons: true, amount: true, provider: true }
  });
  if (kept.length === 0) return new Map();
  const pairs = pairFills(
    rows.map((x) => ({ vehicleId: x.g.item.truckId, day: x.g.item.on, gallons: x.g.item.gallons, amount: x.g.item.amount })),
    kept.map((k) => ({ vehicleId: k.vehicleId, day: k.postedAt.toISOString().slice(0, 10), gallons: numOrNull(k.gallons), amount: num(k.amount) }))
  );
  return new Map([...pairs].map(([a, b]) => [rows[a]!.i, kept[b]!.provider]));
}

async function read(text: string, mapping: FuelImportMap | null, workspaceId: string, now: Date, scope: Terminals): Promise<{ ok: false; error: string } | { ok: true; table: string[][]; map: FuelMap; check: FuelCheck }> {
  const table = parseCsv(text);
  if (table.length === 0 || (table[0] ?? []).every((c) => c.trim() === "")) return { ok: false, error: "That file is empty. It needs a header row and one row per fuel purchase." };
  const header = table[0]!;
  const map = mapping ? cleanFuelMap(mapping, header.length) : autoFuelMap(header);
  const none: FuelCheck = { total: 0, good: [], problems: [], problemCount: 0, duplicates: 0, again: [], tooMany: false, warnings: { noTruck: 0, noState: 0, noProduct: 0 }, summary: { purchases: 0, gallons: {}, charged: 0, notCounted: 0, states: 0, first: null, last: null, canada: { purchases: 0, charged: 0 } } };
  if (missingFuelFields(map).length > 0) return { ok: true, table, map, check: none };
  const [trucks, zone, existing] = await Promise.all([
    prisma.vehicle.findMany({ where: { workspaceId, archivedAt: null }, select: { id: true, name: true, terminal: true, costProfile: { select: { fuelCardAccountId: true } } } }),
    workspaceTimezone(workspaceId),
    existingKeys(workspaceId)
  ]);
  // A truck is matched only among the person's terminals (Fuel review 1.1). For someone limited, another terminal's truck, or no truck, is a problem row (lib/fuel-csv.ts `elsewhere`).
  const truckByName = new Map<string, string>();
  const truckByCard = new Map<string, string>();
  const elsewhere = { names: new Set<string>(), cards: new Set<string>() };
  for (const t of trucks) {
    const card = t.costProfile?.fuelCardAccountId;
    if (!inScope(scope, t.terminal)) {
      if (t.name) elsewhere.names.add(squash(t.name));
      if (card) elsewhere.cards.add(squash(card));
      continue;
    }
    if (t.name) truckByName.set(squash(t.name), t.id);
    if (card) truckByCard.set(squash(card), t.id);
  }
  const limited = scope != null ? { elsewhere, needTruck: true } : {};
  return { ok: true, table, map, check: checkFuelRows(table, map, { truckByName, truckByCard, existing, zone, nowMs: now.getTime(), ...limited }) };
}

export type FuelImportPreview =
  | { ok: false; error: string }
  | {
      ok: true;
      fileHeader: string[];
      firstRow: string[];
      map: FuelMap;
      missing: Array<{ key: FuelFieldKey; label: string }>;
      total: number;
      ready: number;
      duplicates: number;
      problemCount: number;
      problems: ProblemRow[];
      warnings: FuelCheck["warnings"];
      /** Rows that are a fill a card company already gave the desk: left out unless the person keeps them (Fuel review 1.3, Q5). */
      onCard: { count: number; providers: string[]; lines: number[] };
      sample: Array<{ line: number; on: string; truck: string | null; where: string | null; state: string | null; product: FuelProduct; status: string; gallons: number | null; amount: number }>;
      summary: FuelCheck["summary"];
      /** Purchases already on the desk whose status the file moves on (pending to settled, settled to reversed): taken on import, with the settled figures (Fuel review 1.2). */
      moves: number;
      /** Purchases dated in a quarter a filed fuel-tax return holds. They are imported (a late receipt is real), and show as drift on that return (Fuel review 1.2). */
      filed: { count: number; quarters: string[] };
      /** The flags the rows that will be imported would open on Fuel, by flag with the file's line numbers (Fuel review 4.2). Nothing is held back for them. */
      flags: { purchases: number; byCode: Array<{ code: FlagCode; count: number; lines: number[] }> };
    };

export async function previewFuelImport(text: string, mapping: FuelImportMap | null = null, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<FuelImportPreview> {
  const scope = await allowedFor(workspaceId, allowed);
  const r = await read(text, mapping, workspaceId, now, scope);
  if (!r.ok) return r;
  if (r.check.tooMany) return { ok: false, error: `That file has more than ${IMPORT_MAX_ROWS.toLocaleString("en-US")} rows. Split it and load the parts one at a time.` };
  const c = r.check;
  const card = await onCard(workspaceId, c.good);
  // The kept purchases this file moves on, counted as the import will take them: only in the person's terminals (1.1).
  const kept = c.again.length === 0 ? [] : await prisma.fuelTransaction.findMany({ where: { workspaceId, provider: FUEL_IMPORT_PROVIDER, externalId: { in: c.again.map((a) => a.externalId) } }, select: { externalId: true, status: true, vehicle: { select: { terminal: true } } } });
  const wantStatus = new Map(c.again.map((a) => [a.externalId, a.status]));
  const moves = kept.filter((k) => (scope == null || (k.vehicle != null && inScope(scope, k.vehicle.terminal))) && nextStatus(k.status, wantStatus.get(k.externalId)!) != null).length;
  const tz = await workspaceTimezone(workspaceId);
  const quarterOfDraft = (d: { on: string; purchasedAt: Date | null }) => quarterOf(d.purchasedAt ?? new Date(`${d.on}T12:00:00Z`), tz);
  const filed = await filedQuarters(prisma, workspaceId, [...new Set(c.good.map((g) => quarterOfDraft(g.item)))]);
  const inFiled = filed.size === 0 ? 0 : c.good.filter((g) => filed.has(quarterOfDraft(g.item))).length;
  // The flags the imported rows would open, read with the fleet's kept purchases (Fuel review 4.2): only the rows that will be imported (not a card's fill left out).
  const going = c.good.filter((_, i) => !card.has(i));
  const opened = await flagsIfKept(
    going.map(({ line, item: d }) => ({ id: `line:${line}`, vehicleId: d.truckId, product: d.product, status: d.status, gallons: d.gallons, amount: d.amount, pricePerGallon: d.pricePerGallon, discountPerGallon: d.discountPerGallon, discount: d.discount, at: d.purchasedAt?.getTime() ?? null, day: d.on, state: d.state })),
    workspaceId,
    now
  );
  const lineOf = new Map(going.map((g) => [`line:${g.line}`, g.line]));
  const linesBy = new Map<FlagCode, number[]>();
  for (const [key, list] of opened) {
    for (const f of list) {
      const lines = linesBy.get(f.code) ?? [];
      lines.push(lineOf.get(key)!);
      linesBy.set(f.code, lines);
    }
  }
  const flags = { purchases: opened.size, byCode: FLAG_CODES.filter((k) => linesBy.has(k)).map((k) => ({ code: k, count: linesBy.get(k)!.length, lines: linesBy.get(k)!.sort((a, b) => a - b).slice(0, 12) })) };
  const names = new Map((await prisma.vehicle.findMany({ where: { workspaceId, id: { in: [...new Set(c.good.slice(0, 8).map((g) => g.item.truckId).filter((id): id is string => id != null))] } }, select: { id: true, name: true } })).map((t) => [t.id, t.name]));
  return {
    ok: true,
    fileHeader: r.table[0] ?? [],
    firstRow: r.table[1] ?? [],
    map: r.map,
    missing: missingFuelFields(r.map),
    total: c.total,
    ready: c.good.length - card.size,
    duplicates: c.duplicates,
    problemCount: c.problemCount,
    problems: c.problems,
    warnings: c.warnings,
    sample: c.good.slice(0, 8).map(({ line, item }) => ({ line, on: item.on, truck: item.truckId ? (names.get(item.truckId) ?? "Truck") : null, where: item.location, state: item.state, product: item.product, status: item.status, gallons: item.gallons, amount: item.amount })),
    summary: c.summary,
    moves,
    onCard: { count: card.size, providers: [...new Set(card.values())].map(providerName).sort(), lines: [...card.keys()].map((i) => c.good[i]!.line).slice(0, 20) },
    filed: { count: inFiled, quarters: [...filed].sort() },
    flags
  };
}

export type FuelImportResult = { ok: true; created: number; duplicates: number; updated: number; skipped: number; /** Left out as already read from a card (Fuel review 1.3). */ onCard: number; batchId: string } | { ok: false; error: string };

const dec = (n: number | null) => (n == null ? null : new Prisma.Decimal(n));

export async function commitFuelImport(text: string, mapping: FuelImportMap | null, fileName: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals, opts: { keepCardMatches?: boolean } = {}): Promise<FuelImportResult> {
  const scope = await allowedFor(workspaceId, allowed);
  const r = await read(text, mapping, workspaceId, now, scope);
  if (!r.ok) return r;
  const missing = missingFuelFields(r.map);
  if (missing.length > 0) return { ok: false, error: `Match a column to ${missing.map((m) => m.label).join(", ")} first.` };
  if (r.check.tooMany) return { ok: false, error: `That file has more than ${IMPORT_MAX_ROWS.toLocaleString("en-US")} rows. Split it and load the parts one at a time.` };
  if (r.check.good.length === 0 && r.check.again.length === 0) return { ok: false, error: r.check.duplicates > 0 ? "Every purchase in that file is already on the desk." : "No row in that file can be imported. Fix the problems listed and load it again." };
  const file = fileName.trim().slice(0, 120) || "fuel.csv";
  const batchId = randomUUID().replace(/-/g, "").slice(0, 16);

  // Each truck's loads over the file's days, read once, to tie each purchase to the load it was bought on.
  // Every truck's loads in one read (Fuel review 3.2), not one read a truck.
  const first = r.check.good.reduce<string | null>((m, g) => (m == null || g.item.on < m ? g.item.on : m), null);
  const tie = await loadTiesFor(workspaceId, r.check.good.map((g) => g.item.truckId).filter((t): t is string => t != null), new Date(Date.parse(`${first}T00:00:00Z`) - DAY));

  const out = await prisma.$transaction(
    async (tx) => {
      await lockWorkspace(tx, workspaceId);
      // Again under the lock: a second click that landed first is seen now.
      const have = await existingKeys(workspaceId, tx);
      // A fill a card company already gave the desk is left out unless the person kept it (Fuel review 1.3), read here under the lock.
      const card = opts.keepCardMatches ? new Map<number, string>() : await onCard(workspaceId, r.check.good, tx);
      const rows = r.check.good.filter((g, i) => !have.has(g.item.externalId) && !card.has(i));
      const cardNames = [...new Set(card.values())].map(providerName).sort().join(", ");
      const data: Prisma.FuelTransactionCreateManyInput[] = rows.map(({ item: d }) => ({
        workspaceId,
        provider: FUEL_IMPORT_PROVIDER,
        externalId: d.externalId,
        importBatchId: batchId,
        vehicleId: d.truckId,
        loadId: tie(d.truckId, d.on),
        postedAt: new Date(`${d.on}T12:00:00Z`),
        purchasedAt: d.purchasedAt,
        location: d.location,
        purchaseState: d.state,
        purchaseCity: d.city,
        product: d.product,
        status: d.status,
        taxPaid: d.taxPaid,
        gallons: dec(d.gallons),
        pricePerGallon: dec(d.pricePerGallon),
        discountPerGallon: dec(d.discountPerGallon),
        discount: dec(d.discount),
        amount: new Prisma.Decimal(d.amount)
      }));
      for (let i = 0; i < data.length; i += FUEL_IMPORT_CHUNK) await tx.fuelTransaction.createMany({ data: data.slice(i, i + FUEL_IMPORT_CHUNK) });

      // A purchase an earlier file brought in may have moved on since (pending to settled, settled to reversed): take the move the same way a card's re-read does. A purchase that settles out
      // of pending takes the file's settled figures (a $400 hold that settled at $412.37), since nothing can have been deducted from it yet; one already on a statement keeps its money, though
      // its status still moves (a reversal after a final statement is paid back on the next one). Nothing else changes (Fuel review 1.2).
      // Only a purchase inside the person's terminals is moved (Fuel review 1.1); another terminal's is left as it is and counted.
      let updated = 0;
      let notMine = 0;
      if (r.check.again.length > 0) {
        const all = await tx.fuelTransaction.findMany({ where: { workspaceId, provider: FUEL_IMPORT_PROVIDER, externalId: { in: r.check.again.map((a) => a.externalId) } }, select: { id: true, externalId: true, status: true, settlementId: true, vehicle: { select: { terminal: true } } } });
        const kept = scope == null ? all : all.filter((k) => k.vehicle != null && inScope(scope, k.vehicle.terminal));
        notMine = all.length - kept.length;
        const want = new Map(r.check.again.map((a) => [a.externalId, a]));
        for (const k of kept) {
          const a = want.get(k.externalId)!;
          const moved = nextStatus(k.status, a.status);
          if (!moved) continue;
          const d = a.draft;
          const money = moved === "settled" && k.settlementId == null ? { gallons: dec(d.gallons), pricePerGallon: dec(d.pricePerGallon), discountPerGallon: dec(d.discountPerGallon), discount: dec(d.discount), amount: new Prisma.Decimal(d.amount) } : {};
          await tx.fuelTransaction.update({ where: { id: k.id }, data: { status: moved, ...money } });
          updated += 1;
        }
      }
      if (data.length === 0 && updated === 0) return card.size > 0 ? { created: 0, duplicates: 0, updated: 0, onCard: card.size, cardNames, nothing: true } : null;
      const dup = r.check.duplicates + (r.check.good.length - rows.length);
      const n = data.length;
      const unTied = rows.filter((g) => g.item.truckId == null).length;
      await recordAudit(
        {
          entity: "fleet",
          entityId: batchId,
          action: "fuel_csv_imported",
          summary: `${n.toLocaleString("en-US")} fuel ${n === 1 ? "purchase" : "purchases"} imported from ${file}${dup > 0 ? `; ${dup.toLocaleString("en-US")} already on the desk` : ""}${updated > 0 ? `; ${updated} moved on (status)` : ""}${notMine > 0 ? `; ${notMine} already on the desk in other terminals (left as they are)` : ""}${card.size > 0 ? `; ${card.size} already read from ${cardNames} (left out)` : ""}${r.check.problemCount > 0 ? `; ${r.check.problemCount.toLocaleString("en-US")} ${r.check.problemCount === 1 ? "row" : "rows"} left out` : ""}${unTied > 0 ? `; ${unTied} not tied to a truck` : ""}`,
          before: null,
          after: { File: file, "Rows read": String(r.check.total), Imported: String(n), "Already on the desk": String(dup), "Status moved": String(updated), "Left out": String(r.check.problemCount) },
          at: now,
          workspaceId
        },
        tx
      );
      return { created: n, duplicates: dup, updated, onCard: card.size, cardNames, nothing: false };
    },
    { timeout: 120_000, maxWait: 10_000 }
  );
  if (out == null) return { ok: false, error: "Every purchase in that file is already on the desk." };
  if (out.nothing) return { ok: false, error: `Every new purchase in that file was already read from ${out.cardNames}. Tick "Import them anyway" to keep the file's copies too.` };
  return { ok: true, created: out.created, duplicates: out.duplicates, updated: out.updated, skipped: r.check.problemCount, onCard: out.onCard, batchId };
}

export type FuelBatch = { batchId: string; at: Date; summary: string; actor: string; rows: number; deducted: number; removed: boolean; /** False when any purchase of it is outside the person's terminals: someone who covers them removes it (Fuel review 1.1). */ canRemove: boolean };

/**
 * The fuel files imported on this desk, newest first, with how many purchases of each are still on it and how many of those are on a driver statement (which stops a removal). For a person
 * limited to some terminals, only the files with a purchase in their terminals, counted by those purchases.
 */
export async function listFuelImports(limit = 10, workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<FuelBatch[]> {
  const scope = await allowedFor(workspaceId, allowed);
  // The newest imports, then the removals of those imports only (Fuel review 4.2): many removals can no longer push imports out of the list.
  const done = await prisma.auditEvent.findMany({ where: { workspaceId, action: "fuel_csv_imported", entityId: { not: null } }, orderBy: { createdAt: "desc" }, take: limit, select: { entityId: true, summary: true, actor: true, createdAt: true } });
  if (done.length === 0) return [];
  const ids = done.map((e) => e.entityId!);
  const removed = new Set((await prisma.auditEvent.findMany({ where: { workspaceId, action: "fuel_csv_removed", entityId: { in: ids } }, select: { entityId: true } })).map((e) => e.entityId));
  const [counts, deducted] = await Promise.all([
    prisma.fuelTransaction.groupBy({ by: ["importBatchId"], where: { workspaceId, importBatchId: { in: ids } }, _count: { _all: true }, orderBy: { importBatchId: "asc" } }),
    prisma.fuelTransaction.groupBy({ by: ["importBatchId"], where: { workspaceId, importBatchId: { in: ids }, settlementId: { not: null } }, _count: { _all: true }, orderBy: { importBatchId: "asc" } })
  ]);
  const left = new Map(counts.map((c) => [c.importBatchId, c._count._all]));
  const held = new Map(deducted.map((c) => [c.importBatchId, c._count._all]));
  const all = done.map((e) => ({ batchId: e.entityId!, at: e.createdAt, summary: e.summary, actor: e.actor, rows: left.get(e.entityId!) ?? 0, deducted: held.get(e.entityId!) ?? 0, removed: removed.has(e.entityId), canRemove: true }));
  if (scope == null) return all;
  // Limited: each file's purchases by the terminal of their truck. A file with none in the person's terminals is not listed; one with any outside them cannot be removed by them.
  const rows = await prisma.fuelTransaction.findMany({ where: { workspaceId, importBatchId: { in: ids } }, select: { importBatchId: true, settlementId: true, vehicle: { select: { terminal: true } } } });
  const mine = new Map<string, { rows: number; deducted: number; outside: number }>();
  for (const r of rows) {
    const m = mine.get(r.importBatchId!) ?? { rows: 0, deducted: 0, outside: 0 };
    if (r.vehicle != null && inScope(scope, r.vehicle.terminal)) {
      m.rows += 1;
      if (r.settlementId != null) m.deducted += 1;
    } else m.outside += 1;
    mine.set(r.importBatchId!, m);
  }
  return all.flatMap((b) => {
    const m = mine.get(b.batchId);
    if (!m || m.rows === 0) return [];
    return [{ ...b, rows: m.rows, deducted: m.deducted, canRemove: m.outside === 0 }];
  });
}

export type RemoveFuelImportResult = { ok: true; removed: number } | { ok: false; error: string };

/**
 * Take a whole fuel file import away. Refused while any of its purchases is deducted on a driver statement (a final statement holds it; voiding the statement gives it back first): removing
 * the file must never leave a pay deduction pointing at nothing. The purchases are locked before the check, so a statement finalized at the same moment cannot take one in between.
 * The same holds for a purchase in a quarter a filed fuel-tax return holds (Wave 5 step 8).
 */
export async function removeFuelImport(batchId: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals, reason?: string): Promise<RemoveFuelImportResult> {
  if (!/^[0-9a-f]{16}$/.test(batchId)) return { ok: false, error: "That import is not on this desk." };
  // Why it is taken away goes on the audit row (Fuel review 4.2, Chris 2026-12-07: required). The screen's action always passes one; a script that passes none records none.
  const why = reason?.trim().replace(/\s+/g, " ");
  if (why != null && why.length < 3) return { ok: false, error: "Say why this import is removed (a few words)." };
  if (why != null && why.length > 300) return { ok: false, error: "Keep the reason under 300 characters." };
  const made = await prisma.auditEvent.findFirst({ where: { workspaceId, action: "fuel_csv_imported", entityId: batchId }, select: { id: true } });
  if (!made) return { ok: false, error: "That import is not on this desk." };
  const tz = await workspaceTimezone(workspaceId);
  const scope = await allowedFor(workspaceId, allowed);
  return prisma.$transaction(async (tx) => {
    await lockWorkspace(tx, workspaceId);
    const rows = await tx.$queryRaw<Array<{ id: string; settlement_id: string | null; purchased_at: Date | null; posted_at: Date; terminal: string | null; on_truck: boolean }>>`select f.id, f.settlement_id, f.purchased_at, f.posted_at, v.terminal, (v.id is not null) as on_truck from fuel_transactions f left join vehicles v on v.id = f.vehicle_id where f.workspace_id = ${workspaceId} and f.import_batch_id = ${batchId} for update of f`;
    if (rows.length === 0) return { ok: false as const, error: "Nothing of that import is left on the desk." };
    // Removed whole or not at all (Fuel review 1.1): a person limited to some terminals cannot take away another terminal's purchases, nor one on no truck.
    if (scope != null) {
      const mine = rows.filter((r) => r.on_truck && inScope(scope, r.terminal)).length;
      if (mine === 0) return { ok: false as const, error: "That import is not on this desk." };
      if (mine < rows.length) return { ok: false as const, error: "This file holds purchases outside your terminals. Someone who covers them removes it." };
    }
    // A purchase in a filed IFTA quarter is part of what was filed (Wave 5 step 8): the file stays while that return holds the quarter.
    const filed = await filedQuarters(tx, workspaceId, [...new Set(rows.map((r) => quarterOf(r.purchased_at ?? r.posted_at, tz)))]);
    if (filed.size > 0) return { ok: false as const, error: `This file has purchases in a filed quarter. ${filedRefusal([...filed])}` };
    const held = rows.filter((r) => r.settlement_id != null);
    if (held.length > 0) {
      const numbers = await tx.settlement.findMany({ where: { id: { in: [...new Set(held.map((r) => r.settlement_id!))] } }, select: { number: true }, orderBy: { number: "asc" }, take: 3 });
      return { ok: false as const, error: `${held.length} ${held.length === 1 ? "purchase" : "purchases"} from this file ${held.length === 1 ? "is" : "are"} deducted on driver ${numbers.length === 1 ? "statement" : "statements"} ${numbers.map((s) => s.number).join(", ")}. Void ${numbers.length === 1 ? "that statement" : "those statements"} first, or keep the import.` };
    }
    const res = await tx.fuelTransaction.deleteMany({ where: { workspaceId, importBatchId: batchId, settlementId: null } });
    await recordAudit({ entity: "fleet", entityId: batchId, action: "fuel_csv_removed", summary: `${res.count.toLocaleString("en-US")} fuel ${res.count === 1 ? "purchase" : "purchases"} from a file import removed`, ...(why ? { reason: why } : {}), before: null, after: { Removed: String(res.count) }, at: now, workspaceId }, tx);
    return { ok: true as const, removed: res.count };
  });
}
