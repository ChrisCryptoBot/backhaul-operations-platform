"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { allowWithoutPodAction } from "@/app/(desk)/actions";
import { Modal } from "./kit/modal";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";
import { useDraft } from "./kit/use-draft";

/** Let one load held for its proof of delivery onto the statement, with why (settlements plan 4.6). The reason is kept until it is used, and goes in the audit trail with the person's name. */
export function AllowWithoutPod({ settlementId, loadId, loadNumber, number }: { settlementId: string; loadId: string; loadNumber: string | null; number: string }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const [reason, setReason, draft] = useDraft(`pod-override:${loadId}`, "");
  const what = loadNumber ?? "this load";

  async function submit() {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const got = await tried(() => allowWithoutPodAction(settlementId, loadId, reason));
      if (!got.ok) return setMessage(got.message);
      if (!got.value.ok) return setMessage(got.value.error ?? "That could not be saved.");
      draft.saved();
      setOpen(false);
      toast({ text: `${what} is on ${number}.`, tone: "ok" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className="tl-btn sm" onClick={() => { setMessage(""); setOpen(true); }}>
        Override
      </button>
      <Modal open={open} onClose={() => !busy && setOpen(false)} eyebrow={what} title="Pay it with no proof of delivery?">
        <form className="dlg-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <p className="tl-note">It goes on {number} now. Your reason is kept in the audit trail with your name, and it cannot be taken back.</p>
          <label className="tl-field">
            Why
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} autoComplete="off" placeholder="Receiver confirmed delivery by phone" />
            {message ? (
              <span className="th-err" role="alert">
                {message}
              </span>
            ) : null}
          </label>
          <div className="dlg-actions">
            <button type="button" className="tl-btn" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="tl-btn primary" disabled={busy || reason.trim().length < 5} aria-busy={busy || undefined}>
              {busy ? "Saving…" : `Put it on ${number}`}
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}
