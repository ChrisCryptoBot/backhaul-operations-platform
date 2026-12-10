import { scopeWords } from "@/lib/scope";
import Link from "next/link";
import React from "react";
import { currentTerminal } from "@/server/tl/terminal";
import { COMPLIANCE_FILTERS, SITTING_FILTERS, listTrailersPage, trailerFleetStats, trailerTerminalChoices } from "@/server/tl/trailers";
import { requirePage } from "@/server/tl/access";
import { canAny } from "@/lib/roles";
import { Pager } from "@/components/desk/pager";
import { asPage, nextSortParam } from "@/lib/paging";
import { PageHead, Stat } from "@/components/desk/ui";
import { DataTable, type Column, type Row, type SortHref } from "@/components/desk/data-table";
import { LiveForm } from "@/components/desk/live-form";
import { AddTrailer, TrailerRowActions } from "@/components/desk/trailer-forms";
import { unitUse } from "@/server/tl/plan";
import { EmptyState } from "@/components/desk/kit/states";
import { OWNERSHIPS } from "@/lib/trailer-forms";
import { TRAILER_STATUSES, statusLabel } from "@/lib/trailer-clearance";
import { TRAILER_TYPES, trailerLabel } from "@/truelane/constants/trailerData";
import { feet, shortDate } from "@/lib/desk-format";
import { CanGate } from "@/components/desk/kit/can-gate";
import { FleetMapPanel } from "@/components/desk/radar-map";
import { readRadarParams } from "@/lib/radar-points";
import { clampRadius, milesText } from "@/lib/radius";
import { DwellAdjust, DwellLine } from "@/components/desk/dwell";
import { getRadarData } from "@/server/tl/radar";
import { radarPoints } from "@/server/tl/radar-query";
import { unitsNear } from "@/server/tl/radar-near";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { getTrailerWhere } from "@/server/tl/whereabouts";
import { Tip } from "@/components/desk/kit/tooltip";
import { unitTip } from "@/lib/whereabouts";
import { papersCell } from "@/lib/papers";

export const metadata = { title: "Trailers · TrueLane" };

export const dynamic = "force-dynamic";

const COLUMNS: Column[] = [
  { key: "number", sortable: true, label: "Trailer", sticky: true, width: 110 },
  { key: "type", sortable: true, label: "Type", max: 120 },
  { key: "year", sortable: true, label: "Year", align: "num", priority: 3 },
  { key: "length", sortable: true, label: "Length", align: "num", priority: 2 },
  { key: "plate", label: "Plate", priority: 2 },
  { key: "ownership", label: "Ownership", priority: 3 },
  { key: "status", sortable: true, label: "Status" },
  { key: "terminal", sortable: true, label: "Terminal", max: 130 },
  { key: "hooked", label: "Hooked to", max: 90, priority: 2 },
  { key: "now", label: "On now", priority: 2 },
  { key: "sitting", sortable: true, label: "Sitting", max: 240 },
  { key: "papers", label: "Papers", max: 180 },
  { key: "registration", sortable: true, label: "Registration", priority: 3 },
  { key: "inspection", sortable: true, label: "Inspection", priority: 3 },
  { key: "act", label: "" }
];

type Params = { q?: string; sort?: string; page?: string; type?: string; status?: string; ownership?: string; compliance?: string; sitting?: string; archived?: string; near?: string; r?: string };

/** The trailer registry, a page at a time: search by number, plate or VIN, and filter by type, state, ownership, compliance, sitting and terminal (the header's). */
export default async function TrailersPage({ searchParams }: { searchParams?: Params }) {
  const me = await requirePage("read");
  const mayImport = canAny(me.role, me.grants, ["dispatch"]);
  const terminal = await currentTerminal();
  const type = TRAILER_TYPES.some((t) => t.value === searchParams?.type) ? searchParams?.type : undefined;
  const status = TRAILER_STATUSES.some((s) => s.key === searchParams?.status) ? searchParams?.status : undefined;
  const ownership = OWNERSHIPS.some((o) => o.key === searchParams?.ownership) ? searchParams?.ownership : undefined;
  const compliance = (COMPLIANCE_FILTERS as readonly string[]).includes(searchParams?.compliance ?? "") ? searchParams?.compliance : undefined;
  const sitting = (SITTING_FILTERS as readonly string[]).includes(searchParams?.sitting ?? "") ? searchParams?.sitting : undefined;
  const archived = searchParams?.archived === "1";
  const nearText = searchParams?.near?.trim() ?? "";
  const rGiven = searchParams?.r ? clampRadius(searchParams.r) : null;
  const near = nearText ? await unitsNear("trailers", nearText, rGiven, currentWorkspaceId(), terminal) : null;
  const nearOk = near && !("error" in near) ? near : null;
  const now = new Date();
  const [data, stats] = await Promise.all([
    listTrailersPage({ onlyIds: nearOk ? [...nearOk.miles.keys()] : undefined, q: searchParams?.q, sort: searchParams?.sort, page: asPage(searchParams?.page), terminal, type, status, ownership, compliance, sitting, archived }, now),
    trailerFleetStats(currentWorkspaceId(), terminal, now)
  ]);
  // Where each trailer on this page is, for the hover: read for these rows only.
  const whereOf = await getTrailerWhere(data.rows.map((t) => t.id), currentWorkspaceId(), now);
  const radar = await getRadarData(currentWorkspaceId(), terminal, now, { scope: "trailers" });
  const mapParams = readRadarParams((k) => (k === "kind" ? "trailer" : searchParams?.[k as "near" | "r"]));
  const points = await radarPoints(radar, mapParams);
  const columns: Column[] = nearOk ? [...COLUMNS.slice(0, 3), { key: "away", label: "Away", group: "Trailer", align: "num" }, ...COLUMNS.slice(3)] : COLUMNS;
  const sortParam = { key: data.sort.key as string, dir: data.sort.dir };
  const href = (p: { sort?: string | null; page?: number }) => {
    const u = new URLSearchParams();
    if (data.q) u.set("q", data.q);
    if (type) u.set("type", type);
    if (status) u.set("status", status);
    if (ownership) u.set("ownership", ownership);
    if (compliance) u.set("compliance", compliance);
    if (sitting) u.set("sitting", sitting);
    if (archived) u.set("archived", "1");
    if (nearText) u.set("near", nearText);
    if (nearText && searchParams?.r) u.set("r", searchParams.r);
    if (p.sort) u.set("sort", p.sort);
    if (p.page && p.page > 1) u.set("page", String(p.page));
    const s = u.toString();
    return s ? `/trailers?${s}` : "/trailers";
  };
  const sortHref: SortHref = (key) => ({ href: href({ sort: nextSortParam(sortParam, key) }), dir: sortParam.key === key ? (sortParam.dir === "asc" ? "asc" : "desc") : "none" });
  const expiry = (d: Date | null, lapsed: boolean) => (d ? <span className={lapsed ? "tone-neg" : ""}>{shortDate(d)}{lapsed ? " · lapsed" : ""}</span> : <span className="dim">—</span>);

  const rows: Row[] = data.rows.map((t) => ({
    id: t.id,
    href: `/trailers/${t.id}`,
    flag: t.blocker && !t.archived ? "bad" : undefined,
    search: [t.number, t.plate].filter(Boolean).join(" "),
    cells: {
      number: (
        <>
          {whereOf.has(t.id) ? (
            <Tip tip={unitTip(whereOf.get(t.id)!)}>
              <Link href={`/trailers/${t.id}`}><b>{t.number}</b></Link>
            </Tip>
          ) : (
            <Link href={`/trailers/${t.id}`}><b>{t.number}</b></Link>
          )}
          {t.archived ? <span className="tl-chip muted">Archived</span> : null}
          <span className="sub fold-2">{[feet(t.lengthFt), t.plate, t.hookedTo].filter((x) => x && x !== "—").join(" · ")}</span>
        </>
      ),
      papers: (() => {
        const p = papersCell([{ name: "Registration", expires: t.registrationExpiry }, { name: "Inspection", expires: t.inspectionExpiry }], now);
        return (
          <span className="t-st say" data-tone={p.tone === "muted" ? undefined : p.tone} title={p.title}>
            {p.text}
          </span>
        );
      })(),
      type: (
        <span title={[t.type ? trailerLabel(t.type) : null, t.year ? String(t.year) : null].filter(Boolean).join(" · ") || undefined}>
          {t.type ? trailerLabel(t.type) : <span className="dim">—</span>}
          {t.year ? <span className="fold-only">{t.year}</span> : null}
        </span>
      ),
      year: t.year ?? <span className="dim">—</span>,
      length: feet(t.lengthFt),
      away: nearOk?.miles.has(t.id) ? milesText(nearOk.miles.get(t.id)!) : "—",
      plate: t.plate ? `${t.plate}${t.plateState ? ` · ${t.plateState}` : ""}` : <span className="dim">—</span>,
      ownership: OWNERSHIPS.find((o) => o.key === t.ownership)?.label ?? t.ownership,
      status: t.status === "available" ? statusLabel(t.status) : <span className="tl-chip warn">{statusLabel(t.status)}</span>,
      terminal: t.terminal ?? <span className="dim">—</span>,
      hooked: t.hookedTo ?? <span className="dim">—</span>,
      now:
        t.onLoads.length === 0 ? (
          <span className="dim">—</span>
        ) : (
          <span title={t.onLoads.map((l) => l.loadNumber ?? "A load").join(", ")}>
            <Link href={`/loads/${t.onLoads[0]!.id}`}>{t.onLoads[0]!.loadNumber ?? "A load"}</Link>
            {t.onLoads.length > 1 ? <em className="more">+{t.onLoads.length - 1}</em> : null}
          </span>
        ),
      sitting: t.dwell ? (
        <span className="acts">
          <DwellLine compact d={t.dwell} freeHours={data.dwellTerms.freeHours} typed={t.dwellTyped} />
          <CanGate caps={["dispatch", "bill"]}>
            <DwellAdjust trailerId={t.id} number={t.number} d={t.dwell} typed={t.dwellTyped} freeHours={data.dwellTerms.freeHours} stayStartedAt={t.unhookedAt?.toISOString() ?? null} />
          </CanGate>
        </span>
      ) : (
        <span className="dim">—</span>
      ),
      registration: expiry(t.registrationExpiry, t.registrationExpiry != null && t.registrationExpiry.getTime() < now.getTime()),
      inspection: expiry(t.inspectionExpiry, t.inspectionExpiry != null && t.inspectionExpiry.getTime() < now.getTime()),
      act: (
        <CanGate caps={["dispatch"]}>
          <TrailerRowActions list trailer={{ id: t.id, number: t.number, archived: t.archived, open: t.onLoads.length }} />
        </CanGate>
      )
    }
  }));
  const filtered = Boolean(data.q || type || status || ownership || compliance || sitting || archived || nearText);
  const emptyTitle = archived && sitting ? "Archived trailers are not sitting" : filtered ? "No trailer matches" : "No trailers yet";
  const emptyBody = archived && sitting ? "Archived trailers are not sitting, hooked, or on loads. Clear the sitting filter or turn off Archived to see them." : filtered ? "Try another word or filter, or clear them." : "Add one, or import a spreadsheet of them.";

  const [use, terminals] = await Promise.all([unitUse("trailer"), trailerTerminalChoices()]);
  const table = (
    <>
      <div className="dt-toolbar">
        <LiveForm path="/trailers" label="Filter the trailers" className="audit-filters">
          {nearText ? <input type="hidden" name="near" value={nearText} /> : null}
          {nearText && searchParams?.r ? <input type="hidden" name="r" value={searchParams.r} /> : null}
          <input type="search" name="q" defaultValue={data.q} placeholder="Search number, plate or VIN…" aria-label="Search the trailers" autoComplete="off" className="audit-q" />
          <select name="type" defaultValue={type ?? ""} aria-label="Type">
            <option value="">Any type</option>
            {TRAILER_TYPES.map((t) => (
              <option key={t.value} value={t.value}>{t.label}</option>
            ))}
          </select>
          <select name="status" defaultValue={status ?? ""} aria-label="Status">
            <option value="">Any status</option>
            {TRAILER_STATUSES.map((s) => (
              <option key={s.key} value={s.key}>{s.label}</option>
            ))}
          </select>
          <select name="ownership" defaultValue={ownership ?? ""} aria-label="Ownership">
            <option value="">Any ownership</option>
            {OWNERSHIPS.map((o) => (
              <option key={o.key} value={o.key}>{o.label}</option>
            ))}
          </select>
          <select name="compliance" defaultValue={compliance ?? ""} aria-label="Papers">
            <option value="">Any papers</option>
            <option value="lapsed">Lapsed</option>
            <option value="soon">Due soon</option>
            <option value="ok">All good</option>
          </select>
          <select name="sitting" defaultValue={sitting ?? ""} aria-label="Sitting">
            <option value="">Any dwell / hook</option>
            <option value="over">Past free time</option>
            <option value="hooked">Hooked</option>
            <option value="loaded">On a load</option>
            <option value="dropped">Dropped</option>
          </select>
          <label className="dlg-check" style={{ whiteSpace: "nowrap" }}>
            <input type="checkbox" name="archived" value="1" defaultChecked={archived} /> Archived
          </label>
          {filtered ? <Link href="/trailers" className="tl-btn ghost sm" replace>Clear</Link> : null}
        </LiveForm>
        <span className="dt-spacer" />
        <span className="dt-count">{data.total.toLocaleString("en-US")} {data.total === 1 ? "trailer" : "trailers"}</span>
      </div>
      <DataTable id="trailers-table" label="Trailers" columns={columns} rows={rows} sortHref={sortHref} empty={<EmptyState icon="trailers" title={emptyTitle}>{emptyBody}</EmptyState>} />
      <Pager page={data.page} pageSize={data.pageSize} total={data.total} hrefFor={(n) => href({ sort: searchParams?.sort, page: n })} newer="Previous" older="Next" />
    </>
  );
  const showMap = radar.trailers.length > 0 || radar.connected;
  const exportQs = href({ sort: searchParams?.sort }).split("?")[1] ?? "";
  return (
    <>
      <PageHead title="Trailers" sub={`${scopeWords(terminal) ? `${scopeWords(terminal)}. ` : ""}Every trailer: its number, plate and papers, where it is, which tractor pulls it and what it is on. A trailer in the shop, out of service or with a lapsed date is kept off loads.`}>
        <a className="tl-btn" href={`/export/trailers${exportQs ? `?${exportQs}` : ""}`}>Export CSV</a>
        {mayImport ? <Link href="/trailers/import" className="tl-btn">Import from a file</Link> : null}
        <CanGate caps={["dispatch"]}>
          <AddTrailer use={use} terminals={terminals} />
        </CanGate>
      </PageHead>
      <div className="tl-grid cols-6">
        <Stat label="In service" value={stats.inService.toLocaleString("en-US")} href="/trailers" active={!sitting && !archived} />
        <Stat label="Hooked" value={stats.hooked.toLocaleString("en-US")} sub={`${stats.hookedPct}% of in service`} href="/trailers?sitting=hooked" active={sitting === "hooked"} />
        <Stat label="On a load" value={stats.onLoad.toLocaleString("en-US")} sub={`${stats.onLoadPct}% of in service`} tone={stats.onLoad > 0 ? "ok" : undefined} href="/trailers?sitting=loaded" active={sitting === "loaded"} />
        <Stat label="Dropped" value={stats.dropped.toLocaleString("en-US")} href="/trailers?sitting=dropped" active={sitting === "dropped"} />
        <Stat label="Past free time" value={stats.pastFree.toLocaleString("en-US")} sub={stats.waivedPastFree > 0 ? `${stats.waivedPastFree.toLocaleString("en-US")} waived` : "Over free hours"} tone={stats.pastFree - stats.waivedPastFree > 0 ? "warn" : undefined} href="/trailers?sitting=over" active={sitting === "over"} />
        <Stat label="Trailers per tractor" value={stats.trailersPerTractor == null ? "—" : stats.trailersPerTractor.toFixed(1)} sub={`${stats.tractors.toLocaleString("en-US")} ${stats.tractors === 1 ? "tractor" : "tractors"}`} />
      </div>
      {showMap ? <FleetMapPanel initial={points} kind="trailer" params={{ near: nearText, r: nearOk?.radius ?? rGiven ?? 50, rGiven: rGiven != null }} fullHref={`/fleet/map?kind=trailer${nearText ? `&near=${encodeURIComponent(nearText)}${rGiven ? `&r=${rGiven}` : ""}` : ""}`}>{table}</FleetMapPanel> : table}
    </>
  );
}
