import type { Notice } from "./notify";
import type { NoticeRow } from "./notify-prefs";

/**
 * A person's own emails (Alerts review 4.4), as data: urgent ones that waited unread while they were away, and the daily summary. The lines are the notices' own words, which never carry money
 * or a customer's name (lib/notify-catalog.ts), so nothing here can leak either. Pure.
 */

/** An urgent one is emailed once it has waited this long unread; a person gets at most one such email in each `EMAIL_EVERY_MS`. */
export const AWAY_AFTER_MS = 10 * 60_000;
export const EMAIL_EVERY_MS = 15 * 60_000;
/** Never further back than a day: someone who turned email on is not sent last week. */
export const AWAY_LOOKBACK_MS = 24 * 3_600_000;
/** Lines in one email; the rest are counted. */
export const EMAIL_LINES = 10;

type Line = Pick<NoticeRow, "what" | "href">;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const link = (deskUrl: string | null, href: string) => (deskUrl ? `${deskUrl.replace(/\/+$/, "")}${href}` : null);

function body(intro: string, lines: readonly Line[], deskUrl: string | null, outro: string): { text: string; html: string } {
  const shown = lines.slice(0, EMAIL_LINES);
  const more = lines.length - shown.length;
  const text = [intro, "", ...shown.map((l) => `- ${l.what}${link(deskUrl, l.href) ? ` (${link(deskUrl, l.href)})` : ""}`), ...(more > 0 ? [`- and ${more} more`] : []), "", outro].join("\n");
  const html = `<p>${esc(intro)}</p><ul>${shown.map((l) => `<li>${link(deskUrl, l.href) ? `<a href="${esc(link(deskUrl, l.href)!)}">${esc(l.what)}</a>` : esc(l.what)}</li>`).join("")}${more > 0 ? `<li>and ${more} more</li>` : ""}</ul><p>${esc(outro)}</p>`;
  return { text, html };
}

const OUTRO = "You get this because email is on for urgent notifications in your desk settings. Change it under Settings, Notifications.";

/** One email for every urgent one that waited, however many. `key` makes it unique: the person and the moment it covers up to. */
export function awayNotice(lines: readonly Line[], key: string, deskUrl: string | null): Notice {
  const one = lines.length === 1 ? lines[0]! : null;
  const subject = one ? `Urgent on the desk: ${one.what}` : `Urgent on the desk: ${lines.length} need you`;
  const { text, html } = body(one ? "This has waited 10 minutes and nobody has picked it up:" : `These ${lines.length} have waited 10 minutes or more and nobody has picked them up:`, lines, deskUrl, OUTRO);
  return { kind: "away", subject: subject.slice(0, 200), text, html, dedupeKey: `away:${key}`, level: "block", loadNumber: null, unit: null, dollars: null, deskUrl, data: { count: lines.length } };
}

/** The day's summary: what is still unread from the last day. `key` is the person and the desk's date. */
export function summaryNotice(lines: readonly Line[], key: string, deskUrl: string | null): Notice {
  const subject = `Your desk today: ${lines.length} not read`;
  const { text, html } = body(`From the last day, ${lines.length} ${lines.length === 1 ? "is" : "are"} still not read:`, lines, deskUrl, "You get this because you asked for a daily summary in your desk settings. Change it under Settings, Notifications.");
  return { kind: "summary", subject, text, html, dedupeKey: `summary:${key}`, level: null, loadNumber: null, unit: null, dollars: null, deskUrl, data: { count: lines.length } };
}

/** Whether the desk's clock is in the hour a summary goes (a cron every few minutes finds it; the ledger makes it once a day). */
export const summaryDue = (summaryAt: number, minuteNow: number): boolean => ((minuteNow - summaryAt + 1440) % 1440) < 60;
