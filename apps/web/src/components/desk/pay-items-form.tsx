"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { savePayItemsAction, setPercentCoversAction } from "@/app/(desk)/actions";
import { COVER_KINDS, coversText, coversWords, parseCovers, PAY_ITEMS, resolveCovers, type PayItemForm, type PayItemRate } from "@/lib/pay-items";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";
import { DraftNote, useDraft } from "./kit/use-draft";

/** What the fleet pays its drivers for extras (settlements plan 4.7). What is typed is kept until it is saved. */
export function PayItemsForm({ rates }: { rates: PayItemRate[] }) {
  const router = useRouter();
  const toast = useToast();
  const initial: PayItemForm = Object.fromEntries(rates.map((r) => [r.item, { amount: (r.amountCents / 100).toFixed(2), ...(r.afterMinutes == null ? {} : { hours: String(r.afterMinutes / 60) }) }]));
  const [form, setForm, draft] = useDraft<PayItemForm>("pay-items", initial);
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState(false);
  const set = (item: string, patch: Partial<{ amount: string; hours: string }>) => setForm((f) => ({ ...f, [item]: { ...(f[item] ?? { amount: "" }), ...patch } }));

  async function save() {
    if (busy) return;
    setBusy(true);
    setErrors({});
    try {
      const got = await tried(() => savePayItemsAction(form));
      if (!got.ok) return setErrors({ all: got.message });
      if (!got.value.ok) return setErrors(got.value.errors);
      draft.saved();
      toast({ text: got.value.changed ? "Pay for extras saved." : "Those are already the rates.", tone: "ok" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const field = (key: string, label: string, value: string, onChange: (v: string) => void) => (
    <label>
      <span className="db-sr-only">{label}</span>
      <input inputMode="decimal" autoComplete="off" value={value} aria-invalid={errors[key] ? true : undefined} onChange={(e) => onChange(e.target.value)} />
      {errors[key] ? (
        <span className="th-err" role="alert">
          {errors[key]}
        </span>
      ) : null}
    </label>
  );

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}>
      <DraftNote draft={draft} what="these rates" />
      <table className="tl-table" aria-label="Pay for extras">
        <thead>
          <tr>
            <th scope="col">Extra</th>
            <th scope="col">Pays ($)</th>
            <th scope="col">Free time (hours)</th>
          </tr>
        </thead>
        <tbody>
          {PAY_ITEMS.map((p) => (
            <tr key={p.item}>
              <td>
                {p.label}, {p.unit}
              </td>
              <td>
                <span className="st-miles">{field(p.item, `${p.label}, dollars ${p.unit}`, form[p.item]?.amount ?? "", (v) => set(p.item, { amount: v }))}</span>
              </td>
              <td>{p.afterMinutes == null ? <span className="dim">—</span> : <span className="st-miles">{field(`${p.item}.hours`, `${p.label}, free hours at each stop`, form[p.item]?.hours ?? "", (v) => set(p.item, { hours: v }))}</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {errors.all ? (
        <p className="tl-note warn" role="alert">
          {errors.all}
        </p>
      ) : null}
      <div className="dlg-row">
        <button type="submit" className="tl-btn" disabled={busy} aria-busy={busy || undefined}>
          {busy ? "Saving…" : "Save rates"}
        </button>
      </div>
    </form>
  );
}

/** The driver's own agreement over the fleet's: pressing a charge makes it theirs, and "Fleet's setting" gives it back. */
export function PercentCoversSwitch({ driverId, own, fleet, canEdit }: { driverId: string; own: string | null; fleet: string; canEdit: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  const now = resolveCovers(own, fleet);
  const put = (covers: string | null) =>
    start(async () => {
      const got = await tried(() => setPercentCoversAction(driverId, covers));
      const error = !got.ok ? got.message : got.value.ok ? null : got.value.error;
      toast(error ? { text: error, tone: "bad" } : { text: covers == null ? "Their percent follows the fleet's setting." : `Their percent covers ${coversWords(parseCovers(covers))}.`, tone: "ok" });
      if (!error) router.refresh();
    });
  const words = coversWords(now);
  return (
    <>
      {words.charAt(0).toUpperCase() + words.slice(1)}
      <span className="dim">{own == null ? " · the fleet's setting" : " · their own agreement"}</span>
      {canEdit ? (
        <span className="st-covers" role="group" aria-label="What their percent also covers">
          {COVER_KINDS.map((c) => (
            <label key={c.key}>
              <input type="checkbox" checked={now.includes(c.key)} disabled={pending} onChange={(e) => put(coversText(e.target.checked ? [...now, c.key] : now.filter((k) => k !== c.key)))} /> {c.label}
            </label>
          ))}
          {own == null ? null : (
            <button type="button" className="tl-btn ghost sm" disabled={pending} onClick={() => put(null)}>
              Use the fleet&apos;s
            </button>
          )}
        </span>
      ) : null}
    </>
  );
}
