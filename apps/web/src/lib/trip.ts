import { MAX_WAIT_MINUTES } from "./detention-evidence";
import { readWhole } from "./numbers";
import { LOAD_LIMITS } from "./load-limits";
import { parseCentralLocal } from "./zoned";

/**
 * What a dispatcher enters for a driver who is not entering it on the phone: the pickup (when they arrived, how long they waited, the seal),
 * the delivery (arrival and wait at each stop, when it was delivered, whether there is proof of delivery, what it cost) and the expenses on
 * their own. Checked here and again on the server. Pure.
 */
/** `zone`: the clock at the stop the time is typed for (an IANA zone). The desk fills it in from where the stop is; left out, a time is read on the carrier's clock. */
export type StartValues = { arrivedAt: string; waitMinutes: string; seal: string; zone?: string | null };
/** `seal` is the seal number put on or read at that stop (optional; blank keeps what is already recorded). `arrivedAt` omitted in a correction means keep existing arrival. */
export type CompleteStopValues = { id: string; arrivedAt?: string; waitMinutes: string; seal?: string; zone?: string | null };
/** The costs a trip can carry beyond fuel and tolls, itemised as the phone does. Their total is added to "other" and kept as the load's other expense, so every sum that reads it is unchanged. */
export const EXPENSE_ITEMS = [
  { key: "lumper", label: "Lumper" },
  { key: "scale", label: "Scale tickets" },
  { key: "parking", label: "Parking" },
  { key: "lodging", label: "Lodging" },
  { key: "wash", label: "Wash" },
  { key: "maintenance", label: "Maintenance" },
  { key: "permits", label: "Permits" },
  { key: "supplies", label: "Supplies" }
] as const;
export type ExpenseItemKey = (typeof EXPENSE_ITEMS)[number]["key"];
/** Miles as typed: what was actually driven, which replaces the quoted miles (the quote is kept beside them). A blank keeps what the load has. */
export type MilesValues = { pickup: string; loaded: string; home: string };
/**
 * `layover` is what the customer paid for the wait (revenue, not a cost): it is entered with the expenses and counts in the load's gross. Blank is none.
 * `items` are the itemised costs (blank is none), `rider` an insurance rider for this load (blank keeps what it has), `revenueNote` why the money is what it is, `miles` what was actually
 * driven and `backhaul` whether a load covered the way home; each is left as it is when absent.
 */
export type ExpenseValues = { fuel: string; tolls: string; misc: string; layover?: string; items?: Partial<Record<ExpenseItemKey, string>>; rider?: string; revenueNote?: string; miles?: MilesValues; backhaul?: boolean; /** On a TONU: the miles the truck drove for a load that was not ready. */ tonuMiles?: string };
/** `actualRevenue` is the linehaul the broker actually paid, when it is not the rate on the load (a short pay, an adjusted rate): blank keeps the load's own rate. */
export type CompleteValues = ExpenseValues & { stops: CompleteStopValues[]; deliveredAt: string; /** The clock at the last stop, where the delivery happened. */ deliveredZone?: string | null; pod: "received" | "none"; podNote: string; actualRevenue?: string };

export type TripErrors = Record<string, string>;
export type StartInput = { arrivedAt: Date; waitMinutes: number | null; seal: string | null };
export type CompleteInput = { actualRevenue: number | null; stops: Array<{ id: string; arrivedAt: Date | null; waitMinutes: number | null; seal: string | null }>; deliveredAt: Date; pod: "received" | "none"; podNote: string | null; expenses: ExpenseInput };
export type ExpenseInput = {
  fuel: number;
  tolls: number;
  /** "Other" as typed; the load keeps it plus the itemised costs (see expenseTotal). */
  misc: number;
  layover?: number;
  items?: Partial<Record<ExpenseItemKey, number>>;
  rider?: number | null;
  revenueNote?: string | null;
  miles?: { pickup?: number; loaded?: number; home?: number };
  backhaul?: boolean;
  tonuMiles?: number | null;
};

/** Everything a trip cost beyond fuel and tolls: "other" plus each itemised cost. This is what the load stores as its other expense. */
export const otherExpenseTotal = (e: Pick<ExpenseInput, "misc" | "items">): number => Math.round((e.misc + Object.values(e.items ?? {}).reduce((s, n) => s + (n ?? 0), 0)) * 100) / 100;

const t = (v: unknown) => (typeof v === "string" ? v.trim() : "");
/** A clock a little ahead is allowed: the dispatcher's clock and the driver's are not the same. */
const FUTURE_SLACK_MS = 10 * 60_000;

function time(errors: TripErrors, key: string, raw: string, now: number, required: boolean, zone?: string | null): Date | null {
  const s = t(raw);
  if (s === "") {
    if (required) errors[key] = "When? Pick a date and time.";
    return null;
  }
  const ms = parseCentralLocal(s, zone ?? undefined);
  if (ms == null) {
    errors[key] = "A real date and time.";
    return null;
  }
  if (ms > now + FUTURE_SLACK_MS) {
    errors[key] = "That is in the future. Enter what has happened.";
    return null;
  }
  return new Date(ms);
}

function minutes(errors: TripErrors, key: string, raw: string, max = 1440): number | null {
  const n = readWhole(raw);
  if (n == null) return null;
  if (!Number.isInteger(n) || n < 0 || n > max) {
    errors[key] = `Whole minutes, 0 to ${max.toLocaleString("en-US")}.`;
    return null;
  }
  return n;
}

function money(errors: TripErrors, key: string, raw: string): number {
  const s = t(raw).replace(/^\$/, "").replace(/,/g, "");
  if (s === "") return 0;
  // Plain digits with at most one point: "1e3" and "0x10" are numbers to JavaScript but not dollar amounts.
  const n = /^(\d+(\.\d*)?|\.\d+)$/.test(s) ? Number(s) : Number.NaN;
  if (!Number.isFinite(n) || n < 0 || n > 100000 || Math.abs(n * 100 - Math.trunc(n * 100)) > 1e-6) {
    errors[key] = "Dollars and cents, 0 to 100,000.";
    return 0;
  }
  return n;
}

/** A mile count: to four decimals (what the load stores), 0 to LOAD_LIMITS.miles for one leg. Blank is "keep what the load has". */
function legMiles(errors: TripErrors, key: string, raw: string | undefined): number | undefined {
  const s = t(raw ?? "").replace(/,/g, "");
  if (s === "") return undefined;
  const n = /^(\d+(\.\d{0,4})?|\.\d{1,4})$/.test(s) ? Number(s) : Number.NaN;
  if (!Number.isFinite(n) || n > LOAD_LIMITS.miles) {
    errors[key] = `Miles, 0 to ${LOAD_LIMITS.miles.toLocaleString("en-US")}.`;
    return undefined;
  }
  return n;
}

export function validateExpenses(v: ExpenseValues): { ok: true; value: ExpenseInput } | { ok: false; errors: TripErrors } {
  const errors: TripErrors = {};
  const value: ExpenseInput = { fuel: money(errors, "fuel", v.fuel), tolls: money(errors, "tolls", v.tolls), misc: money(errors, "misc", v.misc) };
  if (v.layover !== undefined) value.layover = money(errors, "layover", v.layover);
  if (v.items) value.items = Object.fromEntries(EXPENSE_ITEMS.map((i) => [i.key, money(errors, `item.${i.key}`, v.items?.[i.key] ?? "")]).filter(([, n]) => (n as number) > 0)) as ExpenseInput["items"];
  if (v.rider !== undefined) {
    value.rider = t(v.rider) === "" ? null : money(errors, "rider", v.rider);
  }
  if (v.revenueNote !== undefined) {
    const note = t(v.revenueNote);
    if (note.length > 300) errors.revenueNote = "300 characters at most.";
    else value.revenueNote = note === "" ? null : note;
  }
  if (v.miles) {
    const miles = { pickup: legMiles(errors, "miles.pickup", v.miles.pickup), loaded: legMiles(errors, "miles.loaded", v.miles.loaded), home: legMiles(errors, "miles.home", v.miles.home) };
    if (miles.pickup != null || miles.loaded != null || miles.home != null) value.miles = miles;
  }
  if (typeof v.backhaul === "boolean") value.backhaul = v.backhaul;
  if (v.tonuMiles !== undefined) {
    if (t(v.tonuMiles) === "") value.tonuMiles = null;
    else {
      const tonuMiles = legMiles(errors, "tonuMiles", v.tonuMiles);
      if (tonuMiles !== undefined) value.tonuMiles = tonuMiles;
    }
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value };
}

/** Waits, arrivals and seals corrected after the fact, and this load's own detention terms when the rate confirmation differs from the truck's profile. Blank detention fields keep the terms the load has. */
export type CorrectValues = { stops: CompleteStopValues[]; detentionRate?: string; detentionGraceMinutes?: string; reason: string };
export type CorrectInput = { stops: Array<{ id: string; arrivedAt?: Date | null; waitMinutes: number | null; seal: string | null }>; detentionRate?: number; detentionGraceMinutes?: number; reason: string };

export function validateCorrection(v: CorrectValues, now = Date.now()): { ok: true; value: CorrectInput } | { ok: false; errors: TripErrors } {
  const errors: TripErrors = {};
  const stops = v.stops.map((s, i) => {
    const seal = t(s.seal ?? "");
    if (seal.length > 30) errors[`stop${i}.seal`] = "A seal number is 30 characters at most.";
    const arrivedAt = s.arrivedAt === undefined ? undefined : time(errors, `stop${i}.arrivedAt`, s.arrivedAt, now, false, s.zone);
    return { id: s.id, ...(arrivedAt !== undefined ? { arrivedAt } : {}), waitMinutes: minutes(errors, `stop${i}.waitMinutes`, s.waitMinutes, MAX_WAIT_MINUTES), seal: seal === "" ? null : seal };
  });
  const reason = t(v.reason);
  if (reason.length < 3) errors.reason = "Say what was wrong, so the record shows why it changed.";
  if (reason.length > 300) errors.reason = "300 characters at most.";
  let detentionRate: number | undefined;
  if (t(v.detentionRate ?? "") !== "") {
    const n = money(errors, "detentionRate", v.detentionRate ?? "");
    if (errors.detentionRate === undefined) detentionRate = n;
  }
  let detentionGraceMinutes: number | undefined;
  if (t(v.detentionGraceMinutes ?? "") !== "") {
    const n = minutes(errors, "detentionGraceMinutes", v.detentionGraceMinutes ?? "", 1440);
    if (n != null) detentionGraceMinutes = n;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { stops, detentionRate, detentionGraceMinutes, reason } };
}

export function validateStart(v: StartValues, now = Date.now()): { ok: true; value: StartInput } | { ok: false; errors: TripErrors } {
  const errors: TripErrors = {};
  const arrivedAt = time(errors, "arrivedAt", v.arrivedAt, now, true, v.zone);
  const waitMinutes = minutes(errors, "waitMinutes", v.waitMinutes, MAX_WAIT_MINUTES);
  const seal = t(v.seal);
  if (seal.length > 30) errors.seal = "A seal number is 30 characters at most.";
  if (Object.keys(errors).length > 0 || !arrivedAt) return { ok: false, errors };
  return { ok: true, value: { arrivedAt, waitMinutes, seal: seal === "" ? null : seal } };
}

export function validateComplete(v: CompleteValues, now = Date.now()): { ok: true; value: CompleteInput } | { ok: false; errors: TripErrors } {
  const errors: TripErrors = {};
  const stops = v.stops.map((s, i) => {
    const seal = t(s.seal ?? "");
    if (seal.length > 30) errors[`stop${i}.seal`] = "A seal number is 30 characters at most.";
    return { id: s.id, arrivedAt: time(errors, `stop${i}.arrivedAt`, s.arrivedAt ?? "", now, false, s.zone), waitMinutes: minutes(errors, `stop${i}.waitMinutes`, s.waitMinutes, MAX_WAIT_MINUTES), seal: seal === "" ? null : seal };
  });
  const deliveredAt = time(errors, "deliveredAt", v.deliveredAt, now, true, v.deliveredZone);
  const note = t(v.podNote);
  if (v.pod !== "received" && v.pod !== "none") errors.pod = "Say whether there is proof of delivery.";
  if (v.pod === "none" && note.length < 3) errors.podNote = "Say why there is no proof of delivery.";
  if (note.length > 300) errors.podNote = "300 characters at most.";
  const expenses = validateExpenses(v);
  if (!expenses.ok) Object.assign(errors, expenses.errors);
  // The linehaul actually paid: blank keeps the load's own rate; anything typed has to be real money.
  let actualRevenue: number | null = null;
  const actualRaw = t(v.actualRevenue ?? "");
  if (actualRaw !== "") {
    const typed = money(errors, "actualRevenue", actualRaw);
    if (errors.actualRevenue === undefined) {
      if (typed <= 0) errors.actualRevenue = "More than $0, or leave it blank to keep the rate on the load.";
      else actualRevenue = typed;
    }
  }
  if (Object.keys(errors).length > 0 || !deliveredAt || !expenses.ok) return { ok: false, errors };
  return { ok: true, value: { stops, deliveredAt, pod: v.pod, podNote: note === "" ? null : note, expenses: expenses.value, actualRevenue } };
}
