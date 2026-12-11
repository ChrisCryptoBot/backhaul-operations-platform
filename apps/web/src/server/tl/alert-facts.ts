import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { DUE_SOON_DAYS, REFUSED_DAYS, WAITING_MINUTES, type FleetFacts } from "@/lib/alerts";
import { claimClock, isDecided, type ClaimStatus } from "@/lib/claims";
import { licenseNeedOf } from "@/lib/clearance";
import { daysUntil, iftaDueDate, quarterOf } from "@/lib/ifta-return";
import { termList, terminalIs, type Terminals } from "@/lib/scope";
import { failedMessageCount, linkStall } from "@/server/bridge/health";
import { escrowToReturn } from "./deductions";
import { fleetLicenseNeed } from "./license-need";
import { shiftFlagsFor, type FlaggableLoad } from "./shifts";
import { pastFreeTimeWhere } from "./trailers";
import { toCentralLocal } from "@/lib/zoned";

/**
 * What the Phase 5 alerts read (Alerts review, module 14), apart from what the open loads already carry. Two halves:
 *  - about loads: the off-duty day under a booked load, the claim dates, and the last thing heard from a load on the road;
 *  - about drivers, trailers and the fleet: inside the terminals in view, and the fleet-wide facts (the driver link, the fuel-tax return) only with every terminal in view.
 * Every read is one query or a small fixed number, whatever the fleet's size.
 */

const OPEN_LOAD = ["draft", "accepted", "in_progress", "scheduled", "dispatched"];
const HOLDING = ["dispatched", "accepted", "in_progress"];
const DAY = 86_400_000;

// ── About loads ───────────────────────────────────────────────────────────────────────────────

export type ClaimDue = { number: string; due: Date; what: "acknowledge" | "decide" | "letter" };

/**
 * The next date on each undecided claim, by load (any state of load: claims come mostly after delivery). The soonest of acknowledging (while still open), deciding, and the next status letter.
 * `loadWhere` keeps it to the loads in view.
 */
export async function claimDates(workspaceId: string, now: Date, loadWhere: Prisma.LoadWhereInput): Promise<Map<string, { loadNumber: string | null; status: string; paymentStatus: string | null; claims: ClaimDue[] }>> {
  const rows = await prisma.loadClaim.findMany({
    where: { workspaceId, removedAt: null, load: loadWhere },
    select: { loadId: true, claimNumber: true, status: true, ackBy: true, decideBy: true, statusAdvisedAt: true, load: { select: { loadNumber: true, status: true, paymentStatus: true } } },
    take: 2_000
  });
  const out = new Map<string, { loadNumber: string | null; status: string; paymentStatus: string | null; claims: ClaimDue[] }>();
  for (const r of rows) {
    const st = r.status as ClaimStatus;
    if (isDecided(st)) continue;
    const c = claimClock({ status: st, ackBy: r.ackBy, decideBy: r.decideBy, statusAdvisedAt: r.statusAdvisedAt }, now);
    // A letter is owed only after the decide date has passed, so the decide date speaks first and the letters after it.
    const next: ClaimDue | null = c.ackDue ? { number: r.claimNumber, due: c.ackDue, what: "acknowledge" } : c.letterDue && c.decideDue && c.decideDue.getTime() < now.getTime() ? { number: r.claimNumber, due: c.letterDue, what: "letter" } : c.decideDue ? { number: r.claimNumber, due: c.decideDue, what: "decide" } : null;
    if (!next) continue;
    const had = out.get(r.loadId) ?? { loadNumber: r.load.loadNumber, status: r.load.status, paymentStatus: r.load.paymentStatus, claims: [] };
    had.claims.push(next);
    out.set(r.loadId, had);
  }
  return out;
}

/** The off-duty days under open loads (Schedules Q5 = A), by load: the words that say which stop. */
export async function offDutyOf(loads: FlaggableLoad[], now: Date, workspaceId: string): Promise<Map<string, string>> {
  const flags = await shiftFlagsFor(loads, now.getTime(), workspaceId);
  return new Map([...flags].map(([id, f]) => [id, f.words]));
}

/**
 * The newest thing heard from each load on the road: a check call on it or its truck, the truck's location, a stop reached, the trip starting or a leg ending, a message from its driver. One
 * query. A load nothing is known about is left out (nothing to count from).
 */
export async function heardOf(workspaceId: string, loadIds: string[]): Promise<Map<string, Date>> {
  if (loadIds.length === 0) return new Map();
  const rows = await prisma.$queryRaw<Array<{ id: string; at: Date | null }>>`
    select l.id, greatest(
      (select max(c.at) from check_calls c where c.workspace_id = ${workspaceId} and (c.load_id = l.id or (l.vehicle_id is not null and c.vehicle_id = l.vehicle_id))),
      (select max(p.at) from vehicle_pings p where l.vehicle_id is not null and p.vehicle_id = l.vehicle_id),
      (select max(s.arrived_at) from stops s where s.load_id = l.id),
      (select greatest(max(t.started_at), max(t.ended_at)) from trip_segments t where t.load_id = l.id),
      (select max(m.sent_at) from messages m join threads th on th.id = m.thread_id where m.direction = 'in' and th.workspace_id = ${workspaceId} and th.driver_id = a.driver_id)
    ) as at
    from loads l left join assignments a on a.load_id = l.id
    where l.workspace_id = ${workspaceId} and l.id = any(${loadIds}::text[])`;
  return new Map(rows.filter((r) => r.at != null).map((r) => [r.id, r.at!]));
}

// ── About drivers, trailers and the fleet ─────────────────────────────────────────────────────

const inView = (t: Terminals) => ({ AND: [terminalIs(t)] });

/** `deep`: the Alerts screen and the signals sync read the pay and tax facts too; the header does not need them (none is a block). */
export async function fleetFacts(i: { workspaceId: string; now: Date; terminal: Terminals; clearanceDays: number; freeHours: number; tz: string; deep: boolean }): Promise<FleetFacts> {
  const { workspaceId, now, terminal } = i;
  const whole = termList(terminal) == null;
  const soon = new Date(now.getTime() + i.clearanceDays * DAY);
  const [idle, trailers, waiting, refused, link, ifta, escrow, fleetNeed] = await Promise.all([
    // In service, with a paper that has lapsed or soon will, and no open load: a lapsed card on a driver with a load is DRIVER_CLEARANCE, on the load.
    prisma.driver.findMany({
      where: {
        workspaceId,
        active: true,
        ...inView(terminal),
        OR: [{ cdlExpiry: { lte: soon } }, { medicalCardExpiry: { lte: soon } }, { coiExpiresAt: { lte: soon } }],
        assignments: { none: { status: { in: HOLDING }, load: { deletedAt: null, status: { in: OPEN_LOAD } } } }
      },
      select: { id: true, name: true, licenseNeed: true, cdlExpiry: true, medicalCardExpiry: true, coiExpiresAt: true },
      orderBy: { name: "asc" },
      take: 500
    }),
    // A waived dwell has been dealt with.
    prisma.trailer.findMany({ where: { workspaceId, ...pastFreeTimeWhere(now, i.freeHours), dwellWaived: false, ...inView(terminal) }, select: { id: true, number: true, unhookedAt: true, location: true }, orderBy: { unhookedAt: "asc" }, take: 500 }),
    // The oldest message nobody on the desk has read or answered, by driver (a reply sent after it is an answer, even before anyone at the desk counts as having read it: messages review M8).
    prisma.$queryRaw<Array<{ driverId: string; name: string; since: Date }>>`
      select th.driver_id as "driverId", d.name, min(m.sent_at) as since
      from messages m join threads th on th.id = m.thread_id join drivers d on d.id = th.driver_id
      where th.workspace_id = ${workspaceId} and m.direction = 'in' and m.read_at is null and m.sent_at <= ${new Date(now.getTime() - WAITING_MINUTES * 60_000)}
        and not exists (select 1 from messages o where o.thread_id = m.thread_id and o.direction = 'out' and o.sent_at > m.sent_at)
        ${termList(terminal) == null ? Prisma.empty : Prisma.sql`and lower(d.terminal) = any(${termList(terminal)!.map((x) => x.toLowerCase())}::text[])`}
      group by th.driver_id, d.name order by since limit 500`,
    refusedPhones(workspaceId, now, terminal),
    whole ? Promise.all([linkStall(workspaceId, now), failedMessageCount(workspaceId)]).then(([s, failed]) => ({ stalledMinutes: s?.minutes ?? null, failed })) : null,
    whole && i.deep ? iftaDue(workspaceId, now, i.tz) : null,
    i.deep ? escrowToReturn(workspaceId, now, terminal) : [],
    fleetLicenseNeed(workspaceId)
  ]);
  return {
    idleDrivers: idle.map((d) => ({ ...d, licenseNeed: licenseNeedOf(d.licenseNeed, fleetNeed) })),
    trailersPastFree: trailers.flatMap((x) => (x.unhookedAt ? [{ id: x.id, number: x.number, unhookedAt: x.unhookedAt, location: x.location }] : [])),
    freeHours: i.freeHours,
    waiting,
    refused,
    link,
    ifta,
    escrow: escrow.filter((e) => e.heldCents > 0 && e.back.daysLeft != null && e.back.dueBy != null && e.back.daysLeft <= DUE_SOON_DAYS).map((e) => ({ driverId: e.driverId, name: e.driverName, dueBy: e.back.dueBy!, daysLeft: e.back.daysLeft! }))
  };
}

/** The newest refused phone for each driver in the last few days (server/bridge/links.ts writes it), unless their phone was connected after it. */
async function refusedPhones(workspaceId: string, now: Date, terminal: Terminals): Promise<NonNullable<FleetFacts["refused"]>> {
  const flags = await prisma.auditEvent.findMany({
    where: { workspaceId, action: "driver_link_flag", entity: "fleet", entityId: { not: null }, createdAt: { gte: new Date(now.getTime() - REFUSED_DAYS * DAY) } },
    orderBy: { createdAt: "desc" },
    distinct: ["entityId"],
    select: { entityId: true, summary: true, createdAt: true }
  });
  if (flags.length === 0) return [];
  const ids = flags.map((f) => f.entityId!);
  const [linked, drivers] = await Promise.all([
    prisma.auditEvent.groupBy({ by: ["entityId"], where: { workspaceId, action: "driver_linked", entityId: { in: ids } }, _max: { createdAt: true } }),
    prisma.driver.findMany({ where: { workspaceId, id: { in: ids }, ...inView(terminal) }, select: { id: true, name: true } })
  ]);
  const since = new Map(linked.map((l) => [l.entityId!, l._max.createdAt?.getTime() ?? 0]));
  const name = new Map(drivers.map((d) => [d.id, d.name]));
  return flags.filter((f) => name.has(f.entityId!) && (since.get(f.entityId!) ?? 0) < f.createdAt.getTime()).map((f) => ({ driverId: f.entityId!, name: name.get(f.entityId!)!, why: f.summary, at: f.createdAt }));
}

/** Last quarter's return when it is due within the window (or past) and not filed, for a fleet that tracks IFTA miles that quarter. */
async function iftaDue(workspaceId: string, now: Date, tz: string): Promise<FleetFacts["ifta"]> {
  const [y, q] = quarterOf(now, tz).split("-Q").map((x) => parseInt(x, 10)) as [number, number];
  const last = q === 1 ? `${y - 1}-Q4` : `${y}-Q${q - 1}`;
  const due = iftaDueDate(last);
  if (!due) return null;
  const today = toCentralLocal(now.getTime(), tz).slice(0, 10);
  const daysLeft = daysUntil(due, today);
  if (daysLeft > DUE_SOON_DAYS) return null;
  const [filed, tracked] = await Promise.all([prisma.iftaReturn.findFirst({ where: { workspaceId, quarter: last }, select: { id: true } }), prisma.iftaMileage.findFirst({ where: { workspaceId, quarter: last }, select: { id: true } })]);
  return filed || !tracked ? null : { quarter: last, dueDate: due, daysLeft };
}

export const HOLDING_ASSIGNMENT = HOLDING;
