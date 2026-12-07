import { terminalFilter, type Terminals } from "@/lib/scope";
import { Prisma } from "@prisma/client";
import { grossOf } from "@/lib/load-gross";
import { dueAt, isOverdue } from "@/lib/overdue";
import { customerTermsMap, termsIn } from "./customers";
import { prisma } from "@/lib/db";
import { defaultInvoiceNumber, invoiceBasis, invoiceReadiness, owedOf, parseBilledExtras, revisedInvoiceNumber, type AlreadyBilled } from "@/lib/invoicing";
import { billedOf } from "@/lib/billed";
import { computeAnalytics, type AnalyticsPeriod } from "@/truelane/lib/analytics";
import { evaluateTlLoad, resolveLabour } from "./evaluate";
import { notQuote } from "@/lib/quote-status";
import { toAnalyticsInput, num, numOrNull } from "./convert";
import { detentionOfLoad } from "./detention";
import { podStopsMissing } from "./documents";
import { alreadyBilledFor, openSupplementalBalanceByLoad, podRequiredFor, voidedInvoiceNumbers } from "./invoicing";
import { getThresholds } from "./thresholds";
import { currentWorkspaceId } from "./workspace";
import { workspaceTimezone } from "./zone";
import { stopZoneOf } from "@/server/geo/stop-zone";
import { activeTz } from "@/lib/tz";
import { declineNoteOf } from "@/lib/dispatch-queue";

/**
 * Read model for the dispatcher screens, all computed from the TrueLane-shaped tables with TrueLane's own math.
 * The page layer (stage 3) calls these; nothing here renders anything.
 */
export const loadInclude = {
  vehicle: { include: { costProfile: true } },
  trailer: true,
  stops: { orderBy: { stopSequence: "asc" as const } },
  assignment: { include: { driver: true } },
  // The fuel bought for this load (road diesel, settled): once receipts are in, the load is judged on what they paid (server/tl/evaluate.ts fuelBasisOf).
  fuelTransactions: { where: { status: "settled", product: { in: ["road_diesel", "unknown"] } }, select: { gallons: true, pricePerGallon: true, amount: true } }
};

export type BoardRow = Awaited<ReturnType<typeof listBoardRows>>[number];

export type BoardLoad = Prisma.LoadGetPayload<{ include: typeof loadInclude }>;

/** One load as a row of the Loads, Dispatch and History screens, with TrueLane's verdict on the truck's own floor. */
export function boardRowOf(l: BoardLoad) {
  const profile = l.vehicle?.costProfile ?? null;
  const evaluation = profile ? evaluateTlLoad(l, profile, l.vehicle) : null;
  // A delivered load's profit is worked on what it earned (paid linehaul and layover), not on the offer it was booked at; everything else, on the offer. Same rules as the phone's finished-load row.
  const finished = l.status === "completed";
  const earnedOffer = finished ? (numOrNull(l.actualRevenue) && num(l.actualRevenue) > 0 ? num(l.actualRevenue) : num(l.quotedRevenue)) + num(l.layoverPay) : num(l.quotedRevenue);
  const priced = profile && l.status !== "tonu" && l.status !== "cancelled" ? (finished ? evaluateTlLoad({ ...l, quotedRevenue: earnedOffer }, profile, l.vehicle) : evaluation) : null;
  const gross = grossOf({ status: l.status, quotedRevenue: num(l.quotedRevenue), actualRevenue: numOrNull(l.actualRevenue), fuelSurcharge: numOrNull(l.fuelSurcharge), layoverPay: numOrNull(l.layoverPay), tonuRevenue: numOrNull(l.tonuRevenue) });
  return {
    id: l.id,
    loadNumber: l.loadNumber,
    rateConNumber: l.rateConNumber,
    proNumber: l.proNumber,
    bolNumber: l.bolNumber,
    status: deskStatusOf(l.status),
    brokerName: l.brokerName,
    origin: l.originAddress,
    destination: l.destinationAddress,
    scheduledDate: l.scheduledDate,
    vehicleName: l.vehicle?.name ?? null,
    quotedRevenue: num(l.quotedRevenue),
    /** What the load earned, the same everywhere (lib/load-gross.ts): paid linehaul else the agreed rate, plus surcharge and layover; a TONU is its fee. */
    grossRevenue: gross,
    tonuRevenue: numOrNull(l.tonuRevenue),
    writeOffAmount: numOrNull(l.writeOffAmount),
    writeOffReason: l.writeOffReason,
    totalMiles: evaluation?.totalMiles ?? null,
    /** Net pay after factoring, the rider and the carrier's cut (the settlement), the phone's "Pay" on a finished load. Null without a truck's cost profile or on a TONU / cancelled load. */
    netPay: priced ? priced.result.decisionRevenue : null,
    /** Profit a mile after every trip cost, and profit an hour of the trip: the phone's "Profit /mi" and "$/hr". Null when the fuel cannot be priced or there are no hours. */
    profitPerMile: priced ? priced.result.verdictMarginPerMi : null,
    profitPerHour: priced ? priced.profitPerHour : null,
    /** When the first stop's window closes (else opens): a load still open after it is past its pickup. */
    pickupClosesAt: l.stops[0]?.timeWindowLatest ?? l.stops[0]?.timeWindowEarliest ?? null,
    /** The first stop's appointment, and the clock at that dock (src/lib/tz.ts: stop local time), so the board can show the dock's time with the carrier's beside it. */
    pickupAt: l.stops[0]?.timeWindowEarliest ?? l.stops[0]?.timeWindowLatest ?? null,
    pickupZone: l.stops[0] ? stopZoneOf(l.stops[0], activeTz()) : null,
    verdict: evaluation?.finalDecision ?? null,
    // Over every mile the verdict counts, on what the load earned: a TONU hauled nothing, so it has no rate a mile.
    perMile: evaluation && evaluation.totalMiles > 0 && l.status !== "tonu" && l.status !== "cancelled" ? gross / evaluation.totalMiles : null,
    // A delivered load is held to the floor it was booked against (frozen at Accept), the same one the KPI uses; an open load to the truck's live floor.
    floorPerMile: l.status === "completed" && numOrNull((l as { snapshotBaseFloorRpm?: unknown }).snapshotBaseFloorRpm as never) != null ? numOrNull((l as { snapshotBaseFloorRpm?: unknown }).snapshotBaseFloorRpm as never) : evaluation?.verdictFloorRpm ?? null,
    driverName: l.assignment?.driver.name ?? null,
    assignmentStatus: l.assignment?.status ?? (l.status === "dispatched" ? "dispatched" : null),
    /** Where the assignment stands, for the Dispatch queue: when it was sent and answered, the driver's reason for a no, and whether the offer reached their phone. */
    assignment: l.assignment
      ? {
          status: l.assignment.status,
          dispatchedAt: l.assignment.dispatchedAt,
          respondedAt: l.assignment.respondedAt,
          declineNote: declineNoteOf(l.assignment.driverResponse),
          bridgeError: l.assignment.bridgeError,
          bridgeSyncedAt: l.assignment.bridgeSyncedAt,
          assignmentVersion: l.assignment.assignmentVersion
        }
      : null,
    /** The driver has the TrueLane app (a phone account on the driver link): an offer reaches them there; without it the dispatcher calls and answers for them. */
    driverLinked: l.assignment?.driver.phoneUserId != null,
    driverPhone: l.assignment?.driver.phone ?? null,
    equipment: l.trailerType,
    weightLbs: l.weightLbs,
    stopCount: l.stops.length,
    /** The last stop's window (its close, else its open), on that dock's clock: what a load on the road is racing. */
    deliveryAt: l.stops[l.stops.length - 1]?.timeWindowLatest ?? l.stops[l.stops.length - 1]?.timeWindowEarliest ?? null,
    deliveryZone: l.stops.length > 0 ? stopZoneOf(l.stops[l.stops.length - 1]!, activeTz()) : null,
    paymentStatus: l.paymentStatus,
    poNumber: l.poNumber,
    invoiceNumber: l.invoiceNumber,
    brokerMc: l.brokerMcNumber,
    completedAt: l.completedAt,
    cancelledAt: l.cancelledAt,
    cancelReason: l.cancelReason,
    invoicedAt: l.invoicedAt,
    payTermsDays: l.payTermsDays,
    paidAt: l.paidAt,
    invoicedAmount: numOrNull(l.invoicedAmount),
    paidAmount: numOrNull(l.paidAmount),
    billedExtrasTotal: parseBilledExtras(l.billedExtras).reduce((sum, x) => new Prisma.Decimal(sum).plus(x.amount).toNumber(), 0),
    readyBlocked: null as string | null,
    openHandoff: null as { state: string; locationName: string | null } | null
  };
}

/** The statuses that are still moving; everything else is History. */
export const OPEN_LOAD_STATUSES = ["draft", "accepted", "in_progress", "scheduled", "dispatched"];

/**
 * The phone also writes "scheduled" (a booked load waiting for its pickup) and "dispatched" (sent, no answer yet). The desk's own table has no such statuses, so a load that arrives with
 * one is read as the desk's equivalent: scheduled is accepted, dispatched is a draft that has been sent. Without this a synced load would be on no tab and in no count.
 */
export const deskStatusOf = (status: string): string => (status === "scheduled" ? "accepted" : status === "dispatched" ? "draft" : status);

/**
 * The loads behind the board, with everything a row and the alert rules read. A screen that shows both the board and the alerts (the Dispatch queue) reads the open ones once and hands
 * the same answer to listBoardRows and getAlerts: at 2,000 open loads each read was about a second, most of it the trucks' cost profiles (DQ review M6, tests/perf/dispatch-queue.perf.test.ts).
 */
export function readBoardLoads(workspaceId = currentWorkspaceId(), scope: "open" | "all" = "open", terminal: Terminals = null): Promise<BoardLoad[]> {
  return prisma.load.findMany({
    where: {
      workspaceId,
      deletedAt: null,
      ...notQuote,
      ...(scope === "open" ? { status: { in: OPEN_LOAD_STATUSES } } : {}),
      ...inTerminal(terminal)
    },
    include: loadInclude,
    orderBy: [{ scheduledDate: "desc" }, { createdAt: "desc" }]
  });
}

/**
 * The live board: the loads still moving, with their verdicts, newest first. Finished loads are not read here (a fleet has tens of thousands of them);
 * History reads them a page at a time (history.ts). Pass scope "all" only for a small, bounded need.
 */
/**
 * `terminal` keeps the loads placed in that terminal (on its truck or with its driver) and the loads not placed anywhere yet, which are everyone's to take.
 */
export async function listBoardRows(workspaceId = currentWorkspaceId(), scope: "open" | "all" = "open", terminal: Terminals = null, loaded?: Promise<BoardLoad[]>) {
  const loads = await (loaded ?? readBoardLoads(workspaceId, scope, terminal));
  const openHandoffsMap = await openHandoffByLoad(loads.map((l) => l.id), workspaceId);
  return loads.map((l) => {
    const h = openHandoffsMap.get(l.id);
    return { ...boardRowOf(l), openHandoff: h ? { state: h.state, locationName: h.locationName } : null };
  });
}

export async function analyticsFor(period: AnalyticsPeriod, now = new Date(), workspaceId = currentWorkspaceId()) {
  const loads = await prisma.load.findMany({ where: { workspaceId, deletedAt: null, ...notQuote } });
  return computeAnalytics(loads.map(toAnalyticsInput), period, now);
}

export const agingFor = agingSummary;

// ── Load detail, drivers, trucks, invoices ─────────────────────────────────────────────────────

import { pickerOptions, rankDrivers, withoutPay } from "./driver-rank";
import { currentTerminal } from "./terminal";
import { allowedFor, currentAllowed } from "./scope";
import { inTerminal, terminalSetSql } from "./terminal-sql";
import { centralMidnight, centralParts } from "@/lib/zoned";
import { agingSummary } from "./aging";
import { rateConTotal } from "@/lib/pay";
import { openHandoffByLoad } from "./relay";
import { driverIsContractor, workspacePaySettings } from "./dispatch";
import { contractorMoney, driverFacingPay, projectLoadToSummary, type LoadSummary, type PayKind } from "./projector";

/** What the drawer shows as "What the driver sees": the phone's summary, with the driver's pay (and a contractor's load money) only for someone who may see pay. */
export type DeskDriverView = Omit<LoadSummary, "driver_pay" | "contractor"> & Partial<Pick<LoadSummary, "driver_pay" | "contractor">>;

/**
 * One load for the drawer. `seesPay` (billing_details): without it no driver pay leaves the server, neither the driver's summary pay nor the
 * pay of the drivers offered to take it (Chris 2026-11-24: driver pay and margin only with billing). Off unless the caller says so.
 */
export async function getLoadDetail(id: string, workspaceId = currentWorkspaceId(), allowed?: Terminals, opts: { seesPay?: boolean } = {}) {
  const seesPay = opts.seesPay === true;
  const scope = await allowedFor(workspaceId, allowed);
  // The decision is read here only (the board shares loadInclude and does not need it): how the quote became this load.
  const l = await prisma.load.findFirst({ where: { id, workspaceId, deletedAt: null, ...notQuote, ...inTerminal(scope) }, include: { ...loadInclude, decisions: { orderBy: { decidedAt: "desc" as const }, take: 1 } } });
  if (!l) return null;
  const profile = l.vehicle?.costProfile ?? null;
  const evaluation = profile ? evaluateTlLoad(l, profile, l.vehicle) : null;
  // The same offer with the way home flipped: the clip's "what if a load covers the trip back".
  const flipped = profile ? evaluateTlLoad({ ...l, isBackhaul: !l.isBackhaul }, profile, l.vehicle) : null;
  // The best few drivers to take it (and whoever has it now); anyone else is found by searching (/drivers/pick). The trucks it can move to are found the same way.
  // Only a load that can still take a driver shows the form that needs them; ranking every driver for a delivered or cancelled load's page is work nobody sees.
  const assignable = l.status === "draft" || l.status === "accepted";
  const ranked = assignable ? await rankDrivers(l, workspaceId, await currentTerminal(workspaceId), scope) : { options: [], fits: [] };
  const [driverOptions, isContractor, paySettings] = [
    seesPay ? pickerOptions(ranked.options, l.assignment?.driverId) : withoutPay(pickerOptions(ranked.options, l.assignment?.driverId)),
    l.assignment ? await driverIsContractor(l.assignment.driverId, workspaceId) : false,
    await workspacePaySettings(workspaceId)
  ];
  let driverView: DeskDriverView | null = null;
  if (l.assignment) {
    const rcTotal = rateConTotal(num(l.quotedRevenue), num(l.fuelSurcharge));
    const assignmentPay = { kind: l.assignment.payKind as PayKind, rate: num(l.assignment.payRate) };
    const summary = projectLoadToSummary(
      {
        loadNumber: l.loadNumber,
        poNumber: l.poNumber,
        brokerName: l.brokerName,
        trailerType: l.trailerType,
        originAddress: l.originAddress,
        destinationAddress: l.destinationAddress,
        loadedMiles: num(l.loadedMiles),
        weightLbs: l.weightLbs,
        stops: l.stops.map((s) => ({
          stopSequence: s.stopSequence,
          stopType: s.stopType,
          stopRole: s.stopRole,
          addressString: s.addressString,
          timeWindowEarliest: s.timeWindowEarliest,
          timeWindowLatest: s.timeWindowLatest,
          referenceNumbers: s.referenceNumbers,
          stopNotes: s.stopNotes
        }))
      },
      driverFacingPay(assignmentPay, rcTotal)
    );
    if (isContractor) summary.contractor = contractorMoney(assignmentPay, rcTotal, summary.driver_pay.estimate);
    if (seesPay) driverView = summary;
    else {
      const { driver_pay: _pay, contractor: _money, ...rest } = summary;
      driverView = rest;
    }
  }
  return {
    load: l,
    evaluation,
    flipped,
    /** Where the driver pay in the verdict came from (this assignment, or the truck's profile), in a sentence. */
    labourNote: profile && evaluation ? resolveLabour(profile, l.assignment, evaluation.totalMiles, rateConTotal(num(l.quotedRevenue), num(l.fuelSurcharge))).note : null,
    driverView,
    driverIsContractor: isContractor,
    paySettings,
    // Who can take this load: a lapsed card blocks outright; being on another load at the same time is a note the dispatcher can override with a reason.
    drivers: driverOptions
  };
}


/** The invoices screen reads each of its lists on its own: "ready" is delivered and not invoiced, "out" is invoiced and unpaid, "paid" is paid (a page at a time). "all" is for the CSV. */
export type InvoiceScope = "ready" | "out" | "paid" | "all";
/** What can be invoiced: a delivered load, or a TONU with a fee (a cancelled load and a saved quote cannot). */
const INVOICEABLE = { OR: [{ status: "completed" }, { status: "tonu", tonuRevenue: { gt: 0 } }] };
/** Loads placed in a terminal (on its truck or with its driver), and loads not placed anywhere yet, which are everyone's to take: the same rule the Loads board uses. */
export { inTerminal };
const SCOPE_WHERE: Record<InvoiceScope, object> = { ready: { paymentStatus: null }, out: { paymentStatus: "invoiced" }, paid: { paymentStatus: "paid" }, all: {} };

/** A search over the words a person has for an invoice: its number, the load's, the customer's PO, the customer. Every word must match something. */
const invoiceSearch = (q?: string) => {
  const terms = (q ?? "").split(/\s+/).filter(Boolean).slice(0, 6);
  const has = (field: "invoiceNumber" | "loadNumber" | "rateConNumber" | "proNumber" | "poNumber" | "bolNumber" | "brokerName", t: string) => ({ [field]: { contains: t, mode: "insensitive" as const } });
  return terms.length ? { AND: terms.map((t) => ({ OR: [has("invoiceNumber", t), has("loadNumber", t), has("rateConNumber", t), has("proNumber", t), has("poNumber", t), has("bolNumber", t), has("brokerName", t)] })) } : {};
};

/** A filter on the invoices that are out: late (on the desk's calendar), part paid, or gone to a factor. */
export type InvoiceShow = "overdue" | "part" | "factored" | "unsent";
export const INVOICE_SHOWS: Array<{ key: InvoiceShow; label: string }> = [
  { key: "unsent", label: "Not sent" },
  { key: "overdue", label: "Overdue" },
  { key: "part", label: "Part paid" },
  { key: "factored", label: "With a factor" }
];
export const asInvoiceShow = (v: string | undefined | null): InvoiceShow | null => (INVOICE_SHOWS.some((s) => s.key === v) ? (v as InvoiceShow) : null);

/** A column an invoice list can be ordered by (in the database, so every page is the same list). */
export type InvoiceSort = { key: (typeof INVOICE_SORT_KEYS)[number]; dir: "asc" | "desc" } | null;
export const INVOICE_SORT_KEYS = ["sent", "customer", "broker", "invoice", "amount", "load", "done", "due", "paid"] as const;

type InvoiceFilters = { q?: string; terminal?: Terminals; show?: InvoiceShow | null };

/**
 * Which of these loads the person may reach, for a list that must not link to an invoice they cannot open (Invoices review 1.4, all or nothing). Null when they are not limited
 * (everything is theirs), so the caller asks nothing.
 */
async function loadsInside(ids: string[], workspaceId: string, allowed: Terminals): Promise<Set<string> | null> {
  if (allowed == null) return null;
  const want = [...new Set(ids)];
  const inside = new Set<string>();
  for (let i = 0; i < want.length; i += 1000) {
    for (const r of await prisma.load.findMany({ where: { id: { in: want.slice(i, i + 1000) }, workspaceId, ...inTerminal(allowed) }, select: { id: true } })) inside.add(r.id);
  }
  return inside;
}

/** An invoice that carries several loads (docs/MONEY_PLAN.md, rule G), with its own money. */
export type SharedInvoice = { id: string; number: string; total: number; paidTotal: number; status: string; paidAt: Date | null; loadIds: string[] };

/** An invoice that counts: not void, not a credit memo, not a supplemental (each of those is listed its own way). */
const LIVE_INVOICE = { kind: "invoice", supplementOfId: null, status: { not: "void" } };
const LIVE_INVOICE_SQL = (alias: string) => Prisma.sql`${Prisma.raw(alias)}.kind = 'invoice' and ${Prisma.raw(alias)}.supplement_of_id is null and ${Prisma.raw(alias)}.status <> 'void'`;

/**
 * The invoices of several loads among the given loads, read for the rows on one page only (Invoices review 4.1: once the whole workspace's shared invoices were read on every list,
 * up to four times a list). A load listed for such an invoice is its lead (invoice_loads.is_lead, kept by the database, 4.2): the invoice's own money and every load on it, in line
 * order (the order projectToLoads shares money out in, so a part payment always reaches the lead first). One array parameter, however long the history.
 */
export async function sharedInvoicesOf(loadIds: string[], workspaceId: string): Promise<Map<string, SharedInvoice>> {
  const lead = new Map<string, SharedInvoice>();
  if (loadIds.length === 0) return lead;
  const rows = await prisma.$queryRaw<Array<{ id: string; number: string; total: string; paid_total: string; status: string; paid_at: Date | null; load_ids: string[] }>>`
    select i.id, i.number, i.total::text as total, i.paid_total::text as paid_total, i.status, i.paid_at,
      array_agg(il.load_id order by il.is_lead desc, (select min(x.sort) from invoice_lines x where x.invoice_id = i.id and x.load_id = il.load_id) nulls last, il.load_id) as load_ids
    from invoices i join invoice_loads il on il.invoice_id = i.id
    where i.workspace_id = ${workspaceId} and ${LIVE_INVOICE_SQL("i")}
      and exists (select 1 from invoice_loads z where z.invoice_id = i.id and z.is_lead and z.load_id = any(${[...new Set(loadIds)]}))
    group by i.id having count(*) > 1`;
  for (const r of rows) {
    lead.set(r.load_ids[0]!, { id: r.id, number: r.number, total: new Prisma.Decimal(r.total).toNumber(), paidTotal: new Prisma.Decimal(r.paid_total).toNumber(), status: r.status, paidAt: r.paid_at, loadIds: r.load_ids });
  }
  return lead;
}

/** The local midnight that starts the day `days` before `now`'s day, on the desk's calendar, as an instant. */
function localDayStart(now: Date, days: number, tz: string): Date {
  const p = centralParts(now.getTime(), tz);
  const d = new Date(Date.UTC(p.y, p.m0, p.d - days));
  return new Date(centralMidnight(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), tz));
}

/**
 * Overdue as a condition on the loads themselves (Invoices review 4.2): due is the invoice's day on the desk's calendar plus its terms, and it is late once that day has passed. For
 * terms of t days that is "invoiced before the local midnight t days before today", so the filter is one bound per terms value in use (a handful), never the list of late loads
 * (31,364 ids at 100,000 invoices before).
 */
async function overdueWhere(workspaceId: string, now: Date): Promise<object> {
  const tz = await workspaceTimezone(workspaceId);
  const terms = await prisma.load.groupBy({ by: ["payTermsDays"], where: { workspaceId, deletedAt: null, paymentStatus: "invoiced", invoicedAt: { not: null } } });
  const bounds = terms.map((t) => ({ payTermsDays: t.payTermsDays, invoicedAt: { lt: localDayStart(now, t.payTermsDays ?? 0, tz) } }));
  return { paymentStatus: "invoiced", OR: bounds.length > 0 ? bounds : [{ id: { in: [] } }] };
}

/** The loads an invoice list is made of: the scope, the search, the terminal and the filter. */
async function invoiceWhere(scope: InvoiceScope, workspaceId: string, f: InvoiceFilters, now = new Date()) {
  const and: object[] = [INVOICEABLE, inTerminal(f.terminal ?? null)];
  const search = invoiceSearch(f.q);
  if (scope === "ready") and.push(search);
  else {
    // An invoice of several loads shows once, as its lead load: a load that is on a live invoice and is not its lead is left out. A search for any of its loads (or its number) finds
    // the lead. Both are conditions on invoice_loads.is_lead, so nothing here grows with history (4.2).
    const text = (f.q ?? "").trim();
    and.push(text ? { OR: [search, { invoiceLoads: { some: { isLead: true, invoice: { ...LIVE_INVOICE, loads: { some: { load: { deletedAt: null, ...search } } } } } } }] } : search);
    and.push({ invoiceLoads: { none: { isLead: false, invoice: LIVE_INVOICE } } });
  }
  // An invoice of several loads is part paid when the invoice is (its own paid total), not when its lead load happens to show a share.
  if (f.show === "part") and.push(scope === "ready" ? { paidAmount: { gt: 0 } } : { OR: [{ paidAmount: { gt: 0 } }, { invoiceLoads: { some: { isLead: true, invoice: { ...LIVE_INVOICE, paidTotal: { gt: 0 }, loads: { some: { isLead: false } } } } } }] });
  if (f.show === "factored") and.push({ factoringStatus: { not: "none" } });
  // Not sent yet (Invoices review 2.2): an invoice record with no send on it. Imported history with no record is not listed: it went out before the desk.
  if (f.show === "unsent") and.push({ invoiceLoads: { some: { invoice: { ...LIVE_INVOICE, sentAt: null } } } });
  if (f.show === "overdue") and.push(await overdueWhere(workspaceId, now));
  return { workspaceId, deletedAt: null, ...SCOPE_WHERE[scope], AND: and };
}

/** A search word for ILIKE, the way Prisma's `contains` sends it: not escaped, so a _ or % in it is a LIKE wildcard in both forms (the agreement test holds them to that). */
const likeWord = (t: string) => `%${t}%`;
const searchSql = (alias: string, q?: string) => {
  const terms = (q ?? "").split(/\s+/).filter(Boolean).slice(0, 6);
  const a = Prisma.raw(alias);
  return terms.length === 0
    ? Prisma.sql`true`
    : Prisma.join(
        terms.map((t) => {
          const w = likeWord(t);
          return Prisma.sql`(${a}.invoice_number ilike ${w} or ${a}.load_number ilike ${w} or ${a}.rate_con_number ilike ${w} or ${a}.pro_number ilike ${w} or ${a}.po_number ilike ${w} or ${a}.bol_number ilike ${w} or ${a}.broker_name ilike ${w})`;
        }),
        " and "
      );
};

/**
 * The same list as `invoiceWhere`, in SQL over `loads l`, for the two orders the database works out from more than one column (Due and Amount, 4.3). Kept in step with it by
 * tests/integration/invoices-r5-phase4.integration.test.ts, which compares the two over every scope, filter and a search.
 */
async function invoiceWhereSql(scope: InvoiceScope, workspaceId: string, f: InvoiceFilters, now = new Date()): Promise<Prisma.Sql> {
  const parts: Prisma.Sql[] = [
    Prisma.sql`l.workspace_id = ${workspaceId} and l.deleted_at is null`,
    scope === "ready" ? Prisma.sql`l.payment_status is null` : scope === "out" ? Prisma.sql`l.payment_status = 'invoiced'` : scope === "paid" ? Prisma.sql`l.payment_status = 'paid'` : Prisma.sql`true`,
    Prisma.sql`(l.status = 'completed' or (l.status = 'tonu' and l.tonu_revenue > 0))`
  ];
  const terminal = terminalSetSql(f.terminal ?? null, workspaceId);
  if (terminal !== Prisma.empty) parts.push(Prisma.sql`true ${terminal}`);
  const text = (f.q ?? "").trim();
  if (scope === "ready" || !text) parts.push(searchSql("l", f.q));
  else
    parts.push(Prisma.sql`(${searchSql("l", f.q)} or exists (select 1 from invoice_loads sa join invoices si on si.id = sa.invoice_id and ${LIVE_INVOICE_SQL("si")}
      where sa.load_id = l.id and sa.is_lead and exists (select 1 from invoice_loads sb join loads o on o.id = sb.load_id where sb.invoice_id = si.id and o.deleted_at is null and ${searchSql("o", f.q)})))`);
  if (scope !== "ready") parts.push(Prisma.sql`not exists (select 1 from invoice_loads nx join invoices ni on ni.id = nx.invoice_id and ${LIVE_INVOICE_SQL("ni")} where nx.load_id = l.id and not nx.is_lead)`);
  if (f.show === "part")
    parts.push(
      scope === "ready"
        ? Prisma.sql`l.paid_amount > 0`
        : Prisma.sql`(l.paid_amount > 0 or exists (select 1 from invoice_loads pa join invoices pi on pi.id = pa.invoice_id and ${LIVE_INVOICE_SQL("pi")}
            where pa.load_id = l.id and pa.is_lead and pi.paid_total > 0 and exists (select 1 from invoice_loads pb where pb.invoice_id = pi.id and not pb.is_lead)))`
    );
  if (f.show === "factored") parts.push(Prisma.sql`l.factoring_status <> 'none'`);
  if (f.show === "unsent") parts.push(Prisma.sql`exists (select 1 from invoice_loads ua join invoices ui on ui.id = ua.invoice_id and ${LIVE_INVOICE_SQL("ui")} where ua.load_id = l.id and ui.sent_at is null)`);
  if (f.show === "overdue") {
    const tz = await workspaceTimezone(workspaceId);
    parts.push(Prisma.sql`(l.payment_status = 'invoiced' and l.invoiced_at is not null
      and ((l.invoiced_at at time zone 'UTC') at time zone ${tz})::date + coalesce(l.pay_terms_days, 0) < (${now}::timestamp at time zone 'UTC' at time zone ${tz})::date)`);
  }
  return Prisma.join(parts, " and ");
}

/** For the agreement test only: the ids each form of the list's where picks. */
export async function invoiceWhereBothForTest(scope: InvoiceScope, workspaceId: string, f: InvoiceFilters, now = new Date()) {
  const viaPrisma = (await prisma.load.findMany({ where: await invoiceWhere(scope, workspaceId, f, now), select: { id: true } })).map((r) => r.id).sort();
  const viaSql = (await prisma.$queryRaw<Array<{ id: string }>>`select l.id from loads l where ${await invoiceWhereSql(scope, workspaceId, f, now)}`).map((r) => r.id).sort();
  return { viaPrisma, viaSql };
}

export async function countInvoices(scope: InvoiceScope, workspaceId = currentWorkspaceId(), q?: string, terminal: Terminals = null, show: InvoiceShow | null = null) {
  return prisma.load.count({ where: await invoiceWhere(scope, workspaceId, { q, terminal, show }) });
}

/** Oldest first for what still has to be sent or collected (the one waiting longest is the one to chase), newest first for what is paid. */
const INVOICE_ORDER = {
  ready: [{ completedAt: "asc" as const }, { id: "asc" as const }],
  out: [{ invoicedAt: { sort: "asc" as const, nulls: "last" as const } }, { completedAt: "asc" as const }, { id: "asc" as const }],
  paid: [{ invoicedAt: { sort: "desc" as const, nulls: "last" as const } }, { completedAt: "desc" as const }, { id: "asc" as const }],
  all: [{ invoicedAt: { sort: "desc" as const, nulls: "last" as const } }, { completedAt: "desc" as const }, { id: "asc" as const }]
};

const orderFor = (scope: InvoiceScope, sort: InvoiceSort): Prisma.LoadOrderByWithRelationInput[] => {
  if (!sort) return INVOICE_ORDER[scope];
  const d = sort.dir;
  const field: Record<string, Prisma.LoadOrderByWithRelationInput> = {
    sent: { invoicedAt: { sort: d, nulls: "last" } },
    customer: { brokerName: { sort: d, nulls: "last" } },
    broker: { brokerName: { sort: d, nulls: "last" } },
    paid: { paidAt: { sort: d, nulls: "last" } },
    due: { invoicedAt: { sort: d, nulls: "last" } },
    invoice: { invoiceNumber: { sort: d, nulls: "last" } },
    amount: scope === "ready" ? { quotedRevenue: d } : scope === "paid" ? { paidAmount: { sort: d, nulls: "last" } } : { invoicedAmount: { sort: d, nulls: "last" } },
    load: { loadNumber: { sort: d, nulls: "last" } },
    done: { completedAt: d }
  };
  return [field[sort.key]!, { id: "asc" }];
};

export async function listInvoiceRows(
  workspaceId = currentWorkspaceId(),
  opts: { scope?: InvoiceScope; skip?: number; take?: number; q?: string; terminal?: Terminals; show?: InvoiceShow | null; sort?: InvoiceSort; lean?: boolean; /** The person's own terminals (not the header's choice): what they may open. */ allowed?: Terminals } = {}
) {
  const scope = opts.scope ?? "all";
  const light = scope === "paid" || scope === "out";
  const loadRows = async () => {
    if (opts.sort?.key === "due" || opts.sort?.key === "amount") {
      // Ordered and cut to the page by the database (Invoices review 4.3): once every matching load was read and sorted here, 3 to 4 seconds at 100,000 invoices.
      const dir = opts.sort.dir === "asc" ? Prisma.sql`asc` : Prisma.sql`desc`;
      const tz = await workspaceTimezone(workspaceId);
      // Due: the day it was invoiced on the desk's calendar plus its terms, at the same time of day (lib/overdue.ts dueAt).
      const due = Prisma.sql`(((l.invoiced_at at time zone 'UTC') at time zone ${tz}) + make_interval(days => coalesce(l.pay_terms_days, 0))) at time zone ${tz}`;
      const billed = Prisma.sql`coalesce(l.invoiced_amount, case when l.status = 'tonu' then coalesce(l.tonu_revenue, 0) else l.quoted_revenue + coalesce(l.fuel_surcharge, 0) end)`;
      // Amount, as the row shows it: to invoice, the rate and surcharge; paid, what came in (else what was billed); out, what is still owed. A shared invoice's lead row shows the
      // invoice's own money, so it sorts by that, not by the lead load's share.
      const amount =
        scope === "ready"
          ? Prisma.sql`case when l.status = 'tonu' then coalesce(l.tonu_revenue, 0) else l.quoted_revenue + coalesce(l.fuel_surcharge, 0) end`
          : scope === "paid"
            ? Prisma.sql`case when sh.total is not null then (case when sh.paid_total > 0 then sh.paid_total else sh.total end) else coalesce(l.paid_amount, ${billed}) end`
            : Prisma.sql`case when sh.total is not null then greatest(sh.total - sh.paid_total, 0) else (case when l.paid_amount is null then ${billed} else greatest(${billed} - l.paid_amount, 0) end) end`;
      const shared =
        opts.sort.key === "amount" && scope !== "ready"
          ? // The workspace's shared invoices, read once and joined by their lead load (a load is on one live invoice at most), not looked up row by row: at 100,000 invoices a
            // per-row lookup took Paid by Amount to 2.9 s.
            Prisma.sql`left join (select sa.load_id, si.total, si.paid_total from invoice_loads sa join invoices si on si.id = sa.invoice_id and ${LIVE_INVOICE_SQL("si")}
              where si.workspace_id = ${workspaceId} and sa.is_lead and exists (select 1 from invoice_loads sb where sb.invoice_id = si.id and not sb.is_lead)) sh on sh.load_id = l.id`
          : Prisma.empty;
      const key = opts.sort.key === "due" ? due : amount;
      const page = opts.take ? Prisma.sql`limit ${opts.take} offset ${opts.skip ?? 0}` : Prisma.sql`offset ${opts.skip ?? 0}`;
      const ids = (
        await prisma.$queryRaw<Array<{ id: string }>>`select l.id from loads l ${shared} where ${await invoiceWhereSql(scope, workspaceId, { q: opts.q, terminal: opts.terminal, show: opts.show })}
          order by ${key} ${dir} nulls last, l.id collate "C" asc ${page}`
      ).map((r) => r.id);
      if (ids.length === 0) return [];
      const found = light
        ? await prisma.load.findMany({ where: { id: { in: ids } } })
        : await prisma.load.findMany({ where: { id: { in: ids } }, include: { stops: true, vehicle: { include: { costProfile: true } } } });
      const byId = new Map(found.map((l) => [l.id, l]));
      return ids.map((id) => byId.get(id)).filter((l): l is NonNullable<typeof l> => l != null);
    }
    // Built only here: the Due and Amount orders above use its SQL form, and Overdue's bounds cost a query.
    const where = await invoiceWhere(scope, workspaceId, { q: opts.q, terminal: opts.terminal, show: opts.show });
    return light
      ? prisma.load.findMany({
          where,
          orderBy: orderFor(scope, opts.sort ?? null),
          ...(opts.skip ? { skip: opts.skip } : {}),
          ...(opts.take ? { take: opts.take } : {})
        })
      : prisma.load.findMany({
          where,
          include: { stops: true, vehicle: { include: { costProfile: true } } },
          orderBy: orderFor(scope, opts.sort ?? null),
          ...(opts.skip ? { skip: opts.skip } : {}),
          ...(opts.take ? { take: opts.take } : {})
        });
  };
  const [rawLoads, thresholds, customerTerms] = await Promise.all([
    loadRows(),
    getThresholds(workspaceId),
    scope === "ready" || scope === "all" ? customerTermsMap(workspaceId) : Promise.resolve(new Map<string, number>())
  ]);
  type FullLoad = Prisma.LoadGetPayload<{ include: { stops: true; vehicle: { include: { costProfile: true } } } }>;
  const loads: FullLoad[] = light ? rawLoads.map((l) => ({ ...l, stops: [], vehicle: null })) : (rawLoads as FullLoad[]);
  // Only a load waiting to be invoiced is offered a number, and one that was invoiced and taken back is offered the next revision of it.
  const [voidedNumbers, missingPods, billedTwice, podRequired] =
    scope === "ready"
      ? await Promise.all([voidedInvoiceNumbers(loads.map((l) => l.id), workspaceId), podStopsMissing(loads.map((l) => l.id), workspaceId), alreadyBilledFor(loads, workspaceId), podRequiredFor(workspaceId)])
      : [new Map<string, Set<string>>(), new Map<string, number>(), new Map<string, AlreadyBilled>(), false];
  // When each out invoice was last chased, from its history (one read for the page).
  const chased = new Map<string, Date>();
  if (!opts.lean && (scope === "out" || scope === "all") && loads.length > 0) {
    const outIds = loads.filter((l) => l.paymentStatus === "invoiced").map((l) => l.id);
    if (outIds.length > 0) {
      const g = await prisma.auditEvent.groupBy({ by: ["loadId"], where: { workspaceId, action: "invoice_chased", loadId: { in: outIds }, entityId: null }, _max: { createdAt: true } });
      for (const r of g) if (r.loadId && r._max.createdAt) chased.set(r.loadId, r._max.createdAt);
    }
  }
  // Each row says whether it stands for an invoice of several loads (the invoice's own money and every load number), and whether it is an invoice with no record (imported history).
  const sharedAll = scope === "ready" ? null : { lead: await sharedInvoicesOf(loads.map((l) => l.id), workspaceId) };
  const otherNumbers = new Map<string, string>();
  if (sharedAll && sharedAll.lead.size > 0) {
    const need = loads.flatMap((l) => sharedAll.lead.get(l.id)?.loadIds.slice(1) ?? []);
    if (need.length > 0) for (const x of await prisma.load.findMany({ where: { id: { in: need } }, select: { id: true, loadNumber: true } })) otherNumbers.set(x.id, x.loadNumber ?? "");
  }
  // An invoice of several loads with one outside the person's terminals is listed by its lead, but is not theirs to open (all or nothing, Invoices review 1.4).
  const inside = sharedAll ? await loadsInside(loads.flatMap((l) => sharedAll.lead.get(l.id)?.loadIds ?? []), workspaceId, opts.allowed ?? null) : null;
  const withRecord = new Set<string>();
  // Who each invoice was billed to, as its record kept it (accounts payable when the customer has one): the chase goes there, not to the rate con's contact (Invoices review 1.5).
  const billedTo = new Map<string, { email: string | null; phone: string | null; recordId: string; sentAt: Date | null; sentVia: string | null }>();
  const suppOpen = scope === "ready" || loads.length === 0 ? new Map<string, number>() : await openSupplementalBalanceByLoad(loads.map((l) => l.id), workspaceId);
  if (scope !== "ready" && loads.length > 0) {
    const ids = loads.filter((l) => l.paymentStatus !== null).map((l) => l.id);
    const recs = ids.length > 0 ? await prisma.invoiceLoad.findMany({ where: { loadId: { in: ids }, invoice: { kind: "invoice", supplementOfId: null, status: { not: "void" } } }, select: { loadId: true, invoice: { select: { id: true, billToEmail: true, billToPhone: true, sentAt: true, sentVia: true } } } }) : [];
    for (const r of recs) {
      withRecord.add(r.loadId);
      billedTo.set(r.loadId, { email: r.invoice.billToEmail, phone: r.invoice.billToPhone, recordId: r.invoice.id, sentAt: r.invoice.sentAt, sentVia: r.invoice.sentVia });
    }
  }
  return loads.map((l) => {
    const basis = invoiceBasis({ status: l.status, quotedRevenue: num(l.quotedRevenue), fuelSurcharge: num(l.fuelSurcharge), tonuRevenue: numOrNull(l.tonuRevenue) });
    const rate = basis.rate;
    // A TONU hauled nothing, so it carries no detention; already-invoiced rows keep what was billed on their invoice.
    const billable = light || basis.tonu ? 0 : detentionOfLoad(l, thresholds.detentionGraceMinutes).billable;
    const billedExtras = light || basis.tonu ? [] : parseBilledExtras(l.billedExtras);
    const billedExtrasTotal = billedExtras.reduce((s, e) => s.plus(e.amount), new Prisma.Decimal(0));
    const billed = billedOf({ invoicedAmount: numOrNull(l.invoicedAmount), status: l.status, quotedRevenue: num(l.quotedRevenue), fuelSurcharge: numOrNull(l.fuelSurcharge), tonuRevenue: numOrNull(l.tonuRevenue) });
    const paidAmount = numOrNull(l.paidAmount);
    const extraOpen = suppOpen.get(l.id) ?? 0;
    const parentPaid = l.paymentStatus === "paid";
    const row = {
      id: l.id,
      loadNumber: l.loadNumber,
      poNumber: l.poNumber,
      broker: l.brokerName,
      brokerMc: l.brokerMcNumber,
      /** The customer record it is linked to (Invoices review 3.1: one invoice bills one record). */
      customerId: l.customerId,
      origin: l.originAddress,
      destination: l.destinationAddress,
      lane: `${l.originAddress ?? "?"} → ${l.destinationAddress ?? "?"}`,
      completedAt: l.completedAt,
      invoiceNumber: l.invoiceNumber,
      brokerEmail: billedTo.get(l.id)?.email || l.brokerEmail,
      brokerPhone: billedTo.get(l.id)?.phone || l.brokerPhone,
      lastChasedAt: chased.get(l.id) ?? null,
      /** The invoice record and when it went to the customer (2.2); null record for imported history and a load not invoiced yet. */
      recordId: billedTo.get(l.id)?.recordId ?? null,
      sentAt: billedTo.get(l.id)?.sentAt ?? null,
      sentVia: billedTo.get(l.id)?.sentVia ?? null,
      factoringStatus: l.factoringStatus,
      invoicedAt: l.invoicedAt,
      paidAt: l.paidAt,
      paidMethod: l.paidMethod,
      payTermsDays: l.payTermsDays,
      status: l.paymentStatus,
      amount: billed,
      /** What a load not yet invoiced would bill if invoiced now with its detention and unbilled extras (the invoice dialog's total to start from). */
      readyAmount: new Prisma.Decimal(billed).plus(l.paymentStatus === null ? new Prisma.Decimal(billable).plus(billedExtrasTotal) : 0).toDecimalPlaces(2).toNumber(),
      detentionBillable: billable,
      writeOffAmount: numOrNull(l.writeOffAmount),
      writeOffReason: l.writeOffReason,
      paidAmount,
      supplementalOpen: extraOpen,
      /** What is still owed on an invoice that is out (plus open supplemental balances even if parent is paid). */
      balance: l.paymentStatus === "invoiced" || extraOpen > 0 ? (owedOf(billed, paidAmount, { supplementalOpen: extraOpen, parentPaid }) ?? billed) : 0,
      /** Negative when the broker paid less than the invoice. */
      paidDifference: l.paymentStatus === "paid" && paidAmount != null ? new Prisma.Decimal(paidAmount).minus(billed).toDecimalPlaces(2).toNumber() : null,
      invoiceContext: {
        rate,
        surcharge: basis.surcharge,
        detention: billable,
        rateLabel: basis.label,
        defaultTerms: l.payTermsDays ?? termsIn(customerTerms, l) ?? thresholds.defaultPayTermsDays,
        ...(billedExtras.length > 0 ? { billedExtras: billedExtras.map((e) => ({ label: e.label, amount: e.amount })) } : {})
      },
      defaultNumber: revisedInvoiceNumber(defaultInvoiceNumber(l.loadNumber, l.id), voidedNumbers.get(l.id) ?? new Set()),
      readiness: invoiceReadiness({ ...l, quotedRevenue: rate, paidLinehaul: numOrNull(l.actualRevenue), podStopsMissing: missingPods.get(l.id) ?? null, alreadyBilled: billedTwice.get(l.id) ?? null, podRequired }),
      /** More than one load on this invoice: the row stands for the whole invoice and carries its money. */
      loadsOnInvoice: 1,
      /** The invoice's record id, when the row is an invoice with a record. */
      invoiceId: null as string | null,
      /** An invoice (or payment) on the load with no invoice record behind it: imported history that carried no invoice number (docs/MONEY_PLAN.md, gap 16). */
      imported: scope !== "ready" && l.paymentStatus !== null && !withRecord.has(l.id),
      /** The invoice carries a load outside the person's terminals: listed, with no link to open it (Invoices review 1.4). */
      sharedOutside: false
    };
    const inv = sharedAll?.lead.get(l.id);
    if (!inv) return row;
    // The lead load of an invoice of several loads: the invoice's own number and money, and every load number on it.
    const parentOwing = parentPaid ? new Prisma.Decimal(0) : new Prisma.Decimal(inv.total).minus(inv.paidTotal);
    const parentPositive = parentOwing.isNegative() ? new Prisma.Decimal(0) : parentOwing;
    const totalOwing = parentPositive.plus(extraOpen);
    return {
      ...row,
      loadNumber: [l.loadNumber ?? "", ...inv.loadIds.slice(1).map((id) => otherNumbers.get(id) ?? "")].filter(Boolean).join(", "),
      invoiceNumber: inv.number,
      amount: inv.total,
      readyAmount: inv.total,
      paidAmount: inv.paidTotal > 0 ? inv.paidTotal : null,
      balance: l.paymentStatus === "invoiced" || extraOpen > 0 ? totalOwing.toDecimalPlaces(2).toNumber() : 0,
      paidDifference: l.paymentStatus === "paid" && inv.paidTotal > 0 ? new Prisma.Decimal(inv.paidTotal).minus(inv.total).toDecimalPlaces(2).toNumber() : null,
      loadsOnInvoice: inv.loadIds.length,
      invoiceId: inv.id,
      imported: false,
      sharedOutside: inside != null && !inv.loadIds.every((id) => inside.has(id))
    };
  });
}

/** An open supplemental invoice (late detention, layover, a rate correction) as a row of its own on the Out list: it is chased and paid on its own, whatever its parent's state. */
export type SupplementalOutRow = {
  id: string;
  number: string;
  /** Its parent carries a load outside the person's terminals, so it is not theirs to open (Invoices review 1.4): listed, with no link. */
  sharedOutside: boolean;
  parentId: string;
  parentNumber: string;
  /** The parent's lead load: where the load page and the chase memory point. */
  loadId: string | null;
  loadNumbers: string;
  customer: string | null;
  /** The customer record it bills (3.1), null when its parent's loads are linked to none. */
  customerId: string | null;
  email: string | null;
  phone: string | null;
  poNumber: string | null;
  origin: string | null;
  destination: string | null;
  issuedAt: Date;
  termsDays: number;
  total: number;
  paidTotal: number;
  balance: number;
  factoringStatus: string;
  lastChasedAt: Date | null;
  /** When it went to the customer and how (2.2), null when not sent yet. */
  sentAt: Date | null;
  sentVia: string | null;
};

/** At most this many open supplementals are read for one screen; the count beside them is for all of them. Supplementals are few (one per late charge). */
export const SUPPLEMENTAL_OUT_CAP = 200;

/**
 * The open supplemental invoices, narrowed the way the Out list is (the search, the header's terminal, and the Overdue / Part paid / With a factor filter), oldest due first. The terminal rule is
 * the aging's (server/tl/aging.ts): a supplemental belongs where its parent's loads are, so the Overdue tab, the tile and the rail count the same invoices.
 */
export async function listOpenSupplementals(workspaceId = currentWorkspaceId(), opts: { q?: string; terminal?: Terminals; show?: InvoiceShow | null; now?: Date; /** The person's own terminals (not the header's choice): what they may open. */ allowed?: Terminals } = {}): Promise<{ rows: SupplementalOutRow[]; total: number }> {
  const now = opts.now ?? new Date();
  const terminal = opts.terminal ?? null;
  const placed = { supplementOf: { loads: { some: { load: { deletedAt: null, ...inTerminal(terminal) } } } } };
  const where: Prisma.InvoiceWhereInput = {
    workspaceId,
    kind: "invoice",
    supplementOfId: { not: null },
    status: "open",
    AND: [
      terminal == null ? { OR: [placed, { supplementOf: { loads: { none: {} } } }] } : placed,
      ...(opts.show === "part" ? [{ paidTotal: { gt: 0 } }] : []),
      ...(opts.show === "factored" ? [{ factoringStatus: { not: "none" } }] : []),
      ...(opts.show === "unsent" ? [{ sentAt: null }] : []),
      ...(opts.q ?? "")
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 6)
        .map((t) => ({
          OR: [
            { number: { contains: t, mode: "insensitive" as const } },
            { billToName: { contains: t, mode: "insensitive" as const } },
            { supplementOf: { number: { contains: t, mode: "insensitive" as const } } },
            { supplementOf: { loads: { some: { load: { OR: [{ loadNumber: { contains: t, mode: "insensitive" as const } }, { poNumber: { contains: t, mode: "insensitive" as const } }] } } } } }
          ]
        }))
    ]
  };
  const found = await prisma.invoice.findMany({
    where,
    orderBy: [{ issuedAt: "asc" }, { id: "asc" }],
    take: SUPPLEMENTAL_OUT_CAP,
    include: {
      supplementOf: {
        select: {
          id: true,
          number: true,
          lines: { orderBy: { sort: "asc" }, select: { loadId: true } },
          loads: { select: { loadId: true, load: { select: { loadNumber: true, poNumber: true, brokerEmail: true, brokerPhone: true, originAddress: true, destinationAddress: true } } } }
        }
      }
    }
  });
  // "Overdue" is the same day rule as every other list (lib/overdue.ts), worked out here on the few that are open.
  const kept = opts.show === "overdue" ? found.filter((s) => isOverdue(s.issuedAt, s.termsDays, now)) : found;
  const chased = new Map<string, Date>();
  if (kept.length > 0) {
    const g = await prisma.auditEvent.groupBy({ by: ["entityId"], where: { workspaceId, action: "invoice_chased", entityId: { in: kept.map((s) => s.id) } }, _max: { createdAt: true } });
    for (const r of g) if (r.entityId && r._max.createdAt) chased.set(r.entityId, r._max.createdAt);
  }
  const inside = await loadsInside(kept.flatMap((s) => s.supplementOf!.loads.map((l) => l.loadId)), workspaceId, opts.allowed ?? null);
  const rows = kept.map((s): SupplementalOutRow => {
    const p = s.supplementOf!;
    const leadId = p.lines.find((l) => l.loadId != null)?.loadId ?? p.loads[0]?.loadId ?? null;
    const lead = p.loads.find((l) => l.loadId === leadId)?.load ?? p.loads[0]?.load ?? null;
    const balance = new Prisma.Decimal(s.total).minus(s.paidTotal);
    return {
      id: s.id,
      number: s.number,
      sharedOutside: inside != null && !(p.loads.length > 0 && p.loads.every((l) => inside.has(l.loadId))),
      parentId: p.id,
      parentNumber: p.number,
      loadId: leadId,
      loadNumbers: p.loads.map((l) => l.load.loadNumber).filter(Boolean).join(", "),
      customer: s.billToName,
      customerId: s.customerId,
      email: s.billToEmail ?? lead?.brokerEmail ?? null,
      phone: s.billToPhone ?? lead?.brokerPhone ?? null,
      poNumber: lead?.poNumber ?? null,
      origin: lead?.originAddress ?? null,
      destination: lead?.destinationAddress ?? null,
      issuedAt: s.issuedAt,
      termsDays: s.termsDays,
      total: s.total.toNumber(),
      paidTotal: s.paidTotal.toNumber(),
      balance: balance.isNegative() ? 0 : balance.toDecimalPlaces(2).toNumber(),
      factoringStatus: s.factoringStatus,
      lastChasedAt: chased.get(s.id) ?? null,
      sentAt: s.sentAt,
      sentVia: s.sentVia
    };
  });
  const total = found.length < SUPPLEMENTAL_OUT_CAP ? rows.length : opts.show === "overdue" ? rows.length : await prisma.invoice.count({ where });
  return { rows, total };
}

/** An invoice that can take a share of one payment: a load's invoice (or an invoice of several loads, by its lead load) or a supplemental, with what it still owes on its own. */
export type PayableInvoice = {
  key: string;
  loadId: string | null;
  invoiceId: string | null;
  number: string;
  customer: string | null;
  /** The customer record it bills, when linked (3.2: whose credit a remainder becomes, and which invoices a customer's credit may be spent on). */
  customerId: string | null;
  loads: string;
  due: string | null;
  owing: number;
};

/** How many invoices one search offers in the payment dialog. */
export const PAYABLE_PAGE = 40;

/**
 * The open invoices a payment can be applied to, oldest due first, for the "Apply a payment" dialog: the search runs over the invoice number, the load, the PO and the customer, across every
 * customer (a factor's or quick-pay deposit covers several). Each offers what it owes on its own: a parent's open supplemental is an invoice of its own here too.
 */
export async function payableInvoices(q: string, workspaceId = currentWorkspaceId(), terminal: Terminals = null): Promise<PayableInvoice[]> {
  const [loads, supps] = await Promise.all([listInvoiceRows(workspaceId, { scope: "out", q, terminal, sort: { key: "due", dir: "asc" }, take: PAYABLE_PAGE, lean: true }), listOpenSupplementals(workspaceId, { q, terminal })]);
  const out: PayableInvoice[] = [
    ...loads.map((r) => ({
      key: `load:${r.id}`,
      loadId: r.id,
      invoiceId: null,
      number: r.invoiceNumber ?? r.loadNumber ?? "Invoice",
      customer: r.broker,
      customerId: r.customerId ?? null,
      loads: r.loadNumber ?? "",
      due: dueAt(r.invoicedAt, r.payTermsDays)?.toISOString() ?? null,
      owing: Math.max(0, new Prisma.Decimal(r.balance).minus(r.supplementalOpen).toDecimalPlaces(2).toNumber())
    })),
    ...supps.rows.map((s) => ({ key: `inv:${s.id}`, loadId: null, invoiceId: s.id, number: s.number, customer: s.customer, customerId: s.customerId, loads: s.loadNumbers, due: dueAt(s.issuedAt, s.termsDays)?.toISOString() ?? null, owing: s.balance }))
  ];
  return out
    .filter((p) => p.owing > 0)
    .sort((a, b) => (a.due ?? "").localeCompare(b.due ?? "") || a.number.localeCompare(b.number))
    .slice(0, PAYABLE_PAGE);
}

/** An invoice that was taken back: its number went to the customer, so a search for it says so and opens it (read-only, stamped void). */
export type VoidedInvoice = { id: string; number: string; customer: string | null; voidedAt: Date | null; voidReason: string | null };

/** The void invoices whose number matches the search (at most a few), narrowed by the header's terminal the way the lists are. Nothing without a search. */
export async function voidedInvoicesMatching(q: string, workspaceId = currentWorkspaceId(), terminal: Terminals = null): Promise<VoidedInvoice[]> {
  const text = (q ?? "").trim();
  if (text.length < 3) return [];
  const rows = await prisma.invoice.findMany({
    where: {
      workspaceId,
      kind: "invoice",
      status: "void",
      number: { contains: text, mode: "insensitive" },
      ...(terminal == null ? {} : { OR: [{ loads: { some: { load: inTerminal(terminal) } } }, { supplementOf: { loads: { some: { load: inTerminal(terminal) } } } }] })
    },
    orderBy: [{ voidedAt: "desc" }, { id: "asc" }],
    take: 5,
    select: { id: true, number: true, billToName: true, voidedAt: true, voidReason: true }
  });
  return rows.map((r) => ({ id: r.id, number: r.number, customer: r.billToName, voidedAt: r.voidedAt, voidReason: r.voidReason }));
}
