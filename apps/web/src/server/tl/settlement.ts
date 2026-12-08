import { inScope, termListLower, terminalFilter, terminalIs, type Terminals } from "@/lib/scope";
import { Prisma } from "@prisma/client";
import { usd } from "@/lib/desk-format";
import type { Company } from "@/lib/company";
import { toCompany } from "./company";
import { prisma } from "@/lib/db";
import type { AuditSnapshot } from "@/lib/audit-diff";
import { rateConTotal, type PayKind } from "@/lib/pay";
import { milesGapSummary, type PayMilesBasis } from "@/lib/pay-arrangement";
import { legPayEstimate, positioningPayEstimate } from "@/lib/relay";
import { addDays, computeStatement, dallasDay, employeeBlockers, lineKey, linePay, percentBase, periodBounds, periodCovering, periodText, rowsTotalCents, statementFingerprint, statementOf, statementRows, validatePeriod, type Adjustment, type AdjustmentInput, type AdjustmentLoad, type FuelLine, type FuelRefund, type PercentChoices, type SettlementLoad, type Statement, type StatementLine } from "@/lib/settlement";
import { CARRIED_FORWARD, isNonCashMethod, nonCashLabel, payrollStateOf, SETTLED_ZERO } from "@/lib/statement-pay";
import { advanceLabel, CARRIED_METHOD, DEDUCTION_ROW_KINDS, deductionLines, NO_CHOICES, typedChoices, type DeductionChoices, type DeductionLine, type DeductionOption, type DeductionRowKind } from "@/lib/deductions";
import { recordAudit } from "./audit";
import type { WorkerType } from "@/lib/pay-arrangement";
import { resolvedWorkerType, resolvedWorkerTypes } from "./worker-type";
import { tinBlockText, tinBlocks } from "./tin-block";
import { emitStatement } from "@/server/webhooks/emit";
import { draftDeductionOptions, escrowToReturn } from "./deductions";
import { escrowReturn, type EscrowReturn } from "@/lib/lease-end";
import { interestOwed, NO_INTEREST, type InterestOwed } from "./escrow-interest";
import { missingRateText, type InterestLine } from "@/lib/escrow-interest";
import { openReimbursements, type Reimbursement } from "./receipts";
import { payItems, WHAT_TEXT, type PayItem } from "./pay-decisions";
import { statementNotes } from "./statement-notes";
import { payItemRates, suggestedExtras } from "./pay-items";
import { COVER_KINDS, isCoverKind, resolveCovers, type BilledCharge, type CoverKind, type PayItemRate, type Suggestion } from "@/lib/pay-items";
import { adjustmentText, isAdjustmentType } from "@/lib/adjustments";
import { num, numOrNull } from "./convert";
import { currentWorkspaceId } from "./workspace";
import { workspaceTimezone } from "./zone";
import type { StatementFilter } from "@/lib/statement-filter";
import { allowedFor } from "./scope";
import { openFlagsFor } from "@/server/partners/fuel-flags";
import { FLAG_LABEL } from "@/lib/fuel-exceptions";
import { isCanadian } from "@/lib/fuel-normalize";

/**
 * A statement's driver held to the person's terminal limit (null: not limited). Every write below reads its statement or driver through this, so a statement of a driver outside the limit
 * reads as not there, exactly as its page and PDF do: the id alone does not reach it. A driver with no terminal is outside every limit.
 */
const driverIn = (al: Terminals): Prisma.SettlementWhereInput => (al == null ? {} : { driver: terminalIs(al) });
const terminalIn = (al: Terminals): Prisma.DriverWhereInput => terminalIs(al);

/**
 * Driver pay statements. A draft is a driver, a period (two Dallas dates) and whatever the dispatcher has typed so far; the loads on it are
 * worked out from the loads each time it is shown, so a load delivered late or fixed since still reads true. Finalizing freezes the load
 * lines, the adjustments and the total, and ties each load to the statement (one row per load, enforced by the database), so a load cannot be
 * paid on two statements. Voiding a final statement keeps it as it was and frees its loads for another. Every step is audited. Gross pay
 * only: no taxes or payroll deductions are worked out here.
 */
/** `fuel` is the ids of the fuel card purchases picked to be deducted on this statement; none picked is the default, and a purchase that is no longer eligible is quietly left out. */
/** `deductions` is the draft's choices about its recurring deductions: which are skipped this time (with the reason) and an escrow release (with the reason). Wave 4 step 3. */
/**
 * `version` is the draft as the editor last read or saved it (its `updatedAt`). A save or a finalize from an older one is refused: someone else saved the draft since, and writing over it
 * (or finalizing without it) would silently drop what they typed, such as an advance or a chargeback. Left out (scripts, tests) it is not checked.
 */
export type Draft = { hours: Record<string, string>; adjustments: AdjustmentInput[]; fuel?: string[]; deductions?: DeductionChoices; percent?: PercentChoices; version?: string | null };
export type SettleResult = { ok: true; id: string; version?: string } | { ok: false; error?: string; errors?: Record<string, string>; code?: "stale" };
/** What the person was looking at when they pressed Finalize: the total, and the statement line by line (lib/settlement.ts statementFingerprint). A bare number is the total alone. */
export type Confirmed = number | { total: number; lines?: string | null } | null;

const staleDraft = (number: string): SettleResult => ({ ok: false, code: "stale", error: `Someone else saved ${number} since you opened it. Reload: what you typed here is kept, and any line they saved that is not in it is named so you can add it back.` });
const isStale = (draft: Draft, s: { updatedAt: Date }) => draft.version != null && draft.version !== s.updatedAt.toISOString();

type Db = Prisma.TransactionClient | typeof prisma;
/** A load's delivery papers: its first proof of delivery, and whether someone let it through the hold. */
const papersInclude = { documents: { where: { kind: "pod" }, select: { createdAt: true }, orderBy: { createdAt: "asc" as const }, take: 1 }, podOverride: { select: { id: true } } };
type LoadWithAssignment = Prisma.LoadGetPayload<{ include: { assignment: true; documents: { select: { createdAt: true } }; podOverride: { select: { id: true } } } }>;

/** Where a load stands on its delivery papers (settlements plan 4.6). A load marked received on paper has them from its delivery; one delivered without, from the first one filed. */
function papersOf(l: { closedWithoutPod: boolean | null; documents: { createdAt: Date }[]; podOverride: { id: string } | null }, deliveredAt: Date | null): Pick<SettlementLoad, "noPod" | "podAllowed" | "papersAt"> {
  const first = l.documents[0]?.createdAt ?? null;
  const noPod = l.closedWithoutPod === true && first == null;
  return { ...(noPod ? { noPod: true } : {}), ...(l.podOverride ? { podAllowed: true } : {}), papersAt: noPod ? null : ((first ?? deliveredAt)?.toISOString() ?? null) };
}

/** Dollars and cents as the desk says them everywhere: grouped, with a real minus (src/lib/desk-format.ts). */
const money = (n: number) => usd(n, 2);
const ymd = (d: Date) => d.toISOString().slice(0, 10);

function brokerStatus(l: { paymentStatus: string | null; paidAmount: unknown; invoicedAmount: unknown; writeOffAmount: unknown }): SettlementLoad["brokerStatus"] {
  if (l.paymentStatus === "paid") {
    const short = num(l.writeOffAmount as never) > 0 || (l.invoicedAmount != null && l.paidAmount != null && new Prisma.Decimal(l.paidAmount as never).lt(new Prisma.Decimal(l.invoicedAmount as never)));
    return short ? "paid_short" : "paid";
  }
  return l.paymentStatus === "invoiced" ? "invoiced" : "not_invoiced";
}

/** Hourly pay on an assignment can have been sent with an estimate of the hours; the statement starts from it and the dispatcher can type over it. */
function hoursFromEstimate(payKind: string, rate: number, estimate: unknown): number | null {
  return payKind === "hourly" && rate > 0 && estimate != null && num(estimate as never) > 0 ? new Prisma.Decimal(estimate as never).div(rate).toDecimalPlaces(2).toNumber() : null;
}

function toSettlementLoad(l: LoadWithAssignment, payMilesBasis: PayMilesBasis = "logged"): SettlementLoad {
  const a = l.assignment!;
  const rate = num(a.payRate);
  const assignedHours = hoursFromEstimate(a.payKind, rate, a.payEstimate);
  const actualLoaded = num(l.loadedMiles);
  const quotedLoaded = numOrNull(l.quotedLoadedMiles);
  return {
    loadId: l.id,
    loadNumber: l.loadNumber,
    origin: l.originAddress,
    destination: l.destinationAddress,
    deliveredAt: l.completedAt ? l.completedAt.toISOString() : null,
    loadedMiles: quotedLoaded ?? actualLoaded,
    loggedMiles: quotedLoaded != null ? actualLoaded : null,
    payMilesBasis,
    payKind: a.payKind as PayKind,
    payRate: rate,
    rateConTotal: rateConTotal(num(l.quotedRevenue), num(l.fuelSurcharge)),
    assignedHours,
    brokerStatus: brokerStatus(l),
    ...papersOf(l, l.completedAt)
  };
}

type LegWithLoad = Prisma.LoadLegGetPayload<{
  include: {
    load: {
      select: {
        id: true;
        loadNumber: true;
        originAddress: true;
        destinationAddress: true;
        loadedMiles: true;
        quotedRevenue: true;
        fuelSurcharge: true;
        paymentStatus: true;
        paidAmount: true;
        invoicedAmount: true;
        writeOffAmount: true;
        completedAt: true;
        closedWithoutPod: true;
        documents: { select: { createdAt: true } };
        podOverride: { select: { id: true } };
      };
    };
  };
}>;

/** One haul leg of a load, as its other legs need to know it: which it is, how it is paid, and its miles. */
type HaulLeg = { id: string; seq: number; payKind: string | null; miles: number | null; driverName: string | null };

/** Every haul leg of these loads, in order, settled or not and whoever drove it: a leg is named "2 of 3" by them, and their miles are checked against the load's together. */
async function haulLegsOf(db: Db, loadIds: readonly string[]): Promise<Map<string, HaulLeg[]>> {
  const out = new Map<string, HaulLeg[]>();
  if (loadIds.length === 0) return out;
  const rows = await db.loadLeg.findMany({ where: { loadId: { in: [...loadIds] }, kind: "haul" }, select: { id: true, loadId: true, seq: true, payKind: true, milesDriven: true, driverName: true }, orderBy: [{ loadId: "asc" }, { seq: "asc" }] });
  for (const r of rows) out.set(r.loadId, [...(out.get(r.loadId) ?? []), { id: r.id, seq: r.seq, payKind: r.payKind, miles: numOrNull(r.milesDriven), driverName: r.driverName }]);
  return out;
}

function toSettlementLeg(leg: LegWithLoad, hauls: readonly HaulLeg[]): SettlementLoad {
  const haulSeqs = hauls.map((h) => h.seq);
  const others = hauls.filter((h) => h.id !== leg.id);
  const rest = leg.kind === "haul" && leg.milesDriven == null && others.length > 0 && others.every((h) => h.miles != null) ? others.reduce((left, h) => left.minus(h.miles!), new Prisma.Decimal(num(leg.load.loadedMiles))) : null;
  const percent = leg.kind === "haul" && leg.payKind === "percent" ? hauls.flatMap((h, i) => (h.payKind === "percent" ? [{ label: `Leg ${i + 1}${h.driverName ? ` (${h.driverName})` : ""}`, miles: h.miles }] : [])) : null;
  const l = leg.load;
  // The delivery papers are the delivering driver's: an earlier leg, or an empty one, never waits on them.
  const last = leg.kind === "haul" && hauls.at(-1)?.id === leg.id;
  const rate = num(leg.payRate as never);
  const from = leg.fromName ?? l.originAddress ?? "?";
  const to = leg.toName ?? l.destinationAddress ?? "?";
  let legLabel: string;
  if (leg.kind === "positioning") {
    legLabel = `Positioning · ${leg.toName ? `to ${leg.toName}` : from}`;
  } else {
    const idx = haulSeqs.indexOf(leg.seq);
    const ordinal = idx >= 0 ? idx + 1 : leg.seq;
    const total = haulSeqs.length > ordinal ? haulSeqs.length : ordinal;
    legLabel = `Leg ${ordinal} of ${total} · ${from} → ${to}`;
  }
  return {
    loadId: l.id,
    loadLegId: leg.id,
    legLabel,
    legMiles: numOrNull(leg.milesDriven as never),
    ...(rest?.gt(0) ? { legMilesHint: rest.toDecimalPlaces(1).toNumber() } : {}),
    ...(percent ? { percentLegs: percent } : {}),
    loadNumber: l.loadNumber,
    origin: leg.fromName ?? l.originAddress,
    destination: leg.toName ?? l.destinationAddress,
    deliveredAt: leg.endedAt ? leg.endedAt.toISOString() : null,
    loadedMiles: num(l.loadedMiles),
    payKind: leg.payKind as PayKind,
    payRate: rate,
    rateConTotal: rateConTotal(num(l.quotedRevenue), num(l.fuelSurcharge)),
    assignedHours: hoursFromEstimate(leg.payKind ?? "", rate, leg.payEstimate),
    brokerStatus: brokerStatus(l),
    ...(last ? papersOf(l, l.completedAt) : { papersAt: leg.endedAt?.toISOString() ?? null })
  };
}

const legLoadSelect = {
  id: true,
  loadNumber: true,
  originAddress: true,
  destinationAddress: true,
  loadedMiles: true,
  quotedRevenue: true,
  fuelSurcharge: true,
  paymentStatus: true,
  paidAmount: true,
  invoicedAmount: true,
  writeOffAmount: true,
  completedAt: true,
  closedWithoutPod: true,
  ...papersInclude
};

type PayRules = { payMilesBasis: PayMilesBasis; podHold: boolean; percentCovers: string };
async function payRules(workspaceId: string, db: Db = prisma): Promise<PayRules> {
  const ws = await db.workspace.findUnique({ where: { id: workspaceId }, select: { payMilesBasis: true, podHold: true, percentCovers: true } });
  return { payMilesBasis: ws?.payMilesBasis === "billable" ? "billable" : "logged", podHold: ws?.podHold ?? false, percentCovers: ws?.percentCovers ?? "" };
}

/** The charges billed on these loads, by kind, on invoices that stand: what a percent can cover besides the rate and the fuel surcharge (settlements plan 4.7). */
async function billedCharges(db: Db, workspaceId: string, loadIds: readonly string[]): Promise<Map<string, BilledCharge[]>> {
  const out = new Map<string, BilledCharge[]>();
  if (loadIds.length === 0) return out;
  const rows = await db.invoiceLine.groupBy({ by: ["loadId", "kind"], where: { loadId: { in: [...loadIds] }, kind: { in: COVER_KINDS.map((c) => c.key) }, invoice: { workspaceId, status: { not: "void" } } }, _sum: { amount: true } });
  for (const r of rows) if (r.loadId && isCoverKind(r.kind)) out.set(r.loadId, [...(out.get(r.loadId) ?? []), { kind: r.kind, amount: num(r._sum.amount) }]);
  for (const list of out.values()) list.sort((a, b) => COVER_KINDS.findIndex((c) => c.key === a.kind) - COVER_KINDS.findIndex((c) => c.key === b.kind));
  return out;
}

/** Percent lines with what is billed on their loads and what their driver's percent covers; every other line as it is. */
async function withCharges(db: Db, workspaceId: string, loads: SettlementLoad[], covers: string | null | undefined, fleet: string, read?: Map<string, BilledCharge[]>): Promise<SettlementLoad[]> {
  const percent = loads.filter((l) => l.payKind === "percent");
  if (percent.length === 0) return loads;
  const billed = read ?? (await billedCharges(db, workspaceId, [...new Set(percent.map((l) => l.loadId))]));
  return loads.map((l) => (l.payKind === "percent" ? { ...l, charges: billed.get(l.loadId) ?? [], covers: resolveCovers(covers, fleet) } : l));
}

/** The loads a statement pays and the ones it holds for a proof of delivery (settlements plan 4.6): only a contractor's, only when the fleet holds them, and never one someone let through. */
export function splitHeld(loads: readonly SettlementLoad[], podHold: boolean, workerType: string | null): { pay: SettlementLoad[]; held: SettlementLoad[] } {
  const isHeld = (l: SettlementLoad) => podHold && workerType === "contractor" && l.noPod === true && !l.podAllowed;
  return { pay: loads.filter((l) => !isHeld(l)), held: loads.filter(isHeld) };
}

/** Loads and closed relay/positioning legs a driver completed between two carrier calendar dates that are not on a final statement. */
export async function eligibleLoads(driverId: string, start: string, end: string, workspaceId = currentWorkspaceId(), db: Db = prisma): Promise<SettlementLoad[]> {
  return (await eligibleLoadsFor([driverId], start, end, workspaceId, db)).get(driverId) ?? [];
}

/**
 * Settlements plan 5.3 (N-11): `eligibleLoads` for many drivers over one period, in a fixed number of queries whatever the number of drivers (the phone pay copy reads every linked driver each
 * run). Each driver's list is exactly what `eligibleLoads` gives them: it is the one implementation.
 */
export async function eligibleLoadsFor(driverIds: readonly string[], start: string, end: string, workspaceId = currentWorkspaceId(), db: Db = prisma): Promise<Map<string, SettlementLoad[]>> {
  const out = new Map<string, SettlementLoad[]>(driverIds.map((d) => [d, []]));
  if (driverIds.length === 0) return out;
  const ids = [...new Set(driverIds)];
  const [tz, rules, drivers] = await Promise.all([workspaceTimezone(workspaceId), payRules(workspaceId, db), db.driver.findMany({ where: { id: { in: ids }, workspaceId }, select: { id: true, percentCovers: true } })]);
  const { payMilesBasis } = rules;
  const bounds = periodBounds(start, end, tz);
  if (!bounds) return out;
  const [loads, legs] = await Promise.all([
    db.load.findMany({
      where: {
        workspaceId,
        deletedAt: null,
        status: "completed",
        completedAt: { gte: bounds.from, lt: bounds.to },
        settlement: { is: null },
        legs: { none: { kind: "haul" } },
        assignment: { is: { driverId: { in: ids }, status: "completed" } }
      },
      include: { assignment: true, ...papersInclude },
      orderBy: [{ completedAt: "asc" }, { loadNumber: "asc" }]
    }),
    db.loadLeg.findMany({
      where: {
        workspaceId,
        driverId: { in: ids },
        status: "closed",
        endedAt: { gte: bounds.from, lt: bounds.to },
        settlementLeg: { is: null },
        payKind: { not: null },
        payRate: { not: null },
        load: { deletedAt: null, status: { not: "quote" } },
        OR: [{ kind: "positioning", milesDriven: { not: null } }, { kind: "haul", load: { status: "completed" } }]
      },
      include: { load: { select: legLoadSelect } },
      orderBy: [{ endedAt: "asc" }, { seq: "asc" }]
    })
  ]);
  const hauls = await haulLegsOf(
    db,
    [...new Set(legs.filter((l) => l.kind === "haul").map((l) => l.loadId))]
  );
  const items = new Map<string, Array<{ at: number; num: string; sl: SettlementLoad }>>(ids.map((d) => [d, []]));
  for (const l of loads) if (l.assignment) items.get(l.assignment.driverId)?.push({ at: l.completedAt?.getTime() ?? 0, num: l.loadNumber ?? "", sl: toSettlementLoad(l, payMilesBasis) });
  for (const lg of legs) if (lg.driverId) items.get(lg.driverId)?.push({ at: lg.endedAt?.getTime() ?? 0, num: `${lg.load.loadNumber ?? ""}:${String(lg.seq).padStart(4, "0")}`, sl: toSettlementLeg(lg, hauls.get(lg.loadId) ?? []) });
  // What each percent covers is read once for every driver's percent loads together.
  const percentIds = [...new Set([...items.values()].flatMap((list) => list.filter((x) => x.sl.payKind === "percent").map((x) => x.sl.loadId)))];
  const billed = percentIds.length > 0 ? await billedCharges(db, workspaceId, percentIds) : new Map<string, BilledCharge[]>();
  const coversOf = new Map(drivers.map((d) => [d.id, d.percentCovers]));
  for (const [driverId, list] of items) {
    const sorted = list.sort((a, b) => a.at - b.at || a.num.localeCompare(b.num)).map((x) => x.sl);
    out.set(driverId, await withCharges(db, workspaceId, sorted, coversOf.get(driverId), rules.percentCovers, billed));
  }
  return out;
}

/** The next statement number: a counter on the workspace, so a discarded draft's number is never given again and numbering does not read every statement. Inside the caller's transaction. */
async function nextNumber(tx: Prisma.TransactionClient, workspaceId: string): Promise<string> {
  const w = await tx.workspace.update({ where: { id: workspaceId }, data: { settlementSeq: { increment: 1 } }, select: { settlementSeq: true } });
  return `ST-${String(w.settlementSeq).padStart(4, "0")}`;
}

const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";

const typedHours = (hours: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (hours && typeof hours === "object") for (const [k, v] of Object.entries(hours as Record<string, unknown>)) if (typeof v === "string") out[k] = v;
  return out;
};
const typedAdjustments = (rows: unknown): AdjustmentInput[] =>
  Array.isArray(rows) ? (rows as Array<{ label?: unknown; amount?: unknown; type?: unknown; loadId?: unknown }>).map((r) => ({ label: typeof r.label === "string" ? r.label : "", amount: typeof r.amount === "string" ? r.amount : "", ...(isAdjustmentType(r.type) ? { type: r.type } : {}), ...(typeof r.loadId === "string" && r.loadId ? { loadId: r.loadId } : {}) })) : [];

/** A draft's per-line choice of what a percent covers, as stored: anything malformed dropped. An empty list is a choice (the rate and the fuel surcharge only). */
const typedPercent = (v: unknown): PercentChoices => {
  const out: PercentChoices = {};
  if (v && typeof v === "object" && !Array.isArray(v)) for (const [k, kinds] of Object.entries(v as Record<string, unknown>)) if (Array.isArray(kinds)) out[k] = kinds.filter(isCoverKind);
  return out;
};

const typedFuelIds = (v: unknown): string[] => (Array.isArray(v) ? (v as unknown[]).filter((x): x is string => typeof x === "string") : []);

const toFuelLine = (r: Prisma.FuelTransactionGetPayload<{ include: { load: { select: { loadNumber: true } } } }>): FuelLine => ({
  id: r.id,
  on: r.postedAt.toISOString().slice(0, 10),
  location: r.location,
  gallons: numOrNull(r.gallons),
  pricePerGallon: numOrNull(r.pricePerGallon),
  discount: numOrNull(r.discount),
  amount: num(r.amount),
  loadNumber: r.load?.loadNumber ?? null,
  ...(isCanadian(r.purchaseState) ? { canada: true as const } : {})
});

/** A purchase this long before a run starts or after it ends still counts as that run's fuel (filling up before pickup, or after the drop). */
const FUEL_PAD_MS = 12 * 3_600_000;

type TruckRun = { driverId: string; driverName: string; vehicleId: string; from: number; to: number };

/**
 * Settlements plan 5.6: who had which truck when, for the period (padded a day each side): each load a driver ran on a truck (dispatched, or made, to delivered or cancelled; a run still open
 * goes to now) and each relay leg (started to ended). Read for the given trucks, or for one driver's own runs.
 */
async function truckRuns(db: Db, workspaceId: string, bounds: { from: Date; to: Date }, by: { vehicleIds?: readonly string[]; driverId?: string }, now = Date.now()): Promise<TruckRun[]> {
  if (by.vehicleIds && by.vehicleIds.length === 0) return [];
  const lo = new Date(bounds.from.getTime() - 86_400_000);
  const hi = new Date(bounds.to.getTime() + 86_400_000);
  const [loads, legs] = await Promise.all([
    db.load.findMany({
      where: {
        workspaceId,
        deletedAt: null,
        status: { not: "quote" },
        vehicleId: by.vehicleIds ? { in: [...by.vehicleIds] } : { not: null },
        assignment: by.driverId ? { is: { driverId: by.driverId } } : { isNot: null },
        createdAt: { lt: hi },
        OR: [{ completedAt: { gte: lo } }, { cancelledAt: { gte: lo } }, { completedAt: null, cancelledAt: null }]
      },
      select: { vehicleId: true, createdAt: true, completedAt: true, cancelledAt: true, assignment: { select: { driverId: true, dispatchedAt: true, driver: { select: { name: true } } } } }
    }),
    db.loadLeg.findMany({
      where: { workspaceId, vehicleId: by.vehicleIds ? { in: [...by.vehicleIds] } : { not: null }, ...(by.driverId ? { driverId: by.driverId } : { driverId: { not: null } }), startedAt: { lt: hi }, OR: [{ endedAt: { gte: lo } }, { endedAt: null }] },
      select: { vehicleId: true, driverId: true, startedAt: true, endedAt: true, driverName: true }
    })
  ]);
  const out: TruckRun[] = [];
  for (const l of loads) {
    if (!l.vehicleId || !l.assignment) continue;
    out.push({ driverId: l.assignment.driverId, driverName: l.assignment.driver.name, vehicleId: l.vehicleId, from: (l.assignment.dispatchedAt ?? l.createdAt).getTime(), to: (l.completedAt ?? l.cancelledAt)?.getTime() ?? now });
  }
  for (const g of legs) {
    if (!g.vehicleId || !g.driverId || !g.startedAt) continue;
    out.push({ driverId: g.driverId, driverName: g.driverName ?? "Another driver", vehicleId: g.vehicleId, from: g.startedAt.getTime(), to: g.endedAt?.getTime() ?? now });
  }
  return out;
}

const runCovers = (r: TruckRun, at: number) => at >= r.from - FUEL_PAD_MS && at <= r.to + FUEL_PAD_MS;

/**
 * The fuel card purchases that could come off this driver's pay for the period: bought in it (on the workspace's calendar), settled, and not already deducted on another statement. Only settled
 * purchases: a pending one may still change, and a declined or voided one was never charged. They are offered, never taken: a dispatcher picks which come off. A company driver (W-2) is offered
 * none (settlements plan 2.1, Q5): the fleet's fuel is never taken out of wages.
 *
 * Settlements plan 5.6: offered when it is tied to a load this driver ran (or a load they ran a relay leg of), or was bought on a truck while this driver had it (a run of theirs on that truck,
 * give or take half a day), or is on the truck they have now and on nobody else's load. A purchase on a truck another driver also had then says so, so it is never taken off two drivers without
 * someone seeing it.
 */
export async function eligibleFuel(driverId: string, start: string, end: string, workspaceId = currentWorkspaceId(), db: Db = prisma, workerType?: WorkerType | null): Promise<FuelLine[]> {
  if ((workerType === undefined ? await resolvedWorkerType(workspaceId, driverId, db) : workerType) === "employee") return [];
  const bounds = periodBounds(start, end, await workspaceTimezone(workspaceId));
  if (!bounds) return [];
  const driver = await db.driver.findFirst({ where: { id: driverId, workspaceId }, select: { assignedVehicleId: true } });
  if (!driver) return [];
  const [mine, myLegs] = await Promise.all([
    truckRuns(db, workspaceId, bounds, { driverId }),
    db.loadLeg.findMany({ where: { workspaceId, driverId, startedAt: { lt: bounds.to }, OR: [{ endedAt: { gte: bounds.from } }, { endedAt: null }] }, select: { loadId: true } })
  ]);
  const trucks = [...new Set([...mine.map((r) => r.vehicleId), ...(driver.assignedVehicleId ? [driver.assignedVehicleId] : [])])];
  const legLoads = new Set(myLegs.map((l) => l.loadId));
  const [rows, everyone] = await Promise.all([
    db.fuelTransaction.findMany({
      where: { workspaceId, settlementId: null, status: "settled", postedAt: { gte: bounds.from, lt: bounds.to }, OR: [...(trucks.length > 0 ? [{ vehicleId: { in: trucks } }] : []), { load: { assignment: { is: { driverId } } } }, ...(legLoads.size > 0 ? [{ loadId: { in: [...legLoads] } }] : [])] },
      include: { load: { select: { loadNumber: true, assignment: { select: { driverId: true } } } } },
      orderBy: [{ postedAt: "asc" }, { id: "asc" }]
    }),
    truckRuns(db, workspaceId, bounds, { vehicleIds: trucks })
  ]);
  const others = everyone.filter((r) => r.driverId !== driverId);
  const out: FuelLine[] = [];
  for (const r of rows) {
    const at = r.postedAt.getTime();
    const loadDriver = r.load?.assignment?.driverId ?? null;
    const onMyLoad = loadDriver === driverId || (r.loadId != null && legLoads.has(r.loadId));
    // Tied to someone else's load (and not one this driver ran a leg of): it is theirs, wherever the truck was.
    if (r.loadId != null && loadDriver != null && !onMyLoad) continue;
    const whileMine = r.vehicleId != null && mine.some((m) => m.vehicleId === r.vehicleId && runCovers(m, at));
    const onCurrent = r.vehicleId != null && r.vehicleId === driver.assignedVehicleId;
    if (!onMyLoad && !whileMine && !onCurrent) continue;
    const also = r.vehicleId == null ? [] : [...new Set(others.filter((o) => o.vehicleId === r.vehicleId && runCovers(o, at)).map((o) => o.driverName))];
    out.push({ ...toFuelLine(r), ...(also.length > 0 ? { note: `${also.join(" and ")} also ran this truck then` } : {}) });
  }
  // A purchase with an open exception flag is held: shown, never taken off pay until a person clears the flag on Fuel (Fuel review 1.4, Q4). One bought in Canada is held for good: clearing
  // its flag only says someone handled it outside the desk, and its litres and Canadian dollars are never deducted as US dollars (Fuel review 2.1).
  const flags = await openFlagsFor(out.map((f) => f.id), workspaceId);
  return out.map((f) => {
    const words = [...new Set([...(f.canada ? [FLAG_LABEL.canada] : []), ...(flags.get(f.id) ?? []).map((x) => FLAG_LABEL[x.code])])];
    return words.length > 0 ? { ...f, held: words.join(", ") } : f;
  });
}

/** The purchases of these that are free to come off pay: on offer and not held by an open flag. */
const deductible = (options: readonly FuelLine[]) => new Set(options.filter((f) => !f.held).map((f) => f.id));

/**
 * Settlements plan 1.3: per driver, the fuel card purchases a final statement of theirs took off that the card has voided since, and that no statement has paid back yet. Each is owed back
 * once, on their next statement, whatever its period: the statement that took it off stays as it was frozen.
 */
export async function fuelRefundsOwed(db: Db, workspaceId: string, driverIds: readonly string[]): Promise<Map<string, FuelRefund[]>> {
  const out = new Map<string, FuelRefund[]>(driverIds.map((d) => [d, []]));
  if (driverIds.length === 0) return out;
  const rows = await db.fuelTransaction.findMany({
    where: { workspaceId, status: "void", refundSettlementId: null, settlement: { is: { status: "final", driverId: { in: [...driverIds] } } } },
    include: { settlement: { select: { driverId: true, number: true } } },
    orderBy: [{ postedAt: "asc" }, { id: "asc" }]
  });
  for (const r of rows) out.get(r.settlement!.driverId)?.push({ fuelId: r.id, label: `Fuel card refund, ${r.postedAt.toISOString().slice(0, 10)} (voided after ${r.settlement!.number})`, amount: num(r.amount) });
  return out;
}

// ── Start, save, finalize, void, discard ───────────────────────────────────────────────────────

export async function startSettlement(input: { driverId: string; start: string; end: string }, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<SettleResult> {
  const period = validatePeriod(input.start, input.end);
  if (!period.ok) return { ok: false, errors: period.errors };
  const al = await allowedFor(workspaceId, allowed);
  const driver = await prisma.driver.findFirst({ where: { id: input.driverId, workspaceId, ...terminalIn(al) } });
  if (!driver) return { ok: false, errors: { driverId: "Pick a driver." } };
  const [all, rules, workerType] = await Promise.all([eligibleLoads(driver.id, period.start, period.end, workspaceId), payRules(workspaceId), resolvedWorkerType(workspaceId, driver.id)]);
  const { pay: loads, held } = splitHeld(all, rules.podHold, workerType);
  // With no loads it is still started for anything else there is to pay or settle (settlements plan 2.6): the final statement that returns a driver's escrow, or pays only a receipt, has none.
  const other = loads.length === 0 ? [...(held.length > 0 ? [`${held.length} held for a proof of delivery`] : []), ...(await elseToSettle(driver.id, period, workspaceId, now))] : [];
  if (loads.length === 0 && other.length === 0) return { ok: false, error: `No delivered loads for ${driver.name} between ${periodText(period.start, period.end)} that are not already on a statement, and nothing else to pay or settle: no receipt or fuel refund waiting, no escrow held and no advance owed.` };

  // One draft per driver and stretch of dates: a second one over the same loads only invites paying them twice.
  const openDraft = (db: Db) => db.settlement.findFirst({ where: { workspaceId, driverId: driver.id, status: "draft", periodStart: { lte: new Date(`${period.end}T00:00:00Z`) }, periodEnd: { gte: new Date(`${period.start}T00:00:00Z`) } }, select: { number: true } });
  const alreadyOpen = (number: string): SettleResult => ({ ok: false, error: `${number} is already a draft for ${driver.name} over these dates. Open it, or discard it first.` });

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const made = await prisma.$transaction(async (tx) => {
        // The driver is locked first, so a double click (or two people) starts one draft: the second sees the first's.
        await tx.$queryRaw`select id from drivers where id = ${driver.id} for update`;
        const open = await openDraft(tx);
        if (open) return { open: open.number };
        const number = await nextNumber(tx, workspaceId);
        const s = await tx.settlement.create({ data: { workspaceId, driverId: driver.id, number, periodStart: new Date(`${period.start}T00:00:00Z`), periodEnd: new Date(`${period.end}T00:00:00Z`) } });
        await recordAudit(
          { entity: "settlement", action: "statement_started", summary: `${s.number} started for ${driver.name}, ${periodText(period.start, period.end)}: ${loads.length > 0 ? `${loads.length} delivered ${loads.length === 1 ? "load" : "loads"}` : `no loads; ${other.join(", ")}`}`, before: null, after: { Statement: s.number, Driver: driver.name, Period: periodText(period.start, period.end), Loads: loads.length }, at: now, workspaceId },
          tx
        );
        return s;
      });
      if ("open" in made) return alreadyOpen(made.open);
      return { ok: true, id: made.id };
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
    }
  }
  return { ok: false, error: "Could not number the statement. Try again." };
}

/** Settlements plan 5.1: at most this many drivers are started in one call; the page calls again with the next cursor until it is done, so a big fleet never times out one request. */
export const START_ALL_CHUNK = 100;

export type StartAllResult =
  | { ok: true; started: Array<{ id: string; number: string; driverName: string }>; skipped: Array<{ driverName: string; why: string }>; next: number | null; total: number }
  | { ok: false; error?: string; errors?: Record<string, string> };

/**
 * Settlements plan 5.1 (Q-C: start only): a draft for every driver in the person's terminals who delivered a load, or closed a relay or positioning leg, in the period and has it on no
 * statement. Each is started exactly as one at a time is (`startSettlement`: the driver lock, one draft per stretch of dates, the terminal fence, its own audit entry), so a driver who already
 * has a draft over these dates is skipped with that reason. Nothing is finalized here: a person opens and finalizes each one. Drivers are taken in name order, `cursor` drivers in, at most
 * START_ALL_CHUNK at a time; the list does not move between calls, because a draft claims nothing.
 */
export async function startSettlementsFor(input: { start: string; end: string; cursor?: number }, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<StartAllResult> {
  const period = validatePeriod(input.start, input.end);
  if (!period.ok) return { ok: false, errors: period.errors };
  const al = await allowedFor(workspaceId, allowed);
  const bounds = periodBounds(period.start, period.end, await workspaceTimezone(workspaceId));
  if (!bounds) return { ok: false, errors: { start: "A real date." } };
  const inScope = terminalIs(al);
  const [fromLoads, fromLegs] = await Promise.all([
    prisma.assignment.findMany({
      where: { status: "completed", driver: { workspaceId, ...inScope }, load: { workspaceId, deletedAt: null, status: "completed", completedAt: { gte: bounds.from, lt: bounds.to }, settlement: { is: null }, legs: { none: { kind: "haul" } } } },
      select: { driverId: true },
      distinct: ["driverId"]
    }),
    prisma.loadLeg.findMany({
      where: { workspaceId, status: "closed", endedAt: { gte: bounds.from, lt: bounds.to }, settlementLeg: { is: null }, payKind: { not: null }, payRate: { not: null }, driverId: { not: null }, load: { deletedAt: null, status: { not: "quote" } } },
      select: { driverId: true },
      distinct: ["driverId"]
    })
  ]);
  const ids = [...new Set([...fromLoads.map((a) => a.driverId), ...fromLegs.flatMap((l) => (l.driverId ? [l.driverId] : []))])];
  const drivers = ids.length === 0 ? [] : await prisma.driver.findMany({ where: { id: { in: ids }, workspaceId, ...inScope }, select: { id: true, name: true }, orderBy: [{ name: "asc" }, { id: "asc" }] });
  const from = Number.isInteger(input.cursor) && (input.cursor ?? 0) > 0 ? input.cursor! : 0;
  const chunk = drivers.slice(from, from + START_ALL_CHUNK);
  const started: Array<{ id: string; number: string; driverName: string }> = [];
  const skipped: Array<{ driverName: string; why: string }> = [];
  for (const d of chunk) {
    const out = await startSettlement({ driverId: d.id, start: period.start, end: period.end }, now, workspaceId, al);
    if (out.ok) {
      const made = await prisma.settlement.findUnique({ where: { id: out.id }, select: { number: true } });
      started.push({ id: out.id, number: made?.number ?? "", driverName: d.name });
    } else skipped.push({ driverName: d.name, why: out.error ?? Object.values(out.errors ?? {})[0] ?? "It could not be started." });
  }
  const next = from + chunk.length;
  return { ok: true, started, skipped, next: next < drivers.length ? next : null, total: drivers.length };
}

/** What there is to pay or settle for a driver besides delivered loads, in words; empty when there is nothing. */
async function elseToSettle(driverId: string, period: { start: string; end: string }, workspaceId: string, now: Date): Promise<string[]> {
  const workerType = await resolvedWorkerType(workspaceId, driverId);
  const [back, refunds, [ded], owedInterest, items] = await Promise.all([
    openReimbursements(prisma, workspaceId, [driverId]),
    fuelRefundsOwed(prisma, workspaceId, [driverId]),
    draftDeductionOptions(prisma, workspaceId, [{ driverId, start: period.start, end: period.end, workerType }]),
    interestOwed(prisma, workspaceId, [{ driverId, workerType }], now),
    payItems(workspaceId, { driverId })
  ]);
  const sum = (rows: ReadonlyArray<{ amount: number }> | undefined) => (rows ?? []).reduce((n, r) => n.plus(r.amount), new Prisma.Decimal(0)).toNumber();
  const some = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const owed = ded!.options.reduce((n, o) => (o.source === "advance" ? n + o.soFarCents : n), 0);
  const out: string[] = [];
  const receipts = back.get(driverId) ?? [];
  const fuel = refunds.get(driverId) ?? [];
  if (receipts.length > 0) out.push(`${some(receipts.length, "receipt", "receipts")} to pay back (${money(sum(receipts))})`);
  if (fuel.length > 0) out.push(`${some(fuel.length, "fuel refund", "fuel refunds")} (${money(sum(fuel))})`);
  if (ded!.escrowHeldCents > 0) out.push(`${usd(ded!.escrowHeldCents / 100, 2)} escrow held`);
  const interest = owedInterest.get(driverId)?.lines ?? [];
  if (interest.length > 0) out.push(`${money(sum(interest))} escrow interest`);
  else if ((owedInterest.get(driverId)?.missing.length ?? 0) > 0 && ded!.escrowHeldCents === 0) out.push("escrow interest owed, with no rate entered");
  if (owed > 0) out.push(`${usd(owed / 100, 2)} owed on advances`);
  if (items.length > 0) out.push(some(items.length, "run to decide", "runs to decide"));
  return out;
}

/** What a draft says today: its loads from the database, and the totals those and the typed values come to. */
/** A draft's per-line choices kept only for the percent lines it has, and only where they differ from the driver's own. */
function percentFor(loads: readonly SettlementLoad[], percent: PercentChoices | undefined): PercentChoices {
  const out: PercentChoices = {};
  for (const l of loads) {
    const mine = l.payKind === "percent" ? percent?.[lineKey(l)] : undefined;
    if (mine) out[lineKey(l)] = COVER_KINDS.map((c) => c.key).filter((k) => mine.includes(k));
  }
  return out;
}

type DraftParts = { loads: SettlementLoad[]; fuelOptions: FuelLine[]; deductionOptions: DeductionOption[]; escrowHeldCents: number; choices: DeductionChoices; reimbursements: Reimbursement[]; fuelRefunds: FuelRefund[]; interest: InterestOwed; adjustmentLoads: AdjustmentLoad[]; held: SettlementLoad[]; percent: PercentChoices; statement: Statement; workerType: WorkerType };

/** A draft's choices kept only for the deductions it is offered: a skip of a rule that is not on offer any more means nothing. */
function cleanChoices(choices: DeductionChoices, options: readonly DeductionOption[]): DeductionChoices {
  const offered = new Set(options.map((o) => o.deductionId));
  const skips: Record<string, string> = {};
  for (const [k, v] of Object.entries(choices.skips)) if (offered.has(k)) skips[k] = v.trim();
  const release = choices.release && (choices.release.amount.trim() !== "" || choices.release.reason.trim() !== "") ? { amount: choices.release.amount.trim(), reason: choices.release.reason.trim() } : null;
  return { skips, release };
}

/** What a statement says about interest it cannot pay: a quarter with no rate entered. */
const interestNotes = (i: InterestOwed): string[] => [missingRateText(i.missing)].filter((t): t is string => t != null);

/** How long before the period a load can have been delivered and still be picked for an adjustment: an extra agreed late belongs to a load already paid. */
const ADJUST_DAYS = 60;

/** The loads an adjustment on a driver's statement can be tied to: theirs delivered in the period or a while before it, paid already or not, and their TONUs and cancelled runs to decide. */
async function loadsToAdjust(db: Db, workspaceId: string, driverId: string, start: string, end: string): Promise<AdjustmentLoad[]> {
  const bounds = periodBounds(start, end, await workspaceTimezone(workspaceId));
  if (!bounds) return [];
  const from = new Date(bounds.from.getTime() - ADJUST_DAYS * 86_400_000);
  const tz = await workspaceTimezone(workspaceId);
  const [loads, legs, items] = await Promise.all([
    db.load.findMany({ where: { workspaceId, deletedAt: null, status: "completed", completedAt: { gte: from, lt: bounds.to }, assignment: { is: { driverId, status: "completed" } } }, select: { id: true, loadNumber: true, completedAt: true }, orderBy: { completedAt: "desc" }, take: 200 }),
    db.loadLeg.findMany({ where: { workspaceId, driverId, status: "closed", endedAt: { gte: from, lt: bounds.to }, load: { deletedAt: null, status: { not: "quote" } } }, select: { endedAt: true, load: { select: { id: true, loadNumber: true } } }, orderBy: { endedAt: "desc" }, take: 200 }),
    payItems(workspaceId, { driverId }, db)
  ]);
  const day = (d: Date | null) => (d ? dallasDay(d.getTime(), tz) : "");
  const out = new Map<string, AdjustmentLoad>();
  for (const i of items) out.set(i.loadId, { loadId: i.loadId, loadNumber: i.loadNumber, what: WHAT_TEXT[i.what] });
  for (const l of loads) if (!out.has(l.id)) out.set(l.id, { loadId: l.id, loadNumber: l.loadNumber, what: `delivered ${day(l.completedAt)}` });
  for (const l of legs) if (!out.has(l.load.id)) out.set(l.load.id, { loadId: l.load.id, loadNumber: l.load.loadNumber, what: `leg ended ${day(l.endedAt)}` });
  return [...out.values()];
}

/** What a draft says today: its loads from the database, the deductions it is offered against the ledger as it stands, and the totals those and the typed values come to. */
async function draftStatement(s: SettlementWithDriver, draft: Draft, db: Db = prisma, now = new Date()): Promise<DraftParts> {
  const start = ymd(s.periodStart);
  const end = ymd(s.periodEnd);
  const workerType = (await resolvedWorkerType(s.workspaceId, s.driverId, db)) ?? "employee";
  const [all, rules, fuelOptions, [ded], back, refunds, owed, adjustmentLoads] = await Promise.all([
    eligibleLoads(s.driverId, start, end, s.workspaceId, db),
    payRules(s.workspaceId, db),
    eligibleFuel(s.driverId, start, end, s.workspaceId, db, workerType),
    draftDeductionOptions(db, s.workspaceId, [{ driverId: s.driverId, start, end, workerType }]),
    openReimbursements(db, s.workspaceId, [s.driverId]),
    fuelRefundsOwed(db, s.workspaceId, [s.driverId]),
    interestOwed(db, s.workspaceId, [{ driverId: s.driverId, workerType }], now),
    loadsToAdjust(db, s.workspaceId, s.driverId, start, end)
  ]);
  const [closed, tz] = await Promise.all([closedPeriods(db, s.workspaceId, [s.driverId], start, end), workspaceTimezone(s.workspaceId)]);
  const { pay: loads, held } = splitHeld(all, rules.podHold, workerType);
  const late = loads.flatMap((l) => {
    const by = l.deliveredAt ? closedBy(new Date(l.deliveredAt).getTime(), tz, closed.get(s.driverId)) : null;
    return by ? [{ loadNumber: l.loadNumber, number: by.number }] : [];
  });
  const percent = percentFor(loads, draft.percent);
  const interest = owed.get(s.driverId) ?? NO_INTEREST;
  const reimbursements = back.get(s.driverId)!;
  const fuelRefunds = refunds.get(s.driverId)!;
  // A held purchase never comes off, even when a kept draft still has it ticked (Fuel review 1.4).
  const picked = new Set(draft.fuel ?? []);
  const fuel = fuelOptions.filter((f) => picked.has(f.id) && !f.held);
  const choices = cleanChoices(draft.deductions ?? NO_CHOICES, ded!.options);
  const { lines: deductions, errors: deductionErrors } = deductionLines(ded!.options, choices, ded!.escrowHeldCents);
  return { loads, fuelOptions, deductionOptions: ded!.options, escrowHeldCents: ded!.escrowHeldCents, choices, reimbursements, fuelRefunds, interest, adjustmentLoads, held, percent, statement: computeStatement({ adjustmentLoads, percent, loads, hours: draft.hours, adjustments: draft.adjustments, fuel, deductions: [...deductions, ...interest.lines], notes: [...interestNotes(interest), ...(late.length > 0 ? [lateText(late)!] : [])], deductionErrors, reimbursements, fuelRefunds, workerType }), workerType };
}

/**
 * Settlements plan 5.2 (N-18): per driver, the periods their final statements already covered (voided ones do not count), so an item delivered inside one (a delivery entered late, or
 * backdated) can be called late, from a closed period. Only statements whose period ends on or after `since` are read.
 */
type ClosedPeriod = { start: string; end: string; number: string };
async function closedPeriods(db: Db, workspaceId: string, driverIds: readonly string[], since: string, until?: string): Promise<Map<string, ClosedPeriod[]>> {
  const out = new Map<string, ClosedPeriod[]>();
  if (driverIds.length === 0) return out;
  const rows = await db.settlement.findMany({
    where: { workspaceId, status: "final", driverId: { in: [...driverIds] }, periodEnd: { gte: new Date(`${since}T00:00:00Z`) }, ...(until ? { periodStart: { lte: new Date(`${until}T00:00:00Z`) } } : {}) },
    select: { driverId: true, number: true, periodStart: true, periodEnd: true },
    orderBy: [{ periodStart: "asc" }, { id: "asc" }]
  });
  for (const r of rows) {
    const list = out.get(r.driverId) ?? [];
    list.push({ start: ymd(r.periodStart), end: ymd(r.periodEnd), number: r.number });
    out.set(r.driverId, list);
  }
  return out;
}

/** The final statement whose period holds this delivery, on the workspace's calendar, if any. */
const closedBy = (at: number, tz: string, periods: readonly ClosedPeriod[] | undefined): ClosedPeriod | null => {
  if (!periods || periods.length === 0) return null;
  const day = dallasDay(at, tz);
  return periods.find((p) => p.start <= day && day <= p.end) ?? null;
};

/** The caution on a draft carrying items delivered inside a period a final statement already covered. */
export function lateText(late: ReadonlyArray<{ loadNumber: string | null; number: string }>): string | null {
  if (late.length === 0) return null;
  const numbers = [...new Set(late.map((l) => l.number))];
  const which = late.map((l) => l.loadNumber ?? "a load").slice(0, 3).join(", ");
  return `Late, from a closed period: ${which}${late.length > 3 ? ` and ${late.length - 3} more` : ""} ${late.length === 1 ? "was" : "were"} delivered inside the period ${numbers.join(", ")} already settled. Check ${late.length === 1 ? "it was" : "they were"} not paid there some other way.`;
}

/** Keep what has been typed. Hours and lines can be saved unfinished; only what is plainly wrong (a bad number) is refused. */
export async function saveDraft(id: string, draft: Draft, workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<SettleResult> {
  const al = await allowedFor(workspaceId, allowed);
  const s = await prisma.settlement.findFirst({ where: { id, workspaceId, ...driverIn(al) }, include: { driver: true } });
  if (!s) return { ok: false, error: "That statement does not exist." };
  if (s.status !== "draft") return { ok: false, error: "A finalized statement cannot be changed." };
  if (isStale(draft, s)) return staleDraft(s.number);
  const { loads, fuelOptions, statement, choices, percent } = await draftStatement(s, draft);
  if (Object.keys(statement.errors).length > 0) return { ok: false, errors: statement.errors };
  const onStatement = new Set(loads.map((l) => lineKey(l)));
  const hours: Record<string, string> = {};
  for (const [k, v] of Object.entries(draft.hours)) if (onStatement.has(k) && v.trim() !== "") hours[k] = v.trim();
  const adjustments = draft.adjustments.filter((r) => r.label.trim() !== "" || r.amount.trim() !== "").map((r) => ({ label: r.label.trim(), amount: r.amount.trim(), ...(isAdjustmentType(r.type) ? { type: r.type } : {}), ...(r.loadId ? { loadId: r.loadId } : {}) }));
  // Written only while it is still a draft: a statement finalized or discarded a moment ago (another tab, another person) is not overwritten with what was typed.
  const offeredFuel = deductible(fuelOptions);
  const fuelIds = (draft.fuel ?? []).filter((id) => offeredFuel.has(id));
  const changed = JSON.stringify([typedHours(s.hours), typedAdjustments(s.adjustments), typedFuelIds(s.fuelIds), typedChoices(s.deductionChoices), typedPercent(s.percentChoices)]) !== JSON.stringify([hours, adjustments, fuelIds, choices, percent]);
  const saved = await prisma.$transaction(async (tx) => {
    // Written only over the draft as it was read: a save by someone else in between (its updatedAt moved) is not overwritten.
    const out = await tx.settlement.updateMany({ where: { id, workspaceId, status: "draft", updatedAt: s.updatedAt }, data: { hours: hours as Prisma.InputJsonObject, adjustments: adjustments as unknown as Prisma.InputJsonArray, fuelIds: fuelIds as unknown as Prisma.InputJsonArray, deductionChoices: choices as unknown as Prisma.InputJsonObject, percentChoices: percent as unknown as Prisma.InputJsonObject } });
    if (out.count !== 1) return null;
    if (changed) await recordAudit({ entity: "settlement", action: "statement_saved", summary: `${s.number} saved: ${Object.keys(hours).length} ${Object.keys(hours).length === 1 ? "hours entry" : "hours entries"}, ${adjustments.length} ${adjustments.length === 1 ? "adjustment" : "adjustments"}`, before: null, after: { Statement: s.number, Hours: Object.keys(hours).length, Adjustments: adjustments.length }, at: new Date(), workspaceId }, tx);
    return (await tx.settlement.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } })).updatedAt.toISOString();
  });
  if (saved == null) {
    const now = await prisma.settlement.findFirst({ where: { id, workspaceId }, select: { status: true } });
    return now?.status === "draft" ? staleDraft(s.number) : { ok: false, error: "This statement was finalized or discarded while you were editing it. Reload it." };
  }
  return { ok: true, id, version: saved };
}

/**
 * `confirmedTotal` is the total the person was looking at when they pressed Finalize. If the loads or their pay changed since (a load delivered, a rate corrected) the statement now
 * comes to something else, and it is refused with the new figure rather than frozen at a number nobody saw.
 *
 * Rule K: a statement below zero, whatever took it there, is finalized only with `confirmNegative`. The whole statement is worked out again inside the transaction, with the driver locked: the
 * loads, the fuel, the receipts, and the deductions against the ledger as it then stands. If anything on it moved a moment ago (a load's pay corrected, a cap or the escrow goal reached by
 * another statement) it is refused. The ledger rows are written in the same transaction as the statement rows.
 *
 * Settlements plan 2.2: a contractor's statement that comes to $0.00 or less has nothing to pay, so it is settled here: stamped paid with a method that moves no money. Below zero, the shortfall
 * is carried forward as an advance (CARRIED_METHOD) whose ledger entry is this statement's, so voiding it takes the advance back too.
 */
export async function finalizeSettlement(id: string, draft: Draft, now = new Date(), workspaceId = currentWorkspaceId(), confirmed: Confirmed = null, confirmNegative = false, allowed?: Terminals, confirmEstimate = false): Promise<SettleResult> {
  const confirmedTotal = confirmed == null ? null : typeof confirmed === "number" ? confirmed : confirmed.total;
  const confirmedLines = confirmed != null && typeof confirmed === "object" ? (confirmed.lines ?? null) : null;
  const al = await allowedFor(workspaceId, allowed);
  const s = await prisma.settlement.findFirst({ where: { id, workspaceId, ...driverIn(al) }, include: { driver: true } });
  if (!s) return { ok: false, error: "That statement does not exist." };
  if (s.status !== "draft") return { ok: false, error: s.status === "final" ? "This statement is already finalized." : "A voided statement cannot be finalized. Start a new one." };
  // Finalized from what this person typed only when nobody else saved the draft since they read it; otherwise what the other person saved would not be on it.
  if (isStale(draft, s)) return staleDraft(s.number);
  const { statement, fuelOptions } = await draftStatement(s, draft, prisma, now);
  // A fuel purchase ticked on this draft that an open exception flag holds now is refused by name (Fuel review 1.4, Q4): it would otherwise drop off silently and change the total.
  const heldPick = fuelOptions.filter((f) => f.held && (draft.fuel ?? []).includes(f.id));
  if (heldPick.length > 0) {
    const f = heldPick[0]!;
    if (f.canada) return { ok: false, error: `The fuel purchase of ${f.on}${f.location ? ` at ${f.location}` : ""} (${money(f.amount)} as written) was bought in Canada: litres and Canadian dollars are not converted, so it never comes off by itself. Untick it, and add it as an adjustment in US dollars if it comes off.` };
    return { ok: false, error: `The fuel purchase of ${f.on}${f.location ? ` at ${f.location}` : ""} (${money(f.amount)}) has an open flag: ${f.held}. Clear it on Fuel, or untick it, then finalize again.` };
  }
  if (Object.keys(statement.errors).length > 0) return { ok: false, errors: statement.errors, error: statement.blockers[0] };
  if (statement.blockers.length > 0) return { ok: false, error: statement.blockers[0] };
  if (confirmedTotal != null && !new Prisma.Decimal(statement.total).toDecimalPlaces(2).equals(new Prisma.Decimal(confirmedTotal).toDecimalPlaces(2))) return { ok: false, error: `${s.number} now comes to ${money(statement.total)}, not the ${money(confirmedTotal)} you were looking at: a load or its pay changed. Review it, then finalize again.` };
  if (confirmedLines != null && statementFingerprint(statement) !== confirmedLines) return { ok: false, error: `${s.number} changed while you were looking at it: a load, a fuel purchase, a receipt or a deduction on it is not the one you saw. Review it, then finalize again.` };

  if (statement.needsConfirm && !confirmNegative) return { ok: false, error: `What comes off takes ${s.number} below zero, to ${money(statement.total)}. Confirm that ${s.driver.name} ends up owing it, or take something off this time.` };

  // A contractor paid by the hour on the estimate: only when a person says the estimate is right (settlements plan 4.4). A company driver never is (computeStatement).
  if (statement.needsEstimateOk && !confirmEstimate) return { ok: false, error: `${s.number} pays estimated hours nobody entered. Type the hours, or tick that the estimate is right.` };

  const period = periodText(ymd(s.periodStart), ymd(s.periodEnd));
  const after: AuditSnapshot = { Statement: s.number, Driver: s.driver.name, Period: period, Loads: statement.lines.length, "Pay for loads": money(statement.loadsTotal), Adjustments: money(statement.adjustmentsTotal), ...(statement.fuel.length > 0 ? { "Fuel card": `-${money(statement.fuelTotal)}` } : {}), ...(statement.deductions.length > 0 ? { "Deductions, escrow and advances": money(statement.deductionsTotal) } : {}), ...(statement.needsConfirm ? { "Below zero": "Confirmed" } : {}), ...(statement.needsEstimateOk ? { "Estimated hours": "Confirmed" } : {}), Total: money(statement.total) };
  const hours: Record<string, string> = {};
  for (const [k, v] of Object.entries(draft.hours)) if (statement.lines.some((l) => lineKey(l) === k) && v.trim() !== "") hours[k] = v.trim();
  try {
    await prisma.$transaction(async (tx) => {
      // The driver is locked first, so two statements for one driver finalize one after the other and each sees the ledger the other left.
      await tx.$queryRaw`select id from drivers where id = ${s.driverId} for update`;
      // Worked out again under the lock (settlements plan 2.7), and what moved is said. Its worker type is the one classification (Payroll plan Phase 2): the driver's resolved pay
      // arrangement, frozen on the statement below, so a later reclassification never rewrites what this statement was paid as.
      const { statement: fresh, workerType, loads: paidLoads, percent } = await draftStatement(s, draft, tx, now);
      if (Object.keys(fresh.errors).some((k) => k.startsWith("skip.") || k.startsWith("release.")) || JSON.stringify(fresh.deductions) !== JSON.stringify(statement.deductions)) {
        // A carried shortfall is cut to the pay, so it moves with a load: only a deduction that moved on its own is said to be one.
        if (statementFingerprint({ ...fresh, deductions: [] }) === statementFingerprint({ ...statement, deductions: [] })) throw new DeductionsMoved();
      }
      if (JSON.stringify(fresh.fuel.map((f) => f.id)) !== JSON.stringify(statement.fuel.map((f) => f.id))) throw new FuelTaken();
      const back = (st: Statement) => JSON.stringify(st.adjustments.filter((a) => a.receiptId || a.fuelRefundId).map((a) => [a.receiptId, a.fuelRefundId, a.amount]));
      if (back(fresh) !== back(statement)) throw new ReceiptsMoved();
      if (Object.keys(fresh.errors).length > 0 || fresh.blockers.length > 0 || statementFingerprint(fresh) !== statementFingerprint(statement)) throw new StatementMoved(fresh.blockers[0] ?? null);
      // Nothing to pay on a contractor's statement: settled now (see above). An employee's never gets here at or below zero (employeeBlockers).
      const totalCents = new Prisma.Decimal(statement.total).times(100).toDecimalPlaces(0);
      const settledAs = workerType !== "contractor" || totalCents.gt(0) ? null : totalCents.lt(0) ? CARRIED_FORWARD : SETTLED_ZERO;
      // Claimed from the state it was read in: a draft finalized or discarded a moment ago is not finalized again.
      const claimed = await tx.settlement.updateMany({
        where: { id, workspaceId, status: "draft", ...(draft.version != null ? { updatedAt: s.updatedAt } : {}) },
        data: {
          status: "final",
          lines: statement.lines as unknown as Prisma.InputJsonArray,
          adjustments: statement.adjustments as unknown as Prisma.InputJsonArray,
          fuel: statement.fuel as unknown as Prisma.InputJsonArray,
          fuelIds: statement.fuel.map((f) => f.id) as unknown as Prisma.InputJsonArray,
          hours: hours as Prisma.InputJsonObject,
          percentChoices: percent as unknown as Prisma.InputJsonObject,
          total: new Prisma.Decimal(statement.total),
          finalizedAt: now,
          ...(settledAs ? { paidAt: now, paidMethod: settledAs } : {}),
          payClockFrom: workerType === "contractor" ? payClock(paidLoads) : null,
          workerType,
          payrollEmployeeId: s.driver.payrollEmployeeId
        }
      });
      if (claimed.count !== 1) throw new LostDraft();
      const loadLines = statement.lines.filter((l) => l.loadLegId == null);
      const legLines = statement.lines.filter((l) => l.loadLegId != null);
      if (loadLines.length > 0) {
        await tx.settlementLoad.createMany({ data: loadLines.map((l) => ({ settlementId: id, loadId: l.loadId, amount: new Prisma.Decimal(l.amount ?? 0) })) });
      }
      if (legLines.length > 0) {
        await tx.settlementLeg.createMany({ data: legLines.map((l) => ({ workspaceId, settlementId: id, loadLegId: l.loadLegId!, loadId: l.loadId, amount: new Prisma.Decimal(l.amount ?? 0) })) });
      }
      // The statement as rows (rule J), from the same Statement the JSON above is written from. They must come to the total frozen with it, to the cent, or nothing is finalized.
      const rows = statementRows(statement);
      if (!new Prisma.Decimal(rowsTotalCents(rows)).equals(new Prisma.Decimal(statement.total).times(100).toDecimalPlaces(0))) throw new Error(`${s.number}: the statement rows do not add up to its total`);
      if (rows.length > 0)
        await tx.settlementLine.createMany({
          data: rows.map((r) => ({
            workspaceId,
            settlementId: id,
            sort: r.sort,
            kind: r.kind,
            label: r.label,
            basis: r.basis,
            amount: new Prisma.Decimal(r.amount),
            loadId: r.loadId,
            loadNumber: r.loadNumber,
            deliveredAt: r.deliveredAt ? new Date(r.deliveredAt) : null,
            payKind: r.payKind,
            payRate: r.payRate == null ? null : new Prisma.Decimal(r.payRate),
            hours: r.hours == null ? null : new Prisma.Decimal(r.hours),
            fuelTransactionId: r.fuelTransactionId,
            gallons: r.gallons == null ? null : new Prisma.Decimal(r.gallons),
            deductionId: r.deductionId,
            advanceId: r.advanceId,
            adjustmentType: r.adjustmentType
          }))
        });
      // The driver's ledger: one entry per deduction, escrow, release and advance repayment line, tied to this statement so voiding it removes exactly these.
      const ledger = statement.deductions.filter((d) => d.kind !== "escrow_interest");
      if (ledger.length > 0)
        await tx.driverLedgerEntry.createMany({
          data: ledger.map((d) => ({ workspaceId, driverId: s.driverId, deductionId: d.deductionId, advanceId: d.advanceId, settlementId: id, kind: d.kind, label: d.label, amount: new Prisma.Decimal(d.amount), reason: d.kind === "escrow_release" ? d.basis : null }))
        });
      // The stretch each interest line pays is this statement's until it is voided, so it is never paid twice.
      const interest = statement.deductions.filter((d): d is InterestLine => d.kind === "escrow_interest" && "interest" in d);
      if (interest.length > 0)
        await tx.escrowInterestClaim.createMany({ data: interest.map((d) => ({ workspaceId, driverId: s.driverId, settlementId: id, quarter: d.interest.quarter, fromOn: new Date(`${d.interest.from}T00:00:00Z`), throughOn: new Date(`${d.interest.through}T00:00:00Z`), amount: new Prisma.Decimal(d.amount) })) });
      // The shortfall, carried forward: owed back by the driver on later statements, as far as each covers it. Its entry is this statement's (its settlementId), which is how a void finds it.
      if (settledAs === CARRIED_FORWARD) {
        const shortfall = totalCents.negated().div(100);
        const givenOn = dallasDay(now.getTime(), await workspaceTimezone(workspaceId));
        const label = advanceLabel({ amountCents: totalCents.negated().toNumber(), givenOn, method: CARRIED_METHOD, note: s.number });
        const a = await tx.driverAdvance.create({ data: { workspaceId, driverId: s.driverId, amount: shortfall, givenOn: new Date(`${givenOn}T00:00:00Z`), method: CARRIED_METHOD, repayAmount: shortfall, note: s.number } });
        await tx.driverLedgerEntry.create({ data: { workspaceId, driverId: s.driverId, advanceId: a.id, settlementId: id, kind: "advance", label, amount: shortfall, reason: `${s.number} came to ${money(statement.total)}` } });
        await recordAudit({ entity: "fleet", entityId: s.driverId, action: "advance_given", summary: `${s.driver.name}: ${money(shortfall.toNumber())} carried forward from ${s.number}, taken back on later statements as far as each covers it`, before: null, after: { "Carried forward": money(shortfall.toNumber()), From: s.number }, at: now, workspaceId }, tx);
      }
      // Each fuel purchase comes off one statement, once: taken from the state it was read in, so one a second statement took a moment ago stops this one rather than coming off twice. It
      // must still be settled: a purchase the card voided since the draft was read stops the finalize the same way.
      if (statement.fuel.length > 0) {
        const taken = await tx.fuelTransaction.updateMany({ where: { id: { in: statement.fuel.map((f) => f.id) }, workspaceId, settlementId: null, status: "settled" }, data: { settlementId: id } });
        if (taken.count !== statement.fuel.length) throw new FuelTaken();
      }
      // The receipts paid back on it: each is on one statement, once. One declined, put back or taken by another statement since the draft was read stops this one.
      const receiptIds = statement.adjustments.flatMap((a) => (a.receiptId ? [a.receiptId] : []));
      if (receiptIds.length > 0) {
        const taken = await tx.driverReceipt.updateMany({ where: { id: { in: receiptIds }, workspaceId, driverId: s.driverId, state: "approved", settlementId: null }, data: { settlementId: id } });
        if (taken.count !== receiptIds.length) throw new ReceiptsMoved();
      }
      // The voided fuel purchases paid back on it: each once. One another statement paid back a moment ago stops this one, as a receipt does.
      const refundIds = statement.adjustments.flatMap((a) => (a.fuelRefundId ? [a.fuelRefundId] : []));
      if (refundIds.length > 0) {
        const taken = await tx.fuelTransaction.updateMany({ where: { id: { in: refundIds }, workspaceId, status: "void", refundSettlementId: null, settlement: { is: { status: "final", driverId: s.driverId } } }, data: { refundSettlementId: id } });
        if (taken.count !== refundIds.length) throw new ReceiptsMoved();
      }
      // Each load or relay leg's own history says it was paid, and on what.
      for (const l of statement.lines) {
        await recordAudit({ entity: "settlement", action: "load_settled", loadId: l.loadId, loadNumber: l.loadNumber, summary: `Paid to ${s.driver.name} on ${s.number}: ${money(l.amount ?? 0)}${l.legLabel ? ` (${l.legLabel})` : ""}`, before: null, after: { Statement: s.number, ...(l.legLabel ? { Leg: l.legLabel } : {}), Pay: money(l.amount ?? 0) }, at: now, workspaceId }, tx);
      }
      // An extra tied to a load is on that load's history too.
      for (const a of statement.adjustments) {
        if (!a.loadId) continue;
        await recordAudit({ entity: "settlement", action: "load_settled", loadId: a.loadId, loadNumber: a.loadNumber ?? null, summary: `${adjustmentText({ ...a, loadNumber: null })}, ${money(a.amount)}, ${a.amount < 0 ? "taken off" : "paid to"} ${s.driver.name} on ${s.number}`, before: null, after: { Statement: s.number, For: adjustmentText({ ...a, loadNumber: null }), Pay: money(a.amount) }, at: now, workspaceId }, tx);
      }
      await emitStatement(tx, workspaceId, id, "finalized", now);
      await recordAudit(
        { entity: "settlement", action: "statement_finalized", summary: `${s.number} finalized for ${s.driver.name}: ${statement.lines.length} ${statement.lines.length === 1 ? "load" : "loads"}, ${money(statement.total)}`, before: { Status: "Draft" }, after: settledAs ? { ...after, Settled: nonCashLabel(settledAs) } : after, at: now, workspaceId },
        tx
      );
    });
  } catch (e) {
    if (e instanceof LostDraft) {
      const after = await prisma.settlement.findFirst({ where: { id, workspaceId }, select: { status: true } });
      return after?.status === "draft" ? staleDraft(s.number) : { ok: false, error: `${s.number} was just finalized or discarded by someone else. Reload it.` };
    }
    if (e instanceof FuelTaken) return { ok: false, error: "A fuel purchase on this statement was just deducted on another statement, or the card voided it. Reload it and pick again." };
    if (e instanceof ReceiptsMoved) return { ok: false, error: `A receipt or a fuel refund on ${s.number} was just changed or paid back on another statement. Reload it and review.` };
    if (e instanceof StatementMoved) return { ok: false, error: e.why ?? `A load on ${s.number}, or its pay, was just changed or settled on another statement. Reload it and review.` };
    if (e instanceof DeductionsMoved) return { ok: false, error: `${s.driver.name}'s deductions or escrow balance changed while you were looking (another statement was finalized or voided). Reload ${s.number} and review it.` };
    if (isUniqueViolation(e)) return { ok: false, error: "A load or leg on this statement was just settled on another one. Reload it and try again." };
    throw e;
  }
  return { ok: true, id };
}

/**
 * Where the 15 days a lessor has to pay (49 CFR 376.12(f)) count from: the earliest of its loads to have its delivery papers in, since each trip's days run from its own. A load with none yet has
 * not started them. Null when there is nothing to count from (no loads): then it is counted from the finalize, as any other statement is.
 */
function payClock(loads: readonly SettlementLoad[]): Date | null {
  const at = loads.flatMap((l) => (l.papersAt ? [l.papersAt] : [])).sort()[0];
  return at ? new Date(at) : null;
}

class StatementMoved extends Error {
  constructor(readonly why: string | null) {
    super("a load or its pay moved");
  }
}

class ReceiptsMoved extends Error {
  constructor() {
    super("a receipt moved");
  }
}

class DeductionsMoved extends Error {
  constructor() {
    super("the deductions or the escrow balance moved");
  }
}

class CarriedRepaid extends Error {
  constructor(readonly number: string | null) {
    super("a carried shortfall was already repaid");
  }
}

class AdvanceBroken extends Error {
  constructor() {
    super("an advance balance would leave its bounds");
  }
}

class EscrowSpent extends Error {
  constructor() {
    super("escrow held by this statement was already released");
  }
}

class FuelTaken extends Error {
  constructor() {
    super("a fuel purchase was taken by another statement");
  }
}

class LostDraft extends Error {
  constructor() {
    super("statement is no longer a draft");
  }
}

/** Take a final statement back: it stays on record as void, and its loads can go on another statement. */
export async function voidSettlement(id: string, reason: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<SettleResult> {
  const why = reason.trim();
  if (why.length < 3) return { ok: false, error: "Say why the statement is being voided." };
  const al = await allowedFor(workspaceId, allowed);
  const s = await prisma.settlement.findFirst({ where: { id, workspaceId, ...driverIn(al) }, include: { driver: true } });
  if (!s) return { ok: false, error: "That statement does not exist." };
  if (s.status !== "final") return { ok: false, error: "Only a finalized statement can be voided." };
  // Voiding frees its loads to be paid on another statement. Once the statement has been sent to payroll the driver has been paid on it, so that would pay them twice.
  const pState = payrollStateOf(s, now);
  // One settled at finalize with nothing to pay (settlements plan 2.2) paid no one, so it can be taken back; any other paid statement cannot.
  const settledAs = isNonCashMethod(s.paidMethod) ? s.paidMethod : null;
  if (pState === "paid" && !settledAs) return { ok: false, error: `${s.number} was marked paid${s.paidAt ? ` ${ymd(s.paidAt)}` : ""}, so the driver has been paid on it. It cannot be voided; correct it on the next statement.` };
  if (pState === "sending") return { ok: false, error: `${s.number} is being sent to payroll right now. Wait a moment and reload it.` };
  if (pState === "unconfirmed") return { ok: false, error: `${s.number} was sent to payroll without a clear answer. Wait for confirmation or ask an admin to resolve its payroll status before voiding.` };
  if (pState === "sent") return { ok: false, error: `${s.number} was sent to payroll, so the driver has been paid on it. It cannot be voided; correct it on the next statement.` };
  const total = numOrNull(s.total) ?? 0;
  try {
    await prisma.$transaction(async (tx) => {
      // Checked again in the transaction that voids it: a statement sent to payroll a moment ago is not voided.
      const voided = await tx.settlement.updateMany({ where: { id, workspaceId, status: "final", payrollSentAt: null, ...(settledAs ? { paidMethod: settledAs } : { paidAt: null }) }, data: { status: "void", voidedAt: now, voidReason: why, ...(settledAs ? { paidAt: null, paidMethod: null } : {}) } });
      if (voided.count !== 1) throw new PaidAlready();
      const [freed, freedLegs] = await Promise.all([
        tx.settlementLoad.findMany({ where: { settlementId: id }, select: { load: { select: { id: true, loadNumber: true } } } }),
        tx.settlementLeg.findMany({ where: { settlementId: id }, select: { load: { select: { id: true, loadNumber: true } }, loadLeg: { select: { seq: true, kind: true } } } })
      ]);
      await tx.settlementLoad.deleteMany({ where: { settlementId: id } });
      await tx.settlementLeg.deleteMany({ where: { settlementId: id } });
      // Its fuel purchases go back to being available: they were deducted on a statement that no longer stands.
      await tx.fuelTransaction.updateMany({ where: { settlementId: id, workspaceId }, data: { settlementId: null } });
      // So do the receipts paid back on it: still approved, for the next statement.
      await tx.driverReceipt.updateMany({ where: { settlementId: id, workspaceId }, data: { settlementId: null } });
      // And the fuel refunds it paid back: owed again, on the next statement.
      await tx.fuelTransaction.updateMany({ where: { refundSettlementId: id, workspaceId }, data: { refundSettlementId: null } });
      // The interest it paid is owed again.
      await tx.escrowInterestClaim.deleteMany({ where: { settlementId: id, workspaceId } });
      // The ledger entries this statement made go with it (its statement rows stay, rule J). Escrow it held that a later statement already paid back would leave less than nothing held.
      await tx.$queryRaw`select id from drivers where id = ${s.driverId} for update`;
      const mine = await tx.driverLedgerEntry.findMany({ where: { settlementId: id, workspaceId }, select: { advanceId: true, kind: true } });
      // The shortfall this statement carried forward: once a later statement has taken any of it back, that one is voided first.
      const carried = mine.flatMap((e) => (e.kind === "advance" && e.advanceId ? [e.advanceId] : []));
      if (carried.length > 0) {
        const repaid = await tx.driverLedgerEntry.findFirst({ where: { workspaceId, advanceId: { in: carried }, kind: "advance_repaid" }, select: { settlement: { select: { number: true } } } });
        if (repaid) throw new CarriedRepaid(repaid.settlement?.number ?? null);
      }
      const removed = await tx.driverLedgerEntry.deleteMany({ where: { settlementId: id, workspaceId } });
      if (removed.count > 0) {
        const held = await tx.driverLedgerEntry.aggregate({ where: { workspaceId, driverId: s.driverId, kind: { in: ["escrow", "escrow_release"] } }, _sum: { amount: true } });
        if (new Prisma.Decimal(held._sum.amount ?? 0).gt(0)) throw new EscrowSpent();
        // Each advance this statement repaid must still read between nothing owed and the whole advance: the repayment going back can never leave more owed than was given.
        const touched = [...new Set(mine.flatMap((e) => (e.advanceId ? [e.advanceId] : [])))];
        if (touched.length > 0) {
          const [owed, given] = await Promise.all([
            tx.driverLedgerEntry.groupBy({ by: ["advanceId"], where: { workspaceId, advanceId: { in: touched } }, _sum: { amount: true } }),
            tx.driverAdvance.findMany({ where: { id: { in: touched }, workspaceId }, select: { id: true, amount: true } })
          ]);
          for (const a of given) {
            const o = new Prisma.Decimal(owed.find((g) => g.advanceId === a.id)?._sum.amount ?? 0);
            if (o.lt(0) || o.gt(a.amount)) throw new AdvanceBroken();
          }
        }
      }
      // The carried advance goes with its entry: left behind, the books would go on reading it.
      if (carried.length > 0) await tx.driverAdvance.deleteMany({ where: { id: { in: carried }, workspaceId, method: CARRIED_METHOD } });
      for (const f of freed) await recordAudit({ entity: "settlement", action: "load_released", loadId: f.load.id, loadNumber: f.load.loadNumber, summary: `Released from ${s.number}: it can be paid on another statement`, reason: why, before: { Statement: s.number }, after: { Statement: null }, at: now, workspaceId }, tx);
      for (const fl of freedLegs) await recordAudit({ entity: "settlement", action: "load_released", loadId: fl.load.id, loadNumber: fl.load.loadNumber, summary: `Leg ${fl.loadLeg.seq} released from ${s.number}: it can be paid on another statement`, reason: why, before: { Statement: s.number, Leg: fl.loadLeg.seq }, after: { Statement: null }, at: now, workspaceId }, tx);
      await emitStatement(tx, workspaceId, id, "voided", now);
      await recordAudit(
        { entity: "settlement", action: "statement_voided", summary: `${s.number} voided for ${s.driver.name} (${money(total)}); its loads can be paid again`, reason: why, before: { Status: "Final", Total: money(total) }, after: { Status: "Void" }, at: now, workspaceId },
        tx
      );
    });
  } catch (e) {
    if (e instanceof PaidAlready) return { ok: false, error: `${s.number} was just paid or sent to payroll, so it cannot be voided.` };
    if (e instanceof CarriedRepaid) return { ok: false, error: `The shortfall ${s.number} carried forward was already taken back${e.number ? ` on ${e.number}` : ""}. Void that one first.` };
    if (e instanceof AdvanceBroken) return { ok: false, error: `Voiding ${s.number} would leave an advance owing less than nothing or more than was given. Check ${s.driver.name}'s advances before voiding it.` };
    if (e instanceof EscrowSpent) return { ok: false, error: `Escrow held on ${s.number} was already paid back to ${s.driver.name} on a later statement. Void that one first.` };
    throw e;
  }
  return { ok: true, id };
}

export const STATEMENT_PAID_METHODS = ["check", "transfer", "cash", "other", "payroll_outside"] as const;
/** Paid in the fleet's own payroll run, outside the desk (Payroll plan Phase 2): the only way a company driver's (W-2) statement is recorded paid by hand. */
export const PAID_OUTSIDE_PAYROLL = "payroll_outside";

/**
 * Record that the driver was paid on a final statement outside payroll (a check, a transfer, cash), on a Dallas day not in the future. From then on it cannot be voided and cannot be
 * sent to payroll (that would pay the driver twice). Made from the state it was read in; audited.
 */
export async function markSettlementPaid(id: string, input: { paidOn: string; method: string; reference?: string }, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<SettleResult> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.paidOn)) return { ok: false, errors: { paidOn: "Pick the day the driver was paid." } };
  // A day a little ahead is allowed (the desk's date can be a day behind the person's), no more.
  if (input.paidOn > ymd(new Date(now.getTime() + 24 * 3_600_000))) return { ok: false, errors: { paidOn: "That day has not come yet." } };
  if (!(STATEMENT_PAID_METHODS as readonly string[]).includes(input.method)) return { ok: false, errors: { method: "Pick how the driver was paid." } };
  const al = await allowedFor(workspaceId, allowed);
  const s = await prisma.settlement.findFirst({ where: { id, workspaceId, ...driverIn(al) }, include: { driver: true, lineRows: { select: { kind: true, amount: true, adjustmentType: true } } } });
  if (!s) return { ok: false, error: "That statement does not exist." };
  if (s.status !== "final") return { ok: false, error: "Only a finalized statement is paid." };
  if (isNonCashMethod(s.paidMethod)) return { ok: false, error: `${s.number} was settled when it was finalized (${nonCashLabel(s.paidMethod)}): there is nothing to pay.` };
  // Rule E (Payroll plan Phase 2): a company driver's (W-2) wages are paid only through payroll, so their statement is recorded paid only as paid in the fleet's own
  // payroll run, with that run's reference. A check, transfer or cash would be wages paid with nothing withheld.
  const workerType = s.workerType ?? (await resolvedWorkerType(workspaceId, s.driverId));
  if (workerType === "employee" && input.method !== PAID_OUTSIDE_PAYROLL) return { ok: false, errors: { method: `${s.driver.name} is a company driver (W-2): their pay goes only through payroll. Record it as paid through your payroll, with the run's reference.` } };
  const unpayable = nothingToPay(s, workerType);
  if (unpayable) return { ok: false, error: unpayable };
  const reference = (input.reference ?? "").trim();
  if (input.method === PAID_OUTSIDE_PAYROLL && reference === "") return { ok: false, errors: { reference: "The payroll run or check number, so the books can find it." } };
  if (reference.length > 80) return { ok: false, errors: { reference: "That reference is too long (80 characters at most)." } };
  // Payroll plan Phase 3 (Q7): a contractor with no TIN on file at the 1099 threshold is held until a W-9 is in or an admin allows this statement.
  const held = (await tinBlocks(workspaceId, [{ id: s.id, driverId: s.driverId, workerType: s.workerType, tinOverrideAt: s.tinOverrideAt }], new Date(`${input.paidOn}T17:00:00Z`))).get(s.id);
  if (held) return { ok: false, error: tinBlockText(held) };
  const pState = payrollStateOf(s, now);
  if (pState === "paid") return { ok: false, error: `${s.number} was already marked paid${s.paidAt ? ` ${ymd(s.paidAt)}` : ""}.` };
  if (pState === "sending") return { ok: false, error: `${s.number} is being sent to payroll right now. Wait a moment and reload it.` };
  if (pState === "unconfirmed") return { ok: false, error: `${s.number} was sent to payroll without a clear answer. Wait for confirmation or ask an admin to resolve its payroll status before marking it paid.` };
  if (pState === "sent") return { ok: false, error: `${s.number} was sent to payroll, so the driver is being paid on it there.` };
  const done = await prisma.$transaction(async (tx) => {
    const outside = input.method === PAID_OUTSIDE_PAYROLL;
    // Settlements plan 5.4: a check number or transfer reference is kept on the statement (paidReference); a payroll run's stays in payrollReference, which the poll reads.
    const out = await tx.settlement.updateMany({ where: { id, workspaceId, status: "final", payrollSentAt: null, paidAt: null }, data: { paidAt: new Date(`${input.paidOn}T17:00:00Z`), paidMethod: input.method, ...(outside ? { payrollReference: reference } : { paidReference: reference || null }) } });
    if (out.count !== 1) return false;
    const how = outside ? `through payroll (run ${reference})` : `by ${input.method}${reference ? ` (${reference})` : ""}`;
    // Settlements plan 7.1: a partner hears that the driver was paid, in the same write.
    await emitStatement(tx, workspaceId, id, "paid", now);
    await recordAudit({ entity: "settlement", action: "statement_paid", summary: `${s.number} paid to ${s.driver.name} ${how} on ${input.paidOn}: ${money(numOrNull(s.total) ?? 0)}`, before: { Paid: null }, after: { Paid: input.paidOn, How: outside ? "Our payroll" : input.method, ...(reference ? { Reference: reference } : {}), Total: money(numOrNull(s.total) ?? 0) }, at: now, workspaceId }, tx);
    return true;
  });
  if (!done) return { ok: false, error: `${s.number} was just paid or sent to payroll by someone else. Reload it.` };
  return { ok: true, id };
}

/**
 * Why a final statement has nothing to be paid (settlements plan 2.1 and 2.2), or null. An employee's at or below zero, or with wages below zero, is one finalized before that was refused; a
 * contractor's is one finalized before it settled itself. Marking either paid would book money coming in from the driver.
 */
function nothingToPay(s: { number: string; total: unknown; lineRows: ReadonlyArray<{ kind: string; amount: Prisma.Decimal; adjustmentType: string | null }> }, workerType: string | null): string | null {
  const total = new Prisma.Decimal((s.total as Prisma.Decimal | null) ?? 0);
  if (workerType === "employee") {
    const why = s.lineRows.length > 0 ? employeeBlockers(s.lineRows.map((r) => ({ kind: r.kind, amount: num(r.amount), adjustmentType: r.adjustmentType })))[0] : undefined;
    if (why || total.lte(0)) return `${s.number}: ${why ?? "it comes to nothing or less, so there is nothing to pay."} Void it and correct it.`;
    return null;
  }
  return total.lte(0) ? `${s.number} comes to ${money(total.toNumber())}, so there is nothing to pay. Void it and finalize it again: it is then settled${total.lt(0) ? " and the shortfall carried forward" : ""}.` : null;
}

export type BatchPaidResult = { ok: true; paid: number } | { ok: false; error?: string; errors?: Record<string, string> };
/** At most this many statements are marked paid in one go (the payroll page's batch). */
export const PAID_BATCH_MAX = 200;

/**
 * Mark a batch of statements paid at once (Payroll plan Phase 4, P-9): the weekly run paid outside the desk, recorded with one check date, method and run reference.
 * The same rules as one at a time (rule E for company drivers, the no-TIN hold, nothing sent or paid already), checked for every statement first; then all of them
 * are marked in one step that only succeeds if none was paid or sent by someone else meanwhile, so the batch is all or nothing. One audit event per statement (found
 * on its history) and one for the batch.
 */
export async function markPaidBatch(statementIds: string[], input: { paidOn: string; method: string; reference?: string }, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals, who = ""): Promise<BatchPaidResult> {
  const ids = [...new Set(statementIds.filter((i) => typeof i === "string"))];
  if (ids.length < 1 || ids.length > PAID_BATCH_MAX) return { ok: false, error: `Pick one to ${PAID_BATCH_MAX} statements.` };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.paidOn)) return { ok: false, errors: { paidOn: "Pick the day the drivers were paid." } };
  if (input.paidOn > ymd(new Date(now.getTime() + 24 * 3_600_000))) return { ok: false, errors: { paidOn: "That day has not come yet." } };
  if (!(STATEMENT_PAID_METHODS as readonly string[]).includes(input.method)) return { ok: false, errors: { method: "Pick how the drivers were paid." } };
  const reference = (input.reference ?? "").trim();
  const outside = input.method === PAID_OUTSIDE_PAYROLL;
  if (outside && reference === "") return { ok: false, errors: { reference: "The payroll run or check number, so the books can find it." } };
  if (reference.length > 80) return { ok: false, errors: { reference: "That reference is too long (80 characters at most)." } };
  const al = await allowedFor(workspaceId, allowed);
  const rows = await prisma.settlement.findMany({ where: { id: { in: ids }, workspaceId, ...driverIn(al) }, include: { driver: true, lineRows: { select: { kind: true, amount: true, adjustmentType: true } } } });
  if (rows.length !== ids.length) return { ok: false, error: "A statement in the batch does not exist." };
  const types = await resolvedWorkerTypes(workspaceId, rows.filter((s) => !s.workerType).map((s) => s.driverId));
  const paidDay = new Date(`${input.paidOn}T17:00:00Z`);
  const held = await tinBlocks(workspaceId, rows, paidDay);
  for (const s of rows) {
    const name = `${s.number} (${s.driver.name})`;
    if (s.status !== "final") return { ok: false, error: `${name} is not finalized.` };
    const st = payrollStateOf(s, now);
    if (isNonCashMethod(s.paidMethod)) return { ok: false, error: `${name} was settled when it was finalized (${nonCashLabel(s.paidMethod)}): there is nothing to pay.` };
    if (st === "paid") return { ok: false, error: `${name} was already marked paid.` };
    if (st !== "none") return { ok: false, error: `${name} is with payroll, so the driver is being paid on it there.` };
    if ((s.workerType ?? types.get(s.driverId)) === "employee" && !outside) return { ok: false, errors: { method: `${name} is a company driver (W-2): their pay goes only through payroll. Mark the batch paid through your payroll, or leave them out.` } };
    const unpayable = nothingToPay(s, s.workerType ?? types.get(s.driverId) ?? null);
    if (unpayable) return { ok: false, error: `${s.driver.name}, ${unpayable}` };
    const h = held.get(s.id);
    if (h) return { ok: false, error: `${name}: ${tinBlockText(h)}` };
  }
  const total = rows.reduce((sum, s) => sum.plus(new Prisma.Decimal(numOrNull(s.total) ?? 0)), new Prisma.Decimal(0)).toNumber();
  const how = outside ? `through payroll (run ${reference})` : `by ${input.method}${reference ? ` (${reference})` : ""}`;
  const done = await prisma.$transaction(async (tx) => {
    const out = await tx.settlement.updateMany({
      where: { id: { in: ids }, workspaceId, status: "final", payrollSentAt: null, paidAt: null },
      data: { paidAt: paidDay, paidMethod: input.method, ...(outside ? { payrollReference: reference } : { paidReference: reference || null }) }
    });
    if (out.count !== ids.length) throw new PaidAlready();
    for (const s of rows) {
      await emitStatement(tx, workspaceId, s.id, "paid", now);
      await recordAudit({ entity: "settlement", entityId: s.id, action: "statement_paid", summary: `${s.number} paid to ${s.driver.name} ${how} on ${input.paidOn}: ${money(numOrNull(s.total) ?? 0)} (batch of ${ids.length})`, before: { Paid: null }, after: { Paid: input.paidOn, How: outside ? "Our payroll" : input.method, ...(reference ? { Reference: reference } : {}), Total: money(numOrNull(s.total) ?? 0) }, at: now, workspaceId }, tx);
    }
    await recordAudit({ entity: "settlement", action: "statement_paid", summary: `${ids.length} ${ids.length === 1 ? "statement" : "statements"} (${money(total)}) marked paid ${how} on ${input.paidOn}${who ? ` by ${who}` : ""}: ${rows.map((s) => s.number).join(", ")}`, before: null, after: { Statements: String(ids.length), Paid: input.paidOn, How: outside ? "Our payroll" : input.method, ...(reference ? { Reference: reference } : {}), Total: money(total) }, at: now, workspaceId }, tx);
    return true;
  }).catch((e) => {
    if (e instanceof PaidAlready) return false;
    throw e;
  });
  if (!done) return { ok: false, error: "A statement in the batch was just paid or sent to payroll by someone else. Reload the page." };
  return { ok: true, paid: ids.length };
}

class PaidAlready extends Error {
  constructor() {
    super("statement already sent to payroll");
  }
}

/** Throw a draft away, with why (settlements plan 7.2): the reason goes in the audit trail, as a void's does. Its number is never given again. */
export async function discardSettlement(id: string, reason: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<SettleResult> {
  const why = (reason ?? "").replace(/\s+/g, " ").trim();
  if (why.length < 3) return { ok: false, error: "Say why the draft is being thrown away." };
  if (why.length > 300) return { ok: false, error: "300 characters at most." };
  const al = await allowedFor(workspaceId, allowed);
  const s = await prisma.settlement.findFirst({ where: { id, workspaceId, ...driverIn(al) }, include: { driver: true } });
  if (!s) return { ok: false, error: "That statement does not exist." };
  if (s.status !== "draft") return { ok: false, error: "Only a draft can be discarded. A finalized statement is voided." };
  const gone = await prisma.$transaction(async (tx) => {
    // Deleted only while it is still a draft: racing a finalize must never delete the statement the driver is paid on.
    const out = await tx.settlement.deleteMany({ where: { id, workspaceId, status: "draft" } });
    if (out.count !== 1) return false;
    await recordAudit({ entity: "settlement", action: "statement_discarded", summary: `Draft ${s.number} for ${s.driver.name} discarded`, reason: why, before: { Statement: s.number, Status: "Draft" }, after: null, at: now, workspaceId }, tx);
    return true;
  });
  if (!gone) return { ok: false, error: `${s.number} was just finalized or discarded by someone else. Reload it.` };
  return { ok: true, id };
}

// ── Reading ────────────────────────────────────────────────────────────────────────────────────

export type SettlementView = {
  id: string;
  number: string;
  status: "draft" | "final" | "void";
  driver: { id: string; name: string; code: string | null; terminal: string | null };
  /** Who the statement is from: the workspace. */
  issuer: string;
  /** The company's identity for the sheet's header. */
  company: Company;
  start: string;
  end: string;
  periodLabel: string;
  /** Draft only: the loads the statement would pay today. */
  loads: SettlementLoad[];
  /** Draft only: the version a save or finalize must come from (see Draft.version). */
  version: string;
  /** Draft only: what has been typed. */
  hours: Record<string, string>;
  adjustmentRows: AdjustmentInput[];
  /** Draft only: the fuel card purchases that could come off this driver's pay, and the ids picked so far. */
  fuelOptions: FuelLine[];
  fuelPicked: string[];
  /** Draft only: the recurring deductions offered, the choices made so far, and the escrow held before this statement. */
  deductionOptions: DeductionOption[];
  deductionChoices: DeductionChoices;
  escrowHeldCents: number;
  /** Draft only: the approved receipts it pays back. */
  reimbursements: Reimbursement[];
  /** Draft only: fuel purchases the card voided after an earlier statement took them off, paid back on this one (plan 1.3). */
  fuelRefunds: FuelRefund[];
  /** Draft only: this driver's TONUs, cancelled runs and legs whose pay is to decide (settlements plan 4.2), whatever the statement's dates. */
  toDecide: PayItem[];
  /** Draft only: the loads an adjustment can be tied to. */
  adjustmentLoads: AdjustmentLoad[];
  /** Draft only: loads kept off it until their proof of delivery is in (settlements plan 4.6). */
  held: SettlementLoad[];
  /** Draft only: what each percent line covers, where it was ticked otherwise than the driver's agreement. */
  percent: PercentChoices;
  /** Draft only: what looks like it has been paid before, or wants a look first (settlements plan 4.5). Said, never a stop. */
  notes: string[];
  /** Draft only: open claims on loads they hauled, said when escrow is being released. */
  releaseNote: string | null;
  /** Draft only: the fleet's rates, for a line typed by hand. */
  payRates: PayItemRate[];
  /** Draft only: extras its loads look to have earned at the fleet's rates (settlements plan 4.7). Suggested, never added. */
  suggestions: Suggestion[];
  /** Draft only: escrow interest this statement pays, and the quarters owed that have no rate entered (settlements plan 3.2). */
  interest: InterestOwed;
  /** Draft only: the driver is out of service, so their escrow goes back; by when (settlements plan 3.3). Null for a driver in service. */
  escrowBack: EscrowReturn | null;
  /** The totals: live for a draft, as frozen for a final or void statement. */
  statement: Statement;
  finalizedAt: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  paidAt: string | null;
  paidMethod: string | null;
  payrollSentAt: string | null;
  payrollReference: string | null;
  /** The check number or transfer reference it was paid with outside payroll (settlements plan 5.4). */
  paidReference: string | null;
  /** When payroll last refused it (the phone then says "Payment delayed"); cleared when it is sent again. */
  payrollRejectedAt: string | null;
  /** W-2 or 1099: frozen on a finalized statement; a draft (or a statement from before that column) shows the driver's resolved pay arrangement. */
  workerType: "employee" | "contractor";
  /** An admin allowed paying it with no TIN on file (Payroll plan Phase 3): when, who and why. */
  tinOverride: { at: string; by: string | null; reason: string | null } | null;
};

export async function getSettlement(id: string, workspaceId = currentWorkspaceId(), terminal: Terminals = null): Promise<SettlementView | null> {
  const s = await prisma.settlement.findFirst({ where: { id, workspaceId }, include: { driver: true, workspace: true } });
  if (!s || (terminal != null && !inScope(terminal, s.driver.terminal))) return null;
  const base = {
    id: s.id,
    number: s.number,
    issuer: s.workspace.name,
    company: toCompany(s.workspace),
    driver: { id: s.driver.id, name: s.driver.name, code: s.driver.code, terminal: s.driver.terminal },
    start: ymd(s.periodStart),
    end: ymd(s.periodEnd),
    periodLabel: periodText(ymd(s.periodStart), ymd(s.periodEnd)),
    finalizedAt: s.finalizedAt?.toISOString() ?? null,
    voidedAt: s.voidedAt?.toISOString() ?? null,
    voidReason: s.voidReason,
    paidAt: s.paidAt?.toISOString() ?? null,
    paidMethod: s.paidMethod,
    payrollSentAt: s.payrollSentAt?.toISOString() ?? null,
    payrollReference: s.payrollReference,
    paidReference: s.paidReference,
    payrollRejectedAt: s.payrollRejectedAt?.toISOString() ?? null,
    workerType: (s.workerType === "employee" || s.workerType === "contractor" ? s.workerType : ((await resolvedWorkerType(workspaceId, s.driverId)) ?? "employee")) as "employee" | "contractor",
    tinOverride: s.tinOverrideAt ? { at: s.tinOverrideAt.toISOString(), by: s.tinOverrideBy, reason: s.tinOverrideReason } : null,
    version: s.updatedAt.toISOString()
  };
  if (s.status === "draft") {
    const hours = typedHours(s.hours);
    const adjustmentRows = typedAdjustments(s.adjustments);
    const fuelPicked = typedFuelIds(s.fuelIds);
    const { loads, fuelOptions, statement, deductionOptions, escrowHeldCents, choices, reimbursements, fuelRefunds, interest, adjustmentLoads, held, percent, workerType } = await draftStatement(s, { hours, adjustments: adjustmentRows, fuel: fuelPicked, deductions: typedChoices(s.deductionChoices), percent: typedPercent(s.percentChoices) });
    const [{ notes, release: releaseNote }, suggestions, payRates] = await Promise.all([statementNotes(prisma, workspaceId, { driverId: s.driverId, settlementId: s.id, loads, held, reimbursements, escrowHeldCents }, new Date()), suggestedExtras(prisma, workspaceId, loads), payItemRates(workspaceId)]);
    const toDecide = await payItems(workspaceId, { driverId: s.driverId });
    // Drivers plan Q5: a driver brought back with the old lease's escrow held keeps its end day, so the release is still offered against it.
    const escrowBack = s.driver.active && !s.driver.leaseEndedOn ? null : escrowReturn(s.driver.leaseEndedOn ? ymd(s.driver.leaseEndedOn) : null, dallasDay(Date.now(), await workspaceTimezone(workspaceId)));
    return { ...base, status: "draft", toDecide, adjustmentLoads, held, percent, notes, releaseNote, suggestions, payRates, workerType, escrowBack, interest, loads, hours, adjustmentRows, fuelOptions, fuelPicked: fuelPicked.filter((id) => fuelOptions.some((f) => f.id === id && !f.held)), deductionOptions, deductionChoices: choices, escrowHeldCents, reimbursements, fuelRefunds, statement };
  }
  const lines = (Array.isArray(s.lines) ? s.lines : []) as unknown as StatementLine[];
  const adjustments = (Array.isArray(s.adjustments) ? s.adjustments : []) as unknown as Adjustment[];
  const fuel = (Array.isArray(s.fuel) ? s.fuel : []) as unknown as FuelLine[];
  const deductions = (await frozenDeductions([s.id])).get(s.id) ?? [];
  return { ...base, status: s.status as "final" | "void", toDecide: [], adjustmentLoads: [], held: [], percent: {}, notes: [], releaseNote: null, suggestions: [], payRates: [], interest: NO_INTEREST, escrowBack: null, loads: [], hours: typedHours(s.hours), adjustmentRows: [], fuelOptions: [], fuelPicked: [], deductionOptions: [], deductionChoices: NO_CHOICES, escrowHeldCents: 0, reimbursements: [], fuelRefunds: [], statement: statementOf(lines, adjustments, fuel, deductions) };
}

export type SettlementRow = {
  id: string;
  number: string;
  status: string;
  driverId: string;
  driverName: string;
  periodStart: Date;
  periodEnd: Date;
  periodLabel: string;
  loads: number;
  loadsTotal: number;
  adjustmentsTotal: number;
  /** Fuel card purchases deducted (a positive amount that comes off). */
  fuelTotal: number;
  /** Recurring deductions, escrow held and escrow released, signed. */
  deductionsTotal: number;
  total: number | null;
  finalizedAt: Date | null;
  paidAt: Date | null;
  paidMethod: string | null;
  payrollSentAt: Date | null;
  payrollReference: string | null;
  paidReference: string | null;
  voidedAt: Date | null;
  voidReason: string | null;
  createdAt: Date;
  statement: Statement;
};

export const STATEMENTS_PAGE = 50;

/** How many statements there are in each state, and what the finalized ones come to. */
export async function settlementCounts(workspaceId = currentWorkspaceId(), terminal: Terminals = null) {
  const groups = await prisma.settlement.groupBy({ by: ["status"], where: { workspaceId, ...(terminal != null ? { driver: terminalIs(terminal) } : {}) }, _count: { _all: true }, _sum: { total: true } });
  const of = (status: string) => groups.find((g) => g.status === status);
  return { draft: of("draft")?._count._all ?? 0, final: of("final")?._count._all ?? 0, void: of("void")?._count._all ?? 0, finalTotal: numOrNull(of("final")?._sum.total) ?? 0 };
}

type SettlementWithDriver = Prisma.SettlementGetPayload<{ include: { driver: true } }>;

/** A final or void statement's deduction, escrow and release lines, read from its rows, not its JSON. */
async function frozenDeductions(ids: readonly string[]): Promise<Map<string, DeductionLine[]>> {
  const out = new Map<string, DeductionLine[]>();
  if (ids.length === 0) return out;
  const rows = await prisma.settlementLine.findMany({ where: { settlementId: { in: [...ids] }, kind: { in: [...DEDUCTION_ROW_KINDS] } }, orderBy: [{ settlementId: "asc" }, { sort: "asc" }] });
  for (const r of rows) {
    const list = out.get(r.settlementId) ?? [];
    list.push({ deductionId: r.deductionId, advanceId: r.advanceId, kind: r.kind as DeductionRowKind, label: r.label, basis: r.basis, amount: new Prisma.Decimal(r.amount).toNumber() });
    out.set(r.settlementId, list);
  }
  return out;
}

/**
 * Turns raw settlement rows into `SettlementRow`s, reading the eligible loads for every draft in ONE database query rather than one per draft.
 */
async function resolveSettlementRows(rows: SettlementWithDriver[], workspaceId: string): Promise<SettlementRow[]> {
  const drafts = rows.filter((s) => s.status === "draft");
  const [tz, rules] = await Promise.all([workspaceTimezone(workspaceId), payRules(workspaceId)]);
  const { payMilesBasis } = rules;
  const draftMap = new Map<string, { loads: SettlementLoad[]; statement: Statement }>();
  if (drafts.length > 0) {
    const boundsById = new Map<string, { from: Date; to: Date }>();
    let minFrom: Date | null = null;
    let maxTo: Date | null = null;
    for (const s of drafts) {
      const b = periodBounds(ymd(s.periodStart), ymd(s.periodEnd), tz);
      if (!b) continue;
      boundsById.set(s.id, b);
      if (!minFrom || b.from < minFrom) minFrom = b.from;
      if (!maxTo || b.to > maxTo) maxTo = b.to;
    }
    const driverIds = [...new Set(drafts.map((s) => s.driverId))];
    const [candidateLoads, candidateLegs] =
      minFrom && maxTo
        ? await Promise.all([
            prisma.load.findMany({
              where: {
                workspaceId,
                deletedAt: null,
                status: "completed",
                completedAt: { gte: minFrom, lt: maxTo },
                settlement: { is: null },
                legs: { none: { kind: "haul" } },
                assignment: { is: { driverId: { in: driverIds }, status: "completed" } }
              },
              include: { assignment: true, ...papersInclude },
              orderBy: [{ completedAt: "asc" }, { loadNumber: "asc" }]
            }),
            prisma.loadLeg.findMany({
              where: {
                workspaceId,
                driverId: { in: driverIds },
                status: "closed",
                endedAt: { gte: minFrom, lt: maxTo },
                settlementLeg: { is: null },
                payKind: { not: null },
                payRate: { not: null },
                load: { deletedAt: null, status: { not: "quote" } },
                OR: [{ kind: "positioning", milesDriven: { not: null } }, { kind: "haul", load: { status: "completed" } }]
              },
              include: { load: { select: legLoadSelect } },
              orderBy: [{ endedAt: "asc" }, { seq: "asc" }]
            })
          ])
        : [[], []];
    const hauls = await haulLegsOf(
      prisma,
      [...new Set(candidateLegs.filter((l) => l.kind === "haul").map((l) => l.loadId))]
    );
    const byDriver = new Map<string, Array<{ completedAt: Date; sortNum: string; sl: SettlementLoad }>>();
    for (const l of candidateLoads) {
      if (!l.assignment || !l.completedAt) continue;
      const list = byDriver.get(l.assignment.driverId) ?? [];
      list.push({ completedAt: l.completedAt, sortNum: l.loadNumber ?? "", sl: toSettlementLoad(l, payMilesBasis) });
      byDriver.set(l.assignment.driverId, list);
    }
    for (const lg of candidateLegs) {
      if (!lg.driverId || !lg.endedAt) continue;
      const list = byDriver.get(lg.driverId) ?? [];
      list.push({ completedAt: lg.endedAt, sortNum: `${lg.load.loadNumber ?? ""}:${String(lg.seq).padStart(4, "0")}`, sl: toSettlementLeg(lg, hauls.get(lg.loadId) ?? []) });
      byDriver.set(lg.driverId, list);
    }
    const ownCovers = new Map(drafts.map((d) => [d.driverId, d.driver.percentCovers]));
    const billed = await billedCharges(prisma, workspaceId, [...new Set([...byDriver.values()].flat().flatMap((x) => (x.sl.payKind === "percent" ? [x.sl.loadId] : [])))]);
    for (const [driverId, list] of byDriver) {
      const priced = await withCharges(prisma, workspaceId, list.map((x) => x.sl), ownCovers.get(driverId), rules.percentCovers, billed);
      byDriver.set(driverId, list.map((x, i) => ({ ...x, sl: priced[i]! })));
    }
    // The fuel purchases picked on these drafts, read together: still available (not deducted elsewhere) and picked on that draft.
    const pickedIds = [...new Set(drafts.flatMap((d) => typedFuelIds(d.fuelIds)))];
    const heldNow = await openFlagsFor(pickedIds, workspaceId);
    const pickedFuel = pickedIds.length > 0 ? (await prisma.fuelTransaction.findMany({ where: { id: { in: pickedIds }, workspaceId, settlementId: null, status: "settled" }, include: { load: { select: { loadNumber: true } } } })).map(toFuelLine).filter((f) => !heldNow.has(f.id) && !f.canada) : [];
    // The deductions each draft is offered, against the ledger as it stands, read for all of them at once.
    const workerTypes = await resolvedWorkerTypes(workspaceId, drafts.map((d) => d.driverId));
    const offered = await draftDeductionOptions(prisma, workspaceId, drafts.map((d) => ({ driverId: d.driverId, start: ymd(d.periodStart), end: ymd(d.periodEnd), workerType: workerTypes.get(d.driverId) ?? null })));
    const back = await openReimbursements(prisma, workspaceId, driverIds);
    const refunds = await fuelRefundsOwed(prisma, workspaceId, driverIds);
    const interest = await interestOwed(prisma, workspaceId, driverIds.map((id) => ({ driverId: id, workerType: workerTypes.get(id) ?? "employee" })), new Date());
    // The loads each draft's typed lines name, read for them all: the list's total must drop a line whose load is not there exactly as the draft does.
    const adjustOf = new Map<string, AdjustmentLoad[]>();
    for (const s of drafts) if (typedAdjustments(s.adjustments).some((a) => a.loadId)) adjustOf.set(s.id, await loadsToAdjust(prisma, workspaceId, s.driverId, ymd(s.periodStart), ymd(s.periodEnd)));
    for (const [k, s] of drafts.entries()) {
      const b = boundsById.get(s.id);
      const eligible = b
        ? (byDriver.get(s.driverId) ?? [])
            .filter((x) => x.completedAt >= b.from && x.completedAt < b.to)
            .sort((x, y) => x.completedAt.getTime() - y.completedAt.getTime() || x.sortNum.localeCompare(y.sortNum))
            .map((x) => x.sl)
        : [];
      const loads = splitHeld(eligible, rules.podHold, workerTypes.get(s.driverId) ?? "employee").pay;
      const mine = new Set(typedFuelIds(s.fuelIds));
      const ded = offered[k]!;
      // A driver moved to W-2 while a draft had fuel ticked: none of it comes off wages (settlements plan 2.1), in this list as on the draft.
      const workerType = workerTypes.get(s.driverId) ?? "employee";
      const { lines: deductions, errors: deductionErrors } = deductionLines(ded.options, cleanChoices(typedChoices(s.deductionChoices), ded.options), ded.escrowHeldCents);
      const statement = computeStatement({ adjustmentLoads: adjustOf.get(s.id) ?? [], percent: percentFor(loads, typedPercent(s.percentChoices)), loads, hours: typedHours(s.hours), adjustments: typedAdjustments(s.adjustments), fuel: workerType === "employee" ? [] : pickedFuel.filter((f) => mine.has(f.id)), deductions: [...deductions, ...(interest.get(s.driverId) ?? NO_INTEREST).lines], deductionErrors, reimbursements: back.get(s.driverId) ?? [], fuelRefunds: refunds.get(s.driverId) ?? [], workerType });
      draftMap.set(s.id, { loads, statement });
    }
  }
  const frozen = await frozenDeductions(rows.filter((s) => s.status !== "draft").map((s) => s.id));
  return rows.map((s) => {
    const label = periodText(ymd(s.periodStart), ymd(s.periodEnd));
    const common = {
      id: s.id,
      number: s.number,
      status: s.status,
      driverId: s.driverId,
      driverName: s.driver.name,
      periodStart: s.periodStart,
      periodEnd: s.periodEnd,
      periodLabel: label,
      finalizedAt: s.finalizedAt,
      paidAt: s.paidAt,
      paidMethod: s.paidMethod,
      payrollSentAt: s.payrollSentAt,
      payrollReference: s.payrollReference,
      paidReference: s.paidReference,
      voidedAt: s.voidedAt,
      voidReason: s.voidReason,
      createdAt: s.createdAt
    };
    if (s.status === "draft") {
      const got = draftMap.get(s.id) ?? { loads: [], statement: computeStatement({ loads: [], hours: {}, adjustments: [] }) };
      return { ...common, loads: got.loads.length, loadsTotal: got.statement.loadsTotal, adjustmentsTotal: got.statement.adjustmentsTotal, fuelTotal: got.statement.fuelTotal, deductionsTotal: got.statement.deductionsTotal, total: got.statement.total, statement: got.statement };
    }
    const lines = (Array.isArray(s.lines) ? s.lines : []) as unknown as StatementLine[];
    const adjustments = (Array.isArray(s.adjustments) ? s.adjustments : []) as unknown as Adjustment[];
    const fuel = (Array.isArray(s.fuel) ? s.fuel : []) as unknown as FuelLine[];
    const statement = statementOf(lines, adjustments, fuel, frozen.get(s.id) ?? []);
    return { ...common, loads: lines.length, loadsTotal: statement.loadsTotal, adjustmentsTotal: statement.adjustmentsTotal, fuelTotal: statement.fuelTotal, deductionsTotal: statement.deductionsTotal, total: numOrNull(s.total) ?? statement.total, statement };
  });
}

/** Statements, newest first, a page at a time (a big fleet settles every driver every week). */
/**
 * Settlements plan 5.2 and 5.5: a statement filter as a where clause. The search matches the statement number or the driver's name (ignoring case); the period is when it was finalized,
 * midnight to midnight on the workspace's calendar; "unpaid" is final, not paid and not with payroll (what /payroll calls unsent), "paid" is any way of being paid.
 */
export async function statementFilterWhere(workspaceId: string, f: StatementFilter | null | undefined): Promise<Prisma.SettlementWhereInput> {
  if (!f) return {};
  const and: Prisma.SettlementWhereInput[] = [];
  if (f.q) and.push({ OR: [{ number: { contains: f.q, mode: "insensitive" } }, { driver: { name: { contains: f.q, mode: "insensitive" } } }] });
  if (f.from || f.to) {
    const tz = await workspaceTimezone(workspaceId);
    const lo = f.from ? periodBounds(f.from, f.from, tz)?.from : undefined;
    const hi = f.to ? periodBounds(f.to, f.to, tz)?.to : undefined;
    and.push({ finalizedAt: { ...(lo ? { gte: lo } : {}), ...(hi ? { lt: hi } : {}), not: null } });
  }
  if (f.tab === "unpaid") and.push({ status: "final", paidAt: null, payrollSentAt: null });
  else if (f.tab === "paid") and.push({ status: "final", paidAt: { not: null } });
  return and.length > 0 ? { AND: and } : {};
}

/** How many statements a filtered list holds (its pager). */
export async function countSettlements(workspaceId = currentWorkspaceId(), opts: { status?: string; terminal?: Terminals; filter?: StatementFilter | null } = {}): Promise<{ count: number; total: number }> {
  const where: Prisma.SettlementWhereInput = { workspaceId, ...(opts.status ? { status: opts.status } : {}), ...(opts.terminal != null ? { driver: terminalIs(opts.terminal) } : {}), ...(await statementFilterWhere(workspaceId, opts.filter)) };
  const got = await prisma.settlement.aggregate({ where, _count: { _all: true }, _sum: { total: true } });
  return { count: got._count._all, total: numOrNull(got._sum.total) ?? 0 };
}

export async function listSettlements(workspaceId = currentWorkspaceId(), opts: { skip?: number; take?: number; status?: string; driverId?: string; terminal?: Terminals; filter?: StatementFilter | null } = {}): Promise<SettlementRow[]> {
  const rows = await prisma.settlement.findMany({
    where: {
      workspaceId,
      ...(opts.status ? { status: opts.status } : {}),
      ...(opts.driverId ? { driverId: opts.driverId } : {}),
      ...(opts.terminal != null ? { driver: terminalIs(opts.terminal) } : {}),
      ...(await statementFilterWhere(workspaceId, opts.filter))
    },
    include: { driver: true },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    skip: opts.skip ?? 0,
    take: opts.take ?? STATEMENTS_PAGE
  });
  return resolveSettlementRows(rows, workspaceId);
}

/** One driver's pay statements, newest first, for their page under Drivers. Held to the person's terminal limit: a driver outside it has none to show. */
export async function listDriverSettlements(driverId: string, workspaceId = currentWorkspaceId(), take = 25, allowed?: Terminals) {
  const al = await allowedFor(workspaceId, allowed);
  const [rows, total] = await Promise.all([
    listSettlements(workspaceId, { driverId, take, terminal: al }),
    prisma.settlement.count({ where: { workspaceId, driverId, ...driverIn(al) } })
  ]);
  return { rows, total };
}

export type Unsettled = {
  driverId: string;
  driverName: string;
  loads: number;
  amount: number;
  hourlyWithoutHours: number;
  /** Of these loads, how many the customer paid short (the percent is on the agreed rate, so the driver is paid on the full rate). */
  paidShort: number;
  /** Their TONUs, cancelled runs and legs that cannot be priced, whose pay a person decides (settlements plan 4.2): on no statement by themselves, and they do not expire. */
  toDecide: number;
  /** Loads of theirs held for a proof of delivery: not in the count or the amount (settlements plan 4.6). */
  held: number;
  /** Settlements plan 5.2: items older than the 92 days the offered period can hold (they wait for the next statement), and the oldest of them; items inside a period already settled. */
  older: number;
  olderFrom: Date | null;
  late: number;
  /** They are out of service and the fleet still holds their escrow: how much, and when it is due back (settlements plan 3.3). */
  escrow: { heldCents: number; back: EscrowReturn; interest: boolean } | null;
  oldest: Date;
  newest: Date;
  start: string;
  end: string;
};

/** Let one held load onto the statement although its proof of delivery is not in (settlements plan 4.6), with why. The billing office's, held to their terminals through the draft, and audited. */
export async function allowWithoutPod(settlementId: string, loadId: string, reasonRaw: string, who: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<SettleResult> {
  const reason = (reasonRaw ?? "").replace(/\s+/g, " ").trim();
  if (reason.length < 5) return { ok: false, error: "Say why, in a few words: it goes in the audit trail with your name." };
  if (reason.length > 300) return { ok: false, error: "300 characters at most." };
  const al = await allowedFor(workspaceId, allowed);
  const s = await prisma.settlement.findFirst({ where: { id: settlementId, workspaceId, status: "draft", ...driverIn(al) }, include: { driver: true } });
  if (!s) return { ok: false, error: "That statement does not exist, or is not a draft." };
  const { held } = await draftStatement(s, { hours: {}, adjustments: [] });
  const load = held.find((l) => l.loadId === loadId);
  if (!load) return { ok: false, error: "That load is not held any more. Reload the page." };
  const name = who.trim().slice(0, 120) || "The billing office";
  await prisma.$transaction(async (tx) => {
    await tx.podOverride.upsert({ where: { loadId }, create: { workspaceId, loadId, reason, allowedBy: name, createdAt: now }, update: {} });
    await recordAudit({ entity: "settlement", action: "pod_override", loadId, loadNumber: load.loadNumber, summary: `${load.loadNumber ?? "A load"} let onto ${s.number} for ${s.driver.name} with no proof of delivery, by ${name}`, reason, before: { Pay: "Held for a proof of delivery" }, after: { Pay: "Allowed" }, at: now, workspaceId }, tx);
  });
  return { ok: true, id: settlementId };
}

/**
 * Record the miles a driver ran on one closed leg (settlements plan 2.5): the ones nobody gave when it was dropped, or a correction. Typed by the billing office on the driver's statement, held to
 * their terminals, refused once the leg is on a final statement (the same lock as finalize, so it cannot be paid on one figure and changed to another), and audited on the load.
 */
export async function recordLegMiles(loadLegId: string, typed: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<SettleResult> {
  const al = await allowedFor(workspaceId, allowed);
  const leg = await prisma.loadLeg.findFirst({ where: { id: loadLegId, workspaceId, status: "closed", driverId: { not: null }, load: { deletedAt: null } }, include: { load: { select: { loadNumber: true, loadedMiles: true, quotedRevenue: true, fuelSurcharge: true } } } });
  const driver = leg ? await prisma.driver.findFirst({ where: { id: leg.driverId!, workspaceId, ...terminalIn(al) }, select: { id: true, name: true } }) : null;
  if (!leg || !driver) return { ok: false, error: "That leg does not exist." };
  const text = typed.trim().replace(/,/g, "");
  const miles = /^\d{1,4}(\.\d)?$/.test(text) ? new Prisma.Decimal(text).toNumber() : null;
  // A positioning leg can be none (the driver never rolled); a leg that hauled the load ran some.
  if (miles == null || miles > 5000 || (miles === 0 && leg.kind === "haul")) return { ok: false, errors: { miles: `Miles, ${leg.kind === "haul" ? "above 0" : "0 or more"} and at most 5,000, to one place.` } };
  const before = numOrNull(leg.milesDriven);
  if (before === miles) return { ok: true, id: leg.id };
  const rate = numOrNull(leg.payRate);
  const est = leg.kind === "positioning" ? positioningPayEstimate(miles, leg.payKind === "cpm" ? rate : null) : legPayEstimate(leg.payKind, rate, miles, num(leg.load.loadedMiles), rateConTotal(num(leg.load.quotedRevenue), num(leg.load.fuelSurcharge)));
  const done = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`select id from drivers where id = ${driver.id} for update`;
    const out = await tx.loadLeg.updateMany({ where: { id: leg.id, workspaceId, status: "closed", settlementLeg: { is: null } }, data: { milesDriven: new Prisma.Decimal(miles), milesSource: "dispatcher", payEstimate: est != null ? new Prisma.Decimal(est) : null } });
    if (out.count !== 1) return false;
    const said = (n: number | null) => (n == null ? "Not recorded" : `${n.toLocaleString("en-US")} mi`);
    await recordAudit({ entity: "settlement", action: "leg_miles_recorded", loadId: leg.loadId, loadNumber: leg.load.loadNumber, summary: `${driver.name}'s leg ${leg.seq} of ${leg.load.loadNumber ?? "a load"}: ${said(miles)}${before == null ? "" : ` (was ${said(before)})`}`, before: { Miles: said(before) }, after: { Miles: said(miles) }, at: now, workspaceId }, tx);
    return true;
  });
  return done ? { ok: true, id: leg.id } : { ok: false, error: "That leg is on a final statement, so its miles cannot change. Void the statement first." };
}

/** Per driver, the delivered loads and closed relay/positioning legs not on any final statement, what they come to, and a period that would cover them. */
export async function unsettledByDriver(workspaceId = currentWorkspaceId(), now = new Date(), terminal: Terminals = null): Promise<Unsettled[]> {
  // Read as plain columns (whole loads without haul legs, plus closed unsettled relay/positioning legs): a fleet has thousands of these.
  const [[loads, legRows], tz, rules, waiting, toReturn] = await Promise.all([
    Promise.all([
      prisma.$queryRaw<
        Array<{ loadId: string; noPod: boolean; driverId: string; driverName: string; completedAt: Date; loadedMiles: number; quotedLoadedMiles: number | null; quotedRevenue: number; fuelSurcharge: number | null; payKind: string; payRate: number; payEstimate: number | null; short: boolean }>
      >`
        select l.id as "loadId", (coalesce(l.closed_without_pod, false) and not exists (select 1 from load_documents ld where ld.load_id = l.id and ld.kind = 'pod') and not exists (select 1 from pod_overrides po where po.load_id = l.id)) as "noPod",
          a.driver_id as "driverId", d.name as "driverName", l.completed_at as "completedAt", l.loaded_miles::float8 as "loadedMiles", l.quoted_loaded_miles::float8 as "quotedLoadedMiles",
          l.quoted_revenue::float8 as "quotedRevenue", l.fuel_surcharge::float8 as "fuelSurcharge", a.pay_kind as "payKind", a.pay_rate::float8 as "payRate", a.pay_estimate::float8 as "payEstimate",
          (l.payment_status = 'paid' and (coalesce(l.write_off_amount, 0) > 0 or (l.invoiced_amount is not null and l.paid_amount < l.invoiced_amount))) as short
        from loads l join assignments a on a.load_id = l.id and a.status = 'completed' join drivers d on d.id = a.driver_id
        where l.workspace_id = ${workspaceId} and l.deleted_at is null and l.status = 'completed'
          and not exists (select 1 from settlement_loads sl where sl.load_id = l.id)
          and not exists (select 1 from load_legs lg where lg.load_id = l.id and lg.kind = 'haul')
          ${terminal != null ? Prisma.sql`and lower(d.terminal) = any(${termListLower(terminal)})` : Prisma.empty}`,
      prisma.$queryRaw<
        Array<{ loadId: string; noPod: boolean; driverId: string; driverName: string; completedAt: Date; loadedMiles: number; legMiles: number | null; quotedRevenue: number; fuelSurcharge: number | null; payKind: string; payRate: number; payEstimate: number | null; short: boolean }>
      >`
        select l.id as "loadId", (lg.kind = 'haul' and coalesce(l.closed_without_pod, false) and not exists (select 1 from load_legs nx where nx.load_id = l.id and nx.kind = 'haul' and nx.seq > lg.seq) and not exists (select 1 from load_documents ld where ld.load_id = l.id and ld.kind = 'pod') and not exists (select 1 from pod_overrides po where po.load_id = l.id)) as "noPod",
          lg.driver_id as "driverId", d.name as "driverName", lg.ended_at as "completedAt", l.loaded_miles::float8 as "loadedMiles", lg.miles_driven::float8 as "legMiles",
          l.quoted_revenue::float8 as "quotedRevenue", l.fuel_surcharge::float8 as "fuelSurcharge", lg.pay_kind as "payKind", lg.pay_rate::float8 as "payRate", lg.pay_estimate::float8 as "payEstimate",
          (l.payment_status = 'paid' and (coalesce(l.write_off_amount, 0) > 0 or (l.invoiced_amount is not null and l.paid_amount < l.invoiced_amount))) as short
        from load_legs lg join loads l on l.id = lg.load_id join drivers d on d.id = lg.driver_id
        where lg.workspace_id = ${workspaceId} and lg.status = 'closed' and lg.ended_at is not null
          and lg.driver_id is not null and lg.pay_kind is not null and lg.pay_rate is not null
          and ((lg.kind = 'positioning' and lg.miles_driven is not null) or (lg.kind = 'haul' and l.status = 'completed'))
          and l.deleted_at is null
          and not exists (select 1 from settlement_legs slg where slg.load_leg_id = lg.id)
          ${terminal != null ? Prisma.sql`and lower(d.terminal) = any(${termListLower(terminal)})` : Prisma.empty}`
    ]),
    workspaceTimezone(workspaceId),
    payRules(workspaceId),
    payItems(workspaceId, { terminal }),
    escrowToReturn(workspaceId, now, terminal)
  ]);
  const decideBy = new Map<string, number>();
  for (const i of waiting) decideBy.set(i.driverId, (decideBy.get(i.driverId) ?? 0) + 1);
  const escrowBy = new Map(toReturn.map((e) => [e.driverId, { heldCents: e.heldCents, back: e.back, interest: e.interest }]));
  const counts = (driverId: string) => ({ escrow: escrowBy.get(driverId) ?? null, toDecide: decideBy.get(driverId) ?? 0 });
  const boundsCache = new Map<string, { from: Date; to: Date } | null>();
  const getBounds = (start: string, end: string) => {
    const k = `${start}:${end}`;
    if (boundsCache.has(k)) return boundsCache.get(k)!;
    const b = periodBounds(start, end, tz);
    boundsCache.set(k, b);
    return b;
  };
  type UnsettledItem = { loadId: string; noPod: boolean; completedAt: Date; loadedMiles: number; legMiles: number | null; isLeg: boolean; quotedRevenue: number; fuelSurcharge: number | null; payKind: string; payRate: number; payEstimate: number | null; short: boolean };
  const byDriver = new Map<string, { name: string; loads: UnsettledItem[] }>();
  for (const l of loads) {
    const group = byDriver.get(l.driverId) ?? { name: l.driverName, loads: [] };
    const effectiveMiles = l.quotedLoadedMiles != null ? milesGapSummary(l.loadedMiles, l.quotedLoadedMiles, rules.payMilesBasis).paidMiles : l.loadedMiles;
    group.loads.push({ ...l, loadedMiles: effectiveMiles, legMiles: null, isLeg: false });
    byDriver.set(l.driverId, group);
  }
  for (const lg of legRows) {
    const group = byDriver.get(lg.driverId) ?? { name: lg.driverName, loads: [] };
    group.loads.push({ ...lg, isLeg: true });
    byDriver.set(lg.driverId, group);
  }
  // What their percent covers, and whether they are W-2 (an hourly line waits on typed hours; nothing of theirs is held): read once, for the drivers that need it.
  const driverIds = [...byDriver.keys()];
  const [types, owns] = await Promise.all([resolvedWorkerTypes(workspaceId, driverIds), prisma.driver.findMany({ where: { workspaceId, id: { in: driverIds } }, select: { id: true, percentCovers: true } })]);
  const covers = new Map(owns.map((d) => [d.id, resolveCovers(d.percentCovers, rules.percentCovers)]));
  const covering = [...byDriver].flatMap(([id, g]) => ((covers.get(id)?.length ?? 0) > 0 ? g.loads.filter((l) => l.payKind === "percent").map((l) => l.loadId) : []));
  const billed = await billedCharges(prisma, workspaceId, [...new Set(covering)]);
  // Settlements plan 5.2: the periods already settled for these drivers, from the oldest item waiting, so an item inside one is called late.
  let oldestItem: Date | null = null;
  for (const g of byDriver.values()) for (const l of g.loads) if (!oldestItem || l.completedAt < oldestItem) oldestItem = l.completedAt;
  const closed = oldestItem ? await closedPeriods(prisma, workspaceId, driverIds, addDays(dallasDay(oldestItem.getTime(), tz), -1)) : new Map<string, ClosedPeriod[]>();
  const out: Unsettled[] = [];
  for (const [driverId, g] of byDriver) {
    const employee = types.get(driverId) === "employee";
    const held = rules.podHold && !employee ? g.loads.filter((l) => l.noPod) : [];
    if (held.length > 0) g.loads = g.loads.filter((l) => !held.includes(l));
    const kinds: CoverKind[] = covers.get(driverId) ?? [];
    if (g.loads.length === 0) {
      out.push({ driverId, driverName: g.name, loads: 0, amount: 0, hourlyWithoutHours: 0, paidShort: 0, ...counts(driverId), held: held.length, older: 0, olderFrom: null, late: 0, oldest: now, newest: now, start: "", end: "" });
      continue;
    }
    const period = periodCovering(g.loads.map((l) => l.completedAt), tz);
    if (!period) continue;
    // The period offered may be the latest stretch of a long backlog; the amount is for the items that stretch holds, so what the row says is what the statement will pay.
    const bounds = getBounds(period.start, period.end);
    const inPeriod = bounds ? g.loads.filter((l) => l.completedAt >= bounds.from && l.completedAt < bounds.to) : g.loads;
    const before = bounds ? g.loads.filter((l) => l.completedAt < bounds.from) : [];
    const olderFrom = before.length > 0 ? before.reduce((m, l) => (l.completedAt < m ? l.completedAt : m), before[0]!.completedAt) : null;
    const lateHere = inPeriod.filter((l) => closedBy(l.completedAt.getTime(), tz, closed.get(driverId)) != null).length;
    const lines = inPeriod.map((l) => linePay(l.payKind as PayKind, l.payRate, l.loadedMiles, employee ? null : hoursFromEstimate(l.payKind, l.payRate, l.payEstimate), percentBase({ rateConTotal: rateConTotal(l.quotedRevenue, l.fuelSurcharge ?? 0), charges: billed.get(l.loadId) }, kinds), l.legMiles, l.isLeg));
    const sorted = inPeriod.map((l) => l.completedAt).sort((a, b) => a.getTime() - b.getTime());
    const cents = lines.reduce((sum, amount) => sum.plus(amount ?? 0), new Prisma.Decimal(0));
    out.push({
      driverId, driverName: g.name, loads: inPeriod.length, amount: cents.toNumber(), hourlyWithoutHours: lines.filter((amount) => amount == null).length, paidShort: inPeriod.filter((l) => l.short).length,
      ...counts(driverId), held: held.length, older: before.length, olderFrom, late: lateHere, oldest: sorted[0]!, newest: sorted[sorted.length - 1]!, start: period.start, end: period.end
    });
  }
  // A driver with only something to decide, or escrow to give back, still shows, so it is seen.
  const alone = new Map<string, string>([...waiting.map((i): [string, string] => [i.driverId, i.driverName]), ...toReturn.map((e): [string, string] => [e.driverId, e.driverName])]);
  for (const [driverId, driverName] of alone) if (!byDriver.has(driverId)) out.push({ driverId, driverName, loads: 0, amount: 0, hourlyWithoutHours: 0, paidShort: 0, ...counts(driverId), held: 0, older: 0, olderFrom: null, late: 0, oldest: now, newest: now, start: "", end: "" });
  return out.sort((a, b) => a.driverName.localeCompare(b.driverName));
}

export type LoadSettlementInfo = {
  whole: { id: string; number: string; amount: number } | null;
  legs: Array<{ loadLegId: string; seq: number; kind: string; driverName: string | null; id: string; number: string; amount: number }>;
};

export const onStatement = (l: { settlement?: unknown | null; settlementLegs?: readonly unknown[] }): boolean =>
  !!l.settlement || (l.settlementLegs?.length ?? 0) > 0;

/** The final statement(s) a load or its relay/positioning legs were paid on, if any. */
export async function settlementsOfLoad(loadId: string, db: Db = prisma): Promise<LoadSettlementInfo> {
  const [wholeRow, legRows] = await Promise.all([
    db.settlementLoad.findUnique({ where: { loadId }, include: { settlement: { select: { id: true, number: true } } } }),
    db.settlementLeg.findMany({
      where: { loadId },
      include: { settlement: { select: { id: true, number: true } }, loadLeg: { select: { seq: true, kind: true, driverName: true } } },
      orderBy: { loadLeg: { seq: "asc" } }
    })
  ]);
  return {
    whole: wholeRow ? { id: wholeRow.settlement.id, number: wholeRow.settlement.number, amount: num(wholeRow.amount) } : null,
    legs: legRows.map((r) => ({ loadLegId: r.loadLegId, seq: r.loadLeg.seq, kind: r.loadLeg.kind, driverName: r.loadLeg.driverName, id: r.settlement.id, number: r.settlement.number, amount: num(r.amount) }))
  };
}

/** The final statement a load was paid on, if any. */
export async function settlementOfLoad(loadId: string): Promise<{ id: string; number: string; amount: number } | null> {
  const info = await settlementsOfLoad(loadId);
  if (info.whole) return info.whole;
  const first = info.legs[0];
  return first ? { id: first.id, number: first.number, amount: first.amount } : null;
}
