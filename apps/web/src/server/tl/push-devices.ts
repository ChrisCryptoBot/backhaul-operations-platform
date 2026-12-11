import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db";
import { groupNotices } from "@/lib/notify-prefs";
import { CLOSED_AFTER_MS, GIVE_UP_AFTER, MAX_DEVICES, NEW_FOR_MS, PUSH_EVERY_MS, PUSH_LOOKBACK_MS, PUSH_TEST, SETTLE_MS, pushKeys, pushMessages, readPushAddress, type PushKeys, type PushMessage } from "@/lib/push";
import type { Env, Fetch } from "@/server/notify/types";
import { sendPush } from "@/server/push/send";
import { loudWaiting, notifyPrefs, storedPerson, type NoticePerson } from "./notices";
import { allowedForPerson } from "./scope";

/**
 * Pop-ups with the desk closed (Alerts review Phase 7): which browsers a person turned it on for, and sending to them. While a desk is open on one, that desk does the telling and nothing is
 * sent to it; once it has not been heard from for CLOSED_AFTER_MS, what the person would have been shown on screen is sent there instead. Who a notice is for is worked out again here, at
 * the moment it goes, by the same rules as the bell. Off until the server has its keys (lib/push.ts pushKeys).
 */
export type DeviceSaved = { ok: true; id: string } | { ok: false; error: string };

/** The list in Settings. Never the address or the keys. */
export type DeviceLine = { id: string; name: string; addedAt: number; seenAt: number; /** The browser the list is being read on. */ here: boolean; /** The last one sent did not get there. */ stuck: boolean };

export async function pushDevices(p: Pick<NoticePerson, "key" | "workspaceId">, hereId: string | null): Promise<DeviceLine[]> {
  const rows = await prisma.pushDevice.findMany({ where: { workspaceId: p.workspaceId, person: p.key }, select: { id: true, name: true, createdAt: true, seenAt: true, failures: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  return rows.map((d) => ({ id: d.id, name: d.name, addedAt: d.createdAt.getTime(), seenAt: d.seenAt.getTime(), here: d.id === hereId, stuck: d.failures > 0 }));
}

/** This browser is this person's from now on: whatever it was before (another person's, or their own from an earlier time) is replaced. Nothing from before now is sent to it. */
export async function addPushDevice(p: Pick<NoticePerson, "key" | "workspaceId">, i: { address: unknown; name: string; hereId: string | null }, now = new Date(), env: Env = process.env): Promise<DeviceSaved> {
  if (!pushKeys(env)) return { ok: false, error: "This is not set up on the desk's server yet." };
  const to = readPushAddress(i.address);
  if (!to) return { ok: false, error: "This browser's push service is not one the desk sends to. Chrome, Edge, Firefox and Safari work." };
  const id = randomUUID();
  return prisma.$transaction(async (tx) => {
    await tx.pushDevice.deleteMany({ where: { OR: [{ endpoint: to.endpoint }, ...(i.hereId ? [{ id: i.hereId }] : [])] } });
    if ((await tx.pushDevice.count({ where: { workspaceId: p.workspaceId, person: p.key } })) >= MAX_DEVICES) return { ok: false as const, error: `You have this on for ${MAX_DEVICES} browsers. Remove one first.` };
    await tx.pushDevice.create({ data: { id, workspaceId: p.workspaceId, person: p.key, name: i.name.slice(0, 80), ...to, seenAt: now, pushedUpTo: now, createdAt: now } });
    return { ok: true as const, id };
  });
}

/** Only their own. */
export async function removePushDevice(p: Pick<NoticePerson, "key" | "workspaceId">, id: string): Promise<{ ok: true }> {
  await prisma.pushDevice.deleteMany({ where: { id, workspaceId: p.workspaceId, person: p.key } });
  return { ok: true };
}

/** Signing out of this browser: it stops, whoever's it was. */
export async function forgetPushDevice(id: string): Promise<void> {
  await prisma.pushDevice.deleteMany({ where: { id } });
}

/** A desk is open on this browser. Someone else signed in on it since: it is not the first person's to be told on any more. */
export async function seePushDevice(p: Pick<NoticePerson, "key" | "workspaceId">, id: string, now = new Date()): Promise<void> {
  const mine = { id, workspaceId: p.workspaceId, person: p.key };
  const { count } = await prisma.pushDevice.updateMany({ where: mine, data: { seenAt: now } });
  if (count === 0) await prisma.pushDevice.deleteMany({ where: { id, NOT: mine } });
}

type Address = { id: string; endpoint: string; p256dh: string; auth: string; createdAt: Date };

export async function testPushDevice(p: Pick<NoticePerson, "key" | "workspaceId">, id: string, env: Env = process.env, fetchFn: Fetch = fetch, now = new Date()): Promise<{ ok: true } | { ok: false; error: string }> {
  const keys = pushKeys(env);
  if (!keys) return { ok: false, error: "This is not set up on the desk's server yet." };
  const d = await prisma.pushDevice.findFirst({ where: { id, workspaceId: p.workspaceId, person: p.key } });
  if (!d) return { ok: false, error: "That browser is no longer on the list." };
  const got = await sendAll(d, [PUSH_TEST], keys, now, fetchFn);
  if (got === "sent") {
    await prisma.pushDevice.updateMany({ where: { id: d.id }, data: { failures: 0 } });
    return { ok: true };
  }
  if (got === "gone") return { ok: false, error: "That browser no longer takes them, so it is off the list. Turn it on again from there." };
  return { ok: false, error: "That browser's push service did not take it. Try again in a minute." };
}

/** One browser, its few messages at once. One that is gone comes off the list. */
async function sendAll(d: Address, messages: readonly PushMessage[], keys: PushKeys, now: Date, fetchFn: Fetch): Promise<"sent" | "gone" | "failed"> {
  const got = await Promise.all(messages.map((m) => sendPush(d, m, keys, fetchFn)));
  if (got.includes("gone") && !got.includes("sent") && now.getTime() - d.createdAt.getTime() >= NEW_FOR_MS) {
    await prisma.pushDevice.deleteMany({ where: { id: d.id } });
    return "gone";
  }
  return got.includes("sent") ? "sent" : "failed";
}

export type PushCounts = { sent: number; gone: number; failed: number };
const MAX_AT_ONCE = 500;

/** Sends what is waiting to every closed browser of the desk. Each browser's mark is moved by whoever is sending, before they send, so two runs at once never show a thing twice. */
export async function pushAway(workspaceId: string, now: Date, env: Env = process.env, fetchFn: Fetch = fetch): Promise<PushCounts> {
  const out: PushCounts = { sent: 0, gone: 0, failed: 0 };
  const keys = pushKeys(env);
  if (!keys) return out;
  const upTo = new Date(now.getTime() - SETTLE_MS);
  const devices = await prisma.pushDevice.findMany({ where: { workspaceId, seenAt: { lt: new Date(now.getTime() - CLOSED_AFTER_MS) } }, orderBy: { pushedUpTo: "asc" }, take: MAX_AT_ONCE });
  if (devices.length === 0) return out;
  const latest = await prisma.deskNotice.findFirst({ where: { workspaceId, createdAt: { gt: new Date(now.getTime() - PUSH_LOOKBACK_MS), lte: upTo } }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  if (!latest) return out;

  /** From when this browser is owed: what came while its desk was open was said there. */
  const owedFrom = (d: { pushedUpTo: Date; seenAt: Date }) => new Date(Math.max(d.pushedUpTo.getTime(), d.seenAt.getTime(), now.getTime() - PUSH_LOOKBACK_MS));
  const byPerson = new Map<string, typeof devices>();
  for (const d of devices) if (owedFrom(d) < latest.createdAt) byPerson.set(d.person, [...(byPerson.get(d.person) ?? []), d]);

  // Who is owed what first, then every send at once: a push service that does not answer holds this up once, not once for each person.
  const owed: Array<{ d: (typeof devices)[number]; messages: PushMessage[] }> = [];
  await inTurns([...byPerson], 8, async ([key, theirs]) => {
    const p = await storedPerson(workspaceId, key);
    if (!p) {
      await prisma.pushDevice.deleteMany({ where: { workspaceId, person: key } });
      return;
    }
    const prefs = await notifyPrefs(p, now);
    const allowed = await allowedForPerson(workspaceId, p.demo ? { demoRole: p.who.role } : { memberId: p.key });
    const from = new Date(Math.min(...theirs.map((d) => owedFrom(d).getTime())));
    const loud = (await loudWaiting(p, prefs, allowed, from, upTo, now)).filter((n) => prefs.reach[n.level === "urgent" ? "urgent" : "popup"].closed);
    for (const d of theirs) {
      const since = owedFrom(d).getTime();
      // Where its mark goes even when there is nothing to send, so what was kept quiet (their hours, a pause) is not sent late.
      const claimed = await prisma.pushDevice.updateMany({ where: { id: d.id, pushedUpTo: d.pushedUpTo }, data: { pushedUpTo: upTo } });
      const messages = pushMessages(groupNotices(loud.filter((n) => n.at > since)));
      if (claimed.count > 0 && messages.length > 0) owed.push({ d, messages });
    }
  });
  await inTurns(owed, 100, async ({ d, messages }) => {
    const got = await sendAll(d, messages, keys, now, fetchFn);
    out[got] += 1;
    if (got === "sent" && d.failures > 0) await prisma.pushDevice.updateMany({ where: { id: d.id }, data: { failures: 0 } });
    if (got === "failed") {
      const failures = d.failures + 1;
      await prisma.pushDevice.updateMany({ where: { id: d.id }, data: { failures, ...(failures % GIVE_UP_AFTER === 0 ? {} : { pushedUpTo: d.pushedUpTo }) } });
    }
  });
  return out;
}

/** A few at a time. */
async function inTurns<T>(all: readonly T[], few: number, each: (one: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < all.length; i += few) await Promise.all(all.slice(i, i + few).map(each));
}

/**
 * From a teammate's open desk, so one that is closed hears within seconds and not only when the schedule next runs: one look each PUSH_EVERY_MS for the whole desk, however many are open.
 */
export async function pushAwayIfDue(workspaceId: string, now = new Date(), env: Env = process.env, fetchFn: Fetch = fetch): Promise<PushCounts | null> {
  if (!pushKeys(env)) return null;
  const turn = await prisma.$queryRaw<{ id: string }[]>`
    insert into sync_cursors (id, workspace_id, provider, stream, last_run_at, updated_at) values (${randomUUID()}, ${workspaceId}, 'desk', 'push', ${now}, ${now})
    on conflict (workspace_id, provider, stream) do update set last_run_at = excluded.last_run_at, updated_at = excluded.updated_at
      where sync_cursors.last_run_at is null or sync_cursors.last_run_at <= ${new Date(now.getTime() - PUSH_EVERY_MS)} or sync_cursors.last_run_at > ${now}
    returning id`;
  return turn.length > 0 ? pushAway(workspaceId, now, env, fetchFn) : null;
}
