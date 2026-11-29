"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { setEscrowRateAction } from "@/app/(desk)/actions";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";
import { useDraft } from "./kit/use-draft";

/**
 * The rate escrow interest is paid at, quarter by quarter (settlements plan 3.2). Typed by an admin from the Treasury's 91-day bill auction; a rate that a statement has already paid at cannot
 * change. What is typed is kept until it is saved.
 */
export type EscrowRate = { quarter: string; label: string; rate: string | null; by: string | null; used: number };

export function EscrowRates({ rows }: { rows: EscrowRate[] }) {
  const router = useRouter();
  const toast = useToast();
  const [{ typed }, setTyped, draft] = useDraft<{ typed: Record<string, string> }>("escrow-rates", { typed: {} });
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState<string | null>(null);
  // What was just saved, shown until the page has read it back.
  const [saved, setSaved] = React.useState<Record<string, string>>({});

  async function save(q: string) {
    if (busy) return;
    setBusy(q);
    setErrors({});
    try {
      const got = await tried(() => setEscrowRateAction(q, typed[q] ?? ""));
      const error = !got.ok ? got.message : got.value.ok ? null : got.value.error;
      if (error) return setErrors({ [q]: error });
      setSaved((s) => ({ ...s, [q]: typed[q] ?? "" }));
      const { [q]: _done, ...rest } = typed;
      if (Object.keys(rest).length === 0) draft.discard();
      else setTyped({ typed: rest });
      toast({ text: "Escrow interest rate saved.", tone: "ok" });
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <table className="tl-table" aria-label="Escrow interest rates">
      <thead>
        <tr>
          <th scope="col">Quarter</th>
          <th scope="col">Rate (% a year)</th>
          <th scope="col">Paid on</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const kept = r.rate ?? saved[r.quarter] ?? "";
          const value = typed[r.quarter] ?? kept;
          const locked = r.used > 0 && r.rate != null;
          return (
            <tr key={r.quarter}>
              <td>{r.label}</td>
              <td>
                {locked ? (
                  <>{r.rate}</>
                ) : (
                  <span className="st-miles">
                    <label>
                      <span className="db-sr-only">Rate for {r.label}</span>
                      <input inputMode="decimal" value={value} placeholder="not set" autoComplete="off" aria-invalid={errors[r.quarter] ? true : undefined} onChange={(e) => setTyped((t) => ({ typed: { ...t.typed, [r.quarter]: e.target.value } }))} />
                    </label>
                    {value.trim() !== "" && value.trim() !== kept ? (
                      <button type="button" className="tl-btn sm" disabled={busy != null} aria-busy={busy === r.quarter || undefined} onClick={() => void save(r.quarter)}>
                        {busy === r.quarter ? "Saving…" : "Save"}
                      </button>
                    ) : null}
                    {errors[r.quarter] ? (
                      <span className="th-err" role="alert">
                        {errors[r.quarter]}
                      </span>
                    ) : null}
                  </span>
                )}
              </td>
              <td>{r.used > 0 ? `${r.used} ${r.used === 1 ? "statement" : "statements"}` : <span className="dim">—</span>}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
