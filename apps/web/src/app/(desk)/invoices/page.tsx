import { currentTerminal } from "@/server/tl/terminal";
import { currentAllowed } from "@/server/tl/scope";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { workspaceTimezone } from "@/server/tl/zone";
import { dueAt, isOverdue, daysPastDue, deskDaysBetween, daysAgoWords } from "@/lib/overdue";
import Link from "next/link";
import React from "react";
import { Prisma } from "@prisma/client";
import { agingFor, asInvoiceShow, countInvoices, INVOICE_SHOWS, INVOICE_SORT_KEYS, listInvoiceRows, listOpenSupplementals, SUPPLEMENTAL_OUT_CAP, voidedInvoicesMatching, type InvoiceSort } from "@/server/tl/queries";
import { listHistory } from "@/server/tl/history";
import { ChaseActions } from "@/components/desk/chase-actions";
import { ApplyPaymentButton } from "@/components/desk/apply-payment";
import { WaiveDetentionButton } from "@/components/desk/waive-detention";
import { ReadOnlyBanner } from "@/components/desk/kit/read-only";
import { asPage, asSort, nextSortParam } from "@/lib/paging";
import { factorCollects, isSentVia, POD_REQUIRED_BLOCKER, reminderText, SENT_VIA_LABEL, TERMS_NOT_ON_FILE } from "@/lib/invoicing";
import { MarkSentButton } from "@/components/desk/mark-sent";
import { checkAccess, requirePage } from "@/server/tl/access";
import { can, whoCan } from "@/lib/roles";
import { Pager } from "@/components/desk/pager";
import { getDetentionRecovery } from "@/server/tl/detention";
import { listProposed } from "@/server/tl/detention-evidence";
import { factoringLabel } from "@/server/partners/factoring";
import { InvoiceDialog, PaidDialog } from "@/components/desk/load-actions";
import { TogetherBar, TogetherPick, TogetherProvider, type TogetherLoad } from "@/components/desk/invoice-together";
import { FactoringBatches } from "@/components/desk/factoring-batches";
import { getFactoringTerms } from "@/server/partners/factoring-terms";
import { listFactoringBatches } from "@/server/partners/factoring-batch";
import { scheduleRows } from "@/server/partners/factoring-schedule";
import { splitReady } from "@/lib/factoring-schedule";
import { Card, PageHead, Stat, Tabs } from "@/components/desk/ui";
import { DataTable, type Column, type Row, type SortHref } from "@/components/desk/data-table";
import { DataTableTools } from "@/components/desk/data-table-tools";
import { EmptyState } from "@/components/desk/kit/states";
import { dayYear, usd } from "@/lib/desk-format";
import { spanText } from "@/lib/planner";
import { moneyState } from "@/lib/money-state";

export const metadata = { title: "Invoices · TrueLane" };

type Inv = Awaited<ReturnType<typeof listInvoiceRows>>[number];

const DETENTION: Column[] = [
  { key: "load", label: "Load", sticky: true, width: 150 },
  { key: "broker", label: "Customer", max: 170 },
  { key: "done", label: "Delivered", priority: 2 },
  { key: "waited", label: "Waited", align: "num", priority: 2 },
  { key: "billable", label: "Past free time", align: "num", priority: 2 },
  { key: "status", label: "Where it stands", max: 220 },
  { key: "amount", label: "Still owed", align: "num" },
  { key: "act", label: <span className="db-sr-only">Actions</span>, align: "num" }
];
const READY: Column[] = [
  { key: "load", label: "Load", sticky: true, width: 150, sortable: true },
  { key: "lane", label: "Lane", max: 240 },
  { key: "done", label: "Delivered", sortable: true, priority: 2 },
  { key: "amount", label: "Amount", align: "num", sortable: true },
  { key: "act", label: <span className="db-sr-only">Actions</span>, align: "num" }
];
const OUT: Column[] = [
  { key: "invoice", label: "Invoice", sticky: true, width: 150, max: 200, sortable: true },
  { key: "broker", label: "Customer", sortable: true, max: 130 },
  { key: "sent", label: "Invoiced", sortable: true, priority: 2 },
  { key: "due", label: "Due", sortable: true },
  { key: "amount", label: "Owed", align: "num", sortable: true },
  { key: "act", label: <span className="db-sr-only">Actions</span>, align: "num" }
];
const SUPP: Column[] = [
  { key: "invoice", label: "Supplemental", sticky: true, width: 150, max: 200 },
  { key: "broker", label: "Customer", max: 130 },
  { key: "sent", label: "Invoiced", priority: 2 },
  { key: "due", label: "Due" },
  { key: "amount", label: "Owed", align: "num" },
  { key: "act", label: <span className="db-sr-only">Actions</span>, align: "num" }
];
/**
 * Whether an invoice went to the customer (Invoices review 2.2). Not sent yet: a "Not sent" chip under its due date (shown at every width: it is why it is not paid), warn from the next day on the desk's
 * calendar (an invoice made today and sent this afternoon is normal); for those who bill the chip opens Mark sent. Sent: "via Email" under the invoice date. Invoices made before the
 * desk tracked sending, and imported or seeded history, count as sent on their invoice date via Other (migration 20270128000000 and ensureInvoiceRecords; Chris 2026-12-06), so only
 * invoices made on the desk from then on can show the chip.
 */
function notSentChip(o: { id: string; number: string; to: string | null; issuedAt: Date | null; now: Date; canMark: boolean }): React.ReactNode {
  const tone = o.issuedAt && deskDaysBetween(o.issuedAt, o.now) >= 1 ? "warn" : "muted";
  return <span className="sub">{o.canMark ? <MarkSentButton invoiceId={o.id} number={o.number} to={o.to} sent={false} chip={tone} /> : <span className={`tl-chip say ${tone}`}>Not sent</span>}</span>;
}
/** A late invoice's days late, as the desk's status kicker: a dot and a word (Invoices review Phase 5; the row's own flag is a dot in its first cell, never a coloured edge). */
const lateKicker = (days: number): React.ReactNode => (
  <span className="t-st" data-tone="bad">
    {days} {days === 1 ? "day" : "days"} late
  </span>
);
const viaLine = (sentAt: Date | null, sentVia: string | null): React.ReactNode => (sentAt ? <span className="sub">via {isSentVia(sentVia) ? SENT_VIA_LABEL[sentVia] : (sentVia ?? "other")}</span> : null);

const PAID: Column[] = [
  { key: "invoice", label: "Invoice", sticky: true, width: 150, max: 160, sortable: true },
  { key: "broker", label: "Customer", sortable: true, max: 170 },
  { key: "sent", label: "Invoiced", sortable: true, priority: 2 },
  { key: "paid", label: "Paid", sortable: true },
  { key: "amount", label: "Received", align: "num", sortable: true, max: 360 }
];

const READY_PAGE = 25;
const OUT_PAGE = 50;
const PAID_PAGE = 50;
/** The detention card lists the largest amounts still owed; the total above it is for all of them. */
const DETENTION_SHOWN = 25;
/** And it opens with the first few: what is owed on invoices comes first on this page. */
const DETENTION_FIRST = 5;

type Params = { detention?: string; ready?: string; out?: string; paid?: string; q?: string; show?: string; readySort?: string; outSort?: string; paidSort?: string };

export default async function InvoicesPage({ searchParams }: { searchParams?: Params }) {
  // Each list is read on its own and a page at a time, because a fleet can have thousands waiting to be invoiced, out, or paid: the oldest first for what still needs
  // work, the newest first for what is paid. One search looks through all three, and a filter narrows what is out.
  const q = (searchParams?.q ?? "").trim();
  const show = asInvoiceShow(searchParams?.show);
  const detentionAll = searchParams?.detention === "all";
  // The header's terminal narrows the invoices too (loads placed in that terminal, and loads not placed anywhere yet).
  const terminal = await currentTerminal();
  // What the person may open (their own terminals, not the header's choice): an invoice carrying a load outside them is listed with no link (Invoices review 1.4).
  const allowed = await currentAllowed();
  // Invoice money is for someone with figures (Chris, Invoices Q-1A): a viewer or a driver manager is told the page is not there.
  await requirePage("figures");
  const access = await checkAccess("read");
  const me = access.ok ? access.identity : null;
  const canBill = !!me && can(me.role, me.grants, "bill");
  const canWriteOff = !!me && can(me.role, me.grants, "writeoff");
  // A column's sort comes from the address, per list, and is kept only if the list can sort by it.
  const sortOf = (v: string | undefined): InvoiceSort => (v ? asSort(v, INVOICE_SORT_KEYS, { key: "sent", dir: "asc" }) : null);
  const readySort = sortOf(searchParams?.readySort);
  const outSort = sortOf(searchParams?.outSort);
  const paidSort = sortOf(searchParams?.paidSort);
  const [readyTotal, outTotal, paidTotal, scopedAll, unscopedAll] = await Promise.all([
    countInvoices("ready", undefined, q, terminal),
    countInvoices("out", undefined, q, terminal, show),
    countInvoices("paid", undefined, q, terminal),
    terminal ? countInvoices("all", undefined, "", terminal) : Promise.resolve(0),
    terminal ? countInvoices("all", undefined, "", null) : Promise.resolve(0)
  ]);
  const hiddenByTerminal = terminal ? Math.max(0, unscopedAll - scopedAll) : 0;
  const pageOf = (param: string | undefined, total: number, size: number) => Math.min(asPage(param), Math.max(1, Math.ceil(total / size)));
  const readyPage = pageOf(searchParams?.ready, readyTotal, READY_PAGE);
  const outPage = pageOf(searchParams?.out, outTotal, OUT_PAGE);
  const paidPage = pageOf(searchParams?.paid, paidTotal, PAID_PAGE);
  const [toInvoice, open, paid, aging, detention, proposed, history, tz, supps, voided] = await Promise.all([
    listInvoiceRows(undefined, { scope: "ready", q, terminal, sort: readySort, skip: (readyPage - 1) * READY_PAGE, take: READY_PAGE }),
    listInvoiceRows(undefined, { scope: "out", q, terminal, show, allowed, sort: outSort, skip: (outPage - 1) * OUT_PAGE, take: OUT_PAGE }),
    listInvoiceRows(undefined, { scope: "paid", q, terminal, allowed, sort: paidSort, skip: (paidPage - 1) * PAID_PAGE, take: PAID_PAGE }),
    agingFor(Date.now(), undefined, terminal),
    getDetentionRecovery(undefined, new Date(), terminal),
    // What the trucks' own tracks show at a stop that nobody has recorded or confirmed (docs/DETENTION_EVIDENCE.md): not counted anywhere until a person confirms it.
    listProposed(terminal),
    // How this customer has treated the desk, when the search narrows to one (the Loads History computes it from the loads' own money columns).
    q ? listHistory({ q, pageSize: 1, terminal }) : Promise.resolve(null),
    workspaceTimezone(currentWorkspaceId()),
    // Open supplemental invoices are chased and paid on their own, so they are rows of their own under Out (the aging and the rail count them the same way).
    listOpenSupplementals(undefined, { q, terminal, show, allowed }),
    // A number that went to a customer and was taken back is still found by a search, and opens read-only.
    q ? voidedInvoicesMatching(q, undefined, terminal) : Promise.resolve([])
  ]);
  // Factoring by batch: only when this fleet's factor takes invoices as files (Settings, Factoring terms).
  const factoringTerms = await getFactoringTerms();
  const batchOn = factoringTerms?.transport === "batch" && !!factoringTerms.batchMethod && !!factoringTerms.batchDestination;
  const [batchRows, batches] = batchOn ? await Promise.all([scheduleRows(undefined, terminal), listFactoringBatches()]) : [null, []];
  const batchSplit = batchRows ? splitReady(batchRows.rows) : null;
  const href = (over: { ready?: number; out?: number; paid?: number; show?: string | null; q?: string; detention?: boolean } = {}) => {
    const u = new URLSearchParams();
    const pages = { ready: readyPage, out: outPage, paid: paidPage, ...over };
    for (const [k, v] of Object.entries({ ready: pages.ready, out: pages.out, paid: pages.paid })) if (v > 1) u.set(k, String(v));
    const text = over.q ?? q;
    if (text) u.set("q", text);
    const sh = "show" in over ? over.show : show;
    if (sh) u.set("show", sh);
    if (over.detention ?? detentionAll) u.set("detention", "all");
    for (const [k, v] of [["readySort", searchParams?.readySort], ["outSort", searchParams?.outSort], ["paidSort", searchParams?.paidSort]] as const) if (v) u.set(k, v);
    const out = u.toString();
    return out ? `/invoices?${out}` : "/invoices";
  };
  // Where a column header goes, kept per list: ascending, then descending, then back to the list's own order.
  const sortLink = (param: "readySort" | "outSort" | "paidSort", current: InvoiceSort): SortHref => (key) => {
    const next = nextSortParam(current, key);
    const u = new URLSearchParams(href().split("?")[1] ?? "");
    u.delete(param);
    if (next) u.set(param, next);
    for (const k of ["ready", "out", "paid"]) u.delete(k);
    const out = u.toString();
    return { href: out ? `/invoices?${out}` : "/invoices", dir: current?.key === key ? current.dir : "none" };
  };
  const exportHref = (scope: "all" | "ready" | "out" | "paid", sortParam?: string) => {
    const u = new URLSearchParams();
    if (scope !== "all") u.set("scope", scope);
    if (q) u.set("q", q);
    if ((scope === "out" || scope === "all") && show) u.set("show", show);
    if (sortParam) u.set("sort", sortParam);
    const s = u.toString();
    return s ? `/export/invoices?${s}` : "/export/invoices";
  };
  const dueOf = (r: Inv) => dueAt(r.invoicedAt, r.payTermsDays);

  const detentionOwed = detention.rows.filter((r) => r.unbilled > 0 || r.noRate);
  const detentionRows: Row[] = [...detentionOwed]
    .sort((a, b) => b.unbilled - a.unbilled)
    .slice(0, detentionAll ? DETENTION_SHOWN : DETENTION_FIRST)
    .map((r) => ({
      id: r.loadId,
      href: `/loads/${r.loadId}`,
      search: [r.loadNumber, r.broker].filter(Boolean).join(" "),
      cells: {
        load: (<><Link href={`/loads/${r.loadId}`}>{r.loadNumber}</Link><span className="sub">{r.lane}</span></>),
        broker: r.broker,
        done: dayYear(r.completedAt),
        waited: spanText(r.totalWaitMinutes),
        billable: spanText(r.billableMinutes),
        status: r.noRate ? <span className="tl-chip say muted">No detention rate on this truck</span> : r.invoiced ? <span className="tl-chip say warn">Left off the invoice</span> : <span className="tl-chip info">Not invoiced yet</span>,
        amount: r.noRate ? <span className="dim">—</span> : usd(r.unbilled, 2),
        act: canBill && r.unbilled > 0 ? <WaiveDetentionButton loadId={r.loadId} loadNumber={r.loadNumber} amount={r.unbilled} /> : null
      }
    }));
  // The loads that can be ticked for one invoice: line haul plus fuel surcharge in cents (detention is added on a load's own invoice), and why a load cannot be invoiced yet.
  const togetherLoads: TogetherLoad[] = toInvoice.map((r) => ({
    id: r.id,
    loadNumber: r.loadNumber,
    customer: r.broker,
    mc: r.brokerMc,
    customerId: r.customerId,
    cents: new Prisma.Decimal(r.invoiceContext.rate).plus(r.invoiceContext.surcharge).times(100).toDecimalPlaces(0).toNumber(),
    defaultNumber: r.defaultNumber,
    defaultTerms: r.invoiceContext.defaultTerms,
    // The POD rule does not stop a tick: Invoice together names the loads without one and invoices them with one reason, audited on each (Invoices review 2.1, R10), as the
    // single invoice dialog does. Any other blocker does.
    blocked: r.readiness.blockers.find((b) => b !== POD_REQUIRED_BLOCKER) ?? null
  }));
  const readyRows: Row[] = toInvoice.map((r) => ({
    id: r.id,
    href: `/loads/${r.id}`,
    search: [r.loadNumber, r.broker, r.lane].filter(Boolean).join(" "),
    cells: {
      load: (<><TogetherPick id={r.id} /><Link href={`/loads/${r.id}`}>{r.loadNumber}</Link><span className="sub">{r.broker}</span></>),
      // How long it has waited to be billed, on the desk's calendar (Invoices review 2.4), under the lane so it shows at every width; the list is the oldest first.
      lane: (
        <>
          {r.lane}
          {r.completedAt ? <span className="sub">Delivered {daysAgoWords(r.completedAt)}</span> : null}
        </>
      ),
      done: dayYear(r.completedAt),
      amount: (
        <>
          {usd(r.readyAmount, 2)}
          {r.detentionBillable > 0 ? <span className="sub">includes {usd(r.detentionBillable, 2)} detention</span> : null}
        </>
      ),
      act: canBill ? <InvoiceDialog loadId={r.id} loadNumber={r.loadNumber ?? "This load"} billTo={r.broker} defaults={{ number: r.defaultNumber }} context={r.invoiceContext} blockers={r.readiness.blockers} cautions={r.readiness.cautions} size="sm" /> : null
    }
  }));
  const outRows: Row[] = open.map((r) => {
    // What the invoice itself still owes: an open supplemental is a row of its own below, paid and chased there, so it is not part of what this row's payment dialog asks for.
    const owing = r.status === "invoiced" ? Math.max(0, Math.round((r.balance - r.supplementalOpen) * 100) / 100) : r.balance;
    const due = dueOf(r);
    const now = new Date();
    const late = isOverdue(r.invoicedAt, r.payTermsDays, now);
    const lateDays = late ? (daysPastDue(r.invoicedAt, r.payTermsDays, now) ?? 1) : 0;
    return {
      id: r.id,
      href: `/loads/${r.id}`,
      flag: late ? "bad" : undefined,
      sort: { sent: r.invoicedAt?.getTime() ?? null, due: due?.getTime() ?? null },
      search: [r.invoiceNumber, r.broker, r.loadNumber, r.poNumber].filter(Boolean).join(" "),
      cells: {
        invoice: (
          <>
            {r.sharedOutside ? <span>{r.invoiceNumber ?? "No number"}</span> : <Link href={`/invoices/${r.id}`}>{r.invoiceNumber ?? "No number"}</Link>}
            <span className="sub">
              {r.loadNumber}
              {r.sharedOutside ? <> · <span className="tl-chip say muted">Shared with another terminal</span></> : null}
              {r.loadsOnInvoice > 1 ? ` · ${r.loadsOnInvoice} loads` : ""}
              {r.imported ? <> · <span className="tl-chip say muted">Imported</span></> : null}
              {r.factoringStatus !== "none" ? <> · <span className="tl-chip say info">{factoringLabel(r.factoringStatus)}</span></> : null}
            </span>
          </>
        ),
        broker: r.broker,
        sent: (
          <>
            {dayYear(r.invoicedAt)}
            {viaLine(r.sentAt, r.sentVia)}
          </>
        ),
        due: (
          <>
            {dayYear(due)}
            {late ? <> {lateKicker(lateDays)}</> : null}
            {r.payTermsDays == null && r.invoicedAt ? <span className="sub">{TERMS_NOT_ON_FILE}: due on the invoice date</span> : null}
            {r.recordId && !r.sentAt ? notSentChip({ id: r.recordId, number: r.invoiceNumber ?? "This invoice", to: r.brokerEmail, issuedAt: r.invoicedAt, now, canMark: canBill && !r.sharedOutside }) : null}
          </>
        ),
        amount: (
          <>
            {usd(owing, 2)}
            {r.paidAmount != null && r.paidAmount > 0 ? <span className="sub">{moneyState({ paymentStatus: "invoiced", billed: r.amount, received: r.paidAmount, overdueDays: null }).detail}</span> : null}
            {r.supplementalOpen > 0 ? <span className="sub">plus {usd(r.supplementalOpen, 2)} supplemental, listed below</span> : null}
          </>
        ),
        // The payment, and for a late one the chase: an email already written, or a call, remembered on the invoice. The invoice and its reminder open from its number.
        // An invoice with a load outside the person's terminals is worked by someone who has them all (Invoices review 1.4).
        act: canBill && !r.sharedOutside ? (
          <>
            <PaidDialog loadId={r.id} invoiceNumber={r.invoiceNumber} billed={r.amount} owing={owing} canWriteOff={canWriteOff} tz={tz} size="sm" />
            {late && due && factorCollects(r.factoringStatus) ? (
              <span className="sub">The factor collects this one</span>
            ) : late && due ? (
              <ChaseActions
                what={r.invoiceNumber ?? r.loadNumber ?? "this invoice"}
                loadId={r.id}
                email={r.brokerEmail}
                phone={r.brokerPhone}
                canChase={canBill}
                lastChased={r.lastChasedAt ? dayYear(r.lastChasedAt) : null}
                subject={`Payment status: invoice ${r.invoiceNumber ?? ""}${r.loadNumber ? ` (load ${r.loadNumber})` : ""}`}
                body={reminderText({ broker: r.broker, invoiceNumber: r.invoiceNumber, loadNumber: r.loadNumber, poNumber: r.poNumber, amount: owing, sent: r.invoicedAt ?? now, due, now, origin: r.origin, destination: r.destination })}
              />
            ) : r.lastChasedAt ? (
              <span className="sub">Last chased {dayYear(r.lastChasedAt)}</span>
            ) : null}
          </>
        ) : r.lastChasedAt ? (
          <span className="sub">Last chased {dayYear(r.lastChasedAt)}</span>
        ) : null
      }
    };
  });
  const suppRows: Row[] = supps.rows.map((s) => {
    const now = new Date();
    const due = dueAt(s.issuedAt, s.termsDays);
    const late = isOverdue(s.issuedAt, s.termsDays, now);
    const lateDays = late ? (daysPastDue(s.issuedAt, s.termsDays, now) ?? 1) : 0;
    return {
      id: s.id,
      href: s.sharedOutside ? undefined : `/invoices/${s.id}`,
      flag: late ? "bad" : undefined,
      search: [s.number, s.parentNumber, s.customer, s.loadNumbers, s.poNumber].filter(Boolean).join(" "),
      cells: {
        invoice: (
          <>
            {s.sharedOutside ? <span>{s.number}</span> : <Link href={`/invoices/${s.id}`}>{s.number}</Link>}
            <span className="sub">
              Supplemental to {s.parentNumber}
              {s.sharedOutside ? <> · <span className="tl-chip say muted">Shared with another terminal</span></> : null}
              {s.factoringStatus !== "none" ? <> · <span className="tl-chip say info">{factoringLabel(s.factoringStatus)}</span></> : null}
            </span>
          </>
        ),
        broker: s.customer,
        sent: (
          <>
            {dayYear(s.issuedAt)}
            {viaLine(s.sentAt, s.sentVia)}
          </>
        ),
        due: (
          <>
            {dayYear(due)}
            {late ? <> {lateKicker(lateDays)}</> : null}
            {!s.sentAt ? notSentChip({ id: s.id, number: s.number, to: s.email, issuedAt: s.issuedAt, now, canMark: canBill && !s.sharedOutside }) : null}
          </>
        ),
        amount: (
          <>
            {usd(s.balance, 2)}
            {s.paidTotal > 0 ? <span className="sub">{moneyState({ paymentStatus: "invoiced", billed: s.total, received: s.paidTotal, overdueDays: null }).detail}</span> : null}
          </>
        ),
        act: canBill && !s.sharedOutside ? (
          <>
            <PaidDialog loadId={s.loadId ?? s.id} invoiceId={s.id} invoiceNumber={s.number} billed={s.total} owing={s.balance} canWriteOff={canWriteOff} tz={tz} size="sm" />
            {late && due && factorCollects(s.factoringStatus) ? (
              <span className="sub">The factor collects this one</span>
            ) : late && due ? (
              <ChaseActions
                what={s.number}
                loadId={s.loadId ?? s.id}
                invoiceId={s.id}
                email={s.email}
                phone={s.phone}
                canChase={canBill}
                lastChased={s.lastChasedAt ? dayYear(s.lastChasedAt) : null}
                subject={`Payment status: invoice ${s.number}${s.loadNumbers ? ` (load ${s.loadNumbers})` : ""}`}
                body={reminderText({ broker: s.customer, invoiceNumber: s.number, loadNumber: s.loadNumbers || null, poNumber: s.poNumber, amount: s.balance, sent: s.issuedAt, due, now, origin: s.origin, destination: s.destination })}
              />
            ) : s.lastChasedAt ? (
              <span className="sub">Last chased {dayYear(s.lastChasedAt)}</span>
            ) : null}
          </>
        ) : s.lastChasedAt ? (
          <span className="sub">Last chased {dayYear(s.lastChasedAt)}</span>
        ) : null
      }
    };
  });
  const outAll = outTotal + supps.total;
  const paidRows: Row[] = paid.map((r) => ({
    id: r.id,
    href: `/loads/${r.id}`,
    search: [r.invoiceNumber, r.broker].filter(Boolean).join(" "),
    cells: {
      invoice: (
        <>
          {r.sharedOutside ? <span>{r.invoiceNumber ?? "No number"}</span> : <Link href={`/invoices/${r.id}`}>{r.invoiceNumber ?? "No number"}</Link>}
          {r.loadsOnInvoice > 1 || r.imported ? (
            <span className="sub">
              {r.loadsOnInvoice > 1 ? `${r.loadsOnInvoice} loads` : ""}
              {r.sharedOutside ? <> · <span className="tl-chip say muted">Shared with another terminal</span></> : null}
              {r.imported ? <>{r.loadsOnInvoice > 1 ? " · " : ""}<span className="tl-chip say muted">Imported</span></> : null}
            </span>
          ) : null}
        </>
      ),
      broker: r.broker,
      sent: dayYear(r.invoicedAt),
      paid: dayYear(r.paidAt),
      amount: (
        <>
          {usd(r.paidAmount ?? r.amount, 2)}
          {(() => {
            const m = moneyState({ paymentStatus: "paid", billed: r.amount, received: r.paidAmount ?? r.amount, writeOffAmount: r.writeOffAmount, writeOffReason: r.writeOffReason });
            return m.detail ? <span className={`sub${m.tone === "bad" ? " tone-neg" : ""}`} title={`${m.label}: ${m.detail}`}>{m.label}: {m.detail}</span> : null;
          })()}
          {r.supplementalOpen > 0 ? <span className="sub tone-neg">Supplemental open: {usd(r.supplementalOpen, 2)}</span> : null}
        </>
      )
    }
  }));

  const overdueSub =
    aging.overdueCount > 0
      ? `${aging.overdueCount} ${aging.overdueCount === 1 ? "invoice" : "invoices"}, oldest ${aging.oldestDaysOverdue} ${aging.oldestDaysOverdue === 1 ? "day" : "days"}`
      : aging.nextDueInDays === 0
        ? "none; next due today"
        : aging.nextDueInDays != null
          ? `none; next due in ${aging.nextDueInDays} ${aging.nextDueInDays === 1 ? "day" : "days"}`
          : "none";

  return (
    <>
      <PageHead title="Invoices" sub="Delivered loads that still need an invoice, what is out, and what has been paid.">
        <a className="tl-btn" href={exportHref("all")}>Export CSV</a>
        <Link className="tl-btn" href="/invoices/factoring">Factoring</Link>
        {canBill ? <ApplyPaymentButton tz={tz} /> : null}
        {canBill ? <a className="tl-btn" href="/invoices/schedule">Schedule of accounts (CSV)</a> : null}
      </PageHead>
      {!canBill ? <ReadOnlyBanner who={whoCan("bill")} what="invoices" /> : null}
      {terminal && hiddenByTerminal > 0 ? (
        <p className="tl-note t-lede" role="note">
          {hiddenByTerminal} {hiddenByTerminal === 1 ? "invoice or delivered load" : "invoices or delivered loads"} hidden by the <b>{terminal}</b> terminal filter.
        </p>
      ) : null}
      <div className="tl-grid cols-4">
        <Stat label="Outstanding" value={usd(aging.totalOutstanding)} sub={`${aging.count} ${aging.count === 1 ? "invoice" : "invoices"}`} />
        <Stat label="Overdue" value={usd(aging.overdueAmount)} tone={aging.overdueCount > 0 ? "bad" : undefined} sub={overdueSub} />
        <Stat label="Ready to invoice" value={String(readyTotal)} sub="delivered, not invoiced" />
        <Stat label="Paid" value={String(paidTotal)} />
      </div>

      {batchOn && batchSplit ? (
        <Card title="Sending to the factor">
          <FactoringBatches
            method={factoringTerms!.batchMethod!}
            destination={factoringTerms!.batchDestination!}
            ready={batchSplit.ready.length}
            held={batchSplit.held.map((h) => ({ number: h.row.number, lacks: h.lacks.join(" and ") }))}
            batches={batches.map((b) => ({ ...b, sentAt: b.sentAt ? b.sentAt.toISOString() : null, createdAt: b.createdAt.toISOString() }))}
            canAct={canBill}
          />
        </Card>
      ) : null}
      <DataTableTools tableId="inv-out" total={outTotal} placeholder="Search invoice, load, PO or customer, in all three lists…" server={{ path: "/invoices", q, keep: { ...(show ? { show } : {}), ...(searchParams?.readySort ? { readySort: searchParams.readySort } : {}), ...(searchParams?.outSort ? { outSort: searchParams.outSort } : {}), ...(searchParams?.paidSort ? { paidSort: searchParams.paidSort } : {}) } }} />
      {history?.record ? (
        <p className="tl-note t-lede">
          <b>{history.record.broker}</b>: {history.record.loads} {history.record.loads === 1 ? "load" : "loads"} finished, {history.record.invoices} invoiced, {history.record.paid} paid
          {history.record.averageDaysToPay != null ? ` in ${history.record.averageDaysToPay.toFixed(1)} days on average` : ""}
          {history.record.shortPaid > 0 ? `, ${history.record.shortPaid} paid short` : ""}
          {history.record.outstanding > 0 ? `, ${usd(history.record.outstanding, 2)} still out` : ""}.
        </p>
      ) : null}
      {voided.length > 0 ? (
        <p className="tl-note t-lede" role="note">
          Taken back:{" "}
          {voided.map((v, i) => (
            <React.Fragment key={v.id}>
              {i > 0 ? "; " : ""}
              <Link href={`/invoices/${v.id}`}>{v.number}</Link>
              {v.customer ? ` (${v.customer})` : ""}, void{v.voidedAt ? ` ${dayYear(v.voidedAt)}` : ""}
              {v.voidReason ? `: ${v.voidReason}` : ""}
            </React.Fragment>
          ))}
          .
        </p>
      ) : null}
      <Card title={`Out and waiting · ${outAll}${q || show ? " matching" : ""}`} action={<a className="tl-btn ghost sm" href={exportHref("out", searchParams?.outSort)}>Export Out CSV</a>}>
        {aging.count > 0 ? (
          <dl className="iv-aging" aria-label="How late what is out is">
            {([["Not yet due", aging.buckets.current], ["1 to 30 days late", aging.buckets.d1_30], ["31 to 60 days", aging.buckets.d31_60], ["61 to 90 days", aging.buckets.d61_90], ["Over 90 days", aging.buckets.d90plus]] as const).map(([label, b]) => (
              <div key={label} data-none={b.count === 0 ? "" : undefined}>
                <dt>{label}</dt>
                <dd>
                  <b>{usd(b.amount, 2)}</b> {b.count} {b.count === 1 ? "invoice" : "invoices"}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
        {aging.noTerms.count > 0 ? (
          <p className="tl-note">
            {TERMS_NOT_ON_FILE} for {aging.noTerms.count} {aging.noTerms.count === 1 ? "invoice" : "invoices"} ({usd(aging.noTerms.amount, 2)}): {aging.noTerms.count === 1 ? "it is" : "each is"} counted as due on its invoice date.
          </p>
        ) : null}
        <Tabs label="Show" active={show ?? "all"} hrefFor={(k) => href({ show: k === "all" ? null : k, out: 1 })} items={[{ key: "all", label: "All" }, ...INVOICE_SHOWS]} />
        <DataTable id="inv-out" label="Out and waiting" columns={OUT} rows={outRows} sortHref={sortLink("outSort", outSort)} empty={<EmptyState icon="invoices" title={suppRows.length > 0 ? "No load invoices here; the supplemental invoices are below" : q || show ? "Nothing matches that" : "Nothing waiting on payment"} />} />
        <Pager page={outPage} pageSize={OUT_PAGE} total={outTotal} hrefFor={(n) => href({ out: n })} newer="Previous" older="Next" />
        {suppRows.length > 0 ? (
          <>
            <h3 className="t-after">Supplemental invoices · {supps.total}</h3>
            <DataTable id="inv-out-supp" label="Supplemental invoices out" columns={SUPP} rows={suppRows} />
            {supps.total > suppRows.length ? <p className="tl-note t-after">The oldest {SUPPLEMENTAL_OUT_CAP} are shown; search to find another.</p> : null}
          </>
        ) : null}
      </Card>
      <Card title={`Ready to invoice · ${readyTotal}${q ? " matching" : ""}`} action={<a className="tl-btn ghost sm" href={exportHref("ready", searchParams?.readySort)}>Export Ready CSV</a>}>
        <TogetherProvider loads={togetherLoads} canPick={canBill}>
          <TogetherBar />
          <DataTable id="inv-ready" label="Ready to invoice" columns={READY} rows={readyRows} sortHref={sortLink("readySort", readySort)} empty={<EmptyState icon="check" title={q ? "Nothing matches that" : "Every delivered load has an invoice"} />} />
        </TogetherProvider>
        <Pager page={readyPage} pageSize={READY_PAGE} total={readyTotal} hrefFor={(n) => href({ ready: n })} newer="Previous" older="Next" />
      </Card>
      <Card title={`Detention not yet billed, last 90 days · ${detention.unbilledLoads} ${detention.unbilledLoads === 1 ? "load" : "loads"} · ${usd(detention.totalUnbilled, 2)}`}>
        <DataTable
          id="inv-detention"
          label="Detention not yet billed"
          columns={DETENTION}
          rows={detentionRows}
          empty={<EmptyState icon="check" title="No detention is waiting to be billed">When a driver waits past the free time at a dock, it shows here until it is on an invoice or marked as waived.</EmptyState>}
        />
        {detentionOwed.length > DETENTION_FIRST ? (
          <p className="tl-note t-after">
            {detentionOwed.length > detentionRows.length ? `The ${detentionRows.length} largest of ${detentionOwed.length} loads are shown. ` : null}
            {detentionAll ? (
              <Link href={href({ detention: false })} scroll={false}>Show the {DETENTION_FIRST} largest</Link>
            ) : (
              <Link href={href({ detention: true })} scroll={false}>Show {detentionOwed.length > DETENTION_SHOWN ? `the ${DETENTION_SHOWN} largest` : `all ${detentionOwed.length}`}</Link>
            )}
          </p>
        ) : null}
        {detention.totalBilled > 0 ? <p className="tl-note t-after">{usd(detention.totalBilled, 2)} of detention has already gone out on invoices.</p> : null}
      </Card>
      {proposed.length > 0 ? (
        <Card title={`Detention the truck's track shows, not yet confirmed · ${proposed.length} ${proposed.length === 1 ? "stop" : "stops"} · ${usd(proposed.reduce((s, r) => s + Math.round(r.amount * 100), 0) / 100, 2)}`}>
          <table className="tl-table" aria-label="Detention seen by the truck, not yet confirmed">
            <thead>
              <tr>
                <th>Load</th>
                <th>Stop</th>
                <th className="num">The track shows</th>
                <th className="num">Entered</th>
                <th>Track</th>
                <th className="num">Worth</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {proposed.map((r) => (
                <tr key={r.evidenceId}>
                  <td>
                    <Link href={`/loads/${r.loadId}`}>{r.loadNumber ?? "A load"}</Link>
                    <span className="sub">{r.customer ?? "No customer"}</span>
                  </td>
                  <td>
                    {r.role === "pickup" ? "Pickup" : r.role === "delivery" ? "Delivery" : "Stop"} {r.stop}
                    <span className="sub">{r.label}</span>
                  </td>
                  <td className="num">{spanText(r.proposedWaitMinutes)}</td>
                  <td className="num">{r.enteredWaitMinutes == null ? <span className="dim">none</span> : spanText(r.enteredWaitMinutes)}</td>
                  <td>{r.quality === "good" ? <span className="tl-chip ok">Good</span> : <span className="tl-chip warn">Thin</span>}</td>
                  <td className="num">{usd(r.amount, 2)}</td>
                  <td>
                    <Link href={`/detention/${r.loadId}`} className="tl-btn sm">
                      Review
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="tl-note t-after">Read from the trucks&apos; position fixes, frozen when each load was delivered. Nothing here is on any invoice, in the alerts or in the Leak Ledger until a person confirms it on the evidence sheet.</p>
        </Card>
      ) : null}
      <Card title={`Paid · ${paidTotal}${q ? " matching" : ""}`} action={<a className="tl-btn ghost sm" href={exportHref("paid", searchParams?.paidSort)}>Export Paid CSV</a>}>
        <DataTable id="inv-paid" label="Paid" columns={PAID} rows={paidRows} sortHref={sortLink("paidSort", paidSort)} empty={<EmptyState icon="invoices" title={q ? "Nothing matches that" : "No paid invoices yet"} />} />
        <Pager page={paidPage} pageSize={PAID_PAGE} total={paidTotal} hrefFor={(n) => href({ paid: n })} newer="Newer" older="Older" />
      </Card>
    </>
  );
}
