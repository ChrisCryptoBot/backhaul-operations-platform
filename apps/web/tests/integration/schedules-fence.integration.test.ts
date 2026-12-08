import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import type { Week } from "@/lib/shifts";
import { assignDriver } from "@/server/tl/dispatch";
import { applySchedule, clearSchedule, listScheduleRows, NO_SCHEDULE, removeTimeOff, saveSchedule, saveTimeOff } from "@/server/tl/shifts";

/**
 * Schedules plan Phase 1 on the demo_test database, in a workspace of its own: the five shift writes reach only drivers inside the person's terminals; a write from an older opening is refused
 * (time off moves the version too, and two writes from one opening cannot both pass); the person who set it is kept; the time-off conflict preview reads one window on both sides; dates are real
 * calendar days within 30 days back and 31 days long; an out-of-service driver is not scheduled; clearing takes the coming time off with it and keeps the past; the "no schedule" count is of
 * the drivers the list shows.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "sc-fence";

const wipe = async (id: string) => {
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspaceId: id } }, { driver: { workspaceId: id } }] } });
  await prisma.workspace.deleteMany({ where: { id } });
};
const MONFRI: Week = Array.from({ length: 7 }, (_, d) => (d >= 1 && d <= 5 ? { start: 6 * 60, end: 18 * 60 } : null));
const EVERYDAY: Week = Array.from({ length: 7 }, () => ({ start: 6 * 60, end: 18 * 60 }));
// Monday 12 April 2027, 10:00 Central: "today" for every write here.
const NOW = new Date("2027-04-12T15:00:00Z");
const stops = (pickup: string, delivery: string) => ({
  create: [
    { stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", timeWindowEarliest: new Date(pickup), timeWindowLatest: new Date(pickup) },
    { stopSequence: 2, stopType: "delivery", stopRole: "delivery", addressString: "Waco, TX", timeWindowEarliest: new Date(delivery), timeWindowLatest: new Date(delivery) }
  ]
});

describe.skipIf(!run)("Schedules Phase 1: the fence, the version and the integrity of a write", () => {
  const ids = { dallas: "", houston: "", gone: "", night: "" };

  beforeAll(async () => {
    await wipe(W);
    await prisma.workspace.create({ data: { id: W, name: "Schedules fence fleet", plan: "enterprise" } });
    const mk = (name: string, over: Record<string, unknown>) => prisma.driver.create({ data: { workspaceId: W, name, cdlExpiry: new Date("2031-01-01"), medicalCardExpiry: new Date("2031-01-01"), ...over } });
    ids.dallas = (await mk("Dana Dallas", { code: "DDAL", terminal: "Dallas" })).id;
    ids.houston = (await mk("Hank Houston", { code: "HHOU", terminal: "Houston" })).id;
    ids.gone = (await mk("Gil Gone", { code: "GGON", terminal: "Dallas", active: false })).id;
    ids.night = (await mk("Nell Night", { code: "NNIG", terminal: "Dallas" })).id;
    await saveSchedule(ids.houston, MONFRI, { now: NOW }, W);
    // Nell has a load on Wednesday 14 April at 22:00 Central (03:00Z on the 15th): outside a 06:00-18:00 day, inside a one-day 20:00-08:00 shift.
    const late = await prisma.load.create({ data: { workspaceId: W, loadNumber: "SC-WED", status: "accepted", quotedRevenue: 900, stops: stops("2027-04-15T03:00:00Z", "2027-04-15T04:00:00Z") } });
    await assignDriver({ loadId: late.id, driverId: ids.night, pay: { kind: "cpm", rate: 0.5 } }, new Date(), W);
  });
  afterAll(async () => {
    await wipe(W);
  });

  test("someone limited to Dallas cannot touch a Houston driver by any of the five writes, and nothing is written", async () => {
    const dallas = { allowed: "Dallas", now: NOW };
    const auditsBefore = await prisma.auditEvent.count({ where: { workspaceId: W, entityId: ids.houston } });
    expect(await saveSchedule(ids.houston, EVERYDAY, dallas, W)).toEqual({ ok: false, error: "One of those drivers is not on this desk." });
    expect(await applySchedule([ids.dallas, ids.houston], EVERYDAY, dallas, W)).toEqual({ ok: false, error: "One of those drivers is not on this desk." });
    expect(await clearSchedule(ids.houston, dallas, W)).toEqual({ ok: false, error: "That driver does not exist." });
    expect(await saveTimeOff(ids.houston, { dateKey: "2027-04-14", kind: "off" }, dallas, W)).toEqual({ ok: false, error: "That driver does not exist." });
    expect(await removeTimeOff(ids.houston, "2027-04-14", dallas, W)).toEqual({ ok: false, error: "That driver does not exist." });
    // The Houston week is untouched, nothing was added for Dallas, and no audit entry was written.
    expect((await prisma.driverSchedule.findUnique({ where: { driverId: ids.houston } }))!.week).toEqual(MONFRI);
    expect(await prisma.driverSchedule.findUnique({ where: { driverId: ids.dallas } })).toBeNull();
    expect(await prisma.driverShiftException.count({ where: { driverId: ids.houston } })).toBe(0);
    expect(await prisma.auditEvent.count({ where: { workspaceId: W, entityId: ids.houston } })).toBe(auditsBefore);
    // The same person reaches their own driver.
    expect(await saveSchedule(ids.dallas, MONFRI, { ...dallas, by: "Dee Manager" }, W)).toMatchObject({ ok: true });
    expect((await prisma.driverSchedule.findUnique({ where: { driverId: ids.dallas } }))!.setBy).toBe("Dee Manager");
  });

  test("a save from an older opening is refused, time off moves the version, and two writes from one opening cannot both pass", async () => {
    const opened = (await prisma.driverSchedule.findUnique({ where: { driverId: ids.dallas } }))!.updatedAt.toISOString();
    const later = new Date(NOW.getTime() + 60_000);
    const off = await saveTimeOff(ids.dallas, { dateKey: "2027-04-20", kind: "off", note: "Dentist" }, { version: opened, now: later, by: "Tab A" }, W);
    expect(off).toEqual({ ok: true, versions: { [ids.dallas]: later.toISOString() } });
    const row = (await prisma.driverSchedule.findUnique({ where: { driverId: ids.dallas } }))!;
    expect(row.updatedAt.toISOString()).toBe(later.toISOString());
    expect(row.setBy).toBe("Tab A");
    // Tab B opened before the time off: its week is refused, and the database keeps tab A's change.
    expect(await saveSchedule(ids.dallas, EVERYDAY, { version: opened, now: NOW }, W)).toEqual({ ok: false, stale: true, error: "Someone changed Dana Dallas's shifts since you opened them. Close and open again to see theirs." });
    expect((await prisma.driverSchedule.findUnique({ where: { driverId: ids.dallas } }))!.week).toEqual(MONFRI);
    expect(await prisma.driverShiftException.count({ where: { driverId: ids.dallas, dateKey: "2027-04-20" } })).toBe(1);
    // Two writes from the same opening at once: the rows are taken in turn, so the second sees the first and is refused.
    const v = later.toISOString();
    const both = await Promise.all([
      saveTimeOff(ids.dallas, { dateKey: "2027-04-21", kind: "off" }, { version: v, now: new Date(later.getTime() + 1000) }, W),
      saveTimeOff(ids.dallas, { dateKey: "2027-04-22", kind: "off" }, { version: v, now: new Date(later.getTime() + 2000) }, W)
    ]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.filter((r) => !r.ok && "stale" in r && r.stale)).toHaveLength(1);
    // A clear from the old opening is refused too.
    expect(await clearSchedule(ids.dallas, { version: opened, now: NOW }, W)).toMatchObject({ ok: false, stale: true });
  });

  test("adding time off later in the week does not report a load that an earlier one-day shift already covers", async () => {
    expect(await saveSchedule(ids.night, MONFRI, { now: NOW, force: true }, W)).toMatchObject({ ok: true });
    // Wednesday becomes a 20:00-08:00 night: the 22:00 load now fits.
    expect(await saveTimeOff(ids.night, { dateKey: "2027-04-14", kind: "shift", start: 20 * 60, end: 8 * 60 }, { now: NOW }, W)).toMatchObject({ ok: true });
    // Friday off touches no load: the Wednesday load must not be listed as a new conflict (it was before the window fix: Wednesday's change was missing from the new side only).
    expect(await saveTimeOff(ids.night, { dateKey: "2027-04-16", kind: "off" }, { now: NOW }, W)).toMatchObject({ ok: true });
    // Taking Friday back is not a conflict either; taking Wednesday's night back is, and it names the load.
    expect(await removeTimeOff(ids.night, "2027-04-16", { now: NOW }, W)).toMatchObject({ ok: true });
    expect(await removeTimeOff(ids.night, "2027-04-14", { now: NOW }, W)).toMatchObject({ ok: false, conflicts: [{ driverName: "Nell Night", loads: [{ loadNumber: "SC-WED" }] }] });
  });

  test("dates are real days, the first first, up to 31 days long and up to 30 days back", async () => {
    const at = { now: NOW };
    expect(await saveTimeOff(ids.dallas, { dateKey: "2027-02-31", kind: "off" }, at, W)).toEqual({ ok: false, error: "Pick a real date." });
    expect(await saveTimeOff(ids.dallas, { from: "2027-04-20", to: "2027-04-18", kind: "off" }, at, W)).toEqual({ ok: false, error: "Pick a range of up to 31 days, the first day first." });
    expect(await saveTimeOff(ids.dallas, { from: "2027-05-01", to: "2027-06-01", kind: "off" }, at, W)).toEqual({ ok: false, error: "Pick a range of up to 31 days, the first day first." });
    expect(await saveTimeOff(ids.dallas, { dateKey: "2027-03-12", kind: "off" }, at, W)).toEqual({ ok: false, error: "Time off can be recorded up to 30 days back." });
    // 30 days back is allowed, for the record.
    expect(await saveTimeOff(ids.dallas, { dateKey: "2027-03-13", kind: "off", note: "Sick" }, at, W)).toMatchObject({ ok: true });
    expect(await removeTimeOff(ids.dallas, "2027-02-30", at, W)).toEqual({ ok: false, error: "Pick a real date." });
  });

  test("an out-of-service driver is not scheduled and gets no time off, but an old schedule can still be cleared", async () => {
    expect(await applySchedule([ids.dallas, ids.gone], MONFRI, { now: NOW }, W)).toEqual({ ok: false, error: "Gil Gone is out of service; schedules are for active drivers." });
    await prisma.driverSchedule.create({ data: { workspaceId: W, driverId: ids.gone, week: MONFRI as unknown as object } });
    expect(await saveTimeOff(ids.gone, { dateKey: "2027-04-20", kind: "off" }, { now: NOW }, W)).toEqual({ ok: false, error: "Gil Gone is out of service; schedules are for active drivers." });
    expect(await clearSchedule(ids.gone, { now: NOW }, W)).toMatchObject({ ok: true, versions: { [ids.gone]: NO_SCHEDULE } });
  });

  test("clearing takes the coming time off with it and keeps the past; a second clear is a quiet no-op", async () => {
    // Dana has 2027-03-13 (past) and 2027-04-20 plus one of 21/22 (coming).
    const before = await prisma.driverShiftException.findMany({ where: { driverId: ids.dallas }, select: { dateKey: true } });
    expect(before.map((b) => b.dateKey)).toContain("2027-03-13");
    const out = await Promise.all([clearSchedule(ids.dallas, { now: NOW }, W), clearSchedule(ids.dallas, { now: NOW }, W)]);
    expect(out).toMatchObject([
      { ok: true, versions: { [ids.dallas]: NO_SCHEDULE } },
      { ok: true, versions: { [ids.dallas]: NO_SCHEDULE } }
    ]);
    // Only the clear that did something can be undone.
    expect(out.filter((o) => o.ok && o.undo)).toHaveLength(1);
    expect((await prisma.driverShiftException.findMany({ where: { driverId: ids.dallas }, select: { dateKey: true } })).map((r) => r.dateKey)).toEqual(["2027-03-13"]);
    // Read by what it says, not by time: the clear and an earlier save in this file share the same clock.
    const audit = await prisma.auditEvent.findMany({ where: { workspaceId: W, entityId: ids.dallas, action: "schedule_changed", summary: { startsWith: "Dana Dallas: shift schedule cleared" } } });
    expect(audit.map((a) => a.summary)).toEqual(["Dana Dallas: shift schedule cleared, with 2 coming days of time off or changes"]);
  });

  test("the count of drivers with no schedule is of the drivers the list shows", async () => {
    const dallas = await listScheduleRows({ terminal: "Dallas" }, NOW.getTime(), W);
    // Active Dallas drivers: Dana (cleared) and Nell (scheduled). Gil is out of service; Hank is in Houston.
    expect(dallas.total).toBe(2);
    expect(dallas.unset).toBe(1);
    expect((await listScheduleRows({ terminal: "Houston" }, NOW.getTime(), W)).unset).toBe(0);
    expect((await listScheduleRows({ q: "nell" }, NOW.getTime(), W)).unset).toBe(0);
    expect(dallas.rows.find((r) => r.name === "Dana Dallas")!.version).toBe(NO_SCHEDULE);
  });
});
