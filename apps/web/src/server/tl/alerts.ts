import type { Prisma } from "@prisma/client";
import { licenseNeedOf } from "@/lib/clearance";
import { prisma } from "@/lib/db";
import { POD_ALERT_DAYS, alertsByLoad, byLevelThenUrgency, countAlerts, deriveAlerts, deriveFleetAlerts, type Alert, type AlertCode, type AlertLoad } from "@/lib/alerts";
import { notQuote } from "@/lib/quote-status";
import { termList, type Terminals } from "@/lib/scope";
import { alertThresholds } from "@/lib/thresholds";
import { overdueInvoices } from "./aging";
import { claimDates, fleetFacts, heardOf, offDutyOf } from "./alert-facts";
import { answerCache, clockBucket } from "./answer-cache";
import { numOrNull } from "./convert";
import { DETENTION_WINDOW_DAYS, detentionOfLoad, supplementalDetentionByLoad, waivedDetentionLoads } from "./detention";
import { podStopsMissing } from "./documents";
import { evaluateTlLoad, type CostProfileRow, type VerdictLoad } from "./evaluate";
import { fleetLicenseNeed } from "./license-need";
import { linkFlags } from "./link-flags";
import { deskStatusOf, inTerminal, loadInclude, type BoardLoad } from "./queries";
import { terminalSetSql } from "./terminal-sql";
import { getThresholds } from "./thresholds";
import { currentWorkspaceId } from "./workspace";
import { workspaceTimezone } from "./zone";

const OPEN = ["draft", "accepted", "in_progress", "scheduled", "dispatched"];
const DAY = 86_400_000;
/** The most delivered loads one rule reads, the oldest first (what has waited longest matters most). Far past what a desk leaves undone; the Alerts screen says so when a rule meets it. */
export const RULE_CAP = 5_000;

/**
 * Which loads are read.
 *  - "open": open loads, and the ones a phone answered on that have closed since: the header and sidebar counts, and a load's alert dot (Loads, Dispatch).
 *  - "all": the Alerts screen: those, and every delivered load a rule can speak about (not invoiced; no proof of delivery; detention; an invoice past its terms).
 */
export type AlertScope = "open" | "all";

/**
 * The alerts for the loads in a scope (and the loads not placed anywhere yet): the same alerts, narrowed. The narrowing is part of the read, so a rule's cap applies inside the scope
 * (a small terminal does not lose its own older deliveries to a bigger one's).
 */
export async function getAlertsInTerminal(terminal: Terminals, now = new Date(), workspaceId = currentWorkspaceId()) {
  return getAlerts(now, workspaceId, "all", terminal);
}

const answers = answerCache<Awaited<ReturnType<typeof buildAlerts>>>(200);
/** The open loads as the rules read them, kept until one moves: a minute turning on a quiet desk works the rules again and reads nothing. The header, the board and the Alerts screen share one read. */
const openReads = answerCache<OpenRead>(20);
/** Tests clear it between cases. */
export const clearAlertCache = () => {
  answers.clear();
  openReads.clear();
};

/**
 * The alerts as of now. They are worked out from every load that can raise one, which every screen's header needs, so the answer is kept until the data moves or
 * the minute turns (the rules read the clock in hours and days; answer-cache.ts).
 */
export async function getAlerts(now = new Date(), workspaceId = currentWorkspaceId(), scope: AlertScope = "all", terminal: Terminals = null, openLoads?: Promise<BoardLoad[]>) {
  const t = await getThresholds(workspaceId);
  // The terminals in view are part of the kept answer's key (sorted: the same terminals in another order are one answer).
  const here = termList(terminal)?.slice().sort() ?? null;
  return answers.remember([workspaceId, scope, clockBucket(now.getTime(), 60_000), t, here], workspaceId, () => {
    const open = openLoads ? openLoads.then((loads) => ({ loads, verdicts: verdictsOf(loads) })) : openReads.remember([workspaceId, here], workspaceId, () => readOpen({ ...loadsOf(workspaceId, terminal), status: { in: OPEN } }));
    return buildAlerts({ now, workspaceId, scope, terminal, open });
  });
}

/** One load's alerts, for its own page or drawer: it, and the open loads that share its driver or its truck (which is what a double booking is judged against). Not the whole board. */
export async function getLoadAlerts(loadId: string, now = new Date(), workspaceId = currentWorkspaceId()): Promise<Alert[]> {
  const l = await prisma.load.findFirst({ where: { ...loadsOf(workspaceId, null), id: loadId }, select: { vehicleId: true, assignment: { select: { driverId: true } } } });
  if (!l) return [];
  const beside = [...(l.vehicleId ? [{ vehicleId: l.vehicleId }] : []), ...(l.assignment ? [{ assignment: { driverId: l.assignment.driverId } }] : [])];
  const open = beside.length > 0 ? readOpen({ ...loadsOf(workspaceId, null), status: { in: OPEN }, id: { not: loadId }, OR: beside }) : Promise.resolve<OpenRead>({ loads: [], verdicts: new Map() });
  const { byLoad } = await buildAlerts({ now, workspaceId, scope: "open", terminal: null, open, loadId });
  return byLoad.get(loadId) ?? [];
}

/** The loads of a workspace in a scope: on a truck or with a driver of it, or not placed anywhere yet (queries.ts inTerminal); an AND so it never collides with a where that has its own OR. */
const loadsOf = (workspaceId: string, terminal: Terminals) => ({ workspaceId, deletedAt: null, ...notQuote, AND: [inTerminal(terminal)] });

// What the rules read of an open load, and nothing else: at 2,000 of them a whole load with its truck's cost profile takes three times as long to read.
const ALERT_FIELDS = {
  id: true,
  loadNumber: true,
  status: true,
  paymentStatus: true,
  vehicleId: true,
  scheduledDate: true,
  snapshotFreeGraceMinutes: true,
  vehicle: { select: { name: true, costProfile: { select: { freeGraceMinutes: true } } } },
  trailer: { select: { number: true, status: true, registrationExpiry: true, inspectionExpiry: true } },
  stops: { orderBy: { stopSequence: "asc" }, select: { timeWindowEarliest: true, timeWindowLatest: true, referenceNumbers: true, arrivedAt: true, waitMinutes: true, stopRole: true, stopType: true } },
  assignment: {
    select: {
      status: true,
      dispatchedAt: true,
      driverId: true,
      driver: { select: { id: true, name: true, licenseNeed: true, cdlExpiry: true, medicalCardExpiry: true, coiExpiresAt: true, vetStatus: true, vetAuthorityActive: true, hosDriveMinutes: true, hosSyncedAt: true } }
    }
  }
} satisfies Prisma.LoadSelect;
type OpenLoad = Prisma.LoadGetPayload<{ select: typeof ALERT_FIELDS }>;

/** The verdict only matters for a draft nobody has been sent (BELOW_COST_UNASSIGNED): no need to price anything else. */
const VERDICT_FIELDS = {
  id: true,
  quotedRevenue: true,
  fuelSurcharge: true,
  fuelSurchargeUnit: true,
  factoringFeePct: true,
  insuranceRiderFlat: true,
  marketBenchmark: true,
  pickupDeadheadMiles: true,
  loadedMiles: true,
  returnDeadheadMiles: true,
  isBackhaul: true,
  estimatedLoadedHours: true,
  dockWaitMinutes: true,
  stopsCount: true,
  quoteExtras: true,
  fuelTransactions: loadInclude.fuelTransactions,
  assignment: { select: { payKind: true, payRate: true } },
  vehicle: { select: { mpg: true, fuelType: true, costProfile: true } }
} satisfies Prisma.LoadSelect;

type Verdict = AlertLoad["verdict"];
type OpenRead = { loads: OpenLoad[]; verdicts: Map<string, Verdict> };

const isUnsent = (l: { status: string; assignment: { status: string } | null }) => l.status === "draft" && (!l.assignment || l.assignment.status === "draft" || l.assignment.status === "declined");
const verdictOf = (l: VerdictLoad & { vehicle: { mpg: unknown; fuelType: string | null; costProfile: CostProfileRow | null } | null }): Verdict =>
  l.vehicle?.costProfile ? (evaluateTlLoad(l, l.vehicle.costProfile, l.vehicle as { mpg: CostProfileRow["monthlyInsurance"]; fuelType: string | null }).finalDecision ?? null) : null;
const verdictsOf = (loads: BoardLoad[]) => new Map<string, Verdict>(loads.filter(isUnsent).map((l) => [l.id, verdictOf(l)]));

async function readOpen(where: Prisma.LoadWhereInput): Promise<OpenRead> {
  const [loads, drafts] = await Promise.all([
    prisma.load.findMany({ where, select: ALERT_FIELDS }),
    prisma.load.findMany({ where: { AND: [where, { status: "draft", vehicle: { costProfile: { isNot: null } } }, { OR: [{ assignment: null }, { assignment: { status: { in: ["draft", "declined"] } } }] }] }, select: VERDICT_FIELDS })
  ]);
  return { loads, verdicts: new Map(drafts.map((l) => [l.id, verdictOf(l)])) };
}

/** Delivered (or a TONU with a fee) and not invoiced, of any age: a delivery nobody invoiced does not stop being owed money. */
const readReady = (base: object) =>
  prisma.load.findMany({
    where: { ...base, OR: [{ status: "completed" }, { status: "tonu", tonuRevenue: { gt: 0 } }], paymentStatus: null },
    select: { id: true, loadNumber: true, status: true, paymentStatus: true, tonuRevenue: true, completedAt: true },
    orderBy: [{ completedAt: "asc" }, { id: "asc" }],
    take: RULE_CAP + 1
  });

type PodRow = { id: string; loadNumber: string | null; paymentStatus: string | null; completedAt: Date | null; closedWithoutPod: boolean; deliveries: number; missing: number };

/** Delivered, not paid, and closed without proof of delivery or three weeks old with a delivery stop that has none on file. An imported load is history: no proof was ever the desk's to ask for. The same test as documents.ts podStopsMissing, asked of the database. */
const readPodMissing = (now: Date, workspaceId: string, terminal: Terminals) =>
  prisma.$queryRaw<PodRow[]>`
    select l.id, l.load_number as "loadNumber", l.payment_status as "paymentStatus", l.completed_at as "completedAt", coalesce(l.closed_without_pod, false) as "closedWithoutPod", p.deliveries, p.missing
    from loads l
    cross join lateral (
      select count(*)::int as deliveries,
        (count(*) filter (where not exists (select 1 from load_documents d where d.workspace_id = ${workspaceId} and d.load_id = l.id and d.kind = 'pod' and (d.stop_id is null or d.stop_id = s.id))))::int as missing
      from stops s where s.load_id = l.id and coalesce(s.stop_role, s.stop_type) = 'delivery'
    ) p
    where l.workspace_id = ${workspaceId} and l.deleted_at is null and l.status = 'completed' and l.payment_status is distinct from 'paid' and coalesce(l.channel, '') not like 'import:%'
      and (l.closed_without_pod or (l.completed_at <= ${new Date(now.getTime() - POD_ALERT_DAYS * DAY)} and p.missing > 0)) ${terminalSetSql(terminal, workspaceId)}
    order by l.completed_at, l.id limit ${RULE_CAP + 1}`;

/** Delivered in the last 90 days with a wait on it, and only what the detention rule reads. One whose detention was waived is left out. */
const readDetention = (now: Date, base: object) =>
  prisma.load.findMany({
    where: { ...base, status: "completed", completedAt: { gte: new Date(now.getTime() - DETENTION_WINDOW_DAYS * DAY) }, detentionWaivedAt: null, OR: [{ dockWaitMinutes: { gt: 0 } }, { stops: { some: { waitMinutes: { gt: 0 } } } }] },
    select: {
      id: true,
      loadNumber: true,
      status: true,
      paymentStatus: true,
      completedAt: true,
      dockWaitMinutes: true,
      quotedRevenue: true,
      fuelSurcharge: true,
      invoicedAmount: true,
      invoiceLines: true,
      snapshotDetentionRate: true,
      snapshotFreeGraceMinutes: true,
      stops: { select: { stopSequence: true, stopType: true, waitMinutes: true } },
      vehicle: { select: { costProfile: { select: { detentionHourlyRate: true, freeGraceMinutes: true } } } }
    },
    orderBy: [{ completedAt: "asc" }, { id: "asc" }],
    take: RULE_CAP + 1
  });

async function buildAlerts(i: { now: Date; workspaceId: string; scope: AlertScope; terminal: Terminals; open: Promise<OpenRead>; /** One more load, whatever its state (a delivered one whose page is open), so its own alerts still show. */ loadId?: string }) {
  const { now, workspaceId, scope, terminal, loadId } = i;
  const base = loadsOf(workspaceId, terminal);
  const all = scope === "all";

  const [{ loads: open, verdicts }, extra, ready, noPod, detained, overdue, t, tz] = await Promise.all([
    i.open,
    loadId ? prisma.load.findMany({ where: { ...base, id: loadId }, include: loadInclude }) : [],
    all ? readReady(base) : [],
    all ? readPodMissing(now, workspaceId, terminal) : [],
    all ? readDetention(now, base) : [],
    // The Invoices screen's own rule and calendar (aging.ts): the whole list for the Alerts screen, one load's for its page.
    all || loadId ? overdueInvoices(now.getTime(), workspaceId, terminal, all ? undefined : loadId) : [],
    getThresholds(workspaceId),
    workspaceTimezone(workspaceId)
  ]);

  // The load whose page is open, when it is delivered: its own proof of delivery and detention.
  const extraDone = extra.filter((l) => l.status === "completed").map((l) => l.id);
  const openIds = [...open, ...extra.filter((l) => OPEN.includes(l.status))].map((l) => l.id);
  const onRoad = [...open, ...extra].filter((l) => l.status === "in_progress").map((l) => l.id);
  const [podMissing, waivedDetention, suppDetention, handoffRows, relayLegs, flags, fleetNeed, offDuty, claims, heard, facts] = await Promise.all([
    podStopsMissing(extraDone, workspaceId),
    waivedDetentionLoads(extraDone, workspaceId),
    supplementalDetentionByLoad([...extraDone, ...detained.map((l) => l.id)], workspaceId),
    // The batons waiting for a next driver, for the loads read (one query): a load on the road with nobody holding it, which the rules would otherwise not see.
    prisma.handoff.findMany({ where: { workspaceId, state: { in: ["dropped", "disputed"] }, loadId: { in: openIds } }, select: { loadId: true, type: true, state: true, locationName: true, droppedAt: true, discrepancyFlagged: true, ackAt: true, outDriverName: true } }),
    // Relay loads past their first leg: their holder is busy from the hand-over, not the first pickup, for the double-booked rules (one query for every open load read).
    prisma.loadLeg.findMany({ where: { workspaceId, loadId: { in: openIds }, status: "active", seq: { gt: 1 } }, select: { loadId: true, startedAt: true } }),
    // What a driver's phone sent that the desk could not take, not yet dealt with.
    linkFlags(workspaceId, now, openIds, terminal),
    // Drivers plan 2.1: a driver with a card date their license needs not on file is not cleared, the same as at assign.
    fleetLicenseNeed(workspaceId),
    // Alerts review Phase 5: a day off under a booked load, the claim dates, the last thing heard from a load on the road.
    offDutyOf([...open, ...extra.filter((l) => OPEN.includes(l.status))], now, workspaceId),
    claimDates(workspaceId, now, loadId ? { ...base, id: loadId } : base),
    heardOf(workspaceId, onRoad),
    // The drivers, trailers and fleet-wide facts: not for one load's own page.
    loadId ? null : fleetFacts({ workspaceId, now, terminal, clearanceDays: t.clearanceDays, freeHours: t.dwellFreeHours, tz, deep: all })
  ]);
  const handoffByLoad = new Map(handoffRows.map((r) => [r.loadId, r]));
  const relayFromByLoad = new Map(relayLegs.filter((r) => r.startedAt != null).map((r) => [r.loadId, r.startedAt!]));

  const input = new Map<string, AlertLoad>();
  // What one read knows about a load, added to what the others know: a delivered load can be on several rules' lists at once.
  const put = (l: Pick<AlertLoad, "id" | "loadNumber" | "status"> & Partial<AlertLoad>) => {
    const had = input.get(l.id);
    input.set(l.id, had ? { ...had, ...l, status: had.status } : { paymentStatus: null, verdict: null, stops: [], assignment: null, ...l });
  };
  const onDesk = (l: OpenLoad, verdict: Verdict): AlertLoad => {
    const a = l.assignment;
    return {
      id: l.id,
      loadNumber: l.loadNumber,
      status: deskStatusOf(l.status),
      paymentStatus: l.paymentStatus,
      freeMinutes: l.snapshotFreeGraceMinutes ?? l.vehicle?.costProfile?.freeGraceMinutes ?? t.detentionGraceMinutes,
      hasTruck: l.vehicleId != null,
      handoff: handoffByLoad.get(l.id) ?? null,
      vehicle: l.vehicleId != null && l.vehicle ? { id: l.vehicleId, name: l.vehicle.name } : null,
      trailer: l.trailer,
      verdict,
      stops: l.stops,
      scheduledDate: l.scheduledDate,
      linkFlag: flags.answers.get(l.id) ?? null,
      stopFlag: flags.stops.get(l.id) ?? null,
      relayFrom: relayFromByLoad.get(l.id) ?? null,
      offDuty: offDuty.get(l.id) ?? null,
      hos: a?.driver.hosDriveMinutes != null && a.driver.hosSyncedAt ? { driveMinutes: a.driver.hosDriveMinutes, syncedAt: a.driver.hosSyncedAt } : null,
      heardAt: heard.get(l.id) ?? null,
      assignment: a ? { status: a.status, dispatchedAt: a.dispatchedAt, driver: { ...a.driver, licenseNeed: licenseNeedOf(a.driver.licenseNeed, fleetNeed) } } : null
    };
  };
  for (const l of open) put(onDesk(l, verdicts.get(l.id) ?? null));
  for (const l of extra)
    put({
      ...onDesk(l, isUnsent(l) ? verdictOf(l) : null),
      detentionUnbilled: l.status === "completed" && !waivedDetention.has(l.id) ? detentionOfLoad(l, t.detentionGraceMinutes, suppDetention.get(l.id) ?? 0).unbilled : 0,
      closedWithoutPod: l.closedWithoutPod,
      tonuFee: l.status === "tonu" ? numOrNull(l.tonuRevenue) : null,
      completedAt: l.completedAt,
      podStopsMissing: podMissing.get(l.id) ?? null,
      deliveryStops: l.stops.filter((s) => (s.stopRole ?? s.stopType) === "delivery").length
    });
  for (const l of ready.slice(0, RULE_CAP)) put({ id: l.id, loadNumber: l.loadNumber, status: l.status, paymentStatus: l.paymentStatus, completedAt: l.completedAt, tonuFee: l.status === "tonu" ? numOrNull(l.tonuRevenue) : null });
  for (const l of noPod.slice(0, RULE_CAP)) put({ id: l.id, loadNumber: l.loadNumber, status: "completed", paymentStatus: l.paymentStatus, completedAt: l.completedAt, closedWithoutPod: l.closedWithoutPod, podStopsMissing: l.missing, deliveryStops: l.deliveries });
  for (const l of detained.slice(0, RULE_CAP)) put({ id: l.id, loadNumber: l.loadNumber, status: l.status, paymentStatus: l.paymentStatus, completedAt: l.completedAt, detentionUnbilled: detentionOfLoad(l, t.detentionGraceMinutes, suppDetention.get(l.id) ?? 0).unbilled });
  for (const o of overdue) put({ id: o.loadId, loadNumber: o.loadNumber, status: "completed", paymentStatus: "invoiced", overdue: [...(input.get(o.loadId)?.overdue ?? []), { number: o.number, days: o.days, supplement: o.supplement }] });
  // A phone that answered on a load that is no longer open (cancelled, a TONU, delivered or deleted): the driver may be rolling on it, so it shows too (DQ review M1).
  for (const [id, c] of flags.closed) put({ id, loadNumber: c.loadNumber, status: c.status, paymentStatus: c.paymentStatus, linkFlag: flags.answers.get(id) ?? null, stopFlag: flags.stops.get(id) ?? null });

  // Undecided claims, on whatever load they stand (mostly delivered ones).
  for (const [id, c] of claims) put({ id, loadNumber: c.loadNumber, status: deskStatusOf(c.status), paymentStatus: c.paymentStatus, claims: c.claims });

  const loadAlerts = deriveAlerts([...input.values()], now, alertThresholds(t), tz);
  const alerts = facts ? [...loadAlerts, ...deriveFleetAlerts(facts, now, alertThresholds(t), tz)].sort(byLevelThenUrgency) : loadAlerts;
  // A rule that met its cap has older loads only: the Alerts screen says which, and a signal it can no longer see is not taken for one that cleared (signals.ts).
  const capped: AlertCode[] = [];
  if (ready.length > RULE_CAP) capped.push("READY_TO_INVOICE");
  if (noPod.length > RULE_CAP) capped.push("MISSING_POD");
  if (detained.length > RULE_CAP) capped.push("DETENTION_UNBILLED");
  return { alerts, byLoad: alertsByLoad(alerts), counts: countAlerts(alerts), capped, cap: RULE_CAP };
}
