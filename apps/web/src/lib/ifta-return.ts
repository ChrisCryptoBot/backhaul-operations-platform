import { Prisma } from "@prisma/client";
import { CA_IFTA_PROVINCES, isCanadian, isIftaUsMember, isNonIftaMiles, PRODUCT_LABEL, STATUS_LABEL, US_STATES, type FuelProduct, type FuelStatus } from "@/lib/fuel-normalize";

/**
 * A quarter's IFTA return, worked out (money plan Wave 5 step 6). Pure and exact (Prisma.Decimal throughout, never a float), so the screen, the CSV, the audit and a filed return (steps 7 and 8)
 * all read one answer.
 *
 *   Fleet MPG        = all miles ÷ ALL settled road diesel put in the trucks (tax paid at the pump AND bulk fuel with no tax paid).
 *   Per jurisdiction: taxable gallons = its miles ÷ fleet MPG
 *                     tax-paid gallons = settled road diesel bought there with tax paid
 *                     net = taxable − tax-paid (whole gallons; negative is a credit)
 *                     tax = net × rate            (a credit when net is negative)
 *                     surcharge = taxable × surcharge rate (no credit for fuel bought)
 * Reefer diesel, DEF, gasoline, other, and anything pending, declined or void are not IFTA fuel and count nowhere. A jurisdiction is on the return when it has miles OR tax-paid fuel (a fill in a
 * state the trucks drove no miles in is still a credit, and needs its rate). Canadian fuel and province miles are not on it (Canada is held, IFTA review Q1): they are the
 * canada_activity blocker, so a quarter with any never reads as fileable (B3).
 *
 * Only IFTA members get a line (IFTA review B2): Alaska, Hawaii, DC and the three Canadian territories are not members. Their miles still count in total miles and the fleet MPG (Articles R266:
 * total distance, taxable or not) and are named as non-IFTA miles; their fuel counts toward MPG when it is US fuel, and earns no credit. Territory fuel stays with Canada (isCanadian).
 *
 * Rounding lives in IFTA_ROUNDING and the three helpers below, nowhere else: MPG to 2 places, gallons whole, money to the cent per jurisdiction, then summed. To be confirmed with an accountant
 * before a real filing. With no road diesel at all there is no MPG and no taxable gallons: a blocker, never a made-up MPG.
 */
export const IFTA_ROUNDING = { mpgPlaces: 2, gallonPlaces: 0, moneyPlaces: 2, mode: Prisma.Decimal.ROUND_HALF_UP } as const;
const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
export const roundMpg = (v: Prisma.Decimal.Value) => D(v).toDecimalPlaces(IFTA_ROUNDING.mpgPlaces, IFTA_ROUNDING.mode);
export const roundGallons = (v: Prisma.Decimal.Value) => D(v).toDecimalPlaces(IFTA_ROUNDING.gallonPlaces, IFTA_ROUNDING.mode);
export const roundMoney = (v: Prisma.Decimal.Value) => D(v).toDecimalPlaces(IFTA_ROUNDING.moneyPlaces, IFTA_ROUNDING.mode);

export type ReturnMiles = { vehicleId: string; jurisdiction: string; miles: string; loadedMiles?: string };
export type ReturnFuel = { id: string; vehicleId: string | null; state: string | null; product: string; status: string; taxPaid: boolean; gallons: string | null };
export type ReturnRate = { jurisdiction: string; rate: string; surcharge: string; isSample: boolean };
export type ReturnTruck = { vehicleId: string; name: string | null; method: string | null; source: string | null };

export type BlockerCode = "missing_rate" | "no_fuel" | "no_miles" | "open_flags" | "fuel_no_state" | "fuel_no_truck" | "fuel_unknown_product" | "sample_rates" | "canada_activity";
export type Blocker = { code: BlockerCode; count: number; /** Jurisdictions or purchase ids the blocker is about. */ items: string[]; text: string };

export type ReturnLine = {
  jurisdiction: string;
  name: string;
  miles: string;
  taxableGallons: string | null;
  taxPaidGallons: string;
  netGallons: string | null;
  rate: string | null;
  surchargeRate: string | null;
  tax: string | null;
  surcharge: string | null;
  total: string | null;
};

export type TruckDetail = {
  vehicleId: string;
  name: string | null;
  /** Where its miles came from: ELD or routed, and the company. Null when it has fuel but no miles. */
  method: string | null;
  source: string | null;
  miles: string;
  milesByState: Array<{ jurisdiction: string; miles: string }>;
  /** All settled road diesel (tax paid and bulk), and the tax-paid part by state. */
  gallons: string;
  bulkGallons: string;
  taxPaidByState: Array<{ jurisdiction: string; gallons: string }>;
  /** Its own miles to the gallon, for checking only (the return uses the fleet's). */
  mpg: string | null;
  purchases: number;
};

export type IftaReturnMath = {
  miles: string;
  gallons: string;
  taxPaidGallons: string;
  bulkGallons: string;
  mpg: string | null;
  lines: ReturnLine[];
  tax: string | null;
  surcharge: string | null;
  total: string | null;
  trucks: TruckDetail[];
  blockers: Blocker[];
  /** Miles in a jurisdiction outside IFTA (AK, HI, DC, the territories): in `miles` and the MPG, on no line. */
  nonIfta: { miles: string; jurisdictions: Array<{ jurisdiction: string; miles: string }> };
  /** Counted and left off: Canadian fuel (Canada is held), and purchases that are not IFTA fuel or not settled. */
  notes: { canadaGallons: string; notFuel: number; notSettled: number };
  /** Province miles and all Canadian road diesel (territories' fuel included), held off the return: the canada_activity blocker (IFTA review B3). */
  canada: { miles: string; gallons: string; jurisdictions: string[] };
};

const ZERO = () => D(0);
const sum = <T>(xs: readonly T[], f: (x: T) => Prisma.Decimal.Value) => xs.reduce((s, x) => s.plus(f(x)), ZERO());
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/** "1,234.5": a decimal to `places`, with thousands commas, never through a float. */
const grouped = (v: Prisma.Decimal, places: number) => {
  const [whole, frac] = v.toFixed(places).split(".");
  return `${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${frac ? `.${frac}` : ""}`;
};
/** The words of the canada_activity blocker. */
export const canadaBlockerText = (miles: Prisma.Decimal, gallons: Prisma.Decimal) =>
  `${grouped(miles, 1)} mi and ${grouped(gallons, 1)} gal in Canada: the desk does not work out Canadian fuel tax; file this quarter outside the desk.`;

/** Settled road diesel with gallons: the only fuel IFTA counts. */
export const isReturnFuel = (f: Pick<ReturnFuel, "product" | "status" | "gallons">) => f.status === "settled" && f.product === "road_diesel" && f.gallons != null && D(f.gallons).gt(0);
/** Whether a receipt is on the return: IFTA fuel bought outside Canada (Canada is held, IFTA review B3). */
export const isOnReturn = (f: Pick<ReturnFuel, "product" | "status" | "gallons" | "state">) => isReturnFuel(f) && !isCanadian(f.state);

/** Why a fuel receipt is or is not on the return, in the words the truck audit page and the Audit CSV share. */
export function receiptWhy(f: { counted: boolean; taxPaid: boolean; state: string | null; status: string; product: string }): string {
  if (f.counted) return !f.taxPaid ? "Yes, MPG only (bulk)" : isIftaUsMember(f.state) ? "Yes, credited" : f.state == null ? "Yes, MPG only (no state)" : "Yes, MPG only (non-IFTA)";
  if (f.status !== "settled") return `No, ${STATUS_LABEL[f.status as FuelStatus]?.toLowerCase() ?? f.status}`;
  if (f.product === "road_diesel" && isCanadian(f.state)) return "No, bought in Canada";
  return f.product === "road_diesel" ? "No, no gallons" : `No, ${PRODUCT_LABEL[f.product as FuelProduct]?.toLowerCase() ?? f.product}`;
}

/** Whether a mileage piece counts in the return's miles: a member's or a non-member's, never a province's (Canada is held). */
export const pieceCounted = (jurisdiction: string): boolean => isIftaUsMember(jurisdiction) || isNonIftaMiles(jurisdiction);
/** Where a mileage piece goes: a member's line, the non-IFTA miles (MPG only), or Canada, held (IFTA review B2, B3). */
export const pieceWhy = (jurisdiction: string): string => (isIftaUsMember(jurisdiction) ? "On the return" : isNonIftaMiles(jurisdiction) ? "Non-IFTA miles (MPG only)" : "No, Canada (held)");

export function iftaReturnMath(input: { miles: readonly ReturnMiles[]; fuel: readonly ReturnFuel[]; rates: readonly ReturnRate[]; trucks: readonly ReturnTruck[]; openFlags: { count: number; ids: string[] } }): IftaReturnMath {
  // Every mile the return counts: IFTA members' and non-members'. Canadian provinces are held (Q1), so not here.
  const miles = input.miles.filter((m) => isIftaUsMember(m.jurisdiction) || isNonIftaMiles(m.jurisdiction));
  const memberMiles = miles.filter((m) => isIftaUsMember(m.jurisdiction));
  const nonMemberMiles = miles.filter((m) => !isIftaUsMember(m.jurisdiction));
  const counted = input.fuel.filter(isReturnFuel);
  // isCanadian covers all 13 codes: territory fuel never lands in US gallons.
  const usFuel = counted.filter((f) => !isCanadian(f.state));
  const canada = counted.filter((f) => isCanadian(f.state));
  // Province miles: held with Canada. Territory miles are non-IFTA miles (above), never Canada's.
  const provinceMiles = input.miles.filter((m) => CA_IFTA_PROVINCES.includes(m.jurisdiction));
  // A credit only where IFTA collects: tax paid at a member state's pump.
  const taxPaid = usFuel.filter((f) => f.taxPaid && isIftaUsMember(f.state));

  const totalMiles = sum(miles, (m) => m.miles);
  // All road diesel into the trucks, tax paid or not, Canadian fills aside (their miles are not here either).
  const totalGallons = sum(usFuel, (f) => f.gallons!);
  const mpg = totalGallons.gt(0) && totalMiles.gt(0) ? roundMpg(totalMiles.div(totalGallons)) : null;

  const rates = new Map(input.rates.map((r) => [r.jurisdiction, r]));
  const milesBy = new Map<string, Prisma.Decimal>();
  for (const m of memberMiles) milesBy.set(m.jurisdiction, (milesBy.get(m.jurisdiction) ?? ZERO()).plus(m.miles));
  const nonBy = new Map<string, Prisma.Decimal>();
  for (const m of nonMemberMiles) nonBy.set(m.jurisdiction, (nonBy.get(m.jurisdiction) ?? ZERO()).plus(m.miles));
  const paidBy = new Map<string, Prisma.Decimal>();
  for (const f of taxPaid) paidBy.set(f.state!, (paidBy.get(f.state!) ?? ZERO()).plus(f.gallons!));
  const states = [...new Set([...[...milesBy].filter(([, v]) => v.gt(0)).map(([k]) => k), ...[...paidBy].filter(([, v]) => v.gt(0)).map(([k]) => k)])].sort();

  const lines: ReturnLine[] = states.map((j) => {
    const m = milesBy.get(j) ?? ZERO();
    const paid = roundGallons(paidBy.get(j) ?? 0);
    const r = rates.get(j);
    const taxable = mpg ? roundGallons(m.div(mpg)) : totalMiles.isZero() ? ZERO() : null;
    const net = taxable ? taxable.minus(paid) : null;
    const tax = net && r ? roundMoney(net.times(r.rate)) : null;
    const surcharge = taxable && r ? roundMoney(taxable.times(r.surcharge)) : null;
    return {
      jurisdiction: j,
      name: US_STATES[j] ?? j,
      miles: m.toFixed(1),
      taxableGallons: taxable?.toFixed(0) ?? null,
      taxPaidGallons: paid.toFixed(0),
      netGallons: net?.toFixed(0) ?? null,
      rate: r ? D(r.rate).toFixed(4) : null,
      surchargeRate: r ? D(r.surcharge).toFixed(4) : null,
      tax: tax?.toFixed(2) ?? null,
      surcharge: surcharge?.toFixed(2) ?? null,
      total: tax && surcharge ? tax.plus(surcharge).toFixed(2) : null
    };
  });
  const complete = lines.every((l) => l.total != null);
  const tax = complete ? sum(lines, (l) => l.tax!) : null;
  const surcharge = complete ? sum(lines, (l) => l.surcharge!) : null;

  // Blockers: what stands between this answer and a return that can be filed.
  const blockers: Blocker[] = [];
  const missing = states.filter((j) => !rates.has(j));
  if (missing.length > 0) blockers.push({ code: "missing_rate", count: missing.length, items: missing, text: `No tax rate for ${missing.join(", ")}. Import the quarter's rate table.` });
  if (totalMiles.gt(0) && totalGallons.isZero()) blockers.push({ code: "no_fuel", count: 0, items: [], text: "Miles but no settled road diesel: there is no fleet MPG to work taxable gallons from." });
  if (totalMiles.isZero() && totalGallons.gt(0)) blockers.push({ code: "no_miles", count: 0, items: [], text: "Road diesel bought but no miles kept for the quarter. Read ELD miles or route the trucks." });
  if (input.openFlags.count > 0) blockers.push({ code: "open_flags", count: input.openFlags.count, items: input.openFlags.ids, text: `${plural(input.openFlags.count, "fuel purchase has", "fuel purchases have")} an open exception flag. Clear or fix ${input.openFlags.count === 1 ? "it" : "them"} on Fuel.` });
  const ifta = input.fuel.filter((f) => f.status === "settled" && (f.product === "road_diesel" || f.product === "unknown"));
  const noState = ifta.filter((f) => f.state == null).map((f) => f.id);
  if (noState.length > 0) blockers.push({ code: "fuel_no_state", count: noState.length, items: noState, text: `${plural(noState.length, "settled fuel purchase has", "settled fuel purchases have")} no state, so no credit can go to it.` });
  const noTruck = ifta.filter((f) => f.vehicleId == null).map((f) => f.id);
  if (noTruck.length > 0) blockers.push({ code: "fuel_no_truck", count: noTruck.length, items: noTruck, text: `${plural(noTruck.length, "settled fuel purchase is", "settled fuel purchases are")} on no truck.` });
  const unknown = input.fuel.filter((f) => f.status === "settled" && f.product === "unknown").map((f) => f.id);
  if (unknown.length > 0) blockers.push({ code: "fuel_unknown_product", count: unknown.length, items: unknown, text: `${plural(unknown.length, "settled purchase does", "settled purchases do")} not say what was pumped: road diesel or not.` });
  // Canada is held (Q1): any province mile or Canadian gallon means the quarter is filed outside the desk, said here rather than left off silently (B3).
  const canadaMiles = sum(provinceMiles, (m) => m.miles);
  const canadaGallons = sum(canada, (f) => f.gallons!);
  const canadaPlaces = [...new Set([...provinceMiles.filter((m) => D(m.miles).gt(0)).map((m) => m.jurisdiction), ...canada.map((f) => f.state!)])].sort();
  if (canadaMiles.gt(0) || canadaGallons.gt(0)) blockers.push({ code: "canada_activity", count: canadaPlaces.length, items: canadaPlaces, text: canadaBlockerText(canadaMiles, canadaGallons) });
  const sample = states.filter((j) => rates.get(j)?.isSample);
  if (sample.length > 0) blockers.push({ code: "sample_rates", count: sample.length, items: sample, text: `Sample rates (made up, not for filing) for ${sample.join(", ")}.` });

  // Per truck: the audit trail behind the fleet numbers.
  const names = new Map(input.trucks.map((t) => [t.vehicleId, t]));
  const truckIds = [...new Set([...miles.map((m) => m.vehicleId), ...usFuel.flatMap((f) => (f.vehicleId ? [f.vehicleId] : []))])];
  const trucks: TruckDetail[] = truckIds
    .map((vehicleId) => {
      const mine = miles.filter((m) => m.vehicleId === vehicleId);
      const fuel = usFuel.filter((f) => f.vehicleId === vehicleId);
      const byState = new Map<string, Prisma.Decimal>();
      for (const m of mine) byState.set(m.jurisdiction, (byState.get(m.jurisdiction) ?? ZERO()).plus(m.miles));
      const paid = new Map<string, Prisma.Decimal>();
      for (const f of fuel.filter((x) => x.taxPaid && isIftaUsMember(x.state))) paid.set(f.state!, (paid.get(f.state!) ?? ZERO()).plus(f.gallons!));
      const m = sum(mine, (x) => x.miles);
      const g = sum(fuel, (x) => x.gallons!);
      const t = names.get(vehicleId);
      return {
        vehicleId,
        name: t?.name ?? null,
        method: t?.method ?? null,
        source: t?.source ?? null,
        miles: m.toFixed(1),
        milesByState: [...byState].sort(([a], [b]) => a.localeCompare(b)).map(([jurisdiction, v]) => ({ jurisdiction, miles: v.toFixed(1) })),
        gallons: g.toFixed(3),
        bulkGallons: sum(fuel.filter((x) => !x.taxPaid), (x) => x.gallons!).toFixed(3),
        taxPaidByState: [...paid].sort(([a], [b]) => a.localeCompare(b)).map(([jurisdiction, v]) => ({ jurisdiction, gallons: v.toFixed(3) })),
        mpg: g.gt(0) && m.gt(0) ? roundMpg(m.div(g)).toFixed(2) : null,
        purchases: fuel.length
      };
    })
    .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "") || a.vehicleId.localeCompare(b.vehicleId));

  return {
    miles: totalMiles.toFixed(1),
    gallons: totalGallons.toFixed(3),
    taxPaidGallons: sum(taxPaid, (f) => f.gallons!).toFixed(3),
    bulkGallons: sum(usFuel.filter((f) => !f.taxPaid), (f) => f.gallons!).toFixed(3),
    mpg: mpg?.toFixed(2) ?? null,
    lines,
    tax: tax?.toFixed(2) ?? null,
    surcharge: surcharge?.toFixed(2) ?? null,
    total: tax && surcharge ? tax.plus(surcharge).toFixed(2) : null,
    trucks,
    blockers,
    nonIfta: {
      miles: sum(nonMemberMiles, (m) => m.miles).toFixed(1),
      jurisdictions: [...nonBy].filter(([, v]) => v.gt(0)).sort(([a], [b]) => a.localeCompare(b)).map(([jurisdiction, v]) => ({ jurisdiction, miles: v.toFixed(1) }))
    },
    canada: { miles: canadaMiles.toFixed(1), gallons: canadaGallons.toFixed(3), jurisdictions: canadaPlaces },
    notes: {
      canadaGallons: canadaGallons.toFixed(3),
      notFuel: input.fuel.filter((f) => f.status === "settled" && f.product !== "road_diesel" && f.product !== "unknown").length,
      notSettled: input.fuel.filter((f) => f.status !== "settled").length
    }
  };
}

/**
 * A zero return (IFTA review MINOR 2, Articles R930.100: a return is due "even if no operations were conducted"): no miles, no road diesel, no line. Nothing is multiplied by a rate, so it files
 * with no rate table and no provisional confirmation, kept with rate state "none" (the migration's ifta_returns_zero_check pins its totals to 0).
 */
export const isZeroReturn = (r: { lines: readonly unknown[]; miles: string; gallons: string; canada: { miles: string; gallons: string } }): boolean =>
  r.lines.length === 0 && D(r.miles).isZero() && D(r.gallons).isZero() && D(r.canada.miles).isZero() && D(r.canada.gallons).isZero();

/** The last day of the month after the quarter ends (Q1 April 30, Q2 July 31, Q3 October 31, Q4 January 31 of the next year). YYYY-MM-DD, or null. */
export function iftaLastDay(quarter: string): string | null {
  const m = /^(\d{4})-Q([1-4])$/.exec(quarter);
  if (!m) return null;
  const q = parseInt(m[2]!, 10);
  const year = parseInt(m[1]!, 10) + (q === 4 ? 1 : 0);
  const month = q === 4 ? 1 : q * 3 + 1; // 1-based
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, "0")}-${String(last).padStart(2, "0")}`;
}

/**
 * When a quarter's return is due: the last day of the month after the quarter, or the Monday after when that day is a Saturday or Sunday (Articles R960.100: "the next business day"). Legal
 * holidays are not rolled (IFTA review Q7): none of April 30, July 31, October 31 or January 31 is a US federal holiday. YYYY-MM-DD, or null.
 */
export function iftaDueDate(quarter: string): string | null {
  const last = iftaLastDay(quarter);
  if (last == null) return null;
  const d = new Date(utcDay(last));
  const dow = d.getUTCDay();
  if (dow !== 0 && dow !== 6) return last;
  d.setUTCDate(d.getUTCDate() + (dow === 6 ? 2 : 1));
  return d.toISOString().slice(0, 10);
}

/** The weekend day a due date was moved from ("2026-10-31"), or null when the last day was a weekday. */
export function iftaDueMovedFrom(quarter: string): string | null {
  const last = iftaLastDay(quarter);
  return last != null && last !== iftaDueDate(quarter) ? last : null;
}

export type RateState = "none" | "sample" | "provisional" | "mixed" | "final";
/** Where the quarter's rate table stands, in one word: none, sample (any sample rate), all provisional, some final, or all final. */
export function rateState(count: number, final: number, sample: number): RateState {
  if (count === 0) return "none";
  if (sample > 0) return "sample";
  if (final === 0) return "provisional";
  return final === count ? "final" : "mixed";
}
export const RATE_STATE_LABEL: Record<RateState, string> = { none: "No rates", sample: "Sample rates", provisional: "Provisional", mixed: "Some final", final: "Final" };

const utcDay = (ymd: string) => Date.UTC(parseInt(ymd.slice(0, 4), 10), parseInt(ymd.slice(5, 7), 10) - 1, parseInt(ymd.slice(8, 10), 10));
/** How far a due date (YYYY-MM-DD) is from today (YYYY-MM-DD, the workspace's own day): whole days left, negative when past due. */
export const daysUntil = (due: string, today: string): number => (utcDay(due) - utcDay(today)) / 86_400_000;

/** Money for the return screen: "$13.80", "-$102.30" (a credit), or a dash. */
export const returnMoney = (s: string | null): string => {
  if (s == null) return "—";
  const neg = s.startsWith("-");
  const abs = D(neg ? s.slice(1) : s).toFixed(2);
  const [whole, cents] = abs.split(".");
  return `${neg ? "-" : ""}$${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${cents}`;
};

/** The quarter an instant falls in, in the workspace's own calendar ("2026-Q3"). */
export function quarterOf(d: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit" }).formatToParts(d);
  const year = parts.find((p) => p.type === "year")!.value;
  const month = parseInt(parts.find((p) => p.type === "month")!.value, 10);
  return `${year}-Q${Math.floor((month - 1) / 3) + 1}`;
}

/** What was filed, as the drift check reads it back (exact decimal strings, the snapshot's own places). */
export type FiledSnapshot = {
  miles: string;
  gallons: string;
  taxPaidGallons: string;
  bulkGallons: string;
  mpg: string | null;
  tax: string;
  surcharge: string;
  total: string;
  lines: Array<{ jurisdiction: string; miles: string; taxableGallons: string; taxPaidGallons: string; netGallons: string; rate: string; surchargeRate: string; tax: string; surcharge: string; total: string }>;
};

export type DriftField = { field: string; label: string; filed: string | null; now: string | null; delta: string | null };
export type ReturnDrift = { changed: boolean; header: DriftField[]; lines: Array<{ jurisdiction: string; kind: "changed" | "added" | "removed"; fields: DriftField[] }> };

const HEADER_FIELDS = [
  ["miles", "Miles"],
  ["gallons", "Road diesel gallons"],
  ["taxPaidGallons", "Tax-paid gallons"],
  ["bulkGallons", "Bulk gallons"],
  ["mpg", "Fleet MPG"],
  ["tax", "Tax"],
  ["surcharge", "Surcharge"],
  ["total", "Total"]
] as const;
const LINE_FIELDS = [
  ["miles", "Miles"],
  ["taxableGallons", "Taxable gallons"],
  ["taxPaidGallons", "Tax-paid gallons"],
  ["netGallons", "Net gallons"],
  ["rate", "Rate"],
  ["surchargeRate", "Surcharge rate"],
  ["tax", "Tax"],
  ["surcharge", "Surcharge"],
  ["total", "Total"]
] as const;

const same = (a: string | null, b: string | null) => (a == null || b == null ? a === b : D(a).equals(b));
const field = (key: string, label: string, filed: string | null, now: string | null): DriftField => ({ field: key, label, filed, now, delta: filed != null && now != null ? D(now).minus(filed).toString() : null });

/**
 * What changed between a filed return and the same quarter worked out now (late receipts settled, a rate replaced, miles re-read): every header figure and jurisdiction field that differs,
 * jurisdictions that appeared or left, each with the filed number, the number now and the change. Equal as exact decimals counts as unchanged ("13.8" and "13.80" are the same).
 */
type LineKey = (typeof LINE_FIELDS)[number][0];
type HeaderKey = (typeof HEADER_FIELDS)[number][0];
/** The return as worked out now, only what the drift check compares (a live IftaReturnMath fits). */
export type LiveForDrift = Record<HeaderKey, string | null> & { lines: ReadonlyArray<Record<LineKey, string | null> & { jurisdiction: string }> };

export function returnDrift(filed: FiledSnapshot, live: LiveForDrift): ReturnDrift {
  const header = HEADER_FIELDS.filter(([k]) => !same(filed[k], live[k])).map(([k, label]) => field(k, label, filed[k], live[k]));
  const was = new Map(filed.lines.map((l) => [l.jurisdiction, l]));
  const now = new Map(live.lines.map((l) => [l.jurisdiction, l]));
  const lines: ReturnDrift["lines"] = [];
  for (const j of [...new Set([...was.keys(), ...now.keys()])].sort()) {
    const a = was.get(j);
    const b = now.get(j);
    if (a && !b) lines.push({ jurisdiction: j, kind: "removed", fields: LINE_FIELDS.map(([k, label]) => field(k, label, a[k], null)) });
    else if (!a && b) lines.push({ jurisdiction: j, kind: "added", fields: LINE_FIELDS.map(([k, label]) => field(k, label, null, b[k])) });
    else if (a && b) {
      const fields = LINE_FIELDS.filter(([k]) => !same(a[k], b[k])).map(([k, label]) => field(k, label, a[k], b[k]));
      if (fields.length > 0) lines.push({ jurisdiction: j, kind: "changed", fields });
    }
  }
  return { changed: header.length > 0 || lines.length > 0, header, lines };
}
