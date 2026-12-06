import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { OPEN_LOAD_STATUSES } from "@/server/tl/queries";
import { currentWorkspaceId } from "@/server/tl/workspace";

/** How long a delivered outbox row is kept (Chris, 2026-12-05, DQ review m4). */
export const OUTBOX_KEEP_DAYS = 30;
/** The most rows one run removes, so the step stays short on a fleet that has never been purged; the rest go on the next runs. */
export const OUTBOX_PURGE_BATCH = 5_000;

/**
 * Removes the outbox rows that were delivered more than OUTBOX_KEEP_DAYS ago: at a big fleet the queue grows by about 150,000 rows a year and nothing reads a delivered one for long.
 * Kept, whatever their age:
 * - every row not delivered (pending, or failed: a give-up is what the desk shows and retries);
 * - the cancel of a load still open, which the Dispatch queue reads to say whether the recall reached the driver's phone (assignment-events.ts recalledLoads);
 * - the row of a message the phone has not yet confirmed, which the thread reads to say "Sending" (messages.ts).
 * A row delivered before done_at was written counts from when it was made.
 */
export async function purgeDeliveredOutbox(opts: { workspaceId?: string; now?: Date; batch?: number } = {}): Promise<{ removed: number }> {
  const workspaceId = opts.workspaceId ?? currentWorkspaceId();
  const cutoff = new Date((opts.now ?? new Date()).getTime() - OUTBOX_KEEP_DAYS * 86_400_000);
  const removed = await prisma.$executeRaw`
    DELETE FROM "bridge_outbox" WHERE "id" IN (
      SELECT o."id" FROM "bridge_outbox" o
      WHERE o."workspace_id" = ${workspaceId}
        AND o."status" = 'done'
        AND COALESCE(o."done_at", o."created_at") < ${cutoff}
        AND NOT (o."kind" = 'cancel' AND EXISTS (
          SELECT 1 FROM "loads" l WHERE l."id" = o."load_id" AND l."deleted_at" IS NULL AND l."status" IN (${Prisma.join(OPEN_LOAD_STATUSES)})
        ))
        AND NOT (o."kind" = 'message' AND EXISTS (
          SELECT 1 FROM "messages" m WHERE m."id" = o."message_id" AND m."delivered_at" IS NULL
        ))
      LIMIT ${opts.batch ?? OUTBOX_PURGE_BATCH}
    )`;
  return { removed };
}
