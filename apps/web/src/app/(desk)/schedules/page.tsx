import Link from "next/link";
import React from "react";
import { PageHead } from "@/components/desk/ui";
import { Pager } from "@/components/desk/pager";
import { LiveSearch } from "@/components/desk/kit/search-box";
import { EmptyState } from "@/components/desk/kit/states";
import { RosterTable, type RosterRow } from "@/components/desk/roster-table";
import { asPage } from "@/lib/paging";
import { inScope } from "@/lib/scope";
import { zoneAbbr } from "@/lib/tz";
import { checkAccess, requirePage } from "@/server/tl/access";
import { currentAllowed } from "@/server/tl/scope";
import { listScheduleRows, scheduleRowById, type ScheduleRow } from "@/server/tl/shifts";
import { currentTerminal } from "@/server/tl/terminal";
import { terminalNames } from "@/server/tl/terminal-list";

export const metadata = { title: "Schedules · TrueLane" };

/**
 * Schedules: when each driver works, on the carrier's clock, one dated week at a time. A driver manager or an admin sets the weekly shifts, time off and one-day changes, each driver's code and
 * their home terminal; everyone else on the desk reads it. The Planner shows these as ON SHIFT and OFF DUTY, and warns when a load falls outside a shift. A driver with no schedule is never
 * flagged and is not counted as available.
 */
export default async function SchedulesPage({ searchParams }: { searchParams?: { q?: string; page?: string; week?: string; driver?: string } }) {
  await requirePage("read");
  const [terminal, allowed] = await Promise.all([currentTerminal(), currentAllowed()]);
  const q = searchParams?.q?.trim() ?? "";
  const [data, names, access] = await Promise.all([listScheduleRows({ q, page: asPage(searchParams?.page), terminal, week: searchParams?.week }), terminalNames(), checkAccess("roster")]);
  // Schedules plan 1.8: a home terminal can only be one on the active list and inside the person's terminals, and someone limited to some terminals cannot take a driver's away (the driver
  // would leave their reach): the picker offers what the server would take (terminal-list.ts setDriversHome).
  const terminals = names.filter((n) => inScope(allowed, n));
  const toRow = (r: ScheduleRow): RosterRow => ({ driverId: r.driverId, name: r.name, code: r.code, terminal: r.terminal, week: r.schedule?.week ?? null, timeOff: r.timeOff, version: r.version, cells: r.cells });
  const rows: RosterRow[] = data.rows.map(toRow);
  // Schedules plan 4.2: the editor named in the address opens after a refresh even when its driver is on another page; read by id, inside the person's terminals (anyone else: nothing opens).
  const asked = searchParams?.driver;
  const extra = asked && !rows.some((r) => r.driverId === asked) ? await scheduleRowById(asked, { week: data.week.start }) : null;
  const thisWeek = data.week.start === data.week.thisWeek;
  const href = (p: number, week: string = data.week.start) => {
    const u = new URLSearchParams();
    if (q) u.set("q", q);
    if (p > 1) u.set("page", String(p));
    if (week !== data.week.thisWeek) u.set("week", week);
    const s = u.toString();
    return s ? `/schedules?${s}` : "/schedules";
  };
  const first = data.week.days[0]!;
  const last = data.week.days[6]!;
  // The ticks belong to what is on the screen: another search, page, week or terminal drops them.
  const scope = JSON.stringify([q, data.page, data.week.start, terminal ?? null]);
  return (
    <>
      <PageHead title="Schedules" sub={`When each driver works, on the carrier's clock (${zoneAbbr(data.tz)}). The Planner shows these as on shift and off duty, and warns when a load falls outside a shift.`} />
      {!access.ok ? <p className="tl-note">You can look at schedules. A driver manager or an admin sets them.</p> : null}
      <div className="pl-find">
        <LiveSearch path="/schedules" q={q} keep={thisWeek ? undefined : { week: data.week.start }} placeholder="Search a driver or code" label="Find a driver" />
        <span className="tl-sub">
          {data.unset > 0 ? <b>{data.unset} with no schedule</b> : null}
          {data.unset > 0 ? " (never flagged, not counted as available) · " : ""}
          {data.total} {data.total === 1 ? "driver" : "drivers"}
          {names.length === 0 ? <> {"·"} <Link href="/settings">Add terminals in Settings</Link></> : null}
        </span>
      </div>
      <nav className="pl-find" aria-label="Week">
        <b>
          {first.title} to {last.title}
        </b>
        <span className="tl-sub">
          <Link href={href(1, data.week.prev)}>Previous week</Link>
          {" · "}
          {thisWeek ? <span>This week</span> : <Link href={href(1, data.week.thisWeek)}>This week</Link>}
          {" · "}
          <Link href={href(1, data.week.next)}>Next week</Link>
        </span>
      </nav>
      {rows.length === 0 ? (
        <EmptyState icon="drivers" title={q ? "No driver matches" : "No drivers yet"}>{q ? "Try a name or a code." : "Add drivers on the Drivers page, then set their shifts here."}</EmptyState>
      ) : (
        <RosterTable rows={rows} extra={extra ? toRow(extra) : null} days={data.week.days} terminals={terminals} canClearHome={allowed == null} canEdit={access.ok} total={data.total} q={q} scope={scope} />
      )}
      <Pager page={data.page} pageSize={data.pageSize} total={data.total} hrefFor={(p) => href(p)} newer="Previous drivers" older="More drivers" />
    </>
  );
}
