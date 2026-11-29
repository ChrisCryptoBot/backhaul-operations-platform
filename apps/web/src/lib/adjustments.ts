/**
 * What a typed adjustment on a driver's statement is for (settlements plan 4.1). Pure: the editor, the server and the books read this one list. A type decides the sign, whether a company driver can
 * have it, and how it is counted: a chargeback never lowers a contractor's 1099 box 1 (gross before chargebacks, Payroll Q4) while a correction of pay does; a company driver's post-tax deduction
 * comes off after wages (Payroll Q11) while a wage correction lowers them. An adjustment with no type is one typed before there were types, and counts as it did then.
 */
export const ADJUSTMENT_TYPES = [
  { key: "bonus", label: "Bonus", sign: "plus", who: "both" },
  { key: "detention", label: "Detention", sign: "plus", who: "both" },
  { key: "layover", label: "Layover", sign: "plus", who: "both" },
  { key: "extra_stop", label: "Extra stop", sign: "plus", who: "both" },
  { key: "tarp", label: "Tarp", sign: "plus", who: "both" },
  { key: "breakdown", label: "Breakdown", sign: "plus", who: "both" },
  { key: "tonu", label: "TONU", sign: "plus", who: "both" },
  { key: "chargeback", label: "Chargeback", sign: "minus", who: "contractor" },
  { key: "correction", label: "Correction", sign: "either", who: "contractor" },
  { key: "wage_correction", label: "Wage correction", sign: "either", who: "employee" },
  { key: "post_tax_deduction", label: "Post-tax deduction", sign: "minus", who: "employee" },
  { key: "other", label: "Other", sign: "either", who: "both" }
] as const;
export type AdjustmentType = (typeof ADJUSTMENT_TYPES)[number]["key"];
type Def = { key: AdjustmentType; label: string; sign: "plus" | "minus" | "either"; who: "both" | "contractor" | "employee" };
const DEFS: ReadonlyMap<string, Def> = new Map(ADJUSTMENT_TYPES.map((t) => [t.key, t as Def]));

export const isAdjustmentType = (v: unknown): v is AdjustmentType => typeof v === "string" && DEFS.has(v);
export const adjustmentLabel = (t: string | null | undefined): string | null => (t ? (DEFS.get(t)?.label ?? null) : null);
/** The types a driver can have, in the order a person reads them. */
export const adjustmentTypesFor = (workerType: "employee" | "contractor"): Def[] => [...DEFS.values()].filter((d) => d.who === "both" || d.who === workerType);

/**
 * What is wrong with a type for this driver and amount, or null. A company driver's pay is lowered only by a wage correction (it lowers the wages payroll taxes) or a post-tax deduction (it does
 * not): "Other" cannot say which.
 */
export function adjustmentProblem(type: AdjustmentType, amount: number, workerType: "employee" | "contractor"): string | null {
  const d = DEFS.get(type)!;
  if (d.who !== "both" && d.who !== workerType) return workerType === "employee" ? `A company driver's statement cannot carry a ${d.label.toLowerCase()}.` : `${d.label} is for a company driver (W-2).`;
  if (d.sign === "plus" && amount < 0) return `${d.label} adds to pay: type it without a minus.`;
  if (d.sign === "minus" && amount > 0) return `A ${d.label.toLowerCase()} comes off: type it with a minus.`;
  if (workerType === "employee" && type === "other" && amount < 0) return "Pick Wage correction (it lowers wages) or Post-tax deduction (it comes off after).";
  return null;
}

/** How an adjustment reads on a sheet: "Detention · L-1042", "Detention · L-1042: second dock", "Bonus: safety". */
export function adjustmentText(a: { label: string; type?: string | null; loadNumber?: string | null }): string {
  const type = adjustmentLabel(a.type);
  if (!type) return a.label;
  const head = a.loadNumber ? `${type} · ${a.loadNumber}` : type;
  return a.label === "" || a.label.toLowerCase() === type.toLowerCase() ? head : `${head}: ${a.label}`;
}
