import { prisma } from "@/lib/db";
import { terminalIs, type Terminals } from "@/lib/scope";
import { toCsv } from "@/lib/csv";
import { RECORD_HEAD, RECORD_MAX_ROWS, recordCsvRow, recordFilename, recordRange, type RecordRange, type RecordRow } from "@/lib/message-record";
import { workspaceTimezone } from "./zone";
import { recordAudit } from "./audit";
import { currentAllowed } from "./scope";
import { currentWorkspaceId } from "./workspace";

export type ThreadRecord = {
  driver: { id: string; name: string; code: string | null; terminal: string | null };
  rows: RecordRow[];
  /** More messages than RECORD_MAX_ROWS in the range: the copy holds the first ones and says so. */
  cut: boolean;
};

/**
 * One driver's messages written in the range, oldest first (Messages review Phase 4). Inside the person's terminals, the same fence as the conversation: a driver outside them is null,
 * whatever the address says. Range ends are whole days on the workspace's calendar (lib/message-record recordRange).
 */
export async function getThreadRecord(driverId: string, range: RecordRange, workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<ThreadRecord | null> {
  const limit = allowed !== undefined ? allowed : await currentAllowed(workspaceId);
  const driver = await prisma.driver.findFirst({ where: { id: String(driverId), workspaceId, ...terminalIs(limit) }, select: { id: true, name: true, code: true, terminal: true } });
  if (!driver) return null;
  const found = await prisma.message.findMany({
    where: { thread: { driverId: driver.id, workspaceId }, sentAt: { gte: range.start, lt: range.end } },
    orderBy: [{ sentAt: "asc" }, { id: "asc" }],
    take: RECORD_MAX_ROWS + 1,
    select: {
      id: true,
      direction: true,
      body: true,
      sentAt: true,
      deliveredAt: true,
      readAt: true,
      sentBy: true,
      load: { select: { loadNumber: true } },
      attachments: { orderBy: { createdAt: "asc" }, select: { id: true, kind: true, name: true } }
    }
  });
  const rows: RecordRow[] = found.slice(0, RECORD_MAX_ROWS).map((m) => ({
    id: m.id,
    direction: m.direction === "in" ? "in" : m.direction === "system" ? "system" : "out",
    body: m.body,
    sentAt: m.sentAt,
    deliveredAt: m.deliveredAt,
    readAt: m.readAt,
    who: m.direction === "in" ? driver.name : m.direction === "system" ? "TrueLane" : (m.sentBy ?? "The desk"),
    loadNumber: m.load?.loadNumber ?? null,
    files: m.attachments
  }));
  return { driver, rows, cut: found.length > RECORD_MAX_ROWS };
}

/** Every copy taken off the desk is in the audit log (Chris 2026-12-10): who, which driver, which days, how many messages. A conversation can hold a driver's personal details. */
export async function auditThreadCopy(how: "printed" | "exported", record: ThreadRecord, range: RecordRange, workspaceId = currentWorkspaceId()) {
  return recordAudit({
    workspaceId,
    entity: "fleet",
    entityId: record.driver.id,
    action: how === "printed" ? "messages_printed" : "messages_exported",
    summary: `${how === "printed" ? "Printed" : "Downloaded"} the conversation with ${record.driver.name}, ${range.from} to ${range.to} (${record.rows.length} ${record.rows.length === 1 ? "message" : "messages"}${record.cut ? ", cut short" : ""})`,
    after: { Driver: record.driver.name, From: range.from, To: range.to, Messages: record.rows.length, Copy: how === "printed" ? "Printed or saved as PDF" : "CSV file" }
  });
}

/**
 * The CSV of one conversation (GET /export/messages?driver=&from=&to=), and its audit row. Null for a driver outside the person's terminals or not on this desk. The route lets only someone
 * who can message ask (Chris 2026-12-10: not a viewer).
 */
export async function exportThreadRecord(query: { driver?: string | null; from?: string | null; to?: string | null }, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<{ filename: string; csv: string } | null> {
  const tz = await workspaceTimezone(workspaceId);
  const range = recordRange(query.from, query.to, now, tz);
  const record = await getThreadRecord(String(query.driver ?? ""), range, workspaceId, allowed);
  if (!record) return null;
  await auditThreadCopy("exported", record, range, workspaceId);
  return { filename: recordFilename(record.driver, range, record.cut), csv: toCsv([...RECORD_HEAD], record.rows.map((r) => recordCsvRow(r, tz))) };
}

/** A print (or a save as PDF) of the conversation, said by the page when the browser starts printing: the audit row, for the days the page shows. False for a driver not in the fence. */
export async function auditThreadPrint(driverId: string, from: string, to: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<boolean> {
  const range = recordRange(from, to, now, await workspaceTimezone(workspaceId));
  const record = await getThreadRecord(String(driverId), range, workspaceId, allowed);
  if (!record) return false;
  await auditThreadCopy("printed", record, range, workspaceId);
  return true;
}
