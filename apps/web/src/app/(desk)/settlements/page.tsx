import Link from "next/link";
import React from "react";
import { DataTable, type Column, type Row } from "@/components/desk/data-table";
import { ReadOnlyBanner } from "@/components/desk/kit/read-only";
import { EmptyState } from "@/components/desk/kit/states";
import { Pager } from "@/components/desk/pager";
import { ReceiptQueue } from "@/components/desk/receipt-queue";
import { StartAllStatements, StartStatement } from "@/components/desk/settlement-forms";
import { Card, PageHead, Stat, Tabs } from "@/components/desk/ui";
import { LiveForm } from "@/components/desk/live-form";
import { DateInput } from "@/components/desk/date-input";
import { isFiltered, parseStatementFilter, statementFilterParams } from "@/lib/statement-filter";
import { dayYear, shortDate, usd } from "@/lib/desk-format";
import { asPage } from "@/lib/paging";
import { escrowReturnText } from "@/lib/lease-end";
import { statementPayBadge } from "@/lib/statement-pay";
import { can, whoCan } from "@/lib/roles";
import { periodPresets } from "@/lib/settlement";
import { checkAccess, requirePage } from "@/server/tl/access";
import { NoPayOwed } from "@/components/desk/no-pay-owed";
import { AnswerQuestion } from "@/components/desk/statement-questions";
import { openQuestions } from "@/server/tl/statement-questions";
import { payItems } from "@/server/tl/pay-decisions";
import { receiptQueue } from "@/server/tl/receipts";
import { countSettlements, listSettlements, settlementCounts, STATEMENTS_PAGE, unsettledByDriver } from "@/server/tl/settlement";
import { currentTerminal } from "@/server/tl/terminal";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { workspaceTimezone } from "@/server/tl/zone";

export const metadata = { title: "Settlements · TrueLane" };

export const dynamic = "force-dynamic";

const UNSETTLED: Column[] = [
  { key: "driver", label: "Driver", sticky: true, width: 200 },
  { key: "loads", label: "Loads", align: "num" },
  { key: "range", label: "Delivered" },
  { key: "amount", label: "Comes to", align: "num", max: 240 },
  { key: "act", label: "", align: "num" }
];
const STATEMENTS: Column[] = [
  { key: "number", label: "Statement", sticky: true, width: 150 },
  { key: "driver", label: "Driver", max: 150 },
  { key: "period", label: "Period" },
  { key: "loads", label: "Loads", align: "num", priority: 2 },
  { key: "total", label: "Total", align: "num" },
  { key: "when", label: "When", max: 250 }
];

const QUESTIONS: Column[] = [
  { key: "driver", label: "Driver", sticky: true, width: 170 },
  { key: "statement", label: "Statement", width: 100, priority: 2 },
  { key: "line", label: "Line", max: 220 },
  { key: "asked", label: "They asked", max: 300 },
  { key: "when", label: "When", priority: 2 },
  { key: "act", label: "", align: "num" }
];

const DECIDE: Column[] = [
  { key: "driver", label: "Driver", sticky: true, width: 200 },
  { key: "load", label: "Load" },
  { key: "when", label: "When" },
  { key: "what", label: "What happened", max: 300 },
  { key: "act", label: "", align: "num" }
];

/** Things to decide listed at a time. */
const DECIDE_PAGE = 25;
/** Drivers owed pay listed at a time. */
const OWED_PAGE = 50;
/** Draft statements listed at a time (each one is worked up from its loads as it is shown). */
const DRAFT_PAGE = 25;

/** Driver pay: what each driver is owed for loads they delivered, as statements you work up, finalize and print. */
export default async function SettlementsPage({ searchParams }: { searchParams?: { page?: string; owed?: string; decide?: string; drafts?: string; voided?: string; q?: string; from?: string; to?: string; tab?: string } }) {
  // Driver pay is the billing office's: a viewer, a dispatcher without the billing grant and a driver manager get the not-found page.
  await requirePage("billing_details");
  // A big fleet settles every driver every week, so each list is a page at a time: the drivers owed pay (the total above is for all of them), the drafts being
  // worked up, the finalized statements newest first, and the voided ones.
  // The header's terminal narrows statements too, by the driver's terminal.
  const terminal = await currentTerminal();
  const [counts, unscopedCounts, access] = await Promise.all([
    settlementCounts(undefined, terminal),
    terminal ? settlementCounts(undefined, null) : Promise.resolve(null),
    checkAccess("read")
  ]);
  const me = access.ok ? access.identity : null;
  const canBill = !!me && can(me.role, me.grants, "bill");
  const hiddenByTerminal =
    terminal && unscopedCounts
      ? Math.max(0, unscopedCounts.draft + unscopedCounts.final + unscopedCounts.void - (counts.draft + counts.final + counts.void))
      : 0;

  // Settlements plan 5.2: the Finalized list can be searched, narrowed to when it was finalized, and split into still to pay and paid. The filter lives in the address, as on /payroll.
  const filter = parseStatementFilter(searchParams ?? {});
  const filtered = isFiltered(filter);
  const finalShown = filtered ? await countSettlements(undefined, { status: "final", terminal, filter }) : { count: counts.final, total: counts.finalTotal };
  const page = Math.min(asPage(searchParams?.page), Math.max(1, Math.ceil(finalShown.count / STATEMENTS_PAGE)));
  const draftPage = Math.min(asPage(searchParams?.drafts), Math.max(1, Math.ceil(counts.draft / DRAFT_PAGE)));
  const voidPage = Math.min(asPage(searchParams?.voided), Math.max(1, Math.ceil(counts.void / STATEMENTS_PAGE)));

  const [receipts, unsettled, drafts, final, voided] = await Promise.all([
    receiptQueue(undefined, terminal),
    unsettledByDriver(undefined, new Date(), terminal),
    listSettlements(undefined, { status: "draft", terminal, skip: (draftPage - 1) * DRAFT_PAGE, take: DRAFT_PAGE }),
    listSettlements(undefined, { status: "final", terminal, filter, skip: (page - 1) * STATEMENTS_PAGE, take: STATEMENTS_PAGE }),
    listSettlements(undefined, { status: "void", terminal, skip: (voidPage - 1) * STATEMENTS_PAGE, take: STATEMENTS_PAGE })
  ]);
  const items = await payItems(currentWorkspaceId(), { terminal });
  // Settlements plan Phase 6: drivers' questions about their statement lines, oldest first. A caution, never a hold on paying.
  const questions = await openQuestions(undefined, terminal);
  const decidePage = Math.min(asPage(searchParams?.decide), Math.max(1, Math.ceil(items.length / DECIDE_PAGE)));
  // "Last week" and "this month" are the workspace's own calendar, not the browser's.
  const presets = periodPresets(Date.now(), await workspaceTimezone(currentWorkspaceId()));
  const owed = unsettled.reduce((sum, u) => sum + u.amount, 0);
  const owedLoads = unsettled.reduce((sum, u) => sum + u.loads, 0);
  const owedPage = Math.min(asPage(searchParams?.owed), Math.max(1, Math.ceil(unsettled.length / OWED_PAGE)));
  const filterParams = statementFilterParams(filter);
  const href = (over: { page?: number; owed?: number; decide?: number; drafts?: number; voided?: number; tab?: string }) => {
    const u = new URLSearchParams();
    const { tab, ...overPages } = over;
    const pages = { page, owed: owedPage, decide: decidePage, drafts: draftPage, voided: voidPage, ...overPages };
    for (const [k, v] of Object.entries(pages)) if (v > 1) u.set(k, String(v));
    for (const [k, v] of Object.entries(tab === undefined ? filterParams : { ...filterParams, tab })) if (!(k === "tab" && v === "all")) u.set(k, v);
    const q = u.toString();
    return q ? `/settlements?${q}` : "/settlements";
  };

  const unsettledRows: Row[] = unsettled.slice((owedPage - 1) * OWED_PAGE, owedPage * OWED_PAGE).map((u) => {
    // What else there is to know about this driver's row, on its one second line.
    const some = (n: number, one: string, many: string) => (n > 0 ? [`${n} ${n === 1 ? one : many}`] : []);
    const notes = [...some(u.paidShort, "paid short by the customer", "paid short by the customer"), ...some(u.hourlyWithoutHours, "line needs hours or miles", "lines need hours or miles"), ...some(u.toDecide, "run to decide", "runs to decide"), ...some(u.held, "held for a POD", "held for a POD"), ...some(u.late, "late, from a closed period", "late, from a closed period"), ...(u.older > 0 && u.olderFrom ? [`+${u.older} older ${u.older === 1 ? "delivery" : "deliveries"} from ${shortDate(u.olderFrom)}, for the next statement`] : []), ...(u.escrow ? [u.escrow.heldCents > 0 ? `${usd(u.escrow.heldCents / 100, 2)} escrow ${escrowReturnText(u.escrow.back)}` : "escrow returned, interest on it not paid"] : [])];
    return {
    id: u.driverId,
    search: u.driverName,
    cells: {
      driver: (
        <Link href={`/drivers/${u.driverId}`}>
          <b>{u.driverName}</b>
        </Link>
      ),
      loads: u.loads,
      range: u.loads === 0 ? <span className="dim">—</span> : u.oldest.getTime() === u.newest.getTime() ? shortDate(u.oldest) : `${shortDate(u.oldest)} to ${shortDate(u.newest)}`,
      amount: (
        <>
          {u.loads === 0 ? <span className="dim">—</span> : usd(u.amount, 2)}
          {notes.length > 0 ? (
            <span className={`sub cut${u.paidShort > 0 || (u.escrow && (u.escrow.back.state === "late" || u.escrow.heldCents === 0)) ? " tone-neg" : ""}`} title={`${notes.join(". ")}.${u.toDecide > 0 ? " A TONU, a cancelled run or a leg with no rate is on no statement by itself: pay it on one, or say none is owed." : ""}`}>
              {notes.join(" · ")}
            </span>
          ) : null}
        </>
      ),
      act:
        !canBill ? null : (
          <StartStatement presets={presets} initial={{ driverId: u.driverId, driverName: u.driverName, start: u.start || undefined, end: u.end || undefined }} label="Start statement" primary={false} />
        )
    }
    };
  });
  const statementRow = (s: (typeof drafts)[number], when: React.ReactNode): Row => ({
    id: s.id,
    href: `/settlements/${s.id}`,
    search: [s.number, s.driverName].join(" "),
    cells: {
      number: <Link href={`/settlements/${s.id}`}>{s.number}</Link>,
      driver: s.driverName,
      period: s.periodLabel,
      loads: s.loads,
      total: s.total == null ? "—" : usd(s.total, 2),
      when
    }
  });
  const finalWhen = (s: (typeof final)[number]) => {
    const badge = statementPayBadge(s);
    return badge ? (
      <>
        <span className="t-st say" data-tone={badge.tone} title={badge.detail ?? undefined}>{badge.label}</span>
        <span className="sub cut" title={badge.detail ?? undefined}>{badge.detail}</span>
      </>
    ) : (
      `Finalized ${dayYear(s.finalizedAt)}`
    );
  };

  // The CSVs hold what the Finalized list shows when it is filtered (settlements plan 5.5); unfiltered they hold every statement, as before.
  const exportHref = (kind: string) => {
    const q = new URLSearchParams(filtered ? { status: "final", ...filterParams } : {}).toString();
    return q ? `/export/${kind}?${q}` : `/export/${kind}`;
  };
  const clearHref = (() => {
    const u = new URLSearchParams();
    if (filter.tab !== "all") u.set("tab", filter.tab);
    const q = u.toString();
    return q ? `/settlements?${q}` : "/settlements";
  })();

  return (
    <>
      <PageHead title="Settlements" sub="What each driver is owed for the loads they delivered. Start a statement for a period, add hours and adjustments, finalize it and print it.">
        <a className="tl-btn" href={exportHref("settlements")} title={filtered ? "The statements the Finalized list shows, as filtered" : undefined}>
          Export statements CSV
        </a>
        <a className="tl-btn" href={exportHref("settlement-lines")} title={filtered ? "The lines of the statements the Finalized list shows, as filtered" : undefined}>
          Export lines CSV
        </a>
        {canBill ? <StartStatement presets={presets} /> : null}
      </PageHead>
      {!canBill ? <ReadOnlyBanner who={whoCan("bill")} what="driver statements" /> : null}
      {terminal && hiddenByTerminal > 0 ? (
        <p className="tl-note t-lede" role="note">
          {hiddenByTerminal} {hiddenByTerminal === 1 ? "statement" : "statements"} hidden by the <b>{terminal}</b> terminal filter.
        </p>
      ) : null}
      <div className="tl-grid cols-4">
        <Stat
          label="Delivered, not yet settled"
          value={usd(owed, 2)}
          sub={`${owedLoads} ${owedLoads === 1 ? "load" : "loads"}, ${unsettled.length} ${unsettled.length === 1 ? "driver" : "drivers"}`}
          tone={owed > 0 ? "warn" : undefined}
        />
        <Stat label="Drafts" value={String(counts.draft)} sub="not final yet" />
        <Stat label="Finalized" value={String(counts.final)} sub={counts.final > 0 ? usd(counts.finalTotal, 2) : "none yet"} />
        <Stat label="Voided" value={String(counts.void)} />
      </div>

      <ReceiptQueue waiting={receipts.waiting} decided={receipts.decided} canDecide={canBill} />

      {questions.total > 0 ? (
        <Card title={`Questions from drivers · ${questions.total}`}>
          <DataTable
            id="settle-questions"
            label="Questions from drivers"
            columns={QUESTIONS}
            rows={questions.rows.map((q) => ({
              id: q.id,
              search: [q.driverName, q.statementNumber, q.lineLabel, q.note].join(" "),
              cells: {
                driver: (
                  <>
                    <Link href={`/drivers/${q.driverId}`}>{q.driverName}</Link>
                    <span className="sub fold-2">
                      <Link href={`/settlements/${q.settlementId}`}>{q.statementNumber}</Link> · {shortDate(q.askedAt)}
                    </span>
                  </>
                ),
                statement: <Link href={`/settlements/${q.settlementId}`}>{q.statementNumber}</Link>,
                line: (
                  <>
                    <span className="cut" title={q.lineLabel}>{q.lineLabel}</span>
                    {q.lineCents != null ? <span className="sub">{usd(q.lineCents / 100, 2)}</span> : null}
                  </>
                ),
                asked: <span className="cut" title={q.note}>{q.note}</span>,
                when: shortDate(q.askedAt),
                act: canBill ? <AnswerQuestion id={q.id} driverName={q.driverName} statementNumber={q.statementNumber} lineLabel={q.lineLabel} lineCents={q.lineCents} note={q.note} /> : null
              }
            }))}
          />
          {questions.total > questions.rows.length ? <p className="tl-note">The oldest {questions.rows.length} of {questions.total} are listed.</p> : null}
          <p className="tl-note">Asked from the driver&apos;s Wallet. The answer goes back to their phone. An open question never holds the statement&apos;s payout.</p>
        </Card>
      ) : null}

      <Card title={`Delivered and not yet settled · ${unsettled.length}`} action={canBill && unsettled.length > 0 ? <StartAllStatements presets={presets} /> : undefined}>
        <DataTable
          id="settle-open"
          label="Delivered and not yet settled"
          columns={UNSETTLED}
          rows={unsettledRows}
          empty={<EmptyState icon="check" title="Every delivered load is on a finalized statement">A load shows here once it is delivered, until it is paid on one.</EmptyState>}
        />
        <Pager page={owedPage} pageSize={OWED_PAGE} total={unsettled.length} hrefFor={(n) => href({ owed: n })} newer="Previous" older="Next" />
        <p className="tl-note" style={{ marginTop: 8 }}>
          Pay follows each load&apos;s own assignment: per loaded mile, a set amount, hourly, or a percent of the rate confirmation. Hourly loads need their hours on the statement.
        </p>
      </Card>
      {items.length > 0 ? (
        <Card title={`Pay to decide · ${items.length}`}>
          <DataTable
            id="settle-decide"
            label="Pay to decide"
            columns={DECIDE}
            rows={items.slice((decidePage - 1) * DECIDE_PAGE, decidePage * DECIDE_PAGE).map((i) => ({
              id: `${i.driverId}-${i.loadId}`,
              search: [i.driverName, i.loadNumber].join(" "),
              cells: {
                driver: <Link href={`/drivers/${i.driverId}`}>{i.driverName}</Link>,
                load: <Link href={`/loads/${i.loadId}`}>{i.loadNumber ?? "A load"}</Link>,
                when: shortDate(new Date(i.at)),
                what: i.what === "tonu" ? "The load became a TONU" : i.what === "cancelled" ? "Cancelled after they took it" : i.legs.some((l) => l.why === "decide") ? "Drove a leg of a load that never finished" : "A leg with no rate or miles",
                act: canBill ? <NoPayOwed driverId={i.driverId} loadId={i.loadId} loadNumber={i.loadNumber} driverName={i.driverName} /> : null
              }
            }))}
          />
          <Pager page={decidePage} pageSize={DECIDE_PAGE} total={items.length} hrefFor={(n) => href({ decide: n })} newer="Previous" older="Next" />
          <p className="tl-note">Nothing here is paid by itself. Pay one on the driver&apos;s statement, or say no driver pay is owed.</p>
        </Card>
      ) : null}
      <Card title={`Drafts · ${counts.draft}`}>
        <DataTable id="settle-drafts" label="Draft statements" columns={STATEMENTS} rows={drafts.map((s) => statementRow(s, `Started ${dayYear(s.createdAt)}`))} empty={<EmptyState icon="invoices" title="No drafts" />} />
        <Pager page={draftPage} pageSize={DRAFT_PAGE} total={counts.draft} hrefFor={(n) => href({ drafts: n })} newer="Newer" older="Older" />
      </Card>
      <Card title={`Finalized · ${filtered ? `${finalShown.count} of ${counts.final}` : counts.final}`}>
        <Tabs
          active={filter.tab}
          label="Which finalized statements"
          hrefFor={(k) => href({ tab: k, page: 1 })}
          items={[
            { key: "all", label: "All" },
            { key: "unpaid", label: "Still to pay" },
            { key: "paid", label: "Paid" }
          ]}
        />
        <div className="dt-toolbar">
          <LiveForm path="/settlements" label="Filter the finalized statements" className="audit-filters">
            {filter.tab !== "all" ? <input type="hidden" name="tab" value={filter.tab} /> : null}
            <input type="search" name="q" defaultValue={filter.q ?? ""} placeholder="Statement or driver…" aria-label="Search finalized statements" autoComplete="off" className="audit-q" />
            <label className="audit-day">
              <span>Finalized from</span>
              <DateInput type="date" name="from" defaultValue={filter.from ?? ""} aria-label="Finalized from" />
            </label>
            <label className="audit-day">
              <span>To</span>
              <DateInput type="date" name="to" defaultValue={filter.to ?? ""} aria-label="Finalized to" />
            </label>
            {filter.q || filter.from || filter.to ? (
              <Link href={clearHref} className="tl-btn ghost sm" replace>
                Clear
              </Link>
            ) : null}
          </LiveForm>
          <span className="dt-spacer" />
          <span className="dt-count">
            {finalShown.count} {finalShown.count === 1 ? "statement" : "statements"}
            {finalShown.count > 0 ? ` · ${usd(finalShown.total, 2)}` : ""}
          </span>
        </div>
        <DataTable id="settle-final" label="Finalized statements" columns={STATEMENTS} rows={final.map((s) => statementRow(s, finalWhen(s)))} empty={<EmptyState icon="invoices" title={filtered ? "No finalized statement matches" : "Nothing finalized yet"} />} />
        <Pager page={page} pageSize={STATEMENTS_PAGE} total={finalShown.count} hrefFor={(n) => href({ page: n })} newer="Newer" older="Older" />
      </Card>
      {counts.void > 0 ? (
        <Card title={`Voided · ${counts.void}`}>
          <DataTable id="settle-void" label="Voided statements" columns={STATEMENTS} rows={voided.map((s) => statementRow(s, `Voided ${dayYear(s.voidedAt)}`))} />
          <Pager page={voidPage} pageSize={STATEMENTS_PAGE} total={counts.void} hrefFor={(n) => href({ voided: n })} newer="Newer" older="Older" />
        </Card>
      ) : null}
    </>
  );
}
