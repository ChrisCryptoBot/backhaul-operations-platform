import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { OUTBOX_KEEP_DAYS, purgeDeliveredOutbox } from "@/server/bridge/outbox-purge";

/**
 * Dispatch queue review, Phase 4 (m4): the outbox keeps a delivered row 30 days (Chris, 2026-12-05), and never removes what the desk still reads: a failed row, the cancel of a load still
 * open (the recall badge), the row of a message the phone has not confirmed. In a workspace of its own, so nothing else's rows are touched.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/dq-outbox-purge.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "dq-outbox-purge";
const DAY = 86_400_000;

describe.skipIf(!run)("the outbox purge keeps what the desk still reads", () => {
  const now = new Date("2027-03-01T12:00:00Z");
  const old = new Date(now.getTime() - (OUTBOX_KEEP_DAYS + 5) * DAY);
  const recent = new Date(now.getTime() - (OUTBOX_KEEP_DAYS - 5) * DAY);

  const clear = async () => {
    await prisma.bridgeOutbox.deleteMany({ where: { workspaceId: W } });
    await prisma.message.deleteMany({ where: { thread: { workspaceId: W } } });
    await prisma.thread.deleteMany({ where: { workspaceId: W } });
    await prisma.load.deleteMany({ where: { workspaceId: W } });
    await prisma.driver.deleteMany({ where: { workspaceId: W } });
    await prisma.workspace.deleteMany({ where: { id: W } });
  };
  beforeAll(async () => {
    await clear();
    await prisma.workspace.create({ data: { id: W, name: "DQ outbox purge" } });
  });
  afterAll(clear);

  test("a delivered row older than 30 days goes; a failed row, an open load's cancel, an unconfirmed message and anything newer stay", async () => {
    const driver = await prisma.driver.create({ data: { workspaceId: W, name: "Purge Driver" } });
    const open = await prisma.load.create({ data: { workspaceId: W, loadNumber: "PG-OPEN", status: "draft" } });
    const shut = await prisma.load.create({ data: { workspaceId: W, loadNumber: "PG-SHUT", status: "cancelled" } });
    const gone = await prisma.load.create({ data: { workspaceId: W, loadNumber: "PG-GONE", status: "draft", deletedAt: old } });
    const thread = await prisma.thread.create({ data: { workspaceId: W, driverId: driver.id } });
    const confirmed = await prisma.message.create({ data: { threadId: thread.id, direction: "out", body: "seen", sentAt: old, deliveredAt: old } });
    const waiting = await prisma.message.create({ data: { threadId: thread.id, direction: "out", body: "not yet", sentAt: old } });
    const row = (name: string, d: { loadId?: string | null; kind: string; status: string; doneAt?: Date | null; createdAt?: Date; messageId?: string }) =>
      prisma.bridgeOutbox.create({ data: { workspaceId: W, phoneUserId: "phone-purge", loadId: d.loadId ?? null, kind: d.kind, status: d.status, doneAt: d.doneAt ?? null, createdAt: d.createdAt ?? old, messageId: d.messageId ?? null, lastError: name } });
    const rows = {
      oldDispatch: await row("old dispatch", { loadId: shut.id, kind: "dispatch", status: "done", doneAt: old }),
      oldDoneNoDate: await row("old, delivered before done_at", { loadId: shut.id, kind: "update", status: "done", doneAt: null }),
      shutCancel: await row("cancel of a cancelled load", { loadId: shut.id, kind: "cancel", status: "done", doneAt: old }),
      goneCancel: await row("cancel of a deleted load", { loadId: gone.id, kind: "cancel", status: "done", doneAt: old }),
      confirmedMessage: await row("message the phone confirmed", { kind: "message", status: "done", doneAt: old, messageId: confirmed.id }),
      recent: await row("delivered 25 days ago", { loadId: shut.id, kind: "dispatch", status: "done", doneAt: recent }),
      failed: await row("failed long ago", { loadId: shut.id, kind: "reassign_old", status: "failed" }),
      pending: await row("still waiting", { loadId: open.id, kind: "dispatch", status: "pending" }),
      openCancel: await row("cancel of an open load", { loadId: open.id, kind: "cancel", status: "done", doneAt: old }),
      waitingMessage: await row("message not confirmed", { kind: "message", status: "done", doneAt: old, messageId: waiting.id })
    };

    expect(await purgeDeliveredOutbox({ workspaceId: W, now })).toEqual({ removed: 5 });
    const left = new Set((await prisma.bridgeOutbox.findMany({ where: { workspaceId: W }, select: { id: true } })).map((r) => r.id));
    expect(Object.fromEntries(Object.entries(rows).map(([k, r]) => [k, left.has(r.id)]))).toEqual({
      oldDispatch: false,
      oldDoneNoDate: false,
      shutCancel: false,
      goneCancel: false,
      confirmedMessage: false,
      recent: true,
      failed: true,
      pending: true,
      openCancel: true,
      waitingMessage: true
    });
    // Nothing more to take on the next run, and a small batch takes no more than it is given.
    expect(await purgeDeliveredOutbox({ workspaceId: W, now })).toEqual({ removed: 0 });
    await row("another old one", { loadId: shut.id, kind: "dispatch", status: "done", doneAt: old });
    await row("and another", { loadId: shut.id, kind: "dispatch", status: "done", doneAt: old });
    expect(await purgeDeliveredOutbox({ workspaceId: W, now, batch: 1 })).toEqual({ removed: 1 });
  });
});
