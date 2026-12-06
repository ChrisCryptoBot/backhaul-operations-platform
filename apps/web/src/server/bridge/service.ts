import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { driverIsContractor, driverSummaryFor, DispatchError, recordDriverResponse } from "@/server/tl/dispatch";
import { completeTrip, startTrip } from "@/server/tl/execution";
import { recordAudit } from "@/server/tl/audit";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { num } from "@/server/tl/convert";
import { workspaceTimezone } from "@/server/tl/zone";
import { toCentralLocal } from "@/lib/zoned";
import { assertDriverSafe } from "@/server/tl/projector";
import { loadSecrets } from "@/lib/secret-text";
export { bridgeServerReady, driverMode, enqueueBridge, enqueueForLoad, type OutboxKind } from "./outbox";
import { BridgeTransportError, type BridgeTransport } from "./transport";
import { deliverDriverMessage } from "./messages";
export { enqueueMessage, pullDriverMessages, purgeDriverMessages, type MessagePullResult } from "./messages";
export { mirrorDriverStatus } from "./status";
import { BRIDGE_ENV, FAILURE_TEXT, MAX_ATTEMPTS, closeDispatchRow, interpretRow, newDispatchRow, nextAttemptAt, parseDriverResponse, phoneCompletionValues, podStopFor, replacementFor, updateDispatchRow, wholeOf, type BridgeRow, type DriverAnswer, type FailureWord } from "./core";
import { checkAttachment } from "@/lib/attachments";
import { attachmentPathAllowed, fileNameOf } from "@/lib/driver-messages";
import { addLoadDocument } from "@/server/tl/documents";

const failureOf = (e: unknown): FailureWord => {
  if (e instanceof BridgeTransportError) return e.code === "unreachable" ? "unreachable" : "rejected";
  if (e instanceof DispatchError) return e.code === "not_ready" ? "unsafe" : "rejected";
  return "rejected";
};

export type FlushResult = { delivered: number; failed: number; retrying: number; skipped: number };

/** How long a run holds the rows it claimed. Longer than one delivery takes; a run that dies frees them when it runs out. */
export const OUTBOX_LEASE_MS = 2 * 60_000;

/**
 * Deliver what is waiting, oldest first: rebuild the driver's summary from the load as it is now, check it once more for anything a driver must not see, and write it with a version-checked
 * update. A failure is kept as a word and tried again later (1, 5, 15, 60 minutes, then daily); after five the load says it was not delivered. Never throws for a delivery problem.
 * Rows are claimed with FOR UPDATE SKIP LOCKED and a short lease (G10, as webhook deliveries are), and an outcome is written only while this run still holds the lease, so two runs at once
 * (two cron ticks, a Retry pressed during one) never deliver the same row twice.
 */
export async function flushBridgeOutbox(transport: BridgeTransport, opts: { workspaceId?: string; now?: Date; limit?: number } = {}): Promise<FlushResult> {
  const workspaceId = opts.workspaceId ?? currentWorkspaceId();
  const now = opts.now ?? new Date();
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { bridgeOrgId: true } });
  const out: FlushResult = { delivered: 0, failed: 0, retrying: 0, skipped: 0 };
  if (!ws?.bridgeOrgId) return out;
  const orgId = ws.bridgeOrgId;
  const lease = new Date(now.getTime() + OUTBOX_LEASE_MS);
  const claimed = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    UPDATE "bridge_outbox" o SET "lease_until" = ${lease}
    WHERE o."id" IN (
      SELECT x."id" FROM "bridge_outbox" x
      WHERE x."workspace_id" = ${workspaceId} AND x."status" = 'pending' AND x."next_attempt_at" <= ${now}
        AND (x."lease_until" IS NULL OR x."lease_until" < ${now})
      ORDER BY x."created_at", x."id"
      LIMIT ${opts.limit ?? 50}
      FOR UPDATE OF x SKIP LOCKED)
    RETURNING o."id"`);
  if (claimed.length === 0) return out;
  const due = await prisma.bridgeOutbox.findMany({ where: { id: { in: claimed.map((c) => c.id) } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  for (const item of due) {
    const held = { id: item.id, leaseUntil: lease };
    if (item.kind === "message") {
      // Phase 2 step 3: a desk message for the driver's phone. Same lease, same retry words; success stamps the desk message delivered.
      try {
        const sent = await deliverDriverMessage(transport, orgId, workspaceId, item);
        const wrote = await prisma.$transaction(async (tx) => {
          const w = await tx.bridgeOutbox.updateMany({ where: held, data: { status: "done", doneAt: now, lastError: null, leaseUntil: null } });
          if (w.count !== 1) return false;
          if (sent) await tx.message.updateMany({ where: { id: sent.messageId, deliveredAt: null }, data: { deliveredAt: now } });
          return true;
        });
        if (wrote) {
          if (sent) out.delivered += 1;
          else out.skipped += 1;
        }
      } catch (e) {
        const word = failureOf(e);
        const attempts = item.attempts + 1;
        const giveUp = attempts >= MAX_ATTEMPTS;
        const w = await prisma.bridgeOutbox.updateMany({ where: held, data: { attempts, status: giveUp ? "failed" : "pending", lastError: word, nextAttemptAt: nextAttemptAt(now, attempts), leaseUntil: null } });
        if (w.count === 1) {
          if (giveUp) out.failed += 1;
          else out.retrying += 1;
        }
      }
      continue;
    }
    const loadId = item.loadId;
    if (!loadId) {
      // A load kind without a load cannot be delivered; close it rather than retry forever.
      const w = await prisma.bridgeOutbox.updateMany({ where: held, data: { status: "failed", lastError: "rejected", leaseUntil: null } });
      if (w.count === 1) out.failed += 1;
      continue;
    }
    // Only an offer to the driver who holds the load now says anything about their link: a close for the driver who had it before is that driver's, never the new one's (DQ review B0).
    const forHolder = item.kind === "dispatch" || item.kind === "update";
    const holder = { loadId, driver: { phoneUserId: item.phoneUserId } };
    try {
      const done = await deliver(transport, orgId, workspaceId, { ...item, loadId }, now);
      if (!done) {
        const w = await prisma.bridgeOutbox.updateMany({ where: held, data: { status: "done", doneAt: now, lastError: null, leaseUntil: null } });
        if (w.count === 1) out.skipped += 1;
        continue;
      }
      const wrote = await prisma.$transaction(async (tx) => {
        const w = await tx.bridgeOutbox.updateMany({ where: held, data: { status: "done", doneAt: now, lastError: null, leaseUntil: null } });
        // The lease ran out and another run took the row: that run writes the outcome.
        if (w.count !== 1) return false;
        if (forHolder) await tx.assignment.updateMany({ where: holder, data: { bridgeDispatchId: done.rowId, bridgeSyncedAt: now, bridgeError: null } });
        return true;
      });
      if (wrote) out.delivered += 1;
    } catch (e) {
      const word = failureOf(e);
      const attempts = item.attempts + 1;
      const giveUp = attempts >= MAX_ATTEMPTS || word === "unsafe";
      const wrote = await prisma.$transaction(async (tx) => {
        const w = await tx.bridgeOutbox.updateMany({ where: held, data: { attempts, status: giveUp ? "failed" : "pending", lastError: word, nextAttemptAt: nextAttemptAt(now, attempts), leaseUntil: null } });
        if (w.count !== 1) return false;
        if (forHolder) await tx.assignment.updateMany({ where: holder, data: { bridgeError: giveUp ? word : null } });
        else if (giveUp) {
          // The driver who had the load was never told it is off them: say so by their name, so someone calls them.
          const [was, load] = await Promise.all([
            tx.driver.findFirst({ where: { workspaceId, phoneUserId: item.phoneUserId }, select: { name: true } }),
            tx.load.findFirst({ where: { id: loadId, workspaceId }, select: { loadNumber: true } })
          ]);
          const who = was?.name ?? "The driver who had it";
          await recordAudit({ entity: "assignment", action: "driver_link_flag", loadId, loadNumber: load?.loadNumber ?? null, summary: `Could not tell ${who}'s phone the load is off them: ${FAILURE_TEXT[word]} Call them.`, at: now, workspaceId, actor: ACTOR }, tx);
        }
        return true;
      });
      if (!wrote) continue;
      if (giveUp) out.failed += 1;
      else out.retrying += 1;
    }
  }
  return out;
}

/** Put one waiting item on the phone's table. Returns the bridge row id, or null when there is nothing left to send (the load or the assignment is gone). */
async function deliver(transport: BridgeTransport, orgId: string, workspaceId: string, item: { kind: string; loadId: string; phoneUserId: string; dispatchId: string | null }, now: Date): Promise<{ rowId: string } | null> {
  void now;
  const a = await prisma.assignment.findFirst({ where: { loadId: item.loadId, load: { workspaceId, deletedAt: null } }, select: { assignmentVersion: true, status: true, bridgeDispatchId: true, driverId: true, driver: { select: { phoneUserId: true } } } });
  if (item.kind === "reassign_old" || item.kind === "cancel") {
    const existing = await transport.findOpenRow(orgId, item.loadId, item.phoneUserId);
    if (!existing) return null;
    // G10: a reassigned row says which row replaced it, when the new driver's row is already there (otherwise the new row's insert fills it in).
    const replacedBy = item.kind === "reassign_old" ? replacementFor(existing, await transport.rowsForLoad(orgId, item.loadId)) : null;
    const closed = await transport.patch(existing.id, existing.assignment_version, closeDispatchRow(item.kind === "cancel" ? "cancelled" : "reassigned", existing.assignment_version + 1, replacedBy));
    if (!closed) throw new BridgeTransportError("rejected", "The driver link refused the request.");
    return { rowId: closed.id };
  }
  // dispatch or update: only while the driver on the desk is still the one this was queued for (a later reassign has its own item). An update also reaches the phone after the desk
  // entered the delivery for the driver (tl/execution.ts), so the phone hears of it.
  const onThePhone = item.kind === "update" ? ["dispatched", "accepted", "in_progress", "completed"] : ["dispatched", "accepted", "in_progress"];
  if (!a || a.driver.phoneUserId !== item.phoneUserId || !onThePhone.includes(a.status)) return null;
  const summary = await driverSummaryFor(item.loadId, workspaceId);
  const load = await prisma.load.findFirst({ where: { id: item.loadId, workspaceId }, select: { quotedRevenue: true, actualRevenue: true, fuelSurcharge: true, tonuRevenue: true, layoverPay: true, invoicedAmount: true } });
  // Checked again at the door, with the link looked up again: contractor money goes only to a contractor's phone (finalization plan F2).
  assertDriverSafe(summary, { numbers: loadSecrets(load) }, { contractor: summary.contractor !== undefined && (await driverIsContractor(a.driverId, workspaceId)) });
  const existing = await transport.findOpenRow(orgId, item.loadId, item.phoneUserId);
  if (!existing) {
    const row = await transport.insert(newDispatchRow({ orgId, phoneUserId: item.phoneUserId, loadId: item.loadId, summary, assignmentVersion: a.assignmentVersion }));
    await markReplaced(transport, orgId, item.loadId, row);
    return { rowId: row.id };
  }
  // A re-offer (the desk's version moved past the row's) clears the driver's answer so they answer again; a plain update leaves it.
  const reoffer = item.kind === "dispatch" && a.assignmentVersion > existing.assignment_version;
  const patched = await transport.patch(existing.id, existing.assignment_version, updateDispatchRow({ summary, assignmentVersion: Math.max(a.assignmentVersion, existing.assignment_version + 1), reoffer }));
  if (!patched) {
    // The row moved under us (another dispatcher): read it again once and try on the fresh version.
    const fresh = await transport.findOpenRow(orgId, item.loadId, item.phoneUserId);
    if (!fresh) throw new BridgeTransportError("rejected", "The driver link refused the request.");
    const second = await transport.patch(fresh.id, fresh.assignment_version, updateDispatchRow({ summary, assignmentVersion: fresh.assignment_version + 1, reoffer }));
    if (!second) throw new BridgeTransportError("rejected", "The driver link refused the request.");
    return { rowId: second.id };
  }
  return { rowId: patched.id };
}

/**
 * G10: a row closed as reassigned before the new driver's row existed gets the new row's id now (replaced_by_dispatch_id). Best effort and version-checked: a row someone else moved is left
 * as it is, and a failure never fails the delivery it follows.
 */
async function markReplaced(transport: BridgeTransport, orgId: string, loadId: string, row: { id: string; assigned_driver_id: string }): Promise<void> {
  try {
    const rows = await transport.rowsForLoad(orgId, loadId);
    for (const r of rows) {
      if (r.status !== "reassigned" || r.replaced_by_dispatch_id || r.assigned_driver_id === row.assigned_driver_id) continue;
      await transport.patch(r.id, r.assignment_version, { replaced_by_dispatch_id: row.id, updated_by: "desk" });
    }
  } catch {
    /* the closed row stays without its pointer; nothing the phone relies on */
  }
}

/** `waiting`: a delivery left for the next run because its photos could not be fetched. `filed`: proof of delivery photos kept as load documents. */
export type PullResult = { read: number; applied: number; flagged: number; ignored: number; waiting: number; filed: number; cursor: number };

const ACTOR = "Driver's phone";

type PodFile = { stopSeq: number | null; file: Extract<ReturnType<typeof checkAttachment>, { ok: true }> };

/**
 * Fetch a delivery's proof photos from the driver's folder (sync plan Step 2). Only a path inside this driver's own folder for this fleet is fetched; anything else, a file that is
 * gone, or one that fails the desk's file check is counted, never kept. `unreachable`: the link did not answer, so the caller leaves the row for the next run.
 */
async function fetchPods(transport: BridgeTransport, orgId: string, driverSub: string, answer: DriverAnswer): Promise<{ files: PodFile[]; refused: number } | "unreachable"> {
  const files: PodFile[] = [];
  let refused = 0;
  for (const ref of answer.podRefs) {
    if (!attachmentPathAllowed(orgId, driverSub, ref.path)) {
      refused += 1;
      continue;
    }
    let data: Uint8Array | null;
    try {
      data = await transport.downloadDriverFile(ref.path);
    } catch (e) {
      if ((e as { code?: string }).code === "unreachable") return "unreachable";
      refused += 1;
      continue;
    }
    const c = data ? checkAttachment(fileNameOf(ref.path), "image/jpeg", data) : null;
    if (c && c.ok) files.push({ stopSeq: ref.stopSeq, file: c });
    else refused += 1;
  }
  return { files, refused };
}

/**
 * Read what the phones have written since the last pull and apply it to the desk in order. At least once and idempotent: a row already applied (its execution version is not above the one
 * the desk has) is skipped, and the cursor moves only after the whole batch is through. A row the desk cannot apply is recorded as an alert, never forced.
 */
export async function pullBridgeResponses(transport: BridgeTransport, opts: { workspaceId?: string; now?: Date; limit?: number } = {}): Promise<PullResult> {
  const workspaceId = opts.workspaceId ?? currentWorkspaceId();
  const now = opts.now ?? new Date();
  const ws = await prisma.workspace.findUnique({ where: { id: workspaceId }, select: { bridgeOrgId: true, bridgeCursor: true } });
  const res: PullResult = { read: 0, applied: 0, flagged: 0, ignored: 0, waiting: 0, filed: 0, cursor: wholeOf(ws?.bridgeCursor) };
  if (!ws?.bridgeOrgId) return res;
  const orgId = ws.bridgeOrgId;
  // A time the phone reports is placed on the carrier's own clock when it is put into the desk's trip form.
  const tz = await workspaceTimezone(workspaceId);
  const rows = await transport.changedSince(orgId, wholeOf(ws.bridgeCursor), opts.limit ?? 200);
  res.read = rows.length;
  // The last row read through. A delivery whose photos could not be fetched (the link did not answer) stops the run before it, so the next run takes it with its files.
  let through = wholeOf(ws.bridgeCursor);
  // An error that is not the desk refusing a step (a database hiccup): the run stops there with the cursor before the row, and the error is raised once the cursor is saved (DQ review m3).
  let failure: unknown = null;
  for (const row of rows) {
    let out: RowOutcome;
    try {
      out = await pullRow(transport, row, orgId, workspaceId, now, tz);
    } catch (e) {
      failure = e;
      break;
    }
    // A delivery whose photos could not be fetched (the link did not answer) stops the run before it, so the next run takes it with its files.
    if (out.kind === "waiting") {
      res.waiting += 1;
      break;
    }
    res[out.kind] += 1;
    res.filed += out.filed;
    through = Math.max(through, wholeOf(row.sync_seq));
  }
  const was = wholeOf(ws.bridgeCursor);
  if (through > was) await prisma.workspace.update({ where: { id: workspaceId }, data: { bridgeCursor: BigInt(through) } });
  res.cursor = Math.max(through, was);
  if (failure) throw failure;
  return res;
}

type RowOutcome = { kind: "applied" | "flagged" | "ignored" | "waiting"; filed: number };
const IGNORED: RowOutcome = { kind: "ignored", filed: 0 };

/** One row the phone moved, applied to the desk. A step the desk's own rules refuse is flagged and passed; any other error is thrown, and the caller stops before this row (DQ review m3). */
async function pullRow(transport: BridgeTransport, row: BridgeRow, orgId: string, workspaceId: string, now: Date, tz: string): Promise<RowOutcome> {
  if (row.kind !== "dispatch" || !row.source_load_id) return IGNORED;
  const a = await prisma.assignment.findFirst({ where: { loadId: row.source_load_id, load: { workspaceId, deletedAt: null } }, include: { driver: { select: { name: true, phoneUserId: true } }, load: { select: { id: true, loadNumber: true } } } });
  // Only the load's current offer is read against the assignment. Any other row (the driver who had it before, a row the desk closed, a load recalled, cancelled or deleted) goes to the
  // old-row rule, and never moves the current assignment's version (DQ review B0, M1).
  if (!a || !isCurrentRow(row, a)) return (await oldRowAnswer(row, orgId, workspaceId, now)) ? { kind: "flagged", filed: 0 } : IGNORED;
  const it = interpretRow({ row, orgId, phoneUserId: a.driver.phoneUserId, deskStatus: a.status, seenExecutionVersion: a.bridgeExecutionVersion });
  if (it.kind === "ignore") return IGNORED;
  if (it.kind === "flag") {
    await prisma.$transaction(async (tx) => {
      await tx.assignment.update({ where: { loadId: a.loadId }, data: { bridgeExecutionVersion: row.execution_version } });
      await recordAudit({ entity: "assignment", action: "driver_link_flag", loadId: a.load.id, loadNumber: a.load.loadNumber, summary: it.why, at: now, workspaceId, actor: ACTOR }, tx);
    });
    return { kind: "flagged", filed: 0 };
  }
  const answer = parseDriverResponse(row.driver_response, orgId)!;
  const pods = it.steps.includes("completed") && answer.podRefs.length > 0 ? await fetchPods(transport, orgId, row.assigned_driver_id, answer) : { files: [], refused: 0 };
  if (pods === "unreachable") return { kind: "waiting", filed: 0 };
  let stopped: string | null = null;
  let filed = 0;
  try {
    for (const step of it.steps) {
      if (step === "accepted" || step === "declined") {
        await recordDriverResponse(a.loadId, step, now, step === "declined" ? (answer.declinedReason ?? undefined) : undefined, workspaceId, "phone");
      } else if (step === "in_progress") {
        const r = await startTrip(a.loadId, { arrivedAt: toCentralLocal(Date.parse(answer.startedAt ?? now.toISOString()), tz), waitMinutes: "", seal: "" }, now, workspaceId, "phone");
        if (!r.ok) {
          stopped = `The phone says the driver picked up, but the desk could not record the pickup: ${r.error ?? "the pickup needs its details"}. Enter it on the load.`;
          break;
        }
      } else {
        // G10: delivered on the phone is applied: the delivery time on the carrier's clock, proof received when the phone filed proof inside the fleet's or the driver's folder, and what
        // the phone reported in the note. Costs and stop times stay for the desk (the phone does not send them); a delivery the desk's rules refuse is shown, not forced.
        const deliveredLocal = toCentralLocal(Date.parse(answer.completedAt ?? now.toISOString()), tz);
        // The proof the phone sent is filed only if its files arrived; a delivery with none that came through is recorded as without proof, and says so.
        const values = phoneCompletionValues({ ...answer, podRefs: answer.podRefs.filter((ref) => pods.files.some((f) => f.stopSeq === ref.stopSeq)) }, deliveredLocal);
        const r = await completeTrip(a.loadId, values, now, workspaceId, "phone");
        if (!r.ok) {
          const why = r.error ?? Object.values(r.errors ?? {})[0] ?? "the delivery needs its details";
          stopped = `The phone says the driver delivered${answer.actualMiles != null ? ` (${answer.actualMiles} mi driven)` : ""}${answer.podRefs.length > 0 ? ` and filed ${answer.podRefs.length} proof of delivery` : ""}, but the desk could not record it: ${why}. Enter the delivery on the load.`;
          break;
        }
        const stops = await prisma.stop.findMany({ where: { loadId: a.loadId }, select: { id: true, stopSequence: true, stopType: true, stopRole: true } });
        for (const p of pods.files) {
          const doc = await addLoadDocument(a.loadId, "pod", p.file, now, workspaceId, ACTOR, podStopFor(p.stopSeq, stops));
          if (doc.ok) filed += 1;
        }
        const notFiled = pods.files.length - filed + pods.refused;
        if (notFiled > 0) stopped = `The driver's phone sent ${answer.podRefs.length} proof of delivery ${answer.podRefs.length === 1 ? "photo" : "photos"}; ${notFiled} could not be kept on the load (outside the driver's folder, gone, not a picture, or no room). Ask the driver for ${notFiled === 1 ? "it" : "them"}.`;
      }
    }
  } catch (e) {
    // The desk refused a step by its own rules: shown and passed, so one row never holds up the rest. Anything else stops the run before this row (DQ review m3).
    if (!(e instanceof DispatchError)) throw e;
    stopped = `The phone says ${answer.state.replace("_", " ")}, but the desk could not record it: ${e.message}`;
  }
  await prisma.$transaction(async (tx) => {
    await tx.assignment.update({ where: { loadId: a.loadId }, data: { bridgeExecutionVersion: row.execution_version } });
    if (stopped) await recordAudit({ entity: "assignment", action: "driver_link_flag", loadId: a.load.id, loadNumber: a.load.loadNumber, summary: stopped, at: now, workspaceId, actor: ACTOR }, tx);
  });
  return { kind: stopped ? "flagged" : "applied", filed };
}

/** The load's current offer: the holder's own phone row, the one the desk last delivered (or, before that is known, an open one). Pure. */
export function isCurrentRow(row: Pick<BridgeRow, "id" | "assigned_driver_id" | "status">, a: { bridgeDispatchId: string | null; driver: { phoneUserId: string | null } }): boolean {
  if (row.assigned_driver_id !== a.driver.phoneUserId) return false;
  return a.bridgeDispatchId != null ? a.bridgeDispatchId === row.id : row.status === "dispatched";
}

const STEP_WORDS: Record<string, string> = { accepted: "accepted it", in_progress: "picked it up", completed: "delivered it" };

/**
 * An answer on a phone row that is not the load's current offer (DQ review M1). No answer, or a no, is nothing to act on. A yes, a pickup or a delivery is fine only when the desk already
 * recorded that driver at that step on this load since it was last sent to them, each step by its own record; otherwise the driver may be rolling on a load the desk took off them, so it is
 * flagged, once per row and answer (the key is kept on the flag: closing a row or pointing it at its replacement moves its sequence without a new answer). Returns whether it flagged.
 */
async function oldRowAnswer(row: BridgeRow, orgId: string, workspaceId: string, now: Date): Promise<boolean> {
  const answer = parseDriverResponse(row.driver_response, orgId);
  if (!answer || answer.state === "declined") return false;
  const load = await prisma.load.findFirst({ where: { id: row.source_load_id!, workspaceId }, select: { id: true, loadNumber: true } });
  if (!load) return false;
  const driver = await prisma.driver.findFirst({ where: { workspaceId, phoneUserId: row.assigned_driver_id }, select: { id: true, name: true } });
  if (driver) {
    const sent = await prisma.assignmentEvent.findFirst({ where: { workspaceId, loadId: load.id, driverId: driver.id, kind: "sent" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
    const since = { gte: sent?.createdAt ?? new Date(0) };
    const events = (kind: string) => prisma.assignmentEvent.count({ where: { workspaceId, loadId: load.id, driverId: driver.id, kind, createdAt: since } });
    const audits = (action: string) => prisma.auditEvent.count({ where: { workspaceId, loadId: load.id, action, createdAt: since } });
    const known =
      answer.state === "accepted" ? (await events("accepted")) > 0 : answer.state === "in_progress" ? (await events("dropped")) > 0 || (await audits("trip_started")) > 0 : (await audits("delivered")) > 0;
    if (known) return false;
  }
  const key = { "Phone row": row.id, "Phone answer": row.execution_version };
  const seen = await prisma.auditEvent.findFirst({
    where: { workspaceId, loadId: load.id, action: "driver_link_flag", AND: [{ after: { path: ["Phone row"], equals: row.id } }, { after: { path: ["Phone answer"], equals: row.execution_version } }] },
    select: { id: true }
  });
  if (seen) return false;
  const who = driver?.name ?? "A driver";
  await recordAudit({ entity: "assignment", action: "driver_link_flag", loadId: load.id, loadNumber: load.loadNumber, summary: `${who}'s phone says they ${STEP_WORDS[answer.state]} after the desk took the load off them.`, after: key, at: now, workspaceId, actor: ACTOR });
  return true;
}

export { BRIDGE_ENV, FAILURE_TEXT };
