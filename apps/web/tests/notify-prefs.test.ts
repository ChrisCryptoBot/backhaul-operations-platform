import { describe, expect, test } from "vitest";
import { itemsFor, notifyItem, type NotifyWho } from "@/lib/notify-catalog";
import { HOURS_DEFAULT, REACH_DEFAULT, agoText, groupNotices, inHours, kindsOn, levelNow, levelOf, minuteLabel, presetOf, readHours, readLevels, readReach, withLevel, withPreset, type Hours, type NoticeRow } from "@/lib/notify-prefs";

/** Alerts review Phase 3: how one person is told. */
const dispatcher: NotifyWho = { role: "dispatcher", grants: [], platform: false };
const NOW = new Date("2026-12-10T18:00:00Z"); // Thursday noon in Chicago
const START = new Date("2026-12-01T00:00:00Z");
const TZ = "America/Chicago";
const no = notifyItem("driver_no")!;
const yes = notifyItem("driver_yes")!;
const paid = notifyItem("payment")!;

describe("a person's own choices", () => {
  test("what they have not chosen is their role's, and what is not theirs is dropped", () => {
    expect(levelOf(no, {}, dispatcher)).toBe("urgent");
    expect(levelOf(no, { driver_no: { l: "off" } }, dispatcher)).toBe("off");
    expect(levelOf(notifyItem("people")!, { people: { l: "urgent" } }, dispatcher)).toBeNull();
    expect(readLevels({ driver_no: { l: "popup", at: "2026-12-10T00:00:00Z" }, nope: { l: "popup" }, driver_yes: { l: "loud" }, late: "x" })).toEqual({ driver_no: { l: "popup", at: "2026-12-10T00:00:00Z" } });
    expect(readLevels(null)).toEqual({});
  });

  test("turning one on starts it now; moving it between levels, or off and on, never brings back what is old", () => {
    const on = withLevel({}, paid, "popup", dispatcher, NOW);
    expect(on.payment).toEqual({ l: "popup", at: NOW.toISOString() });
    const later = new Date(NOW.getTime() + 60_000);
    expect(withLevel(on, paid, "urgent", dispatcher, later).payment).toEqual({ l: "urgent", at: NOW.toISOString() });
    const again = withLevel(withLevel({}, yes, "off", dispatcher, NOW), yes, "popup", dispatcher, later);
    expect(again.driver_yes).toEqual({ l: "popup", at: later.toISOString() });
    expect(kindsOn({ levels: again, start: START }, dispatcher).find((k) => k.kind === "driver_yes")!.since).toEqual(later);
    // Never off: it starts where the person does.
    expect(withLevel({}, no, "list", dispatcher, NOW).driver_no).toEqual({ l: "list" });
    expect(kindsOn({ levels: {}, start: START }, dispatcher).find((k) => k.kind === "driver_no")).toEqual({ kind: "driver_no", level: "urgent", since: START });
  });

  test("one that is off is not asked for at all", () => {
    expect(kindsOn({ levels: { driver_no: { l: "off" } }, start: START }, dispatcher).map((k) => k.kind)).not.toContain("driver_no");
  });

  test("the three places to start from", () => {
    expect(presetOf({}, dispatcher)).toBe("recommended");
    const quiet = withPreset({}, "quiet", dispatcher, NOW);
    expect([levelOf(no, quiet, dispatcher), levelOf(yes, quiet, dispatcher), levelOf(paid, quiet, dispatcher)]).toEqual(["urgent", "list", "off"]);
    expect(presetOf(quiet, dispatcher)).toBe("quiet");
    const all = withPreset(quiet, "everything", dispatcher, NOW);
    expect(itemsFor(dispatcher).every((i) => ["popup", "urgent"].includes(levelOf(i, all, dispatcher)!))).toBe(true);
    expect(presetOf(all, dispatcher)).toBe("everything");
    expect(presetOf(withPreset(all, "recommended", dispatcher, NOW), dispatcher)).toBe("recommended");
    expect(presetOf(withLevel({}, no, "off", dispatcher, NOW), dispatcher)).toBeNull();
  });

  test("what does not read is the starting choice", () => {
    expect(readReach(null)).toEqual(REACH_DEFAULT);
    expect(readReach({ popup: { sound: true, computer: "yes" } }).popup).toEqual({ sound: true, computer: true, email: false, closed: false });
    expect(readHours({ days: [9, 1, 1, "x"], from: -1, to: 2000, outside: "sometimes" })).toEqual({ ...HOURS_DEFAULT, days: [1] });
  });
});

describe("when it interrupts", () => {
  const week = (h: Partial<Hours>): Hours => ({ days: [1, 2, 3, 4, 5], from: 360, to: 1080, outside: "nothing", ...h });
  const at = (iso: string) => new Date(iso);

  test("on the desk's clock, Monday to Friday, six to six", () => {
    expect(inHours(week({}), NOW, TZ)).toBe(true);
    expect(inHours(week({}), at("2026-12-11T01:00:00Z"), TZ)).toBe(false); // 7 PM Thursday
    expect(inHours(week({}), at("2026-12-12T18:00:00Z"), TZ)).toBe(false); // Saturday
  });

  test("a night shift runs past midnight into the next day, and belongs to the day it started", () => {
    const night = week({ from: 1080, to: 360 });
    expect(inHours(night, at("2026-12-11T01:00:00Z"), TZ)).toBe(true); // 7 PM Thursday
    expect(inHours(night, at("2026-12-12T10:00:00Z"), TZ)).toBe(true); // 4 AM Saturday, Friday's shift
    expect(inHours(night, at("2026-12-13T10:00:00Z"), TZ)).toBe(false); // 4 AM Sunday
    expect(inHours(night, NOW, TZ)).toBe(false);
    expect(inHours(week({ from: 0, to: 0 }), at("2026-12-11T05:00:00Z"), TZ)).toBe(true);
  });

  test("outside their hours it waits in the bell, all of it or all but the urgent; a pause holds everything; nothing is lost", () => {
    const sat = at("2026-12-12T18:00:00Z");
    const go = (level: "list" | "popup" | "urgent", outside: Hours["outside"], more: { pausedUntil?: Date; followed?: boolean } = {}) =>
      levelNow(level, { hours: week({ outside }), pausedUntil: more.pausedUntil ?? null }, { followed: more.followed ?? false, now: sat, tz: TZ });
    expect([go("popup", "nothing"), go("urgent", "nothing")]).toEqual(["list", "list"]);
    expect([go("popup", "urgent"), go("urgent", "urgent")]).toEqual(["list", "urgent"]);
    expect([go("popup", "all"), go("urgent", "all")]).toEqual(["popup", "urgent"]);
    expect(go("urgent", "all", { pausedUntil: at("2026-12-12T18:30:00Z") })).toBe("list");
    expect(go("urgent", "all", { pausedUntil: at("2026-12-12T17:30:00Z") })).toBe("urgent");
    // A load they follow is never only in the bell.
    expect(go("list", "all", { followed: true })).toBe("popup");
    expect(levelNow("off", { hours: HOURS_DEFAULT, pausedUntil: null }, { followed: true, now: NOW, tz: TZ })).toBe("off");
  });

  test("hours nobody set hide nothing", () => {
    expect(levelNow("popup", { hours: HOURS_DEFAULT, pausedUntil: null }, { followed: false, now: at("2026-12-13T09:00:00Z"), tz: TZ })).toBe("popup");
  });
});

describe("one line, not five", () => {
  const row = (id: string, at: number, more: Partial<NoticeRow> = {}): NoticeRow => ({ id, kind: "driver_yes", level: "popup", what: `LD-${id}: yes`, detail: null, by: null, href: `/loads/${id}`, at, read: false, cleared: false, taken: null, canTake: false, ...more });

  test("three or more alike within a minute are one; two are two; apart, unlike, or already read are kept apart", () => {
    const five = groupNotices([5, 4, 3, 2, 1].map((n) => row(String(n), 100_000 + n * 1000)));
    expect(five).toHaveLength(1);
    expect(five[0]).toMatchObject({ ids: ["5", "4", "3", "2", "1"], what: "A driver said yes (5)", detail: "LD-5: yes; LD-4: yes; LD-3: yes; and 2 more", href: "/loads" });
    expect(groupNotices([row("2", 2000), row("1", 1000)]).map((l) => l.ids)).toEqual([["2"], ["1"]]);
    expect(groupNotices([row("3", 200_000), row("2", 100_000), row("1", 1000)])).toHaveLength(3);
    expect(groupNotices([row("3", 3000), row("2", 2000, { kind: "driver_no" }), row("1", 1000)])).toHaveLength(3);
    expect(groupNotices([row("3", 3000), row("2", 2000, { read: true }), row("1", 1000)])).toHaveLength(3);
  });
});

test("words", () => {
  expect([0, 360, 390, 720, 1110, 1439].map(minuteLabel)).toEqual(["12 AM", "6 AM", "6:30 AM", "12 PM", "6:30 PM", "11:59 PM"]);
  const t = NOW.getTime();
  expect([0, 4 * 60_000, 3 * 3_600_000, 26 * 3_600_000, 3 * 86_400_000].map((d) => agoText(t - d, t))).toEqual(["just now", "4 min ago", "3 h ago", "yesterday", "3 days ago"]);
});
