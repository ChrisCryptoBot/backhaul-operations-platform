import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { NOTIFY_LEVEL_LABEL, isNotifyLevel, itemsFor, mayAct, notifyItem, requiredFloor, type NotifyLevel, type NotifyWho } from "@/lib/notify-catalog";
import {
  NOTICE_KEEP_DAYS,
  POPUP_FRESH_MS,
  URGENT_FOR_MS,
  clockOf,
  groupNotices,
  isPreset,
  kindsOn,
  levelNow,
  levelOf,
  mayChoose,
  presetOf,
  readHours,
  readLevels,
  readReach,
  withLevel,
  withPreset,
  type Hours,
  type NoticeCheck,
  type NoticeLine,
  type NoticeRow,
  type NotifyPrefs,
  type Preset,
  type Reach
} from "@/lib/notify-prefs";
import { cleanGrants, type Role } from "@/lib/roles";
import { termList, type Terminals } from "@/lib/scope";
import { clampPage } from "@/lib/signals";
import { demoUserOf } from "@/lib/demo-session";
import { personalEmailOn } from "@/server/notify/adapters/resend";
import { sandbox } from "@/server/notify/adapters/sandbox";
import { DEMO_NAME, isPlatformAdmin } from "./access";
import { authOn, currentActor, currentActorId, demoIdentity, sessionIdentity } from "./identity";
import { deskChoices } from "./notify-roles";
import { currentAllowed, loadInScope } from "./scope";
import { acknowledgeSignal } from "./signals";
import { terminalSetSql } from "./terminal-sql";
import { currentWorkspaceId } from "./workspace";
import { workspaceTimezone } from "./zone";

/**
 * What one person is told (Alerts review Phase 3). Notices are written once for the desk (./notice-write.ts); who sees each is worked out here every time it is asked: the items their role may
 * hear (lib/notify-catalog.ts) and has on, from when they turned each on, inside the terminals they are limited to, never their own doing. So a role or a terminal taken away takes its notices
 * with it on the next check.
 */
export type NoticePerson = {
  /** Their member id, or "demo:<key>" with sign-in off. */
  key: string;
  /** Their name as the audit trail writes it: how "loads I sent" is known. */
  name: string;
  /** What the audit trail knows them by: how their own doing is known. */
  actorId: string | null;
  who: NotifyWho;
  workspaceId: string;
};

/** The signed-in person, or null for someone who is not on this desk. */
export async function noticePerson(): Promise<NoticePerson | null> {
  if (!authOn()) {
    const d = demoIdentity();
    const role: Role = d?.role ?? "admin";
    const identity = { userId: "demo", workspaceId: currentWorkspaceId(), role, grants: [], name: d?.name ?? DEMO_NAME, email: d?.email ?? null };
    return { key: `demo:${d?.key ?? "admin"}`, name: currentActor(), actorId: currentActorId(), who: { role, grants: [], platform: isPlatformAdmin(identity), desk: await deskChoices(identity.workspaceId) }, workspaceId: identity.workspaceId };
  }
  const id = sessionIdentity();
  if (!id) return null;
  const m = await prisma.member.findFirst({ where: { clerkUserId: id.userId, workspaceId: id.workspaceId }, select: { id: true, role: true, grants: true, email: true } });
  if (!m) return null;
  const role = m.role as Role;
  const grants = cleanGrants(m.grants);
  return { key: m.id, name: currentActor(), actorId: id.userId, who: { role, grants, platform: isPlatformAdmin({ ...id, role, grants, email: m.email ?? id.email }), desk: await deskChoices(id.workspaceId) }, workspaceId: id.workspaceId };
}

// ── How a person is told ─────────────────────────────────────────────────────────────────────────

type StoredPrefs = { levels: Prisma.JsonValue; reach: Prisma.JsonValue | null; hours: Prisma.JsonValue | null; onlyMine: boolean; pausedUntil: Date | null; readUpTo: Date | null; createdAt: Date };
const read = (r: StoredPrefs): NotifyPrefs => ({ levels: readLevels(r.levels), reach: readReach(r.reach), hours: readHours(r.hours), onlyMine: r.onlyMine, pausedUntil: r.pausedUntil, start: r.createdAt, readUpTo: r.readUpTo });

/** A person's choices. The first time they are asked for is when the person starts: nothing from before it is ever shown to them. */
export async function notifyPrefs(p: NoticePerson, now = new Date()): Promise<NotifyPrefs> {
  const key = { workspaceId_person: { workspaceId: p.workspaceId, person: p.key } };
  const there = await prisma.personNotify.findUnique({ where: key });
  if (there) return read(there);
  await prisma.personNotify.createMany({ data: [{ workspaceId: p.workspaceId, person: p.key, createdAt: now }], skipDuplicates: true });
  return read(await prisma.personNotify.findUniqueOrThrow({ where: key }));
}

const mine = (p: NoticePerson) => ({ workspaceId_person: { workspaceId: p.workspaceId, person: p.key } });

export type NotifySaved = { ok: true } | { ok: false; error: string };

export async function saveNotifyLevel(p: NoticePerson, kind: string, level: string, now = new Date()): Promise<NotifySaved> {
  const item = notifyItem(kind);
  const prefs = await notifyPrefs(p, now);
  // Not theirs to hear is the same answer as not there.
  if (!item || levelOf(item, prefs.levels, p.who) == null) return { ok: false, error: "That notification is not yours to set." };
  if (!isNotifyLevel(level)) return { ok: false, error: "Pick Off, List, Pop-up or Urgent." };
  if (!mayChoose(item, level, p.who)) return { ok: false, error: `Your admin requires this at ${NOTIFY_LEVEL_LABEL[requiredFloor(item, p.who)!]} or louder.` };
  const one = withLevel(prefs.levels, item, level, p.who, now)[kind]!;
  // One item is written alone, so two set at once in two tabs both stand.
  await prisma.$executeRaw`update person_notify set levels = levels || ${JSON.stringify({ [kind]: one })}::jsonb, updated_at = ${now} where workspace_id = ${p.workspaceId} and person = ${p.key}`;
  return { ok: true };
}

export async function saveNotifyPreset(p: NoticePerson, preset: string, now = new Date()): Promise<NotifySaved> {
  if (!isPreset(preset)) return { ok: false, error: "Pick where to start from." };
  const prefs = await notifyPrefs(p, now);
  await prisma.personNotify.update({ where: mine(p), data: { levels: withPreset(prefs.levels, preset, p.who, now) as Prisma.InputJsonObject } });
  return { ok: true };
}

export async function saveNotifyHow(p: NoticePerson, i: { reach?: unknown; hours?: unknown; onlyMine?: unknown; summaryAt?: unknown }, now = new Date()): Promise<NotifySaved> {
  if (i.summaryAt !== undefined && i.summaryAt !== null && !(typeof i.summaryAt === "number" && Number.isInteger(i.summaryAt) && i.summaryAt >= 0 && i.summaryAt < 1440)) return { ok: false, error: "Pick an hour for the summary, or none." };
  await notifyPrefs(p, now);
  await prisma.personNotify.update({
    where: mine(p),
    data: {
      ...(i.reach !== undefined ? { reach: readReach(i.reach) as Prisma.InputJsonObject } : {}),
      ...(i.hours !== undefined ? { hours: readHours(i.hours) as Prisma.InputJsonObject } : {}),
      ...(typeof i.onlyMine === "boolean" ? { onlyMine: i.onlyMine } : {}),
      ...(i.summaryAt !== undefined ? { summaryAt: i.summaryAt as number | null } : {})
    }
  });
  return { ok: true };
}

export type PauseFor = "hour" | "tomorrow" | "off";

/** Nothing interrupts until then; it all still waits in the bell. "Tomorrow" is the hour the person starts work, or 6 AM for one who works all day. */
export async function pauseNotices(p: NoticePerson, how: PauseFor, now = new Date()): Promise<{ until: Date | null }> {
  const prefs = await notifyPrefs(p, now);
  let until: Date | null = null;
  if (how === "hour") until = new Date(now.getTime() + 3_600_000);
  else if (how === "tomorrow") {
    const from = prefs.hours.from === prefs.hours.to ? 360 : prefs.hours.from;
    const { minute } = clockOf(now, await workspaceTimezone(p.workspaceId));
    until = new Date(now.getTime() + (1440 - minute + from) * 60_000);
  }
  await prisma.personNotify.update({ where: mine(p), data: { pausedUntil: until } });
  return { until };
}

/** Where a person's own email goes on this server (Alerts review 4.4). */
export type EmailRoute = { via: "email"; address: string } | { via: "simulator" } | { via: "none"; why: string };

export type NotifySettings = { items: Array<{ key: string; group: string; label: string; level: NotifyLevel; /** The least it may be set to: their admin requires it. */ floor: NotifyLevel | null }>; preset: Preset | null; reach: Reach; hours: Hours; onlyMine: boolean; pausedUntil: number | null; timezone: string; email: EmailRoute; summaryAt: number | null };

/** Everything the Notifications settings show a person: only what is theirs to hear. */
export async function notifySettings(p: NoticePerson, now = new Date()): Promise<NotifySettings> {
  const [prefs, timezone, me, row] = await Promise.all([notifyPrefs(p, now), workspaceTimezone(p.workspaceId), storedPerson(p.workspaceId, p.key), prisma.personNotify.findUnique({ where: mine(p), select: { summaryAt: true } })]);
  const email: EmailRoute =
    me?.email && personalEmailOn(process.env)
      ? { via: "email", address: me.email }
      : sandbox.configured(process.env)
        ? { via: "simulator" }
        : { via: "none", why: me?.email ? "This desk has no email service set up yet." : "Email goes to the address you sign in with, once you have signed in." };
  return {
    items: itemsFor(p.who).map((i) => ({ key: i.key, group: i.group, label: i.label, level: levelOf(i, prefs.levels, p.who)!, floor: requiredFloor(i, p.who) })),
    preset: presetOf(prefs.levels, p.who),
    reach: prefs.reach,
    hours: prefs.hours,
    onlyMine: prefs.onlyMine,
    pausedUntil: prefs.pausedUntil && prefs.pausedUntil > now ? prefs.pausedUntil.getTime() : null,
    timezone,
    email,
    summaryAt: row?.summaryAt ?? null
  };
}

// ── What a person sees ───────────────────────────────────────────────────────────────────────────

type Raw = { id: string; kind: string; level: string; what: string; detail: string | null; by_name: string | null; href: string; created_at: Date; cleared_at: Date | null; taken_by: string | null; read: boolean; followed: boolean };

/** The terminals a person is limited to, on a notice: a load's follows the load (one placed nowhere is everyone's, as on every list), a driver's and a trailer's follow theirs; one about none of them is for people with no limit. */
function inside(limit: Terminals, workspaceId: string): Prisma.Sql {
  const list = termList(limit);
  if (list == null) return Prisma.empty;
  return Prisma.sql` and case
    when n.load_id is not null then n.load_id in (select l.id from loads l where l.workspace_id = ${workspaceId}${terminalSetSql(list, workspaceId)})
    when n.driver_id is not null then n.driver_id in (select d.id from drivers d where d.workspace_id = ${workspaceId} and d.terminal = any(${list}))
    when n.trailer_id is not null then n.trailer_id in (select t.id from trailers t where t.workspace_id = ${workspaceId} and t.terminal = any(${list}))
    else false end`;
}

/** `from ... where ...` for the notices a person may see, or null when they have everything off. */
function visible(p: NoticePerson, prefs: NotifyPrefs, limit: Terminals, now: Date): Prisma.Sql | null {
  const on = kindsOn(prefs, p.who);
  if (on.length === 0) return null;
  const oldest = new Date(now.getTime() - NOTICE_KEEP_DAYS * 86_400_000);
  const hearsDelivered = on.some((k) => k.kind === "delivered");
  return Prisma.sql`
    from desk_notices n
    join unnest(${on.map((k) => k.kind)}::text[], ${on.map((k) => k.level)}::text[], ${on.map((k) => k.since.toISOString())}::text[]) as k(kind, level, since) on k.kind = n.kind and n.created_at > k.since::timestamp
    left join notice_reads r on r.notice_id = n.id and r.person = ${p.key}
    left join load_follows f on f.load_id = n.load_id and f.person = ${p.key}
    where n.workspace_id = ${p.workspaceId} and n.created_at >= ${oldest}
      ${p.actorId ? Prisma.sql`and n.actor_id is distinct from ${p.actorId}` : Prisma.empty}
      ${prefs.onlyMine ? Prisma.sql`and (n.load_id is null or n.sent_by = ${p.name} or f.load_id is not null)` : Prisma.empty}
      ${
        // A load that was just delivered is ready to invoice: whoever is told the first is not told the second as well.
        hearsDelivered
          ? Prisma.sql`and not (n.kind = 'ready_to_invoice' and n.signal_key is not null and exists (select 1 from desk_notices x where x.load_id = n.load_id and x.kind = 'delivered' and x.created_at between n.created_at - interval '15 minutes' and n.created_at + interval '1 minute'))`
          : Prisma.empty
      }
      ${inside(limit, p.workspaceId)}`;
}

const unreadOnly = (readUpTo: Date | null): Prisma.Sql => Prisma.sql` and r.notice_id is null and n.cleared_at is null${readUpTo ? Prisma.sql` and n.created_at > ${readUpTo}` : Prisma.empty}`;

async function rows(who: NotifyWho, from: Prisma.Sql, readUpTo: Date | null, extra: Prisma.Sql, page: { limit: number; offset?: number }): Promise<Array<NoticeRow & { followed: boolean }>> {
  const raw = await prisma.$queryRaw<Raw[]>`
    select n.id, n.kind, k.level, n.what, n.detail, n.by_name, n.href, n.created_at, n.cleared_at, n.taken_by, f.load_id is not null as followed,
      ${readUpTo ? Prisma.sql`(r.notice_id is not null or n.created_at <= ${readUpTo})` : Prisma.sql`r.notice_id is not null`} as read
    ${from}${extra}
    order by n.created_at desc, n.id desc limit ${page.limit} offset ${page.offset ?? 0}`;
  return raw.map((n) => {
    const item = notifyItem(n.kind);
    const level = n.level as NotifyLevel;
    return { id: n.id, kind: n.kind, level, what: n.what, detail: n.detail, by: n.by_name, href: n.href, at: n.created_at.getTime(), read: n.read, cleared: n.cleared_at != null, taken: n.taken_by, canTake: level === "urgent" && n.cleared_at == null && n.taken_by == null && item != null && mayAct(item, who), followed: n.followed };
  });
}

/** The most unread ones counted: past it the bell says "99+" anyway. */
const UNREAD_MAX = 200;
const POPS_MAX = 8;
const LIST_MAX = 30;
const PAGE = 100;

const loud = (a: { level: NotifyLevel; read: boolean; cleared: boolean; taken: string | null }) => (a.level === "urgent" && !a.read && !a.cleared && a.taken == null ? 0 : 1);

/** What an open desk asks every few seconds: how many are unread, what to show on screen now, and the bell's list when it is open. */
export async function checkNotices(p: NoticePerson, now = new Date(), opts: { list?: boolean; allowed?: Terminals } = {}): Promise<NoticeCheck> {
  const [prefs, limit, tz, newest] = await Promise.all([
    notifyPrefs(p, now),
    opts.allowed !== undefined ? opts.allowed : currentAllowed(p.workspaceId),
    workspaceTimezone(p.workspaceId),
    prisma.deskNotice.findFirst({ where: { workspaceId: p.workspaceId }, orderBy: { createdAt: "desc" }, select: { id: true } })
  ]);
  const paused = prefs.pausedUntil && prefs.pausedUntil > now ? prefs.pausedUntil.getTime() : null;
  const base = { ok: true as const, mark: newest?.id ?? "", pausedUntil: paused, reach: prefs.reach };
  const from = visible(p, prefs, limit, now);
  if (!from) return { ...base, unread: 0, urgent: false, pops: [], ...(opts.list ? { list: [] } : {}) };
  const [unread, all] = await Promise.all([rows(p.who, from, prefs.readUpTo, unreadOnly(prefs.readUpTo), { limit: UNREAD_MAX }), opts.list ? rows(p.who, from, prefs.readUpTo, Prisma.empty, { limit: PAGE }) : null]);
  const heard = unread
    .map((n) => ({ ...n, level: levelNow(n.level, prefs, { followed: n.followed, now, tz }) }))
    // Someone on it: it no longer stays on screen for anyone (it still waits in the bell, with their name).
    .map((n) => (n.taken != null && n.level === "urgent" ? { ...n, level: "list" as NotifyLevel } : n))
    .filter((n) => (n.level === "urgent" && now.getTime() - n.at <= URGENT_FOR_MS) || (n.level === "popup" && now.getTime() - n.at <= POPUP_FRESH_MS));
  return {
    ...base,
    unread: unread.length,
    urgent: unread.some((n) => n.level === "urgent" && n.taken == null),
    pops: groupNotices(heard).sort((a, b) => loud(a) - loud(b)).slice(0, POPS_MAX),
    ...(all ? { list: groupNotices(all).sort((a, b) => loud(a) - loud(b)).slice(0, LIST_MAX) } : {})
  };
}

/** The 30 days, a page at a time. */
export async function listNotices(p: NoticePerson, page = 1, now = new Date(), allowed?: Terminals): Promise<{ lines: NoticeLine[]; total: number; page: number; pageSize: number; unread: number }> {
  const [prefs, limit] = await Promise.all([notifyPrefs(p, now), allowed !== undefined ? allowed : currentAllowed(p.workspaceId)]);
  const from = visible(p, prefs, limit, now);
  if (!from) return { lines: [], total: 0, page: 1, pageSize: PAGE, unread: 0 };
  const [c] = await prisma.$queryRaw<Array<{ n: number; unread: number }>>`
    select count(*)::int as n, count(*) filter (where r.notice_id is null and n.cleared_at is null ${prefs.readUpTo ? Prisma.sql`and n.created_at > ${prefs.readUpTo}` : Prisma.empty})::int as unread ${from}`;
  const total = c?.n ?? 0;
  const { page: at } = clampPage(page, total, PAGE);
  return { lines: groupNotices(await rows(p.who, from, prefs.readUpTo, Prisma.empty, { limit: PAGE, offset: (at - 1) * PAGE })), total, page: at, pageSize: PAGE, unread: c?.unread ?? 0 };
}

/** Only notices on this person's desk; one already read stays read. */
export async function readNotices(p: NoticePerson, ids: readonly string[], now = new Date()): Promise<void> {
  const some = ids.filter((x) => typeof x === "string").slice(0, UNREAD_MAX);
  if (some.length === 0) return;
  await prisma.$executeRaw`insert into notice_reads (notice_id, person, read_at) select id, ${p.key}, ${now} from desk_notices where workspace_id = ${p.workspaceId} and id = any(${some}::text[]) on conflict do nothing`;
}

export async function readAllNotices(p: NoticePerson, now = new Date()): Promise<void> {
  await notifyPrefs(p, now);
  await prisma.personNotify.update({ where: mine(p), data: { readUpTo: now } });
}

// ── Outside a request: the email sent while a person is away (Alerts review 4.4) ───────────────────

export type StoredPerson = NoticePerson & { /** The address they sign in with, once they have signed in; never a demo person's. */ email: string | null; demo: boolean };

/** A person as their stored key names them, with no request to read: a member of this desk, or a demo person. Null for anyone no longer on it. */
export async function storedPerson(workspaceId: string, key: string): Promise<StoredPerson | null> {
  const desk = await deskChoices(workspaceId);
  if (key.startsWith("demo:")) {
    const u = demoUserOf(key.slice(5));
    if (!u) return null;
    return { key, name: u.name, actorId: key, who: { role: u.role, grants: [], platform: false, desk }, workspaceId, email: null, demo: true };
  }
  const m = await prisma.member.findFirst({ where: { id: key, workspaceId }, select: { id: true, name: true, role: true, grants: true, email: true, clerkUserId: true } });
  if (!m) return null;
  return { key: m.id, name: m.name, actorId: m.clerkUserId, who: { role: m.role as Role, grants: cleanGrants(m.grants), platform: false, desk }, workspaceId, email: m.clerkUserId && m.email ? m.email : null, demo: false };
}

/** Loud for this person right now (their hours and pause looked at), unread, not cleared and nobody on it, made after `from` and up to `to`: what their desk would put on screen. Newest first. */
export async function loudWaiting(p: NoticePerson, prefs: NotifyPrefs, allowed: Terminals, from: Date, to: Date, now: Date): Promise<NoticeRow[]> {
  const base = visible(p, prefs, allowed, now);
  if (!base || to <= from) return [];
  const tz = await workspaceTimezone(p.workspaceId);
  const got = await rows(p.who, base, prefs.readUpTo, Prisma.sql`${unreadOnly(prefs.readUpTo)} and n.taken_at is null and n.created_at > ${from} and n.created_at <= ${to}`, { limit: UNREAD_MAX });
  return got
    .map((n) => ({ ...n, level: levelNow(n.level, prefs, { followed: n.followed, now, tz }) }))
    .filter((n) => n.level === "urgent" || (n.level === "popup" && now.getTime() - n.at <= POPUP_FRESH_MS));
}

/** The urgent ones of those, oldest first. */
export async function urgentWaiting(p: NoticePerson, prefs: NotifyPrefs, allowed: Terminals, from: Date, to: Date, now: Date): Promise<NoticeRow[]> {
  return (await loudWaiting(p, prefs, allowed, from, to, now)).filter((n) => n.level === "urgent").reverse();
}

/** What is still unread from the last day, for the daily summary. Newest first. */
export async function unreadSince(p: NoticePerson, prefs: NotifyPrefs, allowed: Terminals, since: Date, now: Date): Promise<NoticeRow[]> {
  const base = visible(p, prefs, allowed, now);
  if (!base) return [];
  return rows(p.who, base, prefs.readUpTo, Prisma.sql`${unreadOnly(prefs.readUpTo)} and n.created_at > ${since}`, { limit: UNREAD_MAX });
}

// ── I'm on it (Alerts review 4.2) ─────────────────────────────────────────────────────────────

export type TakeResult = { ok: true } | { ok: false; error: string };

/**
 * Says this person has an urgent notice: everyone told of it sees their name, and it stops staying on screen. One that came from an alert is the alert's acknowledgement (shown on Alerts and
 * Signals too); one that came from something done is marked on the notice itself. Only someone who may act on that item, and who can see the notice, may say it.
 */
export async function takeNotice(p: NoticePerson, id: string, now = new Date(), allowed?: Terminals): Promise<TakeResult> {
  const limit = allowed !== undefined ? allowed : await currentAllowed(p.workspaceId);
  const gone: TakeResult = { ok: false, error: "That notice is no longer on the desk." };
  const [n] = await prisma.$queryRaw<Array<{ id: string; kind: string; signal_key: string | null; taken_by: string | null; cleared_at: Date | null }>>`
    select n.id, n.kind, n.signal_key, n.taken_by, n.cleared_at from desk_notices n where n.workspace_id = ${p.workspaceId} and n.id = ${String(id)}${inside(limit, p.workspaceId)}`;
  const item = n ? notifyItem(n.kind) : undefined;
  if (!n || !item || levelOf(item, {}, p.who) == null) return gone;
  if (!mayAct(item, p.who)) return { ok: false, error: "That one is for someone else to pick up." };
  if (n.cleared_at) return { ok: false, error: "That has already cleared." };
  if (n.taken_by) return { ok: false, error: `${n.taken_by} is already on it.` };
  let out: TakeResult = { ok: true };
  if (n.signal_key) {
    const s = await prisma.signal.findUnique({ where: { workspaceId_key: { workspaceId: p.workspaceId, key: n.signal_key } }, select: { id: true } });
    out = s ? await acknowledgeSignal(s.id, now, p.workspaceId, limit, { ...p.who, name: p.name }) : gone;
  } else {
    const done = await prisma.deskNotice.updateMany({ where: { id: n.id, workspaceId: p.workspaceId, takenAt: null }, data: { takenBy: p.name, takenAt: now } });
    if (done.count === 0) out = { ok: false, error: "Someone else is already on it." };
  }
  if (out.ok) await readNotices(p, [n.id], now);
  return out;
}

// ── Following a load ─────────────────────────────────────────────────────────────────────────────

export async function followsLoad(p: NoticePerson, loadId: string): Promise<boolean> {
  return (await prisma.loadFollow.findUnique({ where: { loadId_person: { loadId, person: p.key } }, select: { loadId: true } })) != null;
}

export async function followLoad(p: NoticePerson, loadId: string, on: boolean, allowed?: Terminals): Promise<NotifySaved> {
  if (!on) {
    await prisma.loadFollow.deleteMany({ where: { loadId, person: p.key } });
    return { ok: true };
  }
  if (!(await loadInScope(loadId, p.workspaceId, allowed))) return { ok: false, error: "That load is not on this desk." };
  await prisma.loadFollow.createMany({ data: [{ loadId, person: p.key }], skipDuplicates: true });
  return { ok: true };
}
