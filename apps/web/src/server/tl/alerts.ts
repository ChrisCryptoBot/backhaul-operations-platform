import type { Terminals } from "@/lib/scope";
import { licenseNeedOf } from "@/lib/clearance";
import { fleetLicenseNeed } from "@/server/tl/license-need";
import { prisma } from "@/lib/db";
import { alertsByLoad, countAlerts, deriveAlerts, type AlertLoad } from "@/lib/alerts";
import { alertThresholds } from "@/lib/thresholds";
import { detentionOfLoad, supplementalDetentionByLoad, waivedDetentionLoads } from "./detention";
import { evaluateTlLoad } from "./evaluate";
import { notQuote } from "@/lib/quote-status";
import { getThresholds } from "./thresholds";
import { numOrNull } from "./convert";
import { deskStatusOf, inTerminal, loadInclude, type BoardLoad } from "./queries";
import { currentWorkspaceId } from "./workspace";
import { termList } from "@/lib/scope";
import { podStopsMissing } from "./documents";
import { answerCache, clockBucket } from "./answer-cache";

const OPEN = ["draft", "accepted", "in_progress", "scheduled", "dispatched"];
const DAY = 86_400_000;
import { DETENTION_WINDOW_DAYS } from "./detention";
/** The most recent delivered loads the Alerts screen reads for "ready to invoice" and detention. */
const DELIVERED_CAP = 500;

/**
 * Which loads are read.
 *  - "shell": what the header and sidebar counts need: open loads, plus every invoice still out (for overdue). Nothing else can raise a counted alert.
 *  - "open": open loads only, for screens that show a load's alert dot (Loads, Dispatch).
 *  - "all": the Alerts screen: open loads, the delivered ones of the last 90 days (up to 500 newest), and every invoice still out.
 * `extraId` adds one more load (a delivered load whose page is open) so its own alerts still show.
 */
export type AlertScope = "shell" | "open" | "all";

/** Reads the loads that can raise an alert and applies the rules (src/lib/alerts.ts). Nothing is stored: the alerts are as fresh as the rows. */
/**
 * The alerts for the loads in a scope (and the loads not placed anywhere yet): the same alerts, narrowed. The narrowing is part of the read, so the cap on delivered loads applies inside the scope
 * (a small terminal does not lose its own older deliveries to a bigger one's).
 */
export async function getAlertsInTerminal(terminal: Terminals, now = new Date(), workspaceId = currentWorkspaceId()) {
  return getAlerts(now, workspaceId, "all", undefined, terminal);
}

const answers = answerCache<Awaited<ReturnType<typeof buildAlerts>>>(200);
/** Tests clear it between cases. */
export const clearAlertCache = () => answers.clear();

/**
 * The alerts as of now. They are worked out from every load that can raise one, which every screen's header needs, so the answer is kept until the data moves or
 * the minute turns (the rules read the clock in hours and days; answer-cache.ts).
 */
export async function getAlerts(now = new Date(), workspaceId = currentWorkspaceId(), scope: AlertScope = "all", extraId?: string, terminal: Terminals = null, openLoads?: Promise<BoardLoad[]>) {
  const t = await getThresholds(workspaceId);
  // The terminals in view are part of the kept answer's key (sorted: the same terminals in another order are one answer).
  const here = termList(terminal)?.slice().sort() ?? null;
  return answers.remember([workspaceId, scope, extraId ?? null, clockBucket(now.getTime(), 60_000), t, here], workspaceId, () => buildAlerts(now, workspaceId, scope, extraId, terminal, openLoads));
}

const CLOSED_FLAG_DAYS = 7;

/** Driver-link flags of the last week on loads outside the open read (`openIds`), not answered by a later move of the assignment, with the load's state ("deleted" for a removed one). */
async function closedLinkFlags(workspaceId: string, now: Date, openIds: string[], terminal: Terminals) {
  const out = new Map<string, { loadNumber: string | null; status: string; flag: { message: string; at: Date } }>();
  const recentFlags = await prisma.auditEvent.findMany({
    where: { workspaceId, entity: "assignment", action: "driver_link_flag", createdAt: { gte: new Date(now.getTime() - CLOSED_FLAG_DAYS * DAY) }, loadId: { not: null } },
    orderBy: { createdAt: "desc" },
    distinct: ["loadId"],
    select: { loadId: true, summary: true, createdAt: true }
  });
  // The open loads are left out here, not in the query: a week of flags is a handful of rows, and a NOT IN of every open load's id is a parameter list of thousands at a big fleet.
  const openSet = new Set(openIds);
  const flags = recentFlags.filter((f) => !openSet.has(f.loadId!));
  if (flags.length === 0) return out;
  const ids = flags.map((f) => f.loadId!);
  const [loads, moves] = await Promise.all([
    prisma.load.findMany({ where: { id: { in: ids }, workspaceId, ...notQuote, AND: [inTerminal(terminal)] }, select: { id: true, loadNumber: true, status: true, deletedAt: true } }),
    prisma.assignmentEvent.groupBy({ by: ["loadId"], where: { workspaceId, loadId: { in: ids } }, _max: { createdAt: true } })
  ]);
  const lastMove = new Map(moves.map((m) => [m.loadId, m._max.createdAt]));
  const byId = new Map(loads.map((l) => [l.id, l]));
  for (const f of flags) {
    const l = byId.get(f.loadId!);
    if (!l || (lastMove.get(l.id)?.getTime() ?? 0) >= f.createdAt.getTime()) continue;
    out.set(l.id, { loadNumber: l.loadNumber, status: l.deletedAt ? "deleted" : deskStatusOf(l.status), flag: { message: f.summary, at: f.createdAt } });
  }
  return out;
}

/** `openLoads`: the open loads of this workspace and terminal, already being read by the caller for its board (queries.ts readBoardLoads), so they are not read twice. */
async function buildAlerts(now: Date, workspaceId: string, scope: AlertScope, extraId?: string, terminal: Terminals = null, openLoads?: Promise<BoardLoad[]>) {
  // Loads on a truck or with a driver of the scope, and loads not placed anywhere yet (queries.ts inTerminal); an AND so it never collides with a where that has its own OR.
  const base = { workspaceId, deletedAt: null, ...notQuote, AND: [inTerminal(terminal)] };
  const full = (where: object, take?: number) => prisma.load.findMany({ where: { ...base, ...where }, include: loadInclude, ...(take ? { orderBy: { completedAt: "desc" as const }, take } : {}) });

  const [open, delivered, uninvoiced, extra, outOwed, t] = await Promise.all([
    openLoads ?? full({ status: { in: OPEN } }),
    scope === "all" ? full({ status: "completed", completedAt: { gte: new Date(now.getTime() - DETENTION_WINDOW_DAYS * DAY) } }, DELIVERED_CAP) : Promise.resolve([]),
    // Delivered (or a TONU with a fee) and not invoiced, of ANY age but only the newest 500 (the window above is for detention): a delivery nobody invoiced does not stop being owed money after ninety days.
    scope === "all" ? full({ OR: [{ status: "completed" }, { status: "tonu", tonuRevenue: { gt: 0 } }], paymentStatus: null }, DELIVERED_CAP) : Promise.resolve([]),
    extraId ? full({ id: extraId }) : Promise.resolve([]),
    // Only what the overdue rule reads: no stops, no truck, no driver.
    scope === "open"
      ? Promise.resolve([])
      : prisma.load.findMany({ where: { ...base, paymentStatus: "invoiced" }, select: { id: true, loadNumber: true, status: true, paymentStatus: true, invoiceNumber: true, invoicedAt: true, payTermsDays: true } }),
    getThresholds(workspaceId)
  ]);

  // Whether each delivered load has its proof of delivery on file, for every delivered load read (one query for all of them).
  const completedIds = [...new Set([...delivered, ...uninvoiced, ...extra.filter((l) => l.status === "completed")].map((l) => l.id))];
  const [podMissing, waivedDetention, suppDetention] = await Promise.all([
    podStopsMissing(completedIds, workspaceId),
    waivedDetentionLoads(completedIds, workspaceId),
    supplementalDetentionByLoad(completedIds, workspaceId)
  ]);
  // The batons waiting for a next driver, for the loads read (one query): a load on the road with nobody holding it, which the rules would otherwise not see.
  const handoffRows = await prisma.handoff.findMany({ where: { workspaceId, state: { in: ["dropped", "disputed"] }, loadId: { in: [...open, ...extra].map((l) => l.id) } }, select: { loadId: true, type: true, state: true, locationName: true, droppedAt: true, discrepancyFlagged: true, ackAt: true, outDriverName: true } });
  const handoffByLoad = new Map(handoffRows.map((r) => [r.loadId, r]));
  // Answers from a driver's phone the desk could not apply (written as assignment flags by the bridge), newer than the last move of the assignment: two queries for every load read.
  const linkIds = [...open, ...extra].map((l) => l.id);
  const [linkFlags, lastMoves] =
    linkIds.length > 0
      ? await Promise.all([
          prisma.auditEvent.findMany({ where: { workspaceId, entity: "assignment", action: "driver_link_flag", loadId: { in: linkIds } }, orderBy: { createdAt: "desc" }, distinct: ["loadId"], select: { loadId: true, summary: true, createdAt: true } }),
          prisma.assignmentEvent.groupBy({ by: ["loadId"], where: { workspaceId, loadId: { in: linkIds } }, _max: { createdAt: true } })
        ])
      : [[], []];
  const lastMove = new Map(lastMoves.map((m) => [m.loadId, m._max.createdAt]));
  // Relay loads past their first leg: their holder is busy from the hand-over, not the first pickup, for the double-booked rules (one query for every open load read).
  const relayLegs = linkIds.length > 0 ? await prisma.loadLeg.findMany({ where: { workspaceId, loadId: { in: linkIds }, status: "active", seq: { gt: 1 } }, select: { loadId: true, startedAt: true } }) : [];
  const relayFromByLoad = new Map(relayLegs.filter((r) => r.startedAt != null).map((r) => [r.loadId, r.startedAt!]));
  const linkFlagByLoad = new Map(
    linkFlags.filter((f) => f.loadId && !((lastMove.get(f.loadId)?.getTime() ?? 0) >= f.createdAt.getTime())).map((f) => [f.loadId!, { message: f.summary, at: f.createdAt }])
  );
  // A phone that answered on a load that is no longer open (cancelled, a TONU, delivered or deleted) in the last week: the driver may be rolling on it, so it shows too (DQ review M1).
  const closed = await closedLinkFlags(workspaceId, now, linkIds, terminal);
  const seen = new Set<string>();
  const input: AlertLoad[] = [];
  // Drivers plan 2.1: a driver with a card date their license needs not on file is not cleared, the same as at assign.
  const fleetNeed = await fleetLicenseNeed(workspaceId);
  for (const l of [...open, ...delivered, ...uninvoiced, ...extra]) {
    if (seen.has(l.id)) continue;
    seen.add(l.id);
    const profile = l.vehicle?.costProfile ?? null;
    const a = l.assignment;
    input.push({
      id: l.id,
      loadNumber: l.loadNumber,
      status: deskStatusOf(l.status),
      paymentStatus: l.paymentStatus,
      invoiceNumber: l.invoiceNumber,
      invoicedAt: l.invoicedAt,
      payTermsDays: l.payTermsDays,
      detentionUnbilled: l.status === "completed" && !waivedDetention.has(l.id) ? detentionOfLoad(l, t.detentionGraceMinutes, suppDetention.get(l.id) ?? 0).unbilled : 0,
      hasTruck: l.vehicleId != null,
      handoff: handoffByLoad.get(l.id) ?? null,
      vehicle: l.vehicleId != null && l.vehicle ? { id: l.vehicleId, name: l.vehicle.name } : null,
      closedWithoutPod: l.closedWithoutPod,
      tonuFee: l.status === "tonu" ? numOrNull(l.tonuRevenue) : null,
      completedAt: l.completedAt,
      podStopsMissing: podMissing.get(l.id) ?? null,
      deliveryStops: l.stops.filter((s) => (s.stopRole ?? s.stopType) === "delivery").length,
      trailer: l.trailer ? { number: l.trailer.number, status: l.trailer.status, registrationExpiry: l.trailer.registrationExpiry, inspectionExpiry: l.trailer.inspectionExpiry } : null,
      // The verdict only matters for a draft nobody has been sent (BELOW_COST_UNASSIGNED): no need to price anything else.
      verdict: l.status === "draft" && profile ? (evaluateTlLoad(l, profile, l.vehicle)?.finalDecision ?? null) : null,
      stops: l.stops.map((s) => ({ timeWindowEarliest: s.timeWindowEarliest, timeWindowLatest: s.timeWindowLatest, referenceNumbers: s.referenceNumbers })),
      scheduledDate: l.scheduledDate,
      linkFlag: linkFlagByLoad.get(l.id) ?? closed.get(l.id)?.flag ?? null,
      relayFrom: relayFromByLoad.get(l.id) ?? null,
      assignment: a ? { status: a.status, dispatchedAt: a.dispatchedAt, driver: { id: a.driver.id, name: a.driver.name, licenseNeed: licenseNeedOf(a.driver.licenseNeed, fleetNeed), cdlExpiry: a.driver.cdlExpiry, medicalCardExpiry: a.driver.medicalCardExpiry, coiExpiresAt: a.driver.coiExpiresAt, vetStatus: a.driver.vetStatus, vetAuthorityActive: a.driver.vetAuthorityActive } } : null
    });
  }
  for (const [id, c] of closed) {
    if (seen.has(id)) continue;
    seen.add(id);
    input.push({ id, loadNumber: c.loadNumber, status: c.status, paymentStatus: null, invoiceNumber: null, invoicedAt: null, payTermsDays: null, verdict: null, stops: [], assignment: null, linkFlag: c.flag });
  }
  for (const l of outOwed) {
    if (seen.has(l.id)) continue;
    seen.add(l.id);
    input.push({ id: l.id, loadNumber: l.loadNumber, status: l.status, paymentStatus: l.paymentStatus, invoiceNumber: l.invoiceNumber, invoicedAt: l.invoicedAt, payTermsDays: l.payTermsDays, detentionUnbilled: 0, hasTruck: true, verdict: null, stops: [], assignment: null });
  }
  const alerts = deriveAlerts(input, now, alertThresholds(t));
  // A read that hit its cap may have left older loads out: the Alerts screen says so instead of looking complete.
  const capped = scope === "all" && (delivered.length >= DELIVERED_CAP || uninvoiced.length >= DELIVERED_CAP);
  return { alerts, byLoad: alertsByLoad(alerts), counts: countAlerts(alerts), capped, cap: DELIVERED_CAP };
}
