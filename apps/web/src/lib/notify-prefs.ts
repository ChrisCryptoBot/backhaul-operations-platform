import { isNotifyLevel, itemsFor, louder, notifyItem, requiredFloor, startingLevel, type NotifyItem, type NotifyLevel, type NotifyWho } from "./notify-catalog";

/**
 * How one person is told (Alerts review Phase 3). What is stored is only what they chose for themselves, so a change to their role's starting choices reaches everyone who has not chosen
 * otherwise. Two questions, kept apart: how much each thing matters to me (a level per item), and how a pop-up or an urgent one reaches me (once for all of them). Pure: the server and the
 * settings screen read the same rules.
 */

/** A person's own choice for an item. `at`: when it was last turned on from Off; nothing older is told. */
export type StoredLevel = { l: NotifyLevel; at?: string };
export type StoredLevels = Record<string, StoredLevel>;

/**
 * The ways a pop-up or an urgent notice reaches a person, besides showing in the desk, which it always does. `email`: urgent only, when it waits unread (Alerts review 4.4). `closed`: on a
 * browser they turned that on for, with no desk open on it (Phase 7).
 */
export type ReachWays = { sound: boolean; computer: boolean; email: boolean; closed: boolean };
export type Reach = { popup: ReachWays; urgent: ReachWays };
export const REACH_DEFAULT: Reach = { popup: { sound: false, computer: true, email: false, closed: false }, urgent: { sound: true, computer: true, email: true, closed: true } };

export const OUTSIDE = ["nothing", "urgent", "all"] as const;
export type Outside = (typeof OUTSIDE)[number];
export const OUTSIDE_LABEL: Record<Outside, string> = { nothing: "Nothing", urgent: "Urgent only", all: "Everything" };
/** The hours a person works, on the desk's clock: the days they start on (0 is Sunday) and the minutes of the day. `to` before `from` runs past midnight; the same is the whole day. */
export type Hours = { days: number[]; from: number; to: number; outside: Outside };
/** Until a person narrows it, everything reaches them whenever their desk is open: hours nobody set must never hide a thing. */
export const HOURS_DEFAULT: Hours = { days: [1, 2, 3, 4, 5], from: 6 * 60, to: 18 * 60, outside: "all" };

export type NotifyPrefs = { levels: StoredLevels; reach: Reach; hours: Hours; onlyMine: boolean; pausedUntil: Date | null; /** Nothing from before this is shown. */ start: Date; readUpTo: Date | null };

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The stored choices, with anything that does not read dropped. */
export function readLevels(v: unknown): StoredLevels {
  const out: StoredLevels = {};
  for (const [k, raw] of Object.entries(obj(v))) {
    const r = obj(raw);
    if (!notifyItem(k) || !isNotifyLevel(r.l)) continue;
    out[k] = { l: r.l, ...(typeof r.at === "string" && Number.isFinite(Date.parse(r.at)) ? { at: r.at } : {}) };
  }
  return out;
}

export function readReach(v: unknown): Reach {
  const r = obj(v);
  const ways = (k: "popup" | "urgent"): ReachWays => {
    const w = obj(r[k]);
    // A pop-up is never emailed: only an urgent one that waits.
    const on = (way: keyof ReachWays) => (typeof w[way] === "boolean" ? (w[way] as boolean) : REACH_DEFAULT[k][way]);
    return { sound: on("sound"), computer: on("computer"), email: k === "urgent" && on("email"), closed: on("closed") };
  };
  return { popup: ways("popup"), urgent: ways("urgent") };
}

const minute = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1440 ? v : null);
export function readHours(v: unknown): Hours {
  const h = obj(v);
  const days = Array.isArray(h.days) ? [...new Set(h.days.filter((d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b) : HOURS_DEFAULT.days;
  return { days, from: minute(h.from) ?? HOURS_DEFAULT.from, to: minute(h.to) ?? HOURS_DEFAULT.to, outside: (OUTSIDE as readonly unknown[]).includes(h.outside) ? (h.outside as Outside) : HOURS_DEFAULT.outside };
}

/** The level a person has an item at, before their hours and pause are looked at; null when it is not theirs to hear. An item their admin requires never reads below the role's level. */
export function levelOf(item: NotifyItem, levels: StoredLevels, who: NotifyWho): NotifyLevel | null {
  const start = startingLevel(item, who);
  if (start == null) return null;
  const chosen = levels[item.key]?.l ?? start;
  const floor = requiredFloor(item, who);
  return floor == null ? chosen : louder(chosen, floor);
}

/** Whether a person may set an item to this level: never below what their admin requires. */
export const mayChoose = (item: NotifyItem, level: NotifyLevel, who: NotifyWho): boolean => {
  const floor = requiredFloor(item, who);
  return floor == null || louder(level, floor) === level;
};

/** The items a person is told about, each with the moment it starts from (theirs, or when they turned it on). */
export function kindsOn(prefs: Pick<NotifyPrefs, "levels" | "start">, who: NotifyWho): Array<{ kind: string; level: NotifyLevel; since: Date }> {
  return itemsFor(who).flatMap((i) => {
    const level = levelOf(i, prefs.levels, who)!;
    if (level === "off") return [];
    const at = prefs.levels[i.key]?.at;
    const on = at ? new Date(at) : null;
    return [{ kind: i.key, level, since: on && on > prefs.start ? on : prefs.start }];
  });
}

/** The choices after a person sets one item. Turning one on from Off starts it now; moving it between levels keeps when it started. */
export function withLevel(levels: StoredLevels, item: NotifyItem, level: NotifyLevel, who: NotifyWho, now: Date): StoredLevels {
  const was = levelOf(item, levels, who);
  const at = was === "off" && level !== "off" ? now.toISOString() : levels[item.key]?.at;
  return { ...levels, [item.key]: { l: level, ...(at ? { at } : {}) } };
}

export const PRESETS = ["recommended", "quiet", "everything"] as const;
export type Preset = (typeof PRESETS)[number];
export const isPreset = (v: unknown): v is Preset => (PRESETS as readonly unknown[]).includes(v);
export const PRESET_LABEL: Record<Preset, string> = { recommended: "Recommended", quiet: "Quiet", everything: "Everything" };

const presetRaw = (preset: Preset, start: NotifyLevel): NotifyLevel => (preset === "recommended" ? start : preset === "quiet" ? (start === "popup" ? "list" : start) : louder(start, "popup"));
/** A preset's level for an item, never below what the admin requires. */
const presetLevel = (preset: Preset, item: NotifyItem, who: NotifyWho): NotifyLevel => {
  const l = presetRaw(preset, startingLevel(item, who)!);
  const floor = requiredFloor(item, who);
  return floor == null ? l : louder(l, floor);
};

export function withPreset(levels: StoredLevels, preset: Preset, who: NotifyWho, now: Date): StoredLevels {
  let out = levels;
  for (const i of itemsFor(who)) {
    const level = presetLevel(preset, i, who);
    if (levelOf(i, out, who) !== level) out = withLevel(out, i, level, who, now);
  }
  return out;
}

/** The preset the choices match, or null for a person's own mix. */
export function presetOf(levels: StoredLevels, who: NotifyWho): Preset | null {
  const items = itemsFor(who);
  return PRESETS.find((p) => items.every((i) => levelOf(i, levels, who) === presetLevel(p, i, who))) ?? null;
}

const WEEK = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** The day of the week (0 is Sunday) and the minute of the day, on a clock. */
export function clockOf(now: Date, tz: string): { day: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const part = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { day: WEEK.indexOf(part("weekday")), minute: Number(part("hour")) * 60 + Number(part("minute")) };
}

/** Whether a person is inside the hours they work. */
export function inHours(h: Hours, now: Date, tz: string): boolean {
  const { day, minute: m } = clockOf(now, tz);
  if (h.from === h.to) return h.days.includes(day);
  if (h.from < h.to) return h.days.includes(day) && m >= h.from && m < h.to;
  // Past midnight: tonight's shift, or the tail of the one that started yesterday.
  return (h.days.includes(day) && m >= h.from) || (h.days.includes((day + 6) % 7) && m < h.to);
}

/** How loud a notice is for a person right now. What does not interrupt still waits in the bell. A load they follow is never only in the bell. */
export function levelNow(base: NotifyLevel, prefs: Pick<NotifyPrefs, "hours" | "pausedUntil">, opts: { followed: boolean; now: Date; tz: string }): NotifyLevel {
  if (base === "off") return "off";
  if (prefs.pausedUntil && prefs.pausedUntil > opts.now) return "list";
  const level = opts.followed ? louder(base, "popup") : base;
  if (prefs.hours.outside === "all" || inHours(prefs.hours, opts.now, opts.tz)) return level;
  return prefs.hours.outside === "urgent" && level === "urgent" ? level : "list";
}

/** "6 AM", "6:30 PM". */
export function minuteLabel(m: number): string {
  const h = (m - (m % 60)) / 60;
  return `${h % 12 === 0 ? 12 : h % 12}${m % 60 === 0 ? "" : `:${String(m % 60).padStart(2, "0")}`} ${h < 12 ? "AM" : "PM"}`;
}

/** A notice as one person hears it. */
export type NoticeRow = {
  id: string;
  kind: string;
  level: NotifyLevel;
  what: string;
  detail: string | null;
  by: string | null;
  href: string;
  at: number;
  read: boolean;
  cleared: boolean;
  /** Who said "I'm on it" (Alerts review 4.2): it stops being loud for everyone. */
  taken: string | null;
  /** Whether this person may say it. */
  canTake: boolean;
};
/** One line in the bell or on screen: a notice, or several alike within a minute. */
export type NoticeLine = Omit<NoticeRow, "id"> & { ids: string[] };

export const GROUP_FROM = 3;
export const GROUP_WITHIN_MS = 60_000;

/** Newest first in, newest first out: three or more alike within a minute of the newest of them are one line. Read and unread, cleared and not, are never mixed. */
export function groupNotices(rows: readonly NoticeRow[]): NoticeLine[] {
  const out: NoticeLine[] = [];
  const used = new Set<string>();
  for (const r of rows) {
    if (used.has(r.id)) continue;
    const alike = rows.filter((x) => !used.has(x.id) && x.kind === r.kind && x.level === r.level && x.read === r.read && x.cleared === r.cleared && (x.taken == null) === (r.taken == null) && x.at <= r.at && r.at - x.at <= GROUP_WITHIN_MS);
    const { id, ...one } = r;
    if (alike.length < GROUP_FROM) {
      used.add(id);
      out.push({ ...one, ids: [id] });
      continue;
    }
    for (const x of alike) used.add(x.id);
    const item = notifyItem(r.kind);
    const more = alike.length - 3;
    out.push({ ...one, ids: alike.map((x) => x.id), what: `${item?.label ?? r.what} (${alike.length})`, detail: `${alike.slice(0, 3).map((x) => x.what).join("; ")}${more > 0 ? `; and ${more} more` : ""}`, by: null, href: item?.listHref ?? r.href, taken: null, canTake: false });
  }
  return out;
}

/** "just now", "4 min ago", "3 h ago", "2 days ago". */
export function agoText(at: number, now: number): string {
  const min = Math.max(0, Math.floor((now - at) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? "yesterday" : `${d} days ago`;
}

/** How long a pop-up waits on screen, how old one may be and still pop up, and how long an unread urgent one keeps coming back. */
export const POPUP_MS = 10_000;
export const POPUP_FRESH_MS = 10 * 60_000;
export const URGENT_FOR_MS = 12 * 3_600_000;
export const MAX_POPUPS = 3;
/** How often an open desk asks: while it is looked at, and while it is behind something else. */
export const CHECK_EVERY_MS = 15_000;
export const CHECK_HIDDEN_MS = 60_000;
export const NOTICE_KEEP_DAYS = 30;

/** What the check answers with (src/app/(desk)/notifications/check). */
export type NoticeCheck = {
  ok: true;
  /** Ask again at once: this answer only renewed the sign-in. */
  again?: true;
  unread: number;
  /** An urgent one is among them. */
  urgent: boolean;
  /** Moves when anything at all happened on the desk, so an open list knows to read itself again. */
  mark: string;
  pausedUntil: number | null;
  reach: Reach;
  /** What to show on screen, urgent first, newest first. */
  pops: NoticeLine[];
  /** The bell's list, when it was asked for. */
  list?: NoticeLine[];
};
