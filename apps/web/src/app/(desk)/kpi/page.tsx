import { termList } from "@/lib/scope";
import Link from "next/link";
import React from "react";
import { getDeskKpi } from "@/server/tl/kpi";
import { Card, PageHead, Tabs } from "@/components/desk/ui";
import { CompareSwitch } from "@/components/desk/kpi/parts";
import { LiveForm } from "@/components/desk/live-form";
import { EmptyState } from "@/components/desk/kit/states";
import { KpiMatrix } from "@/components/desk/kpi/matrix";
import { KpiChoice } from "@/components/desk/kpi/choice";
import { DriverLeaderboard } from "@/components/desk/kpi/leaderboard";
import { Bullets } from "@/components/desk/kpi/bullets";
import { DeadheadBars, VarianceHistogram } from "@/components/desk/kpi/distribution";
import { GrowthColumns, MonthlyBars, SmallMultiples } from "@/components/desk/kpi/trends";
import { ReasonsCard } from "@/components/desk/kpi/reasons";
import { FuelSurchargeCard, MixCard, ServiceCard, TenderCard, TruckEmptyCard } from "@/components/desk/kpi/operations";
import { checkAccess } from "@/server/tl/access";
import { hasFilters, kpiHref, parseKpiParams } from "@/lib/kpi-params";
import { KPI_PERIODS, windowLabel } from "@/lib/kpi-periods";
import { usd } from "@/lib/desk-format";
import { getLeakLedger } from "@/server/tl/leaks";
import { getKpiCash } from "@/server/tl/cash";
import { CashCard } from "@/components/desk/kpi/cash";
import { getImportedHistory } from "@/server/tl/tracker-import";
import { ImportedHistoryCard } from "@/components/desk/kpi/imported-history";
import { currentAllowed } from "@/server/tl/scope";
import { currentTerminal } from "@/server/tl/terminal";

export const metadata = { title: "KPI dashboard · TrueLane" };

const FILTER_LABEL = { lane: "Lane", broker: "Customer", driver: "Driver", truck: "Truck" } as const;

export default async function KpiPage({ searchParams }: { searchParams?: Record<string, string | string[] | undefined> }) {
  const params = parseKpiParams(searchParams);
  // Everything on this page is for the terminals in view (the header's scope, inside what the person may see).
  const scope = termList(await currentTerminal());
  const [k, fuelAccess, billAccess, arAccess] = await Promise.all([getDeskKpi({ period: params.period, compare: params.compare, filters: params.filters, terminals: scope }), checkAccess("quote", "figures"), checkAccess("bill"), checkAccess("figures")]);
  // The headline from the Leak Ledger, for the billing office only, and only on the unfiltered dashboard.
  // The carrier's own imported weekly history belongs to no terminal, so it is shown to people who can see every terminal, on the unfiltered dashboard.
  const history = !hasFilters(params.filters) && (await currentAllowed()) == null ? await getImportedHistory() : null;
  const leaks = billAccess.ok && !hasFilters(params.filters) ? await getLeakLedger({ period: params.period, compare: params.compare, terminals: scope }) : null;
  // Cash beside gross (Wave 6 step 4), for the billing office only; it follows the filters and the terminals in view, invoice by invoice.
  const cash = billAccess.ok ? await getKpiCash({ period: params.period, compare: params.compare, filters: params.filters, terminals: scope }) : null;
  const href = (over: Partial<typeof params>) => kpiHref("/kpi", params, over);
  // A big fleet's driver chart shows the best and the worst ten; "All drivers" opens the rest.
  const allDrivers = searchParams?.alldrivers === "1";
  const csv = (kind: string) => kpiHref(`/export/${kind}`, params);

  return (
    <>
      <PageHead title="KPI dashboard" sub="Revenue, miles, empty miles, market and money owed, computed from the loads with the same math the phone uses.">
        <Link href={kpiHref("/kpi/report", params)} className="tl-btn">Management report</Link>
        <Link href="/kpi/quotes" className="tl-btn">Quote decisions</Link>
        <details className="menu">
          <summary className="tl-btn">Export CSV</summary>
          <div className="menu-pop">
            <a href={csv("kpi-drivers")}>Drivers</a>
            <a href={csv("kpi-lanes")}>Lanes</a>
            <a href={csv("kpi-trucks")}>Trucks (empty miles)</a>
            <a href={csv("kpi-weeks")}>Twelve weeks</a>
            {billAccess.ok ? <a href={csv("kpi-cash")}>Cash beside gross</a> : null}
          </div>
        </details>
      </PageHead>

      <div className="kbar">
        <Tabs active={params.period} hrefFor={(key) => href({ period: key as typeof params.period })} items={KPI_PERIODS} />
        {params.period !== "all" ? (
          <CompareSwitch on={params.compare} href={href({ compare: !params.compare })} />
        ) : null}
        <LiveForm path="/kpi" label="Filter the dashboard" className="kfilters">
          {params.period !== "4w" ? <input type="hidden" name="period" value={params.period} /> : null}
          {!params.compare ? <input type="hidden" name="compare" value="off" /> : null}
          {params.dh === "miles" ? <input type="hidden" name="dh" value="miles" /> : null}
          {(Object.keys(FILTER_LABEL) as Array<keyof typeof FILTER_LABEL>).map((f) => (
            <KpiChoice key={`${f}:${params.filters[f] ?? ""}`} field={f} label={FILTER_LABEL[f]} plural={`${FILTER_LABEL[f].toLowerCase()}s`} value={params.filters[f] ?? ""} period={params.period} />
          ))}
          {hasFilters(params.filters) ? <Link href={href({ filters: {} })} replace className="tl-btn ghost sm">Clear filters</Link> : null}
        </LiveForm>
      </div>
      <p className="t-period">
        {windowLabel(k.window)}
        {k.previous ? ` · compared with ${windowLabel(k.previous)}` : ""}
        {hasFilters(params.filters) ? ` · ${Object.entries(params.filters).map(([f, v]) => `${FILTER_LABEL[f as keyof typeof FILTER_LABEL]}: ${v}`).join(", ")}` : ""}
      </p>

      {leaks && leaks.current.total + leaks.openDwell.dollars > 0 ? (
        <p className="kleak t-lede">
          <Link href={kpiHref("/leaks", params)}>Leak ledger</Link>: <b>{usd(leaks.current.total)}</b> leaked in this period
          {leaks.prior ? ` (${usd(leaks.prior.total)} in the period before)` : ""}
          {leaks.openDwell.dollars > 0 ? `, and ${usd(leaks.openDwell.dollars)} of trailer dwell sitting right now` : ""}
          {leaks.current.unpriced > 0 ? `. ${leaks.current.unpriced} items could not be priced.` : "."}
        </p>
      ) : null}

      {k.current.loads === 0 ? (
        <>
        {cash ? <CashCard cash={cash} gross={k.current.gross} /> : null}
        <EmptyState icon="chart" title="No finished loads here">
          Nothing finished in this period{hasFilters(params.filters) ? " with those filters" : ""}. Try All time{hasFilters(params.filters) ? ", or clear the filters" : ""}.
        </EmptyState>
        </>
      ) : (
        <div className="kstack">
          <KpiMatrix k={k} />
          {cash ? <CashCard cash={cash} gross={k.current.gross} /> : null}

          {/* Two columns that each close up on their own, so a short chart beside a tall one leaves no hole. */}
          <div className="tl-grid cols-2 k-cols">
            <div className="kstack">
              <SmallMultiples k={k} />
              <DriverLeaderboard drivers={k.drivers} thresholds={k.thresholds} mode={params.dh} hrefFor={(dh) => href({ dh })} all={allDrivers} allHref={`${href({})}${href({}).includes("?") ? "&" : "?"}alldrivers=1`} />
              <VarianceHistogram k={k} />
              <ReasonsCard k={k} />
              <ServiceCard k={k} />
              <TenderCard k={k} />
            </div>
            <div className="kstack">
              <GrowthColumns k={k} />
              <Bullets k={k} />
              <DeadheadBars k={k} />
              <MonthlyBars k={k} />
              <FuelSurchargeCard k={k} canRead={fuelAccess.ok} />
              <TruckEmptyCard k={k} />
            </div>
          </div>

          <MixCard k={k} />

        </div>
      )}

      <Card title="Open now" className="tl-card">
        <ul className="kopen">
          <li>
            <Link href="/dispatch">Needs a driver</Link>
            <span className="v">{k.pipeline.needsDriver}</span>
          </li>
          <li>
            <Link href="/dispatch">Sent, waiting for an answer</Link>
            <span className="v">{k.pipeline.sent}</span>
          </li>
          <li>
            <Link href="/loads">On the road</Link>
            <span className="v">{k.pipeline.onTheRoad}</span>
          </li>
          <li>
            <Link href="/loads">Open loads below your cost</Link>
            <span className="v">{k.verdictMix.reject}</span>
          </li>
          {/* What customers still owe is for someone with figures (Chris, Invoices Q-1A). */}
          {arAccess.ok ? (
          <li>
            <Link href="/invoices">Still out</Link>
            <span className={`v${k.aging.overdueCount > 0 ? " bad" : ""}`}>
              {k.aging.count === 0 ? "nothing" : `${usd(k.aging.totalOutstanding)} · ${k.aging.overdueCount > 0 ? `${k.aging.overdueCount} overdue${k.aging.oldestDaysOverdue != null ? `, oldest ${k.aging.oldestDaysOverdue} days` : ""}` : "none overdue"}`}
            </span>
          </li>
          ) : null}
        </ul>
        <p className="tl-note t-after">
          The scorecards for <Link href="/lanes">each lane</Link> and <Link href="/customers">each customer</Link> are on their own pages.
        </p>
      </Card>
      {history ? <ImportedHistoryCard h={history} /> : null}
    </>
  );
}
