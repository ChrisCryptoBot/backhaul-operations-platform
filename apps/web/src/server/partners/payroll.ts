import { terminalFilter, type Terminals } from "@/lib/scope";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { recordAudit } from "@/server/tl/audit";
import { num } from "@/server/tl/convert";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { allowedFor } from "@/server/tl/scope";
import { resolvedWorkerTypes } from "@/server/tl/worker-type";
import { tinBlockText, tinBlocks } from "@/server/tl/tin-block";
import { payrollParts } from "@/lib/settlement";
import { PAYROLL_CLAIM_MS, PAYROLL_CLAIM_PREFIX, PAYROLL_UNCONFIRMED_PREFIX, isPayrollInternalRef, payrollStateOf, type PayrollState } from "@/lib/statement-pay";
import { callPartner, partnerState, providerName } from "./call";
import { applyPayrollPaid, applyPayrollRejected } from "./events";
import { checkMoneyMoving } from "./gates";

/**
 * Payroll: a finalized driver statement can be sent to the payroll company once, when its driver is set up there (a worker type and the id payroll knows them by). Sending marks
 * the statement and records one audit event for the batch. Gross pay only, as the statement is: no taxes or deductions are worked out here.
 */
export const WORKER_TYPES = [
  { key: "employee", label: "Employee" },
  { key: "contractor", label: "Contractor" }
] as const;

export type PayrollRow = {
  id: string;
  number: string;
  driverId: string;
  driverName: string;
  periodStart: Date;
  periodEnd: Date;
  total: number;
  finalizedAt: Date | null;
  workerType: string | null;
  employeeId: string | null;
  sentAt: Date | null;
  reference: string | null;
  payrollState: PayrollState;
  parts: { wages: number; reimbursements: number; other: number } | null;
  /** When the payroll company's run cleared, and how the statement was paid ("payroll" when its event said so). */
  paidAt: Date | null;
  paidMethod: string | null;
  /** When payroll refused it and why (the statement was released to be sent again). Cleared when it is sent again. */
  rejectedAt: Date | null;
  rejectReason: string | null;
  /** What keeps it from being sent now, in words, or null when it is ready. */
  notReady: string | null;
};

export const PAYROLL_PAGE = 50;
export const PAYROLL_MAX_BATCH = 200;
/** How many drivers without a payroll id the page names; the rest are counted. */
export const NOT_SET_UP_SHOWN = 8;

const ymd = (d: Date) => d.toISOString().slice(0, 10);

const readiness = (
  d: { payrollEmployeeId: string | null },
  s: { paidAt?: Date | null; payrollSentAt: Date | null; payrollReference: string | null; total?: number; wagesCents?: number; tinHeld?: string | null },
  now: Date
): string | null => {
  const state = payrollStateOf({ paidAt: s.paidAt ?? null, payrollSentAt: s.payrollSentAt, payrollReference: s.payrollReference }, now);
  if (state === "sending") return "Sending to payroll right now.";
  if (state === "unconfirmed") return "Sent without a clear answer; waiting on payroll confirmation.";
  if (state === "sent") return "Already sent.";
  if (state === "paid") return "Already marked paid (by check or transfer), so sending it to payroll would pay the driver twice.";
  if (s.total != null && s.total <= 0) return "It comes to nothing or less: the driver owes money. Carry it as an adjustment on the next statement.";
  if (s.wagesCents != null && s.wagesCents < 0) return "Wages after adjustments are below zero. Move non-wage deductions out of wage adjustments before sending to payroll.";
  if (!d.payrollEmployeeId) return "Add the driver's payroll id.";
  if (s.tinHeld) return s.tinHeld;
  return null;
};

/** Final statements, newest first, a page at a time, with whether each is ready to go. */
export async function listPayroll(opts: { page?: number; filter?: "ready" | "sent" | "all"; terminal?: Terminals; now?: Date } = {}, workspaceId = currentWorkspaceId()) {
  const page = Math.max(1, opts.page ?? 1);
  const now = opts.now ?? new Date();
  const terminalDriver = opts.terminal != null ? { terminal: terminalFilter(opts.terminal) } : {};
  const baseFinal = { workspaceId, status: "final" as const, ...(opts.terminal != null ? { driver: { terminal: terminalFilter(opts.terminal) } } : {}) };
  // Unconfirmed and stale claims stay in Sent (never Ready) until lookup or an admin resolves them.
  const unsentWhere = { payrollSentAt: null };
  const sentWhere = { payrollSentAt: { not: null } };
  const where = { ...baseFinal, ...(opts.filter === "sent" ? sentWhere : opts.filter === "ready" ? unsentWhere : {}) };
  // Ready candidates from DB; lines with wagesCents < 0 are filtered below.
  const readyWhere = {
    workspaceId,
    status: "final" as const,
    paidAt: null,
    total: { gt: 0 },
    ...unsentWhere,
    driver: { payrollEmployeeId: { not: null }, ...terminalDriver }
  };

  const [rows, total, sent, unsent, candidateReadyRows, unscopedFinal, state] = await Promise.all([
    prisma.settlement.findMany({ where, include: { driver: true, lineRows: { select: { kind: true, amount: true } } }, orderBy: [{ finalizedAt: "desc" }, { createdAt: "desc" }, { id: "asc" }], skip: (page - 1) * PAYROLL_PAGE, take: PAYROLL_PAGE }),
    prisma.settlement.count({ where }),
    prisma.settlement.count({ where: { ...baseFinal, ...sentWhere } }),
    prisma.settlement.count({ where: { ...baseFinal, ...unsentWhere } }),
    prisma.settlement.findMany({ where: readyWhere, orderBy: [{ finalizedAt: "desc" }, { createdAt: "desc" }, { id: "asc" }], take: PAYROLL_MAX_BATCH, select: { id: true, driverId: true, workerType: true, tinOverrideAt: true, lineRows: { select: { kind: true, amount: true } } } }),
    opts.terminal ? prisma.settlement.count({ where: { workspaceId, status: "final" } }) : Promise.resolve(0),
    partnerState("payroll", null, workspaceId)
  ]);
  // Held for a missing TIN at the 1099 threshold (Payroll plan Phase 3): not ready, and said why on its row.
  const held = await tinBlocks(workspaceId, [...candidateReadyRows, ...rows.filter((s) => !s.paidAt && !s.payrollSentAt)], now);
  const readyIds = candidateReadyRows
    .filter((r) => r.lineRows.length === 0 || payrollParts(r.lineRows.map((l) => ({ kind: l.kind, amount: num(l.amount) }))).wagesCents >= 0)
    .filter((r) => !held.has(r.id))
    .map((r) => r.id);
  const blockedReadyCount = candidateReadyRows.length - readyIds.length;
  const ready = Math.max(0, candidateReadyRows.length < PAYROLL_MAX_BATCH ? readyIds.length : (await prisma.settlement.count({ where: readyWhere })) - blockedReadyCount);
  // Drivers with a finalized statement waiting (not sent, not paid) and no payroll id: found here, before anyone tries to send (Payroll plan Phase 2).
  const notSetUpWhere = { workspaceId, payrollEmployeeId: null, ...terminalDriver, settlements: { some: { status: "final", paidAt: null, payrollSentAt: null } } };
  const [notSetUp, notSetUpCount] = await Promise.all([
    prisma.driver.findMany({ where: notSetUpWhere, select: { id: true, name: true }, orderBy: [{ name: "asc" }, { id: "asc" }], take: NOT_SET_UP_SHOWN }),
    prisma.driver.count({ where: notSetUpWhere })
  ]);
  // The worker type each statement was frozen as at finalize (Payroll plan Phase 2); only a statement from before that column falls back to the driver's now.
  const workerTypes = await resolvedWorkerTypes(workspaceId, rows.filter((s) => !s.workerType).map((s) => s.driverId));
  const list: PayrollRow[] = rows.map((s) => {
    const pState = payrollStateOf(s, now);
    const hasRows = s.lineRows.length > 0;
    const partsRaw = hasRows ? payrollParts(s.lineRows.map((r) => ({ kind: r.kind, amount: num(r.amount) }))) : null;
    return {
      id: s.id,
      number: s.number,
      driverId: s.driverId,
      driverName: s.driver.name,
      periodStart: s.periodStart,
      periodEnd: s.periodEnd,
      total: num(s.total),
      finalizedAt: s.finalizedAt,
      workerType: s.workerType ?? workerTypes.get(s.driverId) ?? null,
      employeeId: s.driver.payrollEmployeeId,
      sentAt: s.payrollSentAt,
      reference: isPayrollInternalRef(s.payrollReference) ? null : s.payrollReference,
      payrollState: pState,
      parts: partsRaw ? { wages: partsRaw.wagesCents / 100, reimbursements: partsRaw.reimbursementCents / 100, other: partsRaw.otherCents / 100 } : null,
      paidAt: s.paidAt,
      paidMethod: s.paidMethod,
      rejectedAt: s.payrollRejectedAt,
      rejectReason: s.payrollRejectReason,
      notReady: readiness(s.driver, { paidAt: s.paidAt, payrollSentAt: s.payrollSentAt, payrollReference: s.payrollReference, total: num(s.total), wagesCents: partsRaw?.wagesCents, tinHeld: held.has(s.id) ? tinBlockText(held.get(s.id)!) : null }, now)
    };
  });
  const hiddenByTerminal = opts.terminal ? Math.max(0, unscopedFinal - (sent + unsent)) : 0;
  return { rows: list, readyIds, hiddenByTerminal, total, page, pageSize: PAYROLL_PAGE, sent, unsent, ready, state, notSetUp: { count: notSetUpCount, drivers: notSetUp } };
}

export type SendResult = { ok: true; sent: number; reference: string; refused?: number; refusedNote?: string } | { ok: false; error: string; code?: string };

export async function sendToPayroll(statementIds: string[], now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<SendResult> {
  const ids = [...new Set(statementIds)];
  if (ids.length < 1 || ids.length > PAYROLL_MAX_BATCH) return { ok: false, error: `Pick one to ${PAYROLL_MAX_BATCH} statements.` };
  // Held to the person's terminal limit, as the payroll page is: a statement of a driver outside it reads as not there.
  const al = await allowedFor(workspaceId, allowed);
  const statements = await prisma.settlement.findMany({ where: { id: { in: ids }, workspaceId, status: "final", ...(al == null ? {} : { driver: { terminal: terminalFilter(al) } }) }, include: { driver: true, lineRows: { select: { kind: true, amount: true } } } });
  if (statements.length !== ids.length) return { ok: false, error: "A statement is not final or does not exist." };
  // Each statement in its parts (wages, receipts paid back, the rest), from its frozen rows: they must come to its total to the cent, and wages cannot be below zero.
  const partsOf = new Map<string, { wages: number; reimbursements: number; other: number }>();
  const wagesCentsOf = new Map<string, number>();
  for (const s of statements) {
    const p = payrollParts(s.lineRows.map((r) => ({ kind: r.kind, amount: num(r.amount) })));
    const totalCents = new Prisma.Decimal(num(s.total)).times(100).toDecimalPlaces(0).toNumber();
    if (s.lineRows.length === 0 || p.wagesCents + p.reimbursementCents + p.otherCents !== totalCents) return { ok: false, error: `${s.number} (${s.driver.name}): its lines do not come to its total, so it cannot be split for payroll. Check it on Data health.` };
    partsOf.set(s.id, { wages: p.wagesCents / 100, reimbursements: p.reimbursementCents / 100, other: p.otherCents / 100 });
    wagesCentsOf.set(s.id, p.wagesCents);
  }
  const held = await tinBlocks(workspaceId, statements, now);
  for (const s of statements) {
    const tinHeld = held.has(s.id) ? tinBlockText(held.get(s.id)!) : null;
    const why = readiness(s.driver, { paidAt: s.paidAt, payrollSentAt: s.payrollSentAt, payrollReference: s.payrollReference, total: num(s.total), wagesCents: wagesCentsOf.get(s.id), tinHeld }, now);
    if (why) return { ok: false, error: `${s.number} (${s.driver.name}): ${why}` };
  }
  // A live send needs the money-moving switch (counsel's sign-off on the server and the fleet's own switch), checked before anything is claimed. The simulator passes.
  const gate = await checkMoneyMoving("payroll", workspaceId);
  if (!gate.ok) return { ok: false, error: gate.error, code: gate.code };
  // Claimed BEFORE the company is called, only when payrollSentAt is null: two clicks/tabs cannot double-send, and stale/unconfirmed sends stay held until confirmed or resolved.
  const claimId = randomUUID();
  const claimRef = `${PAYROLL_CLAIM_PREFIX}${claimId}`;
  const unconfirmedRef = `${PAYROLL_UNCONFIRMED_PREFIX}${claimId}`;
  const claimed = await prisma.settlement.updateMany({
    where: { id: { in: ids }, workspaceId, status: "final", paidAt: null, payrollSentAt: null },
    data: { payrollSentAt: now, payrollReference: claimRef }
  });
  if (claimed.count !== ids.length) {
    // Some were taken by someone else in the meantime: give back the ones this call got, and say so.
    await prisma.settlement.updateMany({ where: { id: { in: ids }, workspaceId, payrollReference: claimRef }, data: { payrollSentAt: null, payrollReference: null } });
    return { ok: false, error: "A statement was just sent, or is being sent, by someone else. Reload the page." };
  }
  const release = () => prisma.settlement.updateMany({ where: { id: { in: ids }, workspaceId, payrollReference: claimRef }, data: { payrollSentAt: null, payrollReference: null } });
  const markUnconfirmed = async () => {
    await prisma.$transaction(async (tx) => {
      const moved = await tx.settlement.updateMany({ where: { id: { in: ids }, workspaceId, payrollReference: claimRef }, data: { payrollReference: unconfirmedRef, payrollCheckedAt: null } });
      if (moved.count > 0) {
        await recordAudit(
          {
            entity: "settlement",
            action: "payroll_unconfirmed",
            summary: `${moved.count} ${moved.count === 1 ? "statement" : "statements"} held without confirmation from payroll`,
            before: null,
            after: { Statements: statements.map((s) => `${s.number} (${s.driver.name})`).join(", ") },
            at: now,
            workspaceId
          },
          tx
        );
      }
    });
  };
  const sendTypes = await resolvedWorkerTypes(workspaceId, statements.filter((s) => !s.workerType).map((s) => s.driverId));
  let called;
  try {
    called = await callPartner(
      "payroll",
      null,
      {
        statements: statements.map((s) => ({
          id: s.id,
          idempotencyKey: `statement:${s.id}`,
          number: s.number,
          employeeId: s.driver.payrollEmployeeId,
          workerType: s.workerType ?? sendTypes.get(s.driverId) ?? null,
          total: num(s.total),
          periodStart: s.periodStart.toISOString().slice(0, 10),
          periodEnd: s.periodEnd.toISOString().slice(0, 10),
          parts: partsOf.get(s.id)
        }))
      },
      workspaceId
    );
  } catch {
    await markUnconfirmed();
    return { ok: false, error: "Payroll did not answer in time. Statements are held as Sent, no answer yet until payroll confirms so they cannot be paid twice.", code: "upstream_error" };
  }
  const { provider, result } = called;
  if (!result.ok) {
    if (result.code === "upstream_error") {
      await markUnconfirmed();
      return { ok: false, error: "Payroll did not answer in time. Statements are held as Sent, no answer yet until payroll confirms so they cannot be paid twice.", code: "upstream_error" };
    }
    await release();
    return { ok: false, error: result.message ?? "Payroll could not be reached.", code: result.code };
  }
  const { reference, payments } = result.data;
  const byId = new Map((payments ?? []).map((p) => [p.id, p]));
  const accepted = payments && payments.length > 0 ? statements.filter((s) => byId.get(s.id)?.status !== "rejected") : statements;
  const refused = payments && payments.length > 0 ? statements.filter((s) => byId.get(s.id)?.status === "rejected") : [];
  const reasonOf = (id: string) => (byId.get(id)?.reason ?? "").trim().slice(0, 200) || "Payroll did not accept this statement.";

  await prisma.$transaction(async (tx) => {
    if (accepted.length > 0) {
      // Sent again after a refusal: the refusal is history now (it stays in the audit log).
      await tx.settlement.updateMany({ where: { id: { in: accepted.map((s) => s.id) }, workspaceId, payrollReference: claimRef }, data: { payrollReference: reference, payrollCheckedAt: null, payrollRejectedAt: null, payrollRejectReason: null } });
      // Each statement keeps the payroll id it was actually sent under (Payroll plan Phase 2), whatever the driver's id becomes later.
      const byPayrollId = new Map<string, string[]>();
      for (const s of accepted) if (s.driver.payrollEmployeeId) byPayrollId.set(s.driver.payrollEmployeeId, [...(byPayrollId.get(s.driver.payrollEmployeeId) ?? []), s.id]);
      for (const [payrollEmployeeId, sids] of byPayrollId) await tx.settlement.updateMany({ where: { id: { in: sids }, workspaceId }, data: { payrollEmployeeId } });
      await tx.driver.updateMany({ where: { id: { in: [...new Set(accepted.map((s) => s.driverId))] }, workspaceId }, data: { payrollStatus: "sent" } });
      const total = accepted.reduce((sum, s) => sum.plus(new Prisma.Decimal(num(s.total))), new Prisma.Decimal(0)).toDecimalPlaces(2).toNumber();
      await recordAudit(
        {
          entity: "settlement",
          action: "payroll_sent",
          summary: `${accepted.length} ${accepted.length === 1 ? "statement" : "statements"} ($${total.toFixed(2)}) sent to ${providerName(provider)} (reference ${reference})`,
          before: null,
          after: { Statements: accepted.map((s) => `${s.number} (${s.driver.name})`).join(", "), Reference: reference },
          at: now,
          workspaceId
        },
        tx
      );
    }
    if (refused.length > 0) {
      for (const s of refused) {
        await tx.settlement.updateMany({
          where: { id: s.id, workspaceId, payrollReference: claimRef },
          data: { payrollSentAt: null, payrollReference: null, payrollRejectedAt: now, payrollRejectReason: reasonOf(s.id) }
        });
      }
      await tx.driver.updateMany({ where: { id: { in: [...new Set(refused.map((s) => s.driverId))] }, workspaceId }, data: { payrollStatus: "failed" } });
      const refusedSummary = refused.map((s) => `${s.number} (${s.driver.name}): ${reasonOf(s.id)}`).join("; ");
      await recordAudit(
        {
          entity: "settlement",
          action: "partner_event",
          summary: `${refused.length} ${refused.length === 1 ? "statement" : "statements"} refused at ${providerName(provider)} submit: ${refusedSummary}`,
          at: now,
          workspaceId
        },
        tx
      );
    }
  });

  if (accepted.length === 0) {
    return {
      ok: false,
      error: refused.map((s) => `${s.number} (${s.driver.name}): ${reasonOf(s.id)}`).join("; ") || `${providerName(provider)} did not accept those statements.`,
      code: "rejected"
    };
  }
  if (refused.length > 0) {
    const refusedText = refused.map((s) => `${s.number} (${s.driver.name}): ${reasonOf(s.id)}`).join("; ");
    return {
      ok: true,
      sent: accepted.length,
      reference,
      refused: refused.length,
      refusedNote: `Released ${refused.length === 1 ? "1 statement" : `${refused.length} statements`}: ${refusedText}`
    };
  }
  return { ok: true, sent: accepted.length, reference };
}

// ── The status poll (docs/MONEY_PLAN.md, Wave 4 step 5, gap 12) ─────────────────────────────────

/** A run is asked about once it has been with payroll this long without word of it clearing, and then at most this often. */
export const PAYROLL_POLL_AFTER_DAYS = 3;
export const PAYROLL_POLL_EVERY_HOURS = 12;
export const PAYROLL_POLL_MAX_RUNS = 50;
export const PAYROLL_POLL_BUDGET_MS = 60_000;
/**
 * A send held without an answer is released only when payroll says "not found" twice, the second time at least this long after the first. A company can take a while to record a submission it
 * did receive; releasing on one miss would let a person pay by hand while that run still pays the driver.
 */
export const PAYROLL_LOOKUP_RELEASE_AFTER_MS = 6 * 3_600_000;

/** Remembers the first "not found" for a held send (a partner event under a :poll: key, so it is never a Partner issue) and returns when it was first seen. */
async function firstLookupMiss(workspaceId: string, provider: string, reference: string, now: Date): Promise<Date> {
  const eventId = `${workspaceId}:poll:payroll.lookup_miss:${reference}`;
  try {
    await prisma.partnerEvent.create({ data: { workspaceId, provider, eventId, kind: "payroll.lookup_miss", outcome: "ignored", detail: "Not found at payroll; asked again before releasing.", receivedAt: now } });
    return now;
  } catch (e) {
    if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
    const prior = await prisma.partnerEvent.findUnique({ where: { provider_eventId: { provider, eventId } }, select: { receivedAt: true } });
    return prior?.receivedAt ?? now;
  }
}

export type PayrollPollResult = { runs: number; paid: number; rejected: number; pending: number; failed: number; duplicate: number };

/**
 * One poll outcome, recorded the way a webhook event is (partner_events, one row per event id, so a repeat is a "duplicate" and does nothing) and applied through the same function the webhook
 * uses. The poll's event id is its own and stable for the run (and the statement, for a refusal), so asking twice is one event; a company's webhook for the same run arrives under the
 * company's id and finds nothing left to move.
 */
async function recordPolled(i: { workspaceId: string; provider: string; eventId: string; kind: "payroll.paid" | "payroll.rejected"; now: Date; apply: () => Promise<boolean> }): Promise<"applied" | "ignored" | "duplicate"> {
  const eventKey = `${i.workspaceId}:${i.eventId}`;
  try {
    await prisma.partnerEvent.create({ data: { workspaceId: i.workspaceId, provider: i.provider, eventId: eventKey, kind: i.kind, outcome: "ignored", detail: "Found by the payroll status check.", receivedAt: i.now } });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return "duplicate";
    throw e;
  }
  const applied = await i.apply();
  await prisma.partnerEvent.update({ where: { provider_eventId: { provider: i.provider, eventId: eventKey } }, data: { outcome: applied ? "applied" : "ignored", detail: applied ? "Found by the payroll status check." : "No sent statements on that run." } });
  return applied ? "applied" : "ignored";
}

/**
 * Ask payroll about every run that was sent, has not been heard of for PAYROLL_POLL_AFTER_DAYS, and is still unpaid: paid marks it paid (on the day it cleared), a refusal releases the statement
 * and says why, exactly as the webhook would. A run still pending writes nothing but the time it was asked (no audit, no event), so the poll can run every heartbeat and ask each run at most every
 * PAYROLL_POLL_EVERY_HOURS. A company that cannot be reached is asked again at that rhythm too, never hammered. Counts only.
 */
export async function pollPayrollStatus(opts: { now?: Date; workspaceId?: string; limit?: number; budgetMs?: number } = {}): Promise<PayrollPollResult> {
  const now = opts.now ?? new Date();
  const startMs = Date.now();
  const budgetMs = opts.budgetMs ?? PAYROLL_POLL_BUDGET_MS;
  const out: PayrollPollResult = { runs: 0, paid: 0, rejected: 0, pending: 0, failed: 0, duplicate: 0 };
  const sentBefore = new Date(now.getTime() - PAYROLL_POLL_AFTER_DAYS * 86_400_000);
  const checkedBefore = new Date(now.getTime() - PAYROLL_POLL_EVERY_HOURS * 3_600_000);
  const stale = new Date(now.getTime() - PAYROLL_CLAIM_MS);
  const due = await prisma.settlement.findMany({
    where: {
      ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
      status: "final",
      paidAt: null,
      AND: [
        {
          OR: [
            {
              payrollSentAt: { lt: sentBefore },
              payrollReference: { not: null },
              NOT: [{ payrollReference: { startsWith: PAYROLL_CLAIM_PREFIX } }, { payrollReference: { startsWith: PAYROLL_UNCONFIRMED_PREFIX } }]
            },
            { payrollReference: { startsWith: PAYROLL_UNCONFIRMED_PREFIX } },
            { payrollReference: { startsWith: PAYROLL_CLAIM_PREFIX }, payrollSentAt: { lt: stale } }
          ]
        },
        { OR: [{ payrollCheckedAt: null }, { payrollCheckedAt: { lt: checkedBefore } }] }
      ]
    },
    select: { id: true, number: true, workspaceId: true, payrollReference: true, payrollSentAt: true, driver: { select: { name: true, payrollEmployeeId: true } } },
    orderBy: [{ payrollSentAt: "asc" }, { id: "asc" }],
    take: 5000
  });
  const runs = new Map<string, typeof due>();
  for (const s of due) {
    const k = `${s.workspaceId}|${s.payrollReference}`;
    const list = runs.get(k) ?? [];
    list.push(s);
    runs.set(k, list);
  }
  for (const group of [...runs.values()].slice(0, opts.limit ?? PAYROLL_POLL_MAX_RUNS)) {
    if (Date.now() - startMs >= budgetMs) break;
    const { workspaceId, payrollReference: reference } = group[0]!;
    if (!reference) continue;
    out.runs += 1;
    const ids = group.map((s) => s.id);
    const sentAt = group.reduce((m, s) => (s.payrollSentAt! < m ? s.payrollSentAt! : m), group[0]!.payrollSentAt!);
    const isLookup = isPayrollInternalRef(reference);
    let called;
    try {
      called = await callPartner(
        "payroll",
        null,
        isLookup
          ? { op: "lookup", sentAt: sentAt.toISOString(), asOf: now.toISOString(), statements: group.map((s) => ({ id: s.id, idempotencyKey: `statement:${s.id}`, employeeId: s.driver.payrollEmployeeId })) }
          : { op: "status", reference, sentAt: sentAt.toISOString(), asOf: now.toISOString(), statements: group.map((s) => ({ id: s.id, employeeId: s.driver.payrollEmployeeId })) },
        workspaceId
      );
    } catch {
      called = null;
    }
    if (!called || !called.result.ok) {
      await prisma.settlement.updateMany({ where: { id: { in: ids }, workspaceId, payrollReference: reference }, data: { payrollCheckedAt: now } });
      out.failed += 1;
      continue;
    }
    const { provider } = called;
    const answer = called.result.data;
    if (isLookup && answer.found === false) {
      const firstMiss = await firstLookupMiss(workspaceId, provider, reference, now);
      if (now.getTime() - firstMiss.getTime() < PAYROLL_LOOKUP_RELEASE_AFTER_MS) {
        // One miss is not proof: stay "Sent, no answer yet" and ask again on the next check (PAYROLL_POLL_EVERY_HOURS).
        await prisma.settlement.updateMany({ where: { id: { in: ids }, workspaceId, payrollReference: reference }, data: { payrollCheckedAt: now } });
        out.pending += 1;
        continue;
      }
      await prisma.$transaction(async (tx) => {
        const freed = await tx.settlement.updateMany({ where: { id: { in: ids }, workspaceId, payrollReference: reference, paidAt: null }, data: { payrollSentAt: null, payrollReference: null, payrollCheckedAt: now } });
        if (freed.count > 0) {
          await recordAudit(
            {
              entity: "settlement",
              action: "payroll_status_resolved",
              summary: `${freed.count} ${freed.count === 1 ? "statement" : "statements"} released after payroll said twice it never received them (first ${firstMiss.toISOString().slice(0, 16).replace("T", " ")} UTC): ${group.map((s) => `${s.number} (${s.driver.name})`).join(", ")}`,
              before: { Status: "Sent, no answer yet" },
              after: { Status: "Released to Ready", Reason: "Not found at payroll on two checks" },
              at: now,
              workspaceId
            },
            tx
          );
        }
      });
      out.rejected += 1;
      continue;
    }
    let activeRef = reference;
    if (isLookup && answer.reference) {
      activeRef = answer.reference;
      await prisma.$transaction(async (tx) => {
        const bound = await tx.settlement.updateMany({ where: { id: { in: ids }, workspaceId, payrollReference: reference, paidAt: null }, data: { payrollReference: activeRef, payrollCheckedAt: now } });
        if (bound.count > 0) {
          await recordAudit(
            {
              entity: "settlement",
              action: "payroll_status_resolved",
              summary: `Recovered payroll run ${activeRef} for ${group.map((s) => `${s.number} (${s.driver.name})`).join(", ")}`,
              before: { Status: "Sent, no answer yet" },
              after: { Status: "With payroll", Reference: activeRef },
              at: now,
              workspaceId
            },
            tx
          );
        }
      });
    } else {
      await prisma.settlement.updateMany({ where: { id: { in: ids }, workspaceId, payrollReference: reference }, data: { payrollCheckedAt: now } });
    }
    const payments = answer.payments ?? [];
    let moved = false;
    for (const p of payments.filter((x) => x.status === "rejected" && ids.includes(x.id))) {
      const r = await recordPolled({ workspaceId, provider, eventId: `poll:payroll.rejected:${activeRef}:${p.id}`, kind: "payroll.rejected", now, apply: () => applyPayrollRejected(activeRef, now, workspaceId, { statementIds: [p.id], reason: p.reason ?? null, via: "poll" }) });
      if (r === "applied") out.rejected += 1;
      else if (r === "duplicate") out.duplicate += 1;
      moved = true;
    }
    const paidIds = answer.state === "paid" ? ids.filter((id) => !payments.some((p) => p.id === id && p.status === "rejected")) : payments.filter((p) => p.status === "paid" && ids.includes(p.id)).map((p) => p.id);
    if (paidIds.length > 0) {
      const r = await recordPolled({ workspaceId, provider, eventId: `poll:payroll.paid:${activeRef}`, kind: "payroll.paid", now, apply: () => applyPayrollPaid(activeRef, now, workspaceId, { statementIds: paidIds, paidAt: answer.paidAt ?? null, via: "poll" }) });
      if (r === "applied") out.paid += 1;
      else if (r === "duplicate") out.duplicate += 1;
      moved = true;
    }
    if (!moved) out.pending += 1;
  }
  return out;
}

export type ResolvePayrollInput = {
  resolution: "released" | "cleared" | "cancelled";
  reference?: string;
  paidOn?: string;
  reason: string;
};

/**
 * Admin-only escape hatch for resolving a statement stuck as unconfirmed (`Sent, no answer yet`) or waiting on a run (`With payroll`) without dropping duplicate-payment guards.
 */
export async function resolvePayrollStatus(
  id: string,
  input: ResolvePayrollInput,
  now = new Date(),
  workspaceId = currentWorkspaceId(),
  allowed?: Terminals
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const reason = (input.reason ?? "").trim().slice(0, 200);
  if (reason.length < 3) return { ok: false, error: "Say why this payroll status is being resolved." };
  if (input.resolution !== "released" && input.resolution !== "cleared" && input.resolution !== "cancelled") {
    return { ok: false, error: "Choose how to resolve this statement." };
  }
  const al = await allowedFor(workspaceId, allowed);
  const s = await prisma.settlement.findFirst({ where: { id, workspaceId, ...(al == null ? {} : { driver: { terminal: terminalFilter(al) } }) }, include: { driver: true } });
  if (!s) return { ok: false, error: "That statement does not exist." };
  if (s.status !== "final") return { ok: false, error: "Only a finalized statement has a payroll status." };
  const pState = payrollStateOf(s, now);
  if (pState !== "unconfirmed" && pState !== "sent") return { ok: false, error: "This statement is not waiting on payroll." };

  const beforeLabel = pState === "unconfirmed" ? "Sent, no answer yet" : "With payroll";
  const beforeRef = isPayrollInternalRef(s.payrollReference) ? null : s.payrollReference;

  if (input.resolution === "cleared") {
    const paidOn = (input.paidOn ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) return { ok: false, error: "Pick the day payroll paid it." };
    if (paidOn > ymd(new Date(now.getTime() + 24 * 3_600_000))) return { ok: false, error: "That day has not come yet." };
    const cleanRef = (input.reference ?? "").trim().slice(0, 80) || beforeRef;
    if (cleanRef && isPayrollInternalRef(cleanRef)) return { ok: false, error: "Enter the payroll run reference or leave it blank." };
    const paidAt = new Date(`${paidOn}T17:00:00Z`);
    const ok = await prisma.$transaction(async (tx) => {
      const updated = await tx.settlement.updateMany({
        where: { id, workspaceId, status: "final", paidAt: null, payrollSentAt: s.payrollSentAt, payrollReference: s.payrollReference },
        data: { paidAt, paidMethod: "payroll", payrollReference: cleanRef, payrollCheckedAt: now }
      });
      if (updated.count !== 1) return false;
      await recordAudit(
        {
          entity: "settlement",
          action: "payroll_status_resolved",
          summary: `${s.number} (${s.driver.name}) marked paid by payroll (${paidOn}${cleanRef ? `, run ${cleanRef}` : ""}): ${reason}`,
          before: { Status: beforeLabel, Reference: beforeRef },
          after: { Status: "Paid by payroll", Paid: paidOn, Reference: cleanRef, Reason: reason },
          at: now,
          workspaceId
        },
        tx
      );
      return true;
    });
    return ok ? { ok: true, id } : { ok: false, error: `${s.number} changed while you were working. Reload it.` };
  }

  const nextLabel = input.resolution === "cancelled" ? "Payroll cancelled (released)" : "Released";
  const ok = await prisma.$transaction(async (tx) => {
    const updated = await tx.settlement.updateMany({
      where: { id, workspaceId, status: "final", paidAt: null, payrollSentAt: s.payrollSentAt, payrollReference: s.payrollReference },
      data: { payrollSentAt: null, payrollReference: null, payrollCheckedAt: null }
    });
    if (updated.count !== 1) return false;
    await recordAudit(
      {
        entity: "settlement",
        action: "payroll_status_resolved",
        summary: `${s.number} (${s.driver.name}) ${input.resolution === "cancelled" ? "payroll run cancelled" : "released"} back to Ready/unpaid: ${reason}`,
        before: { Status: beforeLabel, Reference: beforeRef },
        after: { Status: nextLabel, Reason: reason },
        at: now,
        workspaceId
      },
      tx
    );
    return true;
  });
  return ok ? { ok: true, id } : { ok: false, error: `${s.number} changed while you were working. Reload it.` };
}

export { partnerState };
