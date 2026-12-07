import { scopeWords, terminalFilter, type Terminals } from "@/lib/scope";
import { allowedFor } from "@/server/tl/scope";
import { CANADIAN, NOT_CANADIAN, truckInScope } from "./fuel-scope";
import { workspaceTimezone } from "@/server/tl/zone";
import { pairFills, type FillKey } from "@/lib/fuel-match";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { recordAudit } from "@/server/tl/audit";
import { num, numOrNull } from "@/server/tl/convert";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { isFuelGallons, nextStatus, placeParts, stateCode, STATUS_LABEL, type FuelProduct, type FuelStatus } from "@/lib/fuel-normalize";
import { callPartner, providerName, type PurchaseOut } from "./call";
import { countFlags, flagContextStart, inViewOf, readFlags, type FlagCounts, type FlagReading, type PurchaseFlags } from "./fuel-flags";

/**
 * Fuel card purchases, kept (the `fuel_transactions` table): one row per purchase by the company's own id, so reading the same days twice never doubles a purchase. A purchase is tied to the
 * load the truck was running when it was bought (the truck's load whose stops, a day either side, cover the purchase), and through that load to the driver statement it is on. `amount` is what
 * the card was charged after its discount. Each purchase keeps the state it was bought in, what was pumped and where it stands (lib/fuel-normalize.ts); only a settled one is offered on a
 * statement or counted. Nothing here moves any money: a purchase is a record, and a statement deduction is a person's decision.
 */
export type PurchaseIn = PurchaseOut;

const whole = (n: number) => n - (n % 1);
const gap = (a: number, b: number) => (a > b ? a - b : b - a);
const dec = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : new Prisma.Decimal(n));
/**
 * A purchase's key (Fuel review 5.1, Chris 2026-12-07): the card company's own id; with none, the day, the moment it was bought (to the second, when the card gives one), the charge and the
 * gallons, so two identical fills on one day are two purchases; with neither id nor moment, the day key, under which two identical fills on one day are kept once (the run counts them).
 * Before 5.1 an id-less purchase was keyed by its day alone: a re-read also looks that old key up, so a purchase kept then is never kept again under its new one.
 */
const dayKeyOf = (p: PurchaseIn) => `${p.on}:${p.amount}:${p.gallons ?? ""}`;
const timeKeyOf = (p: PurchaseIn) => {
  const t = instantOf(p.purchasedAt);
  return t ? `${p.on}:${t.toISOString().slice(11, 19)}:${p.amount}:${p.gallons ?? ""}` : null;
};
const externalOf = (p: PurchaseIn) => p.id ?? timeKeyOf(p) ?? dayKeyOf(p);
/** Whether a purchase could only be keyed by its day (no id, no moment). */
const dayKeyed = (p: PurchaseIn) => !p.id && timeKeyOf(p) == null;
/** A purchase's day is a calendar date; it is kept at noon UTC so no zone shifts it onto a neighbouring day. */
const postedOf = (on: string) => new Date(`${on.slice(0, 10)}T12:00:00Z`);

/** Where a purchase was bought: the source's own state first, else the end of its place line. */
const whereOf = (p: PurchaseIn) => {
  const fromLine = placeParts(p.location);
  const state = stateCode(p.state) ?? fromLine.state;
  return { state, city: p.city?.trim() || (state != null && state === fromLine.state ? fromLine.city : null) };
};
const instantOf = (iso: string | null | undefined) => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t) : null;
};

/** Adds to a keyed list in place (never a copy a row: a run holds thousands). */
function pushTo<T>(m: Map<string, T[]>, k: string, v: T) {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

/** One purchase to keep: the truck it is on (or none) and the load it was bought on (or none). */
export type StoreItem = { p: PurchaseIn; vehicleId: string | null; loadId: string | null };
/** A kept purchase a read moved on (pending to settled, settled to void), with its charge before and after (Fuel review 5.1). */
export type StatusMove = { vehicleId: string | null; on: string; from: FuelStatus; to: FuelStatus; was: number; now: number };
/**
 * What a read did besides keeping new purchases: fills left out because a file already brought them in (Fuel review 1.3), kept purchases it moved on, and purchases it could key only by their
 * day (no id, no moment: two identical fills that day are kept once).
 */
export type StoreTally = { onFile: number; moves: StatusMove[]; dayKeyed: number };
export const newTally = (): StoreTally => ({ onFile: 0, moves: [], dayKeyed: 0 });

/** The most moves an audit row lists one by one in its details; the summary names the first few. */
const MOVES_LISTED = 200;
const MOVES_NAMED = 5;

/**
 * A read's status moves and day-keyed purchases in words, for its one audit row (Fuel review 5.1, Chris 2026-12-07): the summary names the first few moves with the money change ("Unit 101
 * 2026-12-03 pending to settled, $400.00 to $412.37"), the rest are counted, and the details list every move (up to MOVES_LISTED).
 */
export function tallyWords(t: StoreTally, nameOf: (vehicleId: string | null) => string): { summary: string; after: Record<string, string> } {
  const line = (m: StatusMove) => `${nameOf(m.vehicleId)} ${m.on} ${STATUS_LABEL[m.from].toLowerCase()} to ${STATUS_LABEL[m.to].toLowerCase()}${m.was !== m.now ? `, $${m.was.toFixed(2)} to $${m.now.toFixed(2)}` : ""}`;
  const n = t.moves.length;
  const moved = n === 0 ? "" : `; ${n} ${n === 1 ? "purchase" : "purchases"} moved on: ${t.moves.slice(0, MOVES_NAMED).map(line).join(", ")}${n > MOVES_NAMED ? ` and ${n - MOVES_NAMED} more` : ""}`;
  const days = t.dayKeyed === 0 ? "" : `; ${t.dayKeyed} ${t.dayKeyed === 1 ? "purchase" : "purchases"} with no id or time from the card (identical fills on one day are kept once)`;
  const after: Record<string, string> = Object.fromEntries(t.moves.slice(0, MOVES_LISTED).map((m, i) => [`Moved on ${i + 1}`, line(m)]));
  if (n > MOVES_LISTED) after["Moved on, not listed"] = String(n - MOVES_LISTED);
  return { summary: moved + days, after };
}
/** Purchases kept per round trip: one key read, one file-copy read and one insert each (Fuel review 3.2). */
const STORE_CHUNK = 2_000;

/**
 * Keep a batch of purchases for one truck, tied to a load when one is given. Re-reading the same purchases fills in only what is missing (a load tie, the state, the product, the moment) and
 * moves the status as `nextStatus` allows; a purchase that settles out of pending takes the settled figures, since nothing can have been deducted from it yet. Returns how many were new.
 *
 * A new purchase that is a fill a file already brought in for this truck (same day, charge and gallons: lib/fuel-match.ts) is not kept a second time (Fuel review 1.3); `tally.onFile` counts them.
 */
export async function storePurchases(provider: string, purchases: PurchaseIn[], where: { workspaceId: string; vehicleId: string | null; loadFor?: (on: string) => string | null }, tally?: StoreTally): Promise<number> {
  return storeBatch(provider, where.workspaceId, purchases.map((p) => ({ p, vehicleId: where.vehicleId, loadId: where.loadFor?.(p.on) ?? null })), tally);
}

/**
 * `storePurchases` for many trucks at once (Fuel review 3.2): per STORE_CHUNK purchases, one read of the keys already kept, one read of the file copies, one insert of the new ones, and an
 * update only for a kept purchase that has something to fill in or a status to move. The same purchase twice in one read is kept once. Returns how many were new.
 */
export async function storeBatch(provider: string, workspaceId: string, items: readonly StoreItem[], tally?: StoreTally): Promise<number> {
  let fresh = 0;
  for (let i = 0; i < items.length; i += STORE_CHUNK) fresh += await storeChunk(provider, workspaceId, items.slice(i, i + STORE_CHUNK), tally);
  return fresh;
}

async function storeChunk(provider: string, workspaceId: string, items: readonly StoreItem[], tally?: StoreTally): Promise<number> {
  if (items.length === 0) return 0;
  // Each purchase's key, and for an id-less one with a moment also its old day key (kept before Fuel review 5.1).
  const keys = new Set<string>();
  for (const { p } of items) {
    keys.add(externalOf(p));
    if (!p.id) keys.add(dayKeyOf(p));
  }
  const kept = await prisma.fuelTransaction.findMany({
    where: { workspaceId, provider, externalId: { in: [...keys] } },
    select: { id: true, externalId: true, loadId: true, purchaseState: true, purchaseCity: true, product: true, purchasedAt: true, status: true, settlementId: true, amount: true }
  });
  const byKey = new Map(kept.map((r) => [r.externalId, r]));
  // A row kept under an old day key answers to one id-less purchase of this read only. Purchases whose own key is kept are matched first, so the old row is left for one that has none:
  // the same purchase takes it on every read, however the card orders them.
  const had = new Map<string, (typeof kept)[number]>();
  const taken = new Set<string>();
  const ownFirst = [...items.filter((x) => byKey.has(externalOf(x.p))), ...items.filter((x) => !byKey.has(externalOf(x.p)))];
  for (const { p } of ownFirst) {
    const key = externalOf(p);
    const own = byKey.get(key);
    if (own) {
      had.set(key, own);
      taken.add(key);
      continue;
    }
    if (p.id || dayKeyed(p)) continue;
    const old = dayKeyOf(p);
    const r = byKey.get(old);
    if (r && !taken.has(old)) {
      taken.add(old);
      had.set(key, r);
    }
  }
  const onFile = await fileCopies(provider, workspaceId, items, had);
  const creates: Prisma.FuelTransactionCreateManyInput[] = [];
  const queued = new Set<string>();
  for (const [i, { p, vehicleId, loadId }] of items.entries()) {
    const externalId = externalOf(p);
    if (tally && dayKeyed(p)) tally.dayKeyed += 1;
    const place = whereOf(p);
    const product: FuelProduct = p.product ?? "unknown";
    const status: FuelStatus = p.status ?? "settled";
    const purchasedAt = instantOf(p.purchasedAt);
    const money = { gallons: dec(p.gallons), pricePerGallon: dec(p.pricePerGallon), discountPerGallon: dec(p.discountPerGallon), discount: dec(p.discount), amount: new Prisma.Decimal(p.amount) };
    const h = had.get(externalId);
    if (h) {
      const moved = nextStatus(h.status, status);
      const data: Prisma.FuelTransactionUncheckedUpdateInput = {
        ...(!h.loadId && loadId ? { loadId } : {}),
        ...(h.purchaseState == null && place.state ? { purchaseState: place.state, purchaseCity: h.purchaseCity ?? place.city } : {}),
        ...(h.product === "unknown" && product !== "unknown" ? { product } : {}),
        ...(h.purchasedAt == null && purchasedAt ? { purchasedAt } : {}),
        ...(moved ? { status: moved } : {}),
        ...(moved === "settled" && h.settlementId == null ? money : {})
      };
      if (Object.keys(data).length > 0) await prisma.fuelTransaction.update({ where: { id: h.id }, data });
      if (moved && tally) tally.moves.push({ vehicleId, on: p.on.slice(0, 10), from: h.status as FuelStatus, to: moved, was: num(h.amount), now: moved === "settled" && h.settlementId == null ? p.amount : num(h.amount) });
      continue;
    }
    if (queued.has(externalId)) continue;
    if (onFile.has(i)) {
      if (tally) tally.onFile += 1;
      continue;
    }
    queued.add(externalId);
    creates.push({ workspaceId, provider, externalId, vehicleId, loadId, postedAt: postedOf(p.on), location: p.location ?? null, purchaseState: place.state, purchaseCity: place.city, product, ...(p.taxPaid != null ? { taxPaid: p.taxPaid } : {}), purchasedAt, status, ...money });
  }
  if (creates.length === 0) return 0;
  // A second read racing this one may have kept some first: those are skipped, not doubled (the key is unique).
  return (await prisma.fuelTransaction.createMany({ data: creates, skipDuplicates: true })).count;
}

/**
 * Which of these purchases a file import already kept for the same truck: the CSV side of the same check (fuel-import.ts `onCard`), one read for every truck and day in the batch, paired truck
 * by truck and day by day. None for a purchase on no truck, one already kept under its own id (it stays the card's), or when this is the file.
 */
async function fileCopies(provider: string, workspaceId: string, items: readonly StoreItem[], had: ReadonlyMap<string, unknown>): Promise<Set<number>> {
  if (provider === "csv") return new Set();
  const fresh = items.map((x, i) => ({ x, i })).filter((c) => c.x.vehicleId != null && !had.has(externalOf(c.x.p)));
  if (fresh.length === 0) return new Set();
  const kept = await prisma.fuelTransaction.findMany({
    where: { workspaceId, provider: "csv", vehicleId: { in: [...new Set(fresh.map((c) => c.x.vehicleId!))] }, postedAt: { in: [...new Set(fresh.map((c) => c.x.p.on.slice(0, 10)))].map(postedOf) } },
    select: { vehicleId: true, postedAt: true, gallons: true, amount: true }
  });
  if (kept.length === 0) return new Set();
  const slot = (vehicleId: string | null, day: string) => `${vehicleId}|${day}`;
  const keptBy = new Map<string, FillKey[]>();
  for (const k of kept) {
    const key: FillKey = { vehicleId: k.vehicleId, day: k.postedAt.toISOString().slice(0, 10), gallons: numOrNull(k.gallons), amount: num(k.amount) };
    pushTo(keptBy, slot(key.vehicleId, key.day), key);
  }
  const freshBy = new Map<string, Array<{ key: FillKey; i: number }>>();
  for (const c of fresh) {
    const key: FillKey = { vehicleId: c.x.vehicleId, day: c.x.p.on.slice(0, 10), gallons: c.x.p.gallons ?? null, amount: c.x.p.amount };
    pushTo(freshBy, slot(key.vehicleId, key.day), { key, i: c.i });
  }
  const out = new Set<number>();
  for (const [s, list] of freshBy) {
    const k = keptBy.get(s);
    if (!k) continue;
    for (const j of pairFills(list.map((l) => l.key), k).keys()) out.add(list[j]!.i);
  }
  return out;
}

export type FuelSync =
  | {
      ok: true;
      trucks: number;
      /** Card accounts read (one call each, Fuel review 3.2). */
      accounts: number;
      purchases: number;
      fresh: number;
      /** New card purchases left out because a file import already kept them (Fuel review 1.3). */
      onFile: number;
      /** Kept purchases this read moved on (pending to settled, settled to void), each named in the run's audit (Fuel review 5.1). */
      moved: number;
      /** Purchases the card gave with no id and no time: two identical fills on one day are kept once (Fuel review 5.1). */
      dayKeyed: number;
      /** Purchases on a card account shared by several trucks for a unit none of them is named: left out, and the units named (Chris, 2026-12-07). */
      unmatched: { purchases: number; units: string[] };
      /** Card accounts that could not be read this time, in words ("…1234 (Unit 101)"). Partner Issues lists them until they read again. */
      unreached: string[];
      /** The person's terminals in words when they are limited ("Dallas terminal"), else null. */
      only: string | null;
    }
  | { ok: false; error: string; code?: string };

const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const DAY = 86_400_000;

/**
 * Which load each truck's purchase on a given day was bought on: the truck's load whose stops, a day either side, cover the day (the nearest middle when two do), or null. Reads every one of
 * these trucks' loads with a stop from five days before `since` on, in one go (Fuel review 3.2), and answers from memory. Shared by the card read and the CSV import.
 */
export async function loadTiesFor(workspaceId: string, vehicleIds: readonly string[], since: Date): Promise<(vehicleId: string | null, on: string) => string | null> {
  const ids = [...new Set(vehicleIds)];
  if (ids.length === 0) return () => null;
  const loads = await prisma.load.findMany({
    where: { workspaceId, vehicleId: { in: ids }, deletedAt: null, status: { in: ["accepted", "in_progress", "completed"] }, stops: { some: { timeWindowEarliest: { gte: new Date(since.getTime() - 5 * DAY) } } } },
    select: { id: true, vehicleId: true, stops: { select: { timeWindowEarliest: true, timeWindowLatest: true } } }
  });
  const spans = new Map<string, Array<{ id: string; from: number; to: number }>>();
  for (const l of loads) {
    const times = l.stops.flatMap((s) => [s.timeWindowEarliest, s.timeWindowLatest]).filter((d): d is Date => d != null).map((d) => d.getTime());
    if (times.length === 0 || l.vehicleId == null) continue;
    pushTo(spans, l.vehicleId, { id: l.id, from: Math.min(...times) - DAY, to: Math.max(...times) + DAY });
  }
  return (vehicleId: string | null, on: string) => {
    if (vehicleId == null) return null;
    const at = postedOf(on).getTime();
    const hit = (spans.get(vehicleId) ?? []).filter((s) => at >= s.from && at <= s.to).sort((a, b) => gap(at, (a.from + a.to) / 2) - gap(at, (b.from + b.to) / 2))[0];
    return hit?.id ?? null;
  };
}

/** `loadTiesFor` for one truck. */
export async function loadTieFor(workspaceId: string, vehicleId: string, since: Date): Promise<(on: string) => string | null> {
  const tie = await loadTiesFor(workspaceId, [vehicleId], since);
  return (on: string) => tie(vehicleId, on);
}

/** The most days one read goes back. The card company's own limits are its own; this keeps one click from asking for years. */
export const FUEL_MAX_DAYS = 120;

/** How many card accounts one read asks at once (Chris, Fuel review 3.2): quicker for a fleet of contractors on their own accounts, and gentle on a company whose limits are not published. */
export const CARD_READS_AT_ONCE = 4;
/** The sync cursor that keeps how a card account's last read went (provider, this stream): Partner Issues lists one whose last read failed until it reads again. */
export const cardStream = (accountId: string) => `fuel_card:${accountId}`;
/** A card account in words: its last four, and the trucks on it. */
const accountWords = (accountId: string, names: readonly (string | null)[]) => {
  const n = names.map((x) => x ?? "a truck");
  return `…${accountId.slice(-4)} (${n.slice(0, 3).join(", ")}${n.length > 3 ? ` and ${n.length - 3} more` : ""})`;
};
const NOT_READY = new Set(["not_configured", "not_connected", "not_implemented"]);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Runs `fn` over `list`, `size` at a time, answers in the list's order. */
async function inBatches<T, R>(list: readonly T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(list.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, list.length) }, async () => {
      while (next < list.length) {
        const i = next++;
        out[i] = await fn(list[i]!);
      }
    })
  );
  return out;
}

/**
 * Read the last `days` of purchases for every truck that has a fuel card set, and keep them (Fuel review 3.2). Trucks are grouped by card account and each account is read once, CARD_READS_AT_ONCE
 * at a time, then its purchases are shared out: an account with one truck gives that truck everything on it (a renamed truck loses nothing); an account several trucks share gives each the
 * purchases for its unit, and a purchase for a unit none of them is named is left out and named. Every truck's load ties are read in one go and every purchase kept in bulk.
 *
 * An account that cannot be reached is named, kept on its sync cursor (Partner Issues lists it until it reads again), and the rest are still read. A refusal that applies to every call of a
 * company (no keys, not connected, not built) stops the run with that reason when no account could be read at all.
 */
export async function syncFuelCards(days: number, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<FuelSync> {
  const span = Math.min(Math.max(1, whole(days)), FUEL_MAX_DAYS);
  const since = new Date(now.getTime() - span * DAY);
  // Only the trucks of the person's terminals (Fuel review 1.1): a person limited to one terminal reads that terminal's cards, and the run says so.
  const scope = await allowedFor(workspaceId, allowed);
  const only = scopeWords(scope);
  const trucks = await prisma.vehicle.findMany({
    where: { workspaceId, archivedAt: null, ...truckInScope(scope), costProfile: { fuelCardAccountId: { not: null } } },
    select: { id: true, name: true, costProfile: { select: { fuelCardProvider: true, fuelCardAccountId: true } } },
    orderBy: { name: "asc" },
    take: 2000
  });
  if (trucks.length === 0) return { ok: false, error: only ? `No truck in your terminals (${only}) has a fuel card set. Add one on the truck's page.` : "No truck has a fuel card set. Add one on the truck's page." };
  const zone = await workspaceTimezone(workspaceId);

  // One call per card account (the company asked for, and the account).
  const accounts = new Map<string, { requested: string | null; accountId: string; trucks: Array<{ id: string; name: string | null }> }>();
  for (const t of trucks) {
    const requested = t.costProfile!.fuelCardProvider ?? null;
    const accountId = t.costProfile!.fuelCardAccountId!;
    const key = `${requested ?? ""}\u0000${accountId}`;
    const a = accounts.get(key) ?? { requested, accountId, trucks: [] };
    a.trucks.push({ id: t.id, name: t.name });
    accounts.set(key, a);
  }
  const calls = await inBatches([...accounts.values()], CARD_READS_AT_ONCE, async (a) => ({
    a,
    ...(await callPartner("fuel_card", a.requested, { vehicleName: a.trucks.length === 1 ? a.trucks[0]!.name : null, vehicleNames: a.trucks.map((t) => t.name ?? ""), accountId: a.accountId, since: dayOf(since), until: dayOf(now), asOf: now.getTime(), zone }, workspaceId))
  }));

  const unreached: string[] = [];
  const failed: Array<{ provider: string; stream: string; why: string }> = [];
  const goodStreams = new Map<string, string[]>();
  const items = new Map<string, StoreItem[]>();
  const unmatchedUnits = new Set<string>();
  let unmatched = 0;
  let purchases = 0;
  let read = 0;
  const pending: Array<{ provider: string; vehicleId: string; p: PurchaseIn }> = [];
  for (const { a, provider, result } of calls) {
    const words = accountWords(a.accountId, a.trucks.map((t) => t.name));
    if (!result.ok) {
      unreached.push(words);
      // A company-wide refusal (no keys, not connected) is the company's set-up, not this account: it is said, not kept as the account's failure.
      if (!NOT_READY.has(result.code) && provider) failed.push({ provider, stream: cardStream(a.accountId), why: `${words}: ${result.message ?? "the card company did not answer."}` });
      continue;
    }
    pushTo(goodStreams, provider, cardStream(a.accountId));
    read += a.trucks.length;
    const byUnit = new Map(a.trucks.map((t) => [(t.name ?? "").trim().toLowerCase(), t.id] as const));
    for (const p of result.data.purchases) {
      const vehicleId = a.trucks.length === 1 ? a.trucks[0]!.id : byUnit.get((p.unit ?? "").trim().toLowerCase());
      if (vehicleId == null) {
        unmatched += 1;
        unmatchedUnits.add(p.unit?.trim() || "no unit given");
        continue;
      }
      purchases += 1;
      pending.push({ provider, vehicleId, p });
    }
  }

  // How each account's read went, kept on its sync cursor: a failure is written (and stays listed in Partner Issues), a good read clears one written before.
  for (const f of failed) {
    await prisma.syncCursor.upsert({
      where: { workspaceId_provider_stream: { workspaceId, provider: f.provider, stream: f.stream } },
      create: { workspaceId, provider: f.provider, stream: f.stream, lastRunAt: now, lastError: f.why },
      update: { lastRunAt: now, lastError: f.why }
    });
  }
  for (const [provider, streams] of goodStreams) await prisma.syncCursor.updateMany({ where: { workspaceId, provider, stream: { in: streams }, lastError: { not: null } }, data: { lastRunAt: now, lastOkAt: now, lastError: null } });

  if (read === 0) {
    const first = calls.find((c) => !c.result.ok && NOT_READY.has(c.result.code));
    if (first && !first.result.ok) return { ok: false, error: first.result.message ?? "The fuel card could not be reached.", code: first.result.code };
    return { ok: false, error: `The fuel card could not be reached for ${unreached.slice(0, 3).join(", ")}${unreached.length > 3 ? ` and ${unreached.length - 3} more` : ""}.`, code: "upstream_error" };
  }

  const tie = await loadTiesFor(workspaceId, [...new Set(pending.map((x) => x.vehicleId))], since);
  for (const x of pending) pushTo(items, x.provider, { p: x.p, vehicleId: x.vehicleId, loadId: tie(x.vehicleId, x.p.on) });
  const tally = newTally();
  let fresh = 0;
  for (const [provider, list] of items) fresh += await storeBatch(provider, workspaceId, list, tally);
  const units = [...unmatchedUnits].sort();
  const truckName = new Map(trucks.map((t) => [t.id, t.name]));
  const words = tallyWords(tally, (id) => (id ? (truckName.get(id) ?? "A truck") : "No truck"));
  await recordAudit({
    entity: "fleet",
    action: "fuel_imported",
    summary:
      `${fresh} new fuel ${fresh === 1 ? "purchase" : "purchases"} read for ${plural(read, "truck", "trucks")} on ${plural(goodStreams.size === 0 ? 0 : [...goodStreams.values()].reduce((s, l) => s + l.length, 0), "card account", "card accounts")} (last ${span} days${only ? `, ${only} only` : ""})` +
      (tally.onFile > 0 ? `; ${tally.onFile} already imported from a file (left out)` : "") +
      (unmatched > 0 ? `; ${plural(unmatched, "purchase", "purchases")} for units not on the desk left out: ${units.slice(0, 5).join(", ")}${units.length > 5 ? ` and ${units.length - 5} more` : ""}` : "") +
      (unreached.length > 0 ? `; not reached: ${unreached.slice(0, 3).join(", ")}${unreached.length > 3 ? ` and ${unreached.length - 3} more` : ""}` : "") +
      words.summary,
    ...(Object.keys(words.after).length > 0 ? { before: null, after: words.after } : {}),
    at: now,
    workspaceId
  });
  return { ok: true, trucks: read, accounts: [...goodStreams.values()].reduce((s, l) => s + l.length, 0), purchases, fresh, onFile: tally.onFile, moved: tally.moves.length, dayKeyed: tally.dayKeyed, unmatched: { purchases: unmatched, units }, unreached, only };
}

export const FUEL_PAGE = 50;
export type FuelRow = {
  id: string;
  postedAt: Date;
  /** The moment it was bought, when the card or file gave one (shown on the fleet's clock: Fuel review 5.1). */
  purchasedAt: Date | null;
  truckId: string | null;
  truck: string | null;
  location: string | null;
  state: string | null;
  product: FuelProduct;
  status: FuelStatus;
  provider: string;
  providerName: string;
  gallons: number | null;
  pricePerGallon: number | null;
  discountPerGallon: number | null;
  discount: number | null;
  amount: number;
  loadId: string | null;
  loadNumber: string | null;
  statementId: string | null;
  statementNumber: string | null;
  /** The purchase was deducted from the driver's pay on that statement (not only on a load that is on it). */
  deducted: boolean;
  /** Its exception flags (lib/fuel-exceptions.ts): open ones, and ones a person cleared with why. */
  flags: PurchaseFlags;
};
/**
 * The period's totals, over settled purchases only (pending, declined and void ones are listed, never counted: `notCounted` says how many). `gallons` is fuel (everything but DEF) and the
 * price a gallon is what that fuel cost over those gallons; `charged` is everything the cards were charged, DEF included. `byProduct` splits the gallons, so reefer and DEF are seen apart.
 */
/** `canada`: settled purchases bought in a province, left out of every total above (Fuel review 2.1); `charged` is the amount as written, not converted. */
export type FuelTotals = { purchases: number; gallons: number; charged: number; discount: number; netPerGallon: number | null; byProduct: Partial<Record<FuelProduct, number>>; notCounted: number; canada: { purchases: number; charged: number } };

const NO_FLAGS: PurchaseFlags = { open: [], cleared: [] };
const ROW_INCLUDE = { vehicle: { select: { name: true } }, settlement: { select: { id: true, number: true, status: true } }, load: { select: { loadNumber: true, settlement: { select: { settlement: { select: { id: true, number: true, status: true } } } } } } } satisfies Prisma.FuelTransactionInclude;
const NEWEST: Prisma.FuelTransactionOrderByWithRelationInput[] = [{ postedAt: "desc" }, { id: "asc" }];

type KeptRow = Prisma.FuelTransactionGetPayload<{ include: typeof ROW_INCLUDE }>;

/** A kept purchase as the screen and the export show it, with its flags from the reading. */
function fuelRowOf(r: KeptRow, reading: FlagReading): FuelRow {
  // The statement it was deducted on comes first; failing that, the statement the load it is tied to is on.
  const direct = r.settlement && r.settlement.status !== "void" ? r.settlement : null;
  const st = direct ?? r.load?.settlement?.settlement;
  return {
    id: r.id,
    postedAt: r.postedAt,
    purchasedAt: r.purchasedAt,
    truckId: r.vehicleId,
    truck: r.vehicle?.name ?? null,
    location: r.location,
    state: r.purchaseState,
    product: r.product as FuelProduct,
    status: r.status as FuelStatus,
    provider: r.provider,
    providerName: providerName(r.provider),
    gallons: numOrNull(r.gallons),
    pricePerGallon: numOrNull(r.pricePerGallon),
    discountPerGallon: numOrNull(r.discountPerGallon),
    discount: numOrNull(r.discount),
    amount: num(r.amount),
    loadId: r.loadId,
    loadNumber: r.load?.loadNumber ?? null,
    // A statement that was voided is not a statement the load is on.
    statementId: st && st.status !== "void" ? st.id : null,
    statementNumber: st && st.status !== "void" ? st.number : null,
    deducted: direct != null,
    flags: reading.byId.get(r.id) ?? NO_FLAGS
  };
}

/** The Fuel screen's period (its first day, midnight UTC) and its filter for the terminals in view. */
function fuelView(opts: { days?: number; terminal?: Terminals }, now: Date, workspaceId: string) {
  const span = Math.min(Math.max(1, whole(opts.days ?? 30)), 366);
  const from = new Date(`${dayOf(new Date(now.getTime() - span * DAY))}T00:00:00Z`);
  const where: Prisma.FuelTransactionWhereInput = { workspaceId, postedAt: { gte: from }, ...(opts.terminal != null ? { vehicle: { terminal: terminalFilter(opts.terminal) } } : {}) };
  return { span, from, where };
}

/** The ids, newest first, of the purchases in view with an open flag: from the flag reading itself, which already holds each purchase's day and terminal (no list of every id is read). */
const flaggedInView = (reading: FlagReading, from: Date, terminal: Terminals | undefined) => inViewOf(reading, from, terminal).filter((r) => (reading.byId.get(r.id)?.open.length ?? 0) > 0).map((r) => r.id);

/**
 * The purchases of the last `days`, newest first, a page at a time (every status), with the settled totals for the whole period, the load and driver statement each is tied to, and each one's
 * exception flags. With `flagged`, only the purchases with an open flag are listed (and counted in `total`). The flag counts are for the period and terminals in view.
 *
 * Fuel review 3.1: the flags are read once, and that reading already says which of its purchases are in the period and terminals in view, so the screen counts the period with one `count`
 * and never reads every id in it. The flagged list is the reading's in-view flagged ids, newest first, a page of them read whole.
 */
export async function listFuel(opts: { days?: number; page?: number; terminal?: Terminals; flagged?: boolean } = {}, now = new Date(), workspaceId = currentWorkspaceId()): Promise<{ rows: FuelRow[]; totals: FuelTotals; flags: FlagCounts; page: number; pageSize: number; total: number }> {
  const page = Math.max(1, whole(opts.page ?? 1));
  const { from, where } = fuelView(opts, now, workspaceId);
  // Settled and not bought in Canada: litres and Canadian dollars are never added to US gallons and dollars (Fuel review 2.1).
  const counted: Prisma.FuelTransactionWhereInput = { AND: [{ ...where, status: "settled" }, NOT_CANADIAN] };
  // Flags are read for the whole fleet over a fixed span (fuel-flags.ts), then narrowed to what is in view.
  const reading = await readFlags(flagContextStart(from, now), workspaceId);
  const flagged = opts.flagged ? flaggedInView(reading, from, opts.terminal) : null;
  const [rows, total, sums, products, canada] = await Promise.all([
    flagged
      ? prisma.fuelTransaction.findMany({ where: { workspaceId, id: { in: flagged.slice((page - 1) * FUEL_PAGE, page * FUEL_PAGE) } }, include: ROW_INCLUDE, orderBy: NEWEST })
      : prisma.fuelTransaction.findMany({ where, include: ROW_INCLUDE, orderBy: NEWEST, skip: (page - 1) * FUEL_PAGE, take: FUEL_PAGE }),
    prisma.fuelTransaction.count({ where }),
    prisma.fuelTransaction.aggregate({ where: counted, _sum: { amount: true, discount: true }, _count: { _all: true } }),
    prisma.fuelTransaction.groupBy({ by: ["product"], where: counted, _sum: { gallons: true, amount: true }, orderBy: { product: "asc" } }),
    prisma.fuelTransaction.aggregate({ where: { AND: [{ ...where, status: "settled" }, CANADIAN] }, _sum: { amount: true }, _count: { _all: true } })
  ]);
  const zero = new Prisma.Decimal(0);
  const fuel = products.filter((p) => isFuelGallons(p.product));
  const gallonsD = fuel.reduce((s, p) => s.plus(p._sum.gallons ?? zero), zero);
  const fuelCharged = fuel.filter((p) => p._sum.gallons != null).reduce((s, p) => s.plus(p._sum.amount ?? zero), zero);
  const gallons = gallonsD.toDecimalPlaces(3).toNumber();
  const charged = num(sums._sum.amount);
  const byProduct: Partial<Record<FuelProduct, number>> = {};
  for (const p of products) if (p._sum.gallons != null) byProduct[p.product as FuelProduct] = num(p._sum.gallons);
  return {
    rows: rows.map((r) => fuelRowOf(r, reading)),
    totals: { purchases: sums._count._all, gallons, charged, discount: num(sums._sum.discount), netPerGallon: gallonsD.gt(0) ? fuelCharged.div(gallonsD).toDecimalPlaces(3).toNumber() : null, byProduct, notCounted: total - sums._count._all - canada._count._all, canada: { purchases: canada._count._all, charged: num(canada._sum.amount) } },
    flags: countFlags(reading, inViewOf(reading, from, opts.terminal).map((r) => r.id)),
    page,
    pageSize: FUEL_PAGE,
    total: flagged ? flagged.length : total
  };
}

/**
 * The Fuel screen's purchases for a file (Fuel review 3.1): the same period, terminals and Flagged tab, newest first, up to `cap`, in one pass: one flag reading and one read of the rows (with
 * their truck, load and statement), however many there are. `cut` says the period held more than `cap`; `completeFrom` is the flag reading's own limit (fuel-flags.ts).
 */
export async function fuelExportRows(opts: { days?: number; terminal?: Terminals; flagged?: boolean }, cap: number, now = new Date(), workspaceId = currentWorkspaceId()): Promise<{ rows: FuelRow[]; cut: boolean; completeFrom: string | null }> {
  const { from, where } = fuelView(opts, now, workspaceId);
  const reading = await readFlags(flagContextStart(from, now), workspaceId);
  const flagged = opts.flagged ? flaggedInView(reading, from, opts.terminal) : null;
  const got = flagged
    ? await prisma.fuelTransaction.findMany({ where: { workspaceId, id: { in: flagged.slice(0, cap) } }, include: ROW_INCLUDE, orderBy: NEWEST })
    : await prisma.fuelTransaction.findMany({ where, include: ROW_INCLUDE, orderBy: NEWEST, take: cap + 1 });
  const cut = flagged ? flagged.length > cap : got.length > cap;
  return { rows: got.slice(0, cap).map((r) => fuelRowOf(r, reading)), cut, completeFrom: reading.completeFrom };
}
