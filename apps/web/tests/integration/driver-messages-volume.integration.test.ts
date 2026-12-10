import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { getConversation, markThreadRead, sendMessage } from "@/server/tl/messages";
import { flushBridgeOutbox, pullDriverMessages, purgeDriverMessages } from "@/server/bridge/service";
import { BRIDGE_PROVIDER, GIVE_UP_RUNS, MESSAGE_STREAMS, READ_LOOKBACK_MS } from "@/server/bridge/messages";
import { linkStall, markCronRun, unmatchedMessageCount, failedMessageCount } from "@/server/bridge/health";
import { retryMessageDelivery } from "@/server/bridge/retry";
import { memoryTransport } from "@/server/bridge/transport";
import { readCursor } from "@/server/partners/external-refs";
import { removeFiles } from "@/server/tl/message-files";
import { deskDelivery, deskSenderId, type DriverMessageRow } from "@/lib/driver-messages";

/**
 * Messages review Phase 1 (row 13, 2026-12-09): every driver message is taken, and read marks and delivery state stay true at any volume. On the test database with the in-memory bridge:
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/driver-messages-volume.integration.test.ts
 * It writes to that database and puts everything back (the bridge cursors it found are restored), so it is skipped unless RUN_DB_INTEGRATION=true.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const ORG = "org_test_msg_volume";
const PHONE = "user_test_msg_volume_driver";
const PHONE_NEW = "user_test_msg_volume_new_phone";

// The file store, with a switch that makes it fail (a disk or bucket refusing): the row that hits it must fail alone.
const store = vi.hoisted(() => ({ fail: false }));
vi.mock("@/server/tl/message-files", async (original) => {
  const real = await original<typeof import("@/server/tl/message-files")>();
  return {
    ...real,
    storeFile: async (...a: Parameters<typeof real.storeFile>) => {
      if (store.fail) throw new Error("the file store refused");
      return real.storeFile(...a);
    }
  };
});

// A JPEG the desk's checks accept (start, APP0, DQT, scan, end).
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x00, 0xff, 0xda, 0x00, 0x02, 1, 2, 3, 0xff, 0xd9]);

describe.skipIf(!run)("Messages review Phase 1: nothing lost, delivery truth at any volume", () => {
  const ws = currentWorkspaceId();
  const startedAt = new Date();
  let driverId = "";
  const saved: Record<string, string | undefined> = {};
  let savedOrg: string | null = null;
  let savedDriver: { phoneUserId: string | null; lastPhoneUserId: string | null } = { phoneUserId: null, lastPhoneUserId: null };
  let before = new Set<string>();

  const clearStreams = () => prisma.syncCursor.deleteMany({ where: { workspaceId: ws, provider: BRIDGE_PROVIDER } });
  const deskCopy = (clientId: string) => prisma.message.findFirst({ where: { clientId, thread: { workspaceId: ws } }, select: { id: true, body: true, readAt: true, thread: { select: { driverId: true } } } });
  const setPhone = (phoneUserId: string | null, lastPhoneUserId: string | null = null) => prisma.driver.update({ where: { id: driverId }, data: { phoneUserId, lastPhoneUserId } });

  beforeAll(async () => {
    for (const k of ["BRIDGE_SUPABASE_URL", "BRIDGE_SUPABASE_SERVICE_KEY"]) saved[k] = process.env[k];
    process.env.BRIDGE_SUPABASE_URL = "https://bridge.test.invalid";
    process.env.BRIDGE_SUPABASE_SERVICE_KEY = "test-key-not-real";
    savedOrg = (await prisma.workspace.findUniqueOrThrow({ where: { id: ws }, select: { bridgeOrgId: true } })).bridgeOrgId;
    const d = await prisma.driver.findFirstOrThrow({ where: { workspaceId: ws, active: true }, orderBy: { name: "asc" }, select: { id: true, phoneUserId: true, lastPhoneUserId: true } });
    driverId = d.id;
    savedDriver = { phoneUserId: d.phoneUserId, lastPhoneUserId: d.lastPhoneUserId };
    // The driver's messages already there stay; only what this file adds is removed afterwards.
    before = new Set((await prisma.message.findMany({ where: { thread: { driverId } }, select: { id: true } })).map((m) => m.id));
    await clearStreams();
    await prisma.workspace.update({ where: { id: ws }, data: { bridgeOrgId: ORG } });
  });

  beforeEach(async () => {
    store.fail = false;
    await setPhone(PHONE);
    await clearStreams();
  });

  afterAll(async () => {
    const added = (await prisma.message.findMany({ where: { thread: { driverId } }, select: { id: true } })).map((m) => m.id).filter((id) => !before.has(id));
    const kept = await prisma.messageAttachment.findMany({ where: { messageId: { in: added } }, select: { storageKey: true } });
    await removeFiles(kept.map((k) => k.storageKey));
    await prisma.bridgeOutbox.deleteMany({ where: { workspaceId: ws, kind: "message", createdAt: { gte: startedAt } } });
    await prisma.message.deleteMany({ where: { id: { in: added } } });
    await prisma.auditEvent.deleteMany({ where: { workspaceId: ws, action: "driver_link_flag", actor: "Driver's phone", summary: { contains: "matches no driver" }, createdAt: { gte: new Date(startedAt.getTime() - 86_400_000) } } });
    // Cleared, never put back: demo_test holds no real link cursors, and a saved copy would carry one run's leftovers into every later run (a stale cursor reads as a stopped link).
    await clearStreams();
    await prisma.driver.update({ where: { id: driverId }, data: savedDriver });
    await prisma.workspace.update({ where: { id: ws }, data: { bridgeOrgId: savedOrg } });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("B1: 205 unmatched rows younger than a day never hold up a linked driver's new message; they are counted and audited once", async () => {
    const t = memoryTransport();
    const early = Date.now() - 60 * 60_000;
    for (let i = 0; i < 205; i += 1) t.phoneSays({ orgId: ORG, driverSub: "user_test_msg_volume_gone", clientId: `orphan-${i}`, body: `Orphan ${i}`, at: new Date(early + i * 1000) });
    t.phoneSays({ orgId: ORG, driverSub: PHONE, clientId: "b1-new", body: "At the shipper", deskDriverId: driverId });
    const first = await pullDriverMessages(t, { workspaceId: ws });
    expect(first).toMatchObject({ taken: 1, ignored: 205, failed: 0 });
    expect((await deskCopy(t.messages.find((m) => m.client_id === "b1-new")!.id))?.body).toBe("At the shipper");
    expect(await unmatchedMessageCount(ws)).toBe(205);
    const audits = () => prisma.auditEvent.count({ where: { workspaceId: ws, action: "driver_link_flag", summary: { contains: "matches no driver" }, createdAt: { gte: startedAt } } });
    expect(await audits()).toBe(205);
    // A second run audits nothing again, and the orphans are still on the bridge, untaken.
    await pullDriverMessages(t, { workspaceId: ws });
    expect(await audits()).toBe(205);
    expect(t.messages.filter((m) => m.client_id.startsWith("orphan-") && m.delivered_at)).toHaveLength(0);
  });

  test("a message from a phone unlinked a minute ago lands in that driver's thread (the row's desk driver id, the phone kept as their last)", async () => {
    const t = memoryTransport();
    t.phoneSays({ orgId: ORG, driverSub: PHONE, clientId: "unlinked-1", body: "Last one before I go", deskDriverId: driverId });
    await setPhone(null, PHONE);
    const got = await pullDriverMessages(t, { workspaceId: ws });
    expect(got).toMatchObject({ taken: 1, ignored: 0 });
    expect((await deskCopy(t.messages[0]!.id))?.thread.driverId).toBe(driverId);
  });

  test("unlink then relink to a new phone before the cron: the old phone's last message lands through the ended link; a stranger's row naming the driver does not", async () => {
    const t = memoryTransport();
    t.links.push({ id: "link-old", org_id: ORG, desk_driver_id: driverId, driver_role: "driver", claimed_by: PHONE, claimed_at: new Date(Date.now() - 86_400_000).toISOString(), revoked_at: new Date().toISOString(), ended_by: "replaced" } as unknown as (typeof t.links)[number]);
    t.phoneSays({ orgId: ORG, driverSub: PHONE, clientId: "relink-1", body: "Old phone, last words", deskDriverId: driverId });
    t.phoneSays({ orgId: ORG, driverSub: "user_test_msg_volume_stranger", clientId: "stranger-1", body: "Not theirs", deskDriverId: driverId });
    // The relink cleared the last phone (bridge/links.ts): only the ended link ties the old phone to the driver.
    await setPhone(PHONE_NEW, null);
    const got = await pullDriverMessages(t, { workspaceId: ws });
    expect(got).toMatchObject({ taken: 1, ignored: 1 });
    expect((await deskCopy(t.messages.find((m) => m.client_id === "relink-1")!.id))?.thread.driverId).toBe(driverId);
    expect(t.messages.find((m) => m.client_id === "stranger-1")!.delivered_at).toBeNull();
  });

  test("a row whose file cannot be stored fails alone: the others are taken and read marks still run; after three failed runs it is taken with its words", async () => {
    const t = memoryTransport();
    const folder = `org/${ORG}/driver/${PHONE}/`;
    t.phoneSays({ orgId: ORG, driverSub: PHONE, clientId: "read-me", body: "Read this one", deskDriverId: driverId });
    await pullDriverMessages(t, { workspaceId: ws });
    await markThreadRead(driverId, ws, null);
    t.files.set(`${folder}poison-0.jpg`, JPEG);
    t.phoneSays({ orgId: ORG, driverSub: PHONE, clientId: "poison", body: "Seal photo", attachments: [{ path: `${folder}poison-0.jpg`, mime: "image/jpeg" }], deskDriverId: driverId, at: new Date(Date.now() - 60_000) });
    t.phoneSays({ orgId: ORG, driverSub: PHONE, clientId: "fine", body: "Rolling", deskDriverId: driverId });
    store.fail = true;
    const poisonRow = () => t.messages.find((m) => m.client_id === "poison")!;
    const first = await pullDriverMessages(t, { workspaceId: ws });
    expect(first).toMatchObject({ taken: 1, failed: 1 });
    // The read mark went to the bridge in the same run.
    expect(t.messages.find((m) => m.client_id === "read-me")!.read_at).not.toBeNull();
    for (let i = 1; i < GIVE_UP_RUNS; i += 1) expect((await pullDriverMessages(t, { workspaceId: ws })).failed).toBe(1);
    expect(poisonRow().delivered_at).toBeNull();
    expect(JSON.parse((await readCursor(BRIDGE_PROVIDER, MESSAGE_STREAMS.failures, ws)).cursor ?? "{}")).toEqual({ [poisonRow().id]: GIVE_UP_RUNS });
    const last = await pullDriverMessages(t, { workspaceId: ws });
    expect(last).toMatchObject({ taken: 1, failed: 0, files: 0 });
    expect((await deskCopy(poisonRow().id))?.body).toBe("Seal photo\n(1 file from the phone not kept: the desk's file checks refused it)");
    expect(poisonRow().delivered_at).not.toBeNull();
    expect(JSON.parse((await readCursor(BRIDGE_PROVIDER, MESSAGE_STREAMS.failures, ws)).cursor ?? "{}")).toEqual({});
  });

  test("a read mark that commits behind the cursor is carried on the next run (the lookback)", async () => {
    const t = memoryTransport();
    const now = new Date();
    t.phoneSays({ orgId: ORG, driverSub: PHONE, clientId: "late-mark", body: "Read me late", deskDriverId: driverId });
    await pullDriverMessages(t, { workspaceId: ws, now });
    const row = t.messages.find((m) => m.client_id === "late-mark")!;
    const cursorAt = Date.parse((await readCursor(BRIDGE_PROVIDER, MESSAGE_STREAMS.deskReads, ws)).cursor!.split("|")[0]!);
    // The mark is written after the cursor passed its time, as a slow transaction on another server would.
    await prisma.message.updateMany({ where: { clientId: row.id, thread: { workspaceId: ws } }, data: { readAt: new Date(cursorAt - 2 * 60_000) } });
    expect(row.read_at).toBeNull();
    await pullDriverMessages(t, { workspaceId: ws, now: new Date(now.getTime() + 60_000) });
    expect(row.read_at).not.toBeNull();
    expect(READ_LOOKBACK_MS).toBe(10 * 60_000);
  });

  test("the cron and an open Messages tab pulling at once keep one copy of each message", async () => {
    const t = memoryTransport();
    for (let i = 0; i < 3; i += 1) t.phoneSays({ orgId: ORG, driverSub: PHONE, clientId: `both-${i}`, body: `Both ${i}`, deskDriverId: driverId });
    const [a, b] = await Promise.all([pullDriverMessages(t, { workspaceId: ws }), pullDriverMessages(t, { workspaceId: ws })]);
    expect(a.failed + b.failed).toBe(0);
    for (const m of t.messages) expect(await prisma.message.count({ where: { clientId: m.id, thread: { workspaceId: ws } } })).toBe(1);
    expect(t.messages.every((m) => m.delivered_at)).toBe(true);
  });

  test("the purge never runs ahead of the driver-reads cursor: a read the desk has not carried stays on the bridge, however old", async () => {
    const t = memoryTransport();
    const now = new Date();
    const thread = await prisma.thread.upsert({ where: { driverId }, update: {}, create: { workspaceId: ws, driverId } });
    const out = await prisma.message.create({ data: { threadId: thread.id, direction: "out", body: "Read on the phone days ago", sentAt: new Date(now.getTime() - 4 * 86_400_000), deliveredAt: new Date(now.getTime() - 4 * 86_400_000) } });
    t.messages.push({ id: "bridge-old-read", org_id: ORG, driver_sub: PHONE, desk_driver_id: driverId, direction: "to_driver", sender_id: deskSenderId(ORG), client_id: out.id, body: out.body, attachments: [], desk_file_count: 0, load_ref: null, created_at: out.sentAt.toISOString(), delivered_at: out.sentAt.toISOString(), read_at: new Date(now.getTime() - 3 * 86_400_000).toISOString() } as DriverMessageRow);
    // No cursor yet: nothing is purged.
    expect(await purgeDriverMessages(t, { workspaceId: ws, now })).toEqual({ removed: 0, files: 0 });
    // A cursor a day behind that read (a cron that was down): still nothing.
    await prisma.syncCursor.create({ data: { workspaceId: ws, provider: BRIDGE_PROVIDER, stream: MESSAGE_STREAMS.driverReads, cursor: `${new Date(now.getTime() - 4 * 86_400_000).toISOString()}|`, lastRunAt: now, lastOkAt: now } });
    expect((await purgeDriverMessages(t, { workspaceId: ws, now })).removed).toBe(0);
    expect(t.messages.some((m) => m.id === "bridge-old-read")).toBe(true);
    // The pull carries the read to the desk, then the purge takes the row.
    await pullDriverMessages(t, { workspaceId: ws, now });
    expect((await prisma.message.findUniqueOrThrow({ where: { id: out.id }, select: { readAt: true } })).readAt).not.toBeNull();
    expect((await purgeDriverMessages(t, { workspaceId: ws, now })).removed).toBe(1);
  });

  test("M1: 250 driver messages read in one burst are all stamped read on the bridge, and leave it a day later", async () => {
    const t = memoryTransport();
    const now = new Date();
    for (let i = 0; i < 250; i += 1) t.phoneSays({ orgId: ORG, driverSub: PHONE, clientId: `burst-${i}`, body: `Burst ${i}`, deskDriverId: driverId, at: new Date(now.getTime() - 5 * 60_000 + i * 100) });
    expect((await pullDriverMessages(t, { workspaceId: ws, now })).taken).toBe(250);
    await markThreadRead(driverId, ws, null);
    await pullDriverMessages(t, { workspaceId: ws, now: new Date(now.getTime() + 60_000) });
    expect(t.messages.filter((m) => m.client_id.startsWith("burst-") && !m.read_at)).toHaveLength(0);
    const later = new Date(now.getTime() + 25 * 3_600_000);
    await pullDriverMessages(t, { workspaceId: ws, now: later });
    let removed = 0;
    for (let i = 0; i < 3; i += 1) removed += (await purgeDriverMessages(t, { workspaceId: ws, now: later })).removed;
    expect(removed).toBe(250);
    expect(t.messages.filter((m) => m.client_id.startsWith("burst-"))).toHaveLength(0);
  }, 20_000);

  test("M2: of 150 delivered messages the driver has not read, the one they read (#140) lands Read", async () => {
    const t = memoryTransport();
    const now = new Date();
    const thread = await prisma.thread.upsert({ where: { driverId }, update: {}, create: { workspaceId: ws, driverId } });
    const sentAt = new Date(now.getTime() - 3_600_000);
    await prisma.message.createMany({ data: Array.from({ length: 150 }, (_, i) => ({ threadId: thread.id, direction: "out", body: `Out ${i}`, clientId: `m2-${i}`, sentAt: new Date(sentAt.getTime() + i * 1000), deliveredAt: sentAt })) });
    const made = await prisma.message.findMany({ where: { threadId: thread.id, clientId: { startsWith: "m2-" } }, select: { id: true, clientId: true } });
    for (const m of made) {
      const n = Number(m.clientId!.slice(3));
      t.messages.push({ id: `bridge-m2-${n}`, org_id: ORG, driver_sub: PHONE, desk_driver_id: driverId, direction: "to_driver", sender_id: deskSenderId(ORG), client_id: m.id, body: `Out ${n}`, attachments: [], desk_file_count: 0, load_ref: null, created_at: sentAt.toISOString(), delivered_at: sentAt.toISOString(), read_at: n === 140 ? now.toISOString() : null } as DriverMessageRow);
    }
    const got = await pullDriverMessages(t, { workspaceId: ws, now });
    expect(got.readByDriver).toBe(1);
    const read = await prisma.message.findMany({ where: { threadId: thread.id, clientId: { startsWith: "m2-" }, readAt: { not: null } }, select: { clientId: true } });
    expect(read.map((r) => r.clientId)).toEqual(["m2-140"]);
  });

  test("M3: a delivery that gave up reads Not delivered, and Retry delivers it", async () => {
    const t = memoryTransport();
    const sent = await sendMessage({ driverId, body: "Gate code changed", allowed: null, sentBy: "Maria Lopez" }, ws);
    const id = (sent as { id: string }).id;
    await prisma.bridgeOutbox.updateMany({ where: { workspaceId: ws, messageId: id }, data: { status: "failed", attempts: 5, lastError: "unreachable" } });
    const state = async () => {
      const c = await getConversation(driverId, ws, null);
      const m = c!.messages.find((x) => x.id === id)!;
      return deskDelivery(m, c!.bridged);
    };
    expect(await state()).toBe("failed");
    expect(await failedMessageCount(ws)).toBeGreaterThanOrEqual(1);
    expect(await retryMessageDelivery(id, ws, { transport: t, allowed: null })).toBe("delivered");
    expect(await state()).toBe("delivered");
    expect((await prisma.bridgeOutbox.findFirstOrThrow({ where: { workspaceId: ws, messageId: id } })).status).toBe("done");
    // Nothing to send again once it is there.
    expect(await retryMessageDelivery(id, ws, { transport: t, allowed: null })).toBe("nothing");
  });

  test("M3: a message closed because the driver moved to a new phone reads Not delivered, and Retry sends it to the new phone", async () => {
    const t = memoryTransport();
    const sent = await sendMessage({ driverId, body: "Call dispatch", allowed: null }, ws);
    const id = (sent as { id: string }).id;
    await setPhone(PHONE_NEW, null);
    await flushBridgeOutbox(t, { workspaceId: ws });
    expect(t.messages.filter((m) => m.client_id === id)).toHaveLength(0);
    const c = await getConversation(driverId, ws, null);
    expect(deskDelivery(c!.messages.find((x) => x.id === id)!, c!.bridged)).toBe("failed");
    expect(await retryMessageDelivery(id, ws, { transport: t, allowed: null })).toBe("delivered");
    expect(t.messages.find((m) => m.client_id === id)!.driver_sub).toBe(PHONE_NEW);
  });

  test("1.4: a cron that has not run for fifteen minutes shows on the stall check; one that just ran does not", async () => {
    const now = new Date();
    await prisma.bridgeOutbox.deleteMany({ where: { workspaceId: ws, status: "pending", createdAt: { gte: startedAt } } });
    await markCronRun(ws, now, 0);
    expect(await linkStall(ws, now)).toBeNull();
    await markCronRun(ws, new Date(now.getTime() - 15 * 60_000), 0);
    expect(await linkStall(ws, now)).toEqual({ minutes: 15 });
    // A step that failed is said, but the run still counts as the cron running.
    await markCronRun(ws, now, 2);
    expect(await linkStall(ws, now)).toBeNull();
    expect((await readCursor(BRIDGE_PROVIDER, MESSAGE_STREAMS.cron, ws)).lastError).toBe("2 steps failed");
  });
});
