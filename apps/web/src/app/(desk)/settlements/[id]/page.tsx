import Link from "next/link";
import { notFound } from "next/navigation";
import React from "react";
import { DocHead } from "@/components/desk/doc-head";
import { ReadOnlyBanner } from "@/components/desk/kit/read-only";
import { DeductionLedger, EscrowLedger, FuelLedger, NetPay } from "@/components/desk/statement-fuel";
import { PrintButton } from "@/components/desk/kpi/print-button";
import { AllowWithoutTin, MarkSettlementPaid, PayrollStatusModal, SettlementEditor, VoidStatement } from "@/components/desk/settlement-forms";
import { Card, PageHead } from "@/components/desk/ui";
import { dateTime, dayYear, shortDate, usd } from "@/lib/desk-format";
import { paidMethodLabel } from "@/lib/pay-method";
import { can, whoCan } from "@/lib/roles";
import { checkAccess, requirePage } from "@/server/tl/access";
import { getSettlement } from "@/server/tl/settlement";
import { adjustmentText } from "@/lib/adjustments";
import { lineKey, payNote, totalLabel } from "@/lib/settlement";
import { CARRIED_FORWARD, isNonCashMethod, isPayrollInternalRef, nonCashLabel, payrollStateOf } from "@/lib/statement-pay";
import { statementBalances } from "@/server/tl/statement-pdf";
import { currentTerminal } from "@/server/tl/terminal";
import { tinBlockText, tinBlocks } from "@/server/tl/tin-block";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { questionsOf } from "@/server/tl/statement-questions";
import { AnswerQuestion } from "@/components/desk/statement-questions";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: { id: string } }) {
  // The tab title names the statement only for someone who may see it.
  if (!(await checkAccess("billing_details")).ok) return { title: "Statement · TrueLane" };
  const terminal = await currentTerminal();
  const s = await getSettlement(params.id, undefined, terminal);
  return { title: s?.number ?? "Statement · TrueLane" };
}

/**
 * One statement. A draft is the editor. A finalized or voided one is the statement as it was frozen, on a sheet that prints or saves as a PDF:
 * who it is for, the period, each load and how its pay was worked out, the adjustments and the total.
 */
export default async function StatementPage({ params }: { params: { id: string } }) {
  await requirePage("billing_details");
  const terminal = await currentTerminal();
  const [s, access] = await Promise.all([getSettlement(params.id, undefined, terminal), checkAccess("read")]);
  if (!s) notFound();
  const me = access.ok ? access.identity : null;
  const canBill = !!me && can(me.role, me.grants, "bill");
  const canPayout = !!me && can(me.role, me.grants, "payout");
  const canVoid = !!me && can(me.role, me.grants, "writeoff");
  const isAdmin = !!me && can(me.role, me.grants, "admin");
  const st = s.statement;

  if (s.status === "draft") {
    return (
      <>
        <div className="no-print">
          <PageHead title={`Statement ${s.number}`} sub={`${s.driver.name} · ${s.periodLabel} · draft`}>
            <Link href="/settlements" className="tl-btn">
              All statements
            </Link>
            <PrintButton documentTitle={s.number} />
            <a className="tl-btn" href={`/settlements/${s.id}/pdf`} target="_blank" rel="noopener">
              Draft PDF
            </a>
          </PageHead>
        </div>
        <SettlementEditor
          id={s.id}
          number={s.number}
          driverId={s.driver.id}
          driverName={s.driver.name}
          company={s.company}
          periodLabel={s.periodLabel}
          loads={s.loads}
          initialHours={s.hours}
          initialAdjustments={s.adjustmentRows}
          fuelOptions={s.fuelOptions}
          initialFuel={s.fuelPicked}
          deductionOptions={s.deductionOptions}
          initialDeductions={s.deductionChoices}
          escrowHeldCents={s.escrowHeldCents}
          reimbursements={s.reimbursements}
          fuelRefunds={s.fuelRefunds}
          toDecide={s.toDecide}
          held={s.held}
          initialPercent={s.percent}
          notes={s.notes}
          releaseNote={s.releaseNote}
          suggestions={s.suggestions}
          payRates={s.payRates}
          adjustmentLoads={s.adjustmentLoads}
          interest={s.interest}
          escrowBack={s.escrowBack}
          canEdit={canBill}
          who={whoCan("bill")}
          workerType={s.workerType}
          version={s.version}
        />
      </>
    );
  }

  // Settlements plan Phase 6: what the driver asked about this statement's lines, and the answers.
  const questions = await questionsOf(s.id, undefined, terminal);
  const open = questions.filter((q) => !q.answeredAt).length;
  const pState = payrollStateOf({ paidAt: s.paidAt, payrollSentAt: s.payrollSentAt, payrollReference: s.payrollReference });
  const externalRef = s.payrollReference && !isPayrollInternalRef(s.payrollReference) ? s.payrollReference : null;
  const paidOut = pState !== "none";
  // Held for a missing TIN at the 1099 threshold (Payroll plan Phase 3, Q7): said here, before anyone tries to pay it.
  const tinHeld =
    s.status === "final" && !paidOut
      ? (await tinBlocks(currentWorkspaceId(), [{ id: s.id, driverId: s.driver.id, workerType: s.workerType, tinOverrideAt: s.tinOverride ? new Date(s.tinOverride.at) : null }], new Date())).get(s.id)
      : undefined;
  // Settled at finalize with nothing to pay (settlements plan 2.2): no one was paid, so it says so and can still be voided.
  const settled = nonCashLabel(s.paidMethod);
  const stamp =
    s.status === "void"
      ? ({ text: "Void", tone: "bad" } as const)
      : pState === "paid" && s.paidAt
        ? ({ text: settled ? `${settled} ${shortDate(s.paidAt)}` : s.paidMethod === "payroll" ? `Paid by payroll ${shortDate(s.paidAt)}` : `Paid ${shortDate(s.paidAt)}${s.paidMethod ? ` · ${paidMethodLabel(s.paidMethod)}` : ""}`, tone: "good" } as const)
        : pState === "sending"
          ? ({ text: "Sending to payroll", tone: "plain" } as const)
          : pState === "unconfirmed"
            ? ({ text: "Sent, no answer yet", tone: "plain" } as const)
            : pState === "sent" && s.payrollSentAt
              ? ({ text: `Sent to payroll ${shortDate(s.payrollSentAt)}`, tone: "good" } as const)
              : s.finalizedAt
                ? ({ text: `Finalized ${shortDate(s.finalizedAt)}`, tone: "good" } as const)
                : undefined;
  const payoutText =
    pState === "paid" && s.paidAt
      ? s.paidMethod === CARRIED_FORWARD ? `Carried forward ${dayYear(s.paidAt)}: ${usd(-st.total, 2)} taken back on later statements` : settled ? `${settled} ${dayYear(s.paidAt)}: nothing to pay` : `Paid ${dayYear(s.paidAt)}${s.paidMethod ? ` by ${paidMethodLabel(s.paidMethod).toLowerCase()}` : ""}${(s.paidMethod === "payroll" || s.paidMethod === "payroll_outside") && externalRef ? ` (run ${externalRef})` : s.paidReference ? ` #${s.paidReference}` : ""}`
      : pState === "sending"
        ? "Sending to payroll now — waiting for an answer"
        : pState === "unconfirmed" && s.payrollSentAt
          ? `Sent to payroll ${dayYear(s.payrollSentAt)}, waiting for an answer`
          : pState === "sent" && s.payrollSentAt
            ? `Sent to payroll ${dayYear(s.payrollSentAt)}${externalRef ? ` (${externalRef})` : ""}`
            : null;

  return (
    <>
      {s.status === "final" && !canPayout && !canVoid ? (
        <div className="no-print">
          <ReadOnlyBanner who={whoCan("payout")} what="this statement" />
        </div>
      ) : null}
      <div className="no-print" style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 16 }}>
        <Link href="/settlements" className="tl-btn">
          All statements
        </Link>
        <Link href={`/drivers/${s.driver.id}`} className="tl-btn">
          Driver
        </Link>
        <PrintButton documentTitle={s.number} />
        <a className="tl-btn" href={`/settlements/${s.id}/pdf`} target="_blank" rel="noopener">
          Download PDF
        </a>
        {s.status === "final" && isNonCashMethod(s.paidMethod) ? (
          canVoid ? <VoidStatement id={s.id} number={s.number} carried={s.paidMethod === CARRIED_FORWARD} /> : canPayout ? <span className="tl-sub">Only an admin can void a finalized statement.</span> : null
        ) : null}
        {s.status === "final" && !paidOut ? (
          <>
            {canPayout ? <MarkSettlementPaid id={s.id} number={s.number} driverName={s.driver.name} total={st.total} workerType={s.workerType} /> : null}
            {canVoid ? <VoidStatement id={s.id} number={s.number} /> : canPayout ? <span className="tl-sub">Only an admin can void a finalized statement.</span> : null}
          </>
        ) : null}
        {s.status === "final" && (pState === "unconfirmed" || pState === "sent") && isAdmin ? (
          <PayrollStatusModal id={s.id} number={s.number} driverName={s.driver.name} state={pState} reference={externalRef} />
        ) : null}
      </div>
      {tinHeld ? (
        <div className="no-print t-bar" role="alert">
          <p className="tl-note warn">{tinBlockText(tinHeld)}</p>
          {isAdmin ? <AllowWithoutTin id={s.id} number={s.number} /> : null}
        </div>
      ) : s.tinOverride && !paidOut ? (
        <p className="tl-note no-print">
          Allowed to be paid with no TIN on file by {s.tinOverride.by ?? "an admin"}, {dayYear(s.tinOverride.at)}: {s.tinOverride.reason}. Backup withholding applies.
        </p>
      ) : null}
      {questions.length > 0 ? (
        <Card title={`Questions from ${s.driver.name} · ${questions.length}`} className="no-print st-asked">
          {open > 0 ? <p className="tl-note warn">{open === 1 ? "A question is" : `${open} questions are`} waiting for an answer. Paying this statement is not held by it.</p> : null}
          {questions.map((q) => (
            <dl key={q.id} className="st-question">
              <dt>{q.lineLabel}{q.lineCents != null ? ` · ${usd(q.lineCents / 100, 2)}` : ""}</dt>
              <dd>
                <b>Asked {dayYear(q.askedAt)}:</b> {q.note}
              </dd>
              <dt />
              <dd>
                {q.answer ? (
                  <>
                    <b>Answered {q.answeredAt ? dayYear(q.answeredAt) : ""}{q.answeredBy ? ` by ${q.answeredBy}` : ""}:</b> {q.answer}
                  </>
                ) : canBill ? (
                  <AnswerQuestion id={q.id} driverName={s.driver.name} statementNumber={s.number} lineLabel={q.lineLabel} lineCents={q.lineCents} note={q.note} />
                ) : (
                  <span className="dim">Not answered yet.</span>
                )}
              </dd>
            </dl>
          ))}
        </Card>
      ) : null}
      <article className="rp">
        <DocHead
          kicker="Pay statement"
          number={s.number}
          company={s.company}
          heroLabel={totalLabel(st)}
          hero={usd(st.total, 2)}
          sub={`${s.driver.name} · ${s.periodLabel}`}
          stamp={stamp}
        />
        {s.status === "void" ? (
          <p className="rp-bad" role="status">
            <b>Void</b> · {s.voidedAt ? dateTime(s.voidedAt) : ""}
            {s.voidReason ? `: ${s.voidReason}` : ""}. This statement was taken back; its loads can be paid on another one.
          </p>
        ) : null}

        <table style={{ marginTop: 14 }} aria-label="Statement details">
          <tbody>
            <tr>
              <th>Paid to</th>
              <td>
                <b>{s.driver.name}</b>{s.driver.code ? <> <i className="pl-code">{s.driver.code}</i></> : null}
              </td>
              <th>Period</th>
              <td>{s.periodLabel}</td>
              <th>Finalized</th>
              <td>{s.finalizedAt ? dayYear(s.finalizedAt) : "—"}</td>
            </tr>
            {payoutText ? (
              <tr>
                <th>Payout</th>
                <td colSpan={5}>{payoutText}</td>
              </tr>
            ) : null}
          </tbody>
        </table>

        <h2>Loads</h2>
        {st.lines.length === 0 ? (
          <p>No loads on this statement.</p>
        ) : (
          <table aria-label="Loads paid">
            <thead>
              <tr>
                <th>Load</th>
                <th>Delivered</th>
                <th>How it was worked out</th>
                <th className="num">Pay</th>
              </tr>
            </thead>
            <tbody>
              {st.lines.map((l) => (
                <tr key={lineKey(l)}>
                  <td>
                    {/* Settlements plan 5.2: the load opens in its drawer; on paper it is just the number. */}
                    <Link href={`/loads/${l.loadId}`} className="rp-link">{l.loadNumber ?? "—"}</Link>
                    <div className="rp-meta">{l.lane}</div>
                  </td>
                  <td>{l.deliveredAt ? dayYear(l.deliveredAt) : "—"}</td>
                  <td>
                    {l.basis}
                    {l.milesGap ? <div className="rp-meta">{l.milesGap}</div> : null}
                  </td>
                  <td className="num">{l.amount == null ? "—" : usd(l.amount, 2)}</td>
                </tr>
              ))}
              <tr>
                <td colSpan={3}>
                  <b>Pay for loads</b>
                </td>
                <td className="num">
                  <b>{usd(st.loadsTotal, 2)}</b>
                </td>
              </tr>
            </tbody>
          </table>
        )}

        {st.adjustments.length > 0 ? (
          <>
            <h2>Adjustments</h2>
            <table aria-label="Adjustments">
              <tbody>
                {st.adjustments.map((a, i) => (
                  <tr key={i}>
                    <td>{adjustmentText(a)}</td>
                    <td className={`num ${a.amount < 0 ? "rp-bad" : ""}`}>{usd(a.amount, 2)}</td>
                  </tr>
                ))}
                <tr>
                  <td>
                    <b>Adjustments</b>
                  </td>
                  <td className="num">
                    <b>{usd(st.adjustmentsTotal, 2)}</b>
                  </td>
                </tr>
              </tbody>
            </table>
          </>
        ) : null}

        <FuelLedger fuel={st.fuel} total={st.fuelTotal} />
        <DeductionLedger deductions={st.deductions} total={st.deductionsTotal} />

        <NetPay driverName={s.driver.name} loadsTotal={st.loadsTotal} fuelTotal={st.fuelTotal} adjustmentsTotal={st.adjustmentsTotal} deductionsTotal={st.deductionsTotal} total={st.total} hasFuel={st.fuel.length > 0} hasDeductions={st.deductions.length > 0} />
        {s.status === "final" ? <EscrowLedger escrow={(await statementBalances(s)).escrow} /> : null}
        <p className="rp-foot">
          {payNote(st)} Taxes and payroll withholding are not worked out here.
        </p>
      </article>
    </>
  );
}
