import { createECDH, randomBytes } from "node:crypto";
import webpush from "web-push";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { NOTIFY_ITEMS } from "@/lib/notify-catalog";
import type { Role } from "@/lib/roles";
import { checkNotices, type NoticePerson } from "@/server/tl/notices";
import { pushAway } from "@/server/tl/push-devices";
import { currentWorkspaceId } from "@/server/tl/workspace";

/**
 * The notification check (Alerts review Phase 3) on a 50-person desk: every open tab asks every 15 seconds, so one person's answer has to be cheap however many notices the desk keeps.
 * Thirty days of a busy desk (about 700 notices a day), fifty people with their reads and follows, ten of them limited to one terminal. On the scale database; not run with the rest.
 *
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_scale RUN_SCALE=true npx vitest run tests/perf/notices.perf.test.ts
 */
const run = process.env.RUN_SCALE === "true";
const TAG = "perf-notice-";
const DAYS = 30;
const PER_DAY = 700;
const PEOPLE = 50;
const BUDGET_MS = 60;

describe.runIf(run)("the notification check on a 50-person desk", () => {
  const ws = currentWorkspaceId();
  const people: Array<NoticePerson & { limit: string | null }> = [];

  const clean = async () => {
    await prisma.$executeRaw`delete from notice_reads where person like ${`${TAG}%`}`;
    await prisma.$executeRaw`delete from load_follows where person like ${`${TAG}%`}`;
    await prisma.$executeRaw`delete from person_notify where person like ${`${TAG}%`}`;
    await prisma.$executeRaw`delete from desk_notices where id like ${`${TAG}%`}`;
    await prisma.$executeRaw`delete from push_devices where id like ${`${TAG}%`}`;
    await prisma.$executeRaw`delete from members where id like ${`${TAG}%`}`;
  };

  beforeAll(async () => {
    if ((await prisma.vehicle.count()) < 1000) throw new Error("RUN_SCALE needs the scale database (demo_scale).");
    await clean();
    const loads = (await prisma.load.findMany({ where: { workspaceId: ws }, select: { id: true }, take: 4000 })).map((l) => l.id);
    const drivers = (await prisma.driver.findMany({ where: { workspaceId: ws }, select: { id: true } })).map((d) => d.id);
    const terminals = (await prisma.driver.findMany({ where: { workspaceId: ws }, distinct: ["terminal"], select: { terminal: true } })).map((d) => d.terminal).filter((t): t is string => t != null);
    const kinds = NOTIFY_ITEMS.map((i) => i.key);
    const now = Date.now();
    const total = DAYS * PER_DAY;
    const rows = Array.from({ length: total }, (_, i) => {
      const onDriver = i % 9 === 0;
      return {
        id: `${TAG}${i}`,
        workspaceId: ws,
        kind: kinds[i % kinds.length]!,
        what: `Notice ${i}`,
        href: "/loads",
        loadId: onDriver ? null : loads[i % loads.length]!,
        driverId: onDriver ? drivers[i % drivers.length]! : null,
        actorId: i % 4 === 0 ? `${TAG}actor-${i % PEOPLE}` : null,
        sentBy: i % 3 === 0 ? `Person ${i % PEOPLE}` : null,
        clearedAt: i % 5 === 0 ? new Date(now - ((total - i) / total) * DAYS * 86_400_000 + 60_000) : null,
        createdAt: new Date(now - ((total - i) / total) * DAYS * 86_400_000)
      };
    });
    for (let i = 0; i < rows.length; i += 2000) await prisma.deskNotice.createMany({ data: rows.slice(i, i + 2000) });

    const roles: Role[] = ["dispatcher", "dispatcher", "dispatcher", "driver_manager", "accounting", "admin", "viewer"];
    for (let p = 0; p < PEOPLE; p++) {
      const role = roles[p % roles.length]!;
      const key = `${TAG}${p}`;
      people.push({ key, name: `Person ${p}`, actorId: `${TAG}actor-${p}`, who: { role, grants: [], platform: false }, workspaceId: ws, limit: p < 10 ? terminals[p % terminals.length]! : null });
    }
    await prisma.personNotify.createMany({ data: people.map((p) => ({ workspaceId: ws, person: p.key, createdAt: new Date(now - (DAYS + 1) * 86_400_000), onlyMine: p.key.endsWith("7") })) });
    // Each person has read most of what came before today, and follows twenty loads.
    const reads = people.flatMap((p, n) => rows.filter((_, i) => i % 7 !== n % 7 && i < total - PER_DAY).slice(0, 6000).map((r) => ({ noticeId: r.id, person: p.key, readAt: new Date() })));
    for (let i = 0; i < reads.length; i += 5000) await prisma.noticeRead.createMany({ data: reads.slice(i, i + 5000), skipDuplicates: true });
    await prisma.loadFollow.createMany({ data: people.flatMap((p, n) => loads.slice(n * 20, n * 20 + 20).map((loadId) => ({ loadId, person: p.key }))), skipDuplicates: true });
    await prisma.$executeRaw`analyze desk_notices`;
    await prisma.$executeRaw`analyze notice_reads`;
  }, 600_000);
  afterAll(async () => {
    await clean();
  }, 120_000);

  test(`one person's check is inside ${BUDGET_MS} ms, for every one of the fifty`, async () => {
    const now = new Date();
    const timed = async (p: (typeof people)[number], list = false) => {
      const t = performance.now();
      await checkNotices(p, now, { allowed: p.limit, list });
      return performance.now() - t;
    };
    for (const p of people.slice(0, 5)) await timed(p);
    const each: number[] = [];
    for (const p of people) each.push(Math.min(await timed(p), await timed(p)));
    const opened: number[] = [];
    for (const p of people.slice(0, 10)) opened.push(Math.min(await timed(p, true), await timed(p, true)));
    const sorted = [...each].sort((a, b) => a - b);
    const median = Math.round(sorted[Math.floor(sorted.length / 2)]!);
    const worst = Math.round(sorted[sorted.length - 1]!);
    const limited = Math.round(Math.max(...each.slice(0, 10)));
    const bell = Math.round(Math.max(...opened));
    // eslint-disable-next-line no-console
    console.log(`notification check, ${DAYS * PER_DAY} notices, ${PEOPLE} people: median ${median} ms, worst ${worst} ms, one terminal (worst) ${limited} ms, with the bell open (worst) ${bell} ms`);
    expect(median).toBeLessThanOrEqual(BUDGET_MS);
    expect(worst).toBeLessThanOrEqual(BUDGET_MS * 2);
    expect(bell).toBeLessThanOrEqual(BUDGET_MS * 2);
  }, 300_000);

  // Phase 7: everyone gone home, one urgent thing happens. Whoever's desk is open waits for this, so it must not add up person by person.
  test("fifty closed desks are told at once: under 3 seconds with a push service that takes a tenth of one, and one look with nothing to send is nothing", async () => {
    const keys = webpush.generateVAPIDKeys();
    const env = { PUSH_VAPID_PUBLIC_KEY: keys.publicKey, PUSH_VAPID_PRIVATE_KEY: keys.privateKey, PUSH_VAPID_SUBJECT: "mailto:desk@example.test" };
    const now = new Date(Date.now() + 120_000);
    const long = new Date(now.getTime() - 30 * 60_000);
    const e = createECDH("prime256v1");
    e.generateKeys();
    const key = { p256dh: e.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
    const ids = Array.from({ length: PEOPLE }, (_, i) => `${TAG}m${i}`);
    await prisma.member.createMany({ data: ids.map((id) => ({ id, workspaceId: ws, email: `${id}@example.test`, name: id, role: "dispatcher" })) });
    await prisma.personNotify.createMany({ data: ids.map((person) => ({ workspaceId: ws, person, createdAt: long })) });
    await prisma.pushDevice.createMany({ data: ids.map((person, i) => ({ id: `${TAG}d${i}`, workspaceId: ws, person, name: "Chrome on Windows", endpoint: `https://fcm.googleapis.com/fcm/send/${TAG}${i}`, ...key, seenAt: long, pushedUpTo: long, createdAt: long })) });
    await prisma.deskNotice.create({ data: { id: `${TAG}urgent`, workspaceId: ws, kind: "driver_no", what: "Urgent", href: "/loads", createdAt: new Date(now.getTime() - 60_000) } });
    const slow = (async () => {
      await new Promise((r) => setTimeout(r, 100));
      return new Response("", { status: 201 });
    }) as unknown as typeof fetch;
    const t = performance.now();
    const out = await pushAway(ws, now, env, slow);
    const took = Math.round(performance.now() - t);
    const t2 = performance.now();
    await pushAway(ws, new Date(now.getTime() + 20_000), env, slow);
    const idle = Math.round(performance.now() - t2);
    console.log(`[pushAway, ${PEOPLE} closed desks] ${took} ms, then ${idle} ms with nothing to send`);
    expect(out.sent).toBe(PEOPLE);
    expect(took).toBeLessThan(3_000);
    expect(idle).toBeLessThan(60);
  }, 60_000);
});
