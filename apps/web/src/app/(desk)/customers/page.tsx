import { currentWorkspaceId } from "@/server/tl/workspace";
import { checkAccess } from "@/server/tl/access";
import { termList } from "@/lib/scope";
import { currentTerminal } from "@/server/tl/terminal";
import Link from "next/link";
import React from "react";
import { NO_CUSTOMER, emptyBrokerKpi, getDeskKpi } from "@/server/tl/kpi";
import { customerList } from "@/lib/customer-list";
import { listCustomerRecordsInScope } from "@/server/tl/customers";
import { PageHead, Tabs } from "@/components/desk/ui";
import { ChartFrame } from "@/components/desk/kpi/parts";
import { DataTable, type Column, type Row, type SortHref } from "@/components/desk/data-table";
import { Pager } from "@/components/desk/pager";
import { listPage } from "@/lib/list-page";
import { asPage, nextSortParam } from "@/lib/paging";
import { DataTableTools } from "@/components/desk/data-table-tools";
import { kindLabel } from "@/lib/customer";
import { storedAuthority } from "@/lib/stored-authority";
import { StoredAuthorityChip } from "@/components/desk/stored-authority";
import { workspaceTimezone } from "@/server/tl/zone";
import { parseKpiParams } from "@/lib/kpi-params";
import { KPI_PERIODS, windowLabel } from "@/lib/kpi-periods";
import { pct, perMile, signedPct, usd } from "@/lib/desk-format";

export const metadata = { title: "Customers · TrueLane" };

export const dynamic = "force-dynamic";

const COLUMNS: Column[] = [
  { key: "broker", sortable: true, label: "Customer", sticky: true, width: 200, max: 200 },
  { key: "kind", sortable: true, label: "Kind", priority: 3 },
  { key: "mc", label: "MC", priority: 3 },
  { key: "authority", label: "Authority", priority: 2 },
  { key: "terms", sortable: true, label: "Terms", align: "num", priority: 3 },
  { key: "loads", sortable: true, label: "Loads", align: "num" },
  { key: "gross", sortable: true, label: "Gross", align: "num" },
  { key: "rpm", sortable: true, label: "Per mile", align: "num" },
  { key: "market", sortable: true, label: "Against market", align: "num" },
  { key: "pay", sortable: true, label: "Days to pay", align: "num" },
  { key: "wait", sortable: true, label: "Wait at a stop", align: "num", priority: 2 },
  { key: "ontime", sortable: true, label: "On time", align: "num" },
  { key: "lead", sortable: true, label: "Books ahead", align: "num", priority: 3 },
  { key: "rolled", sortable: true, label: "Rolled", align: "num", priority: 2 },
  { key: "lost", sortable: true, label: "Fell through", align: "num", priority: 2 }
];

/** Who the loads are for: what each customer pays, how fast, and how often a load falls through, with the record (kind, MC, terms) beside it. */
export default async function CustomersPage({ searchParams }: { searchParams?: Record<string, string | string[] | undefined> }) {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const params = parseKpiParams({ ...searchParams, period: searchParams?.period ?? "all" });
  const terminal = await currentTerminal();
  const [k, records] = await Promise.all([getDeskKpi({ period: params.period, compare: false, terminals: termList(terminal) }), listCustomerRecordsInScope(terminal)]);
  // The file is the list on screen: this period (named even when it is All, the export's own default being four weeks), this search and this order.
  const exportQuery = new URLSearchParams({ period: params.period, ...(one(searchParams?.q)?.trim() ? { q: one(searchParams?.q)!.trim() } : {}), ...(one(searchParams?.sort) ? { sort: one(searchParams?.sort)! } : {}) }).toString();
  const zone = await workspaceTimezone(currentWorkspaceId());
  const canAdd = (await checkAccess("dispatch", "billing_details")).ok;
  const now = new Date();

  // Every customer with finished loads in the period, and every customer with a record even when it has none yet. A big fleet has hundreds: searched, sorted and paged on the server.
  const { all, recordOf, sorters, text } = customerList(k.brokers, records, emptyBrokerKpi);
  const list = listPage(all, { q: one(searchParams?.q), sort: one(searchParams?.sort), page: asPage(one(searchParams?.page)), text, sorters });
  const href = (over: { sort?: string | null; page?: number }) => {
    const u = new URLSearchParams();
    if (params.period !== "all") u.set("period", params.period);
    if (list.q) u.set("q", list.q);
    const sort = "sort" in over ? over.sort : one(searchParams?.sort);
    if (sort) u.set("sort", sort);
    if (over.page && over.page > 1) u.set("page", String(over.page));
    const s = u.toString();
    return s ? `/customers?${s}` : "/customers";
  };
  const sortHref: SortHref = (key) => ({ href: href({ sort: nextSortParam(list.sort, key) }), dir: list.sort?.key === key ? list.sort.dir : "none" });

  const rows: Row[] = list.rows.map((b) => {
    const rec = recordOf(b);
    // The KPI's bucket for loads with no customer named is not a customer: nothing to open or add.
    const none = !rec && b.name === NO_CUSTOMER;
    const to = rec ? `/customers/${rec.id}` : none ? undefined : `/customers/new?name=${encodeURIComponent(b.name)}`;
    return {
      id: b.name,
      href: to,
      search: [b.name, rec?.mcNumber, rec ? kindLabel(rec.kind) : null].filter(Boolean).join(" "),
      cells: {
        broker: to ? (
          <Link className="cut" href={to} title={[b.name, rec?.mcNumber ? `MC ${rec.mcNumber}` : null].filter(Boolean).join(" · ")}>
            {b.name}
          </Link>
        ) : (
          <span className="cut dim" title="Loads with no customer named">{b.name}</span>
        ),
        kind: rec ? kindLabel(rec.kind) : <span className="dim">{none ? "—" : "no details yet"}</span>,
        mc: rec?.mcNumber ?? <span className="dim">{none ? "—" : "Not on file"}</span>,
        // Only a record with an MC has an authority to show; a shipper has none.
        authority: rec?.mcNumber ? <StoredAuthorityChip a={storedAuthority(rec, now)} zone={zone} short /> : <span className="dim">—</span>,
        terms: rec?.defaultPayTermsDays != null ? `Net ${rec.defaultPayTermsDays}` : <span className="dim">—</span>,
        // The count is the way to their loads.
        loads: b.loads > 0 && !none ? <Link href={`/loads?view=history&q=${encodeURIComponent(b.name)}`} title={`${b.name}'s loads`}>{b.loads}</Link> : <span className="dim">0</span>,
        gross: usd(b.gross),
        rpm: perMile(b.rpm),
        market: b.marketVariancePct == null ? <span className="dim">no market rate</span> : <span className={b.marketVariancePct < 0 ? "tone-neg" : "tone-pos"}>{signedPct(b.marketVariancePct)}</span>,
        pay: b.avgDaysToPay == null ? <span className="dim">—</span> : `${b.avgDaysToPay.toFixed(1)} days`,
        wait: b.avgWaitMinutes == null ? <span className="dim">—</span> : `${b.avgWaitMinutes.toFixed(0)} min`,
        ontime: b.onTimeArrivals == null ? <span className="dim">—</span> : <span className={b.onTimeArrivals < 0.9 ? "tone-warn" : ""} title={`${b.arrivalStops} stops with an arrival and a window`}>{pct(b.onTimeArrivals, 0)}</span>,
        lead: b.leadDays == null ? <span className="dim">—</span> : `${b.leadDays.toFixed(1)} days`,
        rolled: b.rolled > 0 ? <span className="tone-warn">{b.rolled}</span> : <span className="dim">0</span>,
        lost: b.lost > 0 ? <span className="tone-warn">{b.lost}</span> : <span className="dim">0</span>
      }
    };
  });

  const slow = [...k.brokers].filter((b) => b.avgDaysToPay != null).sort((a, b) => b.avgDaysToPay! - a.avgDaysToPay!)[0];
  return (
    <>
      <PageHead title="Customers" sub="Who the loads are for: what each pays, how fast, and how often a load falls through. Open one for its record and its history.">
        <a className="tl-btn" href={`/export/kpi-brokers?${exportQuery}`}>Export CSV</a>
        {/* Adding a record is dispatch's and billing's: a Viewer or a Driver manager would open a form they cannot save. */}
        {canAdd ? <Link href="/customers/new" className="tl-btn primary">Add a customer</Link> : null}
      </PageHead>
      <Tabs active={params.period} hrefFor={(key) => (key === "all" ? "/customers" : `/customers?period=${key}`)} items={KPI_PERIODS} />
      <p className="t-period">{windowLabel(k.window)}</p>
      <ChartFrame
        title="Customer scorecard"
        unit="finished loads in the period, by customer"
        empty={all.length === 0 ? "No finished loads in this period." : undefined}
        caption={slow ? `${slow.name} is the slowest to pay: ${slow.avgDaysToPay!.toFixed(1)} days on average over ${slow.paidLoads} paid ${slow.paidLoads === 1 ? "invoice" : "invoices"}.` : "No paid invoices in this period to measure payment speed."}
        formula="Against market is (Σ all-in pay − Σ market total) ÷ Σ market total over the customer's loads that carry a market rate. Days to pay is invoice to payment on paid invoices. On time is the share of the customer's stops reached by the time the window closed, over stops with an arrival and a window (the SLA). Books ahead is the mean days from booking to pickup. Rolled is loads moved to a new pickup time in the period. Wait is the mean recorded wait at a stop. Fell through counts cancelled loads and TONUs.">
        <DataTableTools tableId="brokers-table" total={list.total} placeholder="Search customers…" server={{ path: "/customers", q: list.q, keep: { ...(params.period !== "all" ? { period: params.period } : {}), ...(list.sort ? { sort: `${list.sort.dir === "desc" ? "-" : ""}${list.sort.key}` } : {}) } }} />
        <DataTable id="brokers-table" label="Customer scorecard" columns={COLUMNS} rows={rows} sortHref={sortHref} />
        <Pager page={list.page} pageSize={list.pageSize} total={list.total} hrefFor={(n) => href({ page: n })} newer="Previous" older="Next" />
      </ChartFrame>
    </>
  );
}
