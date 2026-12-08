import { phoneText } from "@/lib/contact";
import Link from "next/link";
import { notFound } from "next/navigation";
import React from "react";
import { Prisma } from "@prisma/client";
import { ChaseActions } from "@/components/desk/chase-actions";
import { CopyText } from "@/components/desk/copy-text";
import { DocHead } from "@/components/desk/doc-head";
import { ReadOnlyBanner } from "@/components/desk/kit/read-only";
import { PrintButton } from "@/components/desk/kpi/print-button";
import { FactorPanel } from "@/components/desk/partner-actions";
import { CreditMemoDialog, VoidCreditButton } from "@/components/desk/credit-memo";
import { SupplementalDialog, VoidSupplementalButton } from "@/components/desk/supplemental-invoice";
import { ConfirmForm } from "@/components/desk/kit/confirm-form";
import { PaidDialog } from "@/components/desk/load-actions";
import { undoPaidAction, undoSupplementalPaymentAction } from "@/app/(desk)/actions";
import { dateTime, dayYear, miles, shortDate, usd } from "@/lib/desk-format";
import { factorCollects, invoiceEmailText, isSentVia, reminderText, SENT_VIA_LABEL, termsLabel } from "@/lib/invoicing";
import { EmailInvoiceButton } from "@/components/desk/email-invoice";
import { invoiceEmailSetup } from "@/server/tl/invoice-email";
import { MarkSentButton } from "@/components/desk/mark-sent";
import { moneyState } from "@/lib/money-state";
import { daysPastDue, isOverdue } from "@/lib/overdue";
import { paidMethodLabel } from "@/lib/pay-method";
import { can, whoCan } from "@/lib/roles";
import { factoringLabel, getFactoringView } from "@/server/partners/factoring";
import { checkAccess, requirePage } from "@/server/tl/access";
import { unbilledDetentionOfLoad } from "@/server/tl/detention";
import { getInvoice, pairedExcessOf, unbilledExtrasOfLoad } from "@/server/tl/invoicing";
import { factoringNotice } from "@/server/tl/invoice-pdf";
import { noticeOfAssignment } from "@/lib/invoice-pdf";
import { currentAllowed } from "@/server/tl/scope";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: { id: string } }) {
  // Not even the invoice's number in the tab for someone without figures (Invoices Q-1A).
  if (!(await checkAccess("figures")).ok) return { title: "Invoice · TrueLane" };
  const terminal = await currentAllowed();
  const inv = await getInvoice(params.id, undefined, terminal);
  return { title: inv?.invoiceNumber ?? "Invoice · TrueLane" };
}

/**
 * One invoice as it was billed, on a sheet that prints cleanly or saves as a PDF. It shows the lines the invoice kept, who it is for, the load
 * it came from and each stop, so the broker's accounts team has what it needs to pay it. It is emailed from here when the server has email set up (Invoices review 2.3), or
 * downloaded and sent from the person's own email and marked sent. When it is past due, the reminder is written and ready to copy into the dispatcher's own email.
 */
export default async function InvoicePage({ params, searchParams }: { params: { id: string }; searchParams?: { writeoff?: string } }) {
  // Invoice money is for someone with figures (Chris, Invoices Q-1A).
  await requirePage("figures");
  const terminal = await currentAllowed();
  const [inv, factoring, access] = await Promise.all([
    getInvoice(params.id, undefined, terminal),
    getFactoringView(params.id),
    checkAccess("read")
  ]);
  if (!inv) notFound();
  // A factored invoice is payable only to the factor (UCC 9-406): the sheet prints the same notice and remit-to as the PDF, never the carrier's own (docs/MONEY_PLAN.md, rule C).
  const notice = await factoringNotice(inv.factoringStatus, inv.factoringReference);
  const me = access.ok ? access.identity : null;
  const canBill = !!me && can(me.role, me.grants, "bill");
  const canWriteOff = !!me && can(me.role, me.grants, "writeoff");
  const canAdmin = !!me && can(me.role, me.grants, "admin");
  const isSupplemental = !!inv.supplementOf;
  const loadTargetId = inv.supplementOf?.loadId ?? inv.loads[0]?.id ?? null;
  // Whether the server can email invoices (2.3); the words for the person's own email are built either way, for the fallback.
  const emailSetup = invoiceEmailSetup();
  const parentLoadId = !isSupplemental && inv.loads.length === 1 ? inv.loads[0]!.id : null;
  const [parentUnbilledDetention, parentUnbilledExtras] =
    canBill && inv.recordId && parentLoadId
      ? await Promise.all([unbilledDetentionOfLoad(parentLoadId), unbilledExtrasOfLoad(parentLoadId)])
      : [0, []];
  const openDamageWriteOff = searchParams?.writeoff === "damage_claim" && canWriteOff;
  const now = new Date();
  const lastPayment = inv.payments[inv.payments.length - 1] ?? null;
  // The supplemental billed from the latest payment's extra: the undo voids it too, so the confirm names it (Invoices review 1.2).
  const pairedExcess = canAdmin && lastPayment && inv.recordId ? await pairedExcessOf(inv.recordId) : null;
  const loadWord = inv.loads.length > 1 ? `${inv.loads.length} loads` : "the load";
  const overdue = inv.status === "invoiced" && isOverdue(inv.sent, inv.terms, now);
  const pastDue = daysPastDue(inv.sent, inv.terms, now) ?? 0;
  const daysLeft = Math.max(0, -pastDue);
  const stamp =
    inv.status === "void"
      ? { text: inv.voidReason ? `Void · ${inv.voidReason}` : "Void", tone: "bad" as const }
      : inv.status === "paid"
        ? { text: `Paid ${inv.paidAt ? shortDate(inv.paidAt) : ""}`.trim(), tone: "good" as const }
        : overdue
          ? { text: `Overdue ${Math.max(1, pastDue)} ${Math.max(1, pastDue) === 1 ? "day" : "days"}`, tone: "bad" as const }
          : { text: daysLeft === 0 ? "Due today" : `Due in ${daysLeft} ${daysLeft === 1 ? "day" : "days"}`, tone: "plain" as const };
  const reminder = reminderText({
    broker: inv.billTo.name,
    invoiceNumber: inv.invoiceNumber,
    loadNumber: inv.load.number,
    poNumber: inv.poNumber,
    amount: inv.status === "invoiced" ? inv.balance : inv.total,
    sent: inv.sent,
    due: inv.due,
    now,
    origin: inv.load.origin,
    destination: inv.load.destination
  });

  return (
    <>
      <div className="no-print" style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16, alignItems: "center" }}>
        <Link href="/invoices" className="tl-btn">
          All invoices
        </Link>
        {inv.supplementOf ? (
          <Link href={`/invoices/${inv.supplementOf.loadId ?? inv.supplementOf.id}`} className="tl-btn">
            Parent {inv.supplementOf.number}
          </Link>
        ) : null}
        {loadTargetId ? (
          <Link href={`/loads/${loadTargetId}`} className="tl-btn">
            Open the load
          </Link>
        ) : null}
        <PrintButton documentTitle={inv.invoiceNumber} />
        {/* The PDF made on the server: the same file a factoring packet will carry (docs/MONEY_PLAN.md, rule H). */}
        <a href={`/invoices/${isSupplemental ? inv.recordId : inv.id}/pdf`} className="tl-btn" target="_blank" rel="noopener">
          PDF
        </a>
        {canBill && loadTargetId && inv.status !== "void" ? (
          <a href={`/invoices/${loadTargetId}/packet${isSupplemental && inv.recordId ? `?invoiceId=${inv.recordId}` : ""}`} className="tl-btn" target="_blank" rel="noopener">
            Download packet
          </a>
        ) : null}
        {canBill && inv.recordId && inv.status !== "void" ? (
          <EmailInvoiceButton
            invoiceId={inv.recordId}
            number={inv.invoiceNumber ?? "This invoice"}
            to={inv.billTo.email}
            ready={emailSetup.ok ? { ok: true } : { ok: false, why: emailSetup.why }}
            factor={notice ? notice.factor : null}
            pdfHref={`/invoices/${isSupplemental ? inv.recordId : inv.id}/pdf`}
            hasPacket={!!loadTargetId}
            mail={invoiceEmailText({
              company: inv.issuer,
              phone: inv.company.phone,
              number: inv.invoiceNumber ?? "",
              loadNumbers: inv.loads.map((x) => x.number ?? "").filter(Boolean),
              poNumber: inv.poNumber,
              amount: inv.balance,
              due: inv.due,
              withPacket: false,
              factor: notice ? { name: notice.factor, remitTo: notice.remitTo, noaText: notice.noaText ?? null } : null
            })}
            sent={!!inv.sentRecord}
          />
        ) : null}
        {canBill && inv.recordId && inv.status !== "void" ? (
          <MarkSentButton invoiceId={inv.recordId} number={inv.invoiceNumber ?? "This invoice"} to={inv.billTo.email} sent={!!inv.sentRecord} size="primary" />
        ) : null}
        {inv.recordId && inv.status !== "void" ? (
          // Whether it went to the customer (Invoices review 2.2). On screen only: the printed invoice says nothing about its own sending.
          <span className="tl-sub">
            {inv.sentRecord
              ? `Sent ${dayYear(inv.sentRecord.at)} by ${isSentVia(inv.sentRecord.via) ? SENT_VIA_LABEL[inv.sentRecord.via].toLowerCase() : (inv.sentRecord.via ?? "other")}${inv.sentRecord.to ? ` to ${inv.sentRecord.to}` : ""}`
              : "Not sent to the customer yet"}
          </span>
        ) : null}
        {canBill && !isSupplemental && inv.recordId && inv.status !== "void" ? (
          <SupplementalDialog
            invoiceId={inv.recordId}
            invoiceNumber={inv.invoiceNumber}
            loadId={inv.loads[0]?.id ?? inv.id}
            unbilledDetention={parentUnbilledDetention}
            unbilledExtras={parentUnbilledExtras.map((e) => ({ kind: e.kind === "stop_off" ? ("stop_off" as const) : ("other" as const), label: e.label, amount: e.amount }))}
            factored={!!factoring && factoring.status !== "none" && factoring.status !== "rejected"}
            size="sm"
          />
        ) : null}
        {canBill && inv.status === "invoiced" ? (
          <PaidDialog
            loadId={loadTargetId ?? inv.id}
            invoiceId={isSupplemental ? (inv.recordId ?? inv.id) : undefined}
            invoiceNumber={inv.invoiceNumber}
            billed={inv.total}
            owing={inv.balance}
            canWriteOff={canWriteOff}
            defaultShortCode={openDamageWriteOff ? "damage_claim" : undefined}
            defaultOpen={openDamageWriteOff}
            size="sm"
          />
        ) : null}
        {/* A credit on an invoice a factor has is the factor's to settle (server/tl/invoicing.ts refuses it), so it is not offered. */}
        {canBill && inv.status === "invoiced" && inv.recordId && inv.balance > 0 && !["requested", "submitted", "funded"].includes(isSupplemental ? inv.factoringStatus : (factoring?.status ?? "none")) ? (
          <CreditMemoDialog loadId={isSupplemental ? (loadTargetId ?? inv.id) : inv.id} invoiceId={isSupplemental ? inv.recordId : undefined} invoiceNumber={inv.invoiceNumber} owingCents={new Prisma.Decimal(inv.balance).times(100).toDecimalPlaces(0).toNumber()} />
        ) : null}
        {/* A void invoice is closed: nothing on it is taken back or changed (the server refuses it too, Invoices review 1.6). */}
        {canAdmin && lastPayment && lastPayment.source !== "credit" && inv.status !== "void" ? (
          <ConfirmForm
            action={isSupplemental ? undoSupplementalPaymentAction : undoPaidAction}
            fields={isSupplemental ? { invoiceId: inv.id } : { loadId: inv.id }}
            label="Undo last payment"
            title={`Take back the latest payment on ${inv.invoiceNumber ?? "this invoice"}?`}
            eyebrow="Payment"
            confirmLabel="Take it back"
            destructive
            askReason
            draftKey={`invoice-undo-paid:${inv.id}`}>
            <p>The invoice goes back to owing what it did before that payment.</p>
            {pairedExcess ? <p>{pairedExcess}, billed from that payment&apos;s extra, is voided with it.</p> : null}
          </ConfirmForm>
        ) : null}
        {canAdmin && isSupplemental && inv.status === "invoiced" && !(inv.paidAmount && inv.paidAmount > 0) ? (
          <VoidSupplementalButton invoiceId={inv.id} number={inv.invoiceNumber ?? ""} amount={inv.total} />
        ) : null}
        {overdue && factorCollects(isSupplemental ? inv.factoringStatus : (factoring?.status ?? inv.factoringStatus)) ? (
          <span className="tl-note">The factor collects this invoice: a late payment is the factor&apos;s to chase.</span>
        ) : overdue ? (
          <>
            <CopyText size="md" label="Copy reminder" text={reminder} />
            <ChaseActions
              loadId={loadTargetId ?? inv.id}
              invoiceId={isSupplemental ? (inv.recordId ?? inv.id) : undefined}
              email={inv.billTo.email}
              phone={inv.billTo.phone}
              subject={`Invoice ${inv.invoiceNumber ?? ""} — past due`}
              body={reminder}
              lastChased={inv.lastChasedAt ? `${dayYear(inv.lastChasedAt)}${inv.lastChasedBy ? ` by ${inv.lastChasedBy}` : ""}` : null}
              canChase={canBill}
            />
          </>
        ) : null}
      </div>
      {!canBill ? <ReadOnlyBanner who={whoCan("bill")} what="this invoice" /> : null}
      {factoring ? (
        <FactorPanel
          info={{
            loadId: factoring.loadId,
            status: factoring.status,
            statusLabel: factoringLabel(factoring.status),
            referenceId: factoring.referenceId,
            manifest: factoring.manifest,
            missingOptional: factoring.missingOptional.length,
            blocked: factoring.blocked,
            paid: inv.status === "paid",
            canAct: canBill,
            who: whoCan("bill"),
            loadCount: factoring.loadCount,
            podPhotoOnly: factoring.podPhotoOnly,
            money: factoring.money,
            packetHref: canBill ? `/invoices/${inv.id}/packet` : undefined,
            scheduleHref: canBill ? `/invoices/schedule?loads=${inv.loads.map((x) => x.id).join(",")}` : undefined
          }}
        />
      ) : null}
      <article className="rp">
        <DocHead
          kicker={isSupplemental ? "Supplemental invoice" : "Invoice"}
          number={inv.invoiceNumber}
          company={inv.company}
          heroLabel={inv.status === "void" ? "Void" : inv.status === "paid" ? "Invoiced" : inv.paidAmount != null && inv.paidAmount > 0 ? "Balance due" : "Total due"}
          hero={usd(inv.status === "paid" || inv.status === "void" ? inv.total : inv.balance, 2)}
          sub={`${inv.supplementOf ? `Supplemental to ${inv.supplementOf.number} · ` : ""}${inv.status !== "paid" && inv.status !== "void" && inv.paidAmount != null && inv.paidAmount > 0 ? `of ${usd(inv.total, 2)}, ${usd(inv.paidAmount, 2)} ${inv.credits.some((c) => c.status === "paid") ? "received or credited" : "received"} · ` : ""}${inv.status === "void" ? "Not payable" : `Due ${shortDate(inv.due)}${inv.terms == null ? ", the invoice date" : ""}`} · ${termsLabel(inv.terms)}`}
          stamp={stamp}
        />

        <h2>Bill to</h2>
        <p>
          <b>{inv.billTo.name ?? "—"}</b>
          {inv.billTo.mc ? ` · MC ${inv.billTo.mc}` : ""}
        </p>
        {inv.billTo.email || inv.billTo.phone ? <p className="rp-meta">{[inv.billTo.email, phoneText(inv.billTo.phone)].filter(Boolean).join(" · ")}</p> : null}

        <table style={{ marginTop: 14 }} aria-label="Invoice details">
          <tbody>
            <tr>
              <th>Invoice date</th>
              <td>{dayYear(inv.sent)}</td>
              <th>Terms</th>
              <td>{termsLabel(inv.terms)}</td>
              <th>Due</th>
              <td>{inv.status === "void" ? "Not payable" : <b>{dayYear(inv.due)}</b>}</td>
            </tr>
            <tr>
              <th>{inv.loads.length > 1 ? "Loads" : "Load"}</th>
              <td>{inv.loads.length > 1 ? inv.loads.map((x) => x.number ?? "—").join(", ") : (inv.load.number ?? "—")}</td>
              <th>PO</th>
              <td>{inv.loads.length > 1 ? (inv.loads.map((x) => x.po).filter(Boolean).join(", ") || "—") : (inv.load.po ?? "—")}</td>
              <th>Delivered</th>
              <td>{inv.loads.length > 1 ? (inv.loads.map((x) => (x.delivered ? shortDate(x.delivered) : "—")).join(", ")) : inv.load.delivered ? dayYear(inv.load.delivered) : "—"}</td>
            </tr>
            {inv.loads.some((x) => x.rateCon || x.pro || x.bol) || inv.load.rateCon || inv.load.pro || inv.load.bol ? (
              <tr>
                <th>Rate con #</th>
                <td>{inv.loads.length > 1 ? inv.loads.map((x) => x.rateCon).filter(Boolean).join(", ") || "—" : (inv.load.rateCon ?? "—")}</td>
                <th>PRO #</th>
                <td>{inv.loads.length > 1 ? inv.loads.map((x) => x.pro).filter(Boolean).join(", ") || "—" : (inv.load.pro ?? "—")}</td>
                <th>BOL #</th>
                <td>{inv.loads.length > 1 ? inv.loads.map((x) => x.bol).filter(Boolean).join(", ") || "—" : (inv.load.bol ?? "—")}</td>
              </tr>
            ) : null}
          </tbody>
        </table>

        <h2>Charges</h2>
        <table aria-label="Charges">
          <thead>
            <tr>
              <th>Description</th>
              <th className="num">Amount</th>
            </tr>
          </thead>
          <tbody>
            {inv.lines.map((l, i) => (
              <tr key={`${i}:${l.label}`}>
                <td>{l.label}</td>
                <td className="num">{usd(l.amount, 2)}</td>
              </tr>
            ))}
            <tr>
              <td>
                <b>Total due</b>
              </td>
              <td className="num">
                <b>{usd(inv.total, 2)}</b>
              </td>
            </tr>
          </tbody>
        </table>

        <h2>{inv.loads.length > 1 ? `The ${inv.loads.length} loads` : "The load"}</h2>
        {inv.loads.map((ld, n) => (
          <div key={ld.id} className={n > 0 ? "rp-gap" : undefined}>
            <p>
              {inv.loads.length > 1 ? <b>{ld.number ?? "Load"} · </b> : null}
              {ld.origin || ld.destination ? `${ld.origin ?? "Pickup not recorded"} to ${ld.destination ?? "delivery not recorded"}` : "Lane not recorded"}
              {ld.miles > 0 ? ` · ${miles(ld.miles)} loaded` : ""}
            </p>
            <table className="rp-t8" aria-label={`Stops of ${ld.number ?? "the load"}`}>
              <thead>
                <tr>
                  <th>Stop</th>
                  <th>Place</th>
                  <th>Arrived</th>
                  <th>References</th>
                </tr>
              </thead>
              <tbody>
                {ld.stops.map((st) => (
                  <tr key={st.sequence}>
                    <td style={{ textTransform: "capitalize" }}>
                      {st.sequence}. {st.role}
                    </td>
                    <td>
                      {st.name ?? st.address}
                      <div className="rp-meta">{st.address}</div>
                    </td>
                    <td>{st.arrived ? dateTime(st.arrived) : "—"}</td>
                    <td>{st.refs.length > 0 ? st.refs.join(", ") : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
        {inv.loads.length === 1 && inv.load.closedWithoutPod ? <p className="rp-meta rp-t8">Proof of delivery: none, {inv.load.podNote ?? "no reason given"}.</p> : inv.loads.length === 1 && inv.load.podNote ? <p className="rp-meta rp-t8">Proof of delivery: {inv.load.podNote}.</p> : null}

        {inv.status === "paid" ? (
          <>
            <h2>Payment</h2>
            <p>
              {`Paid${inv.paidAt ? ` ${dayYear(inv.paidAt)}` : ""}${inv.paidMethod ? ` by ${paidMethodLabel(inv.paidMethod).toLowerCase()}` : ""}: `}
              <b>{usd(inv.paidAmount, 2)}</b>
              {(() => {
                const m = moneyState({ paymentStatus: "paid", billed: inv.total, received: inv.paidAmount ?? inv.total, writeOffAmount: inv.writeOffAmount, writeOffReason: inv.writeOffReason });
                return m.key === "paid" ? <span className="rp-good"> · paid in full</span> : <span className={m.tone === "bad" ? "rp-bad" : ""}> · {m.label.toLowerCase()}: {m.detail}</span>;
              })()}
            </p>
          </>
        ) : null}
        {inv.payments.length > 0 ? (
          <>
            <h2>{inv.status === "paid" ? "Payments received" : "Payments so far"}</h2>
            <table className="rp-table" aria-label="Payments received">
              <tbody>
                {inv.payments.map((p, i) => (
                  <tr key={i}>
                    <td>
                      {dayYear(p.paidAt)}
                      {p.source === "credit" ? " · credit memo" : p.source === "credit_balance" ? " · from the customer's credit" : p.method ? ` · ${paidMethodLabel(p.method).toLowerCase()}` : ""}
                      {p.reference && p.source !== "credit_balance" ? ` · ref ${p.reference}` : ""}
                      {p.payer ? ` · from ${p.payer}` : ""}
                    </td>
                    <td className="num">{usd(p.amount, 2)}</td>
                  </tr>
                ))}
                {inv.status === "invoiced" ? (
                  <tr>
                    <td>
                      <b>Still owed</b>
                    </td>
                    <td className="num">
                      <b>{usd(inv.balance, 2)}</b>
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </>
        ) : null}

        {inv.credits.length > 0 ? (
          <>
            <h2>Credit memos</h2>
            <table className="rp-table" aria-label="Credit memos">
              <tbody>
                {inv.credits.map((c) => (
                  <tr key={c.id} className={c.status === "void" ? "rp-dim" : undefined}>
                    <td>
                      <b>{c.number}</b> · {dayYear(c.issuedAt)} · {c.label}
                      {c.status === "void" ? ` · void${c.voidReason ? `: ${c.voidReason}` : ""}` : c.reason ? <span className="rp-meta"> {c.reason}</span> : null}
                    </td>
                    <td className="num">{c.status === "void" ? <s>{usd(-c.amount, 2)}</s> : usd(-c.amount, 2)}</td>
                    <td className="num no-print">{canWriteOff && c.status !== "void" && inv.status !== "void" ? <VoidCreditButton memoId={c.id} number={c.number} amount={c.amount} /> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : null}

        {inv.supplementals.length > 0 ? (
          <>
            <h2>Supplemental invoices</h2>
            <table className="rp-table" aria-label="Supplemental invoices">
              <tbody>
                {inv.supplementals.map((s) => (
                  <tr key={s.id} className={s.status === "void" ? "rp-dim" : undefined}>
                    <td>
                      <Link href={`/invoices/${s.id}`}>
                        <b>{s.number}</b>
                      </Link>
                      {" · "}
                      {dayYear(s.issuedAt)} · {s.lines.map((l) => l.label).join(", ")}
                      {s.status === "void" ? ` · void${s.voidReason ? `: ${s.voidReason}` : ""}` : s.status === "paid" ? " · paid" : ` · open ${usd(s.balance, 2)}`}
                    </td>
                    <td className="num">{s.status === "void" ? <s>{usd(s.total, 2)}</s> : usd(s.total, 2)}</td>
                    <td className="num no-print">
                      <a href={`/invoices/${s.id}/pdf`} className="tl-btn sm" target="_blank" rel="noopener">
                        PDF
                      </a>{" "}
                      {canAdmin && s.status === "open" && s.paidTotal === 0 ? <VoidSupplementalButton invoiceId={s.id} number={s.number} amount={s.total} /> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : null}

        {/* A void copy asks no one to pay: no notice, no remit-to (the PDF says the same, Invoices review 1.6). */}
        {inv.status === "void" ? null : notice ? (
          <>
            <h2>Notice of assignment</h2>
            <p className="rp-pre">{noticeOfAssignment(notice, inv.invoiceNumber)}</p>
            {inv.status !== "paid" ? <p className="rp-pre">Remit payment to: {notice.remitTo ?? `${notice.factor} (address from the factor)`}</p> : null}
          </>
        ) : inv.status !== "paid" && (inv.company.remitTo || inv.company.paymentNote) ? (
          <>
            <h2>How to pay</h2>
            {inv.company.remitTo ? <p className="rp-pre">Remit payment to: {inv.company.remitTo}</p> : null}
            {inv.company.paymentNote ? <p className="rp-meta rp-pre">{inv.company.paymentNote}</p> : null}
          </>
        ) : null}

        <p className="rp-foot">Prepared {dateTime(now)}.</p>
      </article>
    </>
  );
}
