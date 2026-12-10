import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { RECORD_MAX_ROWS, recordRange } from "@/lib/message-record";
import { auditThreadPrint, exportThreadRecord, getThreadRecord } from "@/server/tl/message-record";

/**
 * Messages review Phase 4 (row 13, 2026-12-10): one driver's conversation for a range of days, as a CSV or a printed copy, inside the person's terminals, and in the audit log every time.
 * In its own workspace, removed afterwards:
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/message-record.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "mr-w";
const TZ = "America/Chicago";
const NOW = new Date("2026-12-10T18:00:00Z");

describe.skipIf(!run)("Messages review Phase 4: a conversation on paper", () => {
  const D = "mr-dallas";
  const BIG = "mr-big";

  beforeAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: W } });
    await prisma.workspace.create({ data: { id: W, name: "MR fleet", plan: "enterprise", timezone: TZ } });
    await prisma.driver.createMany({ data: [{ id: D, workspaceId: W, name: "MR Dallas Driver", code: "MRD", terminal: "dallas" }, { id: BIG, workspaceId: W, name: "MR Busy Driver", code: "MRB", terminal: "Memphis" }] });
    await prisma.thread.createMany({ data: [{ id: "mr-t-d", workspaceId: W, driverId: D, lastMessageAt: NOW }, { id: "mr-t-b", workspaceId: W, driverId: BIG, lastMessageAt: NOW }] });
    const load = await prisma.load.create({ data: { workspaceId: W, loadNumber: "MR-1", quotedRevenue: 1000, status: "draft" } });
    // Dec 1 00:00 Central is 06:00 UTC; Dec 5 ends at Dec 6 06:00 UTC.
    await prisma.message.createMany({
      data: [
        { id: "mr-before", threadId: "mr-t-d", direction: "in", body: "Nov 30, 23:59 Central", sentAt: new Date("2026-12-01T05:59:00Z") },
        { id: "mr-first", threadId: "mr-t-d", direction: "in", body: "Dec 1, 00:00 Central", sentAt: new Date("2026-12-01T06:00:00Z"), deliveredAt: new Date("2026-12-01T08:30:00Z"), readAt: new Date("2026-12-01T09:00:00Z") },
        { id: "mr-out", threadId: "mr-t-d", direction: "out", body: "=SUM(A1)", sentAt: new Date("2026-12-03T15:00:00Z"), sentBy: "Sam Ortiz", loadId: load.id },
        { id: "mr-last", threadId: "mr-t-d", direction: "in", body: "Dec 5, 23:59 Central", sentAt: new Date("2026-12-06T05:59:00Z") },
        { id: "mr-after", threadId: "mr-t-d", direction: "in", body: "Dec 6, 00:00 Central", sentAt: new Date("2026-12-06T06:00:00Z") }
      ]
    });
    await prisma.messageAttachment.create({ data: { messageId: "mr-out", kind: "file", name: "rate.pdf", mime: "application/pdf", bytes: 10, storageKey: "mr/none", sha256: "0".repeat(64) } });
    await prisma.message.createMany({ data: Array.from({ length: RECORD_MAX_ROWS + 1 }, (_, i) => ({ threadId: "mr-t-b", direction: i % 2 ? "in" : "out", body: `Busy ${i}`, sentAt: new Date(Date.UTC(2026, 11, 2, 12, 0, 0) + i * 1000) })) });
  }, 60_000);

  afterAll(async () => {
    await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
    await prisma.workspace.deleteMany({ where: { id: W } });
  });

  test("whole days on the company's calendar: the first minute of the first day in, the first minute after the last day out", async () => {
    const rec = await getThreadRecord(D, recordRange("2026-12-01", "2026-12-05", NOW, TZ), W, null);
    expect(rec!.rows.map((r) => r.id)).toEqual(["mr-first", "mr-out", "mr-last"]);
    const out = rec!.rows[1]!;
    expect(out).toMatchObject({ direction: "out", who: "Sam Ortiz", loadNumber: "MR-1", files: [{ kind: "file", name: "rate.pdf" }] });
    expect(rec!.rows[0]).toMatchObject({ who: "MR Dallas Driver", deliveredAt: new Date("2026-12-01T08:30:00Z"), readAt: new Date("2026-12-01T09:00:00Z") });
    expect(rec!.cut).toBe(false);
  });

  test("inside the person's terminals, whatever the case of the name; a driver outside them gets nothing", async () => {
    const range = recordRange("2026-12-01", "2026-12-05", NOW, TZ);
    expect(await getThreadRecord(D, range, W, ["Dallas"])).not.toBeNull();
    expect(await getThreadRecord(D, range, W, ["Memphis"])).toBeNull();
    expect(await exportThreadRecord({ driver: D, from: "2026-12-01", to: "2026-12-05" }, NOW, W, ["Memphis"])).toBeNull();
    expect(await auditThreadPrint(D, "2026-12-01", "2026-12-05", NOW, W, ["Memphis"])).toBe(false);
    expect(await prisma.auditEvent.count({ where: { workspaceId: W } })).toBe(0);
  });

  test("the CSV has every column, writes a formula as text, and is in the audit log", async () => {
    const file = await exportThreadRecord({ driver: D, from: "2026-12-01", to: "2026-12-05" }, NOW, W, null);
    expect(file!.filename).toBe("truelane-desk-messages-mrd-2026-12-01-to-2026-12-05.csv");
    const lines = file!.csv.replace(/^﻿/, "").trim().split("\r\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe("2026-12-01 00:00 CST,Driver to desk,MR Dallas Driver,2026-12-01 02:30 CST,2026-12-01 03:00 CST (opened on the desk),,\"Dec 1, 00:00 Central\",");
    expect(lines[2]).toBe("2026-12-03 09:00 CST,Desk to driver,Sam Ortiz,Not reached the phone,,MR-1,'=SUM(A1),rate.pdf");
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "messages_exported" } });
    expect(audit).toMatchObject({ entity: "fleet", entityId: D });
    expect(audit.summary).toBe("Downloaded the conversation with MR Dallas Driver, 2026-12-01 to 2026-12-05 (3 messages)");
    expect(audit.after).toMatchObject({ Driver: "MR Dallas Driver", From: "2026-12-01", To: "2026-12-05", Messages: 3, Copy: "CSV file" });
  });

  test("a print is in the audit log", async () => {
    expect(await auditThreadPrint(D, "2026-12-01", "2026-12-05", NOW, W, null)).toBe(true);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "messages_printed" } });
    expect(audit.summary).toBe("Printed the conversation with MR Dallas Driver, 2026-12-01 to 2026-12-05 (3 messages)");
  });

  test(`a range with more than ${RECORD_MAX_ROWS} messages keeps the first ${RECORD_MAX_ROWS} and says so`, async () => {
    const rec = await getThreadRecord(BIG, recordRange("2026-12-01", "2026-12-05", NOW, TZ), W, null);
    expect(rec!.rows).toHaveLength(RECORD_MAX_ROWS);
    expect(rec!.cut).toBe(true);
    expect(rec!.rows[0]!.body).toBe("Busy 0");
    const file = await exportThreadRecord({ driver: BIG, from: "2026-12-01", to: "2026-12-05" }, NOW, W, null);
    expect(file!.filename).toMatch(/-first-5000\.csv$/);
  }, 30_000);
});
