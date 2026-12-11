import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import { NOTICE_FOR_ACTION, type NotifyWho } from "@/lib/notify-catalog";
import type { Role } from "@/lib/roles";
import { clearAlertCache } from "@/server/tl/alerts";
import { recordAudit, recordAudits } from "@/server/tl/audit";
import { recordHealth } from "@/server/partners/health";
import { removeMember } from "@/server/tl/members";
import { clearMessageNotices, noticesForMessages, purgeNotices } from "@/server/tl/notice-write";
import { checkNotices, followLoad, listNotices, notifyPrefs, pauseNotices, readAllNotices, readNotices, saveNotifyHow, saveNotifyLevel, saveNotifyPreset, type NoticePerson } from "@/server/tl/notices";
import { CATCH_UP_AFTER_MS, syncSignals } from "@/server/tl/signals";

/**
 * Alerts review (module 14), Phase 3: each person is told what is theirs to hear, and nothing else. Workspaces of its own.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/notices.integration.test.ts
 */
const state = vi.hoisted(() => ({ demo: null as string | null }));
vi.mock("next/headers", () => ({ cookies: () => ({ get: (n: string) => (n === "desk-demo" && state.demo ? { value: state.demo } : undefined) }), headers: () => new Headers() }));

const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "nt14-w";
const OTHER = "nt14-other";
const min = (n: number) => new Date(Date.now() + n * 60_000);

const person = (key: string, role: Role, more: Partial<NoticePerson> & { grants?: string[] } = {}): NoticePerson => {
  const who: NotifyWho = { role, grants: more.grants ?? [], platform: false };
  return { key, name: more.name ?? key, actorId: more.actorId ?? `id-${key}`, who, workspaceId: more.workspaceId ?? W };
};

async function wipe() {
  for (const w of [W, OTHER]) {
    await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspaceId: w } }, { driver: { workspaceId: w } }] } });
    await prisma.auditEvent.deleteMany({ where: { workspaceId: w } });
    await prisma.assignmentEvent.deleteMany({ where: { workspaceId: w } });
    await prisma.signal.deleteMany({ where: { workspaceId: w } });
    await prisma.workspace.deleteMany({ where: { id: w } });
  }
}

describe.skipIf(!run)("what each person is told", () => {
  let dallas = "";
  let memphis = "";
  let sam = "";
  let rita = "";
  const dana = person("dana", "dispatcher");
  const omar = person("omar", "admin");
  const vic = person("vic", "viewer");
  const bill = person("bill", "accounting");
  const mgr = person("mgr", "driver_manager");
  const everyone = [dana, omar, vic, bill, mgr];
  let n = 0;
  const load = (vehicleId = dallas, more: object = {}) => prisma.load.create({ data: { workspaceId: W, vehicleId, loadNumber: `NT-${(n += 1)}`, quotedRevenue: 1000, loadedMiles: 300, ...more } });
  const did = (action: string, l: { id: string; loadNumber: string | null } | null, more: object = {}) =>
    recordAudit({ entity: "load", entityId: l?.id ?? null, loadId: l?.id ?? null, loadNumber: l?.loadNumber ?? null, action, summary: `${l?.loadNumber ?? "x"} ${action}`, workspaceId: W, actor: "Driver's phone", ...more } as Parameters<typeof recordAudit>[0]);
  const check = (p: NoticePerson, opts: Parameters<typeof checkNotices>[2] = {}, now = new Date()) => checkNotices(p, now, { list: true, allowed: null, ...opts });
  const heard = async (p: NoticePerson, opts: Parameters<typeof checkNotices>[2] = {}) => (await check(p, opts)).list!.map((x) => x.what);
  const pops = async (p: NoticePerson, now?: Date) => (await check(p, {}, now)).pops.map((x) => [x.what, x.level]);

  beforeAll(async () => {
    await wipe();
    for (const w of [W, OTHER]) await prisma.workspace.create({ data: { id: w, name: w, plan: "enterprise", timezone: "America/Chicago" } });
    dallas = (await prisma.vehicle.create({ data: { workspaceId: W, name: "NT Dallas", terminal: "Dallas" } })).id;
    memphis = (await prisma.vehicle.create({ data: { workspaceId: W, name: "NT Memphis", terminal: "Memphis" } })).id;
    sam = (await prisma.driver.create({ data: { workspaceId: W, name: "Sam Rivera", terminal: "Dallas", licenseNeed: "none" } })).id;
    rita = (await prisma.driver.create({ data: { workspaceId: W, name: "Rita Cole", terminal: "Memphis", licenseNeed: "none" } })).id;
  });
  beforeEach(async () => {
    state.demo = null;
    await prisma.deskNotice.deleteMany({ where: { workspaceId: W } });
    await prisma.personNotify.deleteMany({ where: { workspaceId: W } });
    // Everyone's desk was open before any of it happened.
    for (const p of everyone) await notifyPrefs(p, min(-60));
  });
  afterAll(wipe);

  test("a driver's no: urgent for the dispatcher, a pop-up for the driver manager, in the bell for the admin, nothing for the rest", async () => {
    const l = await load();
    await prisma.assignment.create({ data: { loadId: l.id, driverId: sam, payKind: "cpm", payRate: 0.5, status: "declined" } });
    await did("declined", l, { before: { Status: "Waiting for driver" }, after: { Status: "Driver declined" } });
    const what = `${l.loadNumber}: Sam Rivera said no`;
    expect(await pops(dana)).toEqual([[what, "urgent"]]);
    expect(await pops(mgr)).toEqual([[what, "popup"]]);
    expect([await pops(omar), await heard(omar)]).toEqual([[], [what]]);
    expect([await heard(vic), await heard(bill)]).toEqual([[], []]);
    const c = await check(dana);
    expect(c).toMatchObject({ unread: 1, urgent: true });
    expect(c.list![0]).toMatchObject({ href: `/loads/${l.id}`, by: null, read: false, cleared: false });
    expect(c.mark).not.toBe("");
  });

  test("turned off, the next one says nothing to them and still says it to the others; turned back on, it starts from then", async () => {
    expect(await saveNotifyLevel(dana, "driver_no", "off")).toEqual({ ok: true });
    const l = await load();
    await did("declined", l);
    expect(await heard(dana)).toEqual([]);
    expect(await heard(omar)).toHaveLength(1);
    expect(await saveNotifyLevel(dana, "driver_no", "popup", min(0.001))).toEqual({ ok: true });
    expect(await heard(dana)).toEqual([]);
    await prisma.deskNotice.create({ data: { workspaceId: W, kind: "driver_no", what: "later", href: "/loads", createdAt: min(0.1) } });
    expect((await check(dana, {}, min(1))).pops.map((p) => p.what)).toEqual(["later"]);
  });

  test("nobody sets one that is not theirs to hear, nor a level that is not one", async () => {
    expect(await saveNotifyLevel(vic, "invoice_overdue", "urgent")).toMatchObject({ ok: false });
    expect(await saveNotifyLevel(dana, "people", "urgent")).toMatchObject({ ok: false });
    expect(await saveNotifyLevel(dana, "nope", "urgent")).toMatchObject({ ok: false });
    expect(await saveNotifyLevel(dana, "driver_no", "loud")).toMatchObject({ ok: false });
    expect(await saveNotifyPreset(dana, "loud")).toMatchObject({ ok: false });
  });

  test("a role taken away takes its notices with it, whatever the person had chosen", async () => {
    await prisma.deskNotice.create({ data: { workspaceId: W, kind: "invoice_overdue", what: "NT: the invoice is overdue", href: "/invoices" } });
    expect(await heard(bill)).toHaveLength(1);
    expect(await heard({ ...bill, who: { ...bill.who, role: "viewer" } })).toEqual([]);
    await prisma.personNotify.update({ where: { workspaceId_person: { workspaceId: W, person: "vic" } }, data: { levels: { invoice_overdue: { l: "urgent" } } } });
    expect(await heard(vic)).toEqual([]);
  });

  test("terminals are walls: a Dallas person hears of Dallas loads, drivers and trailers, and of nothing that is nobody's in particular", async () => {
    const here = await load(dallas);
    const there = await load(memphis);
    const trailer = await prisma.trailer.create({ data: { workspaceId: W, number: "NT-T1", terminal: "Memphis" } });
    await did("declined", here);
    await did("declined", there);
    await prisma.deskNotice.createMany({
      data: [
        { workspaceId: W, kind: "time_off", what: "Rita off", href: "/x", driverId: rita },
        { workspaceId: W, kind: "time_off", what: "Sam off", href: "/x", driverId: sam },
        { workspaceId: W, kind: "trailer_papers", what: "trailer", href: "/x", trailerId: trailer.id },
        { workspaceId: W, kind: "phone_link", what: "a phone nobody has", href: "/x" }
      ]
    });
    expect((await heard(dana, { allowed: ["Dallas"] })).sort()).toEqual([`${here.loadNumber}: The driver said no`, "Sam off"].sort());
    expect(await heard(dana, { allowed: [] })).toEqual([]);
    expect(await heard(dana)).toHaveLength(6);
    expect((await listNotices(dana, 1, new Date(), ["Dallas"])).total).toBe(2);
    await prisma.trailer.delete({ where: { id: trailer.id } });
  });

  test("another company's are never seen, read or opened", async () => {
    const theirs = await prisma.deskNotice.create({ data: { workspaceId: OTHER, kind: "driver_no", what: "theirs", href: "/x" } });
    expect(await heard(dana)).toEqual([]);
    await readNotices(dana, [theirs.id]);
    expect(await prisma.noticeRead.count({ where: { noticeId: theirs.id } })).toBe(0);
  });

  test("you are not told what you did yourself, and a driver's phone is nobody's own doing", async () => {
    const l = await load();
    state.demo = "dispatcher";
    await did("cancelled", l, { actor: undefined });
    const doing = person("demo:dispatcher", "dispatcher", { actorId: "demo:dispatcher" });
    await notifyPrefs(doing, min(-60));
    expect(await heard(doing)).toEqual([]);
    const c = await check(dana);
    expect(c.list![0]).toMatchObject({ what: `${l.loadNumber}: cancelled` });
    expect(c.list![0]!.by).toBeTruthy();
    // The same person's desk brought in a driver's answer: that is the driver's doing.
    await did("declined", l, { actor: "Driver's phone" });
    expect(await heard(doing)).toEqual([`${l.loadNumber}: The driver said no`]);
  });

  test("nothing from before they started, and nothing over 30 days", async () => {
    await prisma.deskNotice.create({ data: { workspaceId: W, kind: "driver_no", what: "old", href: "/x", createdAt: min(-120) } });
    expect(await heard(dana)).toEqual([]);
    await prisma.personNotify.update({ where: { workspaceId_person: { workspaceId: W, person: "dana" } }, data: { createdAt: new Date(Date.now() - 60 * 86_400_000) } });
    expect(await heard(dana)).toEqual(["old"]);
    await prisma.deskNotice.create({ data: { workspaceId: W, kind: "driver_no", what: "older", href: "/x", createdAt: new Date(Date.now() - 31 * 86_400_000) } });
    expect(await heard(dana)).toEqual(["old"]);
    expect(await purgeNotices(W, new Date(Date.now() - 30 * 86_400_000))).toBe(1);
    // Someone new, opening the desk for the first time, is shown nothing that was already there.
    expect((await check(person("new", "dispatcher"))).unread).toBe(0);
  });

  test("read by one is still unread for another; all read; and a new one is unread again", async () => {
    await did("declined", await load());
    await did("declined", await load());
    const c = await check(dana);
    expect(c.unread).toBe(2);
    await readNotices(dana, [c.list![0]!.ids[0]!]);
    await readNotices(dana, [c.list![0]!.ids[0]!]);
    expect((await check(dana)).unread).toBe(1);
    expect((await check(omar)).unread).toBe(2);
    await readAllNotices(dana);
    const after = await check(dana);
    expect([after.unread, after.urgent, after.pops, after.list!.map((x) => x.read)]).toEqual([0, false, [], [true, true]]);
    await prisma.deskNotice.create({ data: { workspaceId: W, kind: "driver_no", what: "new", href: "/x", createdAt: min(0.1) } });
    expect((await check(dana, {}, min(1))).unread).toBe(1);
  });

  test("put right, it stops shouting: sent again clears the no, and it stays in the list as cleared", async () => {
    const l = await load();
    await did("declined", l);
    await did("sent", l, { actor: "Dana" });
    const c = await check(dana);
    expect([c.unread, c.urgent, c.pops]).toEqual([0, false, []]);
    expect(c.list![0]).toMatchObject({ cleared: true, what: `${l.loadNumber}: The driver said no` });
  });

  test("a pop-up is for ten minutes, an urgent one for twelve hours, and after that they wait in the bell", async () => {
    const at = async (kind: string, mins: number) => {
      await prisma.deskNotice.deleteMany({ where: { workspaceId: W } });
      await prisma.deskNotice.create({ data: { workspaceId: W, kind, what: kind, href: "/x", createdAt: min(-mins) } });
      const c = await check(dana);
      return [c.pops.length, c.unread];
    };
    await prisma.personNotify.updateMany({ where: { workspaceId: W, person: "dana" }, data: { createdAt: min(-60 * 24) } });
    expect(await at("driver_yes", 9)).toEqual([1, 1]);
    expect(await at("driver_yes", 11)).toEqual([0, 1]);
    expect(await at("driver_no", 60 * 11)).toEqual([1, 1]);
    expect(await at("driver_no", 60 * 13)).toEqual([0, 1]);
  });

  test("a pause, and the hours they work, hold it in the bell", async () => {
    await did("declined", await load());
    const { until } = await pauseNotices(dana, "hour");
    expect(until!.getTime()).toBeGreaterThan(Date.now() + 59 * 60_000);
    const c = await check(dana);
    expect([c.pops, c.unread, c.pausedUntil]).toEqual([[], 1, until!.getTime()]);
    expect((await pauseNotices(dana, "off")).until).toBeNull();
    expect(await pops(dana)).toHaveLength(1);
    await saveNotifyHow(dana, { hours: { days: [], from: 360, to: 1080, outside: "nothing" } });
    expect(await pops(dana)).toEqual([]);
    await saveNotifyHow(dana, { hours: { days: [], from: 360, to: 1080, outside: "urgent" } });
    expect(await pops(dana)).toHaveLength(1);
  });

  test("until tomorrow ends when their day starts, on the desk's clock", async () => {
    const now = new Date("2026-12-11T01:30:00Z"); // Thursday 7:30 PM in Chicago
    expect((await pauseNotices(dana, "tomorrow", now)).until).toEqual(new Date("2026-12-11T12:00:00Z"));
  });

  test("only the loads I sent or follow", async () => {
    const mine = await load();
    const followed = await load();
    const other = await load();
    await did("sent", mine, { actor: "dana" });
    await did("sent", other, { actor: "someone else" });
    await saveNotifyHow(dana, { onlyMine: true });
    expect(await followLoad(dana, followed.id, true, null)).toEqual({ ok: true });
    for (const l of [mine, followed, other]) await did("accepted", l);
    await prisma.deskNotice.create({ data: { workspaceId: W, kind: "time_off", what: "Sam off", href: "/x", driverId: sam } });
    const all = await heard(dana);
    expect(all.filter((x) => /said yes/.test(x)).sort()).toEqual([mine, followed].map((l) => `${l.loadNumber}: The driver said yes`).sort());
    expect(all).toContain("Sam off");
    // A load they follow comes up on screen even when its kind only waits in the bell.
    await did("delivered", followed);
    await did("delivered", mine);
    expect(await pops(dana)).toContainEqual([`${followed.loadNumber}: delivered`, "popup"]);
    expect((await pops(dana)).map((x) => x[0])).not.toContain(`${mine.loadNumber}: delivered`);
    await followLoad(dana, followed.id, false);
    expect((await heard(dana)).join()).not.toContain(followed.loadNumber!);
    expect(await followLoad(dana, (await load(memphis)).id, true, ["Dallas"])).toMatchObject({ ok: false });
  });

  test("five alike in a minute are one line, and opening it reads all five", async () => {
    for (let i = 0; i < 5; i += 1) await did("accepted", await load());
    const c = await check(dana);
    expect(c.pops).toHaveLength(1);
    expect(c.pops[0]).toMatchObject({ what: "A driver said yes (5)" });
    await readNotices(dana, c.pops[0]!.ids);
    expect((await check(dana)).unread).toBe(0);
  });

  test("a reload keeps a person's own choices, two set at once both stand, and a starting point puts them all back", async () => {
    await Promise.all([saveNotifyLevel(dana, "driver_no", "list"), saveNotifyLevel(dana, "driver_yes", "urgent")]);
    expect((await notifyPrefs(dana)).levels).toMatchObject({ driver_no: { l: "list" }, driver_yes: { l: "urgent" } });
    await saveNotifyPreset(dana, "quiet");
    const p = (await notifyPrefs(dana)).levels;
    expect([p.driver_no?.l, p.driver_yes?.l]).toEqual(["urgent", "list"]);
  });

  describe("what makes one", () => {
    const rows = () => prisma.deskNotice.findMany({ where: { workspaceId: W }, orderBy: { createdAt: "asc" } });

    test("everything the audit trail records goes through it, one by one or many at once, in the same transaction", async () => {
      const a = await load();
      const b = await load();
      await recordAudits([a, b].map((l) => ({ entity: "load" as const, entityId: l.id, loadId: l.id, loadNumber: l.loadNumber, action: "cancelled" as const, summary: "x", reason: "Customer pulled it", workspaceId: W })));
      expect((await rows()).map((r) => [r.kind, r.loadId, r.detail])).toEqual([["load_off", a.id, "Customer pulled it"], ["load_off", b.id, "Customer pulled it"]]);
      await expect(
        prisma.$transaction(async (tx) => {
          await recordAudit({ entity: "load", entityId: a.id, loadId: a.id, loadNumber: a.loadNumber, action: "tonu", summary: "x", workspaceId: W }, tx);
          throw new Error("undone");
        })
      ).rejects.toThrow("undone");
      expect(await rows()).toHaveLength(2);
    });

    test("no notice carries money, even when the reason for it did", async () => {
      const l = await load();
      await did("cancelled", l, { reason: "Broker only wanted $900" });
      expect((await rows())[0]!.detail).toBeNull();
      expect(JSON.stringify(await rows())).not.toContain("$");
    });

    test("an action nobody is told of writes nothing", async () => {
      expect(NOTICE_FOR_ACTION).not.toHaveProperty("check_call");
      await did("check_call", await load());
      expect(await rows()).toHaveLength(0);
    });

    test("an alert: new, then worse, then gone; a desk's first list is not news", async () => {
      await prisma.load.deleteMany({ where: { workspaceId: W } });
      await prisma.signal.deleteMany({ where: { workspaceId: W } });
      const t0 = new Date();
      const pickup = new Date(t0.getTime() + 6 * 3_600_000);
      const mk = (more: object = {}) => load(dallas, { status: "draft", stops: { create: [{ stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", referenceNumbers: ["1"], timeWindowEarliest: pickup }, { stopSequence: 2, stopType: "delivery", stopRole: "delivery", addressString: "Waco, TX", referenceNumbers: ["2"] }] }, ...more });
      await mk();
      clearAlertCache();
      await syncSignals(t0, W);
      expect(await prisma.signal.count({ where: { workspaceId: W, status: "open" } })).toBeGreaterThan(0);
      expect(await rows()).toHaveLength(0);

      const l = await mk();
      clearAlertCache();
      await syncSignals(new Date(t0.getTime() + 60_000), W);
      const first = await rows();
      expect(first.map((r) => [r.kind, r.loadId, r.what])).toEqual([["pickup_no_driver", l.id, `${l.loadNumber}: pickup is close and nobody is sent`]]);
      // Looking again says nothing again.
      clearAlertCache();
      await syncSignals(new Date(t0.getTime() + 120_000), W);
      expect(await rows()).toHaveLength(1);
      await prisma.load.update({ where: { id: l.id }, data: { status: "cancelled" } });
      clearAlertCache();
      await syncSignals(new Date(t0.getTime() + 180_000), W);
      expect((await rows())[0]!.clearedAt).not.toBeNull();
      await prisma.load.deleteMany({ where: { workspaceId: W } });
    });

    test("the first sync after a long gap is catching up, not news; the next one is news again", async () => {
      await prisma.load.deleteMany({ where: { workspaceId: W } });
      await prisma.signal.deleteMany({ where: { workspaceId: W } });
      const t0 = new Date();
      const at = (min: number) => new Date(t0.getTime() + min * 60_000);
      const pickup = new Date(t0.getTime() + 8 * 3_600_000);
      const mk = () => load(dallas, { status: "draft", stops: { create: [{ stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", referenceNumbers: ["1"], timeWindowEarliest: pickup }, { stopSequence: 2, stopType: "delivery", stopRole: "delivery", addressString: "Waco, TX", referenceNumbers: ["2"] }] } });
      await mk();
      clearAlertCache();
      await syncSignals(t0, W);
      // Nobody synced for two hours: what came true meanwhile is kept, and nobody is told.
      await mk();
      clearAlertCache();
      await syncSignals(at(CATCH_UP_AFTER_MS / 60_000 + 60), W);
      expect(await prisma.signal.count({ where: { workspaceId: W, status: "open" } })).toBe(2);
      expect(await rows()).toHaveLength(0);
      // A minute later, watching again.
      const l = await mk();
      clearAlertCache();
      await syncSignals(at(CATCH_UP_AFTER_MS / 60_000 + 61), W);
      expect((await rows()).map((r) => r.loadId)).toEqual([l.id]);
      await prisma.load.deleteMany({ where: { workspaceId: W } });
    });

    test("a driver wrote: one each, the newest standing for the rest, until they are read", async () => {
      await noticesForMessages(W, [sam, sam], new Date());
      await noticesForMessages(W, [sam], new Date());
      expect((await rows()).map((r) => [r.what, r.clearedAt != null])).toEqual([["Sam Rivera wrote", true], ["Sam Rivera wrote", false]]);
      expect(await pops(dana)).toEqual([["Sam Rivera wrote", "popup"]]);
      await clearMessageNotices(W, sam);
      expect((await check(dana)).unread).toBe(0);
    });

    test("a connection that stops is said once, and put right when it works again", async () => {
      await prisma.partnerConnection.create({ data: { workspaceId: W, capability: "payroll", provider: "gusto", status: "connected" } });
      const fail = () => recordHealth(W, "payroll", "gusto", { ok: false, code: "upstream_error", message: "no" } as never);
      for (let i = 0; i < 12; i += 1) await fail();
      expect((await rows()).map((r) => r.kind)).toEqual(["connection_stopped"]);
      await recordHealth(W, "payroll", "gusto", { ok: true, data: null } as never);
      expect((await rows())[0]!.clearedAt).not.toBeNull();
    });

    test("a removed member takes their choices, what they read and what they followed", async () => {
      await prisma.member.create({ data: { workspaceId: W, name: "Keep", email: "keep@nt14.test", role: "admin", clerkUserId: "nt14-keep" } });
      const m = await prisma.member.create({ data: { workspaceId: W, name: "Gone", email: "gone@nt14.test", role: "dispatcher" } });
      const gone = person(m.id, "dispatcher");
      const l = await load();
      await did("declined", l);
      await notifyPrefs(gone);
      await followLoad(gone, l.id, true, null);
      await readNotices(gone, (await rows()).map((r) => r.id));
      expect(await removeMember(m.id, new Date(), W)).toMatchObject({ ok: true });
      expect([await prisma.personNotify.count({ where: { person: m.id } }), await prisma.noticeRead.count({ where: { person: m.id } }), await prisma.loadFollow.count({ where: { person: m.id } })]).toEqual([0, 0, 0]);
    });
  });
});
