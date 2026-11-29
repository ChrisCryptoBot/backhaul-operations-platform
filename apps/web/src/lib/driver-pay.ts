import { DEDUCTION_ROW_LABEL, type DeductionOption, type DeductionRowKind } from "./deductions";
import { adjustmentLabel } from "./adjustments";
import { paidMethodLabel } from "./pay-method";
import { numberInText } from "./secret-text";
import { statementRows, type Statement, type StatementLine } from "./settlement";
import { payrollStateOf } from "./statement-pay";
import type { StatementYtd } from "./statement-pdf";
import { DEFAULT_TZ } from "./tz";
import { toCentralLocal } from "./zoned";

/**
 * A driver's pay as their own phone is told it (sync plan Step 5a), pure: statements and balances, in whole cents, with exactly the keys the phone project's tables hold
 * (supabase/migrations/20261122000500_bridge_driver_pay.sql). What a load pays the company never goes: a percent-paid line carries its amount only, because the percent and the amount
 * together give the rate away.
 */
export type PayLine = { kind: string; label: string; detail: string | null; amount_cents: number; load_number: string | null };
/** "delayed" (Payroll plan Phase 4, Q9): payroll refused the payment and it waits to be sent again; the phone says "Payment delayed — check with accounting", never the reason. */
export type PayState = "finalized" | "sent" | "paid" | "void" | "delayed";
export type DriverStatementRow = {
  org_id: string;
  driver_sub: string;
  desk_statement_id: string;
  number: string;
  state: PayState;
  period_start: string;
  period_end: string;
  total_cents: number;
  lines: PayLine[];
  finalized_at: string | null;
  paid_on: string | null;
  paid_method: string | null;
  pdf_path: string | null;
  desk_rev: string;
};
export type DriverBalanceRow = {
  org_id: string;
  driver_sub: string;
  desk_driver_id: string;
  escrow_cents: number;
  advances: { label: string; owed_cents: number }[];
  next_off: { label: string; amount_cents: number }[];
  unsettled_cents: number;
  unsettled_loads: number;
  unsettled_unpriced: number;
  ytd: { year: number; statements: number; pay_cents: number; net_cents: number } | null;
};

const cents = (n: number): number => Math.round((n + Number.EPSILON * Math.sign(n)) * 100);
const cut = (s: string, n = 160): string => s.slice(0, n);

/** How a load's pay was worked out, in words a driver may see. */
export const SHARE_OF_LOAD = "Your share of the load";
export const driverBasis = (l: Pick<StatementLine, "payKind" | "basis">): string => (l.payKind === "percent" ? SHARE_OF_LOAD : l.basis);

/**
 * The statement with every percent-paid line's sum taken out: what the phone's PDF is drawn from. `figures`: a leased owner-operator paid by percent whose statements carry the rated freight bill
 * figures (settlements plan 3.4, 49 CFR 376.12(g)) keeps it, "25% of $2,400.00"; nobody else ever does.
 */
export function driverSafeStatement<T extends Pick<Statement, "lines">>(st: T, figures = false): T {
  return figures ? st : { ...st, lines: st.lines.map((l) => ({ ...l, basis: driverBasis(l) })) };
}

export function payState(s: { status: string; paidAt: string | null; payrollSentAt: string | null; payrollReference?: string | null; payrollRejectedAt?: string | null }): PayState {
  if (s.status === "void") return "void";
  const state = payrollStateOf({ paidAt: s.paidAt, payrollSentAt: s.payrollSentAt, payrollReference: s.payrollReference ?? null });
  if (state === "paid") return "paid";
  if (state === "sent") return "sent";
  return state === "none" && s.payrollRejectedAt ? "delayed" : "finalized";
}

/**
 * The phone copy's revision (Payroll plan Phase 4): only what the phone shows (status, dates, how paid, the state it reads, the total), never the row's updatedAt, so a
 * payroll status check that only stamps when it asked re-uploads nothing.
 */
export function phoneRev(s: { status: string; finalizedAt: Date | null; voidedAt: Date | null; paidAt: Date | null; paidMethod: string | null; payrollSentAt: Date | null; payrollReference: string | null; payrollRejectedAt: Date | null; total: { toString(): string } | null }, figures = false): string {
  const iso = (d: Date | null) => (d ? d.toISOString() : "");
  const state = payState({ status: s.status, paidAt: s.paidAt ? s.paidAt.toISOString() : null, payrollSentAt: s.payrollSentAt ? s.payrollSentAt.toISOString() : null, payrollReference: s.payrollReference, payrollRejectedAt: s.payrollRejectedAt ? s.payrollRejectedAt.toISOString() : null });
  return [s.status, state, iso(s.finalizedAt), iso(s.voidedAt), iso(s.paidAt), s.paidMethod ?? "", s.total == null ? "" : s.total.toString(), ...(figures ? ["figures"] : [])].join("|");
}

const day = (iso: string, zone: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: zone });

/** A statement's lines in its own order. They add up to its total to the cent, or the statement is not sent. A delivery is dated in the workspace's own zone, as the PDF is. */
export function payLines(st: Pick<Statement, "lines" | "fuel" | "adjustments" | "deductions">, tz: string = DEFAULT_TZ, figures = false): PayLine[] {
  const safe = driverSafeStatement(st, figures);
  return statementRows(safe).map((r): PayLine => {
    const detail =
      r.kind === "load"
        ? [r.deliveredAt ? `Delivered ${day(r.deliveredAt, tz)}` : null, r.basis].filter(Boolean).join(" · ")
        : r.kind === "fuel"
          ? [r.basis ? day(`${r.basis}T00:00:00Z`, "UTC") : null, r.gallons != null ? `${r.gallons} gal` : null].filter(Boolean).join(" · ")
          : r.kind in DEDUCTION_ROW_LABEL
            ? DEDUCTION_ROW_LABEL[r.kind as DeductionRowKind]
            : adjustmentLabel(r.adjustmentType);
    return { kind: r.kind, label: cut(r.label), detail: detail ? cut(detail) : null, amount_cents: cents(r.amount), load_number: r.loadNumber };
  });
}

const LINE_KEYS = "amount_cents,detail,kind,label,load_number";
const STATEMENT_KEYS = "desk_rev,desk_statement_id,driver_sub,finalized_at,lines,number,org_id,paid_method,paid_on,pdf_path,period_end,period_start,state,total_cents";
const keysOf = (o: object) => Object.keys(o).sort().join(",");

/** Refuses a row with any key it should not have, lines that do not come to the total, or a secret of its loads in words a driver would read. Throws; the statement is not sent. */
export function assertStatementSafe(row: DriverStatementRow, secrets: readonly number[] = []): void {
  if (keysOf(row) !== STATEMENT_KEYS) throw new Error("statement has unexpected keys");
  for (const l of row.lines) if (keysOf(l) !== LINE_KEYS) throw new Error("statement line has unexpected keys");
  if (row.lines.reduce((n, l) => n + l.amount_cents, 0) !== row.total_cents) throw new Error("statement lines do not come to its total");
  // A load line is written by the desk, so its words can be held to this; a typed adjustment is the dispatcher's own words on the driver's own statement.
  for (const l of row.lines) {
    if (l.kind !== "load") continue;
    const text = `${l.detail ?? ""}`;
    for (const n of secrets) if (n > 0 && Math.round(n * 100) !== Math.abs(l.amount_cents) && numberInText(text, n)) throw new Error("statement line carries what the load pays");
  }
}

export function toStatementRow(i: {
  orgId: string;
  driverSub: string;
  s: { id: string; number: string; status: string; start: string; end: string; finalizedAt: string | null; paidAt: string | null; paidMethod: string | null; payrollSentAt: string | null; payrollReference?: string | null; payrollRejectedAt?: string | null; statement: Pick<Statement, "lines" | "fuel" | "adjustments" | "deductions" | "total"> };
  pdfPath: string | null;
  rev: string;
  tz?: string;
  /** The driver's statements carry the rated freight bill figures (settlements plan 3.4). */
  figures?: boolean;
}): DriverStatementRow {
  const state = payState(i.s);
  return {
    org_id: i.orgId,
    driver_sub: i.driverSub,
    desk_statement_id: i.s.id,
    number: i.s.number,
    state,
    period_start: i.s.start,
    period_end: i.s.end,
    total_cents: cents(i.s.statement.total),
    lines: payLines(i.s.statement, i.tz, i.figures),
    finalized_at: i.s.finalizedAt,
    paid_on: state === "paid" && i.s.paidAt ? toCentralLocal(new Date(i.s.paidAt).getTime(), i.tz ?? DEFAULT_TZ).slice(0, 10) : null,
    paid_method: state === "paid" && i.s.paidMethod ? cut(paidMethodLabel(i.s.paidMethod), 40) : null,
    pdf_path: i.pdfPath,
    desk_rev: i.rev
  };
}

export function toBalanceRow(i: {
  orgId: string;
  driverSub: string;
  deskDriverId: string;
  escrowHeldCents: number;
  advances: readonly { label: string; owedCents: number }[];
  options: readonly DeductionOption[];
  unsettled: { cents: number; loads: number; unpriced: number };
  ytd: StatementYtd | null;
}): DriverBalanceRow {
  return {
    org_id: i.orgId,
    driver_sub: i.driverSub,
    desk_driver_id: i.deskDriverId,
    escrow_cents: i.escrowHeldCents,
    advances: i.advances.filter((a) => a.owedCents > 0).slice(0, 50).map((a) => ({ label: cut(a.label), owed_cents: a.owedCents })),
    next_off: i.options.filter((o) => o.proposedCents > 0).slice(0, 50).map((o) => ({ label: cut(o.label), amount_cents: o.proposedCents })),
    unsettled_cents: i.unsettled.cents,
    unsettled_loads: i.unsettled.loads,
    unsettled_unpriced: i.unsettled.unpriced,
    ytd: i.ytd ? { year: i.ytd.year, statements: i.ytd.statements, pay_cents: i.ytd.grossCents, net_cents: i.ytd.netCents } : null
  };
}

/** What to write and remove, given what the bridge has: a statement only when the desk's copy moved on; balances only when a figure changed. */
export function payPlan(i: {
  statements: readonly { driverSub: string; id: string; rev: string }[];
  thereStatements: readonly { id: string; driver_sub: string; desk_statement_id: string; desk_rev: string; pdf_path: string | null }[];
  balances: readonly DriverBalanceRow[];
  thereBalances: readonly DriverBalanceRow[];
}) {
  const key = (sub: string, id: string) => `${sub}|${id}`;
  const have = new Map(i.thereStatements.map((r) => [key(r.driver_sub, r.desk_statement_id), r]));
  const want = new Set(i.statements.map((s) => key(s.driverSub, s.id)));
  const bHave = new Map(i.thereBalances.map((b) => [b.driver_sub, b]));
  const bWant = new Set(i.balances.map((b) => b.driver_sub));
  const same = (a: DriverBalanceRow, b: DriverBalanceRow) => FIELDS.every((f) => stable(a[f]) === stable(b[f]));
  return {
    write: i.statements.filter((s) => have.get(key(s.driverSub, s.id))?.desk_rev !== s.rev),
    remove: i.thereStatements.filter((r) => !want.has(key(r.driver_sub, r.desk_statement_id))),
    balances: i.balances.filter((b) => {
      const h = bHave.get(b.driver_sub);
      return !h || !same(b, h);
    }),
    removeBalances: i.thereBalances.map((b) => b.driver_sub).filter((s) => !bWant.has(s))
  };
}
const FIELDS = ["desk_driver_id", "escrow_cents", "advances", "next_off", "unsettled_cents", "unsettled_loads", "unsettled_unpriced", "ytd"] as const;
/** Same value, whatever order the database hands an object's keys back in. */
const stable = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(stable).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${k}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v ?? null);
