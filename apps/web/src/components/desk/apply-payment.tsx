"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { applyPaymentAction, payableInvoicesAction } from "@/app/(desk)/actions";
import { shortDate, usd } from "@/lib/desk-format";
import { splitOldestFirst } from "@/lib/invoicing";
import { PAID_METHODS } from "@/lib/pay-method";
import { toCentralLocal } from "@/lib/zoned";
import type { PayableInvoice } from "@/server/tl/queries";
import { DateInput } from "./date-input";
import { Modal } from "./kit/modal";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";
import { DraftNote, useDraft } from "./kit/use-draft";

/**
 * "Apply a payment": one deposit for several invoices (a broker's ACH with a remittance list, a factor's or quick-pay deposit across customers). The reference, payer, day and method are typed
 * once; the invoices are ticked from a search; the amount is shared oldest due first, and any share can be changed by hand. It is recorded all or none (server/tl/invoicing.ts applyPayment).
 */
type Picked = PayableInvoice & { share: string };
type Draft = { total: string; paidOn: string; method: string; reference: string; payer: string; picked: Picked[]; manual: boolean };

const cents = (raw: string): number | null => {
  const s = raw.trim().replace(/,/g, "").replace(/^\$/, "");
  if (s === "") return 0;
  return /^\d{1,9}(\.\d{1,2})?$/.test(s) ? Math.round(Number(s) * 100) : null;
};
const byDue = (a: PayableInvoice, b: PayableInvoice) => (a.due ?? "").localeCompare(b.due ?? "") || a.number.localeCompare(b.number);

function Fld({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="tl-field">
      {label}
      {children}
      {hint ? <span className="th-hint">{hint}</span> : null}
    </label>
  );
}

export function ApplyPaymentButton({ tz }: { tz: string }) {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <button type="button" className="tl-btn" onClick={() => setOpen(true)}>
        Apply a payment
      </button>
      {open ? <ApplyPaymentDialog tz={tz} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function ApplyPaymentDialog({ tz, onClose }: { tz: string; onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const today = toCentralLocal(Date.now(), tz).slice(0, 10);
  const [d, setD, kept] = useDraft<Draft>("apply-payment", { total: "", paidOn: today, method: "", reference: "", payer: "", picked: [], manual: false });
  const [q, setQ] = React.useState("");
  const [found, setFound] = React.useState<PayableInvoice[] | null>(null);
  const [searching, setSearching] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const search = React.useCallback(async (text: string) => {
    setSearching(true);
    const got = await tried(() => payableInvoicesAction(text));
    setSearching(false);
    if (got.ok) setFound(got.value);
    else setMessage(got.message);
  }, []);
  React.useEffect(() => {
    void search("");
  }, [search]);

  const totalCents = cents(d.total);
  // Shared oldest due first unless a share was typed by hand.
  const resplit = (next: Draft): Draft => {
    if (next.manual || cents(next.total) == null) return next;
    const sorted = [...next.picked].sort(byDue);
    const { shares } = splitOldestFirst(cents(next.total) ?? 0, sorted.map((p) => Math.round(p.owing * 100)));
    return { ...next, picked: sorted.map((p, i) => ({ ...p, share: (shares[i]! / 100).toFixed(2) })) };
  };
  const update = (patch: Partial<Draft>) => setD((cur) => resplit({ ...cur, ...patch }));
  const toggle = (p: PayableInvoice) =>
    setD((cur) => resplit({ ...cur, picked: cur.picked.some((x) => x.key === p.key) ? cur.picked.filter((x) => x.key !== p.key) : [...cur.picked, { ...p, share: "" }].sort(byDue) }));
  const setShare = (key: string, share: string) => setD((cur) => ({ ...cur, manual: true, picked: cur.picked.map((x) => (x.key === key ? { ...x, share } : x)) }));

  const shares = d.picked.map((p) => cents(p.share));
  const badShare = shares.some((c) => c == null);
  const overOwing = d.picked.find((p, i) => (shares[i] ?? 0) > Math.round(p.owing * 100));
  const applied = shares.reduce<number>((s, c) => s + (c ?? 0), 0);
  const owedTogether = d.picked.reduce((s, p) => s + Math.round(p.owing * 100), 0);
  const gap = totalCents == null ? 0 : totalCents - applied;
  const problem =
    totalCents == null || totalCents === 0
      ? "Type the amount that came in."
      : d.picked.length === 0
        ? "Tick the invoices it is for."
        : badShare
          ? "Each share is dollars and cents."
          : overOwing
            ? `${overOwing.number} owes ${usd(overOwing.owing, 2)}: its share can be at most that.`
            : gap > 0
              ? totalCents > owedTogether
                ? `That is ${usd((totalCents - owedTogether) / 100, 2)} more than these invoices owe together. Tick another, or apply only what they owe: money over an invoice is not kept yet.`
                : `${usd(gap / 100, 2)} is not on any invoice yet.`
              : gap < 0
                ? `The shares are ${usd(-gap / 100, 2)} more than came in.`
                : null;

  async function apply() {
    setMessage(null);
    if (problem) return setMessage(problem);
    setBusy(true);
    const got = await tried(() =>
      applyPaymentAction({ total: d.total, paidOn: d.paidOn, method: d.method, reference: d.reference, payer: d.payer, lines: d.picked.map((p) => ({ loadId: p.loadId, invoiceId: p.invoiceId, amount: p.share })) })
    );
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    const out = got.value;
    if (!out.ok) return setMessage(out.error);
    kept.saved();
    onClose();
    toast({ text: `${usd((totalCents ?? 0) / 100, 2)} applied to ${out.applied} ${out.applied === 1 ? "invoice" : "invoices"}${d.reference.trim() ? `, ref ${d.reference.trim()}` : ""}.`, tone: "ok" });
    router.refresh();
  }

  const pickedKeys = new Set(d.picked.map((p) => p.key));
  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Payment"
      title="Apply one payment to several invoices"
      footer={
        <>
          {message ? <span className="tl-note warn dlg-foot-msg" role="alert">{message}</span> : null}
          <button type="button" className="tl-btn" onClick={onClose}>
            Back
          </button>
          <button type="button" className="tl-btn primary" disabled={busy || !!problem} title={problem ?? undefined} onClick={() => void apply()}>
            Record the payment
          </button>
        </>
      }>
      <form
        className="dlg-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && !problem) void apply();
        }}>
        <p className="tl-note dlg-lead">Each invoice gets its share as a payment of its own, all with this reference. If one cannot be recorded, none is.</p>
        <DraftNote draft={kept} what="this payment" />
        <div className="dlg-two">
          <Fld label="Amount that came in ($)">
            <input inputMode="decimal" value={d.total} onChange={(e) => update({ total: e.target.value })} autoFocus />
          </Fld>
          <Fld label="Paid on" hint="The day it came in.">
            <DateInput type="date" value={d.paidOn} max={today} onChange={(e) => update({ paidOn: e.target.value })} />
          </Fld>
        </div>
        <div className="dlg-two">
          <Fld label="Reference" hint="The check number, ACH trace or remittance id.">
            <input value={d.reference} onChange={(e) => update({ reference: e.target.value })} maxLength={80} />
          </Fld>
          <Fld label="How" hint="Optional.">
            <select value={d.method} onChange={(e) => update({ method: e.target.value })}>
              <option value="">Not recorded</option>
              {PAID_METHODS.map((m) => (
                <option key={m.key} value={m.key}>
                  {m.label}
                </option>
              ))}
            </select>
          </Fld>
        </div>
        <Fld label="Paid by" hint="Optional. Only when not the customer billed (a factor, a quick-pay service).">
          <input value={d.payer} onChange={(e) => update({ payer: e.target.value })} maxLength={120} />
        </Fld>

        {d.picked.length > 0 ? (
          <>
            <h3 className="t-after">
              On this payment · {d.picked.length} · {usd(applied / 100, 2)} of {usd((totalCents ?? 0) / 100, 2)}
            </h3>
            <table className="tl-table" aria-label="Invoices on this payment">
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Due</th>
                  <th className="num">Owes</th>
                  <th className="num">Share ($)</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.picked.map((p) => (
                  <tr key={p.key}>
                    <td>
                      {p.number}
                      <span className="sub">{p.customer ?? "No customer"}</span>
                    </td>
                    <td>{p.due ? shortDate(new Date(p.due)) : "—"}</td>
                    <td className="num">{usd(p.owing, 2)}</td>
                    <td className="num">
                      <input className="ap-share" inputMode="decimal" value={p.share} onChange={(e) => setShare(p.key, e.target.value)} aria-label={`Share for ${p.number}`} />
                    </td>
                    <td className="num">
                      <button type="button" className="tl-btn ghost sm" onClick={() => toggle(p)}>
                        Take off
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {d.manual ? (
              <button type="button" className="tl-btn ghost sm" onClick={() => setD((cur) => resplit({ ...cur, manual: false }))}>
                Share it oldest due first again
              </button>
            ) : null}
          </>
        ) : null}

        <h3 className="t-after">Open invoices</h3>
        <div className="dlg-two">
          <Fld label="Find" hint="Invoice, load, PO or customer. Oldest due first.">
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void search(q);
                }
              }}
            />
          </Fld>
          <span className="tl-field">
            &nbsp;
            <button type="button" className="tl-btn" disabled={searching} onClick={() => void search(q)}>
              Search
            </button>
          </span>
        </div>
        {found == null ? (
          <p className="tl-note">Looking…</p>
        ) : found.length === 0 ? (
          <p className="tl-note">No open invoice matches that.</p>
        ) : (
          <table className="tl-table" aria-label="Open invoices to apply the payment to">
            <tbody>
              {found.map((p) => (
                <tr key={p.key}>
                  <td>
                    <label>
                      <input type="checkbox" className="tl-pick" checked={pickedKeys.has(p.key)} onChange={() => toggle(p)} /> {p.number}
                    </label>
                    <span className="sub">
                      {p.customer ?? "No customer"}
                      {p.loads ? ` · ${p.loads}` : ""}
                    </span>
                  </td>
                  <td>{p.due ? `Due ${shortDate(new Date(p.due))}` : "—"}</td>
                  <td className="num">{usd(p.owing, 2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </form>
    </Modal>
  );
}
