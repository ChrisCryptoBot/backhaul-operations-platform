import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import type { Week } from "@/lib/shifts";
import { assignDriver } from "@/server/tl/dispatch";
import { readBoardLoads } from "@/server/tl/queries";
import { applySchedule, removeTimeOff, saveSchedule, saveTimeOff, shiftFlagsFor } from "@/server/tl/shifts";

/**
 * Schedules plan Phase 3 on the demo_test database: a sick call on a load already with the driver reaches dispatch. The conflict names the assignment's status; Save anyway over a live load needs
 * a reason, which the audit entry keeps; a draft needs none; several loads read as a list; and the Dispatch queue's flag finds the load whose driver is now off duty on a coming stop.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "sc-sick";

const wipe = async (id: string) => {
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspaceId: id } }, { driver: { workspaceId: id } }] } });
  await prisma.workspace.deleteMany({ where: { id } });
};
const MONFRI: Week = Array.from({ length: 7 }, (_, d) => (d >= 1 && d <= 5 ? { start: 6 * 60, end: 18 * 60 } : null));
// Monday 12 April 2027, 10:00 Central.
const NOW = new Date("2027-04-12T15:00:00Z");
const at = (mins: number) => new Date(NOW.getTime() + mins * 60_000);
const ver = async (driverId: string) => (await prisma.driverSchedule.findUnique({ where: { driverId } }))!.updatedAt.toISOString();
const stops = (pickup: string, delivery: string) => ({
  create: [
    { stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", timeWindowEarliest: new Date(pickup), timeWindowLatest: new Date(pickup) },
    { stopSequence: 2, stopType: "delivery", stopRole: "delivery", addressString: "Waco, TX", timeWindowEarliest: new Date(delivery), timeWindowLatest: new Date(delivery) }
  ]
});

describe.skipIf(!run)("Schedules Phase 3: a sick call on a live load reaches dispatch", () => {
  const ids = { casey: "", drew: "", fri: "", fri2: "", thu: "" };

  beforeAll(async () => {
    await wipe(W);
    await prisma.workspace.create({ data: { id: W, name: "Schedules sick-call fleet", plan: "enterprise" } });
    const mk = (name: string, code: string) => prisma.driver.create({ data: { workspaceId: W, name, code, cdlExpiry: new Date("2031-01-01"), medicalCardExpiry: new Date("2031-01-01") } });
    ids.casey = (await mk("Casey Sick", "CSIK")).id;
    ids.drew = (await mk("Drew Draft", "DDRF")).id;
    await saveSchedule(ids.casey, MONFRI, { now: NOW }, W);
    await saveSchedule(ids.drew, MONFRI, { now: NOW }, W);
    // Friday 16 April, 10:00 to 15:00 Central: inside Mon-Fri 06:00-18:00.
    const mkLoad = async (n: string, pickup: string, delivery: string, driverId: string, status: string) => {
      const l = await prisma.load.create({ data: { workspaceId: W, loadNumber: n, status: "accepted", quotedRevenue: 900, stops: stops(pickup, delivery) } });
      await assignDriver({ loadId: l.id, driverId, pay: { kind: "cpm", rate: 0.5 } }, new Date(), W);
      await prisma.assignment.updateMany({ where: { loadId: l.id }, data: { status } });
      return l.id;
    };
    ids.fri = await mkLoad("SC-FRI1", "2027-04-16T15:00:00Z", "2027-04-16T20:00:00Z", ids.casey, "dispatched");
    ids.fri2 = await mkLoad("SC-FRI2", "2027-04-16T21:00:00Z", "2027-04-16T22:00:00Z", ids.casey, "draft");
    ids.thu = await mkLoad("SC-THU", "2027-04-15T15:00:00Z", "2027-04-15T20:00:00Z", ids.drew, "draft");
  });
  afterAll(async () => {
    await wipe(W);
  });

  test("the conflict names the status, lists both loads, and Save anyway over a live load needs a reason the audit keeps", async () => {
    const held = await saveTimeOff(ids.casey, { from: "2027-04-16", kind: "off", note: "Sick" }, { version: await ver(ids.casey), now: at(1) }, W);
    if (held.ok || !("conflicts" in held)) throw new Error("expected a conflict");
    const c = held.conflicts[0]!;
    expect(c.loads.map((l) => [l.loadNumber, l.status, l.live])).toEqual(
      expect.arrayContaining([
        ["SC-FRI1", "dispatched", true],
        ["SC-FRI2", "draft", false]
      ])
    );
    expect(c.text).toContain("(SC-FRI1, SC-FRI2)");
    expect(c.text).toContain("SC-FRI1 is dispatched.");
    expect(c.text).not.toContain("SC-FRI2 is");
    // Anyway, but no reason (or two letters): held again, asking for one; nothing written.
    for (const reason of [undefined, " ok "]) {
      const out = await saveTimeOff(ids.casey, { from: "2027-04-16", kind: "off", note: "Sick" }, { version: await ver(ids.casey), now: at(2), force: true, reason }, W);
      expect(out).toMatchObject({ ok: false, needReason: true });
    }
    expect(await prisma.driverShiftException.count({ where: { driverId: ids.casey } })).toBe(0);
    // With a reason it saves, and the audit entry keeps the reason and the load numbers.
    expect(await saveTimeOff(ids.casey, { from: "2027-04-16", kind: "off", note: "Sick" }, { version: await ver(ids.casey), now: at(3), force: true, reason: "Called in sick; Sam covers" }, W)).toMatchObject({ ok: true });
    const audit = await prisma.auditEvent.findFirst({ where: { workspaceId: W, entityId: ids.casey, action: "time_off_added" }, orderBy: { createdAt: "desc" } });
    expect(audit!.reason).toBe("Called in sick; Sam covers");
    expect(audit!.summary).toContain("SC-FRI1");
  });

  test("the Dispatch queue flags the load whose driver is now off duty on a coming stop, and only that driver's", async () => {
    const open = await readBoardLoads(W, "open", null);
    const flags = await shiftFlagsFor(open, NOW.getTime(), W);
    expect(flags.get(ids.fri)?.words).toBe("Pickup falls on a day off.");
    expect(flags.has(ids.fri2)).toBe(true);
    expect(flags.has(ids.thu)).toBe(false);
    // Once the stops are past, the flag is history and goes.
    expect((await shiftFlagsFor(open, new Date("2027-04-17T00:00:00Z").getTime(), W)).size).toBe(0);
  });

  test("a conflict on a draft load saves anyway with no reason; removing the time off over a live load asks again", async () => {
    const held = await saveTimeOff(ids.drew, { from: "2027-04-15", kind: "off" }, { version: await ver(ids.drew), now: at(4) }, W);
    expect(held).toMatchObject({ ok: false, conflicts: [{ loads: [{ loadNumber: "SC-THU", status: "draft", live: false }] }] });
    expect(await saveTimeOff(ids.drew, { from: "2027-04-15", kind: "off" }, { version: await ver(ids.drew), now: at(5), force: true }, W)).toMatchObject({ ok: true });
    const audit = await prisma.auditEvent.findFirst({ where: { workspaceId: W, entityId: ids.drew, action: "time_off_added" }, orderBy: { createdAt: "desc" } });
    expect(audit!.reason).toBeNull();
    // A week for Casey that moves Friday's hours off the live load is held the same way, by id or in bulk.
    const late: Week = MONFRI.map((d) => (d ? { start: 16 * 60, end: 23 * 60 } : null));
    const v = await ver(ids.casey);
    expect(await removeTimeOff(ids.casey, { from: "2027-04-16", to: "2027-04-16", kind: "off", note: "Sick" }, { version: v, now: at(6) }, W)).toMatchObject({ ok: true });
    expect(await applySchedule([ids.casey], late, { versions: { [ids.casey]: await ver(ids.casey) }, now: at(7), force: true }, W)).toMatchObject({ ok: false, needReason: true });
    expect(await applySchedule([ids.casey], late, { versions: { [ids.casey]: await ver(ids.casey) }, now: at(8), force: true, reason: "Night run this week" }, W)).toMatchObject({ ok: true });
    const bulk = await prisma.auditEvent.findFirst({ where: { workspaceId: W, entityId: ids.casey, action: "schedule_changed" }, orderBy: { createdAt: "desc" } });
    expect(bulk!.reason).toBe("Night run this week");
  });
});
