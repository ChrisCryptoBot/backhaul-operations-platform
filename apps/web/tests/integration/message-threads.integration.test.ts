import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { getConversation, listThreadPage, markThreadRead, unreadMessageCount } from "@/server/tl/messages";
import { THREAD_WINDOW } from "@/lib/messages";

/**
 * Messages review Phase 2 (row 13, 2026-12-10): a conversation is a window of its newest messages that always holds every unread one; the list puts unread conversations first, oldest waiting
 * first, a page at a time, and finds a driver on any page; reading marks only the messages that were on the screen. In its own workspace, removed afterwards:
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/message-threads.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "mt-w";
const NOW = new Date();
const mins = (n: number) => new Date(NOW.getTime() - n * 60_000);

describe.skipIf(!run)("Messages review Phase 2: threads that scale, unread you can find, Read that is true", () => {
  let long = "";
  const drivers: string[] = [];

  beforeAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: W } });
    await prisma.workspace.create({ data: { id: W, name: "MT fleet", plan: "enterprise" } });
    // 250 conversations, one message each, a minute apart (newest first is MT Driver 000).
    await prisma.driver.createMany({ data: Array.from({ length: 250 }, (_, i) => ({ id: `mt-d-${String(i).padStart(3, "0")}`, workspaceId: W, name: `MT Driver ${String(i).padStart(3, "0")}`, code: `MT${i}` })) });
    for (let i = 0; i < 250; i += 1) drivers.push(`mt-d-${String(i).padStart(3, "0")}`);
    await prisma.thread.createMany({ data: drivers.map((d, i) => ({ id: `mt-t-${d}`, workspaceId: W, driverId: d, lastMessageAt: mins(i + 10) })) });
    await prisma.message.createMany({ data: drivers.map((d, i) => ({ threadId: `mt-t-${d}`, direction: "out", body: `Hello ${i}`, sentAt: mins(i + 10) })) });
    // One long conversation: 300 messages, all read.
    long = drivers[0]!;
    await prisma.message.createMany({ data: Array.from({ length: 300 }, (_, i) => ({ threadId: `mt-t-${long}`, direction: i % 2 ? "in" : "out", body: `Long ${i}`, sentAt: new Date(mins(500).getTime() + i * 1000), deliveredAt: mins(500), readAt: mins(400) })) });
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: W } });
  });

  test("2.1: a conversation shows its newest 100; Show earlier grows the window and still ends at the newest", async () => {
    const c = await getConversation(long, W, null);
    expect(c!.messages).toHaveLength(THREAD_WINDOW);
    expect(c!.messages.at(-1)!.body).toBe("Hello 0");
    expect(c!.earlier).toBe(301 - THREAD_WINDOW);
    const more = await getConversation(long, W, null, { window: 200 });
    expect(more!.messages).toHaveLength(200);
    expect(more!.messages.at(-1)!.body).toBe("Hello 0");
    expect(more!.messages[0]!.body).toBe("Long 101");
  });

  test("2.1/m12: a driver message that reached the desk late, with an old phone time, is in the window while unread", async () => {
    const late = await prisma.message.create({ data: { threadId: `mt-t-${long}`, direction: "in", body: "Written offline hours ago", sentAt: mins(600), deliveredAt: NOW } });
    const c = await getConversation(long, W, null);
    expect(c!.messages.some((m) => m.id === late.id)).toBe(true);
    expect(c!.messages).toHaveLength(THREAD_WINDOW + 1);
    // Oldest first, so it sits where the phone says it was written.
    expect(c!.messages[0]!.id).toBe(late.id);
    await prisma.message.update({ where: { id: late.id }, data: { readAt: NOW } });
    expect((await getConversation(long, W, null))!.messages.some((m) => m.id === late.id)).toBe(false);
  });

  test("2.3: marking read by ids leaves a message that was not on the screen unread", async () => {
    const d = drivers[5]!;
    const seen = await prisma.message.create({ data: { threadId: `mt-t-${d}`, direction: "in", body: "On the screen", sentAt: mins(3), deliveredAt: mins(3) } });
    const after = await prisma.message.create({ data: { threadId: `mt-t-${d}`, direction: "in", body: "Arrived after the page drew", sentAt: mins(1), deliveredAt: mins(1) } });
    expect(await markThreadRead(d, W, null, [seen.id])).toBe(1);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: after.id } })).readAt).toBeNull();
    // An id from another driver's conversation is never marked through this one.
    const other = await prisma.message.create({ data: { threadId: `mt-t-${drivers[6]}`, direction: "in", body: "Someone else's", sentAt: mins(2), deliveredAt: mins(2) } });
    expect(await markThreadRead(d, W, null, [other.id])).toBe(0);
    expect(await markThreadRead(d, W, null, [])).toBe(0);
    await prisma.message.updateMany({ where: { id: { in: [after.id, other.id] } }, data: { readAt: NOW } });
  });

  test("2.2: unread conversations come first, oldest waiting first by when they reached the desk; Unread lists only them", async () => {
    // Driver 200 wrote first (by the phone) but reached the desk last; driver 100 waits longest.
    await prisma.message.create({ data: { threadId: `mt-t-${drivers[100]}`, direction: "in", body: "Waiting longest", sentAt: mins(30), deliveredAt: mins(30) } });
    await prisma.message.create({ data: { threadId: `mt-t-${drivers[200]}`, direction: "in", body: "Old phone time, late", sentAt: mins(90), deliveredAt: mins(2) } });
    const first = await listThreadPage(W, null);
    expect(first.threads.slice(0, 2).map((t) => t.driverName)).toEqual(["MT Driver 100", "MT Driver 200"]);
    expect(first.threads[0]!.oldestUnreadAt!.getTime()).toBe(mins(30).getTime());
    expect(first.unreadThreads).toBe(2);
    const unread = await listThreadPage(W, null, { show: "unread" });
    expect(unread.threads.map((t) => t.driverName)).toEqual(["MT Driver 100", "MT Driver 200"]);
    expect(unread.next).toBeNull();
    expect(await unreadMessageCount(W, null)).toBe(2);
    await prisma.message.updateMany({ where: { thread: { workspaceId: W }, direction: "in", readAt: null }, data: { readAt: NOW } });
  });

  test("2.4: 250 conversations come 100 a page, each once; find matches a driver on page 3", async () => {
    const seen: string[] = [];
    let after: string | null = null;
    let pages = 0;
    do {
      const p = await listThreadPage(W, null, { after });
      seen.push(...p.threads.map((t) => t.driverId));
      after = p.next;
      pages += 1;
    } while (after && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(250);
    expect(new Set(seen).size).toBe(250);
    expect(seen[0]).toBe("mt-d-000");
    expect(seen[249]).toBe("mt-d-249");
    // Driver 240 is on page 3 of the plain list; the server's find brings it to the first.
    const found = await listThreadPage(W, null, { find: "Driver 240" });
    expect(found.threads.map((t) => t.driverName)).toEqual(["MT Driver 240"]);
  });

  test("2.4: an unread conversation counts once across pages, the unread part and the rest", async () => {
    await prisma.message.create({ data: { threadId: `mt-t-${drivers[150]}`, direction: "in", body: "Page split", sentAt: mins(5), deliveredAt: mins(5) } });
    const seen: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 10; i += 1) {
      const p = await listThreadPage(W, null, { after, take: 40 });
      seen.push(...p.threads.map((t) => t.driverId));
      after = p.next;
      if (!after) break;
    }
    expect(seen).toHaveLength(250);
    expect(seen[0]).toBe("mt-d-150");
    expect(seen.filter((d) => d === "mt-d-150")).toHaveLength(1);
  });
  test("Phase 3 m1: a driver whose terminal is written in another case is in the scope everywhere", async () => {
    const d = await prisma.driver.create({ data: { id: "mt-case", workspaceId: W, name: "MT Case Driver", code: "MTCASE", terminal: "dallas" } });
    const t = await prisma.thread.create({ data: { workspaceId: W, driverId: d.id, lastMessageAt: NOW } });
    const m = await prisma.message.create({ data: { threadId: t.id, direction: "in", body: "Lower-case terminal", sentAt: mins(1), deliveredAt: mins(1) } });
    const page = await listThreadPage(W, ["Dallas"]);
    expect(page.threads.map((x) => x.driverId)).toEqual(["mt-case"]);
    expect(await unreadMessageCount(W, ["Dallas"])).toBe(1);
    expect(await getConversation(d.id, W, ["Dallas"])).not.toBeNull();
    expect(await getConversation(d.id, W, ["Memphis"])).toBeNull();
    expect(await markThreadRead(d.id, W, ["Memphis"], [m.id])).toBe(0);
    expect(await markThreadRead(d.id, W, ["Dallas"], [m.id])).toBe(1);
  });

  test("Phase 3 Q4: an out-of-service driver's conversation still opens, and says so", async () => {
    await prisma.driver.update({ where: { id: "mt-case" }, data: { active: false } });
    const c = await getConversation("mt-case", W, null);
    expect(c!.driver.active).toBe(false);
    expect((await getConversation(drivers[0]!, W, null))!.driver.active).toBe(true);
  });
});
