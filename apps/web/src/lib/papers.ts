import { activeTz } from "./tz";
import { centralInstant, DESK_TZ } from "./zoned";
import { dayYear, shortDate } from "./desk-format";
import type { LicenseNeed } from "./clearance";

/**
 * A driver's or a trailer's dated papers in one cell: the one that runs out first, and whether that is a problem. Each paper keeps its own column too (folded until asked for) and its own line on the
 * unit's page; this is the one a dispatcher looks for. Display only: what blocks an assignment is decided on the server (clearance), never here.
 * `due`: a review that falls due (an MVR review, a Clearinghouse query) rather than a card that lapses; it is said that way.
 */
export type Paper = { name: string; expires: Date | null; due?: boolean };
export type PapersCell = { tone: "ok" | "warn" | "bad" | "muted"; text: string; title: string };

const DAY = 86_400_000;
/** The same 30 days the alert rules warn at by default (ALERT_DEFAULTS.clearanceDays). */
export const PAPERS_SOON_DAYS = 30;

const yearOf = (d: Date, tz: string) => d.toLocaleDateString("en-US", { year: "numeric", timeZone: tz });

/** "Dec 16", or "Dec 16, 2027" when it is not this year: a date without its year a year out reads as the wrong one. */
export function paperDate(d: Date, now: Date, tz: string = activeTz()): string {
  return yearOf(d, tz) === yearOf(now, tz) ? shortDate(d, tz) : dayYear(d, tz);
}

/** One paper in words: "Medical lapsed Nov 1", "Medical lapses Dec 16 (9 days)", "Medical to Apr 25", "MVR review due Mar 1, 2027", or "Medical not on file". */
export function paperLine(p: Paper, now: Date, soonDays = PAPERS_SOON_DAYS, tz: string = activeTz()): string {
  if (!p.expires) return `${p.name} not on file`;
  const at = paperDate(p.expires, now, tz);
  const left = p.expires.getTime() - now.getTime();
  if (left < 0) return p.due ? `${p.name} overdue since ${at}` : `${p.name} lapsed ${at}`;
  if (left <= soonDays * DAY) {
    const days = Math.max(1, Math.ceil(left / DAY));
    return `${p.name} ${p.due ? "due" : "lapses"} ${at} (${days} ${days === 1 ? "day" : "days"})`;
  }
  return `${p.name} ${p.due ? "due" : "to"} ${at}`;
}

export function papersCell(papers: Paper[], now: Date, soonDays = PAPERS_SOON_DAYS, tz: string = activeTz()): PapersCell {
  const line = (p: Paper) => paperLine(p, now, soonDays, tz);
  const title = papers.map(line).join(" · ");
  const dated = papers.filter((p): p is Paper & { expires: Date } => p.expires != null).sort((a, b) => a.expires.getTime() - b.expires.getTime());
  const missing = papers.filter((p) => p.expires == null);
  const first = dated[0];
  if (first && first.expires.getTime() < now.getTime()) return { tone: "bad", text: line(first), title };
  // A paper nobody has entered is not a lapsed one and not a good one: it is said, and it outranks a date that is still far off.
  if (papers.length === 0) return { tone: "muted", text: "None needed", title: "No papers needed for this driver" };
  if (missing.length === papers.length) return { tone: "muted", text: "Not on file", title };
  if (missing.length > 0) return { tone: "warn", text: line(missing[0]!), title };
  if (!first) return { tone: "muted", text: "Not on file", title };
  return { tone: first.expires.getTime() - now.getTime() <= soonDays * DAY ? "warn" : "ok", text: line(first), title };
}

/** When a yearly review falls due: the end of the Central day a year after the last one (49 CFR 391.25, 382.701). A review on 29 February is due on 28 February. */
export function reviewDue(last: Date | null | undefined): Date | null {
  if (!last) return null;
  const y = last.getUTCFullYear() + 1;
  const m = last.getUTCMonth();
  const d = Math.min(last.getUTCDate(), new Date(Date.UTC(y, m + 1, 0)).getUTCDate());
  // The end of that day in Dallas, as the papers sort reads it in SQL (server/tl/fleet-list.ts).
  return new Date(centralInstant(y, m, d + 1, 0, 0, DESK_TZ) - 1);
}

/**
 * A driver's papers (Drivers plan 2.2): the cards their license need asks for (a CDL and a medical card, or the medical card only), any other card date that was typed (a typed date
 * counts whatever they need), the insurance certificate on their own authority, and the yearly reviews once there is a last one on file: the MVR review, and for a CDL driver the
 * Clearinghouse query. The same papers, in the same order, as the list's papers filter and sort (server/tl/fleet-list.ts).
 */
export function driverPapers(d: { licenseNeed: LicenseNeed; cdlExpiry: Date | null; medicalCardExpiry: Date | null; coiExpiresAt?: Date | null; mvrReviewedOn?: Date | null; clearinghouseQueriedOn?: Date | null }): Paper[] {
  const out: Paper[] = [];
  if (d.licenseNeed === "cdl" || d.cdlExpiry) out.push({ name: "CDL", expires: d.cdlExpiry });
  if (d.licenseNeed !== "none" || d.medicalCardExpiry) out.push({ name: "Medical", expires: d.medicalCardExpiry });
  if (d.coiExpiresAt) out.push({ name: "Insurance", expires: d.coiExpiresAt });
  if (d.mvrReviewedOn) out.push({ name: "MVR review", expires: reviewDue(d.mvrReviewedOn), due: true });
  if (d.licenseNeed === "cdl" && d.clearinghouseQueriedOn) out.push({ name: "Clearinghouse query", expires: reviewDue(d.clearinghouseQueriedOn), due: true });
  return out;
}
