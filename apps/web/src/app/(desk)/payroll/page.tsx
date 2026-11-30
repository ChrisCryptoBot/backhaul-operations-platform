import Link from "next/link";
import React from "react";
import { DataTable, type Column, type Row } from "@/components/desk/data-table";
import { EmptyState } from "@/components/desk/kit/states";
import { Pager } from "@/components/desk/pager";
import { PayrollSend } from "@/components/desk/partner-actions";
import { CanGate } from "@/components/desk/kit/can-gate";
import { PageHead, Stat, Tabs } from "@/components/desk/ui";
import { dayYear, usd } from "@/lib/desk-format";
import { asPage } from "@/lib/paging";
import { paidMethodLabel } from "@/lib/pay-method";
import { nonCashLabel } from "@/lib/statement-pay";
import { can, whoCan } from "@/lib/roles";
import { periodText } from "@/lib/settlement";
import { payrollStateOf } from "@/lib/statement-pay";
import { listPayroll, PAYROLL_PAGE, WORKER_TYPES } from "@/server/partners/payroll";
import { checkAccess, requirePage } from "@/server/tl/access";
import { LiveForm } from "@/components/desk/live-form";
import { DateInput } from "@/components/desk/date-input";
import { toCentralLocal } from "@/lib/zoned";
import { workspaceTimezone } from "@/server/tl/zone";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { NO_WORD_DAYS } from "@/lib/statement-pay";
import { currentTerminal } from "@/server/tl/terminal";

export const metadata = { title: "Payroll · TrueLane" };

export const dynamic = "force-dynamic";

const PICK_COLUMN: Column = { key: "pick", label: "", width: 44 };
const BASE_COLUMNS: Column[] = [
  { key: "statement", label: "Statement", sticky: true, width: 110, max: 180 },
  { key: "driver", label: "Driver" },
  { key: "period", label: "Period", priority: 2 },
  { key: "total", label: "Total", align: "num", max: 150 },
  { key: "worker", label: "Worker type", max: 200, priority: 2 },
  { key: "state", label: "Payroll", max: 380 }
];

type Params = { page?: string; show?: string; q?: string; worker?: string; from?: string; to?: string };

/** Driver pay going to the payroll company: the finalized statements, who is set up there, and one button to send what is ready. Gross pay only. */
export default async function PayrollPage({ searchParams }: { searchParams?: Params }) {
  await requirePage("billing_details");
  const show = searchParams?.show === "sent" ? "sent" : searchParams?.show === "all" ? "all" : searchParams?.show === "paid" ? "paid" : "ready";
  const terminal = await currentTerminal();
  // The table's own search and filters (Phase 4), on the server.
  const q = (searchParams?.q ?? "").trim();
  const worker = searchParams?.worker === "employee" || searchParams?.worker === "contractor" ? searchParams.worker : null;
  const from = /^\d{4}-\d{2}-\d{2}$/.test(searchParams?.from ?? "") ? searchParams!.from! : "";
  const to = /^\d{4}-\d{2}-\d{2}$/.test(searchParams?.to ?? "") ? searchParams!.to! : "";
  const filtered = !!(q || worker || from || to);
  const [data, access, zone] = await Promise.all([
    listPayroll({ page: asPage(searchParams?.page), filter: show, terminal, q, worker, from, to }),
    checkAccess("read"),
    workspaceTimezone(currentWorkspaceId())
  ]);
  const today = toCentralLocal(Date.now(), zone).slice(0, 10);
  const me = access.ok ? access.identity : null;
  const canPayout = !!me && can(me.role, me.grants, "payout");
  const columns = canPayout ? [PICK_COLUMN, ...BASE_COLUMNS] : BASE_COLUMNS;

  const href = (h: { show?: string; page?: number }) => {
    const u = new URLSearchParams();
    const s = h.show ?? show;
    if (s !== "ready") u.set("show", s);
    if (q) u.set("q", q);
    if (worker) u.set("worker", worker);
    if (from) u.set("from", from);
    if (to) u.set("to", to);
    if (h.page && h.page > 1) u.set("page", String(h.page));
    const qs = u.toString();
    return qs ? `/payroll?${qs}` : "/payroll";
  };

  // Dates on a statement are calendar days, kept as midnight UTC: read as that, not shifted back a day into the evening before.
  const rows: Row[] = data.rows.map((r) => ({
    id: r.id,
    search: [r.number, r.driverName].join(" "),
    cells: {
      ...(canPayout ? { pick: r.notReady ? null : <input type="checkbox" data-payroll value={r.id} aria-label={`Send ${r.number}`} /> } : {}),
      statement: (
        <>
          <Link href={`/settlements/${r.id}`}>{r.number}</Link>
          <span className="sub fold-2">{periodText(r.periodStart.toISOString().slice(0, 10), r.periodEnd.toISOString().slice(0, 10))}</span>
        </>
      ),
      driver: (
        <>
          <Link href={`/drivers/${r.driverId}`}>{r.driverName}</Link>
          {r.questionOpen ? (
            <Link href={`/settlements/${r.id}`} className="sub tone-warn" title="The driver asked about a line of this statement. Paying it is not held.">
              Driver question open
            </Link>
          ) : null}
        </>
      ),
      period: periodText(r.periodStart.toISOString().slice(0, 10), r.periodEnd.toISOString().slice(0, 10)),
      total:
        r.parts && (r.parts.reimbursements !== 0 || r.parts.other !== 0) ? (
          <>
            {usd(r.total, 2)}
            <span
              className="sub cut"
              title={`Wages ${usd(r.parts.wages, 2)}${r.parts.reimbursements !== 0 ? ` · Money back ${usd(r.parts.reimbursements, 2)}` : ""}${r.parts.other !== 0 ? ` · Other ${usd(r.parts.other, 2)}` : ""}`}>
              Wages {usd(r.parts.wages, 2)}
              {r.parts.reimbursements !== 0 ? ` · Money back ${usd(r.parts.reimbursements, 2)}` : ""}
              {r.parts.other !== 0 ? ` · Other ${usd(r.parts.other, 2)}` : ""}
            </span>
          </>
        ) : (
          usd(r.total, 2)
        ),
      worker: r.workerType ? `${WORKER_TYPES.find((w) => w.key === r.workerType)?.label ?? r.workerType}${r.employeeId ? ` · ${r.employeeId}` : ""}` : <span className="dim">Not set</span>,
      state:
        r.payrollState === "paid" && r.paidAt ? (
          nonCashLabel(r.paidMethod) ? (
            <span className="t-st say" data-tone="ok" title="Settled when it was finalized: there was nothing to pay">
              {nonCashLabel(r.paidMethod)} {dayYear(r.paidAt)}
            </span>
          ) : r.paidMethod === "payroll" ? (
            <span className="t-st say" data-tone="ok" title="The payroll company's run cleared">
              Paid by payroll {dayYear(r.paidAt)}
              {r.reference ? ` · ${r.reference}` : ""}
            </span>
          ) : (
            <span className="t-st say" data-tone="ok" title="Marked paid directly outside payroll">
              Paid {dayYear(r.paidAt)}
              {r.paidMethod ? ` · ${paidMethodLabel(r.paidMethod)}` : ""}
              {r.paidReference ? ` #${r.paidReference}` : r.reference ? ` · ${r.reference}` : ""}
            </span>
          )
        ) : r.payrollState === "sending" ? (
          <span className="t-st say" data-tone="warn" title="Sending to payroll right now">
            Sending to payroll
          </span>
        ) : r.payrollState === "unconfirmed" && r.sentAt ? (
          <span className="t-st say" data-tone="warn" title="Sent without a clear answer; the desk checks payroll automatically or an admin can resolve its status on the statement.">
            Sent, no answer yet · {dayYear(r.sentAt)}
          </span>
        ) : r.payrollState === "sent" && r.sentAt ? (
          <span className="t-st say" data-tone={r.noWord ? "bad" : "warn"} title={r.noWord ? `No word from payroll in ${r.withPayrollDays} days: check the run with them, or an admin can resolve it on the statement.` : "Sent to the payroll company; its run has not cleared yet"}>
            {r.noWord ? `No word from payroll in ${r.withPayrollDays} days` : `With payroll, sent ${dayYear(r.sentAt)}`}
            {r.reference ? ` · ${r.reference}` : ""}
          </span>
        ) : r.rejectedAt && !r.sentAt ? (
          <span className="t-st say wrap" data-tone="warn" title={`${r.rejectReason ?? "No reason given"}. Payroll refused it ${dayYear(r.rejectedAt)}. Fix it, then send it again.`}>
            Rejected by payroll: {r.rejectReason ?? "no reason given"}
          </span>
        ) : r.notReady ? (
          <span className="t-st say wrap" data-tone="warn" title={r.notReady}>
            {r.notReady}
          </span>
        ) : (
          <span className="t-st say" data-tone={r.age?.tone === "late" ? "bad" : r.age?.tone === "amber" ? "warn" : "info"} title={r.age ? `Finalized ${r.age.days} ${r.age.days === 1 ? "day" : "days"} ago` : undefined}>
            Ready{r.age && r.age.days > 0 ? ` · unpaid ${r.age.days} ${r.age.days === 1 ? "day" : "days"}${r.age.tone === "late" ? ", late" : ""}` : ""}
          </span>
        )
    }
  }));

  return (
    <>
      <PageHead title="Payroll" sub="Finalized driver statements, and whether each driver is set up with the payroll company. A statement goes once, split into wages, money back, and deductions or adjustments; no taxes are worked out here.">
        <CanGate caps={["billing_details"]}>
          <Link className="tl-btn" href="/payroll/1099">
            1099 totals
          </Link>
        </CanGate>
        <a className="tl-btn" href="/export/settlements?status=final">
          All statements CSV
        </a>
      </PageHead>
      {terminal && data.hiddenByTerminal > 0 ? (
        <p className="tl-note t-lede" role="note">
          {data.hiddenByTerminal} finalized {data.hiddenByTerminal === 1 ? "statement" : "statements"} hidden by the <b>{terminal}</b> terminal filter.
        </p>
      ) : null}
      {data.notSetUp.count > 0 ? (
        <p className="tl-note warn t-lede" role="note" data-not-set-up>
          {data.notSetUp.count} {data.notSetUp.count === 1 ? "driver has" : "drivers have"} a statement waiting and no payroll id:{" "}
          {data.notSetUp.drivers.map((d, i) => (
            <React.Fragment key={d.id}>
              {i > 0 ? ", " : ""}
              <Link href={`/drivers/${d.id}`}>{d.name}</Link>
            </React.Fragment>
          ))}
          {data.notSetUp.count > data.notSetUp.drivers.length ? `, and ${data.notSetUp.count - data.notSetUp.drivers.length} more` : ""}. Set it on their Payroll and tax card.
        </p>
      ) : null}
      {data.stuck > 0 || data.pollFailures > 1 ? (
        <p className="tl-note warn t-lede" role="note" data-payroll-stuck>
          {data.stuck > 0 ? `${data.stuck} ${data.stuck === 1 ? "statement has" : "statements have"} had no word from payroll in over ${NO_WORD_DAYS} days: check those runs with the payroll company. ` : ""}
          {data.pollFailures > 1 ? `The payroll status check has failed ${data.pollFailures} times in a row.` : ""}
        </p>
      ) : null}
      <div className="tl-grid cols-4">
        <Stat label="Ready to send" value={String(data.ready)} sub="set up with payroll, not sent" />
        <Stat
          label="Waiting on something"
          value={String(Math.max(0, data.unsent - data.ready))}
          sub="not set up, no TIN, nothing owed, or refused"
          tone={data.unsent - data.ready > 0 ? "warn" : undefined}
        />
        <Stat
          label="Unpaid, oldest"
          value={data.oldestUnpaidDays == null ? "—" : `${data.oldestUnpaidDays} ${data.oldestUnpaidDays === 1 ? "day" : "days"}`}
          sub={data.late > 0 ? `${data.late} late (W-2 at 7 days, contractors at 14)` : "none late"}
          tone={data.late > 0 ? "bad" : undefined}
        />
        <Stat label="Sent" value={String(data.sent)} sub={`${data.paidOutside} paid outside payroll`} />
      </div>
      <Tabs
        active={show}
        label="Which statements"
        hrefFor={(k) => href({ show: k, page: 1 })}
        items={[
          { key: "ready", label: "Not sent" },
          { key: "sent", label: "Sent" },
          { key: "paid", label: "Paid outside payroll" },
          { key: "all", label: "All" }
        ]}
      />
      <div className="dt-toolbar">
        <LiveForm path="/payroll" label="Filter the statements" className="audit-filters">
          {show !== "ready" ? <input type="hidden" name="show" value={show} /> : null}
          <input type="search" name="q" defaultValue={q} placeholder="Statement or driver…" aria-label="Search statements" autoComplete="off" className="audit-q" />
          <select name="worker" defaultValue={worker ?? ""} aria-label="Worker type">
            <option value="">Every worker type</option>
            <option value="employee">Employees (W-2)</option>
            <option value="contractor">Contractors (1099)</option>
          </select>
          <label className="audit-day">
            <span>From</span>
            <DateInput type="date" name="from" defaultValue={from} aria-label="Period from" />
          </label>
          <label className="audit-day">
            <span>To</span>
            <DateInput type="date" name="to" defaultValue={to} aria-label="Period to" />
          </label>
          {filtered ? (
            <Link href={show !== "ready" ? `/payroll?show=${show}` : "/payroll"} className="tl-btn ghost sm" replace>
              Clear
            </Link>
          ) : null}
        </LiveForm>
        <span className="dt-spacer" />
        <span className="dt-count">{data.total} {data.total === 1 ? "statement" : "statements"}</span>
      </div>
      <PayrollSend readyIds={data.readyIds} reason={data.state.reason} canAct={canPayout} who={whoCan("payout")} today={today} />
      <div>
        <DataTable
          id="payroll-table"
          label="Statements for payroll"
          columns={columns}
          rows={rows}
          empty={<EmptyState icon="wallet" title="No finalized statements here">Finalize a driver statement on Settlements and it appears here.</EmptyState>}
        />
      </div>
      <Pager page={data.page} pageSize={PAYROLL_PAGE} total={data.total} hrefFor={(n) => href({ page: n })} newer="Previous" older="Next" />
    </>
  );
}
