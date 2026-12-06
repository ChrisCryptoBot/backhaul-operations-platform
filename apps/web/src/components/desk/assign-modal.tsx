"use client";

import { useRouter } from "next/navigation";
import { tried } from "./kit/tried";
import React from "react";
import { assignAndSendAction, assignFromQueueAction, assignOptionsAction, sendInlineAction } from "@/app/(desk)/actions";
import { payLabel, usd } from "@/lib/desk-format";
import type { AssignOptions } from "@/server/tl/suggest";
import { AssignFields } from "./assign-fields";
import { Modal } from "./kit/modal";
import { useToast } from "./kit/toast";
import { REASON_LABEL, reasonsFrom, type ReasonNeed } from "@/lib/assign-reasons";

/**
 * Assign a driver without leaving the queue or the planner. The window opens on the best fits (what the load leaves over the cost floor at
 * each driver's usual pay), and below them is the same driver, pay and rate form as on the load page. A driver who is already on a load then
 * is refused until a reason is typed; a lapsed card is refused outright. Nothing is sent to the driver: that stays a separate step.
 */
export function AssignButton({ loadId, loadNumber, compact, label = "Assign" }: { loadId: string; loadNumber: string; compact?: boolean; label?: string }) {
  const router = useRouter();
  const toast = useToast();
  const formRef = React.useRef<HTMLFormElement>(null);
  // The fields inside keep what was typed; once the assignment has gone through they are told to forget it.
  const forget = React.useRef<(() => void) | null>(null);
  const pickRef = React.useRef<((driverId: string) => void) | null>(null);
  const [open, setOpen] = React.useState(false);
  const [data, setData] = React.useState<AssignOptions | null | undefined>(undefined);
  const [chosen, setChosen] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  // The conditions the server said need a reason, each its own box; kept across tries so a box filled in once stays when another is added.
  const [needs, setNeeds] = React.useState<ReasonNeed[]>([]);
  // Asks for the options again (after someone else changed the load), without closing the window.
  const [reloads, setReloads] = React.useState(0);
  // A reload after "someone else changed it" keeps that message on screen; opening the window afresh clears it.
  const keepError = React.useRef(false);
  // Assigned, and the send stopped: on something missing, the window offers to send what was saved (and never assigns again); on a refusal (the driver not cleared, a note that repeats the
  // load's money), only says why, as sending anyway would be refused the same way (DQ review m13).
  const [saved, setSaved] = React.useState<{ message: string; missing: boolean } | null>(null);
  const close = React.useCallback(() => setOpen(false), []);

  React.useEffect(() => {
    if (!open) return;
    let live = true;
    setData(undefined);
    if (!keepError.current) setError(null);
    keepError.current = false;
    setNeeds([]);
    setSaved(null);
    void assignOptionsAction(loadId).then((out) => {
      if (!live) return;
      setData(out);
      setChosen(out?.suggestions[0]?.driverId ?? out?.drivers.find((d) => !d.blocker && !d.busy)?.id ?? out?.drivers[0]?.id ?? "");
    });
    return () => {
      live = false;
    };
  }, [open, loadId, reloads]);

  /** `send`: Assign & send (the main button); otherwise Save draft. */
  async function go(send: boolean) {
    const f = formRef.current;
    if (!f) return;
    const v = new FormData(f);
    setBusy(true);
    const input = {
      loadId,
      driverId: String(v.get("driverId") ?? ""),
      payKind: String(v.get("payKind") ?? ""),
      rate: String(v.get("rate") ?? ""),
      reasons: reasonsFrom((k) => v.get(k)),
      // What was there when the window opened: someone else's change in between is refused, not written over.
      expected: data?.current ?? null
    };
    const got = await tried(() => (send ? assignAndSendAction(input) : assignFromQueueAction(input)));
    setBusy(false);
    if (!got.ok) {
      setError(got.message);
      return;
    }
    const out = got.value;
    if (!out.ok) {
      setError(out.error);
      if (out.code === "reasons_needed" && out.needs) {
        const asked = out.needs;
        setNeeds((was) => [...was.filter((n) => !asked.some((m) => m.code === n.code)), ...asked]);
      }
      // Someone else changed the load: read who has it now, so the window shows the truth before anything else is pressed.
      if (out.code === "stale") {
        keepError.current = true;
        setReloads((n) => n + 1);
      }
      return;
    }
    forget.current?.();
    router.refresh();
    const sentOut = out as { ok: true; sent?: boolean; message?: string; missing?: string };
    if (sentOut.sent === false) {
      // Saved, not sent: stay open on what is missing, with a way to send what was saved.
      setError(null);
      setSaved({ message: sentOut.message ?? "Assigned. Not sent yet.", missing: Boolean(sentOut.missing) });
      return;
    }
    setOpen(false);
    toast({ text: sentOut.sent ? `${loadNumber}: assigned and sent to the driver.` : `${loadNumber} assigned. Send it from the queue when you are ready.`, tone: "ok" });
  }

  async function sendSaved() {
    setBusy(true);
    const got = await tried(() => sendInlineAction(loadId, true));
    setBusy(false);
    if (!got.ok) return setError(got.message);
    if (!got.value.ok) return setError(got.value.error);
    setOpen(false);
    toast({ text: `${loadNumber}: ${got.value.message}`, tone: "ok" });
    router.refresh();
  }

  // One baseline for the whole window (not reset when switching drivers), so typed reasons and fields stay under one draft key per load.
  const defaultDriverId = data?.suggestions[0]?.driverId ?? data?.drivers.find((d) => !d.blocker && !d.busy)?.id ?? data?.drivers[0]?.id ?? "";
  const defaultOption = data?.drivers.find((d) => d.id === defaultDriverId);

  return (
    <>
      <button type="button" className="t-btn sm" onClick={() => setOpen(true)}>
        {label}
      </button>
      <Modal
        wide
        open={open}
        onClose={close}
        eyebrow={loadNumber}
        title="Who takes it?"
        footer={
          <>
            {error ? (
              <span className="tl-note warn u-push" role="alert">
                {error}
              </span>
            ) : null}
            {saved ? (
              <>
                <span className="tl-note warn as-msg" role="status">
                  {saved.message}
                </span>
                <button type="button" className="tl-btn" onClick={close}>
                  {saved.missing ? "Leave it ready to send" : "Close"}
                </button>
                {saved.missing ? (
                  <button type="button" className="tl-btn primary" disabled={busy} aria-busy={busy || undefined} onClick={() => void sendSaved()}>
                    {busy ? "Sending…" : "Send anyway"}
                  </button>
                ) : null}
              </>
            ) : (
              <>
                <button type="button" className="tl-btn" onClick={close}>
                  Back
                </button>
                <button type="button" className="tl-btn" disabled={busy || !data || chosen === ""} onClick={() => void go(false)}>
                  Save draft
                </button>
                <button type="button" className="tl-btn primary" disabled={busy || !data || chosen === ""} aria-busy={busy || undefined} onClick={() => void go(true)}>
                  {busy ? "Working…" : "Assign & send"}
                </button>
              </>
            )}
          </>
        }>
        {data === undefined ? <p className="tl-note">Looking at who is free…</p> : null}
        {data === null ? <p className="tl-note warn">That load is gone.</p> : null}
        {data ? (
          <div className="dlg-form">
            <p className="tl-sub">{data.lane}</p>
            {data.suggestions.length > 0 ? (
              <>
                <h3 className="th-group">Best fits</h3>
                <ul className="as-sugs">
                  {data.suggestions.map((s, i) => (
                    <li key={s.driverId}>
                      <button type="button" className="as-sug" aria-pressed={chosen === s.driverId} onClick={() => pickRef.current?.(s.driverId)}>
                        <span>
                          <b>{s.name}</b>
                          <span className="tl-sub">
                            {" "}
                            {data.seesPay ? payLabel(s.payKind, s.payRate) : null}
                            {s.truckName ? (data.hasTruck ? ` · priced on ${s.truckName}` : ` · priced on ${s.truckName}, which goes on the load`) : ""}
                            {s.hosNote || s.truckNote || s.shiftNote ? <span className="as-note"> · {[s.hosNote, s.truckNote, s.shiftNote].filter(Boolean).join(" · ")}</span> : null}
                          </span>
                        </span>
                        <span className={s.leftOver == null ? "tl-sub" : s.leftOver >= 0 ? "as-ok" : "as-bad"}>
                          {!data.seesPay ? (i === 0 ? "Best fit" : "") : s.leftOver == null ? "Cannot be priced yet" : s.leftOver >= 0 ? `Leaves ${usd(s.leftOver)}${i === 0 ? ", the most" : ""}` : `Short by ${usd(Math.abs(s.leftOver))}`}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="tl-note">No driver is free for this load. Pick one below and say why, or change the times.</p>
            )}
            {data.noTimes ? <p className="tl-note warn">No pickup or delivery time on this load yet, so nobody can be checked for another load at the same time. Add the times from the load first if you can.</p> : null}
            {!data.hasTruck ? <p className="tl-note">This load has no truck yet. Each driver is priced on the truck they usually drive, and that truck goes on the load with them.</p> : null}
            <form
              ref={formRef}
              className="as-fields"
              onSubmit={(e) => {
                e.preventDefault();
                // Enter in a field saves; sending to the driver is always a press of its own.
                void go(false);
              }}>
              <AssignFields loadId={loadId} drivers={data.drivers} initial={{ driverId: defaultDriverId || null, payKind: defaultOption?.payKind ?? null, rate: defaultOption?.payRate ?? null }} rateConTotal={data.rateConTotal}
                draftKey={`assign-queue:${loadId}`}
                forgetRef={forget}
                pickRef={pickRef}
                onDriverChange={setChosen}
                needs={needs.map((n) => ({ code: n.code, label: REASON_LABEL[n.code], hint: n.message }))}
                payHidden={!data.seesPay}
              />
            </form>
          </div>
        ) : null}
      </Modal>
    </>
  );
}
