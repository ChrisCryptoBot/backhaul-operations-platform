import { centralMidnight } from "@/lib/zoned";
import type { CsvCell } from "@/lib/csv";

/**
 * A conversation on paper (Messages review Phase 4, Chris 2026-12-10): one driver's messages for a date range, to print, save as a PDF or download as a CSV for a dispute or an audit. 49 CFR
 * 395.11(c)(1)(iv) counts fleet messages among a driver's supporting documents. When a message reached the other side and when it was read are what a dispute turns on, so they are columns.
 * Pure: the server reads the rows (server/tl/message-record.ts).
 */

/** The range filled in when the page opens: the last 30 days (Chris 2026-12-10). */
export const RECORD_DEFAULT_DAYS = 30;
/** The longest range one copy covers, so a click cannot ask for years at once. */
export const RECORD_MAX_DAYS = 366;
/** The most messages one copy holds. A range with more keeps the first this many, in order, and the copy says to ask for a shorter range. */
export const RECORD_MAX_ROWS = 5000;

export type RecordRange = { from: string; to: string; start: Date; end: Date; days: number };

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
const ymdIn = (d: Date, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const partsOf = (ymd: string): [number, number, number] | null => {
  const m = YMD.exec(ymd);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const check = new Date(Date.UTC(y, mo, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === mo && check.getUTCDate() === d ? [y, mo, d] : null;
};
const shift = (ymd: string, days: number): string => {
  const [y, m, d] = partsOf(ymd)!;
  return new Date(Date.UTC(y, m, d + days)).toISOString().slice(0, 10);
};
const dayCount = (from: string, to: string): number => {
  const [a, b] = [partsOf(from)!, partsOf(to)!];
  return Math.round((Date.UTC(...b) - Date.UTC(...a)) / 86_400_000) + 1;
};

/**
 * The days an address asks for, read on the workspace's own calendar (`tz`): both ends whole days, `end` the midnight after `to`. Left out or unreadable: the last 30 days to today. Backwards:
 * swapped. Longer than RECORD_MAX_DAYS: shortened from the start, so `to` is kept.
 */
export function recordRange(from: string | null | undefined, to: string | null | undefined, now: Date, tz: string): RecordRange {
  const today = ymdIn(now, tz);
  let b = to && partsOf(to) ? to : today;
  let a = from && partsOf(from) ? from : shift(b, -(RECORD_DEFAULT_DAYS - 1));
  if (a > b) [a, b] = [b, a];
  if (dayCount(a, b) > RECORD_MAX_DAYS) a = shift(b, -(RECORD_MAX_DAYS - 1));
  const [ay, am, ad] = partsOf(a)!;
  const [by, bm, bd] = partsOf(b)!;
  return { from: a, to: b, start: new Date(centralMidnight(ay, am, ad, tz)), end: new Date(centralMidnight(by, bm, bd + 1, tz)), days: dayCount(a, b) };
}

/** A time on a copy, on the workspace's clock with its zone, so a reader in another state reads it right: "2026-12-10 09:12 CST". */
export function recordStamp(d: Date | null | undefined, tz: string): string {
  if (!d) return "";
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }).formatToParts(d)) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.timeZoneName}`;
}

export type RecordRow = {
  id: string;
  /** "system": a load line the desk wrote in the conversation (sent, accepted, declined); never on the phone. */
  direction: "in" | "out" | "system";
  body: string;
  sentAt: Date;
  deliveredAt: Date | null;
  readAt: Date | null;
  /** Out: the dispatcher's name as saved; in: the driver. */
  who: string;
  loadNumber: string | null;
  files: Array<{ id: string; kind: string; name: string | null }>;
};

export const RECORD_DIRECTION = { in: "Driver to desk", out: "Desk to driver", system: "Load update on the desk" } as const;

/** What "reached" and "read" mean for each side, in the words the copy uses. */
export function reachedWords(r: Pick<RecordRow, "direction" | "deliveredAt">): string {
  if (r.deliveredAt) return "";
  // A desk message the phone never took in: not delivered, or written while the driver had no phone link (saved on the desk only).
  return r.direction === "out" ? "Not reached the phone" : "";
}

/** The CSV's columns. The file carries no note above them, so the first says whose clock a driver message's time is. */
export const RECORD_HEAD = ["Written (a driver's message: the phone's clock)", "Direction", "From", "Reached the other side", "Read", "Load", "Message", "Files"];

/** The file's name: the driver (their code, or their name made safe), the days, and "first-5000" when the range held more. */
export function recordFilename(driver: { name: string; code: string | null }, range: Pick<RecordRange, "from" | "to">, cut: boolean): string {
  const who = (driver.code || driver.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "driver";
  return `truelane-desk-messages-${who}-${range.from}-to-${range.to}${cut ? `-first-${RECORD_MAX_ROWS}` : ""}.csv`;
}

/** One CSV row a message. Driver messages' written time is the phone's clock; the file's first lines say so (recordNote). */
export function recordCsvRow(r: RecordRow, tz: string): CsvCell[] {
  return [
    recordStamp(r.sentAt, tz),
    RECORD_DIRECTION[r.direction],
    r.who,
    r.deliveredAt ? recordStamp(r.deliveredAt, tz) : reachedWords(r),
    r.readAt ? `${recordStamp(r.readAt, tz)} (${r.direction === "out" ? "read on the phone" : "opened on the desk"})` : "",
    r.loadNumber ?? "",
    r.body,
    r.files.map((f) => f.name ?? (f.kind === "image" ? "picture" : "file")).join("; ")
  ];
}

/** The line every copy carries about the clocks. */
export const RECORD_NOTE =
  "Times are on the company's clock. A driver's message is timed by the phone when it was written; \"Reached the other side\" is when the desk took it in. A desk message reached the driver when the phone took it in, and \"Read\" is when the driver opened it.";
