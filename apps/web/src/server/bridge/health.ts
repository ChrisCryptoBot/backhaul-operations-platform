import { prisma } from "@/lib/db";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { BRIDGE_PROVIDER, MESSAGE_STREAMS } from "./messages";

/** How long something can sit due on the driver link before the desk says the link is not running. */
export const STALL_MINUTES = 5;
/** How long the link's runs may go without one that worked before the desk says the link has stopped (Chris 2026-12-09: 10 minutes). */
export const QUIET_MINUTES = 10;

/** The runs that say the link is alive (Messages review 1.4): the cron itself, the inbound pull, and the two read-mark cursors. */
const LIVE_STREAMS = [MESSAGE_STREAMS.cron, MESSAGE_STREAMS.toDesk, MESSAGE_STREAMS.deskReads, MESSAGE_STREAMS.driverReads];

/** Whole minutes by remainder (no Math rounding in server code); never below zero. */
const minutesOf = (ms: number): number => (ms <= 0 ? 0 : (ms - (ms % 60_000)) / 60_000);

/**
 * Whether the driver link has stopped running for this fleet, and for how long. Two signs, the longer wins:
 * - something has been due for the phones for longer than STALL_MINUTES and is still waiting (with the schedule running, a due item is delivered within the minute, and one that could
 *   not be is pushed back, so an item overdue this long means nothing is calling the link at all). Read from the outbox itself.
 * - one of the link's runs (the cron, the inbound pull, the read-mark cursors) has not worked for QUIET_MINUTES (Messages review 1.4). A run that has never been written says nothing:
 *   a fleet whose link was just switched on is not stalled.
 * Null for a fleet that is not on the link, or when neither sign shows.
 */
export async function linkStall(workspaceId = currentWorkspaceId(), now = new Date()): Promise<{ minutes: number } | null> {
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { bridgeOrgId: true } });
  if (!ws?.bridgeOrgId) return null;
  const [oldest, runs] = await Promise.all([
    prisma.bridgeOutbox.findFirst({
      where: { workspaceId, status: "pending", nextAttemptAt: { lte: new Date(now.getTime() - STALL_MINUTES * 60_000) } },
      orderBy: { nextAttemptAt: "asc" },
      select: { nextAttemptAt: true }
    }),
    prisma.syncCursor.findMany({ where: { workspaceId, provider: BRIDGE_PROVIDER, stream: { in: LIVE_STREAMS } }, select: { lastOkAt: true, lastRunAt: true, createdAt: true } })
  ]);
  let worst = oldest ? minutesOf(now.getTime() - oldest.nextAttemptAt.getTime()) : -1;
  for (const r of runs) {
    const since = r.lastOkAt ?? r.lastRunAt ?? r.createdAt;
    const quiet = minutesOf(now.getTime() - since.getTime());
    if (quiet >= QUIET_MINUTES && quiet > worst) worst = quiet;
  }
  return worst < 0 ? null : { minutes: worst };
}

/** Sent messages whose delivery to the phone gave up (Messages review 1.3): each shows "Not delivered" with a Retry; the count is said once at the top of Messages. */
export async function failedMessageCount(workspaceId = currentWorkspaceId()): Promise<number> {
  return prisma.bridgeOutbox.count({ where: { workspaceId, kind: "message", status: "failed" } });
}

/** Phone messages no desk driver matches, left on the bridge (Q9, Chris 2026-12-09), as the last inbound pull counted them: for Data health. */
export async function unmatchedMessageCount(workspaceId = currentWorkspaceId()): Promise<number> {
  const c = await prisma.syncCursor.findUnique({ where: { workspaceId_provider_stream: { workspaceId, provider: BRIDGE_PROVIDER, stream: MESSAGE_STREAMS.toDesk } }, select: { cursor: true } });
  try {
    const v = JSON.parse(c?.cursor ?? "{}") as { unmatched?: unknown };
    return Array.isArray(v.unmatched) ? v.unmatched.length : 0;
  } catch {
    return 0;
  }
}

/**
 * The bridge cron finished a run for this fleet (Messages review 1.4). This stream says the schedule is calling the link, so the run counts as worked even when a step failed: the step's
 * own stream says that, and the failed steps are noted here as its last error.
 */
export async function markCronRun(workspaceId: string, now: Date, failedSteps: number): Promise<void> {
  const lastError = failedSteps > 0 ? `${failedSteps} ${failedSteps === 1 ? "step" : "steps"} failed` : null;
  await prisma.syncCursor.upsert({
    where: { workspaceId_provider_stream: { workspaceId, provider: BRIDGE_PROVIDER, stream: MESSAGE_STREAMS.cron } },
    update: { lastRunAt: now, lastOkAt: now, lastError },
    create: { workspaceId, provider: BRIDGE_PROVIDER, stream: MESSAGE_STREAMS.cron, lastRunAt: now, lastOkAt: now, lastError }
  });
}
