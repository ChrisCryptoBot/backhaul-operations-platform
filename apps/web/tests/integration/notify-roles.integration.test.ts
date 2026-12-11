import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import type { NotifyWho } from "@/lib/notify-catalog";
import type { Role } from "@/lib/roles";
import { clearAlertCache } from "@/server/tl/alerts";
import { emailAway } from "@/server/tl/notice-email";
import { checkNotices, notifyPrefs, readNotices, saveNotifyHow, saveNotifyLevel, takeNotice, type NoticePerson } from "@/server/tl/notices";
import { deskChoices, saveEscalateMinutes, saveRoleNotify } from "@/server/tl/notify-roles";
import { signalOwners, syncSignals } from "@/server/tl/signals";

/**
 * Alerts review (module 14), Phase 4: the admin's say for each role, "I'm on it", moving up to the admins, and email when away. A workspace of its own.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/notify-roles.integration.test.ts
 */
vi.mock("next/headers", () => ({ cookies: () => ({ get: () => undefined }), headers: () => new Headers() }));

const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "nr14-w";
const T0 = new Date();
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

async function wipe() {
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspaceId: W } }, { driver: { workspaceId: W } }] } });
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.signal.deleteMany({ where: { workspaceId: W } });
  await prisma.serviceUsage.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("Phase 4: the admin's say, I'm on it, moving up, email", () => {
  let dallas = "";
  let n = 0;
  /** People as the desk would build them: with what the admin set for their role. */
  const person = async (key: string, role: Role, name = key): Promise<NoticePerson> => {
    const who: NotifyWho = { role, grants: [], platform: false, desk: await deskChoices(W) };
    return { key, name, actorId: `id-${key}`, who, workspaceId: W };
  };
  const load = (pickupInHours = 6) =>
    prisma.load.create({
      data: {
        workspaceId: W,
        vehicleId: dallas,
        loadNumber: `NR-${(n += 1)}`,
        status: "draft",
        quotedRevenue: 1000,
        loadedMiles: 300,
        stops: { create: [{ stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", referenceNumbers: ["1"], timeWindowEarliest: new Date(T0.getTime() + pickupInHours * 3_600_000) }, { stopSequence: 2, stopType: "delivery", stopRole: "delivery", addressString: "Waco, TX", referenceNumbers: ["2"] }] }
      }
    });
  const sync = async (when: Date) => {
    clearAlertCache();
    return syncSignals(when, W);
  };

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: W, plan: "enterprise", timezone: "America/Chicago" } });
    dallas = (await prisma.vehicle.create({ data: { workspaceId: W, name: "NR Dallas", terminal: "Dallas" } })).id;
  });
  beforeEach(async () => {
    await prisma.deskNotice.deleteMany({ where: { workspaceId: W } });
    await prisma.personNotify.deleteMany({ where: { workspaceId: W } });
    await prisma.roleNotify.deleteMany({ where: { workspaceId: W } });
    await prisma.notificationLog.deleteMany({ where: { workspaceId: W } });
    await prisma.serviceUsage.deleteMany({ where: { workspaceId: W } });
    await prisma.signal.deleteMany({ where: { workspaceId: W } });
    await prisma.load.deleteMany({ where: { workspaceId: W } });
    await prisma.syncCursor.deleteMany({ where: { workspaceId: W } });
    await prisma.workspace.update({ where: { id: W }, data: { escalateMinutes: 15 } });
  });
  afterAll(wipe);

  describe("4.1 what each role is told", () => {
    test("Admin requires an item for dispatchers: a dispatcher sees it locked and the server refuses a lower level; the change is audited", async () => {
      expect(await saveRoleNotify("dispatcher", "late", { required: true }, T0, W)).toEqual({ ok: true });
      const dana = await person("dana", "dispatcher");
      await notifyPrefs(dana, at(-60));
      expect(await saveNotifyLevel(dana, "late", "list")).toEqual({ ok: false, error: expect.stringMatching(/Your admin requires this at/) });
      expect(await saveNotifyLevel(dana, "late", "off")).toMatchObject({ ok: false });
      expect(await saveNotifyLevel(dana, "late", "urgent")).toEqual({ ok: true });
      // Another role is untouched.
      const omar = await person("omar", "admin");
      await notifyPrefs(omar, at(-60));
      expect(await saveNotifyLevel(omar, "late", "off")).toEqual({ ok: true });
      const audit = await prisma.auditEvent.findFirst({ where: { workspaceId: W, action: "notify_roles_changed" } });
      expect(audit?.summary).toMatch(/dispatcher/i);
    });

    test("a level for a role changes where its people start; only differences are kept; nonsense is refused", async () => {
      expect(await saveRoleNotify("dispatcher", "late", { level: "popup" }, T0, W)).toEqual({ ok: true });
      const dana = await person("dana", "dispatcher");
      expect(dana.who.desk?.dispatcher?.late?.level).toBe("popup");
      // Back to the catalogue's: the row goes.
      const start = (await import("@/lib/notify-catalog")).notifyItem("late")!.levels.dispatcher!;
      expect(await saveRoleNotify("dispatcher", "late", { level: start }, T0, W)).toEqual({ ok: true });
      expect(await prisma.roleNotify.count({ where: { workspaceId: W } })).toBe(0);
      expect(await saveRoleNotify("dispatcher", "keys_money", { level: "urgent" }, T0, W)).toMatchObject({ ok: false });
      expect(await saveRoleNotify("boss", "late", { level: "urgent" }, T0, W)).toMatchObject({ ok: false });
      expect(await saveRoleNotify("dispatcher", "late", { level: "loud" }, T0, W)).toMatchObject({ ok: false });
      expect(await saveRoleNotify("dispatcher", "card_lapsed", { level: "off", required: true }, T0, W)).toMatchObject({ ok: false });
      expect(await saveEscalateMinutes(0, T0, W)).toMatchObject({ ok: false });
      expect(await saveEscalateMinutes(300, T0, W)).toMatchObject({ ok: false });
      expect(await saveEscalateMinutes(null, T0, W)).toEqual({ ok: true });
      expect((await prisma.workspace.findUnique({ where: { id: W } }))?.escalateMinutes).toBeNull();
    });
  });

  describe("4.2 I'm on it", () => {
    test("a dispatcher takes an urgent alert: everyone sees the name, it stops shouting, Alerts and Signals show it; a viewer may not", async () => {
      await load();
      await sync(at(0));
      const dana = await person("dana", "dispatcher", "Dana");
      const omar = await person("omar", "admin", "Omar");
      const vic = await person("vic", "viewer");
      for (const p of [dana, omar, vic]) await notifyPrefs(p, at(-60));
      await load();
      await sync(at(1));
      const mine = (await checkNotices(dana, at(1.5), { list: true, allowed: null })).list!;
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ level: "urgent", taken: null, canTake: true });
      const id = mine[0]!.ids[0]!;
      expect(await takeNotice(vic, id, at(2), null)).toMatchObject({ ok: false });
      expect(await takeNotice(dana, id, at(2), null)).toEqual({ ok: true });
      expect(await takeNotice(omar, id, at(2), null)).toEqual({ ok: false, error: "Dana is already on it." });
      const seen = (await checkNotices(omar, at(2.5), { list: true, allowed: null })).list![0]!;
      expect(seen).toMatchObject({ taken: "Dana", canTake: false });
      const d = await checkNotices(dana, at(2.5), { list: true, allowed: null });
      expect([d.urgent, d.pops]).toEqual([false, []]);
      const s = await prisma.signal.findFirst({ where: { workspaceId: W, status: "acknowledged" } });
      expect(s?.ackedBy).toBe("Dana");
      expect([...(await signalOwners([s!.key], W)).values()]).toEqual(["Dana"]);
    });

    test("Billing takes an overdue invoice; a dispatcher who can see it may not", async () => {
      const l = await load();
      const dana = await person("dana", "dispatcher");
      const bill = await person("bill", "accounting", "Bill");
      for (const p of [dana, bill]) await notifyPrefs(p, at(-60));
      const nt = await prisma.deskNotice.create({ data: { workspaceId: W, kind: "invoice_overdue", what: `${l.loadNumber}: the invoice is overdue`, href: "/invoices", loadId: l.id, createdAt: at(0) } });
      expect(await takeNotice(dana, nt.id, at(1), null)).toEqual({ ok: false, error: "That one is for someone else to pick up." });
      expect(await takeNotice(bill, nt.id, at(1), null)).toEqual({ ok: true });
      expect((await prisma.deskNotice.findUnique({ where: { id: nt.id } }))?.takenBy).toBe("Bill");
    });
  });

  describe("4.3 moving up", () => {
    test("an untouched block goes once to the admins as urgent; a picked-up one and a cleared one never do", async () => {
      await saveEscalateMinutes(1, T0, W);
      const dana = await person("dana", "dispatcher", "Dana");
      const omar = await person("omar", "admin", "Omar");
      for (const p of [dana, omar]) await notifyPrefs(p, at(-60));
      // The desk's first list is not news; that one is marked as gone up already.
      await load();
      await sync(at(0));
      await prisma.signal.updateMany({ where: { workspaceId: W }, data: { escalatedAt: at(0) } });
      const [untouched, taken, cancelled] = [await load(), await load(), await load()];
      await sync(at(0.2));
      expect(await prisma.signal.count({ where: { workspaceId: W, level: "block", status: "open" } })).toBe(4);
      const takenNotice = await prisma.deskNotice.findFirstOrThrow({ where: { workspaceId: W, loadId: taken.id } });
      expect(await takeNotice(dana, takenNotice.id, at(0.5), null)).toEqual({ ok: true });
      await prisma.load.update({ where: { id: cancelled.id }, data: { status: "cancelled" } });
      await sync(at(0.6));
      const r = await sync(at(2));
      expect(r.movedUp).toBe(1);
      const up = await prisma.deskNotice.findMany({ where: { workspaceId: W, kind: "unpicked" } });
      expect(up.map((u) => u.loadId)).toEqual([untouched.id]);
      expect((await checkNotices(omar, at(2.1), { list: true, allowed: null })).pops.filter((p) => p.level === "urgent").map((p) => [p.kind, p.detail])).toEqual([["unpicked", "Nobody has picked it up in 1 minute."]]);
      expect((await checkNotices(dana, at(2.1), { list: true, allowed: null })).list!.some((l) => l.kind === "unpicked")).toBe(false);
      // Once.
      expect((await sync(at(3))).movedUp).toBe(0);
    });

    test("Never means never; a desk catching up marks what came due and tells nobody", async () => {
      await saveEscalateMinutes(null, T0, W);
      await sync(at(0));
      await load();
      await sync(at(0.2));
      expect((await sync(at(30))).movedUp).toBe(0);
      await saveEscalateMinutes(1, T0, W);
      await prisma.syncCursor.deleteMany({ where: { workspaceId: W } });
      expect((await sync(at(31))).movedUp).toBe(0);
      expect(await prisma.signal.count({ where: { workspaceId: W, escalatedAt: null, status: "open" } })).toBe(0);
    });
  });

  describe("4.4 email when away", () => {
    const sandboxEnv = { DESK_AUTH: "off" } as Record<string, string | undefined>;
    const nofetch = (() => Promise.reject(new Error("no network in tests"))) as unknown as typeof fetch;
    const urgent = async (min: number, what: string) => {
      const l = await load();
      return prisma.deskNotice.create({ data: { workspaceId: W, kind: "driver_no", what, href: `/loads/${l.id}`, loadId: l.id, createdAt: at(min) } });
    };
    const sent = () => prisma.notificationLog.findMany({ where: { workspaceId: W }, orderBy: { createdAt: "asc" } });

    test("three urgent, unread for ten minutes, are one email in the simulator; nothing more inside a quarter hour", async () => {
      const dana = await person("demo:dispatcher", "dispatcher");
      await notifyPrefs(dana, at(-60));
      for (const i of [1, 2, 3]) await urgent(0, `NR: driver ${i} said no`);
      expect((await emailAway(W, at(5), sandboxEnv, nofetch, null)).away).toBe(0);
      expect((await emailAway(W, at(11), sandboxEnv, nofetch, null)).away).toBe(1);
      const rows = await sent();
      expect(rows.map((r) => [r.kind, r.channel, r.state])).toEqual([["away", "sandbox", "sent"]]);
      expect(rows[0]!.subject).toBe("Urgent on the desk: 3 need you");
      // Another waits, but the last email was under a quarter hour ago; then it goes on its own.
      await urgent(12, "NR: a fourth said no");
      expect((await emailAway(W, at(23), sandboxEnv, nofetch, null)).away).toBe(0);
      expect((await emailAway(W, at(27), sandboxEnv, nofetch, null)).away).toBe(1);
      expect((await sent()).at(-1)!.subject).toBe("Urgent on the desk: NR: a fourth said no");
      expect((await emailAway(W, at(45), sandboxEnv, nofetch, null)).away).toBe(0);
    });

    test("read first, taken, or email turned off: none goes", async () => {
      const dana = await person("demo:dispatcher", "dispatcher", "Dana");
      await notifyPrefs(dana, at(-60));
      const a = await urgent(0, "NR: read in time");
      await readNotices(dana, [a.id], at(3));
      const b = await urgent(0, "NR: taken in time");
      expect(await takeNotice(dana, b.id, at(4), null)).toEqual({ ok: true });
      expect((await emailAway(W, at(11), sandboxEnv, nofetch, null)).away).toBe(0);
      expect(await saveNotifyHow(dana, { reach: { popup: { sound: false, computer: true }, urgent: { sound: true, computer: true, email: false } } }, at(12))).toEqual({ ok: true });
      await urgent(13, "NR: email off");
      expect((await emailAway(W, at(30), sandboxEnv, nofetch, null)).away).toBe(0);
      // Turned back on later, what was missed meanwhile is not sent.
      await saveNotifyHow(dana, { reach: { popup: { sound: false, computer: true }, urgent: { sound: true, computer: true, email: true } } }, at(31));
      expect((await emailAway(W, at(45), sandboxEnv, nofetch, null)).away).toBe(0);
      expect(await sent()).toHaveLength(0);
    });

    test("a signed-in member gets it at the address they sign in with, claimed against the ceiling; someone never signed in gets none; the ceiling holds", async () => {
      process.env.DESK_SPEND_METER = "on";
      const env = { DESK_AUTH: "on", RESEND_API_KEY: "re_test", NOTIFY_FROM_EMAIL: "desk@example.test" } as Record<string, string | undefined>;
      const calls: Array<{ to: string[] }> = [];
      const fake = (async (_u: string, init: RequestInit) => {
        calls.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch;
      const m = await prisma.member.create({ data: { workspaceId: W, email: "dana@example.test", name: "Dana", role: "dispatcher", clerkUserId: "user_nr14_dana" } });
      const never = await prisma.member.create({ data: { workspaceId: W, email: "nobody@example.test", name: "Nobody", role: "dispatcher" } });
      try {
        for (const id of [m.id, never.id]) await notifyPrefs({ ...(await person(id, "dispatcher")) }, at(-60));
        await urgent(0, "NR: for a member");
        expect((await emailAway(W, at(11), env, fake, "https://desk.example")).away).toBe(1);
        expect(calls.map((c) => c.to)).toEqual([["dana@example.test"]]);
        expect(await prisma.serviceUsage.count({ where: { workspaceId: W, service: "resend_alert" } })).toBe(1);
        // The day's ceiling used up: refused, and tried again later rather than lost.
        for (let i = 0; i < 5; i += 1) await prisma.serviceUsage.create({ data: { workspaceId: W, service: "resend_alert", units: 1, estCents: 0, createdAt: at(12) } });
        await urgent(20, "NR: over the ceiling");
        const r = await emailAway(W, at(31), env, fake, null);
        expect([r.away, r.refused]).toEqual([0, 1]);
        expect(calls).toHaveLength(1);
      } finally {
        process.env.DESK_SPEND_METER = "off";
        await prisma.member.deleteMany({ where: { workspaceId: W } });
      }
    });
  });
});
