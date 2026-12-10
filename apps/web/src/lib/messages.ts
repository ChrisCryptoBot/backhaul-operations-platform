import { activeTz } from "./tz";


/** The most a message may hold. The same limit applies in the box, the action and the database write. */
export const MAX_BODY = 1000;

/** What the desk says about a message to a driver who has not connected the TrueLane app: it is saved here and no more. */
export const SAVED_ONLY = "Saved on the desk";
export const SAVED_ONLY_NOTE = "This driver has not connected the TrueLane app, so messages are saved on the desk only. Call or text a driver who needs an answer now.";
/** A driver with the app connected (Phase 2 step 3): the desk says what the phone told it, never more. */
export const ON_PHONE_NOTE = "Messages go to this driver's TrueLane app. Delivered means it reached the phone link; Read means they opened it. The desk keeps the record.";
export const deliveryNote = (bridged: boolean): string => (bridged ? ON_PHONE_NOTE : SAVED_ONLY_NOTE);

/** Ready-written lines a dispatcher can drop into the box and edit. */
export const CANNED = [
  "Are you on your way to the pickup?",
  "What is your ETA?",
  "Please send the delivery photos when you are done.",
  "Call me when you can.",
  "The pickup time moved. Check the load."
] as const;

export type CleanBody = { ok: true; body: string } | { ok: false; error: string };

/** Trim, refuse an empty or too-long message (empty is fine when the message carries a file), and flatten runs of blank lines. The browser's counter and the server both use this. */
export function cleanBody(raw: unknown, opts: { allowEmpty?: boolean } = {}): CleanBody {
  if (typeof raw !== "string") return opts.allowEmpty ? { ok: true, body: "" } : { ok: false, error: "Write a message first." };
  const body = raw.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (body.length === 0) return opts.allowEmpty ? { ok: true, body: "" } : { ok: false, error: "Write a message first." };
  if (body.length > MAX_BODY) return { ok: false, error: `That is ${body.length - MAX_BODY} characters over the ${MAX_BODY} limit.` };
  return { ok: true, body };
}

/** One line for a thread list: the start of the message, cut at a word, with an ellipsis when cut. */
export function snippet(body: string, max = 64): string {
  const flat = body.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const at = cut.lastIndexOf(" ");
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).trimEnd()}…`;
}

const ymd = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: activeTz(), year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

/** "Today", "Yesterday" or "Oct 29", by the desk's own calendar (the company's time zone), never the browser's. */
export function dayLabel(d: Date, now: Date = new Date()): string {
  const key = ymd(d);
  if (key === ymd(now)) return "Today";
  if (key === ymd(new Date(now.getTime() - 24 * 3_600_000))) return "Yesterday";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: activeTz() });
}

export const timeLabel = (d: Date) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: activeTz() });

/** A thread list's stamp: the time today, "Yesterday", or the date. */
export function stamp(d: Date, now: Date = new Date()): string {
  const label = dayLabel(d, now);
  return label === "Today" ? timeLabel(d) : label;
}

/** Messages in the order they were sent, grouped under a day heading. */
export function groupByDay<T extends { sentAt: Date }>(messages: T[], now: Date = new Date()): Array<{ day: string; items: T[] }> {
  const groups: Array<{ day: string; key: string; items: T[] }> = [];
  for (const m of [...messages].sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime())) {
    const key = ymd(m.sentAt);
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.items.push(m);
    else groups.push({ day: dayLabel(m.sentAt, now), key, items: [m] });
  }
  return groups.map(({ day, items }) => ({ day, items }));
}

// ── Phase 2 of the Messages review (row 13, Chris 2026-12-10): threads that scale, unread you can find, and a Read that is true ──────────────────────────────────────────────────────

/** A conversation shows its newest THREAD_WINDOW messages; "Show earlier" grows the window by that much, up to THREAD_WINDOW_MAX. Every unread driver message is shown whatever its time. */
export const THREAD_WINDOW = 100;
export const THREAD_WINDOW_MAX = 1000;
/** Conversations a list page shows. */
export const THREADS_PAGE = 100;

/** The window an address asks for (`more=`): a whole number of THREAD_WINDOWs between one and the cap; anything else is the default. */
export function windowOf(more: string | null | undefined): number {
  const n = Number.parseInt(String(more ?? ""), 10);
  if (!Number.isFinite(n) || n <= THREAD_WINDOW) return THREAD_WINDOW;
  return Math.min(THREAD_WINDOW_MAX, n - (n % THREAD_WINDOW));
}

/**
 * Someone is at the desk (review M8, Q3): the window has focus and a real input (pointer, key, wheel, touch) came within PRESENT_MS. Only then does the desk mark a driver's message read and
 * tell the phone "Read". A tab left visible on a second monitor marks nothing.
 */
export const PRESENT_MS = 2 * 60_000;
export const someoneHere = (i: { focused: boolean; lastInputAt: number; now: number }): boolean => i.focused && i.lastInputAt > 0 && i.now - i.lastInputAt <= PRESENT_MS;

/** A driver message that reached the desk this long after the phone says it was written (an offline phone) shows both times (review m12). */
export const LATE_ARRIVAL_MS = 15 * 60_000;
export const arrivedLate = (sentAt: Date, deliveredAt: Date | null): boolean => deliveredAt != null && deliveredAt.getTime() - sentAt.getTime() > LATE_ARRIVAL_MS;

/**
 * Where a list page starts (`after=`): `u:<n>`, the n-th conversation with unread messages (they come first, oldest waiting first); `r:<last message time>|<thread id>`, the
 * conversations with nothing unread after that one (newest first). Anything else is the first page.
 */
export type ThreadCursor = { kind: "unread"; offset: number } | { kind: "read"; at: Date; id: string };
export function threadCursorOf(after: string | null | undefined): ThreadCursor {
  const v = String(after ?? "");
  const u = /^u:(\d{1,6})$/.exec(v);
  if (u) return { kind: "unread", offset: Number(u[1]) };
  const r = /^r:([^|]{10,40})\|([A-Za-z0-9_-]{1,64})$/.exec(v);
  if (r && Number.isFinite(Date.parse(r[1]!))) return { kind: "read", at: new Date(r[1]!), id: r[2]! };
  return { kind: "unread", offset: 0 };
}
export const threadCursorText = (c: ThreadCursor): string => (c.kind === "unread" ? `u:${c.offset}` : `r:${c.at.toISOString()}|${c.id}`);

// ── Load lines in a conversation (review Q5, m9; Chris 2026-12-10) ─────────────────────────────────────────────────────────────────────────────────────

/** What happened to a load that gets a grey line in its driver's conversation: sent (and sent again), and the driver's answer. Desk-only: never carried to the phone. */
export const THREAD_LINE_KINDS = ["sent", "reoffered", "accepted", "declined"] as const;
export type ThreadLineKind = (typeof THREAD_LINE_KINDS)[number];
export const isThreadLineKind = (k: string): k is ThreadLineKind => (THREAD_LINE_KINDS as readonly string[]).includes(k);

/** "DM-40048 was sent to Sam Ortiz.", "Sam Ortiz accepted DM-40048.", with "(the desk recorded the answer)" when a dispatcher answered for a driver without the app. No reason text: it can be personal. */
export function threadLine(kind: ThreadLineKind, loadNumber: string | null | undefined, driverName: string | null | undefined, via: "dispatcher" | "phone" = "dispatcher"): string {
  const load = loadNumber?.trim() || "A load";
  const who = driverName?.trim() || "The driver";
  switch (kind) {
    case "sent":
      return `${load} was sent to ${who}.`;
    case "reoffered":
      return `${load} was sent to ${who} again.`;
    case "accepted":
    case "declined":
      return `${who} ${kind} ${load}.${via === "dispatcher" ? " (The desk recorded the answer.)" : ""}`;
  }
}
