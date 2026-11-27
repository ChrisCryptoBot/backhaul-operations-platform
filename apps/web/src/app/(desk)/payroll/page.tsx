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
import { can, whoCan } from "@/lib/roles";
import { periodText } from "@/lib/settlement";
import { payrollStateOf } from "@/lib/statement-pay";
import { listPayroll, PAYROLL_PAGE, WORKER_TYPES } from "@/server/partners/payroll";
import { checkAccess, requirePage } from "@/server/tl/access";
import { currentTerminal } from "@/server/tl/terminal";

export const metadata = { title: "Payroll · TrueLane" };

export const dynamic = "force-dynamic";

const PICK_COLUMN: Column = { key: "pick", label: "", width: 44 };
const BASE_COLUMNS: Column[] = [
  { key: "statement", label: "Statement", sticky: true, width: 110, max: 180 },
  { key: "driver", label: "Driver" },
  { key: "period", label: "Period", priority: 2 },
  { key: "total", label: "Total", align: "num" },
  { key: "worker", label: "Worker type", max: 200, priority: 2 },
  { key: "state", label: "Payroll", max: 380 }
];

type Params = { page?: string; show?: string };

/** Driver pay going to the payroll company: the finalized statements, who is set up there, and one button to send what is ready. Gross pay only. */
export default async function PayrollPage({ searchParams }: { searchParams?: Params }) {
  await requirePage("billing_details");
  const show = searchParams?.show === "sent" ? "sent" : searchParams?.show === "all" ? "all" : "ready";
  const terminal = await currentTerminal();
  const [data, access] = await Promise.all([
    listPayroll({ page: asPage(searchParams?.page), filter: show, terminal }),
    checkAccess("read")
  ]);
  const me = access.ok ? access.identity : null;
  const canPayout = !!me && can(me.role, me.grants, "payout");
  const columns = canPayout ? [PICK_COLUMN, ...BASE_COLUMNS] : BASE_COLUMNS;

  const href = (p: { show?: string; page?: number }) => {
    const u = new URLSearchParams();
    const s = p.show ?? show;
    if (s !== "ready") u.set("show", s);
    if (p.page && p.page > 1) u.set("page", String(p.page));
    const q = u.toString();
    return q ? `/payroll?${q}` : "/payroll";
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
      driver: <Link href={`/drivers/${r.driverId}`}>{r.driverName}</Link>,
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
          r.paidMethod === "payroll" ? (
            <span className="t-st say" data-tone="ok" title="The payroll company's run cleared">
              Paid by payroll {dayYear(r.paidAt)}
              {r.reference ? ` · ${r.reference}` : ""}
            </span>
          ) : (
            <span className="t-st say" data-tone="ok" title="Marked paid directly outside payroll">
              Paid {dayYear(r.paidAt)}
              {r.paidMethod ? ` · ${paidMethodLabel(r.paidMethod)}` : ""}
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
          <span className="t-st say" data-tone="warn" title="Sent to the payroll company; its run has not cleared yet">
            With payroll, sent {dayYear(r.sentAt)}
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
          <span className="t-st say" data-tone="info">
            Ready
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
          Export CSV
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
      <div className="tl-grid cols-4">
        <Stat label="Ready to send" value={String(data.ready)} sub="set up with payroll, not sent" />
        <Stat
          label="Waiting on something"
          value={String(data.unsent - data.ready)}
          sub="driver not set up, paid by hand, or nothing owed"
          tone={data.unsent - data.ready > 0 ? "warn" : undefined}
        />
        <Stat label="Sent" value={String(data.sent)} />
      </div>
      <Tabs active={show} label="Which statements" hrefFor={(k) => href({ show: k, page: 1 })} items={[{ key: "ready", label: "Not sent" }, { key: "sent", label: "Sent" }, { key: "all", label: "All" }]} />
      <PayrollSend readyIds={data.readyIds} reason={data.state.reason} canAct={canPayout} who={whoCan("payout")} />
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
