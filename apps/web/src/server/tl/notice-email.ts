import { prisma } from "@/lib/db";
import { AWAY_AFTER_MS, AWAY_LOOKBACK_MS, EMAIL_EVERY_MS, awayNotice, summaryDue, summaryNotice } from "@/lib/notice-email";
import { clockOf } from "@/lib/notify-prefs";
import type { Notice } from "@/lib/notify";
import { deliver, settledChannels } from "@/server/notify/deliver";
import { personalEmail, personalEmailOn } from "@/server/notify/adapters/resend";
import { sandbox } from "@/server/notify/adapters/sandbox";
import type { Channel, Env, Fetch } from "@/server/notify/types";
import { notifyPrefs, storedPerson, unreadSince, urgentWaiting, type StoredPerson } from "./notices";
import { allowedForPerson } from "./scope";
import { claimUsage, releaseUsage } from "./usage";
import { workspaceTimezone } from "./zone";

/**
 * Email when away (Alerts review 4.4), run by the signals schedule for each desk. An urgent notice that waits unread 10 minutes goes to the person by email: at most one email in a quarter hour,
 * however many are waiting, each notice once. Only to the address they sign in with and only once they have signed in; with sign-in off, or a server with no email key, it goes to the simulator
 * where that is on, and nowhere otherwise. Every real send is claimed against the `resend_alert` ceiling first and goes through the send-once ledger, so two runs never send it twice.
 * The company-wide channels (signal-notify.ts) are separate and unchanged.
 */
export type EmailCounts = { people: number; away: number; summaries: number; refused: number };
const MAX_PEOPLE = 500;

/** Where this person's email goes on this server: their own address through Resend, the simulator, or nowhere. */
function channelFor(p: StoredPerson, env: Env): { channel: Channel; paid: boolean } | null {
  if (p.email && personalEmailOn(env)) return { channel: personalEmail(p.email), paid: true };
  return sandbox.configured(env) ? { channel: sandbox, paid: false } : null;
}

async function send(workspaceId: string, notice: Notice, via: { channel: Channel; paid: boolean }, now: Date, env: Env, fetchFn: Fetch): Promise<"sent" | "done" | "refused" | "failed"> {
  // Already sent by an earlier run: nothing is claimed or sent again.
  if ((await settledChannels(workspaceId, notice, [via.channel])) > 0) return "done";
  const claim = via.paid ? await claimUsage("resend_alert", { workspaceId, now }) : null;
  if (claim && !claim.ok) return "refused";
  const d = await deliver(workspaceId, notice, [via.channel], null, now, env, fetchFn);
  if (d.sent > 0) return "sent";
  await releaseUsage(claim);
  // Taken by another run at the same moment (the ledger says so).
  return d.settled && d.failed === 0 ? "done" : "failed";
}

export async function emailAway(workspaceId: string, now: Date, env: Env, fetchFn: Fetch, deskUrl: string | null): Promise<EmailCounts> {
  const out: EmailCounts = { people: 0, away: 0, summaries: 0, refused: 0 };
  const stored = await prisma.personNotify.findMany({ where: { workspaceId }, select: { person: true, emailedUpTo: true, emailedAt: true, summaryAt: true, createdAt: true }, take: MAX_PEOPLE, orderBy: { person: "asc" } });
  if (stored.length === 0) return out;
  const tz = await workspaceTimezone(workspaceId);
  const upTo = new Date(now.getTime() - AWAY_AFTER_MS);
  for (const row of stored) {
    const p = await storedPerson(workspaceId, row.person);
    if (!p) continue;
    out.people += 1;
    const via = channelFor(p, env);
    const prefs = await notifyPrefs(p, now);
    const allowed = await allowedForPerson(workspaceId, p.demo ? { demoRole: p.who.role } : { memberId: p.key });
    const where = { workspaceId_person: { workspaceId, person: p.key } };

    // Urgent ones that waited. With email off or nowhere to send, the mark still moves, so turning it on later does not send what was missed before.
    const from = new Date(Math.max((row.emailedUpTo ?? row.createdAt).getTime(), now.getTime() - AWAY_LOOKBACK_MS));
    const throttled = row.emailedAt != null && now.getTime() - row.emailedAt.getTime() < EMAIL_EVERY_MS;
    if (!via || !prefs.reach.urgent.email) await prisma.personNotify.update({ where, data: { emailedUpTo: upTo } });
    else if (!throttled && upTo > from) {
      const waiting = await urgentWaiting(p, prefs, allowed, from, upTo, now);
      if (waiting.length === 0) await prisma.personNotify.update({ where, data: { emailedUpTo: upTo } });
      else {
        const got = await send(workspaceId, awayNotice(waiting, `${p.key}:${upTo.toISOString()}`, deskUrl), via, now, env, fetchFn);
        if (got === "refused") out.refused += 1;
        if (got === "sent" || got === "done") {
          if (got === "sent") out.away += 1;
          await prisma.personNotify.update({ where, data: { emailedUpTo: upTo, emailedAt: now } });
        }
      }
    }

    // The daily summary, in the hour they picked on the desk's clock; the ledger's key (the person and the date) makes it once a day.
    if (via && row.summaryAt != null && summaryDue(row.summaryAt, clockOf(now, tz).minute)) {
      const lines = await unreadSince(p, prefs, allowed, new Date(now.getTime() - 24 * 3_600_000), now);
      if (lines.length > 0) {
        const date = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
        const got = await send(workspaceId, summaryNotice(lines, `${p.key}:${date}`, deskUrl), via, now, env, fetchFn);
        if (got === "refused") out.refused += 1;
        if (got === "sent") out.summaries += 1;
      }
    }
  }
  return out;
}
