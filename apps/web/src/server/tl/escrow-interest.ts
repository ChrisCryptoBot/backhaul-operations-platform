import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { interestDue, isQuarter, parseInterestRate, quarterLabel, quarterOf, RATE_QUARTERS, rateText, recentInterestQuarters, type FundEntry, type InterestClaim, type InterestLine } from "@/lib/escrow-interest";
import { toCentralLocal } from "@/lib/zoned";
import { recordAudit } from "./audit";
import { currentWorkspaceId } from "./workspace";
import { workspaceTimezone } from "./zone";

/**
 * Escrow interest for leased owner-operators (settlements plan 3.2; the rules are lib/escrow-interest.ts): the rates an admin enters, and what a statement owes each driver. A company driver's
 * escrow is not offered on statements (rule E), so neither is interest on it.
 */
type Db = Prisma.TransactionClient | typeof prisma;

const cents = (d: Prisma.Decimal): number => new Prisma.Decimal(d).times(100).toDecimalPlaces(0).toNumber();
const milli = (d: Prisma.Decimal): number => new Prisma.Decimal(d).times(1000).toDecimalPlaces(0).toNumber();
const ymd = (d: Date) => d.toISOString().slice(0, 10);

export type InterestOwed = { lines: InterestLine[]; missing: string[] };
export const NO_INTEREST: InterestOwed = { lines: [], missing: [] };

/** What each driver is owed, read for all of them at once. A fund entry is on the day its statement was finalized, or the day it was made when it has none, in the workspace's own zone. */
export async function interestOwed(db: Db, workspaceId: string, drivers: ReadonlyArray<{ driverId: string; workerType: string | null }>, now: Date): Promise<Map<string, InterestOwed>> {
  const ids = [...new Set(drivers.filter((d) => d.workerType !== "employee").map((d) => d.driverId))];
  const out = new Map<string, InterestOwed>(drivers.map((d) => [d.driverId, NO_INTEREST]));
  if (ids.length === 0) return out;
  const entries = await db.driverLedgerEntry.findMany({ where: { workspaceId, driverId: { in: ids }, kind: { in: ["escrow", "escrow_release"] } }, select: { driverId: true, amount: true, createdAt: true, settlement: { select: { finalizedAt: true } } } });
  if (entries.length === 0) return out;
  const withFund = [...new Set(entries.map((e) => e.driverId))];
  const [rates, claims, ended, tz] = await Promise.all([
    db.escrowInterestRate.findMany({ where: { workspaceId }, select: { quarter: true, rate: true } }),
    db.escrowInterestClaim.findMany({ where: { workspaceId, driverId: { in: withFund } }, select: { driverId: true, quarter: true, fromOn: true, throughOn: true } }),
    db.driver.findMany({ where: { workspaceId, id: { in: withFund }, leaseEndedOn: { not: null } }, select: { id: true, active: true } }),
    workspaceTimezone(workspaceId)
  ]);
  const day = (d: Date) => toCentralLocal(d.getTime(), tz).slice(0, 10);
  const rateOf = new Map(rates.map((r) => [r.quarter, milli(r.rate)]));
  // Drivers plan Q5: a driver brought back keeps the old lease's end while its escrow is held; once it has gone back, a new fund earns by the quarter as usual.
  const heldNow = (id: string) => entries.filter((e) => e.driverId === id).reduce((sum, e) => sum - cents(e.amount), 0) > 0;
  const closing = new Set(ended.filter((d) => !d.active || heldNow(d.id)).map((d) => d.id));
  const fund = new Map<string, FundEntry[]>();
  // Signed as on the statement: held is negative, a release positive. Into the fund is the other way round.
  for (const e of entries) fund.set(e.driverId, [...(fund.get(e.driverId) ?? []), { day: day(e.settlement?.finalizedAt ?? e.createdAt), cents: -cents(e.amount) }]);
  const paid = new Map<string, InterestClaim[]>();
  for (const c of claims) paid.set(c.driverId, [...(paid.get(c.driverId) ?? []), { quarter: c.quarter, from: ymd(c.fromOn), through: ymd(c.throughOn) }]);
  for (const id of withFund) out.set(id, interestDue({ entries: fund.get(id)!, rates: rateOf, claims: paid.get(id) ?? [], today: day(now), closing: closing.has(id) }));
  return out;
}

// ── The rates ─────────────────────────────────────────────────────────────────────────────────

export type EscrowRateRow = { quarter: string; label: string; rate: string | null; by: string | null; used: number };

/** The quarters a rate can be entered for, newest first, with what is entered and on how many statements it has been paid. */
export async function listEscrowRates(workspaceId = currentWorkspaceId(), now = new Date()): Promise<EscrowRateRow[]> {
  const today = toCentralLocal(now.getTime(), await workspaceTimezone(workspaceId)).slice(0, 10);
  const quarters = recentInterestQuarters(today, RATE_QUARTERS);
  const [rates, used] = await Promise.all([
    prisma.escrowInterestRate.findMany({ where: { workspaceId, quarter: { in: quarters } } }),
    prisma.escrowInterestClaim.groupBy({ by: ["quarter"], where: { workspaceId, quarter: { in: quarters } }, _count: { _all: true } })
  ]);
  return quarters.map((q) => {
    const r = rates.find((x) => x.quarter === q);
    return { quarter: q, label: quarterLabel(q), rate: r ? rateText(milli(r.rate)).replace("%", "") : null, by: r?.enteredBy ?? null, used: used.find((u) => u.quarter === q)?._count._all ?? 0 };
  });
}

/**
 * Enter a quarter's rate (admin). A quarter that has begun, and no earlier than the card lists: the rule sets the rate on the quarter's first day, so there is none to enter before it. Once a
 * standing statement has paid interest at it the rate stays, or two drivers would have been paid the same quarter at two rates.
 */
export async function setEscrowRate(quarter: string, typed: string, who: string, now = new Date(), workspaceId = currentWorkspaceId()): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
  const today = toCentralLocal(now.getTime(), await workspaceTimezone(workspaceId)).slice(0, 10);
  if (!isQuarter(quarter) || quarter > quarterOf(today) || !recentInterestQuarters(today, RATE_QUARTERS).includes(quarter)) return { ok: false, error: "Pick a quarter that has begun, from the list." };
  const rate = parseInterestRate(typed ?? "");
  if (rate == null) return { ok: false, error: "A percent a year, above 0 and at most 25, for example 4.875." };
  const name = who.trim().slice(0, 120) || "Admin";
  const outcome = await prisma.$transaction(async (tx) => {
    const prev = await tx.escrowInterestRate.findUnique({ where: { workspaceId_quarter: { workspaceId, quarter } } });
    if (prev && milli(prev.rate) === rate) return { ok: true as const, changed: false };
    if (prev && (await tx.escrowInterestClaim.count({ where: { workspaceId, quarter } })) > 0) return { ok: false as const, error: `${quarterLabel(quarter)} interest has been paid at ${rateText(milli(prev.rate))} already, so its rate stays. Void those statements first.` };
    const data = { rate: new Prisma.Decimal(rate).div(1000), enteredBy: name };
    await tx.escrowInterestRate.upsert({ where: { workspaceId_quarter: { workspaceId, quarter } }, create: { workspaceId, quarter, ...data }, update: data });
    await recordAudit({ entity: "settings", action: "escrow_rate_set", summary: `Escrow interest for ${quarterLabel(quarter)}: ${rateText(rate)} a year${prev ? ` (was ${rateText(milli(prev.rate))})` : ""}, by ${name}`, before: { Rate: prev ? rateText(milli(prev.rate)) : null }, after: { Rate: rateText(rate) }, at: now, workspaceId }, tx);
    return { ok: true as const, changed: true };
  });
  return outcome;
}
