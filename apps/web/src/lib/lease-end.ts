/**
 * Escrow back when a lease ends (settlements plan 3.3; 49 CFR 376.12(k)(6)): the fund is returned no later than 45 days from the day the lease ended. Pure. That day is typed by a person: it is
 * not always the day someone took the driver out of service.
 */
export const ESCROW_RETURN_DAYS = 45;
/** Amber from this many days before it is due. */
export const ESCROW_SOON_DAYS = 10;

const DAY_MS = 86_400_000;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const utc = (ymd: string) => Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(5, 7)) - 1, Number(ymd.slice(8, 10)));
export const isRealDay = (s: unknown): s is string => typeof s === "string" && YMD.test(s) && new Date(utc(s)).toISOString().slice(0, 10) === s;

export const escrowDueBy = (endedOn: string): string => new Date(utc(endedOn) + ESCROW_RETURN_DAYS * DAY_MS).toISOString().slice(0, 10);
/** Days from one date to another (negative when it has passed). */
export const daysBetween = (from: string, to: string): number => (utc(to) - utc(from)) / DAY_MS;

export type EscrowReturn = { endedOn: string | null; dueBy: string | null; daysLeft: number | null; state: "unknown" | "ok" | "soon" | "late" };
export function escrowReturn(endedOn: string | null, today: string): EscrowReturn {
  if (!endedOn) return { endedOn: null, dueBy: null, daysLeft: null, state: "unknown" };
  const dueBy = escrowDueBy(endedOn);
  const daysLeft = daysBetween(today, dueBy);
  return { endedOn, dueBy, daysLeft, state: daysLeft < 0 ? "late" : daysLeft <= ESCROW_SOON_DAYS ? "soon" : "ok" };
}

const dayText = (ymd: string) => new Date(utc(ymd)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
/** "due back by Jan 13, 2027", "was due back by ...", "due back, lease end not entered". */
export const escrowReturnText = (r: EscrowReturn): string => (r.dueBy == null ? "due back, lease end date not entered" : `${r.state === "late" ? "was " : ""}due back by ${dayText(r.dueBy)}`);
export const leaseEndText = (endedOn: string): string => `Lease ended ${dayText(endedOn)}`;

/** The day a lease ended, as typed: a real day, and one that has come. */
export function checkLeaseEnd(typed: unknown, today: string): { ok: true; day: string } | { ok: false; error: string } {
  const s = typeof typed === "string" ? typed.trim() : "";
  if (!isRealDay(s)) return { ok: false, error: "The day the lease ended." };
  if (s > today) return { ok: false, error: "That day has not come yet." };
  if (s < "2000-01-01") return { ok: false, error: "Check the year." };
  return { ok: true, day: s };
}
