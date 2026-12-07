import { usd } from "./desk-format";
import { percentOf, percentText, type PayKind } from "./pay";
import { milesGapSummary, type PayMilesBasis } from "./pay-arrangement";
import { parseCentralLocal, toCentralLocal } from "./zoned";
import { DEDUCTION_ROW_LABEL, needsNegativeConfirm, type DeductionLine } from "./deductions";
import { COVERED_BY, coveredCents, coverLabel, type BilledCharge, type CoverKind } from "./pay-items";
import { adjustmentLabel, adjustmentProblem, isAdjustmentType, type AdjustmentType } from "./adjustments";

/**
 * A driver's pay statement: the loads they delivered in a period, what each pays them under the pay it was assigned with, the typed hours for
 * hourly loads, and typed adjustments (an advance, a fuel card charge, a reimbursement, a bonus). The load lines follow the same rules as the
 * estimate on an assignment: per loaded mile times the loaded miles, a set amount, hourly times hours, or a percent of what the rate
 * confirmation pays. This is gross pay for the driver. Taxes and payroll deductions are not worked out here. Pure, so the editor shows the same
 * total the server will freeze.
 */
export type SettlementLoad = {
  loadId: string;
  /** Present when settling an individual relay/positioning leg rather than the whole load. */
  loadLegId?: string | null;
  legLabel?: string | null;
  legMiles?: number | null;
  /** Logged / ELD driven miles when distinct from billable `loadedMiles` (Addendum P.2). */
  loggedMiles?: number | null;
  payMilesBasis?: PayMilesBasis;
  /** A haul leg with no miles: what the load's other legs leave of its miles, offered as a hint and never taken by itself. */
  legMilesHint?: number | null;
  /** A percent haul leg: every percent leg of its load with its miles, settled or not, whoever drove it (settlements plan 2.5). Together they cannot come to more than the load's own miles. */
  percentLegs?: Array<{ label: string; miles: number | null }>;
  loadNumber: string | null;
  origin: string | null;
  destination: string | null;
  /** When it was delivered (or leg ended), as an ISO time. */
  deliveredAt: string | null;
  loadedMiles: number;
  payKind: PayKind;
  payRate: number;
  /** What the rate confirmation pays: the agreed rate plus its fuel surcharge. A percent pay is taken of it. */
  rateConTotal: number;
  /** For hourly pay: the hours the assignment was sent with, when it had an estimate. */
  assignedHours: number | null;
  /** Where the broker's payment to the desk stands, so the dispatcher can see it. It does not hold the statement. */
  /** Where the customer's payment stands. "paid_short" is paid and closed for less than the invoice (a short pay or a write-off). */
  brokerStatus: "paid" | "paid_short" | "invoiced" | "not_invoiced";
  /** Percent pay: the charges billed on the load by kind, and the kinds this driver's percent covers unless the line is ticked otherwise (settlements plan 4.7, Q-B). */
  charges?: BilledCharge[];
  covers?: CoverKind[];
  /** Delivered with no proof of delivery, and none added since (settlements plan 4.6); `podAllowed`: someone let it through a hold. */
  noPod?: boolean;
  podAllowed?: boolean;
  /** When its delivery papers were in (the first proof of delivery filed, else the delivery; null while there are none): where the 15 days of 376.12(f) count from. */
  papersAt?: string | null;
};

export type StatementLine = {
  loadId: string;
  loadLegId?: string | null;
  legLabel?: string | null;
  milesGap?: string | null;
  loadNumber: string | null;
  lane: string;
  deliveredAt: string | null;
  basis: string;
  payKind: PayKind;
  payRate: number;
  hours: number | null;
  /** Hourly pay worked on the assignment's estimated hours: nobody typed any (settlements plan 4.4). */
  estimated?: true;
  /** Percent pay: the total the percent was taken of. */
  percentOf?: number;
  /** Null while an hourly load has no hours or a relay leg lacks miles. */
  amount: number | null;
  brokerStatus: SettlementLoad["brokerStatus"];
};

/** `note`: on a draft only, why a person should look before taking it off (settlements plan 5.6: another driver also had the truck when it was bought). */
/** `held`: the purchase's open exception flags by name. A held purchase is shown on a draft and never comes off pay until a person clears its flags on Fuel (Fuel review 1.4, Q4). */
/** `held`: why it cannot come off pay now (Fuel review 1.4). `canada`: bought in a province, so it never comes off by itself, flag cleared or not (Fuel review 2.1). */
export type FuelLine = { id: string; on: string; location: string | null; gallons: number | null; pricePerGallon: number | null; discount: number | null; amount: number; loadNumber: string | null; note?: string; held?: string; canada?: true };

/** `type` and `loadId` (settlements plan 4.1): what it is for, and the load it belongs to. Left out on one typed before there were types. */
export type AdjustmentInput = { label: string; amount: string; type?: string; loadId?: string };
/** A load an adjustment can be tied to: on the statement, delivered in the period, or a TONU or cancelled run to decide. */
export type AdjustmentLoad = { loadId: string; loadNumber: string | null; what: string };
/** `receiptId`: a reimbursement of a receipt the driver sent (sync plan Step 5b): money back, never pay, listed with the adjustments. */
/** `fuelRefundId`: a fuel card purchase the card voided after an earlier statement took it off (settlements plan 1.3), paid back here: money back, never pay. */
export type Adjustment = { label: string; amount: number; type?: AdjustmentType; loadId?: string; loadNumber?: string | null; receiptId?: string; fuelRefundId?: string };
/** A fuel purchase owed back to the driver: deducted on a final statement, then voided by the card. */
export type FuelRefund = { fuelId: string; label: string; amount: number };

export const lineKey = (l: { loadId: string; loadLegId?: string | null }): string => l.loadLegId ?? l.loadId;

const cents = (n: number) => Math.round(n * 100 + (n >= 0 ? 1e-7 : -1e-7));
const dollars = (c: number) => c / 100;
/** A dollar amount to the cent, half a cent rounding up as the database does. */
const round2 = (n: number) => dollars(cents(n));

/** What one load or leg pays the driver; null when the pay is hourly with no hours yet or a leg lacks recorded miles. */
export function linePay(kind: PayKind, rate: number, loadedMiles: number, hours: number | null, rateConTotal: number, legMiles?: number | null, isLeg = false): number | null {
  if (kind === "flat") return round2(rate);
  if (kind === "cpm") {
    if (isLeg) return legMiles == null ? null : round2(rate * legMiles);
    return round2(rate * loadedMiles);
  }
  if (kind === "percent") {
    if (isLeg) {
      if (legMiles == null || loadedMiles <= 0) return null;
      return round2(rateConTotal * (rate / 100) * (legMiles / loadedMiles));
    }
    return percentOf(rate, rateConTotal);
  }
  return hours == null ? null : round2(rate * hours);
}

const milesText = (n: number) => `${Number(n.toFixed(1)).toLocaleString("en-US")} mi`;

/** The sum behind a load's or leg's amount, in words: "$0.50 a mile × 245 mi", "25% of $1,150.00", "Set amount". */
export function basisText(kind: PayKind, rate: number, loadedMiles: number, hours: number | null, rateConTotal: number, legMiles?: number | null, isLeg = false): string {
  if (kind === "cpm") {
    if (isLeg && legMiles == null) return `$${rate.toFixed(2)} a mile: leg miles missing`;
    return `$${rate.toFixed(2)} a mile × ${milesText(isLeg ? legMiles! : loadedMiles)}`;
  }
  if (kind === "flat") return isLeg ? "Set amount for the leg" : "Set amount for the load";
  if (kind === "percent") {
    const pct = percentText(rate).replace(" of the rate", "");
    if (isLeg) {
      if (legMiles == null || loadedMiles <= 0) return `${pct} of ${usd(rateConTotal, 2)}: leg miles missing`;
      return `${pct} of ${usd(rateConTotal, 2)} × ${milesText(legMiles)}/${milesText(loadedMiles)}`;
    }
    return `${pct} of ${usd(rateConTotal, 2)}`;
  }
  return hours == null ? `$${rate.toFixed(2)} an hour: enter the hours` : `$${rate.toFixed(2)} an hour × ${Number(hours.toFixed(2))} hr`;
}

/** Hours typed for an hourly load: blank falls back to the assignment's, otherwise a positive number to two places. */
export function parseHours(raw: string | undefined): { value: number | null; error?: string } {
  const s = (raw ?? "").trim();
  if (s === "") return { value: null };
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0 || n > 400 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) return { value: null, error: "Hours, above 0 and at most 400, to two places." };
  return { value: n };
}

/** A typed amount, signed: "40", "-25.50", "$1,200". Zero is not an adjustment. */
function parseAmount(raw: string): { value: number | null; error?: string } {
  const s = raw.trim().replace(/[$,\s]/g, "");
  if (s === "") return { value: null };
  const n = Number(s);
  if (!Number.isFinite(n) || n === 0 || Math.abs(n) > 100000 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) return { value: null, error: "Dollars and cents, up to 100,000. A deduction is negative." };
  return { value: n };
}

export const MAX_ADJUSTMENTS = 20;

export type Statement = {
  lines: StatementLine[];
  adjustments: Adjustment[];
  /** The fuel card purchases deducted, and what they come to (a positive amount that comes off). */
  fuel: FuelLine[];
  fuelTotal: number;
  loadsTotal: number;
  adjustmentsTotal: number;
  /** Recurring deductions, escrow held and escrow released (Wave 4 step 3), signed, and what they come to (signed). */
  deductions: DeductionLine[];
  deductionsTotal: number;
  /** Rule K: deductions or escrow take this statement below zero, so finalizing it needs a person to confirm. */
  needsConfirm: boolean;
  /** A contractor's hourly line is paid on estimated hours, so finalizing it needs a person to say so (settlements plan 4.4). */
  needsEstimateOk: boolean;
  /** Net pay: pay for the loads, less fuel, plus the adjustments (a deduction among them is negative), plus the deduction lines (signed). */
  total: number;
  errors: Record<string, string>;
  blockers: string[];
  cautions: string[];
};

/**
 * What keeps a company driver's (W-2) statement from being finalized, marked paid or sent (settlements plan 2.1, Q5), from its rows: wages go through payroll, which cannot run nothing or less,
 * and a shortfall of wages cannot be taken from the driver on a statement. The same parts payroll is sent. Empty when it can go.
 */
export function employeeBlockers(rows: ReadonlyArray<{ kind: string; amount: number; adjustmentType?: string | null }>): string[] {
  const p = payrollParts(rows);
  const total = p.wagesCents + p.reimbursementCents + p.otherCents;
  if (total <= 0) return ["A company driver's statement cannot come to nothing or less: their pay goes through payroll, which cannot run it. Take the deduction off, or carry it to a statement that covers it."];
  if (p.wagesCents < 0) return ["A company driver's wages cannot come to less than zero after the adjustments. Take the deduction off, or carry it to a statement that covers it."];
  return [];
}

/**
 * A shortfall carried forward takes what is owed, but never more than the statement's own money covers (settlements plan 2.2, Q-E): cut to what is left after everything else, receipts paid
 * back and escrow interest left out (they are the driver's own money, never pay). A line cut to nothing is not on the statement.
 */
function capCarried(lines: readonly DeductionLine[], otherCents: number): DeductionLine[] {
  let room = lines.reduce((sum, d) => (d.capToPay || d.kind === "escrow_interest" ? sum : sum + cents(d.amount)), otherCents);
  return lines.flatMap((d) => {
    if (!d.capToPay) return [d];
    const owed = -cents(d.amount);
    const take = room <= 0 ? 0 : owed < room ? owed : room;
    room -= take;
    return take > 0 ? [{ deductionId: d.deductionId, advanceId: d.advanceId, kind: d.kind, label: d.label, basis: d.basis, amount: dollars(-take) }] : [];
  });
}

/** A draft's own choice of what a percent line covers, by line (loadLegId or loadId): none is the driver's. */
export type PercentChoices = Record<string, CoverKind[]>;
/** The charges a percent line covers: the line's own ticks, else the driver's agreement. */
export const coversOf = (l: Pick<SettlementLoad, "loadId" | "loadLegId" | "covers">, percent: PercentChoices | undefined): CoverKind[] => percent?.[lineKey(l)] ?? l.covers ?? [];
/** What a percent line's percent is taken of: the rate confirmation and the billed charges it covers. */
export const percentBase = (l: Pick<SettlementLoad, "rateConTotal" | "charges">, kinds: readonly CoverKind[]): number => dollars(cents(l.rateConTotal) + coveredCents(l.charges, kinds));

/** What a load or leg pays with nothing typed on it: the owed list and the phone's estimate. A company driver's hourly line has no pay until hours are typed. */
export function estimatedPay(l: SettlementLoad, workerType: "employee" | "contractor" | null): number | null {
  const isLeg = l.loadLegId != null;
  const miles = !isLeg && l.loggedMiles != null ? milesGapSummary(l.loggedMiles, l.loadedMiles, l.payMilesBasis ?? "logged").paidMiles : l.loadedMiles;
  return linePay(l.payKind, l.payRate, miles, workerType === "employee" ? null : l.assignedHours, percentBase(l, l.covers ?? []), l.legMiles ?? null, isLeg);
}

export function computeStatement(input: { loads: SettlementLoad[]; hours: Record<string, string>; adjustments: AdjustmentInput[]; fuel?: FuelLine[]; deductions?: DeductionLine[]; deductionErrors?: Record<string, string>; reimbursements?: readonly { receiptId: string; label: string; amount: number }[]; fuelRefunds?: readonly FuelRefund[]; workerType?: "employee" | "contractor" | null; notes?: readonly string[]; adjustmentLoads?: readonly AdjustmentLoad[]; percent?: PercentChoices }): Statement {
  const errors: Record<string, string> = { ...(input.deductionErrors ?? {}) };
  const blockers: string[] = [];
  const cautions: string[] = [];

  const lines: StatementLine[] = input.loads.map((l) => {
    const key = lineKey(l);
    const isLeg = l.loadLegId != null;
    let hours: number | null = null;
    let estimated = false;
    if (l.payKind === "hourly") {
      const typed = parseHours(input.hours[key]);
      if (typed.error) errors[`hours.${key}`] = typed.error;
      // A company driver is paid for hours worked (29 CFR 516.2(a)(7)): never the estimate the assignment was sent with.
      hours = typed.value ?? (input.workerType === "employee" ? null : l.assignedHours);
      estimated = typed.value == null && !typed.error && hours != null;
    }
    const kinds = l.payKind === "percent" ? coversOf(l, input.percent) : [];
    const base = percentBase(l, kinds);
    const taken = (l.charges ?? []).filter((c) => kinds.includes(c.kind) && c.amount !== 0);
    const gap = !isLeg && l.loggedMiles != null ? milesGapSummary(l.loggedMiles, l.loadedMiles, l.payMilesBasis ?? "logged") : null;
    const effectiveMiles = gap ? gap.paidMiles : l.loadedMiles;
    const amount = linePay(l.payKind, l.payRate, effectiveMiles, hours, base, l.legMiles ?? null, isLeg);
    return {
      loadId: l.loadId,
      ...(isLeg ? { loadLegId: l.loadLegId, legLabel: l.legLabel ?? null } : {}),
      ...(gap?.label ? { milesGap: gap.label } : {}),
      loadNumber: l.loadNumber,
      lane: l.legLabel ?? `${l.origin ?? "?"} → ${l.destination ?? "?"}`,
      deliveredAt: l.deliveredAt,
      basis: `${basisText(l.payKind, l.payRate, effectiveMiles, hours, base, l.legMiles ?? null, isLeg)}${taken.length > 0 ? ` (with ${[...new Set(taken.map((c) => coverLabel(c.kind).toLowerCase()))].join(", ")})` : ""}${estimated ? " (estimated)" : ""}`,
      payKind: l.payKind,
      payRate: l.payRate,
      hours,
      ...(estimated ? { estimated: true as const } : {}),
      ...(l.payKind === "percent" ? { percentOf: base } : {}),
      amount,
      brokerStatus: l.brokerStatus
    };
  });

  const adjustments: Adjustment[] = [];
  const rows = input.adjustments.slice(0, MAX_ADJUSTMENTS + 1);
  if (input.adjustments.length > MAX_ADJUSTMENTS) errors.adjustments = `${MAX_ADJUSTMENTS} adjustment lines at most.`;
  rows.slice(0, MAX_ADJUSTMENTS).forEach((r, i) => {
    const label = r.label.trim();
    if (label === "" && r.amount.trim() === "") return;
    const amount = parseAmount(r.amount);
    const type = isAdjustmentType(r.type) ? r.type : undefined;
    // A type says what it is for by itself; "Other", and one with no type, has to be said.
    if (label === "" && (!type || type === "other")) errors[`adj${i}.label`] = "Say what it is for.";
    else if (label.length > 40) errors[`adj${i}.label`] = "40 characters at most.";
    if (amount.error) errors[`adj${i}.amount`] = amount.error;
    else if (amount.value == null) errors[`adj${i}.amount`] = "Type the amount. A deduction is negative.";
    else if (type) {
      const problem = adjustmentProblem(type, amount.value, input.workerType === "employee" ? "employee" : "contractor");
      if (problem) errors[`adj${i}.type`] = problem;
    }
    const load = r.loadId ? (input.adjustmentLoads ?? []).find((l) => l.loadId === r.loadId) : undefined;
    if (r.loadId && !load) errors[`adj${i}.load`] = "Pick a load of theirs from the list, or none.";
    if (!["label", "amount", "type", "load"].some((k) => errors[`adj${i}.${k}`]) && amount.value != null)
      adjustments.push({ label: label || adjustmentLabel(type) || "", amount: amount.value, ...(type ? { type } : {}), ...(load ? { loadId: load.loadId, loadNumber: load.loadNumber } : {}) });
  });

  for (const r of input.reimbursements ?? []) adjustments.push({ label: r.label, amount: r.amount, receiptId: r.receiptId });
  for (const f of input.fuelRefunds ?? []) adjustments.push({ label: f.label, amount: f.amount, fuelRefundId: f.fuelId });

  const loadsCents = lines.reduce((sum, l) => sum + (l.amount == null ? 0 : cents(l.amount)), 0);
  const adjustmentCents = adjustments.reduce((sum, a) => sum + cents(a.amount), 0);
  const fuel = input.fuel ?? [];
  const fuelCents = fuel.reduce((sum, f) => sum + cents(f.amount), 0);
  const receiptCents = adjustments.reduce((sum, a) => sum + (a.receiptId ? cents(a.amount) : 0), 0);
  const deductions = capCarried(input.deductions ?? [], loadsCents - fuelCents + adjustmentCents - receiptCents);
  const deductionCents = deductions.reduce((sum, d) => sum + cents(d.amount), 0);
  const totalCents = loadsCents - fuelCents + adjustmentCents + deductionCents;
  const needsConfirm = needsNegativeConfirm(totalCents);

  for (const l of lines) {
    const key = lineKey(l);
    if (l.amount == null && !errors[`hours.${key}`]) {
      blockers.push(l.payKind === "hourly" ? `Enter the hours for ${l.loadNumber ?? "an hourly load"}.${input.workerType === "employee" && input.loads.some((x) => lineKey(x) === key && x.assignedHours != null) ? " A company driver is paid for the hours worked, not the estimate." : ""}` : `Record leg miles for ${l.loadNumber ?? "a relay leg"}.`);
    }
  }
  // Percent legs of one load are paid a share of it by their miles, so together they cannot come to more than the whole load's share: the miles are wrong, or one leg's is a detour the percent
  // does not pay for. Refused until a person corrects them (Q-H), never scaled down quietly.
  const checked = new Set<string>();
  for (const l of input.loads) {
    if (!l.percentLegs || checked.has(l.loadId)) continue;
    checked.add(l.loadId);
    const tenths = (n: number) => Math.round(n * 10);
    const miles = l.percentLegs.reduce((sum, p) => sum + tenths(p.miles ?? 0), 0);
    if (l.loadedMiles > 0 && miles > tenths(l.loadedMiles))
      blockers.push(`${l.loadNumber ?? "A relay load"}: its percent legs come to ${milesText(miles / 10)}, more than the load's ${milesText(l.loadedMiles)} (${l.percentLegs.map((p) => `${p.label} ${p.miles == null ? "no miles" : milesText(p.miles)}`).join(", ")}). Correct the miles that are wrong.`);
  }
  if (Object.keys(errors).length > 0) blockers.unshift("Fix what is marked.");
  if (lines.length === 0 && adjustments.length === 0 && !deductions.some((d) => d.kind === "escrow_release" || d.kind === "escrow_interest")) blockers.push("There is nothing to pay on this statement.");

  cautions.push(...(input.notes ?? []));
  const employee = input.workerType === "employee";
  // Said once every line has its pay: before that the total is not the statement's.
  if (employee && lines.length + adjustments.length > 0 && lines.every((l) => l.amount != null)) blockers.push(...employeeBlockers(statementRows({ lines, fuel, adjustments, deductions })));

  if (needsConfirm && !employee)
    cautions.push(`What comes off is more than the pay, which takes this statement below zero, to a negative amount: the driver ends up owing ${usd(dollars(-totalCents), 2)}. Finalizing it needs you to confirm that; the shortfall is then carried forward and taken back on their next statements, as far as each one covers it.`);
  else if (totalCents === 0 && !employee && blockers.length === 0) cautions.push("This statement comes to $0.00, so there is nothing to pay. Finalizing it settles it.");
  const guessed = lines.filter((l) => l.estimated);
  const needsEstimateOk = guessed.length > 0;
  if (needsEstimateOk) cautions.push(`${guessed.map((l) => l.loadNumber ?? "An hourly load").join(", ")}: estimated hours, not entered. Type the hours, or tick that the estimate is right when you finalize.`);
  const bare = input.loads.filter((l) => l.noPod).length;
  if (bare > 0) cautions.push(`${bare} of these ${bare === 1 ? "loads was" : "loads were"} delivered with no proof of delivery, and none has come in since.`);
  const unbilled = input.loads.filter((l) => l.payKind === "percent" && l.brokerStatus === "not_invoiced" && (l.charges ?? []).length === 0 && coversOf(l, input.percent).length > 0).length;
  if (unbilled > 0) cautions.push(`${unbilled} percent ${unbilled === 1 ? "load is" : "loads are"} not invoiced yet, so the charges the percent covers are not in it. What is billed later is paid as an adjustment.`);
  for (const a of adjustments) {
    const kind = a.type && a.loadId ? COVERED_BY[a.type as keyof typeof COVERED_BY] : undefined;
    if (kind && input.loads.some((l) => l.loadId === a.loadId && l.payKind === "percent" && coversOf(l, input.percent).includes(kind) && (l.charges ?? []).some((c) => c.kind === kind && c.amount > 0)))
      cautions.push(`${a.loadNumber ?? "A load"}: ${coverLabel(kind).toLowerCase()} is in the percent and on a line of its own, so it is paid twice.`);
  }
  const short = lines.filter((l) => l.brokerStatus === "paid_short").length;
  if (short > 0) cautions.push(`${short} of these ${short === 1 ? "loads was" : "loads were"} paid short by the customer. A percent is worked on the agreed rate, so the driver is paid on the full rate; adjust it below if you share the loss.`);
  const unpaid = lines.filter((l) => l.brokerStatus !== "paid" && l.brokerStatus !== "paid_short").length;
  if (unpaid > 0) cautions.push(`${unpaid} of these ${unpaid === 1 ? "loads is" : "loads are"} not paid by the customer yet. Pay the driver on your own terms; the statement does not wait for it.`);

  const backCents = receiptCents;
  const refundCents = adjustments.reduce((sum, a) => sum + (a.fuelRefundId ? cents(a.amount) : 0), 0);
  if (refundCents > 0) cautions.push(`${usd(dollars(refundCents), 2)} of this is fuel card purchases the card voided after an earlier statement took them off: paid back here, once.`);
  if (backCents > 0) cautions.push(`${usd(dollars(backCents), 2)} of this is receipts paid back, not wages. Sent to payroll, it goes as a reimbursement apart from the wages, so it is not taxed as pay.`);

  return { lines, adjustments, fuel, fuelTotal: dollars(fuelCents), loadsTotal: dollars(loadsCents), adjustmentsTotal: dollars(adjustmentCents), deductions, deductionsTotal: dollars(deductionCents), needsConfirm, needsEstimateOk, total: dollars(totalCents), errors, blockers, cautions };
}

// ── The period ─────────────────────────────────────────────────────────────────────────────────

export const MAX_PERIOD_DAYS = 92;

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
const utcDay = (ymd: string): number | null => {
  const m = YMD.exec(ymd);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const back = new Date(t);
  return back.getUTCFullYear() === Number(m[1]) && back.getUTCMonth() === Number(m[2]) - 1 && back.getUTCDate() === Number(m[3]) ? t : null;
};
const ymdOfUtc = (t: number) => new Date(t).toISOString().slice(0, 10);
export const addDays = (ymd: string, days: number): string => ymdOfUtc((utcDay(ymd) ?? 0) + days * 86_400_000);

/** The Dallas calendar date an instant falls on. */
export const dallasDay = (ms: number, tz?: string): string => toCentralLocal(ms, tz).slice(0, 10);

export type PeriodCheck = { ok: true; start: string; end: string } | { ok: false; errors: { start?: string; end?: string } };

export function validatePeriod(start: string, end: string): PeriodCheck {
  const errors: { start?: string; end?: string } = {};
  const a = utcDay(start.trim());
  const b = utcDay(end.trim());
  if (a == null) errors.start = "A real date.";
  if (b == null) errors.end = "A real date.";
  if (a != null && b != null) {
    if (b < a) errors.end = "The last day cannot be before the first.";
    else if ((b - a) / 86_400_000 + 1 > MAX_PERIOD_DAYS) errors.end = `A statement covers ${MAX_PERIOD_DAYS} days at most.`;
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, start: start.trim(), end: end.trim() };
}

/** From midnight at the start of the first day to midnight at the end of the last, on the Dallas clock. */
/** `tz` is the carrier's own zone: the server passes the workspace's stored zone, because which statement a load lands on is money and must not follow a browser cookie. */
export function periodBounds(start: string, end: string, tz?: string): { from: Date; to: Date } | null {
  const from = parseCentralLocal(`${start}T00:00`, tz);
  const to = parseCentralLocal(`${addDays(end, 1)}T00:00`, tz);
  return from == null || to == null ? null : { from: new Date(from), to: new Date(to) };
}

const monthDay = (ymd: string) => new Date(utcDay(ymd) ?? 0).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
/** "Oct 12 to Oct 25, 2026". */
export function periodText(start: string, end: string): string {
  return `${monthDay(start)} to ${monthDay(end)}, ${end.slice(0, 4)}`;
}

export type PeriodPreset = { key: string; label: string; start: string; end: string };

/** The periods a dispatcher usually settles: last week, last two weeks, this month so far, last month. Weeks run Monday to Sunday. */
export function periodPresets(now: number, tz?: string): PeriodPreset[] {
  const today = dallasDay(now, tz);
  const dow = new Date(utcDay(today) ?? 0).getUTCDay(); // 0 is Sunday
  const monday = addDays(today, -((dow + 6) % 7));
  const firstOfMonth = `${today.slice(0, 7)}-01`;
  const lastOfPrevious = addDays(firstOfMonth, -1);
  return [
    { key: "week", label: "Last week", start: addDays(monday, -7), end: addDays(monday, -1) },
    { key: "two-weeks", label: "Last two weeks", start: addDays(monday, -14), end: addDays(monday, -1) },
    { key: "month-so-far", label: "This month so far", start: firstOfMonth, end: today },
    { key: "last-month", label: "Last month", start: `${lastOfPrevious.slice(0, 7)}-01`, end: lastOfPrevious }
  ];
}

/** A period that covers a driver's unsettled deliveries, oldest to newest, trimmed to the longest a statement can be (the newest days win). */
export function periodCovering(deliveredAt: Array<Date | string>, tz?: string): { start: string; end: string } | null {
  if (deliveredAt.length === 0) return null;
  let minMs = Infinity;
  let maxMs = -Infinity;
  for (const d of deliveredAt) {
    const ms = typeof d === "string" ? new Date(d).getTime() : d.getTime();
    if (ms < minMs) minMs = ms;
    if (ms > maxMs) maxMs = ms;
  }
  if (!Number.isFinite(minMs)) return null;
  const oldest = dallasDay(minMs, tz);
  const end = minMs === maxMs ? oldest : dallasDay(maxMs, tz);
  const earliestAllowed = addDays(end, -(MAX_PERIOD_DAYS - 1));
  return { start: oldest < earliestAllowed ? earliestAllowed : oldest, end };
}

// ── Statement rows (docs/MONEY_PLAN.md, Wave 4 step 1, rule J) ──────────────────────────────────

/** Where each kind of line starts in a statement's order, so the rows keep the statement's own order (loads, then fuel, then adjustments) and the backfill numbers them the same way. */
export const ROW_SORT = { load: 0, fuel: 10000, adjustment: 20000, reimbursement: 20000, fuel_refund: 20000, deduction: 30000, escrow: 30000, escrow_release: 30000, advance_repaid: 30000, escrow_interest: 30000 } as const;
export type RowKind = keyof typeof ROW_SORT;

/** One frozen row: signed (pay positive, money off negative), in dollars to the cent. */
export type StatementRow = {
  sort: number;
  kind: RowKind;
  label: string;
  basis: string | null;
  amount: number;
  loadId: string | null;
  loadNumber: string | null;
  deliveredAt: string | null;
  payKind: PayKind | null;
  payRate: number | null;
  hours: number | null;
  fuelTransactionId: string | null;
  gallons: number | null;
  deductionId: string | null;
  advanceId: string | null;
  adjustmentType: AdjustmentType | null;
};

const none = { loadId: null, loadNumber: null, deliveredAt: null, payKind: null, payRate: null, hours: null, fuelTransactionId: null, gallons: null, deductionId: null, advanceId: null, adjustmentType: null };

/** A statement as the rows it is frozen into. Their amounts add up to `statement.total` to the cent. */
export function statementRows(st: Pick<Statement, "lines" | "fuel" | "adjustments"> & { deductions?: DeductionLine[] }): StatementRow[] {
  return [
    ...st.lines.map((l, i): StatementRow => ({ ...none, sort: ROW_SORT.load + i, kind: "load", label: `${l.loadNumber ?? "Load"}, ${l.lane}`, basis: l.basis, amount: round2(l.amount ?? 0), loadId: l.loadId, loadNumber: l.loadNumber, deliveredAt: l.deliveredAt, payKind: l.payKind, payRate: l.payRate, hours: l.hours })),
    ...st.fuel.map((f, i): StatementRow => ({ ...none, sort: ROW_SORT.fuel + i, kind: "fuel", label: `Fuel card${f.location ? `, ${f.location}` : ""}`, basis: f.on, amount: -round2(f.amount), loadNumber: f.loadNumber, fuelTransactionId: f.id, gallons: f.gallons })),
    ...st.adjustments.map((a, i): StatementRow => ({ ...none, sort: ROW_SORT.adjustment + i, kind: a.receiptId ? "reimbursement" : a.fuelRefundId ? "fuel_refund" : "adjustment", label: a.label, basis: null, amount: round2(a.amount), fuelTransactionId: a.fuelRefundId ?? null, loadId: a.loadId ?? null, loadNumber: a.loadNumber ?? null, adjustmentType: a.receiptId || a.fuelRefundId ? null : (a.type ?? null) })),
    // Deductions, escrow held and escrow released share one block, in the statement's order.
    ...(st.deductions ?? []).map((d, i): StatementRow => ({ ...none, sort: ROW_SORT[d.kind] + i, kind: d.kind, label: d.label, basis: d.basis, amount: round2(d.amount), deductionId: d.deductionId, advanceId: d.advanceId }))
  ];
}

/**
 * What a statement pays, line by line, as one string: each load or leg with its amount, each fuel purchase, adjustment, receipt and deduction with theirs. Finalize compares it with the one the
 * person was looking at, so a statement that changed under them is refused even when it still comes to the same total (one load swapped for another that pays the same).
 */
export function statementFingerprint(st: Pick<Statement, "lines" | "adjustments" | "fuel"> & { deductions?: DeductionLine[] }): string {
  const c = (n: number | null | undefined) => (n == null ? "-" : String(cents(n)));
  return [
    ...st.lines.map((l) => `L:${lineKey(l)}:${c(l.amount)}`),
    ...st.fuel.map((f) => `F:${f.id}:${c(f.amount)}`),
    ...st.adjustments.map((a) => `A:${a.receiptId ?? a.fuelRefundId ?? [a.type ?? "", a.loadId ?? "", a.label].join("/")}:${c(a.amount)}`),
    ...(st.deductions ?? []).map((d) => `D:${d.kind}:${d.deductionId ?? d.advanceId ?? (d.kind === "escrow_interest" ? d.label : "")}:${c(d.amount)}`)
  ].join("|");
}

/**
 * A final statement as payroll needs it (settlements plan 1.2): not one mixed total but its parts, from its frozen rows. `wages` is pay for the loads and the typed adjustments (taxable for an
 * employee, 1099 pay for a contractor); `reimbursements` is receipts paid back (money back, never wages: an accountable-plan reimbursement, 26 CFR 1.62-2); `other` is everything that comes off
 * or goes back after that, signed: fuel card purchases, deductions, escrow held or released, advances repaid. The three come to the statement's total to the cent; payroll is refused the
 * statement when they do not. Cents.
 */
export type PayrollParts = { wagesCents: number; reimbursementCents: number; otherCents: number };
const WAGE_ROWS: ReadonlySet<string> = new Set(["load", "adjustment"]);
export function payrollParts(rows: ReadonlyArray<{ kind: string; amount: number; adjustmentType?: string | null }>): PayrollParts {
  let wagesCents = 0;
  let reimbursementCents = 0;
  let otherCents = 0;
  for (const r of rows) {
    const c = cents(r.amount);
    // A company driver's post-tax deduction comes off after wages (Payroll Q11): it never lowers what is taxed.
    if (r.adjustmentType === "post_tax_deduction") otherCents += c;
    else if (WAGE_ROWS.has(r.kind)) wagesCents += c;
    else if (r.kind === "reimbursement") reimbursementCents += c;
    else otherCents += c;
  }
  return { wagesCents, reimbursementCents, otherCents };
}

/** What the rows come to, in cents: the parity check against the statement's total. */
export const rowsTotalCents = (rows: Array<{ amount: number }>) => rows.reduce((sum, r) => sum + cents(r.amount), 0);

/** A statement as it was frozen: the same totals the editor shows, from the stored lines and adjustments. */
export function statementOf(lines: StatementLine[], adjustments: Adjustment[], fuel: FuelLine[] = [], deductions: DeductionLine[] = []): Statement {
  const loadsCents = lines.reduce((sum, l) => sum + (l.amount == null ? 0 : cents(l.amount)), 0);
  const adjustmentCents = adjustments.reduce((sum, a) => sum + cents(a.amount), 0);
  const fuelCents = fuel.reduce((sum, f) => sum + cents(f.amount), 0);
  const deductionCents = deductions.reduce((sum, d) => sum + cents(d.amount), 0);
  const totalCents = loadsCents - fuelCents + adjustmentCents + deductionCents;
  return { lines, adjustments, fuel, fuelTotal: dollars(fuelCents), loadsTotal: dollars(loadsCents), adjustmentsTotal: dollars(adjustmentCents), deductions, deductionsTotal: dollars(deductionCents), needsConfirm: false, needsEstimateOk: false, total: dollars(totalCents), errors: {}, blockers: [], cautions: [] };
}

/** Whether a statement is net pay (something came off or was paid back on it) rather than gross pay: fuel, a deduction, escrow, an advance repaid or escrow released. */
export const isNetPay = (st: Pick<Statement, "fuel" | "deductions">): boolean => st.fuel.length > 0 || st.deductions.length > 0;

/**
 * The word over a statement's total: "Net pay" when something came off, "Total" when money paid back (a receipt, a fuel card refund) is in it, which is never pay, or when it
 * comes to less than nothing, which is not pay either, and "Gross pay" otherwise. The page, the editor and the PDF ("Total to ...") say the same.
 */
export function totalLabel(st: Pick<Statement, "fuel" | "deductions"> & { adjustments?: readonly Adjustment[]; total?: number }): string {
  if (isNetPay(st)) return "Net pay";
  if (st.total != null && st.total < 0) return "Total";
  return (st.adjustments ?? []).some((a) => a.receiptId || a.fuelRefundId) ? "Total" : "Gross pay";
}

/** The line under a statement's total, naming only what is on it: the editor, the draft's printed sheet and the finalized sheet all say the same.
 *  A receipt paid back (sync plan Step 5b) is money back, never pay: a statement carrying one is never called "Gross pay", and the note says the receipts are not pay. */
export function payNote(st: Pick<Statement, "fuel" | "deductions"> & { adjustments?: readonly Adjustment[] }): string {
  const receipts = (st.adjustments ?? []).some((a) => a.receiptId);
  const refunds = (st.adjustments ?? []).some((a) => a.fuelRefundId);
  const back = receipts || refunds;
  const what = receipts && refunds ? "receipts and fuel card refunds" : refunds ? "fuel card refunds" : "receipts";
  const adjustments = back ? `plus the adjustments and ${what} paid back (money back, not pay)` : "plus the adjustments";
  if (!isNetPay(st)) return back ? `Pay for the loads, ${adjustments} above.` : "Gross pay for the loads and adjustments above.";
  const has = (k: string) => st.deductions.some((d) => d.kind === k);
  const parts = ["pay for the loads", ...(st.fuel.length > 0 ? ["less the fuel card purchases"] : []), adjustments];
  if (has("deduction") || has("escrow")) parts.push("less the deductions and escrow held");
  if (has("advance_repaid")) parts.push("less the advance repaid");
  if (has("escrow_release")) parts.push("plus the escrow released");
  if (has("escrow_interest")) parts.push("plus the interest on the escrow held");
  return `Net pay: ${parts.join(", ")} above.`;
}

/** What a deduction-step row is called in a file or on a sheet: "Deduction", "Escrow held", "Escrow released". */
export const deductionRowLabel = (kind: DeductionLine["kind"]) => DEDUCTION_ROW_LABEL[kind];
