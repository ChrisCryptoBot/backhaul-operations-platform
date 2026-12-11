"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { clearLinkFlagAction } from "@/app/(desk)/actions";
import { Modal } from "./kit/modal";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";
import { useDraft } from "./kit/use-draft";

/** The driver's phone and the desk disagree about a load, and someone has settled it: say how, and it stops being an alert. The reason is kept until it is used, and goes in the audit trail. */
export function HandledButton({ loadId, loadNumber }: { loadId: string; loadNumber: string | null }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const [reason, setReason, draft] = useDraft(`link-flag:${loadId}`, "");
  const what = loadNumber ?? "this load";

  async function submit() {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const got = await tried(() => clearLinkFlagAction(loadId, reason));
      if (!got.ok) return setMessage(got.message);
      if (!got.value.ok) return setMessage(got.value.error);
      draft.saved();
      setOpen(false);
      toast({ text: `${what} is marked handled.`, tone: "ok" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className="tl-btn sm al-act" onClick={() => { setMessage(""); setOpen(true); }}>
        Handled
      </button>
      <Modal open={open} onClose={() => !busy && setOpen(false)} eyebrow={what} title="Mark it handled?">
        <form className="dlg-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <p className="tl-note">It stops being an alert. If the phone sends something else the desk cannot take, that shows again.</p>
          <label className="tl-field">
            What was done
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} autoComplete="off" placeholder="Called the driver, they are not on this load" />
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
            <button type="submit" className="tl-btn primary" disabled={busy || reason.trim().length < 3} aria-busy={busy || undefined}>
              {busy ? "Saving…" : "Mark handled"}
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}
