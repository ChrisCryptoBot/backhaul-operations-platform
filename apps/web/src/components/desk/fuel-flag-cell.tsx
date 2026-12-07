"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import React from "react";
import { clearFuelFlagAction, reopenFuelFlagAction } from "@/app/(desk)/actions";
import { FLAG_LABEL, type FlagCode } from "@/lib/fuel-exceptions";
import { Modal } from "./kit/modal";
import { ReadOnlyGate } from "./kit/read-only";
import { tried } from "./kit/tried";
import { useToast } from "./kit/toast";
import { useDraft } from "./kit/use-draft";

/**
 * One fuel purchase's exception flags on the Fuel screen (Fuel review 4.1). In the row: the first open flag and "+N" for the rest, on one line, as the button that opens the review, so the
 * row keeps the table's height. The review is a dialog (its open state in the address, `?review=<id>`, so a refresh keeps it open): the purchase, each flag's detail, where a person clears ONE
 * flag with why (the reason kept on refresh), and the cleared ones with who and why and Reopen. Anyone who reaches the page can read the review; clearing and reopening are switched off for a
 * role that cannot (`canClear`, the server's own check; the actions refuse on their own).
 */
type Open = { code: FlagCode; detail: string; otherId?: string };
type Cleared = Open & { note: string; by: string; at: string | Date };
export type FlagPurchase = { truck: string | null; day: string; where: string | null; charged: string };

const tone = (c: FlagCode) => (c === "no_state" || c === "no_truck" ? "warn" : "bad");

export function FuelFlagCell({ id, open, cleared, purchase, canClear }: { id: string; open: Open[]; cleared: Cleared[]; purchase: FlagPurchase; canClear: boolean }) {
  const router = useRouter();
  const path = usePathname();
  const params = useSearchParams();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  const [form, setForm, draft] = useDraft(`fuel-flag:${id}`, { code: "", note: "" });
  const [error, setError] = React.useState("");
  // The dialog is portalled to the page's body, which the server does not have: opened from the address (a refresh with ?review=), it shows once the page is in the browser.
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => setMounted(true), []);
  const show = mounted && params.get("review") === id;
  const setShow = (on: boolean) => {
    const u = new URLSearchParams(params.toString());
    if (on) u.set("review", id);
    else u.delete("review");
    const q = u.toString();
    router.replace(q ? `${path}?${q}` : path, { scroll: false });
  };
  if (open.length === 0 && cleared.length === 0) return <span className="dim">—</span>;
  const code = (open.some((f) => f.code === form.code) ? form.code : open[0]?.code) ?? "";
  const names = open.map((f) => FLAG_LABEL[f.code]).join(", ");

  const clear = (e: React.FormEvent) => {
    e.preventDefault();
    start(async () => {
      const got = await tried(() => clearFuelFlagAction(id, code, form.note));
      if (!got.ok) return setError(got.message);
      if (!got.value.ok) return setError(got.value.error);
      setError("");
      draft.discard();
      toast({ text: `${FLAG_LABEL[code as FlagCode]} cleared.`, tone: "ok" });
      // The last open flag cleared: on the Flagged list the row goes away, so the review closes with it.
      if (open.length === 1) setShow(false);
      router.refresh();
    });
  };
  const reopen = (c: FlagCode) =>
    start(async () => {
      const got = await tried(() => reopenFuelFlagAction(id, c));
      const msg = !got.ok ? got.message : !got.value.ok ? got.value.error : null;
      toast({ text: msg ?? `${FLAG_LABEL[c]} reopened.`, tone: msg ? "bad" : "ok" });
      if (!msg) router.refresh();
    });

  return (
    <>
      <button type="button" className="fflag-open" aria-haspopup="dialog" aria-label={open.length > 0 ? `Review flags: ${names}` : `Review ${cleared.length} cleared ${cleared.length === 1 ? "flag" : "flags"}`} title={open.length > 0 ? open.map((f) => `${FLAG_LABEL[f.code]}: ${f.detail}`).join("\n") : undefined} onClick={() => setShow(true)}>
        {open.length > 0 ? (
          <>
            <span className="t-st" data-tone={tone(open[0]!.code)}>
              {FLAG_LABEL[open[0]!.code]}
            </span>
            {open.length > 1 ? <span className="fflag-more">+{open.length - 1}</span> : null}
          </>
        ) : (
          <span className="dim">{cleared.length} cleared</span>
        )}
      </button>
      <Modal open={show} onClose={() => setShow(false)} eyebrow="Fuel flags" title={`${purchase.truck ?? "No truck"} · ${purchase.day}`} wide footer={<button type="button" className="tl-btn" onClick={() => setShow(false)}>Close</button>}>
        <p className="fflag-what">
          {purchase.where ?? "Where not said"} · {purchase.charged}
        </p>
        {open.length > 0 ? (
          <>
            <ul className="fflag-list">
              {open.map((f) => (
                <li key={f.code}>
                  <span className="t-st" data-tone={tone(f.code)}>
                    {FLAG_LABEL[f.code]}
                  </span>{" "}
                  {f.detail}
                </li>
              ))}
            </ul>
            <ReadOnlyGate allowed={canClear}>
              <form onSubmit={clear} aria-label="Clear one flag" className="fflag-form">
                {open.length > 1 ? (
                  <label className="tl-field">
                    Flag to clear
                    <select value={code} disabled={pending} onChange={(e) => setForm({ ...form, code: e.target.value })}>
                      {open.map((f) => (
                        <option key={f.code} value={f.code}>
                          {FLAG_LABEL[f.code]}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                <label className="tl-field fflag-note">
                  Why it is all right
                  <input value={form.note} maxLength={300} disabled={pending} placeholder="Two tanks filled at the same pump, receipt checked" onChange={(e) => setForm({ ...form, note: e.target.value })} />
                </label>
                <button type="submit" className="tl-btn" disabled={pending}>
                  {pending ? "Clearing…" : `Clear ${FLAG_LABEL[code as FlagCode] ?? "flag"}`}
                </button>
              </form>
            </ReadOnlyGate>
            {!canClear ? <p className="tl-note">Your role can read these flags but not clear them. Dispatch or billing clears them.</p> : null}
            {error ? (
              <p className="tl-note warn" role="alert">
                {error}
              </p>
            ) : null}
          </>
        ) : (
          <p className="tl-note">No flag is open on this purchase.</p>
        )}
        {cleared.length > 0 ? (
          <>
            <h3 className="fflag-head">Cleared</h3>
            <ul className="fflag-list fflag-cleared">
              {cleared.map((f) => (
                <li key={f.code}>
                  <s>{FLAG_LABEL[f.code]}</s> cleared by {f.by}: {f.note}{" "}
                  <ReadOnlyGate allowed={canClear}>
                    <button type="button" className="tl-btn ghost sm" disabled={pending} onClick={() => reopen(f.code)}>
                      Reopen
                    </button>
                  </ReadOnlyGate>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </Modal>
    </>
  );
}
