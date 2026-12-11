import Link from "next/link";
import React from "react";
import { getAlertsInTerminal } from "@/server/tl/alerts";
import { currentTerminal } from "@/server/tl/terminal";
import { alertsFor, AR_ALERT_CODES, countAlerts, LEVEL_LABEL, matchAlert, RULES, type AlertCode, type AlertLevel } from "@/lib/alerts";
import { checkAccess } from "@/server/tl/access";
import { PageHead, Tabs } from "@/components/desk/ui";
import { AlertList, type AlertAction } from "@/components/desk/alert-bits";
import { AlertGroups } from "@/components/desk/alert-groups";
import { HandledButton } from "@/components/desk/handled-button";
import { signalOwners } from "@/server/tl/signals";
import { groupAlerts } from "@/lib/alert-groups";
import { EmptyState } from "@/components/desk/kit/states";
import { Pager } from "@/components/desk/pager";
import { LiveForm } from "@/components/desk/live-form";
import { LiveRefresh } from "@/components/desk/live-refresh";

export const metadata = { title: "Alerts · TrueLane" };

const LEVELS: AlertLevel[] = ["block", "warn", "info"];
const PAGE = 100;
const HEADING: Record<AlertLevel, string> = { block: "Fix before it goes out", warn: "Look at these soon", info: "For your information" };

const titleOf = (code: AlertCode) => RULES.find((r) => r.code === code)?.title ?? code;

/** "12 block and 42 warn are open." */
function openWords(counts: Record<AlertLevel, number>): string {
  const parts = LEVELS.filter((l) => counts[l] > 0).map((l) => `${counts[l]} ${l}`);
  const said = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0]!;
  return `${said} ${parts.length === 1 && said.startsWith("1 ") ? "is" : "are"} open.`;
}

export default async function AlertsPage({ searchParams }: { searchParams?: { level?: string; page?: string; code?: string; q?: string } }) {
  // The header's terminal narrows the alerts too.
  const [all, figures, dispatch, pay] = await Promise.all([getAlertsInTerminal(await currentTerminal()), checkAccess("figures"), checkAccess("dispatch"), checkAccess("billing_details")]);
  // What a customer owes is for someone with figures (Chris, Invoices Q-1A): an overdue invoice is not on a viewer's or a driver manager's list.
  // A driver's escrow and the fleet's fuel tax are for someone who sees billing details (Alerts review Phase 5).
  const seen = alertsFor(all.alerts, figures.ok, pay.ok);
  // Search by load, driver, trailer or words (Q8 = A): the tabs then count what matches.
  const q = (searchParams?.q ?? "").trim().slice(0, 80);
  const alerts = q ? seen.filter((a) => matchAlert(a, q)) : seen;
  const counts = !q && figures.ok && pay.ok ? all.counts : countAlerts(alerts);
  // A disagreement with a driver's phone is settled by a person saying so; a deleted load has no page to say it on, so the button is here too.
  // Who is on each (Alerts review 4.2), for everyone to see.
  const owners = await signalOwners(alerts.map((a) => a.key));
  const action: AlertAction = (a) => (
    <>
      {owners.has(a.key) ? <span className="al-on">{owners.get(a.key)} is on it</span> : null}
      {dispatch.ok && a.code === "DRIVER_LINK_FLAG" && a.loadId ? <HandledButton loadId={a.loadId} loadNumber={a.loadNumber} /> : null}
    </>
  );
  const { cap } = all;
  const cappedHere = all.capped.filter((c) => figures.ok || !AR_ALERT_CODES.has(c));
  const level = LEVELS.find((l) => l === searchParams?.level) ?? null;
  // One rule's alerts in full (from a line with more loads than it shows), or everything as a to-do list.
  const code = RULES.find((r) => r.code === searchParams?.code)?.code ?? null;
  const filtered = alerts.filter((a) => (!level || a.level === level) && (!code || a.code === code));
  const ordered = LEVELS.flatMap((l) => filtered.filter((a) => a.level === l));
  const groups = code ? [] : groupAlerts(ordered);
  const total = code ? ordered.length : groups.length;
  const page = Math.min(Math.max(1, Number(searchParams?.page) || 1), Math.max(1, Math.ceil(total / PAGE)));
  const shown = ordered.slice((page - 1) * PAGE, page * PAGE);
  const shownGroups = groups.slice((page - 1) * PAGE, page * PAGE);
  const href = (p: { level?: string | null; code?: string | null; page?: number }) => {
    const s = new URLSearchParams({ ...(p.level ? { level: p.level } : {}), ...(p.code ? { code: p.code } : {}), ...(q ? { q } : {}), ...(p.page && p.page > 1 ? { page: String(p.page) } : {}) }).toString();
    return s ? `/alerts?${s}` : "/alerts";
  };
  const pageHref = (n: number) => href({ level, code, page: n });
  // The time on each line is read now, not when the list was worked out (it is kept for the minute).
  const now = Date.now();

  return (
    <>
      <PageHead title="Alerts" sub="What needs attention across the loads, each problem once with the loads it is on. Worked out each time you open this page; how long each has stayed is on Signals.">
        <Link href="/settings/rules" className="tl-btn ghost">How these are decided</Link>
      </PageHead>
      <Tabs
        active={level ?? "all"}
        hrefFor={(k) => href({ level: k === "all" ? null : k })}
        items={[{ key: "all", label: "All", count: alerts.length }, ...LEVELS.map((l) => ({ key: l, label: LEVEL_LABEL[l], count: counts[l] }))]}
      />
      <div className="dt-toolbar al-toolbar">
        <LiveForm path="/alerts" label="Search the alerts">
          <input type="search" name="q" defaultValue={q} placeholder="Search load, driver or trailer…" aria-label="Search the alerts by load, driver or trailer" autoComplete="off" className="al-q" />
          {level ? <input type="hidden" name="level" value={level} /> : null}
          {code ? <input type="hidden" name="code" value={code} /> : null}
        </LiveForm>
      </div>
      {/* Keeps itself current (Alerts review 6.2): a load sent in another tab leaves within half a minute. */}
      <LiveRefresh pull={dispatch.ok} />
      {cappedHere.length > 0 ? (
        <p className="tl-note warn" role="status">
          {cappedHere.map((c) => `“${titleOf(c)}”`).join(" and ")} {cappedHere.length === 1 ? "shows" : "each show"} the oldest {cap.toLocaleString("en-US")} loads. Newer ones appear as these are dealt with.
        </p>
      ) : null}
      {q && alerts.length === 0 ? (
        <EmptyState icon="inbox" title={`Nothing matches “${q}”`} action={<Link href={href({ level, code })} className="tl-btn">Clear the search</Link>}>
          {seen.length > 0 ? `${seen.length} ${seen.length === 1 ? "alert is" : "alerts are"} open. Search by load number, driver, trailer or words of the alert.` : "No alert is open."}
        </EmptyState>
      ) : alerts.length === 0 ? (
        <EmptyState icon="check" title="Nothing needs attention">No alert is open on any load you can see.</EmptyState>
      ) : ordered.length === 0 ? (
        // Nothing under this filter is not the same as nothing wrong: say what is open, and where.
        <EmptyState icon="inbox" title={code ? "None of these" : `No ${level} alerts`} action={<Link href={href({})} className="tl-btn">Show all {alerts.length}</Link>}>
          {openWords(counts)}
        </EmptyState>
      ) : (
        LEVELS.filter((l) => (code ? shown.some((a) => a.level === l) : shownGroups.some((g) => g.level === l))).map((l) => (
          <section key={l} className="al-sec">
            <h2 className="t-sec">
              {HEADING[l]} · {code ? ordered.filter((a) => a.level === l).length : counts[l]}
            </h2>
            {code ? <AlertList alerts={shown.filter((a) => a.level === l)} withLoad action={action} now={now} /> : <AlertGroups groups={shownGroups.filter((g) => g.level === l)} allHref={(g) => href({ level: g.level, code: g.code })} action={action} now={now} />}
          </section>
        ))
      )}
      {code ? (
        <p className="tl-note t-after">
          Only “{titleOf(code)}”. <Link href={href({ level })}>Every alert</Link>
        </p>
      ) : null}
      <Pager page={page} pageSize={PAGE} total={total} hrefFor={pageHref} newer="Earlier" older="Later" />
    </>
  );
}
