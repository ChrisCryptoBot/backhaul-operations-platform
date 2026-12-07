"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { connectPartnerAction, disconnectPartnerAction, factorInvoiceAction, factoringChargebackAction, factoringUpdateAction, importFuelAction, saveFuelCardAction, markPaidBatchAction, sendToPayrollAction, syncEldAction, vetCarrierAction } from "@/app/(desk)/actions";
import { usd } from "@/lib/desk-format";
import { PROVIDERS } from "@/truelane/partners/contract";
import { Modal } from "./kit/modal";
import { DateInput } from "./date-input";
import { ReadOnlyBanner } from "./kit/read-only";
import { useToast } from "./kit/toast";
import { useDraft } from "./kit/use-draft";
import { tried } from "./kit/tried";

/**
 * The seams where a partner company plugs into the desk. Each is a real control that is DISABLED WITH ITS REASON while the company is not connected (no keys on the server, or
 * not connected for this fleet), so a dispatcher sees what will become possible and why it is not yet, rather than a button that fails. Nothing here knows a company's name or
 * call: it asks the server, which does.
 */
const NAMES: Record<string, string> = { triumphpay: "TriumphPay", motive: "Motive", samsara: "Samsara", atob: "AtoB", wex: "WEX" };

/** A button that, when it cannot be used, says why beside it unless `hideReason` moves the note elsewhere. */
export function ReasonButton({ label, busyLabel, reason, busy, onClick, primary, small, hideReason }: { label: string; busyLabel?: string; reason: string | null; busy?: boolean; onClick: () => void; primary?: boolean; small?: boolean; hideReason?: boolean }) {
  return (
    <span className="rb" title={reason ?? undefined}>
      <button type="button" className={`tl-btn${primary ? " primary" : ""}${small ? " sm" : ""}`} disabled={!!reason || busy} aria-busy={busy || undefined} onClick={onClick} title={reason ?? undefined}>
        {busy ? (busyLabel ?? "Working…") : label}
      </button>
      {reason && !hideReason ? <span className="tl-sub">{reason}</span> : null}
    </span>
  );
}

// ── Factoring ──────────────────────────────────────────────────────────────────────────────────

export type FactorInfo = {
  loadId: string;
  status: string;
  statusLabel: string;
  referenceId: string | null;
  manifest: Array<{ kind: string; label: string; required: boolean; present: boolean }>;
  missingOptional: number;
  blocked: string | null;
  paid?: boolean;
  canAct?: boolean;
  who?: string;
  /** How many loads the invoice carries; more than one says so, because the factor takes them as one invoice. */
  loadCount?: number;
  /** Loads whose only proof of delivery is the driver's phone photo (a link, not a kept file). */
  podPhotoOnly?: number;
  /** What the factor advanced, charged and holds on this invoice, or what the fleet's terms say it should (docs/MONEY_PLAN.md, Wave 2). */
  money?: { advance: number | null; fee: number | null; reserveHeld: number | null; reserveReleased: number | null; chargeback: number | null; expected: { advance: number; reserveHeld: number; fee: number; reserveReleasable: number; netToCarrier: number } | null } | null;
  /** The packet (the invoice, rate confirmations and proofs of delivery as one PDF) and the schedule of accounts, for a batch factor. */
  packetHref?: string;
  scheduleHref?: string;
};

/** The factor charged the invoice back: the advance is owed back and the invoice is the fleet's to collect again. */
function ChargebackButton({ loadId, advance }: { loadId: string; advance: number }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [f, setF, kept] = useDraft<{ reason: string }>(`factor-chargeback:${loadId}`, { reason: "" });
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  async function go() {
    setMessage(null);
    if (f.reason.trim().length < 3) return setMessage("Say why the factor charged it back.");
    setBusy(true);
    const got = await tried(() => factoringChargebackAction(loadId, f.reason));
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    if (got.value.ok) {
      kept.saved();
      setOpen(false);
      toast({ text: `Charged back: ${usd(got.value.amount, 2)} is owed to the factor.`, tone: "bad" });
      router.refresh();
    } else setMessage(got.value.error);
  }
  return (
    <>
      <button type="button" className="tl-btn sm" onClick={() => { setMessage(null); setOpen(true); }}>
        The factor charged it back
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        eyebrow="Factoring"
        title="Record a chargeback?"
        footer={
          <>
            {message ? <span className="tl-note warn dlg-foot-msg" role="alert">{message}</span> : null}
            <button type="button" className="tl-btn" onClick={() => setOpen(false)}>
              Back
            </button>
            <button type="button" className="tl-btn primary" disabled={busy} onClick={() => void go()}>
              Record the chargeback
            </button>
          </>
        }>
        <form className="dlg-form" onSubmit={(e) => { e.preventDefault(); if (!busy) void go(); }}>
          <p className="tl-note dlg-lead">The customer did not pay, so the factor takes its {usd(advance, 2)} advance back and releases no reserve. The invoice goes back to you to collect, and can be sent to a factor again.</p>
          <label className="tl-field">
            Why
            <input value={f.reason} onChange={(e) => setF({ reason: e.target.value })} maxLength={200} autoComplete="off" />
          </label>
        </form>
      </Modal>
    </>
  );
}

/** The factoring box on an invoice: where it stands with the factor, what the packet holds, and "Send to the factor" (the optional items go missing only by "Send anyway"). */
export function FactorPanel({ info }: { info: FactorInfo }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = React.useState(false);
  const [anyway, setAnyway] = React.useState(false);
  const [error, setError] = React.useState("");
  const needsAnyway = info.missingOptional > 0;
  const canAct = info.canAct !== false;

  const run = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const got = await tried(() => factorInvoiceAction(info.loadId, anyway));
      if (!got.ok) {
        setError(got.message);
        return;
      }
      const out = got.value;
      if (!out.ok) {
        setError(out.error);
        return;
      }
      setError("");
      toast({ text: `Sent to the factor (reference ${out.referenceId}).`, tone: "ok" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  const step = async (nextStatus: string, done: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const got = await tried(() => factoringUpdateAction(info.loadId, nextStatus));
      if (!got.ok) {
        setError(got.message);
        return;
      }
      const out = got.value;
      if (!out.ok) {
        setError(out.error ?? "That did not go through.");
        return;
      }
      setError("");
      toast({ text: done, tone: "ok" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="tl-card no-print" aria-label="Factoring" style={{ marginBottom: 16 }}>
      <h2>Factoring</h2>
      <p style={{ margin: "0 0 10px" }}>
        <span className={`tl-chip ${info.status === "none" ? "muted" : info.status === "rejected" ? "bad" : info.status === "funded" || info.status === "paid" ? "ok" : "info"}`}>{info.statusLabel}</span>
        {info.referenceId ? <span className="tl-sub" style={{ marginLeft: 8 }}>Reference {info.referenceId}</span> : null}
      </p>
      {info.loadCount && info.loadCount > 1 ? <p className="tl-sub">This invoice carries {info.loadCount} loads. The factor takes it as one invoice, so every load needs its rate confirmation and proof of delivery on file.</p> : null}
      {info.podPhotoOnly ? (
        <p className="tl-note warn">
          {info.podPhotoOnly === 1 ? "One load's" : `${info.podPhotoOnly} loads'`} only proof of delivery is the driver&apos;s phone photo, which is a link and not a kept file. Save it on the load as a proof of delivery to put it in the packet.
        </p>
      ) : null}
      <ul className="tl-sub" style={{ margin: "0 0 10px", paddingLeft: 18 }} aria-label="The packet">
        {info.manifest.map((m) => (
          <li key={m.kind}>
            {m.present ? "✓" : "–"} {m.label}
            {m.required ? " (required)" : m.present ? "" : " (optional, not on file)"}
          </li>
        ))}
      </ul>
      {info.packetHref || info.scheduleHref ? (
        <p className="tl-form-row">
          {info.packetHref ? <a className="tl-btn sm" href={info.packetHref} target="_blank" rel="noopener">Download the packet (PDF)</a> : null}
          {info.scheduleHref ? <a className="tl-btn sm ghost" href={info.scheduleHref}>Schedule of accounts (CSV)</a> : null}
        </p>
      ) : null}
      {info.money && (info.money.advance != null || info.money.chargeback != null || info.money.expected) ? (
        <dl className="tl-kv fp-money" aria-label="What the factor pays">
          {info.money.advance != null ? (
            <>
              <div><dt>Advanced</dt><dd>{usd(info.money.advance, 2)}</dd></div>
              <div><dt>Held in reserve</dt><dd>{usd(info.money.reserveHeld ?? 0, 2)}</dd></div>
              <div><dt>Fee</dt><dd>{usd(info.money.fee ?? 0, 2)}</dd></div>
              {info.money.reserveReleased != null ? <div><dt>Reserve released</dt><dd>{usd(info.money.reserveReleased, 2)}</dd></div> : null}
            </>
          ) : info.money.expected ? (
            <>
              <div><dt>Expected advance</dt><dd>{usd(info.money.expected.advance, 2)}</dd></div>
              <div><dt>Reserve</dt><dd>{usd(info.money.expected.reserveHeld, 2)}</dd></div>
              <div><dt>Fee</dt><dd>{usd(info.money.expected.fee, 2)}</dd></div>
              <div><dt>You end up with</dt><dd>{usd(info.money.expected.netToCarrier, 2)}</dd></div>
            </>
          ) : null}
          {info.money.chargeback != null ? <div><dt>Charged back</dt><dd className="tone-neg">{usd(info.money.chargeback, 2)}</dd></div> : null}
        </dl>
      ) : null}
      {!canAct ? (
        <p className="tl-note u-m0" role="note">
          {info.who ?? "Accounting or Admin"} can send this invoice to the factor or update its status.
        </p>
      ) : info.paid ? null : (
        <>
          <div className="tl-form-row" style={{ alignItems: "flex-start" }}>
            <ReasonButton label="Send to the factor" busyLabel="Sending…" reason={info.blocked} busy={busy} onClick={() => void run()} primary />
            {needsAnyway && !info.blocked ? (
              <label className="dlg-check">
                <input type="checkbox" checked={anyway} onChange={(e) => setAnyway(e.target.checked)} /> Send anyway, without the items not on file
              </label>
            ) : null}
          </div>
          {info.status === "funded" && info.money?.advance ? (
            <div className="tl-form-row">
              <ChargebackButton loadId={info.loadId} advance={info.money.advance} />
            </div>
          ) : null}
          {NEXT_STEPS[info.status] ? (
            <div className="tl-form-row" style={{ marginTop: 10, alignItems: "center" }}>
              <span className="tl-sub">The factor&apos;s answer, until it is reported automatically:</span>
              {NEXT_STEPS[info.status]!.map((n) => (
                <button key={n.status} type="button" className="tl-btn sm" disabled={busy} aria-busy={busy || undefined} onClick={() => void step(n.status, n.done)}>
                  {n.label}
                </button>
              ))}
            </div>
          ) : null}
        </>
      )}
      {error ? (
        <p className="tl-note warn u-mt8" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/** The steps the desk can record by hand, from each status. Mirrors FACTORING_NEXT on the server, which is what decides. */
const NEXT_STEPS: Record<string, Array<{ status: string; label: string; done: string }> | undefined> = {
  requested: [{ status: "funded", label: "Mark funded", done: "Marked funded." }, { status: "rejected", label: "Mark rejected", done: "Marked rejected." }],
  submitted: [{ status: "funded", label: "Mark funded", done: "Marked funded." }, { status: "rejected", label: "Mark rejected", done: "Marked rejected." }],
  funded: [{ status: "paid", label: "Mark paid by the customer", done: "Marked paid by the customer." }]
};

// ── Hours of service ───────────────────────────────────────────────────────────────────────────

export function SyncEldButton({ reason, hideReason, small }: { reason: string | null; hideReason?: boolean; small?: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  return (
    <ReasonButton
      label="Sync hours from the ELD"
      busyLabel="Syncing…"
      reason={reason}
      hideReason={hideReason}
      small={small}
      busy={pending}
      onClick={() =>
        start(async () => {
          const got = await tried(() => syncEldAction());
          if (!got.ok) {
            toast({ text: got.message, tone: "bad" });
            return;
          }
          const out = got.value;
          toast({ text: out.ok ? `Hours read for ${out.synced} ${out.synced === 1 ? "tractor" : "tractors"}.` : out.error, tone: out.ok ? "ok" : "bad" });
          if (out.ok) router.refresh();
        })
      }
    />
  );
}

// ── Carrier vetting ────────────────────────────────────────────────────────────────────────────

export function VetButton({ driverId, reason }: { driverId: string; reason: string | null }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  return (
    <ReasonButton
      small
      label="Check insurance"
      busyLabel="Checking…"
      reason={reason}
      busy={pending}
      onClick={() =>
        start(async () => {
          const got = await tried(() => vetCarrierAction(driverId));
          if (!got.ok) {
            toast({ text: got.message, tone: "bad" });
            return;
          }
          const out = got.value;
          toast({ text: out.ok ? "Carrier checked." : out.error, tone: out.ok ? "ok" : "bad" });
          if (out.ok) router.refresh();
        })
      }
    />
  );
}

// ── Payroll ────────────────────────────────────────────────────────────────────────────────────

/** Checkboxes for the ready statements and one button to send the ticked ones. */
export function PayrollSend({ readyIds, reason, canAct = true, who, today }: { readyIds: string[]; reason: string | null; canAct?: boolean; who?: string; today: string }) {
  const toast = useToast();
  // No refresh after an action here: each action revalidates /payroll and its answer carries the new page; a refresh on top races it (the page streams behind
  // loading.tsx) and the answer is dropped, leaving the old rows on screen.
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  // Kept across leaving the page and coming back (Payroll plan Phase 4, P-28), pruned to what can still be ticked: the ready ones, and any shown with a box here.
  const [kept, setKept, draft] = useDraft<string[]>("payroll:ticked", []);
  const [onPage, setOnPage] = React.useState<string[]>([]);
  const ticked = React.useMemo(() => {
    const can = new Set([...readyIds, ...onPage]);
    return kept.filter((id) => can.has(id));
  }, [kept, readyIds, onPage]);
  const offPage = ticked.filter((id) => !onPage.includes(id)).length;
  const [paying, setPaying] = React.useState(false);
  // The check date a send carries (Payroll plan Phase 5), kept until it is sent.
  const [sending, setSending] = React.useState(false);
  const [checkDate, setCheckDate, checkDraft] = useDraft<string>("payroll:check-date", today);

  // Which boxes this page shows, read after each render and stored only when it changed (a new array every time would render again, forever).
  React.useEffect(() => {
    const ids = Array.from(document.querySelectorAll<HTMLInputElement>("input[data-payroll]")).map((b) => b.value);
    setOnPage((prev) => (prev.length === ids.length && prev.every((id, i) => id === ids[i]) ? prev : ids));
  });
  // The boxes follow the kept ticks (no state set here), and a box changed by hand changes only its own id.
  React.useEffect(() => {
    const set = new Set(ticked);
    document.querySelectorAll<HTMLInputElement>("input[data-payroll]").forEach((b) => (b.checked = set.has(b.value)));
  }, [ticked, onPage]);
  React.useEffect(() => {
    const box = (e: Event) => {
      const t = e.target as HTMLInputElement;
      if (!t.matches?.("input[data-payroll]")) return;
      setKept((prev) => (t.checked ? [...prev.filter((id) => id !== t.value), t.value] : prev.filter((id) => id !== t.value)));
    };
    document.addEventListener("change", box);
    return () => document.removeEventListener("change", box);
  }, [setKept]);
  const pagePick = () => setKept((prev) => [...new Set([...prev, ...onPage.filter((id) => readyIds.includes(id))])]);
  const allPick = () => setKept((prev) => [...new Set([...prev, ...readyIds])]);
  const clear = () => {
    setKept([]);
    draft.saved();
  };

  if (!canAct) return <ReadOnlyBanner who={who ?? "Accounting or Admin"} what="payroll" />;

  /** True when payroll took at least one statement (the dialog then closes); false keeps it open with the reason. */
  async function send(): Promise<boolean> {
    if (busy || ticked.length === 0) return false;
    setBusy(true);
    try {
      const got = await tried(() => sendToPayrollAction(ticked, checkDate));
      if (!got.ok) {
        setError(got.message);
        return false;
      }
      const out = got.value;
      if (!out.ok) {
        setError(out.error);
        return false;
      }
      setError(out.refusedNote ?? "");
      toast({
        text: out.refusedNote
          ? `${out.sent} ${out.sent === 1 ? "statement" : "statements"} sent (reference ${out.reference}). ${out.refusedNote}`
          : `${out.sent} ${out.sent === 1 ? "statement" : "statements"} sent (reference ${out.reference}).`,
        tone: out.refusedNote ? "plain" : "ok"
      });
      clear();
      return true;
    } finally {
      setBusy(false);
    }
  }

  const n = ticked.length;
  return (
    <div className="t-bar">
      <ReasonButton hideReason label={`Send ${n > 0 ? n : ""} to payroll`.replace("  ", " ")} busyLabel="Sending…" reason={reason ?? (n === 0 ? "Tick the statements to send." : null)} busy={busy} primary onClick={() => setSending(true)} />
      {n > 0 ? (
        <a className="tl-btn" href={`/export/payroll-import?ids=${ticked.join(",")}`} download>
          Download for payroll
        </a>
      ) : (
        <button type="button" className="tl-btn" disabled title="Tick the statements to download.">
          Download for payroll
        </button>
      )}
      <button type="button" className="tl-btn" disabled={busy || n === 0} onClick={() => setPaying(true)} title={n === 0 ? "Tick the statements you paid." : undefined}>
        Mark {n > 0 ? `${n} ` : ""}paid
      </button>
      <button type="button" className="tl-btn ghost sm" onClick={pagePick} disabled={busy || !onPage.some((id) => readyIds.includes(id))}>
        Tick page
      </button>
      <button type="button" className="tl-btn ghost sm" onClick={allPick} disabled={busy || readyIds.length === 0}>
        Tick all ready ({readyIds.length}
        {readyIds.length >= 200 ? ", first 200" : ""})
      </button>
      <button type="button" className="tl-btn ghost sm" onClick={clear} disabled={busy || n === 0}>
        Clear
      </button>
      {n > 0 ? (
        <span className="tl-note" data-ticked>
          {n} ticked{offPage > 0 ? `, ${offPage} on other pages` : ""}
        </span>
      ) : reason ? (
        <span className="tl-note">{reason}</span>
      ) : (
        <span className="tl-note">Tick the statements to send, download or mark paid.</span>
      )}
      {error && !sending ? (
        <p className="tl-note warn" role="alert">
          {error}
        </p>
      ) : null}
      <Modal
        open={sending}
        onClose={() => !busy && setSending(false)}
        eyebrow="Payroll"
        title={`Send ${n} ${n === 1 ? "statement" : "statements"} to payroll?`}
        footer={
          <>
            {error ? <span className="tl-note warn dlg-foot-msg" role="alert">{error}</span> : null}
            <button type="button" className="tl-btn" disabled={busy} onClick={() => setSending(false)}>
              Cancel
            </button>
            <button type="submit" form="payroll-send-form" className="tl-btn primary" disabled={busy} aria-busy={busy || undefined}>
              {busy ? "Sending…" : "Send"}
            </button>
          </>
        }>
        <form
          id="payroll-send-form"
          className="dlg-form"
          onSubmit={(e) => {
            e.preventDefault();
            void send().then((sent) => {
              if (!sent) return;
              setSending(false);
              checkDraft.saved();
            });
          }}>
          <p className="tl-note">Each statement goes once, under its driver&apos;s payroll id. Company drivers (W-2) go through your payroll&apos;s own run instead: download them for payroll.</p>
          <label className="tl-field">
            Check date
            <DateInput type="date" value={checkDate} onChange={(e) => setCheckDate(e.target.value)} />
            <span className="th-hint">The day the drivers are paid: today, or up to a month ahead.</span>
          </label>
        </form>
      </Modal>
      <BatchPaid
        open={paying}
        ids={ticked}
        today={today}
        onClose={() => setPaying(false)}
        onDone={(paid) => {
          setPaying(false);
          clear();
          toast({ text: `${paid} ${paid === 1 ? "statement" : "statements"} marked paid.`, tone: "ok" });
        }}
      />
    </div>
  );
}

const BATCH_METHODS = [
  { key: "payroll_outside", label: "Through our payroll (outside the desk)" },
  { key: "transfer", label: "Bank transfer / ACH" },
  { key: "check", label: "Check" },
  { key: "cash", label: "Cash" },
  { key: "other", label: "Other" }
] as const;

/** Mark the ticked statements paid in one go (Payroll plan Phase 4): one day, one method, one reference. The server checks each statement and marks all or none. */
function BatchPaid({ open, ids, today, onClose, onDone }: { open: boolean; ids: string[]; today: string; onClose: () => void; onDone: (paid: number) => void }) {
  const [form, setForm, draft] = useDraft("payroll:batch-paid", { paidOn: today, method: "payroll_outside", reference: "" });
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  async function submit() {
    if (busy) return;
    setErrors({});
    setMessage(null);
    setBusy(true);
    try {
      const got = await tried(() => markPaidBatchAction(ids, form.paidOn, form.method, form.reference));
      if (!got.ok) return setMessage(got.message);
      if (!got.value.ok) {
        setErrors(got.value.errors ?? {});
        return setMessage(got.value.error ?? "That could not be recorded.");
      }
      draft.saved();
      onDone(got.value.paid);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      open={open}
      onClose={() => !busy && onClose()}
      eyebrow="Payroll"
      title={`Mark ${ids.length} ${ids.length === 1 ? "statement" : "statements"} paid?`}
      footer={
        <>
          {message ? <span className="tl-note warn dlg-foot-msg" role="alert">{message}</span> : null}
          <button type="button" className="tl-btn" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form="batch-paid-form" className="tl-btn primary" disabled={busy} aria-busy={busy || undefined}>
            {busy ? "Saving…" : "Record payout"}
          </button>
        </>
      }>
      <form id="batch-paid-form" className="dlg-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <p className="tl-note">Record the run you paid outside the desk. Every statement is checked first; if one cannot be marked, none are. Company drivers (W-2) can only be marked paid through your payroll.</p>
        <div className="dlg-two">
          <label className="tl-field">
            Paid on
            <DateInput type="date" value={form.paidOn} onChange={(e) => setForm((f) => ({ ...f, paidOn: e.target.value }))} />
            {errors.paidOn ? <span className="th-hint warn">{errors.paidOn}</span> : null}
          </label>
          <label className="tl-field">
            Payment method
            <select value={form.method} onChange={(e) => setForm((f) => ({ ...f, method: e.target.value }))}>
              {BATCH_METHODS.map((m) => (
                <option key={m.key} value={m.key}>
                  {m.label}
                </option>
              ))}
            </select>
            {errors.method ? <span className="th-hint warn">{errors.method}</span> : null}
          </label>
        </div>
        <label className="tl-field">
          {form.method === "payroll_outside" ? "Payroll run or check number" : "Reference (optional)"}
          <input value={form.reference} onChange={(e) => setForm((f) => ({ ...f, reference: e.target.value }))} autoComplete="off" maxLength={80} />
          {errors.reference ? <span className="th-hint warn">{errors.reference}</span> : null}
        </label>
      </form>
    </Modal>
  );
}

// ── Fuel cards ─────────────────────────────────────────────────────────────────────────────────

/** Which fuel card and account a truck buys fuel on. */
export function FuelCardForm({ vehicleId, provider, accountId }: { vehicleId: string; provider: string | null; accountId: string | null }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  // What is typed is kept until the card is saved.
  const [{ p, a }, setCard, draft] = useDraft(`fuel-card:${vehicleId}`, { p: provider ?? "", a: accountId ?? "" });
  const setP = (v: string) => setCard((c) => ({ ...c, p: v }));
  const setA = (v: string) => setCard((c) => ({ ...c, a: v }));
  const [error, setError] = React.useState("");
  return (
    <form
      className="tl-form-row"
      style={{ alignItems: "flex-end" }}
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const got = await tried(() => saveFuelCardAction(vehicleId, p, a));
          if (!got.ok) {
            setError(got.message);
            return;
          }
          const out = got.value;
          if (!out.ok) {
            setError(out.error);
            return;
          }
          setError("");
          draft.saved();
          toast({ text: out.changed ? "Fuel card saved." : "Nothing changed.", tone: "ok" });
          router.refresh();
        });
      }}>
      <label className="tl-field" style={{ minWidth: 160 }}>
        Card
        <select value={p} onChange={(e) => setP(e.target.value)}>
          <option value="">No card</option>
          {PROVIDERS.fuel_card.map((x) => (
            <option key={x} value={x}>
              {NAMES[x] ?? x}
            </option>
          ))}
        </select>
      </label>
      <label className="tl-field" style={{ minWidth: 200 }}>
        Account on the card
        <input value={a} onChange={(e) => setA(e.target.value)} autoComplete="off" maxLength={60} />
      </label>
      <button type="submit" className="tl-btn sm" disabled={pending} aria-busy={pending || undefined}>
        {pending ? "Saving…" : "Save card"}
      </button>
      {error ? (
        <p className="tl-note warn" role="alert" style={{ flexBasis: "100%" }}>
          {error}
        </p>
      ) : null}
    </form>
  );
}

/**
 * "Import from fuel card" beside a trip's fuel box. It READS the card's purchases for the trip and fills the box only when the box is empty: a number typed by hand is never
 * overwritten (the card's total is shown beside it instead, for the dispatcher to take or not).
 */
export function FuelImport({ loadId, current, onFill }: { loadId: string; current: string; onFill: (amount: string) => void }) {
  const [state, setState] = React.useState<{ busy: boolean; note: string | null; bad: boolean; reason: string | null }>({ busy: false, note: null, bad: false, reason: null });
  const typed = current.trim() !== "";
  return (
    <span style={{ display: "inline-flex", flexDirection: "column", gap: 4, marginTop: 4 }}>
      <button
        type="button"
        className="tl-btn ghost sm"
        disabled={state.busy}
        onClick={async () => {
          setState({ busy: true, note: null, bad: false, reason: null });
          const got = await tried(() => importFuelAction(loadId));
          if (!got.ok) {
            setState({ busy: false, note: got.message, bad: true, reason: null });
            return;
          }
          const out = got.value;
          if (!out.ok) {
            setState({ busy: false, note: out.error, bad: true, reason: null });
            return;
          }
          if (!typed) onFill(String(out.amount));
          const canada = out.canada > 0 ? ` ${out.canada} bought in Canada ${out.canada === 1 ? "is" : "are"} left out: not converted from litres and Canadian dollars.` : "";
          setState({ busy: false, bad: false, reason: null, note: (typed ? `The card shows ${usd(out.amount, 2)} for ${out.purchases} ${out.purchases === 1 ? "purchase" : "purchases"}. Your number stays.` : `Filled from ${out.purchases} ${out.purchases === 1 ? "purchase" : "purchases"} on the card.`) + canada });
        }}>
        {state.busy ? "Reading the card…" : "Import from fuel card"}
      </button>
      {state.note ? <span className={`tl-sub${state.bad ? " neg" : ""}`} role={state.bad ? "alert" : "status"}>{state.note}</span> : null}
    </span>
  );
}
