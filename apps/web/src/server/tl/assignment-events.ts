import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { currentActor } from "./identity";
import { currentWorkspaceId } from "./workspace";
import { isRecallCode, type RecallCode, type RecallDelivery } from "@/lib/recall-reasons";
import { randomUUID } from "node:crypto";
import { isThreadLineKind, threadLine } from "@/lib/messages";

/**
 * Who held a load, when, and why it changed hands (docs/RELAY_DESIGN.md). Written inside the same transaction as the change and its audit event, so a row exists exactly when the move does.
 * The audit trail says it in words; these rows say it in fields.
 */
type Tx = Prisma.TransactionClient;

export type AssignmentEventKind =
  | "assigned"
  | "reassigned"
  | "sent"
  | "accepted"
  | "declined"
  | "recalled"
  | "removed"
  | "dropped"
  | "received"
  | "cancelled"
  | "tonu"
  | "reoffered"
  | "reopened"
  | "deleted"
  | "restored";

export async function recordAssignmentEvent(
  tx: Tx,
  i: {
    workspaceId?: string;
    loadId: string;
    loadNumber?: string | null;
    kind: AssignmentEventKind;
    driverId?: string | null;
    driverName?: string | null;
    reasonCode?: RecallCode | null;
    reasonNote?: string | null;
    via?: "dispatcher" | "phone";
    assignmentVersion?: number | null;
    actor?: string;
    at?: Date;
  }
) {
  const workspaceId = i.workspaceId ?? currentWorkspaceId();
  const event = await tx.assignmentEvent.create({
    data: {
      workspaceId,
      loadId: i.loadId,
      loadNumber: i.loadNumber ?? null,
      kind: i.kind,
      driverId: i.driverId ?? null,
      driverName: i.driverName ?? null,
      reasonCode: i.reasonCode ?? null,
      reasonNote: i.reasonNote?.trim() ? i.reasonNote.trim() : null,
      via: i.via ?? "dispatcher",
      assignmentVersion: i.assignmentVersion ?? null,
      // A driver's own phone is the driver; the desk side is the signed-in person.
      actor: i.actor ?? (i.via === "phone" ? i.driverName ?? "Driver" : currentActor()),
      createdAt: i.at
    }
  });
  if (i.driverId && isThreadLineKind(i.kind)) await addLoadLine(tx, { workspaceId, driverId: i.driverId, loadId: i.loadId, eventId: event.id, at: event.createdAt, body: threadLine(i.kind, i.loadNumber, i.driverName, i.via) });
  return event;
}

/**
 * A grey line in the driver's conversation (review Q5, Chris 2026-12-10): the load beside the talk about it. In the same transaction as the change, so it exists exactly when the change does;
 * one a change (its event id), so a retried transaction never writes two. Desk-only: direction "system" is never queued for the phone, never unread, never counted as the driver's.
 * The thread is made with ON CONFLICT, not an upsert that could lose a race and abort the send it belongs to.
 */
async function addLoadLine(tx: Tx, i: { workspaceId: string; driverId: string; loadId: string; eventId: string; at: Date; body: string }) {
  const [thread] = await tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO threads (id, workspace_id, driver_id, last_message_at, created_at)
    VALUES (${randomUUID()}, ${i.workspaceId}, ${i.driverId}, ${i.at}, ${i.at})
    ON CONFLICT (driver_id) DO UPDATE SET last_message_at = GREATEST(threads.last_message_at, EXCLUDED.last_message_at)
    RETURNING id`;
  if (!thread) return;
  await tx.message.create({ data: { threadId: thread.id, direction: "system", body: i.body, loadId: i.loadId, clientId: `load-event:${i.eventId}`, sentAt: i.at } });
}

export type HolderEvent = {
  id: string;
  kind: AssignmentEventKind;
  driverName: string | null;
  reasonCode: RecallCode | null;
  reasonNote: string | null;
  actor: string;
  via: "dispatcher" | "phone";
  at: Date;
};

const asKind = (k: string) => k as AssignmentEventKind;

/** A load's holder trail, oldest first. */
export async function holderTrail(loadId: string, workspaceId = currentWorkspaceId()): Promise<HolderEvent[]> {
  const rows = await prisma.assignmentEvent.findMany({ where: { loadId, workspaceId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  return rows.map((r) => ({
    id: r.id,
    kind: asKind(r.kind),
    driverName: r.driverName,
    reasonCode: isRecallCode(r.reasonCode) ? r.reasonCode : null,
    reasonNote: r.reasonNote,
    actor: r.actor,
    via: r.via === "phone" ? "phone" : "dispatcher",
    at: r.createdAt
  }));
}

export type RecalledLoad = { code: RecallCode | null; note: string | null; driverName: string | null; actor: string; at: Date; delivery: RecallDelivery };

/**
 * For each of these loads, the recall that is still the last thing to happen to it, with how it went to the driver link: a load whose newest event is a recall is "recalled, needs a driver";
 * once anyone is assigned again the newest event is something else and it drops out. One query for the events, one for the deliveries.
 */
export async function recalledLoads(loadIds: string[], workspaceId = currentWorkspaceId()): Promise<Map<string, RecalledLoad>> {
  const out = new Map<string, RecalledLoad>();
  if (loadIds.length === 0) return out;
  // Only each load's newest moment is read, not its whole history (a load passed between drivers for weeks has many events): when it was, then the events at that moment.
  const latest = await prisma.assignmentEvent.groupBy({ by: ["loadId"], where: { workspaceId, loadId: { in: loadIds } }, _max: { createdAt: true } });
  const at = latest.filter((l) => l._max.createdAt != null).map((l) => ({ loadId: l.loadId, createdAt: l._max.createdAt! }));
  const events = at.length > 0 ? await prisma.assignmentEvent.findMany({ where: { workspaceId, OR: at }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] }) : [];
  const newest = new Map<string, (typeof events)[number]>();
  for (const e of events) if (!newest.has(e.loadId)) newest.set(e.loadId, e);
  const recalled = [...newest.values()].filter((e) => e.kind === "recalled");
  if (recalled.length === 0) return out;
  // The delivery to the driver link: the cancel queued with the recall (written in the same transaction, so at or just after the event).
  const cancels = await prisma.bridgeOutbox.findMany({ where: { workspaceId, kind: "cancel", loadId: { in: recalled.map((e) => e.loadId) } }, orderBy: { createdAt: "desc" }, select: { loadId: true, status: true, createdAt: true } });
  for (const e of recalled) {
    const c = cancels.find((x) => x.loadId === e.loadId && x.createdAt.getTime() >= e.createdAt.getTime() - 5_000);
    const delivery: RecallDelivery = !c ? "none" : c.status === "done" ? "delivered" : c.status === "failed" ? "failed" : "waiting";
    out.set(e.loadId, { code: isRecallCode(e.reasonCode) ? e.reasonCode : null, note: e.reasonNote, driverName: e.driverName, actor: e.actor, at: e.createdAt, delivery });
  }
  return out;
}
