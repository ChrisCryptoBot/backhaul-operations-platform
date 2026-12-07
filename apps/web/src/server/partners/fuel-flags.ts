import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { clearsTogether, FLAG_LABEL, fuelFlags, isFlagCode, type Flag, type FlagCode, type FlagRow } from "@/lib/fuel-exceptions";
import { isCanadian } from "@/lib/fuel-normalize";
import { recordAudit } from "@/server/tl/audit";
import { numOrNull, num } from "@/server/tl/convert";
import { currentActor } from "@/server/tl/identity";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { allowedFor } from "@/server/tl/scope";
import { termList, type Terminals } from "@/lib/scope";
import { fuelInScope, OUT_OF_SCOPE_PURCHASE } from "./fuel-scope";

/**
 * Fuel exception flags, read from the database (lib/fuel-exceptions.ts says what a flag is). A purchase's flags are worked out against the whole fleet's purchases of at least the last
 * FLAG_CONTEXT_DAYS, never against what one screen happens to show: the same purchase has the same flags in every period and every terminal view. The screen then filters rows and counts to
 * its own period and terminals. A person clears a flag with a reason (one FuelFlagReview per purchase and flag code), and can reopen it; both are audited.
 */
export const FLAG_CONTEXT_DAYS = 120;
/**
 * The most purchases one flag reading takes in (the newest ones); a fleet with more is told from which day its flags are complete. Chosen by measurement (Fuel review 3.1,
 * tests/perf/fuel-scale.perf.test.ts on the scale database, 2026-12-07): 1.3 s at 20,000, 1.6 s at 30,000, 2.9 s at 40,000. The read must stay under 2 s, so 30,000: about 120 days of a
 * 500-truck fleet's fills, the flag context's own span.
 */
export const FLAG_MAX_ROWS = 30_000;
const DAY = 86_400_000;

export type ClearedFlag = Flag & { note: string; by: string; at: Date };
export type PurchaseFlags = { open: Flag[]; cleared: ClearedFlag[] };
/** One purchase the reading took in, newest first: enough to say whether it is in a screen's period and terminals without asking the database again (Fuel review 3.1). */
export type ReadRow = { id: string; at: number; truck: boolean; terminal: string | null };
/** `completeFrom`: when the reading was cut at its row limit, the first day (YYYY-MM-DD) whose purchases all made it in; null when nothing was cut. */
export type FlagReading = { byId: Map<string, PurchaseFlags>; tankUnknownIds: Set<string>; partial: boolean; rows: ReadRow[]; completeFrom: string | null };

/** The day a flag reading starts: the period's first day, or FLAG_CONTEXT_DAYS back, whichever is earlier. */
export const flagContextStart = (viewStart: Date, now: Date): Date => new Date(Math.min(viewStart.getTime(), now.getTime() - FLAG_CONTEXT_DAYS * DAY));

/**
 * Every purchase's flags from `from` on, for the whole fleet, with what a person has cleared. `max` is the row limit (FLAG_MAX_ROWS; the scale test measures others). `to` (exclusive) bounds
 * the read at the other end: IFTA reads one quarter's own purchases this way when the fleet has more than one reading takes (IFTA review M3). Fuel's own reads pass none.
 */
export async function readFlags(from: Date, workspaceId = currentWorkspaceId(), max = FLAG_MAX_ROWS, to?: Date): Promise<FlagReading> {
  const posted = to ? { gte: from, lt: to } : { gte: from };
  // The purchases flat, and their trucks and clearances each in a read of their own (Fuel review 3.1): read as relations, every purchase id was bound into the clearance query, which at 20,000
  // purchases cost seconds for a list that is nearly always short.
  const [rows, trucks, reviews] = await Promise.all([
    prisma.fuelTransaction.findMany({
      where: { workspaceId, postedAt: posted },
      select: { id: true, vehicleId: true, product: true, status: true, gallons: true, amount: true, pricePerGallon: true, discountPerGallon: true, discount: true, purchasedAt: true, postedAt: true, purchaseState: true },
      orderBy: [{ postedAt: "desc" }, { id: "asc" }],
      take: max + 1
    }),
    prisma.vehicle.findMany({ where: { workspaceId }, select: { id: true, tankCapacityGallons: true, terminal: true } }),
    prisma.fuelFlagReview.findMany({ where: { workspaceId, fuelTransaction: { postedAt: posted } }, select: { fuelTransactionId: true, code: true, note: true, reviewedBy: true, reviewedAt: true } })
  ]);
  const truckOf = new Map(trucks.map((t) => [t.id, t]));
  const reviewsOf = new Map<string, typeof reviews>();
  for (const v of reviews) {
    const list = reviewsOf.get(v.fuelTransactionId);
    if (list) list.push(v);
    else reviewsOf.set(v.fuelTransactionId, [v]);
  }
  const partial = rows.length > max;
  const kept = rows.slice(0, max).map((r) => ({ ...r, vehicle: r.vehicleId ? (truckOf.get(r.vehicleId) ?? null) : null, flagReviews: reviewsOf.get(r.id) ?? [] }));
  // Cut at the limit: the oldest day kept may have lost some of its purchases, so the flags are whole from the day after it.
  const oldest = kept[kept.length - 1]?.postedAt;
  const completeFrom = partial && oldest ? new Date(Date.parse(`${oldest.toISOString().slice(0, 10)}T00:00:00Z`) + DAY).toISOString().slice(0, 10) : null;
  const { flags } = fuelFlags(
    kept.map((r) => ({
      id: r.id,
      vehicleId: r.vehicleId,
      tankGallons: numOrNull(r.vehicle?.tankCapacityGallons ?? null),
      product: r.product,
      status: r.status,
      gallons: numOrNull(r.gallons),
      amount: num(r.amount),
      pricePerGallon: numOrNull(r.pricePerGallon),
      discountPerGallon: numOrNull(r.discountPerGallon),
      discount: numOrNull(r.discount),
      at: r.purchasedAt?.getTime() ?? null,
      day: r.postedAt.toISOString().slice(0, 10),
      state: r.purchaseState
    }))
  );
  const byId = new Map<string, PurchaseFlags>();
  const tankUnknownIds = new Set<string>();
  for (const r of kept) {
    // A fill bought in Canada is never checked against a tank size (its gallons may be litres), so it is not one the missing tank size kept from being checked (Fuel review 2.1).
    if (r.product === "road_diesel" && r.vehicleId && r.gallons != null && r.vehicle?.tankCapacityGallons == null && r.status !== "declined" && r.status !== "void" && !isCanadian(r.purchaseState)) tankUnknownIds.add(r.id);
    const all = flags.get(r.id) ?? [];
    if (all.length === 0) continue;
    const reviewed = new Map(r.flagReviews.map((v) => [v.code, v]));
    const open: Flag[] = [];
    const cleared: ClearedFlag[] = [];
    for (const f of all) {
      const v = reviewed.get(f.code);
      if (v) cleared.push({ ...f, note: v.note, by: v.reviewedBy, at: v.reviewedAt });
      else open.push(f);
    }
    byId.set(r.id, { open, cleared });
  }
  return { byId, tankUnknownIds, partial, completeFrom, rows: kept.map((r) => ({ id: r.id, at: r.postedAt.getTime(), truck: r.vehicleId != null, terminal: r.vehicle?.terminal ?? null })) };
}

/**
 * The reading's purchases (newest first) in a screen's period and terminals: the same test the database makes for `postedAt >= from` and `vehicle: { terminal: terminalFilter(t) }` (exact
 * names; a purchase on no truck only when no terminal is picked), so a screen needs no list of every id in its period (Fuel review 3.1).
 */
export function inViewOf(reading: FlagReading, from: Date, terminal: Terminals | undefined): ReadRow[] {
  const list = terminal == null ? null : termList(terminal);
  const since = from.getTime();
  return reading.rows.filter((r) => r.at >= since && (list == null || (r.truck && r.terminal != null && list.includes(r.terminal))));
}

export type FlagCounts = { open: number; purchases: number; byCode: Partial<Record<FlagCode, number>>; cleared: number; tankUnknown: number; partial: boolean; completeFrom: string | null };

/** The counts for the purchases in view (`ids`: the period and terminals on screen). */
export function countFlags(reading: FlagReading, ids: Iterable<string>): FlagCounts {
  const out: FlagCounts = { open: 0, purchases: 0, byCode: {}, cleared: 0, tankUnknown: 0, partial: reading.partial, completeFrom: reading.completeFrom };
  for (const id of ids) {
    if (reading.tankUnknownIds.has(id)) out.tankUnknown += 1;
    const f = reading.byId.get(id);
    if (!f) continue;
    if (f.open.length > 0) out.purchases += 1;
    out.open += f.open.length;
    out.cleared += f.cleared.length;
    for (const x of f.open) out.byCode[x.code] = (out.byCode[x.code] ?? 0) + 1;
  }
  return out;
}

/**
 * The flags purchases not kept yet would open if they were (Fuel review 4.2: the import preview says them before Import). Read against the fleet's kept purchases around them, in the same
 * context a kept purchase's flags are read in, so a file row that doubles a kept fill is "Possible duplicate" here as it will be on Fuel. `rows` carry the caller's own ids and their truck; the
 * truck's tank size is read here. Keyed by those ids; a row with no flag is not in the map.
 */
export async function flagsIfKept(rows: ReadonlyArray<Omit<FlagRow, "tankGallons">>, workspaceId = currentWorkspaceId(), now = new Date()): Promise<Map<string, Flag[]>> {
  if (rows.length === 0) return new Map();
  const first = rows.reduce((m, r) => (r.day < m ? r.day : m), rows[0]!.day);
  const from = flagContextStart(new Date(Date.parse(`${first}T00:00:00Z`) - DAY), now);
  const [kept, trucks] = await Promise.all([
    prisma.fuelTransaction.findMany({
      where: { workspaceId, postedAt: { gte: from } },
      select: { id: true, vehicleId: true, product: true, status: true, gallons: true, amount: true, pricePerGallon: true, discountPerGallon: true, discount: true, purchasedAt: true, postedAt: true, purchaseState: true },
      orderBy: [{ postedAt: "desc" }, { id: "asc" }],
      take: FLAG_MAX_ROWS
    }),
    prisma.vehicle.findMany({ where: { workspaceId }, select: { id: true, tankCapacityGallons: true } })
  ]);
  const tank = new Map(trucks.map((t) => [t.id, numOrNull(t.tankCapacityGallons)]));
  const tankOf = (id: string | null) => (id ? (tank.get(id) ?? null) : null);
  const { flags } = fuelFlags([
    ...kept.map((r) => ({ id: r.id, vehicleId: r.vehicleId, tankGallons: tankOf(r.vehicleId), product: r.product, status: r.status, gallons: numOrNull(r.gallons), amount: num(r.amount), pricePerGallon: numOrNull(r.pricePerGallon), discountPerGallon: numOrNull(r.discountPerGallon), discount: numOrNull(r.discount), at: r.purchasedAt?.getTime() ?? null, day: r.postedAt.toISOString().slice(0, 10), state: r.purchaseState })),
    ...rows.map((r) => ({ ...r, tankGallons: tankOf(r.vehicleId) }))
  ]);
  return new Map(rows.flatMap((r): Array<[string, Flag[]]> => {
    const f = flags.get(r.id);
    return f && f.length > 0 ? [[r.id, f]] : [];
  }));
}

/**
 * The open flags of these purchases, read in the same fleet-wide context the Fuel screen uses (Fuel review 1.4): what a driver statement asks before a purchase comes off pay. A purchase with
 * none is not in the map.
 */
export async function openFlagsFor(ids: readonly string[], workspaceId = currentWorkspaceId(), now = new Date()): Promise<Map<string, Flag[]>> {
  if (ids.length === 0) return new Map();
  const first = await prisma.fuelTransaction.aggregate({ where: { workspaceId, id: { in: [...ids] } }, _min: { postedAt: true } });
  if (!first._min.postedAt) return new Map();
  const reading = await readFlags(flagContextStart(new Date(first._min.postedAt.getTime() - DAY), now), workspaceId);
  return new Map(ids.flatMap((id): Array<[string, Flag[]]> => {
    const f = reading.byId.get(id);
    return f && f.open.length > 0 ? [[id, f.open]] : [];
  }));
}

export type FlagReviewResult = { ok: true } | { ok: false; error: string };
export type FlagsReviewResult = { ok: true; cleared: number } | { ok: false; error: string };

const NOTE_MAX = 300;
/** The most purchases one "Clear N with one reason" takes: a page of the Flagged list (FUEL_PAGE), each seen on screen before it is cleared (Fuel review 4.1, Chris 2026-12-07). */
export const CLEAR_AT_ONCE = 50;

/** The reason as kept (spaces folded), or why it cannot be. */
function reasonOf(note: string): { why: string } | { error: string } {
  const why = note.trim().replace(/\s+/g, " ");
  if (why.length < 3) return { error: "Say why it is all right (a few words)." };
  if (why.length > NOTE_MAX) return { error: `Keep the reason under ${NOTE_MAX} characters.` };
  return { why };
}

/** The purchase's flags as they stand now (read in the same context the Fuel screen uses for it). Only a purchase inside the person's terminals (Fuel review 1.1). */
async function flagsOf(id: string, workspaceId: string, now: Date, allowed: Terminals) {
  const p = await prisma.fuelTransaction.findFirst({ where: { id, workspaceId, ...fuelInScope(allowed) }, select: { id: true, postedAt: true, location: true, vehicle: { select: { name: true } }, amount: true } });
  if (!p) return null;
  const reading = await readFlags(flagContextStart(new Date(p.postedAt.getTime() - DAY), now), workspaceId);
  return { purchase: p, flags: reading.byId.get(id) ?? { open: [], cleared: [] } };
}

const what = (p: { postedAt: Date; location: string | null; vehicle: { name: string | null } | null; amount: Prisma.Decimal }) => `${p.vehicle?.name ?? "Fuel"} ${p.postedAt.toISOString().slice(0, 10)}${p.location ? `, ${p.location}` : ""} ($${num(p.amount).toFixed(2)})`;

/** Clear one open flag on one purchase, with why. Only that flag: any other flag on the purchase stays open. */
export async function clearFuelFlag(id: string, code: string, note: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<FlagReviewResult> {
  if (!isFlagCode(code)) return { ok: false, error: "That is not a fuel flag." };
  const reason = reasonOf(note);
  if ("error" in reason) return { ok: false, error: reason.error };
  const why = reason.why;
  const got = await flagsOf(id, workspaceId, now, await allowedFor(workspaceId, allowed));
  if (!got) return { ok: false, error: OUT_OF_SCOPE_PURCHASE };
  const flag = got.flags.open.find((f) => f.code === code);
  if (!flag) return { ok: false, error: got.flags.cleared.some((f) => f.code === code) ? "That flag is already cleared." : "That purchase does not have that flag now." };
  const by = currentActor();
  try {
    await prisma.$transaction(async (tx) => {
      await tx.fuelFlagReview.create({ data: { workspaceId, fuelTransactionId: id, code, note: why, reviewedBy: by, reviewedAt: now } });
      await recordAudit({ entity: "fleet", entityId: id, action: "fuel_flag_cleared", summary: `Fuel flag "${FLAG_LABEL[code]}" cleared on ${what(got.purchase)}`, reason: why, before: { Flag: FLAG_LABEL[code], Detail: flag.detail }, after: { Flag: `${FLAG_LABEL[code]} (cleared)`, Why: why }, at: now, workspaceId }, tx);
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { ok: false, error: "That flag is already cleared." };
    throw e;
  }
  return { ok: true };
}

/**
 * Clear one flag on several purchases with one reason (Fuel review 4.1): the ticks on a page of the Flagged list, for a flag that may be cleared together (`clearsTogether`). All or nothing: a
 * purchase outside the person's terminals, or one whose flag is no longer open (someone else cleared it, or a re-read changed it), stops the whole clear, so the reason is never written against
 * purchases nobody looked at. One FuelFlagReview and one audit row per purchase, in one transaction.
 */
export async function clearFuelFlags(ids: readonly string[], code: string, note: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<FlagsReviewResult> {
  if (!isFlagCode(code)) return { ok: false, error: "That is not a fuel flag." };
  if (!clearsTogether(code)) return { ok: false, error: `"${FLAG_LABEL[code]}" is cleared one purchase at a time, with the receipt checked.` };
  const list = [...new Set(ids.filter((i): i is string => typeof i === "string" && i.length > 0))];
  if (list.length === 0) return { ok: false, error: "Tick the purchases to clear." };
  if (list.length > CLEAR_AT_ONCE) return { ok: false, error: `Clear at most ${CLEAR_AT_ONCE} purchases at once.` };
  const reason = reasonOf(note);
  if ("error" in reason) return { ok: false, error: reason.error };
  const why = reason.why;
  const scope = await allowedFor(workspaceId, allowed);
  const got = await prisma.fuelTransaction.findMany({ where: { workspaceId, id: { in: list }, ...fuelInScope(scope) }, select: { id: true, postedAt: true, location: true, vehicle: { select: { name: true } }, amount: true } });
  const away = list.length - got.length;
  if (away > 0) return { ok: false, error: away === 1 ? `${OUT_OF_SCOPE_PURCHASE} Nothing was cleared.` : `${away} of these purchases are not on this desk. Nothing was cleared.` };
  const oldest = Math.min(...got.map((p) => p.postedAt.getTime()));
  const reading = await readFlags(flagContextStart(new Date(oldest - DAY), now), workspaceId);
  const flagOf = (id: string) => reading.byId.get(id)?.open.find((f) => f.code === code);
  const gone = got.filter((p) => !flagOf(p.id));
  if (gone.length > 0) {
    const more = gone.length > 1 ? ` and ${gone.length - 1} more` : "";
    return { ok: false, error: `${what(gone[0]!)}${more} no longer ${gone.length === 1 ? "has" : "have"} "${FLAG_LABEL[code]}" open. Nothing was cleared; refresh and tick again.` };
  }
  const by = currentActor();
  try {
    await prisma.$transaction(async (tx) => {
      await tx.fuelFlagReview.createMany({ data: got.map((p) => ({ workspaceId, fuelTransactionId: p.id, code, note: why, reviewedBy: by, reviewedAt: now })) });
      for (const p of got) {
        await recordAudit({ entity: "fleet", entityId: p.id, action: "fuel_flag_cleared", summary: `Fuel flag "${FLAG_LABEL[code]}" cleared on ${what(p)} (one of ${got.length} cleared together)`, reason: why, before: { Flag: FLAG_LABEL[code], Detail: flagOf(p.id)!.detail }, after: { Flag: `${FLAG_LABEL[code]} (cleared)`, Why: why }, at: now, workspaceId }, tx);
      }
    }, { timeout: 20_000 });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { ok: false, error: "One of these was just cleared by someone else. Nothing was cleared; refresh and tick again." };
    throw e;
  }
  return { ok: true, cleared: got.length };
}

/** Undo a clearance: the flag is open again if it still applies. */
export async function reopenFuelFlag(id: string, code: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<FlagReviewResult> {
  if (!isFlagCode(code)) return { ok: false, error: "That is not a fuel flag." };
  const scope = await allowedFor(workspaceId, allowed);
  if (scope != null && !(await prisma.fuelTransaction.findFirst({ where: { id, workspaceId, ...fuelInScope(scope) }, select: { id: true } }))) return { ok: false, error: OUT_OF_SCOPE_PURCHASE };
  const review = await prisma.fuelFlagReview.findFirst({ where: { workspaceId, fuelTransactionId: id, code }, include: { fuelTransaction: { select: { postedAt: true, location: true, amount: true, vehicle: { select: { name: true } } } } } });
  if (!review) return { ok: false, error: "That flag is not cleared." };
  await prisma.$transaction(async (tx) => {
    const gone = await tx.fuelFlagReview.deleteMany({ where: { id: review.id } });
    if (gone.count === 0) return;
    await recordAudit({ entity: "fleet", entityId: id, action: "fuel_flag_reopened", summary: `Fuel flag "${FLAG_LABEL[code]}" reopened on ${what(review.fuelTransaction)}`, before: { Flag: `${FLAG_LABEL[code]} (cleared)`, Why: review.note }, after: { Flag: FLAG_LABEL[code] }, at: now, workspaceId }, tx);
  });
  return { ok: true };
}

