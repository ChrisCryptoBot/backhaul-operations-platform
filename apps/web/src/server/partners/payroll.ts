import { emitStatement } from "@/server/webhooks/emit";
import { statementsWithOpenQuestions } from "@/server/tl/statement-questions";
import { terminalFilter, type Terminals, terminalIs } from "@/lib/scope";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { toCsv } from "@/lib/csv";
import { recordAudit } from "@/server/tl/audit";
import { num } from "@/server/tl/convert";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { allowedFor } from "@/server/tl/scope";
import { resolvedWorkerTypes } from "@/server/tl/worker-type";
import { workspaceTimezone } from "@/server/tl/zone";
import { toCentralLocal } from "@/lib/zoned";
import { resolveProvider } from "@/truelane/partners/contract";
import { keyMode } from "./adapters/sandbox";
import { workspaceReader } from "./credentials";
import { tinBlockText, tinBlocks } from "@/server/tl/tin-block";
import { payrollParts } from "@/lib/settlement";
import { LATE_DAYS, nonCashLabel, NO_WORD_DAYS, PAYROLL_CLAIM_MS, PAYROLL_CLAIM_PREFIX, PAYROLL_UNCONFIRMED_PREFIX, daysWithPayroll, isPayrollInternalRef, payrollStateOf, unpaidAge, type AgeTone, type PayrollState } from "@/lib/statement-pay";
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
  /** A check number or transfer reference it was marked paid with outside payroll (settlements plan 5.4). */
  paidReference: string | null;
  /** The driver asked about a line and nobody has answered yet (settlements plan Phase 6): a caution, never a hold. */
  questionOpen: boolean;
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
  /** Payroll plan Phase 4 (Q6): whole days unpaid since finalized, and whether that is late (W-2 at 7, contractor amber at 10 and late at 14); null once sent or paid. */
  age: { days: number; tone: AgeTone } | null;
  /** Whole days with payroll and no word (sent, or sent with no answer), and whether that is past NO_WORD_DAYS. */
  withPayrollDays: number | null;
  noWord: boolean;
};

export type PayrollFilter = "ready" | "sent" | "paid" | "all";
export type PayrollQuery = { page?: number; filter?: PayrollFilter; terminal?: Terminals; now?: Date; q?: string; worker?: "employee" | "contractor" | null; from?: string | null; to?: string | null };

export const PAYROLL_PAGE = 50;
export const PAYROLL_MAX_BATCH = 200;
/** How many drivers without a payroll id the page names; the rest are counted. */
export const NOT_SET_UP_SHOWN = 8;

const ymd = (d: Date) => d.toISOString().slice(0, 10);

const readiness = (
  d: { payrollEmployeeId: string | null },
  s: { paidAt?: Date | null; paidMethod?: string | null; workerType?: string | null; payrollSentAt: Date | null; payrollReference: string | null; total?: number; wagesCents?: number; tinHeld?: string | null },
  now: Date
): string | null => {
  const state = payrollStateOf({ paidAt: s.paidAt ?? null, payrollSentAt: s.payrollSentAt, payrollReference: s.payrollReference }, now);
  if (state === "sending") return "Sending to payroll right now.";
  if (state === "unconfirmed") return "Sent without a clear answer; waiting on payroll confirmation.";
  if (state === "sent") return "Already sent.";
  if (state === "paid" && nonCashLabel(s.paidMethod)) return `${nonCashLabel(s.paidMethod)} when it was finalized, so there is nothing to send.`;
  if (state === "paid") return "Already marked paid (by check or transfer), so sending it to payroll would pay the driver twice.";
  if (s.total != null && s.total <= 0) return s.workerType === "contractor" ? "It comes to nothing or less, so there is nothing to send. Void it and finalize it again: it is then settled, and any shortfall carried forward." : "It comes to nothing or less, so there is nothing to send. Void it and correct it.";
  if (s.wagesCents != null && s.wagesCents < 0) return "Wages after adjustments are below zero. Move non-wage deductions out of wage adjustments before sending to payroll.";
  if (!d.payrollEmployeeId) return "Add the driver's payroll id.";
  if (s.tinHeld) return s.tinHeld;
  return null;
};

/** Final statements, newest first, a page at a time, with whether each is ready to go. */
export async function listPayroll(opts: PayrollQuery = {}, workspaceId = currentWorkspaceId()) {
  const page = Math.max(1, opts.page ?? 1);
  const now = opts.now ?? new Date();
  const terminalDriver = terminalIs(opts.terminal ?? null);
  const baseFinal = { workspaceId, status: "final" as const, ...(opts.terminal != null ? { driver: terminalIs(opts.terminal) } : {}) };
  // Unconfirmed and stale claims stay in Sent (never Ready) until lookup or an admin resolves them. Not sent leaves out what was paid outside payroll (Phase 4, P-11):
  // those have their own tab, so a real "driver not set up" is never buried under every check ever written.
  const unsentWhere = { payrollSentAt: null, paidAt: null };
  const paidOutsideWhere = { payrollSentAt: null, paidAt: { not: null } };
  const sentWhere = { payrollSentAt: { not: null } };
  // The table's own search and filters (Phase 4, P-32), on the server so a statement on page 3 is found: number or driver, worker type frozen on it, period.
  const q = (opts.q ?? "").trim().slice(0, 80);
  const day = (v: string | null | undefined) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00Z`) : null);
  const from = day(opts.from);
  const to = day(opts.to);
  const narrow: Prisma.SettlementWhereInput[] = [
    ...(q ? [{ OR: [{ number: { contains: q, mode: "insensitive" as const } }, { driver: { name: { contains: q, mode: "insensitive" as const } } }] }] : []),
    ...(opts.worker ? [{ workerType: opts.worker }] : []),
    ...(from ? [{ periodEnd: { gte: from } }] : []),
    ...(to ? [{ periodStart: { lte: to } }] : [])
  ];
  const tab = opts.filter === "sent" ? sentWhere : opts.filter === "ready" ? unsentWhere : opts.filter === "paid" ? paidOutsideWhere : {};
  const where: Prisma.SettlementWhereInput = { ...baseFinal, ...tab, ...(narrow.length > 0 ? { AND: narrow } : {}) };
  // Ready candidates from DB; lines with wagesCents < 0 are filtered below.
  const readyWhere = {
    workspaceId,
    status: "final" as const,
    total: { gt: 0 },
    ...unsentWhere,
    driver: { payrollEmployeeId: { not: null }, ...terminalDriver }
  };

  const lateCut = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const [rows, total, sent, unsent, candidateReadyRows, unscopedFinal, state, paidOutside, lateEmployees, lateContractors, oldestUnpaid, oldestPapers, stuck, conn] = await Promise.all([
    prisma.settlement.findMany({ where, include: { driver: true, lineRows: { select: { kind: true, amount: true, adjustmentType: true } } }, orderBy: [{ finalizedAt: "desc" }, { createdAt: "desc" }, { id: "asc" }], skip: (page - 1) * PAYROLL_PAGE, take: PAYROLL_PAGE }),
    prisma.settlement.count({ where }),
    prisma.settlement.count({ where: { ...baseFinal, ...sentWhere } }),
    prisma.settlement.count({ where: { ...baseFinal, ...unsentWhere } }),
    prisma.settlement.findMany({ where: readyWhere, orderBy: [{ finalizedAt: "desc" }, { createdAt: "desc" }, { id: "asc" }], take: PAYROLL_MAX_BATCH, select: { id: true, driverId: true, workerType: true, tinOverrideAt: true, payrollRejectedAt: true, driver: { select: { updatedAt: true } }, lineRows: { select: { kind: true, amount: true, adjustmentType: true } } } }),
    opts.terminal ? prisma.settlement.count({ where: { workspaceId, status: "final" } }) : Promise.resolve(0),
    partnerState("payroll", null, workspaceId),
    prisma.settlement.count({ where: { ...baseFinal, ...paidOutsideWhere } }),
    // Late (Phase 4, Q6): a company driver's statement at 7 days, a contractor's at 14, counted from when its delivery papers came in (settlements plan 4.6), else when it was finalized.
    prisma.settlement.count({ where: { ...baseFinal, ...unsentWhere, workerType: "employee", finalizedAt: { lt: lateCut(LATE_DAYS.employee) } } }),
    prisma.settlement.count({ where: { ...baseFinal, ...unsentWhere, AND: [{ OR: [{ workerType: "contractor" }, { workerType: null }] }, { OR: [{ payClockFrom: { lt: lateCut(LATE_DAYS.contractor) } }, { payClockFrom: null, finalizedAt: { lt: lateCut(LATE_DAYS.contractor) } }] }] } }),
    prisma.settlement.findFirst({ where: { ...baseFinal, ...unsentWhere, finalizedAt: { not: null } }, orderBy: [{ finalizedAt: "asc" }, { id: "asc" }], select: { finalizedAt: true } }),
    prisma.settlement.findFirst({ where: { ...baseFinal, ...unsentWhere, payClockFrom: { not: null } }, orderBy: [{ payClockFrom: "asc" }, { id: "asc" }], select: { payClockFrom: true } }),
    // With payroll and no word for longer than NO_WORD_DAYS (Phase 4, P-13): the run may be lost.
    prisma.settlement.count({ where: { ...baseFinal, ...sentWhere, paidAt: null, payrollSentAt: { lt: lateCut(NO_WORD_DAYS) } } }),
    prisma.partnerConnection.findFirst({ where: { workspaceId, capability: "payroll", status: "connected" }, select: { failures: true, lastError: true } })
  ]);
  // Held for a missing TIN at the 1099 threshold (Payroll plan Phase 3): not ready, and said why on its row.
  const held = await tinBlocks(workspaceId, [...candidateReadyRows, ...rows.filter((s) => !s.paidAt && !s.payrollSentAt)], now);
  const readyIds = candidateReadyRows
    .filter((r) => r.lineRows.length === 0 || payrollParts(r.lineRows.map((l) => ({ kind: l.kind, amount: num(l.amount), adjustmentType: l.adjustmentType }))).wagesCents >= 0)
    .filter((r) => !held.has(r.id))
    // Refused by payroll and nothing changed on the driver since (Phase 4, P-21): not in "Tick all ready". It can still be ticked on its own.
    .filter((r) => !r.payrollRejectedAt || r.driver.updatedAt.getTime() > r.payrollRejectedAt.getTime())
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
  // Settlements plan Phase 6: statements a driver asked about and nobody answered yet. Said on the row; never holds the send or the payment (Q-D).
  const asked = await statementsWithOpenQuestions(workspaceId, rows.map((s) => s.id));
  const list: PayrollRow[] = rows.map((s) => {
    const pState = payrollStateOf(s, now);
    const hasRows = s.lineRows.length > 0;
    const partsRaw = hasRows ? payrollParts(s.lineRows.map((r) => ({ kind: r.kind, amount: num(r.amount), adjustmentType: r.adjustmentType }))) : null;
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
      paidReference: s.paidReference,
      questionOpen: asked.has(s.id),
      payrollState: pState,
      parts: partsRaw ? { wages: partsRaw.wagesCents / 100, reimbursements: partsRaw.reimbursementCents / 100, other: partsRaw.otherCents / 100 } : null,
      paidAt: s.paidAt,
      paidMethod: s.paidMethod,
      rejectedAt: s.payrollRejectedAt,
      rejectReason: s.payrollRejectReason,
      age: pState === "none" ? unpaidAge(s.finalizedAt, now, s.workerType ?? workerTypes.get(s.driverId) ?? null, s.payClockFrom) : null,
      withPayrollDays: pState === "sent" || pState === "unconfirmed" ? daysWithPayroll(s.payrollSentAt, now) : null,
      noWord: (pState === "sent" || pState === "unconfirmed") && (daysWithPayroll(s.payrollSentAt, now) ?? 0) > NO_WORD_DAYS,
      notReady: readiness(s.driver, { paidAt: s.paidAt, paidMethod: s.paidMethod, workerType: s.workerType ?? workerTypes.get(s.driverId) ?? null, payrollSentAt: s.payrollSentAt, payrollReference: s.payrollReference, total: num(s.total), wagesCents: partsRaw?.wagesCents, tinHeld: held.has(s.id) ? tinBlockText(held.get(s.id)!) : null }, now)
    };
  });
  const hiddenByTerminal = opts.terminal ? Math.max(0, unscopedFinal - (sent + unsent + paidOutside)) : 0;
  return {
    rows: list,
    readyIds,
    hiddenByTerminal,
    total,
    page,
    pageSize: PAYROLL_PAGE,
    sent,
    unsent,
    paidOutside,
    ready,
    state,
    notSetUp: { count: notSetUpCount, drivers: notSetUp },
    late: lateEmployees + lateContractors,
    oldestUnpaidDays: oldestUnpaid?.finalizedAt ? unpaidAge([oldestUnpaid.finalizedAt, ...(oldestPapers?.payClockFrom ? [oldestPapers.payClockFrom] : [])].sort((a, b) => a.getTime() - b.getTime())[0]!, now, null)!.days : null,
    stuck,
    pollFailures: conn?.failures ?? 0
  };
}

export type SendResult = { ok: true; sent: number; reference: string; refused?: number; refusedNote?: string } | { ok: false; error: string; code?: string };

/** How far ahead a check date may be set (Payroll plan Phase 5): a pay run is dated this week or next, not next quarter. */
export const CHECK_DATE_MAX_DAYS = 31;

/** The check date a send carries (Phase 5): the day typed, from today to CHECK_DATE_MAX_DAYS ahead in the workspace's zone; today when none is given. Null with a reason when it is not one. */
export function checkDateOf(typed: string | null | undefined, today: string): { ok: true; day: string } | { ok: false; error: string } {
  const day = (typed ?? "").trim() || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(new Date(`${day}T00:00:00Z`).getTime())) return { ok: false, error: "Pick the check date: the day the drivers are paid." };
  if (day < today) return { ok: false, error: "The check date has passed. Pick today or a day ahead." };
  const last = new Date(new Date(`${today}T00:00:00Z`).getTime() + CHECK_DATE_MAX_DAYS * 86_400_000).toISOString().slice(0, 10);
  if (day > last) return { ok: false, error: `The check date is more than ${CHECK_DATE_MAX_DAYS} days away.` };
  return { ok: true, day };
}

export async function sendToPayroll(statementIds: string[], now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals, opts: { checkDate?: string | null } = {}): Promise<SendResult> {
  const ids = [...new Set(statementIds)];
  if (ids.length < 1 || ids.length > PAYROLL_MAX_BATCH) return { ok: false, error: `Pick one to ${PAYROLL_MAX_BATCH} statements.` };
  const today = toCentralLocal(now.getTime(), await workspaceTimezone(workspaceId)).slice(0, 10);
  const check = checkDateOf(opts.checkDate, today);
  if (!check.ok) return { ok: false, error: check.error, code: "check_date" };
  // Held to the person's terminal limit, as the payroll page is: a statement of a driver outside it reads as not there.
  const al = await allowedFor(workspaceId, allowed);
  const statements = await prisma.settlement.findMany({ where: { id: { in: ids }, workspaceId, status: "final", ...(al == null ? {} : { driver: terminalIs(al) }) }, include: { driver: true, lineRows: { select: { kind: true, amount: true, adjustmentType: true } } } });
  if (statements.length !== ids.length) return { ok: false, error: "A statement is not final or does not exist." };
  // Each statement in its parts (wages, receipts paid back, the rest), from its frozen rows: they must come to its total to the cent, and wages cannot be below zero.
  const partsOf = new Map<string, { wages: number; reimbursements: number; other: number }>();
  const wagesCentsOf = new Map<string, number>();
  for (const s of statements) {
    const p = payrollParts(s.lineRows.map((r) => ({ kind: r.kind, amount: num(r.amount), adjustmentType: r.adjustmentType })));
    const totalCents = new Prisma.Decimal(num(s.total)).times(100).toDecimalPlaces(0).toNumber();
    if (s.lineRows.length === 0 || p.wagesCents + p.reimbursementCents + p.otherCents !== totalCents) return { ok: false, error: `${s.number} (${s.driver.name}): its lines do not come to its total, so it cannot be split for payroll. Check it on Data health.` };
    partsOf.set(s.id, { wages: p.wagesCents / 100, reimbursements: p.reimbursementCents / 100, other: p.otherCents / 100 });
    wagesCentsOf.set(s.id, p.wagesCents);
  }
  const held = await tinBlocks(workspaceId, statements, now);
  for (const s of statements) {
    const tinHeld = held.has(s.id) ? tinBlockText(held.get(s.id)!) : null;
    const why = readiness(s.driver, { paidAt: s.paidAt, paidMethod: s.paidMethod, workerType: s.workerType, payrollSentAt: s.payrollSentAt, payrollReference: s.payrollReference, total: num(s.total), wagesCents: wagesCentsOf.get(s.id), tinHeld }, now);
    if (why) return { ok: false, error: `${s.number} (${s.driver.name}): ${why}` };
  }
  // Rule E for a live company (Payroll plan Phase 5, Q5): a W-2 driver's pay goes through the payroll company's own scheduled run (hours, withholding), never a one-off
  // send from the desk, so a live send refuses it and points to the payroll file. The simulator still takes it, for practice.
  const sendTypes = await resolvedWorkerTypes(workspaceId, statements.filter((s) => !s.workerType).map((s) => s.driverId));
  const payrollProvider = resolveProvider("payroll", undefined);
  if (payrollProvider && keyMode(payrollProvider, await workspaceReader(payrollProvider, workspaceId)) === "live") {
    const w2 = statements.find((s) => (s.workerType ?? sendTypes.get(s.driverId)) === "employee");
    if (w2) return { ok: false, error: `${w2.number} (${w2.driver.name}) is a company driver (W-2): their pay goes through your payroll's own run, not a send from the desk. Use Download for payroll, then Mark paid.`, code: "employee" };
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
  let called;
  try {
    called = await callPartner(
      "payroll",
      null,
      {
        checkDate: check.day,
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
      // Settlements plan 7.1: statement.sent_to_payroll for each one payroll took (an unanswered send says nothing until payroll does).
      const sentNow = await tx.settlement.findMany({ where: { id: { in: accepted.map((s) => s.id) }, workspaceId, payrollReference: reference }, select: { id: true } });
      for (const r of sentNow) await emitStatement(tx, workspaceId, r.id, "sent_to_payroll", now);
      const total = accepted.reduce((sum, s) => sum.plus(new Prisma.Decimal(num(s.total))), new Prisma.Decimal(0)).toDecimalPlaces(2).toNumber();
      await recordAudit(
        {
          entity: "settlement",
          action: "payroll_sent",
          summary: `${accepted.length} ${accepted.length === 1 ? "statement" : "statements"} ($${total.toFixed(2)}) sent to ${providerName(provider)} (reference ${reference}), check date ${check.day}`,
          before: null,
          after: { Statements: accepted.map((s) => `${s.number} (${s.driver.name})`).join(", "), Reference: reference, "Check date": check.day },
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
      const refusedNow = await tx.settlement.findMany({ where: { id: { in: refused.map((s) => s.id) }, workspaceId, payrollRejectedAt: now, payrollReference: null }, select: { id: true } });
      for (const r of refusedNow) await emitStatement(tx, workspaceId, r.id, "payroll_rejected", now);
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
  const s = await prisma.settlement.findFirst({ where: { id, workspaceId, ...(al == null ? {} : { driver: terminalIs(al) }) }, include: { driver: true } });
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
      // Settlements plan 7.1: an admin confirming payroll paid it is the driver paid, as payroll's own word would be.
      await emitStatement(tx, workspaceId, id, "paid", now);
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

// ── Pay outside the desk (Payroll plan Phase 4, P-9) ───────────────────────────────────────────

export const PAYROLL_IMPORT_HEADER = ["Statement", "Driver", "Legal name", "Worker type", "Payroll id", "Period start", "Period end", "Wages", "Money back", "Other", "Total", "Hours (hourly loads)", "Finalized"];

/**
 * The ticked statements as one standard payroll file (Q2: one clean CSV until a carrier sends its own system's layout): who, the payroll id and worker type, the period,
 * and the total in its parts (wages, money back, everything else), with the hours typed on hourly loads (Q5: the only hours the desk has). Held to the person's terminals.
 */
export async function payrollImportCsv(statementIds: string[], workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<string | null> {
  const ids = [...new Set(statementIds)].slice(0, PAYROLL_MAX_BATCH);
  if (ids.length === 0) return null;
  const al = await allowedFor(workspaceId, allowed);
  const rows = await prisma.settlement.findMany({
    where: { id: { in: ids }, workspaceId, status: "final", ...(al == null ? {} : { driver: terminalIs(al) }) },
    include: { driver: { select: { name: true, legalName: true, payrollEmployeeId: true } }, lineRows: { select: { kind: true, amount: true, adjustmentType: true, payKind: true, hours: true } } },
    orderBy: [{ driver: { name: "asc" } }, { number: "asc" }]
  });
  const types = await resolvedWorkerTypes(workspaceId, rows.filter((s) => !s.workerType).map((s) => s.driverId));
  const two = (c: number) => new Prisma.Decimal(c).div(100).toDecimalPlaces(2).toNumber();
  const out = rows.map((s) => {
    const p = payrollParts(s.lineRows.map((r) => ({ kind: r.kind, amount: num(r.amount), adjustmentType: r.adjustmentType })));
    const hours = s.lineRows.filter((r) => r.payKind === "hourly" && r.hours != null).reduce((sum, r) => sum.plus(new Prisma.Decimal(r.hours!)), new Prisma.Decimal(0));
    const wt = s.workerType ?? types.get(s.driverId) ?? null;
    return [
      s.number,
      s.driver.name,
      s.driver.legalName?.trim() || null,
      wt === "employee" ? "Employee (W-2)" : wt === "contractor" ? "Contractor (1099)" : null,
      s.driver.payrollEmployeeId,
      ymd(s.periodStart),
      ymd(s.periodEnd),
      two(p.wagesCents),
      two(p.reimbursementCents),
      two(p.otherCents),
      num(s.total),
      hours.isZero() ? null : hours.toDecimalPlaces(2).toNumber(),
      s.finalizedAt ? ymd(s.finalizedAt) : null
    ];
  });
  return toCsv(PAYROLL_IMPORT_HEADER, out);
}
