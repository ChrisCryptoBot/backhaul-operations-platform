"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { decidePayAction } from "@/app/(desk)/actions";
import { Modal } from "./kit/modal";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";
import { useDraft } from "./kit/use-draft";

/** "No driver pay owed" on one load, with why (settlements plan 4.2). The reason is kept until it is used, and goes in the load's history with the person's name; the toast can take it back. */
export function NoPayOwed({ driverId, loadId, loadNumber, driverName }: { driverId: string; loadId: string; loadNumber: string | null; driverName: string }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const [reason, setReason, draft] = useDraft(`no-pay:${driverId}:${loadId}`, "");
  const what = loadNumber ?? "this load";

  async function submit() {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const got = await tried(() => decidePayAction(driverId, loadId, reason));
      if (!got.ok) return setMessage(got.message);
      if (!got.value.ok) return setMessage(got.value.error);
      draft.saved();
      setOpen(false);
      toast({
        text: `No pay owed to ${driverName} for ${what}.`,
        tone: "ok",
        action: {
          label: "Undo",
          run: async () => {
            const back = await decidePayAction(driverId, loadId, null);
            if (!back.ok) toast({ text: back.error, tone: "bad" });
            router.refresh();
          }
        }
      });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className="tl-btn ghost sm" onClick={() => { setMessage(""); setOpen(true); }}>
        No pay owed
      </button>
      <Modal open={open} onClose={() => !busy && setOpen(false)} eyebrow={what} title={`No pay owed to ${driverName}?`}>
        <form className="dlg-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <p className="tl-note">It leaves the list, and nothing is paid for it. Your reason is kept in the load&apos;s history.</p>
          <label className="tl-field">
            Why
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} autoComplete="off" placeholder="Cancelled before they left the yard" />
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
              {busy ? "Saving…" : "No pay owed"}
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}
