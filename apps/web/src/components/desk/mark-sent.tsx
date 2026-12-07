"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { markInvoiceSentAction } from "@/app/(desk)/actions";
import { SENT_VIA_LABEL, SENT_VIAS, type SentVia } from "@/lib/invoicing";
import { Modal } from "./kit/modal";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";
import { DraftNote, useDraft } from "./kit/use-draft";

/** The ways a person records by hand: a factor's send is stamped by the factoring step itself, never picked here. */
const BY_HAND: SentVia[] = SENT_VIAS.filter((v) => v !== "factor");

/**
 * "Mark sent" (Invoices review 2.2): when an invoice went to the customer outside the desk (their portal, the mail, an email from your own inbox), so the Out list stops showing it as
 * not sent. The desk sends nothing here. Pre-filled with the bill-to email; sending again replaces the last send.
 */
export function MarkSentButton({
  invoiceId,
  number,
  to,
  sent,
  size = "sm",
  chip
}: {
  invoiceId: string;
  number: string;
  to: string | null;
  sent: boolean;
  size?: "sm" | "primary";
  /** In a list: the "Not sent" chip is the control (its tone: warn once a day has passed), so the row needs no extra button. */
  chip?: "warn" | "muted";
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [f, setF, kept] = useDraft<{ via: SentVia; to: string }>(`invoice-sent:${invoiceId}`, { via: "portal", to: to ?? "" });
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function save() {
    setMessage(null);
    setBusy(true);
    const got = await tried(() => markInvoiceSentAction(invoiceId, f.via, f.to));
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    if (!got.value.ok) return setMessage(got.value.error ?? "That did not save.");
    kept.saved();
    setOpen(false);
    toast({ text: `${number} marked sent by ${SENT_VIA_LABEL[f.via].toLowerCase()}.`, tone: "ok" });
    router.refresh();
  }

  return (
    <>
      {chip ? (
        <button type="button" className={`tl-chip say ${chip}`} onClick={() => setOpen(true)} title="Mark it sent" aria-label={`${number} not sent: mark it sent`}>
          Not sent
        </button>
      ) : (
        <button type="button" className={size === "sm" ? "tl-btn sm" : "tl-btn"} onClick={() => setOpen(true)}>
          {sent ? "Sent again" : "Mark sent"}
        </button>
      )}
      {open ? (
        <Modal
          open
          onClose={() => setOpen(false)}
          eyebrow={number}
          title={sent ? "Sent again?" : "How did it go to the customer?"}
          footer={
            <>
              {message ? <span className="tl-note warn dlg-foot-msg" role="alert">{message}</span> : null}
              <button type="button" className="tl-btn" onClick={() => setOpen(false)}>
                Back
              </button>
              <button type="button" className="tl-btn primary" disabled={busy} onClick={() => void save()}>
                Mark sent
              </button>
            </>
          }>
          <form
            className="dlg-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void save();
            }}>
            <DraftNote draft={kept} what="this send" />
            <div className="t-seg" role="group" aria-label="How it was sent">
              {BY_HAND.map((v) => (
                <button key={v} type="button" aria-pressed={f.via === v} onClick={() => setF({ ...f, via: v })}>
                  {SENT_VIA_LABEL[v]}
                </button>
              ))}
            </div>
            <label className="tl-field">
              To
              <input value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} maxLength={200} placeholder="ap@customer.com, or the portal's name" />
              <span className="th-hint">Optional. Kept with the invoice and in the audit trail. The invoice still ages from its invoice date.</span>
            </label>
          </form>
        </Modal>
      ) : null}
    </>
  );
}
