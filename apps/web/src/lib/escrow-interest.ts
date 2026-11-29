import { usd } from "./desk-format";
import type { DeductionLine } from "./deductions";

/**
 * Interest on the escrow held for a leased owner-operator (settlements plan 3.2; 49 CFR 376.12(k)(5)). Pure. Paid on the statement after each quarter ends, at the rate an admin entered for the
 * quarter: at least the 91-day Treasury bill yield on the quarter's first day, which is when the rule sets it. Worked on the average of the fund's daily balance, with nothing subtracted from it
 * (the rule would allow the average advance to be). It runs for as long as the carrier holds the fund, so a driver whose lease has ended is paid the quarter so far, to the day, on the statement
 * that returns it. A day counts 1/365 of the year, so a leap year never pays less. Money is whole cents; a rate is thousandths of a percent.
 */
export const INTEREST_1099_CENTS = 1000;
/** How far back a rate can be entered, this quarter and the ones before it. Interest is worked out no further back: a quarter nobody can enter a rate for could never be paid. */
export const RATE_QUARTERS = 8;
/** A fleet types the rate; more than this is a slip (0.5 typed as 50). */
export const MAX_RATE_MILLI = 25_000;

const QUARTER = /^(\d{4})-Q([1-4])$/;
const DAY_MS = 86_400_000;
const utc = (ymd: string) => Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)));
const ymdOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const addDay = (ymd: string, n = 1) => ymdOf(utc(ymd) + n * DAY_MS);
/** Days from one date to another, both counted. */
const daysIn = (from: string, to: string) => (utc(to) - utc(from)) / DAY_MS + 1;

export const isQuarter = (q: unknown): q is string => typeof q === "string" && QUARTER.test(q);
export function quarterOf(ymd: string): string {
  const m = Number(ymd.slice(5, 7));
  return `${ymd.slice(0, 4)}-Q${m <= 3 ? 1 : m <= 6 ? 2 : m <= 9 ? 3 : 4}`;
}
export function quarterBounds(q: string): { start: string; end: string } {
  const m = QUARTER.exec(q)!;
  const y = Number(m[1]);
  const n = Number(m[2]);
  return { start: ymdOf(Date.UTC(y, (n - 1) * 3, 1)), end: ymdOf(Date.UTC(y, n * 3, 0)) };
}
export const quarterLabel = (q: string): string => `Q${q.slice(6)} ${q.slice(0, 4)}`;
/** The quarter a day falls in and the ones before it, newest first. */
export function recentInterestQuarters(today: string, n: number): string[] {
  const out: string[] = [];
  let at = today;
  for (let i = 0; i < n; i++) {
    const q = quarterOf(at);
    out.push(q);
    at = addDay(quarterBounds(q).start, -1);
  }
  return out;
}

/** "5", "5.25", "4.875%" as thousandths of a percent; null when it is not one. Zero is not a rate: the rule's floor is the T-bill yield. */
export function parseInterestRate(raw: string): number | null {
  const s = raw.trim().replace(/\s*%$/, "");
  const m = /^(\d{1,2})(?:\.(\d{1,3}))?$/.exec(s);
  if (!m) return null;
  const milli = Number(m[1]) * 1000 + Number((m[2] ?? "").padEnd(3, "0") || "0");
  return milli > 0 && milli <= MAX_RATE_MILLI ? milli : null;
}
/** "5.00%", "4.875%". */
export const rateText = (milli: number): string => `${(milli / 1000).toFixed(milli % 10 === 0 ? 2 : 3)}%`;

/** One change to the fund on a day: cents into it (positive) or out of it. */
export type FundEntry = { day: string; cents: number };

/** What the fund earned from one day to another, both counted, each day on what it held at the day's end. A day it held less than nothing earns nothing. */
export function accrue(entries: readonly FundEntry[], from: string, to: string, rateMilli: number): { cents: number; averageCents: number; dayCents: number; days: number } {
  let balance = 0;
  const moves = new Map<string, number>();
  for (const e of entries) {
    if (e.day < from) balance += e.cents;
    else if (e.day <= to) moves.set(e.day, (moves.get(e.day) ?? 0) + e.cents);
  }
  let dayCents = 0;
  let at = from;
  for (const day of [...moves.keys()].sort()) {
    if (day > at) dayCents += Math.max(0, balance) * (daysIn(at, day) - 1);
    balance += moves.get(day)!;
    at = day;
  }
  dayCents += Math.max(0, balance) * daysIn(at, to);
  const days = daysIn(from, to);
  return { cents: Math.round((dayCents * rateMilli) / (100_000 * 365)), averageCents: Math.round(dayCents / days), dayCents, days };
}

/** A stretch of a quarter already paid, on a statement that stands. */
export type InterestClaim = { quarter: string; from: string; through: string };
export type InterestLine = DeductionLine & { interest: InterestClaim };

const monthDay = (ymd: string) => new Date(utc(ymd)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/**
 * The interest owed to one driver: every quarter that has ended and is not paid yet, and (when their lease has ended) the quarter so far. A stretch already paid is never paid again; the rest of
 * its quarter still is. `missing` are quarters the fund earned in that have no rate entered: owed, and not payable until one is.
 */
export function interestDue(i: { entries: readonly FundEntry[]; rates: ReadonlyMap<string, number>; claims: readonly InterestClaim[]; today: string; closing: boolean }): { lines: InterestLine[]; missing: string[] } {
  const lines: InterestLine[] = [];
  const missing: string[] = [];
  const first = i.entries.reduce<string | null>((a, e) => (a == null || e.day < a ? e.day : a), null);
  if (first == null) return { lines, missing };
  const current = quarterOf(i.today);
  const earliest = recentInterestQuarters(i.today, RATE_QUARTERS).at(-1)!;
  const begin = quarterOf(first) < earliest ? earliest : quarterOf(first);
  for (let q = begin; q <= current; q = quarterOf(addDay(quarterBounds(q).end))) {
    if (q === current && !i.closing) break;
    const b = quarterBounds(q);
    const paid = i.claims.filter((c) => c.quarter === q).reduce<string | null>((a, c) => (a == null || c.through > a ? c.through : a), null);
    const from = paid == null ? b.start : addDay(paid);
    const to = q === current ? i.today : b.end;
    if (from > to) continue;
    const rate = i.rates.get(q);
    const a = accrue(i.entries, from, to, rate ?? 0);
    if (a.dayCents === 0) continue;
    if (rate == null) missing.push(q);
    else if (a.cents > 0)
      lines.push({ deductionId: null, advanceId: null, kind: "escrow_interest", label: `Escrow interest, ${quarterLabel(q)}`, basis: `${rateText(rate)} a year on an average of ${usd(a.averageCents / 100, 2)}, ${monthDay(from)} to ${monthDay(to)}`, amount: a.cents / 100, interest: { quarter: q, from, through: to } });
  }
  return { lines, missing };
}

/** The words on a draft when a quarter's rate is not entered, or null. */
export const missingRateText = (quarters: readonly string[]): string | null =>
  quarters.length === 0 ? null : `Escrow interest for ${quarters.map(quarterLabel).join(", ")} is owed and not on this statement: no rate is entered for ${quarters.length === 1 ? "it" : "them"}. An admin enters it in Settings, Rules.`;
