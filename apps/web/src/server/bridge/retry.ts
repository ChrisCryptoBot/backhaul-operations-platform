import { prisma } from "@/lib/db";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { BRIDGE_ENV, bridgeConfig } from "./core";
import { flushBridgeOutbox } from "./service";
import { supabaseTransport, type BridgeTransport } from "./transport";
import { enqueueMessage } from "./messages";
import { driverMode } from "./outbox";
import { terminalIs, type Terminals } from "@/lib/scope";
import { currentAllowed } from "@/server/tl/scope";
import type { MessageRetry } from "@/lib/driver-messages";

export type { MessageRetry };

/**
 * The dispatcher's Retry on a load whose delivery to the driver's phone failed: the failed (or waiting) items for that load are made due now and delivered at once, with the same flusher
 * the schedule uses. "nothing" when no item is waiting; "delivered" when the load's item went through; "failed" when the link still could not be reached (it keeps its own retries).
 */
export async function retryBridgeDelivery(loadId: string, workspaceId = currentWorkspaceId()): Promise<"nothing" | "delivered" | "failed"> {
  const items = await prisma.bridgeOutbox.findMany({ where: { workspaceId, loadId, status: { in: ["pending", "failed"] } }, select: { id: true } });
  if (items.length === 0) return "nothing";
  const cfg = bridgeConfig(process.env as Record<string, string | undefined>);
  if (!cfg) return "failed";
  // A manual retry is a fresh start: the attempts count again, and the wait is lifted.
  await prisma.bridgeOutbox.updateMany({ where: { id: { in: items.map((i) => i.id) } }, data: { status: "pending", attempts: 0, nextAttemptAt: new Date(), lastError: null } });
  await flushBridgeOutbox(supabaseTransport(cfg), { workspaceId });
  const left = await prisma.bridgeOutbox.count({ where: { workspaceId, loadId, status: { in: ["pending", "failed"] } } });
  return left === 0 ? "delivered" : "failed";
}

/**
 * Messages review M3: the dispatcher's Retry on a sent message that did not reach the driver's phone. The message goes again to the phone the driver has now: its waiting or given-up item
 * for that phone starts afresh, or, when the driver moved to another phone (or the item was closed), a new item is queued for the current one and the old ones are closed. Then it is
 * delivered at once with the flusher the schedule uses. "nothing": no such undelivered message in what the person may see; "not_linked": the driver has no phone link now; "sending":
 * queued behind others, the schedule takes it; "failed": the link could not be reached (the item keeps its own retries).
 */
export async function retryMessageDelivery(messageId: string, workspaceId = currentWorkspaceId(), opts: { transport?: BridgeTransport; allowed?: Terminals; now?: Date } = {}): Promise<MessageRetry> {
  const limit = opts.allowed !== undefined ? opts.allowed : await currentAllowed(workspaceId);
  const m = await prisma.message.findFirst({
    where: { id: messageId, direction: "out", deliveredAt: null, thread: { workspaceId, ...(limit == null ? {} : { driver: terminalIs(limit) }) } },
    select: { id: true, thread: { select: { driverId: true } } }
  });
  if (!m) return "nothing";
  const driverId = m.thread.driverId;
  if ((await driverMode(driverId, workspaceId)).mode !== "bridged") return "not_linked";
  const cfg = bridgeConfig(process.env as Record<string, string | undefined>);
  const transport = opts.transport ?? (cfg ? supabaseTransport(cfg) : null);
  if (!transport) return "failed";
  const now = opts.now ?? new Date();
  await prisma.$transaction(async (tx) => {
    const phone = (await tx.driver.findFirstOrThrow({ where: { id: driverId, workspaceId }, select: { phoneUserId: true } })).phoneUserId;
    const items = await tx.bridgeOutbox.findMany({ where: { workspaceId, kind: "message", messageId: m.id, status: { in: ["pending", "failed"] } }, select: { id: true, phoneUserId: true } });
    const same = items.find((i) => i.phoneUserId === phone);
    // A manual retry is a fresh start: the attempts count again, and the wait is lifted.
    if (same) await tx.bridgeOutbox.update({ where: { id: same.id }, data: { status: "pending", attempts: 0, nextAttemptAt: now, lastError: null } });
    else await enqueueMessage(tx, { workspaceId, driverId, messageId: m.id, now });
    const old = items.filter((i) => i !== same).map((i) => i.id);
    if (old.length > 0) await tx.bridgeOutbox.updateMany({ where: { id: { in: old } }, data: { status: "done", doneAt: now, lastError: "replaced", leaseUntil: null } });
  });
  await flushBridgeOutbox(transport, { workspaceId, now });
  const after = await prisma.message.findUnique({ where: { id: m.id }, select: { deliveredAt: true } });
  if (after?.deliveredAt) return "delivered";
  const waiting = await prisma.bridgeOutbox.findFirst({ where: { workspaceId, kind: "message", messageId: m.id, status: "pending", attempts: 0 }, select: { id: true } });
  return waiting ? "sending" : "failed";
}

export { BRIDGE_ENV };
