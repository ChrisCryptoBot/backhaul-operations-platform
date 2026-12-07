"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { applyPaymentAction, customersWithCreditAction, payableInvoicesAction } from "@/app/(desk)/actions";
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
 * Invoices review 3.2: what came in above what the ticked invoices owe can be kept as one of their customers' credit, and a customer's credit can be spent on their own open invoices
 * (no money moves then, so there is no day, method or reference to type).
 */
type Picked = PayableInvoice & { share: string };
type Draft = {
  total: string;
  paidOn: string;
  method: string;
  reference: string;
  payer: string;
  picked: Picked[];
  manual: boolean;
  /** Money that came in, or a customer's credit spent. */
  mode: "money" | "credit";
  /** Whose credit is spent (mode credit). */
  creditFrom: string;
  /** Whose credit the money left over becomes (mode money). */
  keepFor: string;
};
type WithCredit = { id: string; name: string; left: number };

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
  const [d, setD, kept] = useDraft<Draft>("apply-payment", { total: "", paidOn: today, method: "", reference: "", payer: "", picked: [], manual: false, mode: "money", creditFrom: "", keepFor: "" });
  const [withCredit, setWithCredit] = React.useState<WithCredit[] | null>(null);
  const fromCredit = d.mode === "credit";
  React.useEffect(() => {
    if (!fromCredit || withCredit != null) return;
    void (async () => {
      const got = await tried(() => customersWithCreditAction());
      if (got.ok) setWithCredit(got.value);
      else setMessage(got.message);
    })();
  }, [fromCredit, withCredit]);
  const spender = fromCredit ? (withCredit?.find((c) => c.id === d.creditFrom) ?? null) : null;
  const [q, setQ] = React.useState("");
  const [found, setFound] = React.useState<PayableInvoice[] | null>(null);
  const [searching, setSearching] = React.useState(false);
  // Spending credit, only that customer's own invoices are offered (the server refuses any other).
  const offered = (found ?? []).filter((p) => !fromCredit || (spender != null && p.customerId === spender.id));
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
  // Over what the ticked invoices owe, each paid in full: the rest can be kept as one of their customers' credit.
  const leftOver = !fromCredit && totalCents != null && totalCents > owedTogether && gap === totalCents - owedTogether ? gap : 0;
  const keepChoices = [...new Map(d.picked.filter((p) => p.customerId).map((p) => [p.customerId!, p.customer ?? "A customer"])).entries()];
  const keeping = leftOver > 0 && keepChoices.some(([id]) => id === d.keepFor);
  const problem =
    fromCredit && !spender
      ? "Pick whose credit to spend."
      : totalCents == null || totalCents === 0
        ? fromCredit
          ? "Type how much of the credit to spend."
          : "Type the amount that came in."
        : fromCredit && spender && totalCents > Math.round(spender.left * 100)
          ? `${spender.name} has ${usd(spender.left, 2)} of credit left.`
          : d.picked.length === 0
            ? "Tick the invoices it is for."
            : badShare
              ? "Each share is dollars and cents."
              : overOwing
                ? `${overOwing.number} owes ${usd(overOwing.owing, 2)}: its share can be at most that.`
                : gap > 0 && !keeping
                  ? leftOver > 0
                    ? `That is ${usd(leftOver / 100, 2)} more than these invoices owe together. Tick another, or keep the ${usd(leftOver / 100, 2)} as a customer's credit below.`
                    : totalCents > owedTogether
                      ? `That is ${usd((totalCents - owedTogether) / 100, 2)} more than these invoices owe together. Pay each in full first; then the rest can be kept as credit.`
                      : `${usd(gap / 100, 2)} is not on any invoice yet.`
                  : gap < 0
                    ? `The shares are ${usd(-gap / 100, 2)} more than came in.`
                    : null;

  async function apply() {
    setMessage(null);
    if (problem) return setMessage(problem);
    setBusy(true);
    const got = await tried(() =>
      applyPaymentAction({
        total: d.total,
        paidOn: fromCredit ? "" : d.paidOn,
        method: fromCredit ? "" : d.method,
        reference: fromCredit ? "" : d.reference,
        payer: fromCredit ? "" : d.payer,
        lines: d.picked.map((p) => ({ loadId: p.loadId, invoiceId: p.invoiceId, amount: p.share })),
        fromCreditCustomerId: fromCredit ? (spender?.id ?? null) : null,
        remainderCustomerId: keeping ? d.keepFor : null
      })
    );
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    const out = got.value;
    if (!out.ok) return setMessage(out.error);
    kept.saved();
    onClose();
    const keptFor = keepChoices.find(([id]) => id === d.keepFor)?.[1];
    toast({
      text: fromCredit
        ? `${usd((totalCents ?? 0) / 100, 2)} of ${spender?.name ?? "the customer"}'s credit spent on ${out.applied} ${out.applied === 1 ? "invoice" : "invoices"}.`
        : `${usd(applied / 100, 2)} applied to ${out.applied} ${out.applied === 1 ? "invoice" : "invoices"}${d.reference.trim() ? `, ref ${d.reference.trim()}` : ""}${out.credit ? `; ${usd(out.credit, 2)} kept as ${keptFor ?? "the customer"}'s credit` : ""}.`,
      tone: "ok"
    });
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
        <p className="tl-note dlg-lead">
          Each invoice gets its share as a payment of its own
          {fromCredit ? "" : ", all with this reference"}. If one cannot be recorded, none is.
        </p>
        <DraftNote draft={kept} what="this payment" />
        <fieldset className="dlg-choice" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend className="tl-sub">What pays them?</legend>
          <label style={{ marginRight: 16 }}>
            <input
              type="radio"
              name="ap-mode"
              checked={!fromCredit}
              onChange={() =>
                setD((cur) => ({
                  ...cur,
                  mode: "money",
                  picked: [],
                  manual: false,
                  creditFrom: ""
                }))
              }
            />{" "}
            Money that came in
          </label>
          <label>
            <input
              type="radio"
              name="ap-mode"
              checked={fromCredit}
              onChange={() =>
                setD((cur) => ({
                  ...cur,
                  mode: "credit",
                  picked: [],
                  manual: false,
                  keepFor: ""
                }))
              }
            />{" "}
            A customer&apos;s credit
          </label>
        </fieldset>
        {fromCredit ? (
          <div className="dlg-two">
            <Fld label="Whose credit" hint={withCredit == null ? "Looking…" : withCredit.length === 0 ? "No customer has credit left." : "Spent on their own open invoices only."}>
              <select
                value={d.creditFrom}
                onChange={(e) =>
                  setD((cur) => ({
                    ...cur,
                    creditFrom: e.target.value,
                    picked: [],
                    manual: false
                  }))
                }>
                <option value="">Pick a customer</option>
                {(withCredit ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}, {usd(c.left, 2)} left
                  </option>
                ))}
              </select>
            </Fld>
            <Fld label="Amount to spend ($)" hint={spender ? `${usd(spender.left, 2)} is left.` : undefined}>
              <input inputMode="decimal" value={d.total} onChange={(e) => update({ total: e.target.value })} />
            </Fld>
          </div>
        ) : (
          <>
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
          </>
        )}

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
            {leftOver > 0 ? (
              keepChoices.length > 0 ? (
                <Fld label={`Keep the ${usd(leftOver / 100, 2)} left over as credit for`} hint="It shows on their page, where it can be spent on their next invoices or marked refunded.">
                  <select value={d.keepFor} onChange={(e) => setD((cur) => ({ ...cur, keepFor: e.target.value }))}>
                    <option value="">Not kept: tick another invoice instead</option>
                    {keepChoices.map(([id, name]) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                  </select>
                </Fld>
              ) : (
                <p className="tl-note warn">None of these invoices is linked to a customer record, so the {usd(leftOver / 100, 2)} cannot be kept as credit. Link the loads to their customer first.</p>
              )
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
        ) : fromCredit && !spender ? (
          <p className="tl-note">Pick whose credit to spend; their open invoices show here.</p>
        ) : offered.length === 0 ? (
          <p className="tl-note">{fromCredit ? `No open invoice of ${spender?.name ?? "theirs"} matches that.` : "No open invoice matches that."}</p>
        ) : (
          <table className="tl-table" aria-label="Open invoices to apply the payment to">
            <tbody>
              {offered.map((p) => (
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
