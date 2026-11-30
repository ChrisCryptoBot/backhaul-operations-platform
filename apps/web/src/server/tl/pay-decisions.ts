import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { termList, terminalFilter, type Terminals, terminalIs, termListLower } from "@/lib/scope";
import { recordAudit } from "./audit";
import { allowedFor } from "./scope";
import { currentWorkspaceId } from "./workspace";

/**
 * Pay that is decided, never made by itself (settlements plan 4.2): a TONU, a load cancelled after its driver had taken it, a closed leg of a relay that was then cancelled, and a leg with no rate or
 * no miles. Each waits, one per driver and load, with no expiry, until a person pays it (a typed line for that load on a statement that stands) or says no driver pay is owed, with why. Voiding the
 * statement, or the load being cancelled again later, puts it back.
 */
type Db = Prisma.TransactionClient | typeof prisma;

export type PayItemWhat = "tonu" | "cancelled" | "leg";
/** A leg of the item: "decide" (the load was cancelled or became a TONU), or what it lacks. One that lacks only miles can have them recorded. */
export type PayItemLeg = { id: string; label: string; endedAt: string | null; why: "decide" | "needs_rate" | "needs_miles" };
export type PayItem = { driverId: string; driverName: string; loadId: string; loadNumber: string | null; lane: string; what: PayItemWhat; at: string; legs: PayItemLeg[] };

type Raw = { driverId: string; driverName: string; loadId: string; loadNumber: string | null; origin: string | null; destination: string | null; what: string; at: Date; legId: string | null; legLabel: string | null; legAt: Date | null; why: string | null };

/** What waits to be decided, the oldest first: for one driver, or everyone in the person's terminals. */
export async function payItems(workspaceId: string, q: { driverId?: string; terminal?: Terminals } = {}, db: Db = prisma): Promise<PayItem[]> {
  const who = Prisma.sql`${q.driverId ? Prisma.sql`and d.id = ${q.driverId}` : Prisma.empty} ${q.terminal != null ? Prisma.sql`and lower(d.terminal) = any(${termListLower(q.terminal)})` : Prisma.empty}`;
  // Cleared by a decision or by a typed line for the load on a final statement of that driver's, made since the thing itself happened.
  const open = (ref: Prisma.Sql) => Prisma.sql`
    and not exists (select 1 from driver_pay_decisions x where x.driver_id = d.id and x.load_id = l.id and x.decided_at >= ${ref})
    and not exists (select 1 from settlement_lines sl join settlements s on s.id = sl.settlement_id where sl.load_id = l.id and sl.kind = 'adjustment' and s.driver_id = d.id and s.status = 'final' and s.finalized_at >= ${ref})`;
  const cols = Prisma.sql`d.id as "driverId", d.name as "driverName", l.id as "loadId", l.load_number as "loadNumber", l.origin_address as origin, l.destination_address as destination`;
  const noLeg = Prisma.sql`null::text as "legId", null::text as "legLabel", null::timestamp as "legAt", null::text as why`;
  const rows = await db.$queryRaw<Raw[]>`
    select ${cols}, 'tonu' as what, coalesce(l.cancelled_at, l.updated_at) as at, ${noLeg}
      from loads l join assignments a on a.load_id = l.id and a.status = 'completed' join drivers d on d.id = a.driver_id
      where l.workspace_id = ${workspaceId} and l.deleted_at is null and l.status = 'tonu' ${who} ${open(Prisma.sql`coalesce(l.cancelled_at, l.updated_at)`)}
    union all
    select ${cols}, 'cancelled' as what, coalesce(l.cancelled_at, c.created_at) as at, ${noLeg}
      from loads l
      join lateral (select e.driver_id, e.created_at from assignment_events e where e.load_id = l.id and e.kind = 'cancelled' order by e.created_at desc, e.id desc limit 1) c on c.driver_id is not null
      join drivers d on d.id = c.driver_id and d.workspace_id = l.workspace_id
      where l.workspace_id = ${workspaceId} and l.deleted_at is null and l.status = 'cancelled' ${who}
        and (exists (select 1 from stops s where s.load_id = l.id and s.arrived_at is not null)
          or exists (select 1 from assignment_events a where a.load_id = l.id and a.kind = 'accepted' and a.driver_id = c.driver_id
            and a.created_at > coalesce((select max(r.created_at) from assignment_events r where r.load_id = l.id and r.kind = 'reopened'), '-infinity'::timestamp)))
        ${open(Prisma.sql`coalesce(l.cancelled_at, c.created_at)`)}
    union all
    select ${cols}, 'leg' as what, coalesce(l.cancelled_at, lg.ended_at) as at, lg.id as "legId",
        case when lg.kind = 'positioning' then 'Positioning' || coalesce(' to ' || lg.to_name, '') else coalesce(lg.from_name, '?') || ' → ' || coalesce(lg.to_name, '?') end as "legLabel", lg.ended_at as "legAt",
        case when lg.kind = 'haul' and l.status in ('cancelled', 'tonu') then 'decide' when lg.pay_kind is null or lg.pay_rate is null then 'needs_rate' else 'needs_miles' end as why
      from load_legs lg join loads l on l.id = lg.load_id join drivers d on d.id = lg.driver_id
      where lg.workspace_id = ${workspaceId} and lg.status = 'closed' and lg.ended_at is not null and l.deleted_at is null and l.status <> 'quote'
        and not exists (select 1 from settlement_legs slg where slg.load_leg_id = lg.id)
        and ((lg.kind = 'haul' and l.status in ('cancelled', 'tonu'))
          or (lg.kind = 'positioning' and (lg.pay_kind is null or lg.pay_rate is null or lg.miles_driven is null))
          or (lg.kind = 'haul' and l.status = 'completed' and (lg.pay_kind is null or lg.pay_rate is null)))
        ${who} ${open(Prisma.sql`coalesce(l.cancelled_at, lg.ended_at)`)}`;
  // One item a driver and load: a TONU's own leg, or two legs of one load, are one decision.
  const out = new Map<string, PayItem>();
  const rank: Record<string, number> = { tonu: 0, cancelled: 1, leg: 2 };
  for (const r of rows) {
    const key = `${r.driverId}|${r.loadId}`;
    const it = out.get(key) ?? { driverId: r.driverId, driverName: r.driverName, loadId: r.loadId, loadNumber: r.loadNumber, lane: `${r.origin ?? "?"} → ${r.destination ?? "?"}`, what: r.what as PayItemWhat, at: r.at.toISOString(), legs: [] };
    if (rank[r.what]! < rank[it.what]!) it.what = r.what as PayItemWhat;
    if (r.legId) it.legs.push({ id: r.legId, label: r.legLabel ?? "", endedAt: r.legAt?.toISOString() ?? null, why: r.why as PayItemLeg["why"] });
    out.set(key, it);
  }
  return [...out.values()].sort((a, b) => a.at.localeCompare(b.at) || (a.loadNumber ?? "").localeCompare(b.loadNumber ?? ""));
}

export type DecideResult = { ok: true } | { ok: false; error: string };
const MIN_REASON = 3;
const MAX_REASON = 300;

const driverIn = async (workspaceId: string, driverId: string, allowed?: Terminals) => {
  const al = await allowedFor(workspaceId, allowed);
  return prisma.driver.findFirst({ where: { id: driverId, workspaceId, ...terminalIs(al) }, select: { id: true, name: true } });
};

/** "No driver pay owed" for one load, with why. Only for something that waits; audited on the load, so its own history says it was decided and by whom. */
export async function decideNoPay(driverId: string, loadId: string, reasonRaw: string, who: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<DecideResult> {
  const reason = (reasonRaw ?? "").replace(/\s+/g, " ").trim();
  if (reason.length < MIN_REASON) return { ok: false, error: "Say why no pay is owed." };
  if (reason.length > MAX_REASON) return { ok: false, error: `${MAX_REASON} characters at most.` };
  const driver = await driverIn(workspaceId, driverId, allowed);
  if (!driver) return { ok: false, error: "That driver does not exist." };
  const item = (await payItems(workspaceId, { driverId })).find((i) => i.loadId === loadId);
  if (!item) return { ok: false, error: "That is already decided, or paid. Reload the page." };
  const name = who.trim().slice(0, 120) || "The billing office";
  await prisma.$transaction(async (tx) => {
    const data = { reason, decidedBy: name, decidedAt: now };
    await tx.driverPayDecision.upsert({ where: { driverId_loadId: { driverId, loadId } }, create: { workspaceId, driverId, loadId, ...data }, update: data });
    await recordAudit({ entity: "settlement", action: "pay_decided", loadId, loadNumber: item.loadNumber, summary: `No pay owed to ${driver.name} for ${item.loadNumber ?? "a load"} (${WHAT_TEXT[item.what]}), by ${name}`, reason, before: { Pay: "To decide" }, after: { Pay: "None owed" }, at: now, workspaceId }, tx);
  });
  return { ok: true };
}

/** Take a "no pay owed" back: it waits to be decided again. */
export async function undecidePay(driverId: string, loadId: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<DecideResult> {
  const driver = await driverIn(workspaceId, driverId, allowed);
  if (!driver) return { ok: false, error: "That driver does not exist." };
  const load = await prisma.load.findFirst({ where: { id: loadId, workspaceId }, select: { loadNumber: true } });
  const done = await prisma.$transaction(async (tx) => {
    const gone = await tx.driverPayDecision.deleteMany({ where: { workspaceId, driverId, loadId } });
    if (gone.count === 0) return false;
    await recordAudit({ entity: "settlement", action: "pay_decided", loadId, loadNumber: load?.loadNumber ?? null, summary: `${driver.name}'s pay for ${load?.loadNumber ?? "a load"} is to decide again`, before: { Pay: "None owed" }, after: { Pay: "To decide" }, at: now, workspaceId }, tx);
    return true;
  });
  return done ? { ok: true } : { ok: false, error: "There is no decision to take back." };
}

export const WHAT_TEXT: Record<PayItemWhat, string> = { tonu: "TONU", cancelled: "cancelled after they took it", leg: "a relay leg" };
