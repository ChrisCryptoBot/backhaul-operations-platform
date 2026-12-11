import { createECDH, randomBytes } from "node:crypto";
import webpush from "web-push";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import type { NotifyWho } from "@/lib/notify-catalog";
import { DEVICE_COOKIE, MAX_DEVICES, type PushMessage } from "@/lib/push";
import type { Role } from "@/lib/roles";
import { notifyPrefs, pauseNotices, readNotices, saveNotifyHow, saveNotifyLevel, type NoticePerson } from "@/server/tl/notices";
import { deskChoices } from "@/server/tl/notify-roles";
import { removeMember } from "@/server/tl/members";
import { addPushDevice, pushAway, pushAwayIfDue, pushDevices, removePushDevice, seePushDevice, testPushDevice } from "@/server/tl/push-devices";
import { GET as leave } from "@/app/(public)/auth/leave/route";

/**
 * Alerts review (module 14), Phase 7: pop-ups with the desk closed. A workspace of its own; the push service is replaced, so nothing leaves the machine.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/push-devices.integration.test.ts
 */
vi.mock("next/headers", () => ({ cookies: () => ({ get: () => undefined }), headers: () => new Headers() }));
const out: Array<{ endpoint: string; m: PushMessage }> = [];
let answer: "sent" | "gone" | "failed" = "sent";
vi.mock("@/server/push/send", () => ({
  sendPush: async (to: { endpoint: string }, m: PushMessage) => {
    out.push({ endpoint: to.endpoint, m });
    return answer;
  }
}));

const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "nr14p7-w";
const made = webpush.generateVAPIDKeys();
const ENV = { PUSH_VAPID_PUBLIC_KEY: made.publicKey, PUSH_VAPID_PRIVATE_KEY: made.privateKey, PUSH_VAPID_SUBJECT: "mailto:desk@example.test" };
const T0 = new Date();
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
let n = 0;
const browser = (tag: string) => {
  const e = createECDH("prime256v1");
  e.generateKeys();
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${W}-${tag}-${(n += 1)}`, keys: { p256dh: e.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
};

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("Phase 7: pop-ups with the desk closed", () => {
  const person = async (key: string, role: Role, name = key): Promise<NoticePerson> => {
    const who: NotifyWho = { role, grants: [], platform: false, desk: await deskChoices(W) };
    return { key, name, actorId: `id-${key}`, who, workspaceId: W };
  };
  /** On for this browser since T0, its desk closed since then. */
  const device = async (p: NoticePerson, tag = p.key, when = at(0)) => {
    await notifyPrefs(p, at(-600));
    const b = browser(tag);
    const got = await addPushDevice(p, { address: b, name: "Chrome on Windows", hereId: null }, when, ENV);
    if (!got.ok) throw new Error(got.error);
    return { id: got.id, endpoint: b.endpoint };
  };
  const notice = (min: number, what: string, o: { kind?: string; loadId?: string; href?: string } = {}) =>
    prisma.deskNotice.create({ data: { workspaceId: W, kind: o.kind ?? "driver_no", what, detail: "$4,200 for Acme Foods", href: o.href ?? "/loads/x", loadId: o.loadId, createdAt: at(min) } });
  const said = () => out.map((o) => o.m.title);

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: W, plan: "enterprise", timezone: "America/Chicago" } });
  });
  beforeEach(async () => {
    out.length = 0;
    answer = "sent";
    await prisma.pushDevice.deleteMany({ where: { workspaceId: W } });
    await prisma.deskNotice.deleteMany({ where: { workspaceId: W } });
    await prisma.personNotify.deleteMany({ where: { workspaceId: W } });
    await prisma.syncCursor.deleteMany({ where: { workspaceId: W } });
    await prisma.member.deleteMany({ where: { workspaceId: W } });
  });
  afterAll(wipe);

  test("closed and urgent: sent once, says only what happened, and opens the load", async () => {
    const dana = await person("demo:dispatcher", "dispatcher", "Dana");
    const d = await device(dana);
    await notice(5, "NR-1: Sam said no", { href: "/loads/nr-1" });
    expect(await pushAway(W, at(6), ENV)).toEqual({ sent: 1, gone: 0, failed: 0 });
    expect(out).toEqual([{ endpoint: d.endpoint, m: { title: "NR-1: Sam said no", href: "/loads/nr-1", urgent: true, ids: [expect.any(String)] } }]);
    expect(JSON.stringify(out)).not.toMatch(/\$|Acme/);
    expect(await pushAway(W, at(7), ENV)).toEqual({ sent: 0, gone: 0, failed: 0 });
    await notice(8, "NR-2: Sam said no");
    await pushAway(W, at(9), ENV);
    expect(said()).toEqual(["NR-1: Sam said no", "NR-2: Sam said no"]);
  });

  test("off until the server has its keys: nothing is sent or taken on", async () => {
    const dana = await person("demo:dispatcher", "dispatcher");
    await device(dana);
    await notice(5, "NR: no keys");
    expect(await pushAway(W, at(6), {})).toEqual({ sent: 0, gone: 0, failed: 0 });
    expect(await pushAwayIfDue(W, at(6), {})).toBeNull();
    expect(await addPushDevice(dana, { address: browser("x"), name: "x", hereId: null }, at(6), {})).toMatchObject({ ok: false });
    expect(out).toHaveLength(0);
  });

  test("a desk open on that browser does the telling: nothing is sent, not even after it closes; another browser of theirs is told", async () => {
    const dana = await person("demo:dispatcher", "dispatcher");
    const office = await device(dana, "office");
    const home = await device(dana, "home");
    await notice(5, "NR: while open");
    await seePushDevice(dana, office.id, at(5.5));
    await pushAway(W, at(6), ENV);
    expect(out.map((o) => o.endpoint)).toEqual([home.endpoint]);
    await pushAway(W, at(10), ENV);
    expect(out).toHaveLength(1);
    // Closed since 5.5: what comes now goes to both.
    await notice(11, "NR: after it closed");
    await pushAway(W, at(12), ENV);
    expect(out.slice(1).map((o) => o.endpoint).sort()).toEqual([home.endpoint, office.endpoint].sort());
  });

  test("only what is theirs, as loud as they have it: their level, their pause, their hours, read already, and by their choice for a closed desk", async () => {
    const dana = await person("demo:dispatcher", "dispatcher");
    await device(dana);
    // A pop-up, for a dispatcher: not sent until they say so.
    await notice(3, "NR: Sam said yes", { kind: "driver_yes" });
    await pushAway(W, at(3.5), ENV);
    expect(said()).toEqual([]);
    await saveNotifyHow(dana, { reach: { popup: { closed: true }, urgent: { closed: true } } }, at(3.6));
    await notice(4, "NR: Kim said yes", { kind: "driver_yes" });
    await pushAway(W, at(5), ENV);
    expect(said()).toEqual(["NR: Kim said yes"]);
    // Turned off, read, and paused.
    await saveNotifyLevel(dana, "driver_no", "off", at(6));
    await notice(7, "NR: off");
    await pushAway(W, at(8), ENV);
    await saveNotifyLevel(dana, "driver_no", "urgent", at(9));
    const read = await notice(10, "NR: read");
    await readNotices(dana, [read.id], at(10));
    await pushAway(W, at(11), ENV);
    await pauseNotices(dana, "hour", at(12));
    await notice(13, "NR: paused");
    await pushAway(W, at(14), ENV);
    // The pause over, what came during it is in the bell and is not sent late.
    await pushAway(W, at(80), ENV);
    await saveNotifyHow(dana, { reach: { popup: { closed: false }, urgent: { closed: false } } }, at(81));
    await notice(82, "NR: not when closed");
    await pushAway(W, at(83), ENV);
    expect(said()).toEqual(["NR: Kim said yes"]);
  });

  test("a person limited to Dallas hears nothing of Memphis; a role taken away takes it away", async () => {
    const m = await prisma.member.create({ data: { workspaceId: W, email: "p7@example.test", name: "Pat", role: "dispatcher", clerkUserId: "user_nr14p7" } });
    const mk = async (terminal: string) => {
      const v = await prisma.vehicle.create({ data: { workspaceId: W, name: `NR ${terminal} ${(n += 1)}`, terminal } });
      return (await prisma.load.create({ data: { workspaceId: W, vehicleId: v.id, loadNumber: `P7-${n}`, status: "draft", quotedRevenue: 1000, loadedMiles: 300 } })).id;
    };
    const [dallas, memphis] = [await mk("Dallas"), await mk("Memphis")];
    await prisma.memberScope.create({ data: { memberId: m.id, terminal: "Dallas" } });
    const pat = await person(m.id, "dispatcher", "Pat");
    await device(pat);
    await notice(5, "NR: Dallas", { loadId: dallas });
    await notice(5, "NR: Memphis", { loadId: memphis });
    await pushAway(W, at(6), ENV);
    expect(said()).toEqual(["NR: Dallas"]);
    await prisma.member.update({ where: { id: m.id }, data: { role: "viewer" } });
    await notice(7, "NR: Dallas again", { loadId: dallas });
    await pushAway(W, at(8), ENV);
    expect(said()).toEqual(["NR: Dallas"]);
    await prisma.load.deleteMany({ where: { workspaceId: W } });
    await prisma.vehicle.deleteMany({ where: { workspaceId: W } });
  });

  test("the push service says the browser is gone: it comes off the list; one that only missed is tried again, then let go", async () => {
    const dana = await person("demo:dispatcher", "dispatcher");
    await device(dana);
    await notice(5, "NR: missed");
    answer = "failed";
    expect(await pushAway(W, at(6), ENV)).toMatchObject({ failed: 1 });
    expect((await pushDevices(dana, null))[0]).toMatchObject({ stuck: true });
    answer = "sent";
    expect(await pushAway(W, at(6.5), ENV)).toMatchObject({ sent: 1 });
    expect((await pushDevices(dana, null))[0]).toMatchObject({ stuck: false });
    answer = "failed";
    await notice(7, "NR: never");
    for (let i = 0; i < 15; i += 1) await pushAway(W, at(8 + i * 0.25), ENV);
    expect(said().filter((s) => s === "NR: never")).toHaveLength(10);
    answer = "gone";
    // One only just turned on is not believed gone: the push service may not know it yet.
    const fresh = await device(dana, "fresh", at(0));
    expect(await testPushDevice(dana, fresh.id, ENV, fetch, at(0.1))).toMatchObject({ ok: false, error: expect.stringMatching(/Try again/) });
    expect(await pushDevices(dana, null)).toHaveLength(2);
    await removePushDevice(dana, fresh.id);
    await notice(20, "NR: gone");
    expect(await pushAway(W, at(21), ENV)).toEqual({ sent: 0, gone: 1, failed: 0 });
    expect(await pushDevices(dana, null)).toEqual([]);
  });

  test("two runs at once send it once; one look each quarter minute for the desk; nothing older than an hour", async () => {
    const dana = await person("demo:dispatcher", "dispatcher");
    await device(dana);
    await notice(5, "NR: once");
    await Promise.all([pushAway(W, at(6), ENV), pushAway(W, at(6), ENV), pushAway(W, at(6), ENV)]);
    expect(said()).toEqual(["NR: once"]);
    expect(await pushAwayIfDue(W, at(7), ENV)).not.toBeNull();
    expect(await pushAwayIfDue(W, at(7.1), ENV)).toBeNull();
    expect(await pushAwayIfDue(W, at(7.3), ENV)).not.toBeNull();
    await notice(8, "NR: held up");
    await pushAway(W, at(70), ENV);
    expect(said()).toEqual(["NR: once"]);
  });

  test("five at once are three and a line for the rest", async () => {
    const dana = await person("demo:dispatcher", "dispatcher");
    await device(dana);
    for (let i = 0; i < 5; i += 1) await notice(i * 2 + 1, `NR: no ${i}`);
    await pushAway(W, at(12), ENV);
    expect(said()).toEqual(["NR: no 4", "NR: no 3", "NR: no 2", "2 more on the desk"]);
  });

  test("the list is their own: it names the browser, never its address; nobody else can remove or test it", async () => {
    const dana = await person("demo:dispatcher", "dispatcher");
    const omar = await person("demo:admin", "admin");
    const d = await device(dana);
    const list = await pushDevices(dana, d.id);
    expect(list).toEqual([{ id: d.id, name: "Chrome on Windows", addedAt: at(0).getTime(), seenAt: at(0).getTime(), here: true, stuck: false }]);
    expect(await pushDevices(omar, null)).toEqual([]);
    await removePushDevice(omar, d.id);
    expect(await testPushDevice(omar, d.id, ENV)).toMatchObject({ ok: false });
    expect(await testPushDevice(dana, d.id, ENV)).toEqual({ ok: true });
    expect(said()).toEqual(["This is a test. A real one looks like this."]);
    await removePushDevice(dana, d.id);
    expect(await pushDevices(dana, null)).toEqual([]);
    for (let i = 0; i < MAX_DEVICES; i += 1) await device(dana, `many${i}`);
    expect(await addPushDevice(dana, { address: browser("more"), name: "x", hereId: null }, at(1), ENV)).toMatchObject({ ok: false, error: expect.stringMatching(/Remove one first/) });
    expect(await addPushDevice(omar, { address: { ...browser("x"), endpoint: "https://evil.example/x" }, name: "x", hereId: null }, at(1), ENV)).toMatchObject({ ok: false });
  });

  test("signing out, leaving the desk, or someone else signing in on that browser ends it", async () => {
    const dana = await person("demo:dispatcher", "dispatcher");
    const omar = await person("demo:admin", "admin");
    const a = await device(dana, "a");
    const res = await leave(new NextRequest("http://localhost:3102/auth/leave", { headers: { cookie: `${DEVICE_COOKIE}=${a.id}` } }));
    expect(res.headers.get("set-cookie")).toContain(`${DEVICE_COOKIE}=;`);
    expect(await pushDevices(dana, null)).toEqual([]);

    const b = await device(dana, "b");
    await seePushDevice(omar, b.id, at(1));
    expect(await pushDevices(dana, null)).toEqual([]);

    // The same browser turned on by the next person is theirs alone.
    const same = browser("same");
    await addPushDevice(dana, { address: same, name: "x", hereId: null }, at(1), ENV);
    await addPushDevice(omar, { address: same, name: "x", hereId: null }, at(2), ENV);
    expect([(await pushDevices(dana, null)).length, (await pushDevices(omar, null)).length]).toEqual([0, 1]);

    const keep = await prisma.member.create({ data: { workspaceId: W, email: "p7a@example.test", name: "Al", role: "admin" } });
    const m = await prisma.member.create({ data: { workspaceId: W, email: "p7b@example.test", name: "Bo", role: "dispatcher" } });
    const bo = await person(m.id, "dispatcher");
    await device(bo);
    expect(await removeMember(m.id, at(3), W)).toMatchObject({ ok: true });
    expect(await prisma.pushDevice.count({ where: { workspaceId: W, person: m.id } })).toBe(0);
    // A row left behind by any other way out goes at the next send, unsent.
    await prisma.pushDevice.create({ data: { id: "nr14p7-left", workspaceId: W, person: "nobody", name: "x", endpoint: browser("left").endpoint, p256dh: "x", auth: "x", seenAt: at(0), pushedUpTo: at(0) } });
    out.length = 0;
    await notice(5, "NR: for nobody");
    await pushAway(W, at(6), ENV);
    expect(await prisma.pushDevice.count({ where: { workspaceId: W, person: "nobody" } })).toBe(0);
    expect(out.every((o) => !o.endpoint.includes("left"))).toBe(true);
    void keep;
  });
});
