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

const METHOD: Record<string, string> = { check: "Check", transfer: "Transfer", cash: "Cash", other: "Other", payroll: "Payroll", payroll_outside: "Our payroll" };

const day = (d: Date | string) => new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

export function statementPayBadge(s: { paidAt: Date | string | null; paidMethod: string | null; payrollSentAt: Date | string | null; payrollReference: string | null }, now?: Date | number): PayBadge | null {
  const state = payrollStateOf(s, now);
  const externalRef = s.payrollReference && !isPayrollInternalRef(s.payrollReference) ? s.payrollReference : null;
  if (state === "paid" && s.paidAt) {
    if (s.paidMethod === "payroll") return { label: "Paid by payroll", tone: "ok", detail: `${day(s.paidAt)}${externalRef ? `, run ${externalRef}` : ""}` };
    return { label: s.paidMethod ? `Paid, ${METHOD[s.paidMethod] ?? s.paidMethod}` : "Paid", tone: "ok", detail: day(s.paidAt) };
  }
  if (state === "sending") return { label: "Sending to payroll", tone: "warn", detail: "sending right now, not confirmed yet" };
  if (state === "unconfirmed" && s.payrollSentAt) return { label: "Sent, no answer yet", tone: "warn", detail: `attempted ${day(s.payrollSentAt)}, waiting on payroll confirmation` };
  if (state === "sent" && s.payrollSentAt) return { label: "With payroll", tone: "warn", detail: `sent ${day(s.payrollSentAt)}${externalRef ? `, run ${externalRef}` : ""}, not cleared yet` };
  return null;
}
