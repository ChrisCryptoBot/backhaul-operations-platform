"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import React from "react";
import { createLoadClaimAction, markClaimStatusLetterAction, removeLoadClaimAction, updateLoadClaimAction } from "@/app/(desk)/actions";
import { CLAIM_NEXT, CLAIM_STATUS_LABEL, CLAIM_TYPE_LABEL, CLAIM_TYPES, claimClock, type ClaimStatus, type ClaimType } from "@/lib/claims";
import { shortDate, usd } from "@/lib/desk-format";
import { activeTz } from "@/lib/tz";
import { DateInput } from "./date-input";
import { tried } from "./kit/tried";
import { useToast } from "./kit/toast";
import { DraftNote, useDraft } from "./kit/use-draft";

export type ClaimViewItem = {
  id: string;
  claimNumber: string;
  type: ClaimType;
  status: ClaimStatus;
  pieces: number | null;
  amount: number | null;
  claimant: string | null;
  externalNumber: string | null;
  openedAt: string;
  ackBy: string;
  decideBy: string;
  acknowledgedAt: string | null;
  decidedAt: string | null;
  statusAdvisedAt: string | null;
  note: string | null;
};

type ClaimDraft = {
  type: ClaimType;
  pieces: string;
  amount: string;
  claimant: string;
  externalNumber: string;
  openedAt: string;
  note: string;
};

const TONE: Record<ClaimStatus, string> = {
  open: "warn",
  acknowledged: "info",
  settled: "ok",
  denied: "bad",
  closed: "muted"
};

const MOVE_LABEL: Record<ClaimStatus, string> = {
  open: "Open",
  acknowledged: "Mark acknowledged",
  settled: "Mark settled (paid)",
  denied: "Mark denied (declined)",
  closed: "Close"
};

/** "Acknowledged Mar 3", "Acknowledged, date not recorded" for a claim moved before the desk kept the day. */
const stamped = (what: string, at: string | null) => (at ? `${what} ${shortDate(new Date(at))}` : `${what}, date not recorded`);

/**
 * OS&D cargo claims on the load drawer's Paperwork tab, against the 49 CFR Part 370 dates (lib/claims.ts): each claim has its own number, moves only forward, and shows what it
 * still owes the claimant (the acknowledgement, the decision, a status letter once 120 days pass undecided) with the day each step was taken.
 */
export function LoadClaims({
  loadId,
  defaultClaimant,
  items,
  invoiced,
  canEdit,
  canRemove,
  canWriteOff
}: {
  loadId: string;
  defaultClaimant: string | null;
  items: ClaimViewItem[];
  invoiced: boolean;
  canEdit: boolean;
  canRemove: boolean;
  canWriteOff: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  // Today on the desk's own calendar, not in UTC (an evening claim in Chicago is still today's).
  const today = React.useMemo(() => new Date().toLocaleDateString("en-CA", { timeZone: activeTz() }), []);
  const now = React.useMemo(() => new Date(), []);
  const [form, setForm, draft] = useDraft<ClaimDraft>(`claim-new:${loadId}`, {
    type: "damage",
    pieces: "",
    amount: "",
    claimant: defaultClaimant ?? "",
    externalNumber: "",
    openedAt: today,
    note: ""
  });

  async function run(call: () => Promise<{ ok: true; id: string } | { ok: false; error: string }>, done: string) {
    setBusy(true);
    const got = await tried(call);
    setBusy(false);
    if (!got.ok) return toast({ text: got.message, tone: "bad" });
    if (!got.value.ok) return toast({ text: got.value.error, tone: "bad" });
    toast({ text: done, tone: "ok" });
    router.refresh();
  }

  async function addClaim(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    const got = await tried(() =>
      createLoadClaimAction(loadId, {
        type: form.type,
        pieces: form.pieces,
        amount: form.amount,
        claimant: form.claimant,
        externalNumber: form.externalNumber,
        openedAt: form.openedAt,
        note: form.note
      })
    );
    setBusy(false);
    if (!got.ok) return setError(got.message);
    if (!got.value.ok) return setError(got.value.error);
    draft.discard();
    setOpen(false);
    toast({ text: "OS&D claim recorded.", tone: "ok" });
    router.refresh();
  }

  const changeStatus = (c: ClaimViewItem, status: ClaimStatus) => void run(() => updateLoadClaimAction(c.id, { status }), `${c.claimNumber} marked ${CLAIM_STATUS_LABEL[status].toLowerCase()}.`);
  const letterSent = (c: ClaimViewItem) => void run(() => markClaimStatusLetterAction(c.id), `Status letter on ${c.claimNumber} recorded as sent today.`);
  const removeClaim = (c: ClaimViewItem) => {
    if (!window.confirm(`Remove ${c.claimNumber}? Only for a claim recorded by mistake: it is hidden from the load, its number is not given again, and the audit log keeps it.`)) return;
    void run(() => removeLoadClaimAction(c.id), `${c.claimNumber} removed.`);
  };

  return (
    <div>
      {items.length === 0 ? (
        <p className="tl-note u-mb8">
          No OS&amp;D claims on this load. Upload exception photos as <b>OS&amp;D photo</b> under Documents above (kept on the desk, not sent to the driver).
        </p>
      ) : (
        <ul className="feed u-mb10">
          {items.map((c) => {
            const clock = claimClock({ status: c.status, ackBy: new Date(c.ackBy), decideBy: new Date(c.decideBy), statusAdvisedAt: c.statusAdvisedAt ? new Date(c.statusAdvisedAt) : null }, now);
            const next = CLAIM_NEXT[c.status];
            const late = (d: Date | null) => d != null && d.getTime() < now.getTime();
            return (
              <li key={c.id}>
                <div className="claim-row">
                  <span>
                    <b>{c.claimNumber}</b> <span className="tl-chip muted">{CLAIM_TYPE_LABEL[c.type] ?? c.type}</span> <span className={`tl-chip ${TONE[c.status] ?? "muted"}`}>{CLAIM_STATUS_LABEL[c.status] ?? c.status}</span>
                    {c.amount != null ? <b> {usd(c.amount, 2)}</b> : null}
                    {c.pieces != null ? ` · ${c.pieces} pcs` : ""}
                    {c.claimant ? ` · ${c.claimant}` : ""}
                    {c.externalNumber ? ` · their # ${c.externalNumber}` : ""}
                  </span>
                  <span className="claim-acts">
                    {canEdit && next.length > 0 ? (
                      <select aria-label={`Move claim ${c.claimNumber}`} value="" disabled={busy} onChange={(e) => e.target.value && changeStatus(c, e.target.value as ClaimStatus)}>
                        <option value="">Move to…</option>
                        {next.map((st) => (
                          <option key={st} value={st}>
                            {MOVE_LABEL[st]}
                          </option>
                        ))}
                      </select>
                    ) : null}
                    {canEdit && clock.letterDue ? (
                      <button type="button" className="tl-btn sm" disabled={busy} onClick={() => letterSent(c)}>
                        Status letter sent
                      </button>
                    ) : null}
                    {canRemove && c.status === "open" ? (
                      <button type="button" className="tl-btn ghost sm" disabled={busy} onClick={() => removeClaim(c)}>
                        Remove
                      </button>
                    ) : null}
                  </span>
                </div>
                <div className="t">
                  Received {shortDate(new Date(c.openedAt))}
                  {c.status === "open" ? (
                    <>
                      {" · "}
                      <span className={late(clock.ackDue) ? "bad" : undefined}>Acknowledge in writing by {shortDate(new Date(c.ackBy))}</span>
                    </>
                  ) : c.status === "acknowledged" ? (
                    ` · ${stamped("Acknowledged", c.acknowledgedAt)}`
                  ) : null}
                  {clock.decideDue ? (
                    <>
                      {" · "}
                      <span className={late(clock.decideDue) ? "bad" : undefined}>Pay, decline or offer by {shortDate(new Date(c.decideBy))}</span>
                    </>
                  ) : c.status === "settled" || c.status === "denied" ? (
                    ` · ${stamped(c.status === "settled" ? "Settled" : "Denied", c.decidedAt)}`
                  ) : null}
                  {clock.letterDue ? (
                    <>
                      {" · "}
                      <span className={late(clock.letterDue) ? "bad" : undefined}>Status letter due {shortDate(clock.letterDue)}</span>
                    </>
                  ) : null}
                  {c.statusAdvisedAt ? ` · Last status letter ${shortDate(new Date(c.statusAdvisedAt))}` : ""}
                </div>
                {c.note ? <div className="r">“{c.note}”</div> : null}
              </li>
            );
          })}
        </ul>
      )}

      <div className="claim-bar">
        {canEdit ? (
          <button type="button" className="tl-btn sm" onClick={() => setOpen((x) => !x)}>
            {open ? "Close claim form" : "Record OS&D claim"}
          </button>
        ) : null}
        {invoiced && canWriteOff ? (
          <Link className="tl-btn ghost sm" href={`/invoices/${loadId}?writeoff=damage_claim`}>
            Write off a short pay as a damage claim
          </Link>
        ) : null}
      </div>

      {open && canEdit ? (
        <form onSubmit={(e) => void addClaim(e)} className="u-mt10">
          <DraftNote draft={draft} what="this OS&D claim" />
          <div className="rc-grid">
            <label className="tl-field">
              Claim type
              <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as ClaimType })}>
                {CLAIM_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {CLAIM_TYPE_LABEL[t]}
                  </option>
                ))}
              </select>
            </label>
            <label className="tl-field">
              Amount ($)
              <input inputMode="decimal" placeholder="0.00" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
            </label>
            <label className="tl-field">
              Pieces
              <input inputMode="numeric" value={form.pieces} onChange={(e) => setForm({ ...form, pieces: e.target.value })} />
            </label>
            <label className="tl-field">
              Claimant
              <input maxLength={120} value={form.claimant} onChange={(e) => setForm({ ...form, claimant: e.target.value })} />
            </label>
            <label className="tl-field">
              Claimant&apos;s claim #
              <input maxLength={60} value={form.externalNumber} onChange={(e) => setForm({ ...form, externalNumber: e.target.value })} />
            </label>
            <label className="tl-field">
              Received on
              <DateInput type="date" max={today} value={form.openedAt} onChange={(e) => setForm({ ...form, openedAt: e.target.value })} />
            </label>
          </div>
          <label className="tl-field u-mt8">
            Note
            <textarea maxLength={1000} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} placeholder="What happened at the dock (pallets short, damaged carton, OS&D ref)..." />
          </label>
          {error ? (
            <p className="tl-note warn u-mt8" role="alert">
              {error}
            </p>
          ) : null}
          <div className="claim-bar u-mt8">
            <button type="submit" className="tl-btn primary sm" disabled={busy}>
              Save claim
            </button>
            <span className="tl-sub">Gets the next claim number. Acknowledge in writing within 30 days of receipt; pay, decline or offer within 120 (49 CFR 370.5, 370.9).</span>
          </div>
        </form>
      ) : null}
    </div>
  );
}
