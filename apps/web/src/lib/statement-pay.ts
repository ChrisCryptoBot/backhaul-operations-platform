/**
 * Where a driver statement stands on being paid, as one badge: paid by the payroll company (its run cleared), paid another way (a check, a transfer), sending/waiting on payroll
 * confirmation, with payroll and not cleared yet, or nothing yet. Pure, so the Settlements list, the statement, the Payroll screen, and exports say it the same way. A statement paid
 * by payroll is the company's own event; one marked paid by hand is a person's, and the two are not confused.
 */
export type PayBadge = { label: string; tone: "ok" | "warn"; detail: string };

export const PAYROLL_CLAIM_PREFIX = "pending:";
export const PAYROLL_UNCONFIRMED_PREFIX = "unconfirmed:";
export const PAYROLL_CLAIM_MS = 10 * 60_000;

export type PayrollRefInput = {
  paidAt: Date | string | null;
  payrollSentAt: Date | string | null;
  payrollReference: string | null;
};

export type PayrollState = "none" | "sending" | "unconfirmed" | "sent" | "paid";

export const isPayrollInternalRef = (ref: string | null | undefined): boolean =>
  !!ref && (ref.startsWith(PAYROLL_CLAIM_PREFIX) || ref.startsWith(PAYROLL_UNCONFIRMED_PREFIX));

/**
 * Classifies a finalized statement's payroll state. An expired pre-send claim (`pending:` >= 10 min) or an interrupted/timed-out send (`unconfirmed:`) is treated as `"unconfirmed"`
 * rather than releasing back to unsent, because the call may have reached the payroll company.
 */
export function payrollStateOf(s: PayrollRefInput, now: Date | number = Date.now()): PayrollState {
  if (s.paidAt) return "paid";
  const ref = s.payrollReference;
  if (ref?.startsWith(PAYROLL_UNCONFIRMED_PREFIX)) return "unconfirmed";
  if (ref?.startsWith(PAYROLL_CLAIM_PREFIX)) {
    if (s.payrollSentAt) {
      const nowMs = typeof now === "number" ? now : now.getTime();
      const sentMs = new Date(s.payrollSentAt).getTime();
      if (!Number.isNaN(sentMs) && nowMs - sentMs >= PAYROLL_CLAIM_MS) return "unconfirmed";
    }
    return "sending";
  }
  if (s.payrollSentAt) return "sent";
  return "none";
}

/**
 * A contractor statement that came to nothing or less is settled when it is finalized (settlements plan 2.2): stamped paid with one of these, because there is nothing to pay, and no money moves.
 * Never picked by a person, never sent to payroll, and (unlike a payout) it can still be voided.
 */
export const CARRIED_FORWARD = "carried_forward";
export const SETTLED_ZERO = "settled_zero";
export const NON_CASH_METHODS: readonly string[] = [CARRIED_FORWARD, SETTLED_ZERO];
export const isNonCashMethod = (method: string | null | undefined): boolean => !!method && NON_CASH_METHODS.includes(method);
/** The words for one, or null for a statement that was (or is to be) paid. */
export const nonCashLabel = (method: string | null | undefined): string | null => (method === CARRIED_FORWARD ? "Carried forward" : method === SETTLED_ZERO ? "Settled ($0.00)" : null);

const METHOD: Record<string, string> = { check: "Check", transfer: "Transfer", cash: "Cash", other: "Other", payroll: "Payroll", payroll_outside: "Our payroll" };

const day = (d: Date | string) => new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

export function statementPayBadge(s: { paidAt: Date | string | null; paidMethod: string | null; payrollSentAt: Date | string | null; payrollReference: string | null }, now?: Date | number): PayBadge | null {
  const state = payrollStateOf(s, now);
  const externalRef = s.payrollReference && !isPayrollInternalRef(s.payrollReference) ? s.payrollReference : null;
  if (state === "paid" && s.paidAt) {
    const settled = nonCashLabel(s.paidMethod);
    if (settled) return { label: settled, tone: "ok", detail: day(s.paidAt) };
    if (s.paidMethod === "payroll") return { label: "Paid by payroll", tone: "ok", detail: `${day(s.paidAt)}${externalRef ? `, run ${externalRef}` : ""}` };
    return { label: s.paidMethod ? `Paid, ${METHOD[s.paidMethod] ?? s.paidMethod}` : "Paid", tone: "ok", detail: day(s.paidAt) };
  }
  if (state === "sending") return { label: "Sending to payroll", tone: "warn", detail: "sending right now, not confirmed yet" };
  if (state === "unconfirmed" && s.payrollSentAt) return { label: "Sent, no answer yet", tone: "warn", detail: `attempted ${day(s.payrollSentAt)}, waiting on payroll confirmation` };
  if (state === "sent" && s.payrollSentAt) return { label: "With payroll", tone: "warn", detail: `sent ${day(s.payrollSentAt)}${externalRef ? `, run ${externalRef}` : ""}, not cleared yet` };
  return null;
}

/**
 * How long a finalized statement has gone unpaid, and whether that is late (Payroll plan Phase 4, Q6): a company driver (W-2) is late at 7 days; a contractor is
 * amber from day 10 and late at day 14, before the 15 days a lessor has under 49 CFR 376.12(f). Whole days since it was finalized.
 */
export const LATE_DAYS = { employee: 7, contractor: 14 } as const;
export const AMBER_DAYS_CONTRACTOR = 10;
/** A run payroll has said nothing about for longer than this reads as stuck. */
export const NO_WORD_DAYS = 7;

export type AgeTone = "late" | "amber" | null;

const DAY_MS = 86_400_000;
/** Whole days from one moment to the next, never below zero (whole by remainder, as clockBucket does: no Math rounding in money code). */
const wholeDays = (fromMs: number, toMs: number): number => {
  const diff = toMs > fromMs ? toMs - fromMs : 0;
  return (diff - (diff % DAY_MS)) / DAY_MS;
};

/** `payClockFrom` (settlements plan 4.6): where a contractor's 15 days began, when their delivery papers came in; it is counted from there, never from a finalize that came later. */
export function unpaidAge(finalizedAt: Date | string | null, now: Date | number, workerType: string | null, payClockFrom: Date | string | null = null): { days: number; tone: AgeTone } | null {
  if (!finalizedAt) return null;
  const nowMs = typeof now === "number" ? now : now.getTime();
  const days = wholeDays(new Date(workerType !== "employee" && payClockFrom ? payClockFrom : finalizedAt).getTime(), nowMs);
  if (workerType === "employee") return { days, tone: days >= LATE_DAYS.employee ? "late" : null };
  return { days, tone: days >= LATE_DAYS.contractor ? "late" : days >= AMBER_DAYS_CONTRACTOR ? "amber" : null };
}

/** Whole days since a statement went to payroll, when payroll has said nothing (still sent, or sent with no answer). */
export const daysWithPayroll = (sentAt: Date | string | null, now: Date | number): number | null =>
  sentAt ? wholeDays(new Date(sentAt).getTime(), typeof now === "number" ? now : now.getTime()) : null;
