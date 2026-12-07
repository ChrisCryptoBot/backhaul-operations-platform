"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { markCreditRefundedAction, saveCustomerCreditAction } from "@/app/(desk)/actions";
import { usd } from "@/lib/desk-format";
import { Modal } from "./kit/modal";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";
import { DraftNote, useDraft } from "./kit/use-draft";

/**
 * A customer's credit terms and credit (Invoices review 3.2, 3.3). The limit and the hold are their own write, for those who bill (the page wraps this in a gate, so for everyone else they
 * are read only): never part of the customer form, so a dispatcher cannot lift a hold just before booking. Blank limit is no limit. A hold needs its reason. The page keys the form on the
 * customer's version: a save starts it afresh from what was stored (a typed 3000 comes back as 3000.00), so the typed text is not kept as a draft that differs from the saved terms.
 */
function Fld({ label, error, hint, children }: { label: string; error?: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="tl-field">
      {label}
      {children}
      {error ? (
        <span className="th-err" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="th-hint">{hint}</span>
      ) : null}
    </label>
  );
}

type Terms = { limit: string; hold: boolean; holdReason: string };

export function CreditTermsForm({ id, stored, version }: { id: string; stored: Terms; version: string }) {
  const router = useRouter();
  const toast = useToast();
  const [v, setV, draft] = useDraft<Terms>(`customer-credit:${id}`, stored);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const changed = v.limit.trim() !== stored.limit.trim() || v.hold !== stored.hold || (v.hold && v.holdReason.trim() !== stored.holdReason.trim());

  async function save() {
    setMessage(null);
    setErrors({});
    setBusy(true);
    const got = await tried(() => saveCustomerCreditAction(id, { limit: v.limit, hold: v.hold, holdReason: v.holdReason, version }));
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    const out = got.value;
    if (!out.ok) {
      setErrors(out.errors ?? {});
      return setMessage(out.error);
    }
    draft.saved();
    toast({ text: "Credit terms saved.", tone: "ok" });
    router.refresh();
  }

  return (
    <form
      className="dlg-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && changed) void save();
      }}>
      <DraftNote draft={draft} what="these credit terms" />
      <div className="dlg-two">
        <Fld label="Credit limit ($)" error={errors.limit} hint="Blank is no limit. Booking past it asks someone who bills for a reason.">
          <input inputMode="decimal" value={v.limit} onChange={(e) => setV((s) => ({ ...s, limit: e.target.value }))} placeholder="No limit" />
        </Fld>
        <Fld label="Credit hold" hint="On hold, only an admin can book a load for them, with a reason.">
          <span>
            <input type="checkbox" checked={v.hold} onChange={(e) => setV((s) => ({ ...s, hold: e.target.checked }))} /> On hold
          </span>
        </Fld>
      </div>
      {v.hold ? (
        <Fld label="Why are they on hold?" error={errors.holdReason} hint="Required. Shown to whoever tries to book for them.">
          <input value={v.holdReason} onChange={(e) => setV((s) => ({ ...s, holdReason: e.target.value }))} maxLength={200} placeholder="90 days past due on two invoices" />
        </Fld>
      ) : null}
      <div className="dlg-foot-row">
        {message ? (
          <span className="tl-note warn" role="alert">
            {message}
          </span>
        ) : null}
        <button type="submit" className="tl-btn primary" disabled={busy || !changed}>
          Save credit terms
        </button>
      </div>
    </form>
  );
}

/** "Mark refunded" on a credit with something left: the money went back outside the desk (a check, an ACH); the desk records it. Blank amount is all that is left. */
export function RefundCredit({ creditId, left, customer }: { creditId: string; left: number; customer: string }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [v, setV, draft] = useDraft<{ amount: string; reason: string }>(`credit-refund:${creditId}`, { amount: "", reason: "" });
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function refund() {
    setMessage(null);
    if (v.reason.trim().length < 3) return setMessage("Say how it was given back and why.");
    setBusy(true);
    const got = await tried(() => markCreditRefundedAction(creditId, { amount: v.amount, reason: v.reason }));
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    if (!got.value.ok) return setMessage(got.value.error);
    draft.saved();
    setOpen(false);
    toast({ text: `Credit marked refunded to ${customer}.`, tone: "ok" });
    router.refresh();
  }

  return (
    <>
      <button type="button" className="tl-btn ghost sm" onClick={() => setOpen(true)}>
        Mark refunded
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        eyebrow={customer}
        title="Credit given back"
        footer={
          <>
            {message ? (
              <span className="tl-note warn dlg-foot-msg" role="alert">
                {message}
              </span>
            ) : null}
            <button type="button" className="tl-btn" onClick={() => setOpen(false)}>
              Back
            </button>
            <button type="button" className="tl-btn primary" disabled={busy} onClick={() => void refund()}>
              Mark refunded
            </button>
          </>
        }>
        <form
          className="dlg-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) void refund();
          }}>
          <p className="tl-note dlg-lead">The desk moves no money: record a refund you sent another way. {usd(left, 2)} of this credit is left.</p>
          <DraftNote draft={draft} what="this refund" />
          <Fld label="Amount refunded ($)" hint={`Blank is all that is left, ${usd(left, 2)}.`}>
            <input inputMode="decimal" value={v.amount} onChange={(e) => setV((s) => ({ ...s, amount: e.target.value }))} autoFocus />
          </Fld>
          <Fld label="How and why" hint="Required. The check number or ACH trace, and why it went back.">
            <input value={v.reason} onChange={(e) => setV((s) => ({ ...s, reason: e.target.value }))} maxLength={200} />
          </Fld>
        </form>
      </Modal>
    </>
  );
}
