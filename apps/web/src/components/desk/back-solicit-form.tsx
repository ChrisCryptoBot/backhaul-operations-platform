"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { saveBackSolicitAction } from "@/app/(desk)/actions";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";
import { useDraft } from "./kit/use-draft";

/**
 * The look-back for the caution about working direct (Customers 3c): when the desk adds or books a shipper or other direct customer, it is told if it hauled for that place
 * through a broker within these months. Blank is off. What is typed is kept until it is saved.
 */
export function BackSolicitForm({ stored }: { stored: number | null }) {
  const router = useRouter();
  const toast = useToast();
  const initial = stored == null ? "" : String(stored);
  const [v, setV, draft] = useDraft<{ months: string }>("settings:back-solicit", { months: initial });
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  return (
    <form
      className="th-grid"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        const got = await tried(() => saveBackSolicitAction(v.months));
        setBusy(false);
        if (!got.ok) return setError(got.message);
        if (!got.value.ok) return setError(got.value.error);
        draft.saved();
        toast({ text: got.value.changed ? (v.months.trim() === "" ? "The caution is off." : `Looking back ${v.months.trim()} months.`) : "Nothing changed.", tone: "ok" });
        router.refresh();
      }}>
      <div className="th-field">
        <label htmlFor="back-solicit-months">Months to look back</label>
        <input id="back-solicit-months" inputMode="numeric" autoComplete="off" value={v.months} aria-invalid={error ? true : undefined} onChange={(e) => setV({ months: e.target.value })} />
        {error ? (
          <span className="th-err" role="alert">
            {error}
          </span>
        ) : (
          <span className="th-hint">Blank is off. Your agreements say how long; this only reminds the desk to check them.</span>
        )}
      </div>
      <div className="th-actions">
        <button type="submit" className="tl-btn primary" disabled={busy || v.months.trim() === initial} aria-busy={busy || undefined}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}
