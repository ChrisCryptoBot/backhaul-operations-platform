import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { recordAssignmentEvent } from "@/server/tl/assignment-events";
import { recordDriverResponse } from "@/server/tl/dispatch";
import { getConversation, listThreadPage, unreadMessageCount } from "@/server/tl/messages";

/**
 * Messages review Q5 (row 13, Chris 2026-12-10): a load sent to a driver, and their answer, are a grey line in their conversation. Desk-only: never queued for the phone, never unread.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/message-load-lines.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "ml-w";

describe.skipIf(!run)("load lines in a driver's conversation", () => {
  let loadId = "";
  const D = "ml-driver";

  beforeAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: W } });
    await prisma.workspace.create({ data: { id: W, name: "ML fleet", plan: "enterprise" } });
    await prisma.driver.create({ data: { id: D, workspaceId: W, name: "ML Driver", code: "MLD" } });
    const load = await prisma.load.create({ data: { workspaceId: W, loadNumber: "ML-100", quotedRevenue: 1000, status: "draft", assignment: { create: { driverId: D, status: "dispatched", payKind: "cpm", payRate: 0.6 } } } });
    loadId = load.id;
  });

  afterAll(async () => {
    await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
    await prisma.workspace.deleteMany({ where: { id: W } });
  });

  test("a send makes the thread if there is none and writes one line, once a change", async () => {
    await prisma.$transaction(async (tx) => {
      await recordAssignmentEvent(tx, { workspaceId: W, loadId, loadNumber: "ML-100", kind: "sent", driverId: D, driverName: "ML Driver" });
      // A change that is not about the driver's load in hand gets no line.
      await recordAssignmentEvent(tx, { workspaceId: W, loadId, loadNumber: "ML-100", kind: "assigned", driverId: D, driverName: "ML Driver" });
    });
    const c = await getConversation(D, W, null);
    expect(c!.messages.map((m) => [m.direction, m.body])).toEqual([["system", "ML-100 was sent to ML Driver."]]);
    expect(c!.messages[0]!.load?.loadNumber).toBe("ML-100");
  });

  test("the driver's answer through the real path is a line too; nothing is queued for the phone or unread", async () => {
    await recordDriverResponse(loadId, "accepted", new Date(), undefined, W, "dispatcher", null);
    const c = await getConversation(D, W, null);
    expect(c!.messages.map((m) => m.body)).toEqual(["ML-100 was sent to ML Driver.", "ML Driver accepted ML-100. (The desk recorded the answer.)"]);
    expect(await prisma.bridgeOutbox.count({ where: { workspaceId: W, kind: "message" } })).toBe(0);
    expect(await unreadMessageCount(W, null)).toBe(0);
    const page = await listThreadPage(W, null);
    expect(page.threads[0]).toMatchObject({ driverName: "ML Driver", unread: 0, lastDirection: "system" });
  });
});
