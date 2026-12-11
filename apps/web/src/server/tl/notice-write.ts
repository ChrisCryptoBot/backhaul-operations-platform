import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { AuditInput } from "./audit";
import { CLEARED_BY_ACTION, NOTICE_FOR_ACTION, alertNotice, hrefFor, notifyItem, type NotifyKind } from "@/lib/notify-catalog";
import type { DerivedSignal } from "@/lib/signals";
import { alertHref, subjectOf, type AlertCode, type AlertLevel } from "@/lib/alerts";
import { currentActor, currentActorId } from "./identity";

/**
 * Writing what happened for people to be told (Alerts review Phase 3). One row per happening, for the desk, never one per person: who hears of it is worked out when it is read
 * (./notices.ts). `noticesForAudit` is called by the audit trail itself, in the same transaction, so nothing recorded can be missed; `noticesForSignals` by the sync that keeps the alerts;
 * the rest by the code that saw a thing happen. The words come from the catalogue (src/lib/notify-catalog.ts), never from the audit's own, which carry money.
 */
type Db = PrismaClient | Prisma.TransactionClient;

/** The most one sync of the alerts may write: past this it is a bulk change (an import), not news. Blocks first. */
export const MAX_SIGNAL_NOTICES = 300;
const REASON_MAX = 200;

/** The actions about a driver, whose record id is the driver's. */
const ABOUT_A_DRIVER = new Set(["time_off_added", "time_off_removed", "driver_linked", "driver_unlinked", "driver_link_flag", "driver_added", "driver_deactivated", "driver_reactivated"]);

/** Who last sent each load to a driver, as the audit trail names them. */
async function sentBy(db: Db, workspaceId: string, loadIds: readonly string[]): Promise<Map<string, string>> {
  if (loadIds.length === 0) return new Map();
  const rows = await db.$queryRaw<Array<{ load_id: string; actor: string }>>`
    select distinct on (load_id) load_id, actor from audit_events
    where workspace_id = ${workspaceId} and load_id = any(${[...loadIds]}::text[]) and action = 'sent'
    order by load_id, created_at desc`;
  return new Map(rows.map((r) => [r.load_id, r.actor]));
}

const shortReason = (kind: NotifyKind, reason: string | null | undefined): string | null => {
  const r = reason?.trim();
  if (!r || r.includes("$")) return null;
  const group = notifyItem(kind)?.group;
  return group === "cover" || kind === "load_deleted" ? r.slice(0, REASON_MAX) : null;
};

async function noticeForAudit(i: AuditInput, workspaceId: string, db: Db): Promise<void> {
  const clears = CLEARED_BY_ACTION[i.action];
  const says = NOTICE_FOR_ACTION[i.action];
  if (!clears && !says) return;
  const at = i.at ?? new Date();
  const loadId = i.loadId ?? null;
  if (clears && loadId) await db.deskNotice.updateMany({ where: { workspaceId, loadId, kind: { in: [...clears] }, clearedAt: null }, data: { clearedAt: at } });
  if (!says) return;

  let driver: { id: string; name: string } | null = null;
  if (loadId && (i.action === "accepted" || i.action === "declined")) driver = (await db.assignment.findUnique({ where: { loadId }, select: { driver: { select: { id: true, name: true } } } }))?.driver ?? null;
  else if (!loadId && i.entityId && ABOUT_A_DRIVER.has(i.action)) driver = await db.driver.findFirst({ where: { id: i.entityId, workspaceId }, select: { id: true, name: true } });
  else if (i.action === "statement_question_asked" && i.entityId) driver = (await db.settlement.findFirst({ where: { id: i.entityId, workspaceId }, select: { driver: { select: { id: true, name: true } } } }))?.driver ?? null;

  const n = says({ action: i.action, summary: i.summary, loadId, loadNumber: i.loadNumber ?? null, driver: driver?.name ?? null, before: i.before ?? null, after: i.after ?? null });
  if (!n) return;
  // Someone named by the caller that is not the person at the desk is a driver's phone or the desk itself: nobody's own doing.
  const mine = i.actor === undefined || i.actor === currentActor();
  await db.deskNotice.create({
    data: {
      workspaceId,
      kind: n.kind,
      what: n.what.slice(0, 200),
      detail: n.detail ?? shortReason(n.kind, i.reason),
      href: hrefFor(n.kind, { loadId, loadNumber: i.loadNumber ?? null, driverId: driver?.id ?? null, settlementId: i.entity === "settlement" ? (i.entityId ?? null) : null }),
      loadId,
      driverId: driver?.id ?? null,
      sentBy: loadId ? ((await sentBy(db, workspaceId, [loadId])).get(loadId) ?? null) : null,
      actorId: mine ? currentActorId() : null,
      // Written as of now, not of when it happened: a phone that was out of reach tells the desk late, and it is news when it gets here.
      byName: mine ? currentActor() : null
    }
  });
}

/** Called by the audit trail for everything it records, in the transaction the change is in. Most of it is nobody's news and costs nothing. */
export async function noticesForAudit(list: readonly AuditInput[], workspaceOf: (i: AuditInput) => string, db: Db): Promise<void> {
  for (const i of list) await noticeForAudit(i, workspaceOf(i), db);
}

/**
 * The alerts that are new, worse or back, and the ones that cleared. `first`: this desk has never kept a signal before, or has not kept them for over an hour, so everything on the list
 * was there already and none of it is news; what cleared is still marked.
 */
/**
 * Where a notice from an alert opens, and what it is about for the terminal fence (notices.ts inside): its load, or the driver or trailer its key names (Phase 5). A fleet-wide one has neither,
 * so only someone who sees every terminal is told of it.
 */
function signalTarget(s: { key: string; code: string; loadId: string | null }): { href: string; loadId: string | null; driverId: string | null; trailerId: string | null } {
  const at = subjectOf(s);
  return { href: alertHref({ key: s.key, loadId: s.loadId, code: s.code as AlertCode }), loadId: s.loadId, driverId: at.kind === "driver" ? at.id : null, trailerId: at.kind === "trailer" ? at.id : null };
}

export async function noticesForSignals(tx: Prisma.TransactionClient, i: { workspaceId: string; now: Date; first: boolean; raised: readonly DerivedSignal[]; cleared: readonly string[] }): Promise<void> {
  const { workspaceId, now } = i;
  // One raised again (worse, or back) replaces what was said about it before.
  const over = [...i.cleared, ...i.raised.map((s) => s.key)];
  if (over.length > 0) await tx.$executeRaw`update desk_notices set cleared_at = ${now} where workspace_id = ${workspaceId} and cleared_at is null and signal_key = any(${over}::text[])`;
  if (i.first || i.raised.length === 0) return;
  const rank = { block: 0, warn: 1, info: 2 } as const;
  const raised = [...i.raised].sort((a, b) => rank[a.level] - rank[b.level]).slice(0, MAX_SIGNAL_NOTICES);
  const senders = await sentBy(tx, workspaceId, [...new Set(raised.map((s) => s.loadId).filter((x): x is string => x != null))]);
  const data = raised.flatMap((s) => {
    const n = alertNotice({ code: s.code, level: s.level, loadNumber: s.loadNumber, message: s.detail, loadId: s.loadId });
    if (!n) return [];
    return [{ workspaceId, kind: n.kind, what: n.what.slice(0, 200), detail: n.detail ?? null, ...signalTarget(s), signalKey: s.key, sentBy: s.loadId ? (senders.get(s.loadId) ?? null) : null, createdAt: now }];
  });
  await tx.deskNotice.createMany({ data });
}

/**
 * Moving up (Alerts review 4.3): a block alert open past the desk's minutes with nobody on it goes once to the admins, as its own urgent notice tied to the signal, so it is marked cleared when
 * the signal clears and shows who took it. Several at once are one line in the bell (they are written together). `quiet`: a sync catching up after a gap, or a desk's first; what came due
 * meanwhile is marked as gone up, and nobody is told. Returns how many went.
 */
export async function noticesForUnpicked(tx: Prisma.TransactionClient, i: { workspaceId: string; now: Date; quiet: boolean }): Promise<number> {
  const ws = await tx.workspace.findUnique({ where: { id: i.workspaceId }, select: { escalateMinutes: true } });
  if (ws?.escalateMinutes == null) return 0;
  const due = await tx.signal.findMany({
    where: { workspaceId: i.workspaceId, status: "open", level: "block", escalatedAt: null, firstSeenAt: { lte: new Date(i.now.getTime() - ws.escalateMinutes * 60_000) } },
    select: { id: true, key: true, code: true, level: true, detail: true, loadId: true, loadNumber: true },
    take: MAX_SIGNAL_NOTICES
  });
  if (due.length === 0) return 0;
  await tx.signal.updateMany({ where: { id: { in: due.map((d) => d.id) } }, data: { escalatedAt: i.now } });
  if (i.quiet) return 0;
  const after = `Nobody has picked it up in ${ws.escalateMinutes} minute${ws.escalateMinutes === 1 ? "" : "s"}.`;
  const data = due.flatMap((s) => {
    const n = alertNotice({ code: s.code, level: s.level as AlertLevel, loadNumber: s.loadNumber, message: s.detail, loadId: s.loadId }, true);
    if (!n) return [];
    return [{ workspaceId: i.workspaceId, kind: "unpicked", what: n.what.slice(0, 200), detail: after, ...signalTarget(s), signalKey: s.key, createdAt: i.now }];
  });
  await tx.deskNotice.createMany({ data });
  return data.length;
}

/** Drivers wrote: one for each driver, however many messages came in together, standing for any not yet read. */
export async function noticesForMessages(workspaceId: string, driverIds: readonly string[], now: Date): Promise<void> {
  const ids = [...new Set(driverIds)];
  if (ids.length === 0) return;
  const drivers = await prisma.driver.findMany({ where: { workspaceId, id: { in: ids } }, select: { id: true, name: true } });
  await prisma.$transaction([
    prisma.deskNotice.updateMany({ where: { workspaceId, kind: "driver_wrote", driverId: { in: ids }, clearedAt: null }, data: { clearedAt: now } }),
    prisma.deskNotice.createMany({ data: drivers.map((d) => ({ workspaceId, kind: "driver_wrote", what: `${d.name} wrote`, href: hrefFor("driver_wrote", { driverId: d.id }), driverId: d.id, createdAt: now })) })
  ]);
}

/** A driver's messages are all read: nobody is still owed the news of them. */
export async function clearMessageNotices(workspaceId: string, driverId: string, now = new Date()): Promise<void> {
  await prisma.deskNotice.updateMany({ where: { workspaceId, kind: "driver_wrote", driverId, clearedAt: null }, data: { clearedAt: now } });
}

export async function noticeForReceipt(workspaceId: string, driver: { id: string; name: string }, now: Date, db: Db = prisma): Promise<void> {
  await db.deskNotice.create({ data: { workspaceId, kind: "receipt_sent", what: `${driver.name} sent a receipt`, href: hrefFor("receipt_sent", {}), driverId: driver.id, createdAt: now } });
}

/** A driver has no receipt left to decide. */
export async function clearReceiptNotices(workspaceId: string, driverId: string, now: Date, db: Db = prisma): Promise<void> {
  if ((await db.driverReceipt.count({ where: { workspaceId, driverId, state: "submitted" } })) > 0) return;
  await db.deskNotice.updateMany({ where: { workspaceId, kind: "receipt_sent", driverId, clearedAt: null }, data: { clearedAt: now } });
}

/** A question about a statement was answered. */
export async function clearQuestionNotices(workspaceId: string, settlementId: string, now: Date, db: Db = prisma): Promise<void> {
  await db.deskNotice.updateMany({ where: { workspaceId, kind: "statement_question", href: hrefFor("statement_question", { settlementId }), clearedAt: null }, data: { clearedAt: now } });
}

const connectionKey = (capability: string, provider: string) => `connection:${capability}:${provider}`;

export async function noticeForConnection(i: { workspaceId: string; capability: string; provider: string; name: string; now: Date }, db: Db = prisma): Promise<void> {
  await db.deskNotice.create({ data: { workspaceId: i.workspaceId, kind: "connection_stopped", what: `${i.name} stopped working`, href: hrefFor("connection_stopped", {}), signalKey: connectionKey(i.capability, i.provider), createdAt: i.now } });
}

export async function clearConnectionNotices(i: { workspaceId: string; capability: string; provider: string; now: Date }, db: Db = prisma): Promise<void> {
  await db.deskNotice.updateMany({ where: { workspaceId: i.workspaceId, signalKey: connectionKey(i.capability, i.provider), clearedAt: null }, data: { clearedAt: i.now } });
}

/** Someone asked for an account: said on the desks of the people who run TrueLane, who are the only ones shown it. */
export async function noticeForAccountRequest(now = new Date()): Promise<void> {
  const emails = (process.env.DESK_ADMIN_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (emails.length === 0) return;
  const desks = await prisma.member.findMany({ where: { email: { in: emails } }, select: { workspaceId: true }, distinct: ["workspaceId"] });
  await prisma.deskNotice.createMany({ data: desks.map((d) => ({ workspaceId: d.workspaceId, kind: "account_request", what: "Someone asked for an account", href: hrefFor("account_request", {}), createdAt: now })) });
}

/** Past the days they are kept. Run by the signals schedule. */
export async function purgeNotices(workspaceId: string, before: Date): Promise<number> {
  return (await prisma.deskNotice.deleteMany({ where: { workspaceId, createdAt: { lt: before } } })).count;
}
