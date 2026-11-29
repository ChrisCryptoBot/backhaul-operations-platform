/**
 * The yearly contractor 1099 figures (docs/MONEY_PLAN.md, Wave 4 step 2). Pure: the server reads the statement rows (`SettlementLine`, never the statement's JSON) and hands them here.
 *
 * Two figures per contractor:
 *   - gross compensation paid: what a 1099-NEC box 1 reports, and what the threshold is checked against. Pay lines only, before fuel, deductions and advances.
 *   - net cash paid: every row of the statement, which is the statement's total.
 *
 * A row kind is pay (counts in gross), money off (never lowers gross) or pass-through (the driver's own money coming back: net only, never gross). Adjustments are typed by hand and signed, so
 * a positive one is pay (a bonus) and a negative one is money off. Deductions and escrow held (step 3) are money off. An escrow release is pass-through: it pays back earnings that were already
 * counted in gross when they were withheld, so counting it again would report them twice. Advances and their repayment (step 4) will be pass-through too. A kind in none of the sets is named
 * as unknown so it is never silently counted as pay.
 *
 * Money is counted in whole cents (integers), so a sum never drifts by a fraction of a cent.
 */

/**
 * The reporting threshold for payments made in a tax year: $2,000 for payments in 2026 and later (the 2025 change), $600 before. Subject to confirmation by the carrier's accountant before
 * filing season; every place it shows says so (THRESHOLD_NOTE).
 */
export function form1099Threshold(taxYear: number): number {
  return taxYear >= 2026 ? 2000 : 600;
}

/** The words that go with the threshold wherever it shows. */
export function thresholdNote(taxYear: number): string {
  return `Reporting threshold $${form1099Threshold(taxYear).toLocaleString("en-US")} for ${taxYear} payments (confirm with your accountant).`;
}

/** Always pay: counts in gross. */
export const GROSS_KINDS: readonly string[] = ["load"];
/** Pay when positive, money off when negative (typed by hand, signed). */
export const SIGNED_KINDS: readonly string[] = ["adjustment"];
/** Always money off: never lowers gross. Deductions and escrow held were earned (in gross) and then withheld. */
export const MONEY_OFF_KINDS: readonly string[] = ["fuel", "deduction", "escrow"];
/**
 * Money passing through a statement that is not earnings: counts in net paid only, never in gross and never as unknown. An escrow release pays back the driver's own withheld earnings. An
 * advance is cash fronted ahead of pay, and its repayment returns that cash out of net pay: neither is compensation, so neither moves box 1. ("advance" is listed for an advance paid as a
 * statement line; today an advance is given outside a statement and only its repayment is a row.) Escrow interest is interest, not compensation: it goes on a 1099-INT. A reimbursement pays back what the driver spent for the company, against a receipt; a fuel refund gives back a card purchase the card voided after it came off an earlier statement.
 */
export const PASS_THROUGH_KINDS: readonly string[] = ["escrow_release", "advance", "advance_repaid", "reimbursement", "fuel_refund", "escrow_interest"];

export type LineClass = "gross" | "off" | "pass" | "unknown";

/** A negative correction of pay lowers gross (it was never earned); a chargeback, or a negative with no type, is money off what was. */
export function classifyLine(kind: string, cents: number, adjustmentType: string | null = null): LineClass {
  if (GROSS_KINDS.includes(kind)) return "gross";
  if (SIGNED_KINDS.includes(kind)) return cents > 0 || adjustmentType === "correction" ? "gross" : "off";
  if (MONEY_OFF_KINDS.includes(kind)) return "off";
  if (PASS_THROUGH_KINDS.includes(kind)) return "pass";
  return "unknown";
}

/** "123.45", "-80", "0.1" as whole cents. Two decimals at most, as the rows are stored; anything else is refused (null), never rounded. */
export function toCents(amount: string): number | null {
  const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(amount.trim());
  if (!m) return null;
  const whole = Number.parseInt(m[2]!, 10);
  const frac = Number.parseInt((m[3] ?? "0").padEnd(2, "0"), 10);
  const c = whole * 100 + frac;
  return m[1] && c !== 0 ? -c : c;
}

export const fromCents = (c: number): number => c / 100;

export type Tally = { grossCents: number; netCents: number; offCents: number; passCents: number; unknownKinds: string[] };

/** Gross and net for a set of rows. Net is the sum of every row; gross is the pay rows; off is the money taken off (zero or negative). */
export function tallyLines(lines: ReadonlyArray<{ kind: string; cents: number; adjustmentType?: string | null }>): Tally {
  let grossCents = 0;
  let netCents = 0;
  let offCents = 0;
  let passCents = 0;
  const unknown = new Set<string>();
  for (const l of lines) {
    netCents += l.cents;
    const c = classifyLine(l.kind, l.cents, l.adjustmentType ?? null);
    if (c === "gross") grossCents += l.cents;
    else if (c === "off") offCents += l.cents;
    else if (c === "pass") passCents += l.cents;
    else unknown.add(l.kind);
  }
  return { grossCents, netCents, offCents, passCents, unknownKinds: [...unknown].sort() };
}

export type TaxProfile = {
  legalName: string | null;
  tinType: string | null;
  tinLast4: string | null;
  tinStatus: string;
  taxAddressLine1: string | null;
  taxCity: string | null;
  taxState: string | null;
  taxZip: string | null;
};

/** What a 1099 is missing for this driver, in words. Empty when it is complete. */
export function profileGaps(p: TaxProfile): string[] {
  const gaps: string[] = [];
  if (!p.legalName?.trim()) gaps.push("legal name");
  if (!p.tinLast4) gaps.push("TIN last four");
  if (p.tinStatus === "none") gaps.push("TIN not collected");
  if (!p.taxAddressLine1?.trim() || !p.taxCity?.trim() || !p.taxState?.trim() || !p.taxZip?.trim()) gaps.push("mailing address");
  return gaps;
}

/** One line of the mailing address, "12 Main St, Apt 4, Dallas, TX 75201", or null when none is set. */
export function addressText(a: { taxAddressLine1: string | null; taxAddressLine2?: string | null; taxCity: string | null; taxState: string | null; taxZip: string | null }): string | null {
  const parts = [a.taxAddressLine1, a.taxAddressLine2, a.taxCity].map((s) => s?.trim()).filter(Boolean);
  const tail = [a.taxState?.trim(), a.taxZip?.trim()].filter(Boolean).join(" ");
  const all = [...parts, tail].filter(Boolean);
  return all.length === 0 ? null : all.join(", ");
}

export const TIN_TYPES = [
  { key: "ssn", label: "SSN" },
  { key: "ein", label: "EIN" }
];
export const TIN_STATUSES = [
  { key: "none", label: "Not collected" },
  { key: "collected", label: "Collected by payroll" },
  { key: "verified", label: "Verified" }
];
export const tinTypeLabel = (k: string | null) => TIN_TYPES.find((t) => t.key === k)?.label ?? null;
export const tinStatusLabel = (k: string) => TIN_STATUSES.find((t) => t.key === k)?.label ?? k;

/** US postal codes a 1099 can be mailed to: the states, DC and the territories. */
export const POSTAL_STATES = [
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ",
  "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY", "AS", "GU", "MP", "PR", "VI"
] as const;

/**
 * The W-9's federal tax classification (Payroll plan Phase 3, Q8). A corporation, or an LLC taxed as one, is generally exempt from a 1099-NEC (26 CFR
 * 1.6041-3(p)); the page still shows what it was paid, marked exempt, for the accountant to confirm.
 */
export const TAX_CLASSIFICATIONS = [
  { key: "individual_sole_prop", label: "Individual or sole proprietor" },
  { key: "llc_single", label: "LLC, single member (disregarded)" },
  { key: "llc_partnership", label: "LLC taxed as a partnership" },
  { key: "llc_c_corp", label: "LLC taxed as a C corporation" },
  { key: "llc_s_corp", label: "LLC taxed as an S corporation" },
  { key: "c_corp", label: "C corporation" },
  { key: "s_corp", label: "S corporation" }
] as const;
export type TaxClassification = (typeof TAX_CLASSIFICATIONS)[number]["key"];
export const EXEMPT_CLASSIFICATIONS: readonly string[] = ["llc_c_corp", "llc_s_corp", "c_corp", "s_corp"];
export const isTaxClassification = (k: unknown): k is TaxClassification => TAX_CLASSIFICATIONS.some((t) => t.key === k);
export const isExemptClassification = (k: string | null | undefined): boolean => !!k && EXEMPT_CLASSIFICATIONS.includes(k);
export const taxClassificationLabel = (k: string | null | undefined): string | null => TAX_CLASSIFICATIONS.find((t) => t.key === k)?.label ?? null;
/** The short word for an exempt one, for a chip: "S corp". */
export const exemptShort = (k: string | null | undefined): string => (k === "s_corp" || k === "llc_s_corp" ? "S corp" : "C corp");

/**
 * How a statement was paid, for who files its 1099 (Payroll plan Phase 3, Q3): through a payroll company (the desk's send, or the carrier's own payroll run
 * outside the desk) or directly by the carrier (check, transfer, cash, other).
 */
export const THROUGH_PAYROLL_METHODS: readonly string[] = ["payroll", "payroll_outside"];
export const paidThroughPayroll = (method: string | null | undefined): boolean => !!method && THROUGH_PAYROLL_METHODS.includes(method);

/** No TIN on file: never collected, or no last four kept. Paying such a contractor once they reach the threshold calls for backup withholding (IRC 3406). */
export const tinMissing = (p: { tinStatus: string; tinLast4: string | null }): boolean => p.tinStatus === "none" || !p.tinLast4;

/** The tax year a 1099 page opens on: the year before the one it is now in the carrier's zone (filing season is early in the new year). */
export const defaultTaxYear = (currentYear: number) => currentYear - 1;
