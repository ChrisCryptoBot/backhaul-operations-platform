"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { clearFuelFlagsAction } from "@/app/(desk)/actions";
import { clearsTogether, FLAG_CODES, FLAG_LABEL, ONE_AT_A_TIME, type FlagCode } from "@/lib/fuel-exceptions";
import { tried } from "./kit/tried";
import { useToast } from "./kit/toast";
import { useDraft } from "./kit/use-draft";

/**
 * "Clear N with one reason" on the Flagged list (Fuel review 4.1, Chris 2026-12-07): tick purchases on this page, pick the flag they all have, give one reason. Only flags that may be cleared
 * together are offered (lib/fuel-exceptions.ts `clearsTogether`); a purchase whose open flags are all one-at-a-time ones cannot be ticked. The ticks reach this page only, so every purchase
 * cleared was on screen. The reason is kept on refresh (useDraft); the ticks are not (they are a look at this page, and the page may have moved on).
 */
type Ticks = { ticked: string[]; toggle: (id: string) => void; setAll: (ids: string[], on: boolean) => void };
const Ctx = React.createContext<Ticks | null>(null);

export type TickRow = { id: string; codes: FlagCode[] };

const canTick = (codes: readonly FlagCode[]) => codes.some(clearsTogether);

export function FuelTicks({ rows, children }: { rows: TickRow[]; children: React.ReactNode }) {
  const [ticked, setTicked] = React.useState<string[]>([]);
  const onPage = React.useMemo(() => new Set(rows.map((r) => r.id)), [rows]);
  // A purchase that left the page (cleared, or the page moved) is no longer ticked.
  const live = ticked.filter((id) => onPage.has(id));
  const value: Ticks = {
    ticked: live,
    toggle: (id) => setTicked((t) => (t.includes(id) ? t.filter((x) => x !== id) : [...t, id])),
    setAll: (ids, on) => setTicked((t) => (on ? [...new Set([...t, ...ids])] : t.filter((x) => !ids.includes(x))))
  };
  return (
    <Ctx.Provider value={value}>
      <BulkBar rows={rows} ticked={live} untick={() => setTicked([])} />
      {children}
    </Ctx.Provider>
  );
}

export function FuelTick({ id, codes, label }: { id: string; codes: FlagCode[]; label: string }) {
  const t = React.useContext(Ctx);
  if (!t) return null;
  const ok = canTick(codes);
  return (
    <input
      type="checkbox"
      className="fflag-tick"
      aria-label={ok ? `Tick ${label}` : `${label}: cleared one at a time`}
      title={ok ? undefined : "Its flags are cleared one purchase at a time, receipt in hand: open Review."}
      disabled={!ok}
      checked={ok && t.ticked.includes(id)}
      onChange={() => t.toggle(id)}
    />
  );
}

export function FuelTickAll({ rows }: { rows: TickRow[] }) {
  const t = React.useContext(Ctx);
  if (!t) return null;
  const ids = rows.filter((r) => canTick(r.codes)).map((r) => r.id);
  const all = ids.length > 0 && ids.every((id) => t.ticked.includes(id));
  return <input type="checkbox" className="fflag-tick" aria-label="Tick every purchase on this page that can be cleared together" disabled={ids.length === 0} checked={all} onChange={() => t.setAll(ids, !all)} />;
}

function BulkBar({ rows, ticked, untick }: { rows: TickRow[]; ticked: string[]; untick: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  const [form, setForm, draft] = useDraft("fuel-bulk-clear", { code: "", note: "" });
  const [error, setError] = React.useState("");
  const codesOf = new Map(rows.map((r) => [r.id, r.codes]));
  // The flags every ticked purchase has open and that may be cleared together, in the flags' own order.
  const shared = FLAG_CODES.filter((c) => clearsTogether(c) && ticked.length > 0 && ticked.every((id) => codesOf.get(id)?.includes(c)));
  const code = shared.includes(form.code as FlagCode) ? (form.code as FlagCode) : shared[0];
  const n = ticked.length;

  if (n === 0)
    return (
      <p className="tl-note fflag-bulk-hint">
        Tick purchases with the same flag to clear them with one reason. {ONE_AT_A_TIME.map((c) => FLAG_LABEL[c]).join(", ")} are cleared one purchase at a time, with the receipt checked.
      </p>
    );

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!code) return;
    start(async () => {
      const got = await tried(() => clearFuelFlagsAction(ticked, code, form.note));
      if (!got.ok) return setError(got.message);
      if (!got.value.ok) return setError(got.value.error);
      setError("");
      draft.discard();
      untick();
      toast({ text: `${FLAG_LABEL[code]} cleared on ${got.value.cleared} ${got.value.cleared === 1 ? "purchase" : "purchases"}.`, tone: "ok" });
      router.refresh();
    });
  };

  return (
    <form className="fflag-bulk" onSubmit={submit} aria-label="Clear one flag on the ticked purchases">
      <span className="fflag-bulk-n">
        <b>{n}</b> ticked
      </span>
      {shared.length === 0 ? (
        <span className="tl-note warn">The ticked purchases share no flag that can be cleared together. Untick the odd ones out, or open Review on each.</span>
      ) : (
        <>
          <label className="tl-field">
            Flag
            <select value={code} disabled={pending} onChange={(e) => setForm({ ...form, code: e.target.value })}>
              {shared.map((c) => (
                <option key={c} value={c}>
                  {FLAG_LABEL[c]}
                </option>
              ))}
            </select>
          </label>
          <label className="tl-field fflag-note">
            Why it is all right
            <input value={form.note} maxLength={300} disabled={pending} placeholder="Card listing has no state for these stations; states checked on the receipts" onChange={(e) => setForm({ ...form, note: e.target.value })} />
          </label>
          <button type="submit" className="tl-btn" disabled={pending || form.note.trim().length < 3}>
            {pending ? "Clearing…" : `Clear ${n} with one reason`}
          </button>
        </>
      )}
      <button type="button" className="tl-btn ghost" disabled={pending} onClick={untick}>
        Untick
      </button>
      {error ? (
        <p className="tl-note warn fflag-bulk-err" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
