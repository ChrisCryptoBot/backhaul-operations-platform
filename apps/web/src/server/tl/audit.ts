import { Prisma, type PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/db";
import { AUDIT_GROUPS, DRIVER_MONEY_ACTIONS, PAY_TRAIL_ACTIONS, driverEventWithoutPay, summaryWithoutPay, type AuditAction, type AuditSnapshot } from "@/lib/audit-diff";
import { auditRange } from "@/lib/audit-range";
import { DESK_ACTOR, currentActor } from "./identity";
import { noticesForAudit } from "./notice-write";
import { currentWorkspaceId } from "./workspace";
import { termList, type Terminals } from "@/lib/scope";
import { terminalSetSql } from "./terminal-sql";

/**
 * The audit trail. `recordAudit` is called from inside the same transaction as the change it describes, so an event
 * exists exactly when its change does. Events are never edited or deleted by the desk.
 */
export type AuditDb = PrismaClient | Prisma.TransactionClient;

export type AuditInput = {
  entity: "assignment" | "load" | "invoice" | "intake" | "settings" | "fleet" | "settlement" | "customer" | "trailer" | "partner";
  /** The record the event is about (a trailer's id), so its history is found by id. */
  entityId?: string | null;
  action: AuditAction;
  summary: string;
  loadId?: string | null;
  loadNumber?: string | null;
  reason?: string | null;
  before?: AuditSnapshot | null;
  after?: AuditSnapshot | null;
  at?: Date;
  workspaceId?: string;
  /** Who did it; the signed-in person by default ("Dispatcher" with sign-in off). */
  actor?: string;
};

export { DESK_ACTOR };
/** Who did what a driver's phone sent. The desk takes the answer in while someone's page happens to be open: that person did not do it, so it is never their name (Alerts review M12). */
export const PHONE_ACTOR = "Driver's phone";

export async function recordAudit(i: AuditInput, db: AuditDb = prisma) {
  const event = await db.auditEvent.create({
    data: {
      workspaceId: i.workspaceId ?? currentWorkspaceId(),
      loadId: i.loadId ?? null,
      loadNumber: i.loadNumber ?? null,
      entity: i.entity,
      entityId: i.entityId ?? null,
      action: i.action,
      summary: i.summary,
      reason: i.reason?.trim() ? i.reason.trim() : null,
      before: i.before ? (i.before as Prisma.InputJsonObject) : undefined,
      after: i.after ? (i.after as Prisma.InputJsonObject) : undefined,
      actor: i.actor ?? currentActor(),
      createdAt: i.at
    }
  });
  // Whatever people are told about (lib/notify-catalog.ts) is written with it, so nothing recorded goes unsaid.
  await noticesForAudit([i], workspaceOf, db);
  return event;
}

const workspaceOf = (i: AuditInput) => i.workspaceId ?? currentWorkspaceId();

/** Many entries in one statement, each the same as `recordAudit` would write: for a change to hundreds of records at once (Schedules plan 2.3, one week for 500 drivers). */
export async function recordAudits(list: AuditInput[], db: AuditDb = prisma): Promise<number> {
  if (list.length === 0) return 0;
  const actor = currentActor();
  const out = await db.auditEvent.createMany({
    data: list.map((i) => ({
      workspaceId: i.workspaceId ?? currentWorkspaceId(),
      loadId: i.loadId ?? null,
      loadNumber: i.loadNumber ?? null,
      entity: i.entity,
      entityId: i.entityId ?? null,
      action: i.action,
      summary: i.summary,
      reason: i.reason?.trim() ? i.reason.trim() : null,
      before: i.before ? (i.before as Prisma.InputJsonObject) : undefined,
      after: i.after ? (i.after as Prisma.InputJsonObject) : undefined,
      actor: i.actor ?? actor,
      createdAt: i.at
    }))
  });
  await noticesForAudit(list, workspaceOf, db);
  return out.count;
}

export type AuditRow = {
  id: string;
  loadId: string | null;
  loadNumber: string | null;
  entity: string;
  action: string;
  summary: string;
  reason: string | null;
  before: AuditSnapshot | null;
  after: AuditSnapshot | null;
  actor: string;
  createdAt: Date;
};

const snap = (v: Prisma.JsonValue | null): AuditSnapshot | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as AuditSnapshot) : null);

function toRow(e: { id: string; loadId: string | null; loadNumber: string | null; entity: string; action: string; summary: string; reason: string | null; before: Prisma.JsonValue | null; after: Prisma.JsonValue | null; actor: string; createdAt: Date }): AuditRow {
  return { ...e, before: snap(e.before), after: snap(e.after) };
}

export type AuditFilter = { q?: string; group?: string; from?: string; to?: string; page?: number; pageSize?: number };

/**
 * Newest first, with the filters the audit page offers (search, area, From and To day). `total` counts the matches, not just this page.
 *
 * `terminals` narrows it to the terminals in view: an event on a load follows the load (its truck or driver, or not placed yet), an event on a truck, driver or trailer follows that unit's terminal, and an
 * event about neither (settings, the team, regions, customers, partners) is shown only to someone who can see every terminal (`unlimited`), since it names things outside any one terminal.
 */
export async function listAudit(f: AuditFilter = {}, workspaceId = currentWorkspaceId(), terminals: Terminals = null, unlimited = true) {
  const pageSize = f.pageSize ?? 50;
  const page = f.page && f.page > 0 ? f.page : 1;
  const group = AUDIT_GROUPS.find((g) => g.key === f.group);
  const q = f.q?.trim();
  const range = auditRange(f.from, f.to);
  const list = termList(terminals);
  if (list != null) return listAuditIn(list, unlimited, { group: group?.actions, q, range, page, pageSize }, workspaceId);
  const where: Prisma.AuditEventWhereInput = {
    workspaceId,
    ...(group ? { action: { in: group.actions } } : {}),
    ...(range.gte || range.lt ? { createdAt: range } : {}),
    ...(q
      ? {
          OR: [
            { loadNumber: { contains: q, mode: "insensitive" } },
            { summary: { contains: q, mode: "insensitive" } },
            { reason: { contains: q, mode: "insensitive" } }
          ]
        }
      : {})
  };
  const [rows, total, all] = await Promise.all([
    prisma.auditEvent.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * pageSize, take: pageSize }),
    prisma.auditEvent.count({ where }),
    prisma.auditEvent.count({ where: { workspaceId } })
  ]);
  return { rows: rows.map(toRow), total, all, page, pageSize };
}

/** The history of one record (a trailer), newest first, found by its id. */
export async function listEntityAudit(entityId: string, limit = 25, workspaceId = currentWorkspaceId()): Promise<AuditRow[]> {
  const rows = await prisma.auditEvent.findMany({ where: { entityId, workspaceId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit });
  return rows.map(toRow);
}

/**
 * A customer record's history, newest first (Customers m4): found by its id, so a rename keeps its events and "Sample Freight" never shows "Sample Freight Co"'s. Events written
 * before customer events carried an id are matched by the name they began with ("<name> added", "<name>: changed").
 */
export async function listCustomerAudit(id: string, name: string, limit = 8, workspaceId = currentWorkspaceId()): Promise<AuditRow[]> {
  const actions = AUDIT_GROUPS.find((g) => g.key === "customers")!.actions;
  const rows = await prisma.auditEvent.findMany({
    where: {
      workspaceId,
      OR: [
        { entityId: id },
        { entityId: null, action: { in: actions }, OR: [{ summary: { startsWith: `${name}:`, mode: "insensitive" } }, { summary: { startsWith: `${name} added`, mode: "insensitive" } }] }
      ]
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit
  });
  return rows.map(toRow);
}

/** A name as a regular expression that matches only itself. */
const regexEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A driver's history, newest first (Drivers plan 3.3): the events that carry their id, and those written before driver events carried one (entity id empty, no load) whose summary
 * begins with their exact name followed by ":", "'s" or a space and a lower-case word, so "Alex" never shows "Alex Rivera"'s. `seesPay` false (no billing_details): the money events
 * are left out in the query, so the limit counts what is shown, and the rest read without pay (lib/audit-diff.ts driverEventWithoutPay).
 */
export async function listDriverAudit(driverId: string, name: string, opts: { seesPay: boolean; limit?: number }, workspaceId = currentWorkspaceId()): Promise<AuditRow[]> {
  const limit = opts.limit ?? 8;
  const legacy = `^${regexEscape(name)}(:|'s| [a-z])`;
  const legacyActions = [...new Set([...AUDIT_GROUPS.find((g) => g.key === "fleet")!.actions, ...DRIVER_MONEY_ACTIONS, "carrier_vetted"])];
  const hidden = opts.seesPay ? [] : [...DRIVER_MONEY_ACTIONS];
  const rows = await prisma.$queryRaw<Array<{ id: string; loadId: string | null; loadNumber: string | null; entity: string; action: string; summary: string; reason: string | null; before: Prisma.JsonValue | null; after: Prisma.JsonValue | null; actor: string; createdAt: Date }>>`
    select e.id, e.load_id as "loadId", e.load_number as "loadNumber", e.entity, e.action, e.summary, e.reason, e.before, e.after, e.actor, e.created_at as "createdAt"
    from audit_events e
    where e.workspace_id = ${workspaceId}
      and (e.entity_id = ${driverId} or (e.entity_id is null and e.load_id is null and e.action = any(${legacyActions}::text[]) and e.summary ~ ${legacy}))
      and not (e.action = any(${hidden}::text[]))
    order by e.created_at desc, e.id desc
    limit ${opts.seesPay ? limit : limit * 2}`;
  const shown = opts.seesPay ? rows : rows.flatMap((e) => driverEventWithoutPay(e) ?? []);
  return shown.slice(0, limit).map(toRow);
}

/** What a truck's own history is made of (Trucks plan 3.2). */
const TRUCK_ACTIONS = ["truck_added", "truck_changed", "truck_archived", "truck_restored", "cost_profile_changed"];

/**
 * A truck's history, newest first (Trucks plan 3.2): the events that carry its id, the ELD import that made it (one summary row that lists the ids it added, Q7), and those written before
 * truck events carried an id (entity id empty, no load) whose summary begins with its exact name followed by ":" or a space and a lower-case word, so "Unit 1" never shows "Unit 10"'s.
 * `seesCost` false (Q2 = C: neither dispatch nor billing_details): a cost-profile event is shown as one, with no figures and no before and after.
 */
export async function listTruckAudit(vehicleId: string, name: string, opts: { seesCost: boolean; limit?: number }, workspaceId = currentWorkspaceId()): Promise<AuditRow[]> {
  const limit = opts.limit ?? 8;
  const legacy = `^${regexEscape(name)}(:| [a-z])`;
  const madeBy = `%(${vehicleId})%`;
  const rows = await prisma.$queryRaw<Array<{ id: string; loadId: string | null; loadNumber: string | null; entity: string; action: string; summary: string; reason: string | null; before: Prisma.JsonValue | null; after: Prisma.JsonValue | null; actor: string; createdAt: Date }>>`
    select e.id, e.load_id as "loadId", e.load_number as "loadNumber", e.entity, e.action, e.summary, e.reason, e.before, e.after, e.actor, e.created_at as "createdAt"
    from audit_events e
    where e.workspace_id = ${workspaceId}
      and (
        e.entity_id = ${vehicleId}
        or (e.entity_id is null and e.load_id is null and e.action = any(${TRUCK_ACTIONS}::text[]) and e.summary ~ ${legacy})
        or (e.entity_id is null and e.action = 'eld_fleet_imported' and e.after::text like ${madeBy})
      )
    order by e.created_at desc, e.id desc
    limit ${limit}`;
  return rows.map((e) => (opts.seesCost || e.action !== "cost_profile_changed" ? toRow(e) : { ...toRow(e), summary: costEventWithoutFigures(e.summary, name), before: null, after: null }));
}

/** A cost-profile event read by someone who may not see a truck's money: what happened, not the figures. */
export const costEventWithoutFigures = (summary: string, name: string): string => (/: fuel card /.test(summary) ? summary : `${name}: cost profile changed`);

/** A trailer's history, newest first: the events carrying its id plus the CSV import summary row that added it (`(id)`). */
export async function listTrailerAudit(trailerId: string, limit = 25, workspaceId = currentWorkspaceId()): Promise<AuditRow[]> {
  const madeBy = `%(${trailerId})%`;
  const rows = await prisma.$queryRaw<Array<{ id: string; loadId: string | null; loadNumber: string | null; entity: string; action: string; summary: string; reason: string | null; before: Prisma.JsonValue | null; after: Prisma.JsonValue | null; actor: string; createdAt: Date }>>`
    select e.id, e.load_id as "loadId", e.load_number as "loadNumber", e.entity, e.action, e.summary, e.reason, e.before, e.after, e.actor, e.created_at as "createdAt"
    from audit_events e
    where e.workspace_id = ${workspaceId}
      and (
        e.entity_id = ${trailerId}
        or (e.entity_id is null and e.action = 'import_completed' and e.after::text like ${madeBy})
      )
    order by e.created_at desc, e.id desc
    limit ${limit}`;
  return rows.map(toRow);
}

/** The activity feed on a load. */
/** `seesPay` false: the pay is taken out of the events that name it, and their before/after are left off (lib/audit-diff.ts summaryWithoutPay). */
export async function listLoadAudit(loadId: string, limit = 25, workspaceId = currentWorkspaceId(), opts: { seesPay?: boolean } = {}): Promise<AuditRow[]> {
  const rows = await prisma.auditEvent.findMany({ where: { loadId, workspaceId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit });
  if (opts.seesPay !== false) return rows.map(toRow);
  return rows.map((e) => (PAY_TRAIL_ACTIONS.includes(e.action) ? { ...toRow(e), summary: summaryWithoutPay(e), before: null, after: null } : toRow(e)));
}

/** The same list for some terminals only, read in SQL (an event has no terminal of its own: it is found through its load or its unit). */
async function listAuditIn(list: string[], unlimited: boolean, f: { group?: string[]; q?: string; range: { gte?: Date; lt?: Date }; page: number; pageSize: number }, workspaceId: string) {
  /** The ids of the trucks, drivers and trailers: those of the terminals in view, or every one (to tell an event about a unit from one about something else). */
  const units = (narrow: boolean) => Prisma.sql`select v.id from vehicles v where v.workspace_id = ${workspaceId}${narrow ? Prisma.sql` and v.terminal = any(${list})` : Prisma.empty}
    union all select d.id from drivers d where d.workspace_id = ${workspaceId}${narrow ? Prisma.sql` and d.terminal = any(${list})` : Prisma.empty}
    union all select t.id from trailers t where t.workspace_id = ${workspaceId}${narrow ? Prisma.sql` and t.terminal = any(${list})` : Prisma.empty}`;
  const here = Prisma.sql`(
    (e.load_id is not null and e.load_id in (select l.id from loads l where l.workspace_id = ${workspaceId}${terminalSetSql(list, workspaceId)}))
    or (e.entity_id is not null and e.entity_id in (${units(true)}))
    ${unlimited ? Prisma.sql`or (e.load_id is null and (e.entity_id is null or e.entity_id not in (${units(false)})))` : Prisma.empty}
  )`;
  const base = [Prisma.sql`e.workspace_id = ${workspaceId}`, here];
  const conds = [...base];
  if (f.group) conds.push(Prisma.sql`e.action = any(${f.group})`);
  if (f.range.gte) conds.push(Prisma.sql`e.created_at >= ${f.range.gte}`);
  if (f.range.lt) conds.push(Prisma.sql`e.created_at < ${f.range.lt}`);
  if (f.q) {
    const like = `%${f.q.replace(/[\%_]/g, (c) => `\${c}`)}%`;
    conds.push(Prisma.sql`(e.load_number ilike ${like} or e.summary ilike ${like} or e.reason ilike ${like})`);
  }
  const where = Prisma.join(conds, " and ");
  const [rows, total, all] = await Promise.all([
    prisma.$queryRaw<Array<{ id: string; loadId: string | null; loadNumber: string | null; entity: string; action: string; summary: string; reason: string | null; before: Prisma.JsonValue | null; after: Prisma.JsonValue | null; actor: string; createdAt: Date }>>`
      select e.id, e.load_id as "loadId", e.load_number as "loadNumber", e.entity, e.action, e.summary, e.reason, e.before, e.after, e.actor, e.created_at as "createdAt"
      from audit_events e where ${where} order by e.created_at desc offset ${(f.page - 1) * f.pageSize} limit ${f.pageSize}`,
    prisma.$queryRaw<Array<{ n: number }>>`select count(*)::int as n from audit_events e where ${where}`,
    prisma.$queryRaw<Array<{ n: number }>>`select count(*)::int as n from audit_events e where ${Prisma.join(base, " and ")}`
  ]);
  return { rows: rows.map(toRow), total: total[0]?.n ?? 0, all: all[0]?.n ?? 0, page: f.page, pageSize: f.pageSize };
}
