"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { emailInvoiceAction } from "@/app/(desk)/actions";
import { Modal } from "./kit/modal";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";
import { DraftNote, useDraft } from "./kit/use-draft";

/**
 * "Email invoice" on the invoice sheet (Invoices review 2.3). With email set up on the server it sends the PDF (and the packet when ticked) to the customer's accounts payable through
 * Resend and marks it sent. Without it, the same dialog says why and offers the PDF and the person's own email (a mailto with the same words), then Mark sent.
 */
export function EmailInvoiceButton({
  invoiceId,
  number,
  to,
  ready,
  factor,
  pdfHref,
  hasPacket,
  mail,
  sent
}: {
  invoiceId: string;
  number: string;
  to: string | null;
  /** Whether the server can send: when not, why, in words. */
  ready: { ok: true } | { ok: false; why: string };
  /** The factor collecting it, when it is factored: sending needs a confirm. */
  factor: string | null;
  pdfHref: string;
  hasPacket: boolean;
  /** The words for the person's own email, the same as the desk would send. */
  mail: { subject: string; text: string };
  sent: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [f, setF, kept] = useDraft<{ to: string; packet: boolean; message: string; factored: boolean }>(`invoice-email:${invoiceId}`, { to: to ?? "", packet: false, message: "", factored: false });
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function send() {
    setMessage(null);
    if (factor && !f.factored) return setMessage(`Confirm that the customer pays ${factor}, not you.`);
    setBusy(true);
    const got = await tried(() => emailInvoiceAction(invoiceId, { to: f.to, withPacket: f.packet, confirmFactored: f.factored, message: f.message }));
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    const out = got.value;
    if (!out.ok) return setMessage(out.error);
    kept.saved();
    setOpen(false);
    toast({ text: `${out.number} emailed to ${out.to.join(", ")}${out.packet === "too_big" ? ". The packet was too large to attach: the invoice went alone." : "."}`, tone: "ok", ms: out.packet === "too_big" ? 9000 : undefined });
    router.refresh();
  }

  const mailto = `mailto:${encodeURIComponent(f.to || to || "")}?subject=${encodeURIComponent(mail.subject)}&body=${encodeURIComponent(mail.text)}`;

  return (
    <>
      <button type="button" className="tl-btn" onClick={() => setOpen(true)}>
        {sent ? "Email again" : "Email invoice"}
      </button>
      {open ? (
        <Modal
          open
          onClose={() => setOpen(false)}
          eyebrow={number}
          title={ready.ok ? "Email the invoice to the customer" : "Send it from your own email"}
          footer={
            ready.ok ? (
              <>
                {message ? <span className="tl-note warn dlg-foot-msg" role="alert">{message}</span> : null}
                <button type="button" className="tl-btn" onClick={() => setOpen(false)}>
                  Back
                </button>
                <button type="button" className="tl-btn primary" disabled={busy} onClick={() => void send()}>
                  {busy ? "Sending…" : "Send"}
                </button>
              </>
            ) : (
              <>
                <a className="tl-btn" href={pdfHref} target="_blank" rel="noopener">
                  Download PDF
                </a>
                <a className="tl-btn primary" href={mailto}>
                  Open my email
                </a>
              </>
            )
          }>
          {ready.ok ? (
            <form
              className="dlg-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!busy) void send();
              }}>
              <DraftNote draft={kept} what="this email" />
              <label className="tl-field">
                To
                <input value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} maxLength={600} placeholder="ap@customer.com" type="text" inputMode="email" />
                <span className="th-hint">The customer&apos;s accounts payable. Several addresses: separate them with commas. Replies come to the company email on Settings.</span>
              </label>
              <label className="dlg-check">
                <input type="checkbox" checked={f.packet} disabled={!hasPacket} onChange={(e) => setF({ ...f, packet: e.target.checked })} />
                {hasPacket ? "Attach the packet too (rate confirmation, proof of delivery, receipts)" : "No packet: this invoice has no load documents to pack"}
              </label>
              <label className="tl-field">
                Note to add
                <textarea rows={3} value={f.message} onChange={(e) => setF({ ...f, message: e.target.value })} maxLength={1000} placeholder="Optional" />
              </label>
              {factor ? (
                <label className="dlg-check">
                  <input type="checkbox" checked={f.factored} onChange={(e) => setF({ ...f, factored: e.target.checked })} />
                  {`It is with ${factor}: the customer pays ${factor}, not you. The invoice and the email say so.`}
                </label>
              ) : null}
            </form>
          ) : (
            <div className="dlg-form">
              <p className="tl-sub">{ready.why}</p>
              <p className="tl-sub">Download the PDF, then open your own email: the subject and message are filled in{to ? ", and the customer's address" : ""}. Attach the PDF, send it, then use Mark sent so the invoice shows it went.</p>
            </div>
          )}
        </Modal>
      ) : null}
    </>
  );
}
