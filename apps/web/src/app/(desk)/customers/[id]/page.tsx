import { currentWorkspaceId } from "@/server/tl/workspace";
import { currentAllowed } from "@/server/tl/scope";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import React from "react";
import { customerPageName, customerVersion, getCustomerDetail, listCustomerRecordsInScope } from "@/server/tl/customers";
import { currentTerminal } from "@/server/tl/terminal";
import { listCustomerAudit } from "@/server/tl/audit";
import { Card, PageHead, Stat } from "@/components/desk/ui";
import { CustomerForm } from "@/components/desk/customer-form";
import { ACTION_LABEL } from "@/lib/audit-diff";
import { BLANK_CUSTOMER, kindLabel, toCustomerValues } from "@/lib/customer";
import { dateTime, perMile, shortDate, signedPct, usd } from "@/lib/desk-format";
import { CanGate } from "@/components/desk/kit/can-gate";
import { CheckAuthorityButton } from "@/components/desk/check-authority-button";
import { MergeCustomer } from "@/components/desk/merge-customer";
import { StoredAuthorityChip } from "@/components/desk/stored-authority";
import { storedAuthority } from "@/lib/stored-authority";
import { workspaceTimezone } from "@/server/tl/zone";

export const dynamic = "force-dynamic";

/** The tab names the customer ("Redwood Load Partners · Customers · TrueLane"), only when the person may see it: a fenced record's name never reaches the tab. */
export async function generateMetadata({ params, searchParams }: { params: { id: string }; searchParams?: { name?: string } }) {
  if (params.id === "new") return { title: `${(searchParams?.name ?? "").trim() || "Add a customer"} · Customers · TrueLane` };
  const name = await customerPageName(params.id, await currentAllowed());
  return { title: name ? `${name} · Customers · TrueLane` : "Customers · TrueLane" };
}

const pct = (n: number | null) => (n == null ? "—" : `${Math.round(n * 100)}%`);

/**
 * One customer: its record (kind, MC, billing contact, usual terms, notes), how it has treated the desk (what it pays, how fast against its
 * terms, what it has paid short, what is still out) and its latest loads. `new` is a blank record, or one started from a name that is on loads
 * and has no record yet (`?name=`).
 */
export default async function CustomerPage({ params, searchParams }: { params: { id: string }; searchParams?: { name?: string } }) {
  const isNew = params.id === "new";
  const name = (searchParams?.name ?? "").trim();
  // Two scopes: what the person may see (their terminals: a customer whose loads are all elsewhere is not theirs, by id or by name), and what the header
  // narrows the view to (the loads and figures shown). An Admin who works every terminal opens any customer whatever the header shows.
  const [allowed, view] = await Promise.all([currentAllowed(), currentTerminal()]);
  const d = isNew ? (name ? await getCustomerDetail({ name }, new Date(), undefined, view, allowed) : null) : await getCustomerDetail({ id: params.id }, new Date(), undefined, view, allowed);
  if (!isNew && !d) notFound();
  if (isNew && name && !d) notFound();
  // A name that already has a record (a link from a lane or a load) opens that record, not a second blank form.
  if (isNew && d?.record) redirect(`/customers/${d.record.id}`);

  const record = d?.record ?? null;
  const history = record ? await listCustomerAudit(record.id, record.name) : [];
  const s = d?.scorecard;
  const k = d?.kpi ?? null;
  const stored = record ? toCustomerValues(record) : { ...BLANK_CUSTOMER, name };
  // The customers already on the desk that this person works with, for "already on the desk" when a name is typed close to one of them.
  const others = (await listCustomerRecordsInScope(allowed)).filter((r) => r.id !== record?.id).map((r) => ({ id: r.id, name: r.name }));

  return (
    <>
      <PageHead title={record?.name ?? (name || "Add a customer")} sub={record ? `${kindLabel(record.kind)}${record.mcNumber ? ` · MC ${record.mcNumber}` : ""} · ${d!.loadCount} ${d!.loadCount === 1 ? "load" : "loads"}` : d ? `No details on file yet · ${d.loadCount} ${d.loadCount === 1 ? "load" : "loads"} carry this name` : "A broker, shipper or direct customer."}>
        <Link href="/customers" className="tl-btn">All customers</Link>
        {d ? <Link href={`/loads?q=${encodeURIComponent(d.name)}`} className="tl-btn">Their loads</Link> : null}
        {record?.mcNumber ? (
          <CanGate caps={["dispatch", "billing_details"]}>
            <CheckAuthorityButton id={record.id} />
          </CanGate>
        ) : null}
        {record ? (
          <CanGate caps={["admin"]}>
            <MergeCustomer id={record.id} name={record.name} loads={d!.loadCount} />
          </CanGate>
        ) : null}
      </PageHead>
      {record?.mcNumber ? (
        <p className="tl-sub" style={{ margin: "0 0 12px" }}>
          Authority for MC {record.mcNumber}: <StoredAuthorityChip a={storedAuthority(record)} zone={await workspaceTimezone(currentWorkspaceId())} />
        </p>
      ) : null}

      {d && s && d.loadCount > 0 ? (
        <div className="tl-grid cols-4" style={{ marginBottom: 14 }}>
          <Stat label="Still out" value={usd(s.outstanding.total, 2)} sub={s.outstanding.count === 0 ? "nothing outstanding" : `${s.outstanding.count} ${s.outstanding.count === 1 ? "invoice" : "invoices"}${s.outstanding.overdue > 0 ? ` · ${s.outstanding.overdue} overdue, oldest ${s.outstanding.oldestDaysOverdue} days` : ""}`} tone={s.outstanding.overdue > 0 ? "bad" : undefined} />
          <Stat label="Finished loads" value={String(k?.loads ?? 0)} sub={k && k.loads > 0 ? `${usd(k.gross)} gross · ${perMile(k.rpm)}${k.marketVariancePct != null ? ` · ${signedPct(k.marketVariancePct)} on market` : ""}` : "none delivered yet"} />
          <Stat
            label="Pays in"
            value={k?.avgDaysToPay != null ? `${k.avgDaysToPay.toFixed(1)} days` : "—"}
            sub={s.paid > 0 ? `${pct(s.paidOnTimeRate)} of ${s.paid} paid inside its terms (Net ${d.termsUsed})` : `Terms: Net ${d.termsUsed}. Nothing paid yet.`}
          />
          <Stat label="Paid short" value={String(s.shortPaid.loads)} sub={s.shortPaid.loads > 0 ? `${usd(s.shortPaid.dollars, 2)} below the invoices` : "none paid below the invoice"} tone={s.shortPaid.loads > 0 ? "warn" : undefined} />
        </div>
      ) : null}

      <Card title={record ? "Record" : "Details"} className="tl-card">
        <CanGate caps={["dispatch", "billing_details"]} banner who="A dispatcher or the accounting office" what="this customer">
          <CustomerForm id={record?.id ?? null} stored={stored} loads={d?.loadCount ?? 0} version={record ? customerVersion(record) : null} others={others} />
        </CanGate>
      </Card>

      {d && d.recent.length > 0 ? (
        <Card title={`Latest loads${d.loadCount > d.recent.length ? ` · ${d.recent.length} of ${d.loadCount}` : ""}`} className="tl-card">
          <table className="tl-table" aria-label="Latest loads">
            <thead>
              <tr>
                <th>Load</th>
                <th>Lane</th>
                <th>Pickup</th>
                <th className="num">Amount</th>
                <th>Billing</th>
              </tr>
            </thead>
            <tbody>
              {d.recent.map((l) => (
                <tr key={l.id}>
                  <td><Link href={`/loads/${l.id}`}>{l.loadNumber}</Link></td>
                  <td>{l.lane}</td>
                  <td>{shortDate(l.scheduledDate)}</td>
                  <td className="num">{usd(l.amount, 2)}</td>
                  <td>{l.paymentStatus === "paid" ? "Paid" : l.paymentStatus === "invoiced" ? "Invoiced" : l.status === "completed" ? "Not invoiced" : <span className="dim">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {k ? <p className="tl-note u-mt10">{k.avgWaitMinutes != null ? `Drivers wait ${k.avgWaitMinutes.toFixed(0)} minutes at a stop on average. ` : ""}{k.lost > 0 ? `${k.lost} ${k.lost === 1 ? "load" : "loads"} fell through (cancelled or a TONU).` : ""}</p> : null}
        </Card>
      ) : null}

      {record ? (
        <Card title="Changes" className="tl-card">
          {history.length === 0 ? (
            <p className="tl-note">Nothing has been changed on this record yet.</p>
          ) : (
            <ul className="feed">
              {history.map((e) => (
                <li key={e.id}>
                  <div><b>{ACTION_LABEL[e.action] ?? e.action}</b> · {e.summary}</div>
                  <div className="t">{dateTime(e.createdAt)} · {e.actor}</div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : null}
    </>
  );
}
