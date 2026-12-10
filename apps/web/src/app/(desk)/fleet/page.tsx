import { scopeWords } from "@/lib/scope";
import Link from "next/link";
import React from "react";
import { listTrucksPage } from "@/server/tl/fleet-list";
import { Pager } from "@/components/desk/pager";
import { asPage, nextSortParam } from "@/lib/paging";
import { PageHead } from "@/components/desk/ui";
import { DataTable, type Column, type Row, type SortHref } from "@/components/desk/data-table";
import { DataTableTools } from "@/components/desk/data-table-tools";
import { AddTruck, TruckRowActions } from "@/components/desk/fleet-forms";
import { unitUse } from "@/server/tl/plan";
import { EmptyState } from "@/components/desk/kit/states";
import { miles, perGallon, perMile, usd } from "@/lib/desk-format";
import { currentTerminal } from "@/server/tl/terminal";
import { partnerState } from "@/server/partners/call";
import { SyncEldButton } from "@/components/desk/partner-actions";
import { CanGate } from "@/components/desk/kit/can-gate";
import { FleetMapPanel } from "@/components/desk/radar-map";
import { readRadarParams } from "@/lib/radar-points";
import { clampRadius, milesText } from "@/lib/radius";
import { getRadarData, type RadarTractor } from "@/server/tl/radar";
import { radarPoints } from "@/server/tl/radar-query";
import { unitsNear } from "@/server/tl/radar-near";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { getTruckWhere } from "@/server/tl/whereabouts";
import { Tip } from "@/components/desk/kit/tooltip";
import { fixAge, unitTip } from "@/lib/whereabouts";
import { ageWords, durationText } from "@/lib/telematics";
import { requirePage } from "@/server/tl/access";
import { canAny } from "@/lib/roles";
import { truckTerminalChoices } from "@/server/tl/fleet";

export const metadata = { title: "Trucks · TrueLane" };

/** Q2 = C (Trucks review): the cost profile and the floors it sets are seen with dispatch or billing_details, as on Quote. */
const MONEY_COLUMNS = new Set(["fuel", "planned", "breakEven", "survival", "detention"]);

const COLUMNS: Column[] = [
  { key: "truck", sortable: true, label: "Truck", sticky: true, width: 120 },
  { key: "make", label: "Make and model", max: 200, priority: 2 },
  { key: "type", sortable: true, label: "Type", max: 110 },
  { key: "terminal", label: "Terminal", max: 130 },
  { key: "mpg", sortable: true, label: "MPG", align: "num" },
  { key: "fuel", sortable: true, label: "Fuel price", align: "num", priority: 3 },
  { key: "planned", sortable: true, label: "Miles a month", align: "num", priority: 3 },
  { key: "breakEven", sortable: true, label: "Break-even", align: "num" },
  { key: "survival", sortable: true, label: "Survival", align: "num" },
  { key: "detention", sortable: true, label: "Detention", align: "num", priority: 3 },
  { key: "idle", label: "Idling", max: 170, priority: 2 },
  { key: "loads", label: "Loads", align: "num", priority: 3 },
  { key: "open", label: "Open loads", align: "num" },
  { key: "act", label: "" }
];

const makeOf = (t: { make?: string | null; model?: string | null; year?: number | string | null }) => [t.make, t.model, t.year].filter(Boolean).join(" ") || null;
const archetypeOf = (t: { archetype?: string | null }) => t.archetype?.replace("_", " ") ?? "no cost profile";

/** The Idling cell beside a cash figure: the exact time (Trucks review m7), not the rounded age the radar strip uses. */
const idleText = (l: NonNullable<RadarTractor["idle"]>) => (l.cashLost != null ? `${durationText(l.minutes)} · ${usd(-l.cashLost, 2)}` : durationText(l.minutes));

/** What standing with the engine on has cost. From an old fix it is what was read then, not an alarm for now: no tone, and the title says how old. */
function idleCell(u: RadarTractor | undefined) {
  if (!u?.idle) return <span className="dim">—</span>;
  const age = fixAge(u.locatedAt, Date.now());
  return (
    <span className="t-st say" data-tone={age?.old ? undefined : "warn"} title={age?.old ? `From a position ${ageWords(age.minutes)} old. ${u.idle.sentence}` : u.idle.sentence}>
      {idleText(u.idle)}
    </span>
  );
}

export default async function FleetPage({ searchParams }: { searchParams?: { q?: string; sort?: string; page?: string; near?: string; r?: string } }) {
  // Read a page at a time: the database searches, sorts and counts, so a fleet of thousands opens as fast as a fleet of three.
  const me = await requirePage("read");
  const seesCost = canAny(me.role, me.grants, ["dispatch", "billing_details"]);
  const mayImport = canAny(me.role, me.grants, ["dispatch"]);
  const terminal = await currentTerminal();
  const eld = await partnerState("eld");
  // A search by place ("75201", "Dallas, TX", "TX") narrows the table and the map to the trucks within a radius of it.
  const nearText = searchParams?.near?.trim() ?? "";
  const rGiven = searchParams?.r ? clampRadius(searchParams.r) : null;
  const near = nearText ? await unitsNear("trucks", nearText, rGiven, currentWorkspaceId(), terminal) : null;
  const nearOk = near && !("error" in near) ? near : null;
  const pageData = await listTrucksPage({ q: searchParams?.q, sort: searchParams?.sort, page: asPage(searchParams?.page), terminal, onlyIds: nearOk ? [...nearOk.miles.keys()] : undefined, seesCost });
  // Where every tractor is and what standing with the engine on is costing: one read for the strip and the Idling cell.
  const radar = await getRadarData(currentWorkspaceId(), terminal, new Date(), { scope: "tractors" });
  const radarOf = new Map(radar.tractors.map((u) => [u.id, u]));
  const mapParams = readRadarParams((k) => (k === "kind" ? "tractor" : searchParams?.[k as "near" | "r"]));
  const points = await radarPoints(radar, mapParams);
  const shown = seesCost ? COLUMNS : COLUMNS.filter((c) => !MONEY_COLUMNS.has(c.key));
  const columns: Column[] = nearOk ? [...shown.slice(0, 3), { key: "away", label: "Away", group: "Truck", align: "num" }, ...shown.slice(3)] : shown;
  const trucks = pageData.rows;
  // Where each truck on this page is, for the hover: read for these rows only.
  const whereOf = await getTruckWhere(trucks.map((t) => t.id), currentWorkspaceId(), terminal);
  // Trucks review m4: the sort in force, the default included, so the header says which way it runs and the first click turns it, as on Drivers.
  const sortParam = { key: pageData.sort.key as string, dir: pageData.sort.dir };
  const href = (p: { sort?: string | null; page?: number }) => {
    const q = new URLSearchParams();
    if (pageData.q) q.set("q", pageData.q);
    if (nearText) q.set("near", nearText);
    if (nearText && searchParams?.r) q.set("r", searchParams.r);
    if (p.sort) q.set("sort", p.sort);
    if (p.page && p.page > 1) q.set("page", String(p.page));
    const s = q.toString();
    return s ? `/fleet?${s}` : "/fleet";
  };
  const sortHref: SortHref = (key) => ({ href: href({ sort: nextSortParam(sortParam, key) }), dir: sortParam?.key === key ? (sortParam.dir === "asc" ? "asc" : "desc") : "none" });
  const rows: Row[] = trucks.map((t) => ({
    id: t.id,
    href: `/fleet/${t.id}`,
    search: [t.name, t.type, t.make, t.model].filter(Boolean).join(" "),
    cells: {
      truck: (
        <>
          {whereOf.has(t.id) ? (
            <Tip tip={unitTip(whereOf.get(t.id)!)}>
              <Link href={`/fleet/${t.id}`}><b>{t.name}</b></Link>
            </Tip>
          ) : (
            <Link href={`/fleet/${t.id}`}><b>{t.name}</b></Link>
          )}
          {t.archived ? <span className="tl-chip muted">Archived</span> : null}
          <span className="sub fold-2">{makeOf(t) ?? archetypeOf(t)}</span>
        </>
      ),
      make: <span className="cut q" title={[makeOf(t), archetypeOf(t)].filter(Boolean).join(" · ")}>{makeOf(t) ?? archetypeOf(t)}</span>,
      type: t.type?.replace("_", " ") ?? "—",
      terminal: t.terminal ?? <span className="dim">—</span>,
      away: nearOk?.miles.has(t.id) ? milesText(nearOk.miles.get(t.id)!) : "—",
      mpg: t.mpg ?? "—",
      fuel: perGallon(t.fuelPrice),
      planned: miles(t.monthlyMiles),
      breakEven: perMile(t.breakEvenRpm),
      survival: perMile(t.survivalFloorRpm),
      detention: t.detentionRate != null ? `${usd(t.detentionRate)}/h` : <span className="dim">none</span>,
      idle: idleCell(radarOf.get(t.id)),
      loads: t.loads,
      open: t.open,
      act: (
        <CanGate caps={["dispatch"]}>
          <TruckRowActions list truck={{ id: t.id, name: t.name, archived: t.archived, open: t.open }} />
        </CanGate>
      )
    }
  }));

  const use = await unitUse("truck");
  const terminals = await truckTerminalChoices();
  const table = (
    <>
      <DataTableTools tableId="trucks-table" total={pageData.total} placeholder="Search trucks…" server={{ path: "/fleet", q: pageData.q, keep: { ...(searchParams?.sort ? { sort: searchParams.sort } : {}), ...(nearText ? { near: nearText } : {}), ...(nearText && searchParams?.r ? { r: searchParams.r } : {}) } }} />
      <DataTable id="trucks-table" label="Trucks" columns={columns} rows={rows} sortHref={sortHref} empty={pageData.q || nearText ? <EmptyState icon="trucks" title="No truck matches">Nothing on this desk matches {pageData.q ? `“${pageData.q}”` : "that place"}{nearText && pageData.q ? " near there" : ""}. Clear the search to see every truck.</EmptyState> : <EmptyState icon="trucks" title="No trucks yet">A truck and its cost profile set the floor every load is measured against.</EmptyState>} />
      <Pager page={pageData.page} pageSize={pageData.pageSize} total={pageData.total} hrefFor={(n) => href({ sort: searchParams?.sort, page: n })} newer="Previous" older="Next" />
    </>
  );
  const showMap = radar.tractors.length > 0 || radar.connected;
  return (
    <>
      <PageHead title="Trucks" sub={`${scopeWords(terminal) ? `${scopeWords(terminal)}. ` : ""}${seesCost ? "Each truck's break-even floor, from its own cost profile. Every verdict on the Loads screen is measured against it. Open a truck to change its costs and see the floor move." : "Each truck, where it is and what it is on."}`}>
        <CanGate caps={["dispatch"]}>
          <SyncEldButton reason={eld.reason} hideReason />
        </CanGate>
        {/* Trucks review m6: a link is not switched off by CanGate's fieldset, so it is left out for someone who may not import. */}
        {mayImport ? <Link href="/fleet/import" className="tl-btn">Import from a file</Link> : null}
        <CanGate caps={["dispatch"]}>
          <AddTruck use={use} terminals={terminals} />
        </CanGate>
      </PageHead>
      {eld.reason ? <p className="tl-note t-lede">{eld.reason}</p> : null}
      {showMap ? <FleetMapPanel initial={points} kind="tractor" params={{ near: nearText, r: nearOk?.radius ?? rGiven ?? 50, rGiven: rGiven != null }} fullHref={`/fleet/map?kind=tractor${nearText ? `&near=${encodeURIComponent(nearText)}${rGiven ? `&r=${rGiven}` : ""}` : ""}`}>{table}</FleetMapPanel> : table}
      {seesCost ? <p className="tl-note t-lede">
        The break-even floor is cost per mile before fuel (fixed costs spread over planned miles, plus maintenance and tires). The verdict adds fuel for the load&apos;s own miles.
      </p> : null}
    </>
  );
}
