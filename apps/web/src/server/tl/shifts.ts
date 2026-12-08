import { createHash } from "node:crypto";
import { terminalFilter, terminalIs, type Terminals } from "@/lib/scope";
import { prisma } from "@/lib/db";
import { Prisma } from "@prisma/client";
import { addDaysKey, blockHours, blocksOnDay, checkLoad, checkShift, conflictsIfChanged, dateKeyOf, flagWords, hhmm, parseWeek, realDateKey, restCautions, shiftStarting, shiftText, weekdayOf, type BookedLoad, type DriverSchedule, type ShiftConflict, type TimeOff, type Week } from "@/lib/shifts";
import { pageCount } from "@/lib/paging";
import { recordAudit, recordAudits } from "./audit";
import { currentActor } from "./identity";
import { allowedFor } from "./scope";
import { currentWorkspaceId } from "./workspace";
import { workspaceTimezone } from "./zone";

/**
 * Shifts on the server: who has a schedule, saving one, time off, and what a change would do to freight already booked. Shifts are on the carrier's clock (the workspace's zone). A schedule that
 * would put a booked load outside the shift is not saved the first time: the people it would surprise are listed and the manager chooses (`force`). Never a rule, only a warning.
 *
 * Schedules plan Phase 1: every write reaches only drivers inside the person's terminals (a load is inside them when its driver is, server/tl/terminal-sql.ts, so the conflicts it lists are too),
 * takes the drivers' rows for the length of the write, checks the schedule is still the one the person opened (`version`: its updated time, or "none" when unset; time off moves it too), and
 * decides the conflicts on what it is about to change, in the same transaction.
 */
const OPEN_LOAD = ["draft", "accepted", "in_progress"];
const OPEN_ASSIGNMENT = ["draft", "dispatched", "accepted", "in_progress"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** How far back time off may be written (Chris, Q2: for the record, up to 30 days), and the longest stretch one entry covers. */
export const TIME_OFF_BACK_DAYS = 30;
export const TIME_OFF_MAX_DAYS = 31;
/** The version of a driver with no schedule. */
export const NO_SCHEDULE = "none";

type Db = Prisma.TransactionClient | typeof prisma;

/** A schedule as stored: the week and its exceptions, and the version a save must still match. */
export type StoredSchedule = DriverSchedule & { version: string };

const exOf = (e: { dateKey: string; kind: string; startMinute: number | null; endMinute: number | null; note: string | null }): TimeOff => ({ dateKey: e.dateKey, kind: e.kind === "shift" ? "shift" : "off", start: e.startMinute, end: e.endMinute, note: e.note });

/** The schedules of these drivers (all of the workspace's when none are named), with the time off that falls from `fromKey` on (a day before it, for a night shift's tail). A driver with no row or a broken row is absent: not set. */
export async function loadSchedules(workspaceId: string, driverIds: string[] | null, fromKey: string, toKey: string | null = null, db: Db = prisma): Promise<Map<string, StoredSchedule>> {
  const scope = driverIds ? { driverId: { in: driverIds } } : {};
  const [rows, exs] = await Promise.all([
    db.driverSchedule.findMany({ where: { workspaceId, ...scope }, select: { driverId: true, week: true, updatedAt: true } }),
    db.driverShiftException.findMany({ where: { workspaceId, ...scope, dateKey: { gte: addDaysKey(fromKey, -1), ...(toKey ? { lte: addDaysKey(toKey, 1) } : {}) } }, orderBy: { dateKey: "asc" } })
  ]);
  const out = new Map<string, StoredSchedule>();
  for (const r of rows) {
    const week = parseWeek(r.week);
    if (week) out.set(r.driverId, { week, exceptions: [], version: r.updatedAt.toISOString() });
  }
  for (const e of exs) out.get(e.driverId)?.exceptions.push(exOf(e));
  return out;
}

/** A load as a page has already read it: its stops and who holds it. */
export type FlaggableLoad = { id: string; stops: Array<{ stopRole: string | null; stopType: string; timeWindowEarliest: Date | null; timeWindowLatest: Date | null }>; assignment: { driverId: string; status: string } | null };

/**
 * The loads whose driver is off duty on a day the load works, for the Dispatch queue (Schedules plan Phase 3, Q5 = A: a sick call on a live load reaches dispatch). It takes the open loads the page
 * already read, inside the person's terminals, and reads only their drivers' schedules (two statements). A driver with no schedule is never flagged.
 */
export async function shiftFlagsFor(loads: FlaggableLoad[], now = Date.now(), workspaceId = currentWorkspaceId()): Promise<Map<string, { words: string }>> {
  const held = loads.filter((l) => l.assignment && OPEN_ASSIGNMENT.includes(l.assignment.status));
  const out = new Map<string, { words: string }>();
  if (held.length === 0) return out;
  const tz = await workspaceTimezone(workspaceId);
  const sched = await loadSchedules(workspaceId, [...new Set(held.map((l) => l.assignment!.driverId))], dateKeyOf(now, tz));
  for (const l of held) {
    // Only the stops still to come: a stop already made on a day that is now off is history, not something dispatch can act on.
    const coming = l.stops.filter((s) => ((s.timeWindowLatest ?? s.timeWindowEarliest)?.getTime() ?? 0) >= now);
    const f = checkLoad(sched.get(l.assignment!.driverId) ?? null, coming.map((s) => ({ role: s.stopRole ?? s.stopType, earliest: s.timeWindowEarliest, latest: s.timeWindowLatest })), tz);
    if (f?.flag === "off_duty") out.set(l.id, { words: flagWords(f, tz) });
  }
  return out;
}

/** A driver's open loads with their stops: what a schedule change could put outside the shift. */
export async function bookedLoadsOf(driverIds: string[], workspaceId: string, db: Db = prisma): Promise<Map<string, BookedLoad[]>> {
  const out = new Map<string, BookedLoad[]>();
  if (driverIds.length === 0) return out;
  const rows = await db.assignment.findMany({
    where: { driverId: { in: driverIds }, status: { in: OPEN_ASSIGNMENT }, load: { workspaceId, deletedAt: null, status: { in: OPEN_LOAD } } },
    select: { driverId: true, status: true, load: { select: { id: true, loadNumber: true, stops: { select: { stopRole: true, stopType: true, timeWindowEarliest: true, timeWindowLatest: true } } } } }
  });
  for (const r of rows) {
    const list = out.get(r.driverId) ?? [];
    list.push({ loadId: r.load.id, loadNumber: r.load.loadNumber, status: r.status, stops: r.load.stops.map((s) => ({ role: s.stopRole ?? s.stopType, earliest: s.timeWindowEarliest, latest: s.timeWindowLatest })) });
    out.set(r.driverId, list);
  }
  return out;
}

/** A load is live once the driver has been sent it: dispatched, accepted or on the road. A conflict on a live load needs a reason to save anyway; a draft does not (Schedules plan Phase 3). */
const LIVE_ASSIGNMENT = ["dispatched", "accepted", "in_progress"];
const STATUS_WORDS: Record<string, string> = { dispatched: "dispatched", accepted: "accepted by the driver", in_progress: "on the road" };
export type ConflictView = { driverId: string; driverName: string; loads: Array<{ loadId: string; loadNumber: string | null; status: string | null; live: boolean }>; text: string };
/** What a change replaced, kept so it can be put back (Undo): each driver's earlier week (null: they had none), and for a clear the coming time off it took with it. */
export type ScheduleUndo = Array<{ driverId: string; week: Week | null; exceptions?: TimeOff[] }>;
export type ShiftResult = { ok: true; versions: Record<string, string>; undo?: ScheduleUndo } | { ok: false; error: string; stale?: true } | { ok: false; conflicts: ConflictView[]; /** Saved anyway over a live load without a reason. */ needReason?: true };

/** What every write takes besides its own input. `allowed` stands in for the request's terminal limit in tests; `version` (one driver) or `versions` (several) is what the person opened. */
export type ShiftWriteOpts = { force?: boolean; now?: Date; by?: string | null; allowed?: Terminals; version?: string | null; versions?: Record<string, string>; /** Why it is saved anyway: required when a conflicting load is live, kept on the audit entry. */ reason?: string | null };

/** "Casey Brooks has 1 load assigned on Friday (DM-40009). Setting to Off Duty will create a shift conflict for dispatch." */
function conflictText(name: string, list: ShiftConflict[], tz: string): string {
  const days = [...new Set(list.map((c) => DAY_NAMES[weekdayOf(dateKeyOf(c.flag.at, tz))]!))];
  const nums = list.map((c) => c.loadNumber ?? "a load").join(", ");
  const allOff = list.every((c) => c.flag.flag === "off_duty");
  const n = list.length;
  const live = list.filter((c) => c.status && LIVE_ASSIGNMENT.includes(c.status)).map((c) => `${c.loadNumber ?? "A load"} is ${STATUS_WORDS[c.status!]}`);
  return `${name} has ${n} ${n === 1 ? "load" : "loads"} assigned ${days.length === 1 ? `on ${days[0]}` : `on ${days.slice(0, -1).join(", ")} and ${days[days.length - 1]}`} (${nums}). ${allOff ? "Setting to Off Duty" : "That change"} will create a shift conflict for dispatch.${live.length > 0 ? ` ${live.join("; ")}.` : ""}`;
}

/** The booked loads each change would newly put outside the shift. `before` is read from `fromKey` on, the same window the caller built `next` from, so an exception in between is on both sides. */
async function previewConflicts(drivers: Array<{ id: string; name: string }>, next: Map<string, DriverSchedule | null>, workspaceId: string, tz: string, db: Db, fromKey: string, before?: Map<string, StoredSchedule>): Promise<ConflictView[]> {
  const ids = drivers.map((d) => d.id);
  const [was, booked] = await Promise.all([before ? Promise.resolve(before) : loadSchedules(workspaceId, ids, fromKey, null, db), bookedLoadsOf(ids, workspaceId, db)]);
  const out: ConflictView[] = [];
  for (const d of drivers) {
    const found = conflictsIfChanged(was.get(d.id) ?? null, next.get(d.id) ?? null, booked.get(d.id) ?? [], tz);
    if (found.length > 0) out.push({ driverId: d.id, driverName: d.name, loads: found.map((c) => ({ loadId: c.loadId, loadNumber: c.loadNumber, status: c.status ?? null, live: c.status != null && LIVE_ASSIGNMENT.includes(c.status) })), text: conflictText(d.name, found, tz) });
  }
  return out;
}

/** The load numbers a saved-anyway change leaves outside the shift, for the audit entry ("Conflicting loads: DM-40009"). */
const conflictNumbers = (list: ConflictView[]): string | null => (list.length === 0 ? null : list.flatMap((c) => c.loads.map((l) => l.loadNumber ?? "a load")).join(", "));

/** Whether a write with these conflicts stops: always without `force`; with it, only when a load is live and no reason (three letters or more) was given. Null: go ahead. */
function heldBy(conflicts: ConflictView[], opts: ShiftWriteOpts): ShiftResult | null {
  if (conflicts.length === 0) return null;
  if (!opts.force) return { ok: false, conflicts };
  if (conflicts.some((c) => c.loads.some((l) => l.live)) && (opts.reason?.trim().length ?? 0) < 3) return { ok: false, conflicts, needReason: true };
  return null;
}
/** The reason kept on the audit entry, when the change was saved over a conflict. */
const reasonOf = (conflicts: ConflictView[], opts: ShiftWriteOpts) => (conflicts.length > 0 && opts.reason?.trim() ? opts.reason.trim().slice(0, 300) : null);

const weekView = (w: Week | null): Record<string, string | null> => Object.fromEntries(SHORT.map((d, i) => [d, w ? (w[i] ? shiftText(w[i]!) : "Off") : "Not set"]));

/** Whether typed shifts are sane, with the first problem in words. */
export function checkWeek(week: unknown): { ok: true; week: Week; cautions: string[] } | { ok: false; error: string } {
  const w = parseWeek(week);
  if (!w) return { ok: false, error: "A week is seven days, each a shift (a start and an end that differ) or a day off." };
  const cautions: string[] = [];
  w.forEach((s, i) => {
    if (!s) return;
    const c = checkShift(s.start, s.end);
    if (c.ok && c.caution) cautions.push(`${DAY_NAMES[i]}: ${c.caution}`);
  });
  // Rest between shifts and overlaps (Schedules plan 4.3): cautions, never a refusal.
  cautions.push(...restCautions(w));
  return { ok: true, week: w, cautions };
}

// ── The write's guard: the rows, the reach and the version ──────────────────────────────────────────

/** Take these drivers' rows for the rest of the transaction, in one order, so two writes to the same drivers wait for each other instead of crossing (Drivers plan 4.1). */
async function lockDrivers(tx: Prisma.TransactionClient, ids: string[], workspaceId: string): Promise<void> {
  const sorted = [...new Set(ids)].sort();
  if (sorted.length === 0) return;
  await tx.$queryRaw`select id from drivers where workspace_id = ${workspaceId} and id in (${Prisma.join(sorted)}) order by id for update`;
}

const outOfService = (names: string[]) => `${names.length === 1 ? `${names[0]} is` : `${names.join(", ")} are`} out of service; schedules are for active drivers.`;

const staleText = (names: string[]) =>
  names.length === 1 ? `Someone changed ${names[0]}'s shifts since you opened them. Close and open again to see theirs.` : `Someone changed the shifts of ${names.length} of these drivers (${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""}) since you looked. Look again.`;

/** The version each driver's schedule has now, read under the lock: its updated time, or "none". */
async function versionsNow(tx: Prisma.TransactionClient, ids: string[], workspaceId: string): Promise<Map<string, string>> {
  const rows = await tx.driverSchedule.findMany({ where: { workspaceId, driverId: { in: ids } }, select: { driverId: true, updatedAt: true } });
  const out = new Map(ids.map((id) => [id, NO_SCHEDULE]));
  for (const r of rows) out.set(r.driverId, r.updatedAt.toISOString());
  return out;
}

/** The refusal when a driver's schedule moved since the person opened it, or null. Only the versions the caller sent are checked (a script or a test sends none). */
async function staleCheck(tx: Prisma.TransactionClient, drivers: Array<{ id: string; name: string }>, opts: ShiftWriteOpts, workspaceId: string): Promise<string | null> {
  const expected: Record<string, string> = { ...(opts.versions ?? {}) };
  if (opts.version != null && drivers.length === 1) expected[drivers[0]!.id] = opts.version;
  const asked = drivers.filter((d) => expected[d.id] != null);
  if (asked.length === 0) return null;
  const now = await versionsNow(
    tx,
    asked.map((d) => d.id),
    workspaceId
  );
  const moved = asked.filter((d) => now.get(d.id) !== expected[d.id]);
  return moved.length === 0 ? null : staleText(moved.map((d) => d.name));
}

/** The drivers a write may touch: these ids in this workspace and inside the person's terminals. Null when one of them is not (it does not exist for this person). */
async function driversInReach(tx: Prisma.TransactionClient, ids: string[], workspaceId: string, allowed: Terminals): Promise<Array<{ id: string; name: string; active: boolean }> | null> {
  const drivers = await tx.driver.findMany({ where: { id: { in: ids }, workspaceId, ...terminalIs(allowed) }, select: { id: true, name: true, active: true }, orderBy: { name: "asc" } });
  return drivers.length === ids.length ? drivers : null;
}

/** Every day from `from` to `to`, both included. */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let k = from; k <= to && out.length <= TIME_OFF_MAX_DAYS; k = addDaysKey(k, 1)) out.push(k);
  return out;
}

const minKey = (a: string, b: string) => (a < b ? a : b);

// ── Weekly templates ─────────────────────────────────────────────────────────────────────────────

/** Save one driver's weekly template. */
export async function saveSchedule(driverId: string, weekInput: unknown, opts: ShiftWriteOpts = {}, workspaceId = currentWorkspaceId()): Promise<ShiftResult> {
  return applyScheduleTo({ ids: [driverId] }, weekInput, { ...opts, versions: opts.version != null ? { [driverId]: opts.version } : opts.versions }, workspaceId);
}

/** The same weekly template for several drivers at once ("every weekday 06:00 to 18:00 for these twenty"). Their own time off and one-day changes are kept. */
export async function applySchedule(driverIds: string[], weekInput: unknown, opts: ShiftWriteOpts = {}, workspaceId = currentWorkspaceId()): Promise<ShiftResult> {
  return applyScheduleTo({ ids: driverIds }, weekInput, opts, workspaceId);
}

/**
 * Who a roster change is for: the drivers ticked on the page (by id, each with the version it showed), or every active driver that matches the screen's search and terminal ("Tick all N that
 * match", Schedules plan 2.3), resolved here inside the person's terminals and never from a list the browser holds.
 */
export type RosterTarget = { ids: string[] } | { match: { q?: string; terminal?: Terminals } };

/** The drivers the roster shows for a search and a terminal: active, by name. Shared by the list and "every driver that matches", so the two are always the same drivers. */
function rosterWhere(workspaceId: string, q: string, terminal: Terminals | undefined): Prisma.DriverWhereInput {
  return {
    workspaceId,
    active: true,
    ...(terminal != null ? { terminal: terminalFilter(terminal) } : {}),
    ...(q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { code: { contains: q, mode: "insensitive" } }] } : {})
  };
}

/** A fingerprint of who matched and the version each had: the confirm shows a count and the names it replaces, and the write goes ahead only if the same drivers are still in the same state. */
export function rosterToken(versions: Map<string, string>): string {
  const lines = [...versions.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, v]) => `${id}:${v}`);
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 32);
}

const TOKEN_MOVED = "The drivers that match changed since you looked (a schedule was saved, or a driver was added, moved or taken out of service). Look again.";

/** The target's drivers inside the person's terminals, their rows taken for the transaction. An error in words when the target is empty or names someone out of reach. */
async function targetDrivers(tx: Prisma.TransactionClient, target: RosterTarget, workspaceId: string, allowed: Terminals): Promise<{ drivers: Array<{ id: string; name: string; active: boolean }> } | { error: string }> {
  if ("ids" in target) {
    const ids = [...new Set(target.ids)];
    if (ids.length === 0) return { error: "Pick at least one driver." };
    await lockDrivers(tx, ids, workspaceId);
    const drivers = await driversInReach(tx, ids, workspaceId, allowed);
    return drivers ? { drivers } : { error: "One of those drivers is not on this desk." };
  }
  const where: Prisma.DriverWhereInput = { AND: [rosterWhere(workspaceId, target.match.q?.trim() ?? "", target.match.terminal), terminalIs(allowed)] };
  const found = await tx.driver.findMany({ where, select: { id: true } });
  if (found.length === 0) return { error: "No driver matches." };
  await lockDrivers(
    tx,
    found.map((f) => f.id),
    workspaceId
  );
  // Read again under the lock: a driver moved or taken out of service while waiting is not changed (and the token below then refuses).
  const drivers = await tx.driver.findMany({ where: { AND: [where, { id: { in: found.map((f) => f.id) } }] }, select: { id: true, name: true, active: true }, orderBy: { name: "asc" } });
  return drivers.length === 0 ? { error: "No driver matches." } : { drivers };
}

/** The ids of every driver that matches, inside the person's terminals (for "Set home terminal" on all that match; setDriversHome fences them again). */
export async function rosterMatchIds(match: { q?: string; terminal?: Terminals }, opts: { allowed?: Terminals } = {}, workspaceId = currentWorkspaceId()): Promise<string[]> {
  const allowed = await allowedFor(workspaceId, opts.allowed);
  const rows = await prisma.driver.findMany({ where: { AND: [rosterWhere(workspaceId, match.q?.trim() ?? "", match.terminal), terminalIs(allowed)] }, select: { id: true } });
  return rows.map((r) => r.id);
}

export type SchedulePreview = { ok: true; count: number; replaced: string[]; replacedCount: number; unset: number; token: string } | { ok: false; error: string };

/** What applying this week to the target would do, before anything is written: how many drivers, whose different week it replaces (first 20 named), how many have none yet, and the token. */
export async function previewSchedule(target: RosterTarget, weekInput: unknown, opts: { allowed?: Terminals } = {}, workspaceId = currentWorkspaceId()): Promise<SchedulePreview> {
  const checked = checkWeek(weekInput);
  if (!checked.ok) return checked;
  const allowed = await allowedFor(workspaceId, opts.allowed);
  return prisma.$transaction(async (tx): Promise<SchedulePreview> => {
    const t = await targetDrivers(tx, target, workspaceId, allowed);
    if ("error" in t) return { ok: false, error: t.error };
    const away = t.drivers.filter((d) => !d.active);
    if (away.length > 0) return { ok: false, error: outOfService(away.map((d) => d.name)) };
    const ids = t.drivers.map((d) => d.id);
    const rows = await tx.driverSchedule.findMany({ where: { workspaceId, driverId: { in: ids } }, select: { driverId: true, week: true, updatedAt: true } });
    const byId = new Map(rows.map((r) => [r.driverId, r]));
    const wanted = JSON.stringify(checked.week);
    const replaced = t.drivers.filter((d) => byId.has(d.id) && JSON.stringify(parseWeek(byId.get(d.id)!.week)) !== wanted).map((d) => d.name);
    const versions = new Map(ids.map((id) => [id, byId.get(id)?.updatedAt.toISOString() ?? NO_SCHEDULE]));
    return { ok: true, count: ids.length, replaced: replaced.slice(0, 20), replacedCount: replaced.length, unset: ids.length - rows.length, token: rosterToken(versions) };
  });
}

/**
 * One week for every driver of the target, in one transaction with their rows taken: refused if any is out of reach or out of service, if a version the person opened moved, or (for a match)
 * if the token no longer fits. Written in batches (one update, one insert, one audit statement), so 500 drivers is a handful of statements. Returns what it replaced, for Undo.
 */
export async function applyScheduleTo(target: RosterTarget, weekInput: unknown, opts: ShiftWriteOpts & { token?: string | null } = {}, workspaceId = currentWorkspaceId()): Promise<ShiftResult> {
  const checked = checkWeek(weekInput);
  if (!checked.ok) return checked;
  const [allowed, tz] = await Promise.all([allowedFor(workspaceId, opts.allowed), workspaceTimezone(workspaceId)]);
  const now = opts.now ?? new Date();
  const by = opts.by ?? currentActor();
  const today = dateKeyOf(now.getTime(), tz);
  return prisma.$transaction(
    async (tx): Promise<ShiftResult> => {
      const t = await targetDrivers(tx, target, workspaceId, allowed);
      if ("error" in t) return { ok: false, error: t.error };
      const drivers = t.drivers;
      const ids = drivers.map((d) => d.id);
      const away = drivers.filter((d) => !d.active);
      if (away.length > 0) return { ok: false, error: outOfService(away.map((d) => d.name)) };
      if (opts.token != null && rosterToken(await versionsNow(tx, ids, workspaceId)) !== opts.token) return { ok: false, error: TOKEN_MOVED, stale: true };
      const stale = await staleCheck(tx, drivers, opts, workspaceId);
      if (stale) return { ok: false, error: stale, stale: true };
      const existing = await loadSchedules(workspaceId, ids, today, null, tx);
      const next = new Map<string, DriverSchedule | null>(drivers.map((d) => [d.id, { week: checked.week, exceptions: existing.get(d.id)?.exceptions ?? [] }]));
      // Checked every time: without `force` a conflict stops the save and is shown; with it the save goes ahead and the audit entry names the loads it left outside the shift.
      const conflicts = await previewConflicts(drivers, next, workspaceId, tz, tx, today, existing);
      const hold = heldBy(conflicts, opts);
      if (hold) return hold;
      const rows = await tx.driverSchedule.findMany({ where: { workspaceId, driverId: { in: ids } }, select: { driverId: true, week: true } });
      const had = new Map(rows.map((r) => [r.driverId, parseWeek(r.week)]));
      const week = checked.week as unknown as Prisma.InputJsonValue;
      if (rows.length > 0) await tx.driverSchedule.updateMany({ where: { workspaceId, driverId: { in: rows.map((r) => r.driverId) } }, data: { week, setBy: by, updatedAt: now } });
      const fresh = ids.filter((id) => !had.has(id));
      if (fresh.length > 0) await tx.driverSchedule.createMany({ data: fresh.map((driverId) => ({ workspaceId, driverId, week, setBy: by, updatedAt: now })) });
      await recordAudits(
        drivers.map((d) => {
          const mine = conflictNumbers(conflicts.filter((c) => c.driverId === d.id));
          return { entity: "fleet", entityId: d.id, action: "schedule_changed", reason: mine ? reasonOf(conflicts, opts) : null, summary: `${d.name}: shift schedule set${mine ? `, saved with a conflict (${mine})` : ""}`, before: weekView(had.get(d.id) ?? null), after: { ...weekView(checked.week), ...(mine ? { "Conflicting loads": mine } : {}) }, at: now, workspaceId };
        }),
        tx
      );
      return { ok: true, versions: Object.fromEntries(ids.map((id) => [id, now.toISOString()])), undo: ids.map((driverId) => ({ driverId, week: had.get(driverId) ?? null })) };
    },
    { timeout: 30_000 }
  );
}

export type RestoreResult = { ok: true; restored: number; skipped: string[]; versions: Record<string, string> } | { ok: false; error: string };

/**
 * Undo: put each driver's earlier week back (or take the schedule away when they had none), with any coming time off a clear took. Only where the schedule is still what the change left
 * (`versions`, what it answered); a driver changed since, or now out of the person's reach, is left alone and named.
 */
export async function restoreSchedules(items: ScheduleUndo, versions: Record<string, string>, opts: { now?: Date; by?: string | null; allowed?: Terminals } = {}, workspaceId = currentWorkspaceId()): Promise<RestoreResult> {
  const list = items.filter((i) => typeof i?.driverId === "string").slice(0, 2_000);
  if (list.length === 0) return { ok: false, error: "Nothing to put back." };
  const allowed = await allowedFor(workspaceId, opts.allowed);
  const now = opts.now ?? new Date();
  const by = opts.by ?? currentActor();
  return prisma.$transaction(
    async (tx): Promise<RestoreResult> => {
      const ids = [...new Set(list.map((i) => i.driverId))];
      await lockDrivers(tx, ids, workspaceId);
      const reach = await tx.driver.findMany({ where: { id: { in: ids }, workspaceId, ...terminalIs(allowed) }, select: { id: true, name: true } });
      const names = new Map(reach.map((d) => [d.id, d.name]));
      const cur = await versionsNow(tx, ids, workspaceId);
      const skipped: string[] = [];
      const done: Array<{ id: string; name: string; week: Week | null; exceptions: TimeOff[] }> = [];
      const out: Record<string, string> = {};
      const seen = new Set<string>();
      for (const item of list) {
        const name = names.get(item.driverId);
        if (!name || seen.has(item.driverId)) continue; // out of reach: not even named; a driver named twice is put back once
        seen.add(item.driverId);
        const week = item.week == null ? null : parseWeek(item.week);
        if (cur.get(item.driverId) !== versions[item.driverId] || (item.week != null && !week)) {
          skipped.push(name);
          continue;
        }
        const back = (Array.isArray(item.exceptions) ? item.exceptions : []).filter((e) => realDateKey(e?.dateKey) && (e.kind === "off" || (e.kind === "shift" && e.start != null && e.end != null && checkShift(e.start, e.end).ok)));
        done.push({ id: item.driverId, name, week, exceptions: back });
        out[item.driverId] = week ? now.toISOString() : NO_SCHEDULE;
      }
      // In batches, as the apply was: the drivers who had none lose the row in one statement; the rest get their week back by one update per distinct week, and one insert for rows a clear took.
      const gone = done.filter((d) => !d.week).map((d) => d.id);
      if (gone.length > 0) await tx.driverSchedule.deleteMany({ where: { workspaceId, driverId: { in: gone } } });
      const kept = done.filter((d) => d.week);
      if (kept.length > 0) {
        const there = new Set((await tx.driverSchedule.findMany({ where: { workspaceId, driverId: { in: kept.map((d) => d.id) } }, select: { driverId: true } })).map((r) => r.driverId));
        const byWeek = new Map<string, string[]>();
        for (const d of kept.filter((k) => there.has(k.id))) byWeek.set(JSON.stringify(d.week), [...(byWeek.get(JSON.stringify(d.week)) ?? []), d.id]);
        for (const [w, idsOf] of byWeek) await tx.driverSchedule.updateMany({ where: { workspaceId, driverId: { in: idsOf } }, data: { week: JSON.parse(w) as Prisma.InputJsonValue, setBy: by, updatedAt: now } });
        const fresh = kept.filter((k) => !there.has(k.id));
        if (fresh.length > 0) await tx.driverSchedule.createMany({ data: fresh.map((d) => ({ workspaceId, driverId: d.id, week: d.week as unknown as Prisma.InputJsonValue, setBy: by, updatedAt: now })) });
      }
      const exceptions = done.flatMap((d) => d.exceptions.map((e) => ({ workspaceId, driverId: d.id, dateKey: e.dateKey, kind: e.kind, startMinute: e.kind === "shift" ? e.start : null, endMinute: e.kind === "shift" ? e.end : null, note: e.note?.slice(0, 120) ?? null })));
      if (exceptions.length > 0) await tx.driverShiftException.createMany({ data: exceptions, skipDuplicates: true });
      await recordAudits(
        done.map((d) => ({ entity: "fleet", entityId: d.id, action: "schedule_changed", summary: `${d.name}: shift schedule put back (undo)`, before: null, after: weekView(d.week), at: now, workspaceId })),
        tx
      );
      return { ok: true, restored: done.length, skipped, versions: out };
    },
    { timeout: 30_000 }
  );
}

/**
 * Take a driver's schedule away: back to not set (never flagged, not counted as supply). The time off and one-day changes still to come go with it, since they were changes to a schedule
 * that no longer exists (Chris, Q1); the past ones stay as the record.
 */
export async function clearSchedule(driverId: string, opts: ShiftWriteOpts = {}, workspaceId = currentWorkspaceId()): Promise<ShiftResult> {
  const [allowed, tz] = await Promise.all([allowedFor(workspaceId, opts.allowed), workspaceTimezone(workspaceId)]);
  const now = opts.now ?? new Date();
  const today = dateKeyOf(now.getTime(), tz);
  return prisma.$transaction(async (tx): Promise<ShiftResult> => {
    await lockDrivers(tx, [driverId], workspaceId);
    const d = (await driversInReach(tx, [driverId], workspaceId, allowed))?.[0];
    if (!d) return { ok: false, error: "That driver does not exist." };
    const stale = await staleCheck(tx, [d], opts, workspaceId);
    if (stale) return { ok: false, error: stale, stale: true };
    const was = await tx.driverSchedule.findUnique({ where: { driverId } });
    if (!was) return { ok: true, versions: { [driverId]: NO_SCHEDULE } };
    const takenWith = await tx.driverShiftException.findMany({ where: { workspaceId, driverId, dateKey: { gte: today } }, orderBy: { dateKey: "asc" } });
    const coming = await tx.driverShiftException.deleteMany({ where: { id: { in: takenWith.map((e) => e.id) } } });
    await tx.driverSchedule.deleteMany({ where: { driverId, workspaceId } });
    await recordAudit(
      {
        entity: "fleet",
        entityId: driverId,
        action: "schedule_changed",
        summary: `${d.name}: shift schedule cleared${coming.count > 0 ? `, with ${coming.count} coming ${coming.count === 1 ? "day" : "days"} of time off or changes` : ""}`,
        before: weekView(parseWeek(was.week)),
        after: weekView(null),
        at: now,
        workspaceId
      },
      tx
    );
    return { ok: true, versions: { [driverId]: NO_SCHEDULE }, undo: [{ driverId, week: parseWeek(was.week), exceptions: takenWith.map(exOf) }] };
  });
}

// ── Time off and one-day changes ─────────────────────────────────────────────────────────────────

/** One stretch of dates that differs from the template: time off (`off`) or another shift (`shift`). `from`/`to` (both included); `dateKey` alone is one day. Setting a date again replaces it. */
export type TimeOffInput = { dateKey?: string; from?: string; to?: string; kind: string; start?: number | null; end?: number | null; note?: string | null };

/** "2027-04-16", or "2027-04-14 to 2027-04-20 (7 days)". */
const spanText = (keys: string[]) => (keys.length === 1 ? keys[0]! : `${keys[0]} to ${keys[keys.length - 1]} (${keys.length} days)`);

/** The dates of a request, checked: real days, the first first, at most 31, and none further back than 30 days (`back` = false for a removal, which may tidy anything). */
function rangeOf(input: { dateKey?: string; from?: string; to?: string }, today: string, back: boolean): { ok: true; keys: string[] } | { ok: false; error: string } {
  const from = input.from ?? input.dateKey;
  const to = input.to ?? from;
  if (!realDateKey(from) || !realDateKey(to)) return { ok: false, error: "Pick a real date." };
  if (to < from || daysBetween(from, to).length > TIME_OFF_MAX_DAYS) return { ok: false, error: `Pick a range of up to ${TIME_OFF_MAX_DAYS} days, the first day first.` };
  if (back && from < addDaysKey(today, -TIME_OFF_BACK_DAYS)) return { ok: false, error: `Time off can be recorded up to ${TIME_OFF_BACK_DAYS} days back.` };
  return { ok: true, keys: daysBetween(from, to) };
}

export async function saveTimeOff(driverId: string, input: TimeOffInput, opts: ShiftWriteOpts = {}, workspaceId = currentWorkspaceId()): Promise<ShiftResult> {
  if (input.kind !== "off" && input.kind !== "shift") return { ok: false, error: "Time off or a different shift." };
  let start: number | null = null;
  let end: number | null = null;
  if (input.kind === "shift") {
    if (input.start == null || input.end == null) return { ok: false, error: "A different shift needs a start and an end." };
    const c = checkShift(input.start, input.end);
    if (!c.ok) return { ok: false, error: c.error };
    start = input.start;
    end = input.end;
  }
  const note = input.note?.trim() ? input.note.trim().slice(0, 120) : null;
  const [allowed, tz] = await Promise.all([allowedFor(workspaceId, opts.allowed), workspaceTimezone(workspaceId)]);
  const now = opts.now ?? new Date();
  const by = opts.by ?? currentActor();
  const today = dateKeyOf(now.getTime(), tz);
  const range = rangeOf(input, today, true);
  if (!range.ok) return range;
  const keys = range.keys;
  const kind = input.kind;
  return prisma.$transaction(
    async (tx): Promise<ShiftResult> => {
      await lockDrivers(tx, [driverId], workspaceId);
      const d = (await driversInReach(tx, [driverId], workspaceId, allowed))?.[0];
      if (!d) return { ok: false, error: "That driver does not exist." };
      if (!d.active) return { ok: false, error: outOfService([d.name]) };
      const stale = await staleCheck(tx, [d], opts, workspaceId);
      if (stale) return { ok: false, error: stale, stale: true };
      // The window starts at today or the first date, whichever is earlier, on both sides of the comparison: an exception between today and these dates is then in the old schedule and the new.
      const fromKey = minKey(today, keys[0]!);
      const loaded = await loadSchedules(workspaceId, [driverId], fromKey, null, tx);
      const cur = loaded.get(driverId) ?? null;
      if (!cur) return { ok: false, error: "Set this driver's weekly shifts first; time off is a change to them." };
      const next: DriverSchedule = { week: cur.week, exceptions: [...cur.exceptions.filter((e) => !keys.includes(e.dateKey)), ...keys.map((k) => ({ dateKey: k, kind: kind as "off" | "shift", start, end, note }))] };
      const conflicts = await previewConflicts([d], new Map([[driverId, next]]), workspaceId, tz, tx, fromKey, loaded);
      const hold = heldBy(conflicts, opts);
      if (hold) return hold;
      const mine = conflictNumbers(conflicts);
      await tx.driverShiftException.deleteMany({ where: { workspaceId, driverId, dateKey: { in: keys } } });
      await tx.driverShiftException.createMany({ data: keys.map((dateKey) => ({ workspaceId, driverId, dateKey, kind, startMinute: start, endMinute: end, note })) });
      // Time off is a change to the schedule: it moves the version, so a week saved from an older opening is refused.
      await tx.driverSchedule.updateMany({ where: { workspaceId, driverId }, data: { setBy: by, updatedAt: now } });
      await recordAudit(
        {
          entity: "fleet",
          entityId: driverId,
          action: "time_off_added",
          reason: reasonOf(conflicts, opts),
          summary: `${d.name}: ${kind === "off" ? "off duty" : "different shift"} on ${spanText(keys)}${mine ? `, saved with a conflict (${mine})` : ""}`,
          before: null,
          after: { Date: spanText(keys), Kind: kind === "off" ? "Off duty" : "Different shift", Shift: kind === "shift" ? shiftText({ start: start!, end: end! }) : null, Note: note, ...(mine ? { "Conflicting loads": mine } : {}) },
          at: now,
          workspaceId
        },
        tx
      );
      return { ok: true, versions: { [driverId]: now.toISOString() } };
    },
    { timeout: 15_000 }
  );
}

/** Which dates a removal takes back: one day, or one grouped stretch (only the days in it that are still what the group showed: the same kind, times and note). */
export type TimeOffRemoval = string | { from: string; to: string; kind?: string; start?: number | null; end?: number | null; note?: string | null };

const sameNote = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").trim() === (b ?? "").trim();

/** Put dates back to the template. */
export async function removeTimeOff(driverId: string, which: TimeOffRemoval, opts: ShiftWriteOpts = {}, workspaceId = currentWorkspaceId()): Promise<ShiftResult> {
  const group = typeof which === "string" ? { from: which, to: which } : which;
  const [allowed, tz] = await Promise.all([allowedFor(workspaceId, opts.allowed), workspaceTimezone(workspaceId)]);
  const now = opts.now ?? new Date();
  const by = opts.by ?? currentActor();
  const today = dateKeyOf(now.getTime(), tz);
  const range = rangeOf(group, today, false);
  if (!range.ok) return range;
  return prisma.$transaction(
    async (tx): Promise<ShiftResult> => {
      await lockDrivers(tx, [driverId], workspaceId);
      const d = (await driversInReach(tx, [driverId], workspaceId, allowed))?.[0];
      if (!d) return { ok: false, error: "That driver does not exist." };
      const stale = await staleCheck(tx, [d], opts, workspaceId);
      if (stale) return { ok: false, error: stale, stale: true };
      const found = await tx.driverShiftException.findMany({ where: { workspaceId, driverId, dateKey: { in: range.keys } }, orderBy: { dateKey: "asc" } });
      const rows = typeof which === "string" ? found : found.filter((r) => (group.kind == null || r.kind === group.kind) && (group.kind !== "shift" || (r.startMinute === (group.start ?? null) && r.endMinute === (group.end ?? null))) && sameNote(r.note, group.note));
      if (rows.length === 0) return { ok: true, versions: Object.fromEntries((await versionsNow(tx, [driverId], workspaceId)).entries()) };
      const keys = rows.map((r) => r.dateKey);
      const fromKey = minKey(today, keys[0]!);
      const loaded = await loadSchedules(workspaceId, [driverId], fromKey, null, tx);
      const cur = loaded.get(driverId) ?? null;
      let mine: string | null = null;
      let why: string | null = null;
      if (cur) {
        const next: DriverSchedule = { week: cur.week, exceptions: cur.exceptions.filter((e) => !keys.includes(e.dateKey)) };
        const conflicts = await previewConflicts([d], new Map([[driverId, next]]), workspaceId, tz, tx, fromKey, loaded);
        const hold = heldBy(conflicts, opts);
      if (hold) return hold;
        mine = conflictNumbers(conflicts);
        why = reasonOf(conflicts, opts);
      }
      await tx.driverShiftException.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
      // updateMany: a driver whose schedule was cleared can still have old exceptions tidied, with no row to move.
      await tx.driverSchedule.updateMany({ where: { workspaceId, driverId }, data: { setBy: by, updatedAt: now } });
      const first = rows[0]!;
      await recordAudit(
        {
          entity: "fleet",
          entityId: driverId,
          action: "time_off_removed",
          reason: why,
          summary: `${d.name}: ${spanText(keys)} back to the weekly shift${mine ? `, saved with a conflict (${mine})` : ""}`,
          before: { Date: spanText(keys), Kind: first.kind === "off" ? "Off duty" : "Different shift" },
          after: mine ? { "Conflicting loads": mine } : null,
          at: now,
          workspaceId
        },
        tx
      );
      return { ok: true, versions: { [driverId]: cur ? now.toISOString() : NO_SCHEDULE } };
    },
    { timeout: 15_000 }
  );
}

// ── The roster ─────────────────────────────────────────────────────────────────────────────────

/** One day of a driver's dated week, as the Planner reads it (blocksOnDay): not set; off (with an exception's note); or the stretches of work touching that day, the night before's tail included. */
export type DayCell =
  | { kind: "unset" }
  | { kind: "off"; note: string | null; changed: boolean }
  | { kind: "on"; parts: Array<{ text: string; title: string; tail: boolean; changed: boolean; note: string | null }> };

export type ScheduleRow = { driverId: string; name: string; code: string | null; terminal: string | null; schedule: StoredSchedule | null; timeOff: TimeOff[]; version: string; cells: DayCell[] };

const DATE_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The Sunday a week starts on, for any day in it. */
export const weekStartOf = (key: string): string => addDaysKey(key, -weekdayOf(key));

/** What a driver's schedule says about one day of the carrier's clock (Schedules plan 2.2): the same blocks the Planner draws, so the two screens agree. */
export function dayCell(schedule: DriverSchedule | null, key: string, tz: string): DayCell {
  if (!schedule) return { kind: "unset" };
  const blocks = blocksOnDay(schedule, key, tz);
  if (blocks.length === 0) {
    const own = shiftStarting(schedule, key);
    return { kind: "off", note: own.kind === "off" ? own.note : null, changed: schedule.exceptions.some((e) => e.dateKey === key) };
  }
  return {
    kind: "on",
    parts: blocks.map((b) => {
      const own = shiftStarting(schedule, b.anchor);
      const changed = own.kind === "on" && own.exception;
      const text = b.tail ? `until ${hhmm(b.endMs, tz)}` : `${hhmm(b.startMs, tz)}–${hhmm(b.endMs, tz)}`;
      const night = b.tail ? ` (${DAY_NAMES[weekdayOf(b.anchor)]} night)` : "";
      return { text, title: `${blockHours(b)} h${night}${changed ? ", a one-day change" : ""}${b.note ? `: ${b.note}` : ""}`, tail: b.tail, changed, note: b.note };
    })
  };
}

type RosterDriver = { id: string; name: string; code: string | null; terminal: string | null };

/** The roster rows of these drivers for the dated days `keys`: one read of their schedules, from the earlier of today and the first day, so a past week shows what it had. */
async function rowsOf(drivers: RosterDriver[], workspaceId: string, tz: string, today: string, keys: string[]): Promise<ScheduleRow[]> {
  const sched = await loadSchedules(
    workspaceId,
    drivers.map((d) => d.id),
    minKey(today, keys[0]!)
  );
  return drivers.map((d) => {
    const s = sched.get(d.id) ?? null;
    return { driverId: d.id, name: d.name, code: d.code, terminal: d.terminal, schedule: s, timeOff: (s?.exceptions ?? []).filter((e) => e.dateKey >= today), version: s?.version ?? NO_SCHEDULE, cells: keys.map((k) => dayCell(s, k, tz)) };
  });
}

/**
 * One driver's roster row by id, for the editor named in the address (?driver=, Schedules plan 4.2) when that driver is not on the page shown: only an active driver inside the person's
 * terminals; anyone else is null, as if there were no such driver.
 */
export async function scheduleRowById(driverId: string, query: { week?: string } = {}, now = Date.now(), workspaceId = currentWorkspaceId(), opts: { allowed?: Terminals } = {}): Promise<ScheduleRow | null> {
  if (typeof driverId !== "string" || driverId.length === 0 || driverId.length > 40) return null;
  const [allowed, tz] = await Promise.all([allowedFor(workspaceId, opts.allowed), workspaceTimezone(workspaceId)]);
  const d = await prisma.driver.findFirst({ where: { id: driverId, workspaceId, active: true, ...terminalIs(allowed) }, select: { id: true, name: true, code: true, terminal: true } });
  if (!d) return null;
  const today = dateKeyOf(now, tz);
  const weekStart = weekStartOf(realDateKey(query.week) ? query.week : today);
  return (await rowsOf([d], workspaceId, tz, today, Array.from({ length: 7 }, (_, i) => addDaysKey(weekStart, i))))[0] ?? null;
}

/**
 * One page of the roster for the Schedules screen: active drivers by name, each with the template, the dated week asked for (`week`, any day in it; this week by default), and the time off still
 * to come. Search matches a name or a code. The exceptions are read from the earlier of today and the week's Sunday, so a past week shows what it had.
 */
export async function listScheduleRows(query: { q?: string; page?: number; pageSize?: number; terminal?: Terminals; week?: string }, now = Date.now(), workspaceId = currentWorkspaceId()) {
  const pageSize = query.pageSize ?? 50;
  const q = query.q?.trim() ?? "";
  const where = rosterWhere(workspaceId, q, query.terminal);
  // The count of drivers with no schedule is of the same drivers the list shows (the terminal and the search), so the two always agree, as the Planner's does.
  const [total, unset, tz] = await Promise.all([prisma.driver.count({ where }), prisma.driver.count({ where: { ...where, schedule: { is: null } } }), workspaceTimezone(workspaceId)]);
  const pages = pageCount(total, pageSize);
  const page = Math.min(Math.max(1, query.page ?? 1), pages);
  const drivers = await prisma.driver.findMany({ where, orderBy: [{ name: "asc" }, { id: "asc" }], skip: (page - 1) * pageSize, take: pageSize, select: { id: true, name: true, code: true, terminal: true } });
  const today = dateKeyOf(now, tz);
  const weekStart = weekStartOf(realDateKey(query.week) ? query.week : today);
  const keys = Array.from({ length: 7 }, (_, i) => addDaysKey(weekStart, i));
  const rows = await rowsOf(drivers, workspaceId, tz, today, keys);
  const days = keys.map((key) => {
    const [, m, dd] = key.split("-").map(Number) as [number, number, number];
    return { key, label: `${SHORT[weekdayOf(key)]} ${dd}`, title: `${DAY_NAMES[weekdayOf(key)]} ${DATE_MONTHS[m - 1]} ${dd}`, today: key === today };
  });
  return { rows, total, page, pages, pageSize, unset, tz, week: { start: weekStart, prev: addDaysKey(weekStart, -7), next: addDaysKey(weekStart, 7), thisWeek: weekStartOf(today), days } };
}
