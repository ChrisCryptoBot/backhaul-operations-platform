import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import type { Week } from "@/lib/shifts";
import { applyScheduleTo, clearSchedule, listScheduleRows, NO_SCHEDULE, previewSchedule, removeTimeOff, restoreSchedules, saveSchedule, saveTimeOff, scheduleRowById } from "@/server/tl/shifts";

/**
 * Schedules plan Phase 2 on the demo_test database, in a workspace of its own: time off as a range (one write, one audit line, a grouped remove that takes only its own days); the dated week
 * (the night before's tail, time off by its note, a past week's exceptions); "every driver that matches" with the confirm's token (refused when a matched driver changed in between); Undo of an
 * apply (weeks back, a driver who had none has none again) and of a clear (the coming time off back too).
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "sc-bulk";

const wipe = async (id: string) => {
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspaceId: id } }, { driver: { workspaceId: id } }] } });
  await prisma.workspace.deleteMany({ where: { id } });
};
const day = (start: number, end: number) => ({ start: start * 60, end: end * 60 });
const MONFRI: Week = Array.from({ length: 7 }, (_, d) => (d >= 1 && d <= 5 ? day(6, 18) : null));
const EVERYDAY: Week = Array.from({ length: 7 }, () => day(6, 18));
// Thursday nights, 22:00 to 06:00 Friday.
const THU_NIGHT: Week = Array.from({ length: 7 }, (_, d) => (d === 4 ? day(22, 6) : null));
// Monday 12 April 2027, 10:00 Central.
const NOW = new Date("2027-04-12T15:00:00Z");
const at = (mins: number) => new Date(NOW.getTime() + mins * 60_000);
// The version a fresh opening of the editor would carry.
const ver = async (driverId: string) => (await prisma.driverSchedule.findUnique({ where: { driverId } }))?.updatedAt.toISOString() ?? NO_SCHEDULE;

describe.skipIf(!run)("Schedules Phase 2: ranges, the dated week, every driver that matches, and Undo", () => {
  const ids = { alex: "", bo: "", cy: "", dee: "", night: "" };

  beforeAll(async () => {
    await wipe(W);
    await prisma.workspace.create({ data: { id: W, name: "Schedules bulk fleet", plan: "enterprise" } });
    const mk = (name: string, code: string) => prisma.driver.create({ data: { workspaceId: W, name, code, terminal: "Dallas", cdlExpiry: new Date("2031-01-01"), medicalCardExpiry: new Date("2031-01-01") } });
    ids.alex = (await mk("Alex Range", "ARNG")).id;
    ids.bo = (await mk("Bo Bulk", "BBLK")).id;
    ids.cy = (await mk("Cy Bulk", "CBLK")).id;
    ids.dee = (await mk("Dee Bulk", "DBLK")).id;
    ids.night = (await mk("Nia Night", "NNIT")).id;
    await saveSchedule(ids.alex, MONFRI, { now: NOW }, W);
    await saveSchedule(ids.bo, MONFRI, { now: NOW }, W);
    await saveSchedule(ids.cy, EVERYDAY, { now: NOW }, W);
    // Dee Bulk has no schedule.
    await saveSchedule(ids.night, THU_NIGHT, { now: NOW }, W);
  });
  afterAll(async () => {
    await wipe(W);
  });

  test("a week of home time is one write and one audit line, and its Remove takes only those days", async () => {
    const v = await ver(ids.alex);
    const audits = await prisma.auditEvent.count({ where: { workspaceId: W, entityId: ids.alex } });
    const out = await saveTimeOff(ids.alex, { from: "2027-04-19", to: "2027-04-25", kind: "off", note: "Home time" }, { version: v, now: at(1) }, W);
    expect(out).toMatchObject({ ok: true });
    expect(await prisma.driverShiftException.count({ where: { driverId: ids.alex, dateKey: { gte: "2027-04-19", lte: "2027-04-25" } } })).toBe(7);
    expect(await prisma.auditEvent.count({ where: { workspaceId: W, entityId: ids.alex } })).toBe(audits + 1);
    const line = await prisma.auditEvent.findFirst({ where: { workspaceId: W, entityId: ids.alex }, orderBy: { createdAt: "desc" } });
    expect(line!.summary).toContain("2027-04-19 to 2027-04-25 (7 days)");
    // A separate day off after it, with another note.
    const v2 = await ver(ids.alex);
    expect(await saveTimeOff(ids.alex, { from: "2027-04-28", kind: "off", note: "Dentist" }, { version: v2, now: at(2) }, W)).toMatchObject({ ok: true });
    // A Remove that names another note takes nothing.
    const v3 = await ver(ids.alex);
    expect(await removeTimeOff(ids.alex, { from: "2027-04-19", to: "2027-04-28", kind: "off", note: "PTO" }, { version: v3, now: at(3) }, W)).toMatchObject({ ok: true });
    expect(await prisma.driverShiftException.count({ where: { driverId: ids.alex } })).toBe(8);
    // The grouped line's Remove takes its seven days; the Dentist day stays.
    const v4 = await ver(ids.alex);
    expect(await removeTimeOff(ids.alex, { from: "2027-04-19", to: "2027-04-25", kind: "off", start: null, end: null, note: " Home time " }, { version: v4, now: at(4) }, W)).toMatchObject({ ok: true });
    expect((await prisma.driverShiftException.findMany({ where: { driverId: ids.alex }, select: { dateKey: true } })).map((e) => e.dateKey)).toEqual(["2027-04-28"]);
  });

  test("a range is real days, the first day first, at most 31 days long and at most 30 days back", async () => {
    const opts = { version: await ver(ids.alex), now: at(5) };
    expect(await saveTimeOff(ids.alex, { from: "2027-04-25", to: "2027-04-19", kind: "off" }, opts, W)).toEqual({ ok: false, error: "Pick a range of up to 31 days, the first day first." });
    expect(await saveTimeOff(ids.alex, { from: "2027-05-01", to: "2027-06-01", kind: "off" }, opts, W)).toEqual({ ok: false, error: "Pick a range of up to 31 days, the first day first." });
    expect(await saveTimeOff(ids.alex, { from: "2027-02-30", kind: "off" }, opts, W)).toEqual({ ok: false, error: "Pick a real date." });
    expect(await saveTimeOff(ids.alex, { from: "2027-03-12", kind: "off" }, opts, W)).toEqual({ ok: false, error: "Time off can be recorded up to 30 days back." });
    // 31 days exactly, and a day 30 days back, are taken.
    expect(await saveTimeOff(ids.alex, { from: "2027-05-01", to: "2027-05-31", kind: "off" }, opts, W)).toMatchObject({ ok: true });
    expect(await saveTimeOff(ids.alex, { from: "2027-03-13", kind: "off", note: "Sick" }, { version: await ver(ids.alex), now: at(6) }, W)).toMatchObject({ ok: true });
  });

  test("the dated week shows the night before's tail, time off by its note, and a past week's own exceptions", async () => {
    const next = await listScheduleRows({ q: "Nia", week: "2027-04-21" }, NOW.getTime(), W);
    expect(next.week.start).toBe("2027-04-18");
    expect(next.week.days.map((d) => d.label)).toEqual(["Sun 18", "Mon 19", "Tue 20", "Wed 21", "Thu 22", "Fri 23", "Sat 24"]);
    const nia = next.rows[0]!;
    expect(nia.cells[4]).toMatchObject({ kind: "on", parts: [{ text: "22:00–06:00", tail: false }] });
    expect(nia.cells[5]).toMatchObject({ kind: "on", parts: [{ text: "until 06:00", tail: true }] });
    expect(nia.cells[3]).toMatchObject({ kind: "off" });
    // This week by default, today marked.
    const now = await listScheduleRows({ q: "Alex" }, NOW.getTime(), W);
    expect(now.week.start).toBe("2027-04-11");
    expect(now.week.days.find((d) => d.today)?.key).toBe("2027-04-12");
    expect(now.week.thisWeek).toBe("2027-04-11");
    // A coming week shows the Dentist day by its note; a past week shows the sick day, which the "coming up" list leaves out.
    const later = await listScheduleRows({ q: "Alex", week: "2027-04-28" }, NOW.getTime(), W);
    expect(later.rows[0]!.cells[3]).toEqual({ kind: "off", note: "Dentist", changed: true });
    const past = await listScheduleRows({ q: "Alex", week: "2027-03-13" }, NOW.getTime(), W);
    expect(past.rows[0]!.cells[6]).toEqual({ kind: "off", note: "Sick", changed: true });
    expect(past.rows[0]!.timeOff.some((t) => t.dateKey === "2027-03-13")).toBe(false);
    // A date that is not one falls back to this week.
    expect((await listScheduleRows({ q: "Alex", week: "2027-02-30" }, NOW.getTime(), W)).week.start).toBe("2027-04-11");
  });

  test("the editor named in the address reads one driver by id, only inside the person's terminals and only while active (Phase 4.2)", async () => {
    const row = await scheduleRowById(ids.night, { week: "2027-04-21" }, NOW.getTime(), W, { allowed: "Dallas" });
    expect(row).toMatchObject({ driverId: ids.night, name: "Nia Night" });
    expect(row!.cells[5]).toMatchObject({ kind: "on", parts: [{ text: "until 06:00" }] });
    expect(await scheduleRowById(ids.night, {}, NOW.getTime(), W, { allowed: "Houston" })).toBeNull();
    expect(await scheduleRowById("no-such-driver", {}, NOW.getTime(), W)).toBeNull();
    await prisma.driver.update({ where: { id: ids.night }, data: { active: false } });
    expect(await scheduleRowById(ids.night, {}, NOW.getTime(), W)).toBeNull();
    await prisma.driver.update({ where: { id: ids.night }, data: { active: true } });
  });

  test("every driver that matches: the confirm names whose week it replaces, a change in between is refused, and Undo puts every week back", async () => {
    const match = { match: { q: "Bulk" } };
    const look = await previewSchedule(match, EVERYDAY, {}, W);
    // Bo (Mon-Fri) is replaced; Cy already has every day; Dee has none.
    expect(look).toMatchObject({ ok: true, count: 3, replaced: ["Bo Bulk"], replacedCount: 1, unset: 1 });
    if (!look.ok) throw new Error("preview");
    // Someone saves Cy's week in another tab: the token no longer fits, nothing is written.
    const cyV = await ver(ids.cy);
    expect(await saveSchedule(ids.cy, MONFRI, { version: cyV, now: at(10) }, W)).toMatchObject({ ok: true });
    const refused = await applyScheduleTo(match, EVERYDAY, { token: look.token, now: at(11) }, W);
    expect(refused).toMatchObject({ ok: false, stale: true });
    expect((await prisma.driverSchedule.findUnique({ where: { driverId: ids.bo } }))!.week).toEqual(MONFRI);
    expect(await prisma.driverSchedule.findUnique({ where: { driverId: ids.dee } })).toBeNull();
    // Look again, then apply: one statement for the rows there, one for the new one, one audit statement.
    const again = await previewSchedule(match, EVERYDAY, {}, W);
    if (!again.ok) throw new Error("preview");
    expect(again.replacedCount).toBe(2);
    const done = await applyScheduleTo(match, EVERYDAY, { token: again.token, now: at(12), by: "Dee Manager" }, W);
    expect(done).toMatchObject({ ok: true });
    if (!done.ok) throw new Error("apply");
    expect(Object.keys(done.versions).sort()).toEqual([ids.bo, ids.cy, ids.dee].sort());
    for (const id of [ids.bo, ids.cy, ids.dee]) {
      const r = (await prisma.driverSchedule.findUnique({ where: { driverId: id } }))!;
      expect(r.week).toEqual(EVERYDAY);
      expect(r.setBy).toBe("Dee Manager");
    }
    // Undo: Bo and Cy get Mon-Fri back, Dee has no schedule again.
    const back = await restoreSchedules(done.undo!, done.versions, { now: at(13) }, W);
    expect(back).toMatchObject({ ok: true, restored: 3, skipped: [] });
    expect((await prisma.driverSchedule.findUnique({ where: { driverId: ids.bo } }))!.week).toEqual(MONFRI);
    expect((await prisma.driverSchedule.findUnique({ where: { driverId: ids.cy } }))!.week).toEqual(MONFRI);
    expect(await prisma.driverSchedule.findUnique({ where: { driverId: ids.dee } })).toBeNull();
    if (back.ok) expect(back.versions[ids.dee]).toBe(NO_SCHEDULE);
  });

  test("Undo leaves alone a driver changed since, and names them", async () => {
    const done = await applyScheduleTo({ ids: [ids.bo, ids.cy] }, EVERYDAY, { now: at(20) }, W);
    if (!done.ok) throw new Error("apply");
    expect(await saveSchedule(ids.bo, THU_NIGHT, { version: done.versions[ids.bo], now: at(21) }, W)).toMatchObject({ ok: true });
    const back = await restoreSchedules(done.undo!, done.versions, { now: at(22) }, W);
    expect(back).toMatchObject({ ok: true, restored: 1, skipped: ["Bo Bulk"] });
    expect((await prisma.driverSchedule.findUnique({ where: { driverId: ids.bo } }))!.week).toEqual(THU_NIGHT);
    expect((await prisma.driverSchedule.findUnique({ where: { driverId: ids.cy } }))!.week).toEqual(MONFRI);
  });

  test("Undo of a clear brings the week back with the coming time off it took", async () => {
    const v = await ver(ids.alex);
    const comingBefore = await prisma.driverShiftException.count({ where: { driverId: ids.alex, dateKey: { gte: "2027-04-12" } } });
    expect(comingBefore).toBeGreaterThan(0);
    const cleared = await clearSchedule(ids.alex, { version: v, now: at(30) }, W);
    if (!cleared.ok) throw new Error("clear");
    expect(await prisma.driverSchedule.findUnique({ where: { driverId: ids.alex } })).toBeNull();
    expect(await prisma.driverShiftException.count({ where: { driverId: ids.alex, dateKey: { gte: "2027-04-12" } } })).toBe(0);
    // The past sick day stays.
    expect(await prisma.driverShiftException.count({ where: { driverId: ids.alex, dateKey: "2027-03-13" } })).toBe(1);
    const back = await restoreSchedules(cleared.undo!, cleared.versions, { now: at(31) }, W);
    expect(back).toMatchObject({ ok: true, restored: 1 });
    expect((await prisma.driverSchedule.findUnique({ where: { driverId: ids.alex } }))!.week).toEqual(MONFRI);
    expect(await prisma.driverShiftException.count({ where: { driverId: ids.alex, dateKey: { gte: "2027-04-12" } } })).toBe(comingBefore);
  });
});
