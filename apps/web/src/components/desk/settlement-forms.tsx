"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import React from "react";
import { allowPayWithoutTinAction, discardSettlementAction, finalizeSettlementAction, markSettlementPaidAction, recordLegMilesAction, resolvePayrollStatusAction, saveSettlementAction, startSettlementAction, startSettlementsForAction, voidSettlementAction } from "@/app/(desk)/actions";
import type { Company } from "@/lib/company";
import { shortDate, usd } from "@/lib/desk-format";
import { paidMethodLabel } from "@/lib/pay-method";
import { computeStatement, coversOf, lineKey, type PercentChoices, MAX_ADJUSTMENTS, payNote, periodText, statementFingerprint, totalLabel, validatePeriod, type AdjustmentInput, type AdjustmentLoad, type FuelLine, type PeriodPreset, type SettlementLoad } from "@/lib/settlement";
import { DeductionLedger, FuelLedger, NetPay } from "./statement-fuel";
import { adjustmentText, adjustmentTypesFor } from "@/lib/adjustments";
import type { PayItem } from "@/server/tl/pay-decisions";
import { coverLabel, openSuggestions, typedStart, type CoverKind, type PayItemRate, type Suggestion } from "@/lib/pay-items";
import { AllowWithoutPod } from "./allow-without-pod";
import { NoPayOwed } from "./no-pay-owed";
import { missingRateText, type InterestLine } from "@/lib/escrow-interest";
import { escrowReturnText, leaseEndText, type EscrowReturn } from "@/lib/lease-end";
import { deductionKindLabel, deductionLines, NO_CHOICES, type DeductionChoices, type DeductionOption } from "@/lib/deductions";

import { DateInput } from "./date-input";
import { DocHead } from "./doc-head";
import { DriverPicker } from "./driver-picker";
import { ConfirmDialog, Modal } from "./kit/modal";
import { ReadOnlyGate } from "./kit/read-only";
import { useToast } from "./kit/toast";
import { tried as attempt } from "./kit/tried";
import { DraftNote, useDraft } from "./kit/use-draft";
import { activeTz } from "@/lib/tz";
import { clockName } from "@/lib/tz";

function Fld({ label, error, hint, children }: { label: string; error?: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="tl-field">
      {label}
      {children}
      {error ? (
        <span className="th-err" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="th-hint">{hint}</span>
      ) : null}
    </label>
  );
}

// ── Start a statement ──────────────────────────────────────────────────────────────────────────

/** Pick a driver and a period (or one of the usual ones); the statement opens as a draft with every delivered load in it that is not already paid. */
export function StartStatement({ presets, initial, label = "Start a statement", primary = true }: { presets: PeriodPreset[]; initial?: { driverId?: string; driverName?: string; start?: string; end?: string }; label?: string; primary?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  // The driver and the period are kept until the statement is started.
  const [{ driverId, start, end }, setStatement, draft] = useDraft(`statement-start:${initial?.driverId ?? "any"}`, { driverId: initial?.driverId ?? "", start: initial?.start ?? presets[0]?.start ?? "", end: initial?.end ?? presets[0]?.end ?? "" });
  const setDriverId = (v: string) => setStatement((s) => ({ ...s, driverId: v }));
  const setStart = (v: string) => setStatement((s) => ({ ...s, start: v }));
  const setEnd = (v: string) => setStatement((s) => ({ ...s, end: v }));
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function go() {
    if (busy) return;
    setErrors({});
    setMessage(null);
    const p = validatePeriod(start, end);
    if (!p.ok) {
      setErrors(p.errors);
      return;
    }
    if (driverId === "" || driverId === "?") {
      setErrors({ driverId: "Pick a driver from the list." });
      return;
    }
    setBusy(true);
    try {
      const got = await attempt(() => startSettlementAction({ driverId, start: p.start, end: p.end }));
      if (!got.ok) {
        setMessage(got.message);
        return;
      }
      const out = got.value;
      if (out.ok) {
        draft.saved();
        setOpen(false);
        router.push(`/settlements/${out.id}`);
      } else {
        setErrors(out.errors ?? {});
        setMessage(out.error ?? null);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className={`tl-btn ${primary ? "primary" : "sm"}`}
        onClick={() => {
          setErrors({});
          setMessage(null);
          setOpen(true);
        }}>
        {label}
      </button>
      <Modal
        open={open}
        onClose={() => !busy && setOpen(false)}
        eyebrow="Driver pay"
        title="Start a statement"
        footer={
          <>
            {message ? <span className="tl-note warn u-push" role="alert">{message}</span> : null}
            <button type="button" className="tl-btn" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" form="start-settlement-form" className="tl-btn primary" disabled={busy} aria-busy={busy || undefined}>
              {busy ? "Starting…" : "Start the statement"}
            </button>
          </>
        }>
        <form
          id="start-settlement-form"
          className="dlg-form"
          onSubmit={(e) => {
            e.preventDefault();
            void go();
          }}>
          <p className="tl-note">It lists the loads the driver delivered in the period that are not already paid on another statement. You add hours, deductions and extras before you finalize it. With no loads it can still pay a receipt or a fuel refund, return escrow, or settle a TONU.</p>
          <Fld label="Driver" error={errors.driverId}>
            <DriverPicker
              id={driverId}
              name={initial?.driverName ?? ""}
              includeInactive
              invalid={driverId === "?"}
              onPick={(id) => {
                setDriverId(id);
                setErrors({});
              }}
            />
          </Fld>
          <div className="dlg-row" role="group" aria-label="Usual periods">
            {presets.map((p) => (
              <button
                key={p.key}
                type="button"
                className="tl-btn sm"
                aria-pressed={start === p.start && end === p.end}
                onClick={() => {
                  setStart(p.start);
                  setEnd(p.end);
                  setErrors({});
                }}>
                {p.label}
              </button>
            ))}
          </div>
          <div className="dlg-two">
            <Fld label="First day" error={errors.start} hint={`On your ${clockName()} calendar, delivered on or after.`}>
              <DateInput type="date" value={start} onChange={(e) => setStart(e.target.value)} />
            </Fld>
            <Fld label="Last day" error={errors.end} hint="Delivered on or before.">
              <DateInput type="date" value={end} onChange={(e) => setEnd(e.target.value)} />
            </Fld>
          </div>
        </form>
      </Modal>
    </>
  );
}

/**
 * Settlements plan 5.1 (Q-C: start only): a draft for every driver owed for a period, in one go. The server takes them a hundred at a time, so the dialog keeps asking until it is done and says
 * how far it got. Nothing is finalized: each draft is still opened and finalized by a person. The period is kept until it is used.
 */
export function StartAllStatements({ presets }: { presets: PeriodPreset[] }) {
  const [open, setOpen] = React.useState(false);
  const [{ start, end }, setPeriod, draft] = useDraft("settlement:start-all", { start: presets[0]?.start ?? "", end: presets[0]?.end ?? "" });
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [progress, setProgress] = React.useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = React.useState<{ started: Array<{ id: string; number: string; driverName: string }>; skipped: Array<{ driverName: string; why: string }>; total: number } | null>(null);

  async function go() {
    if (busy) return;
    setErrors({});
    setMessage(null);
    setResult(null);
    const p = validatePeriod(start, end);
    if (!p.ok) {
      setErrors(p.errors);
      return;
    }
    setBusy(true);
    const started: Array<{ id: string; number: string; driverName: string }> = [];
    const skipped: Array<{ driverName: string; why: string }> = [];
    let total = 0;
    try {
      let cursor: number | null = 0;
      while (cursor != null) {
        const at: number = cursor;
        const got = await attempt(() => startSettlementsForAction({ start: p.start, end: p.end, cursor: at }));
        if (!got.ok) {
          setMessage(`${got.message}${started.length > 0 ? ` ${started.length} were started before it stopped; press it again to carry on.` : ""}`);
          break;
        }
        const out = got.value;
        if (!out.ok) {
          setErrors(out.errors ?? {});
          setMessage(out.error ?? null);
          break;
        }
        started.push(...out.started);
        skipped.push(...out.skipped);
        total = out.total;
        cursor = out.next;
        setProgress({ done: cursor ?? total, total });
      }
      if (total > 0 || started.length > 0 || skipped.length > 0) {
        setResult({ started, skipped, total });
        draft.saved();
      } else setMessage(`Nobody delivered a load in ${periodText(p.start, p.end)} that is not already on a statement.`);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  return (
    <>
      <button
        type="button"
        className="tl-btn"
        onClick={() => {
          setErrors({});
          setMessage(null);
          setResult(null);
          setOpen(true);
        }}>
        Start statements for a period
      </button>
      <Modal
        open={open}
        onClose={() => !busy && setOpen(false)}
        eyebrow="Driver pay"
        title="Start statements for a period"
        footer={
          <>
            {message ? <span className="tl-note warn u-push" role="alert">{message}</span> : null}
            <button type="button" className="tl-btn" disabled={busy} onClick={() => setOpen(false)}>
              {result ? "Close" : "Cancel"}
            </button>
            {result ? null : (
              <button type="submit" form="start-all-form" className="tl-btn primary" disabled={busy} aria-busy={busy || undefined}>
                {busy ? (progress ? `Started ${progress.done} of ${progress.total}…` : "Starting…") : "Start the statements"}
              </button>
            )}
          </>
        }>
        {result ? (
          <div className="dlg-form" role="status">
            <p className="tl-note">
              <b>{result.started.length}</b> {result.started.length === 1 ? "statement" : "statements"} started
              {result.skipped.length > 0 ? `, ${result.skipped.length} skipped` : ""}. Each one is a draft: open it, check it and finalize it.
            </p>
            {result.started.length > 0 ? (
              <ul className="st-started">
                {result.started.map((s) => (
                  <li key={s.id}>
                    <Link href={`/settlements/${s.id}`}>{s.number}</Link> · {s.driverName}
                  </li>
                ))}
              </ul>
            ) : null}
            {result.skipped.length > 0 ? (
              <>
                <p className="tl-sub">Skipped</p>
                <ul className="st-started">
                  {result.skipped.map((s, i) => (
                    <li key={`${s.driverName}-${i}`}>
                      <b>{s.driverName}</b>: {s.why}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </div>
        ) : (
          <form
            id="start-all-form"
            className="dlg-form"
            onSubmit={(e) => {
              e.preventDefault();
              void go();
            }}>
            <p className="tl-note">A draft for every driver in your terminals who delivered a load in the period that is on no statement yet. A driver who already has a draft over these dates is skipped. Nothing is finalized: you open, check and finalize each one.</p>
            <div className="dlg-row" role="group" aria-label="Usual periods">
              {presets.map((p) => (
                <button key={p.key} type="button" className="tl-btn sm" aria-pressed={start === p.start && end === p.end} onClick={() => { setPeriod({ start: p.start, end: p.end }); setErrors({}); }}>
                  {p.label}
                </button>
              ))}
            </div>
            <div className="dlg-two">
              <Fld label="First day" error={errors.start} hint={`On your ${clockName()} calendar, delivered on or after.`}>
                <DateInput type="date" value={start} onChange={(e) => setPeriod((s) => ({ ...s, start: e.target.value }))} />
              </Fld>
              <Fld label="Last day" error={errors.end} hint="Delivered on or before.">
                <DateInput type="date" value={end} onChange={(e) => setPeriod((s) => ({ ...s, end: e.target.value }))} />
              </Fld>
            </div>
            <DraftNote draft={draft} what="this period" />
          </form>
        )}
      </Modal>
    </>
  );
}

// ── The draft ──────────────────────────────────────────────────────────────────────────────────

/** What a line with no pay yet is waiting on: an hourly one its hours, a relay leg its miles. */
const needsWhat = (l: { payKind: string }) => (l.payKind === "hourly" ? "needs hours" : "needs miles");

const BROKER: Record<string, string> = { paid: "Customer paid", paid_short: "Customer paid short", invoiced: "Invoice out", not_invoiced: "Not invoiced" };

/** The draft: each load with what it pays, hours for hourly loads, adjustments, and the total as you type, with the same sums the server freezes. */
const NO_PERCENT: PercentChoices = {};

export function SettlementEditor({
  id,
  number,
  driverId = "",
  driverName,
  company,
  periodLabel,
  loads,
  initialHours,
  initialAdjustments,
  fuelOptions = [],
  initialFuel = [],
  deductionOptions = [],
  initialDeductions = NO_CHOICES,
  escrowHeldCents = 0,
  reimbursements = [],
  fuelRefunds = [],
  toDecide = [],
  held: heldLoads = [],
  initialPercent = NO_PERCENT,
  notes = [],
  releaseNote = null,
  suggestions = [],
  payRates = [],
  adjustmentLoads = [],
  interest = { lines: [], missing: [] },
  escrowBack = null,
  canEdit = true,
  who = "Accounting or Admin",
  workerType = "contractor",
  version: savedVersion
}: {
  id: string;
  number: string;
  driverId?: string;
  driverName: string;
  company: Company;
  periodLabel: string;
  loads: SettlementLoad[];
  initialHours: Record<string, string>;
  initialAdjustments: AdjustmentInput[];
  /** The fuel card purchases that could come off this driver's pay, and the ids already picked. */
  fuelOptions?: FuelLine[];
  initialFuel?: string[];
  /** The driver's recurring deductions this statement is offered, the choices made so far, and the escrow held before it (Wave 4 step 3). */
  deductionOptions?: DeductionOption[];
  initialDeductions?: DeductionChoices;
  escrowHeldCents?: number;
  /** Approved receipts this statement pays back (server/tl/receipts.ts). */
  reimbursements?: { receiptId: string; label: string; amount: number }[];
  /** Fuel purchases the card voided after an earlier statement took them off: paid back on this one (settlements plan 1.3). */
  fuelRefunds?: { fuelId: string; label: string; amount: number }[];
  /** Their TONUs, cancelled runs and legs whose pay a person decides (settlements plan 4.2), and the loads a typed line can be tied to (4.1). */
  toDecide?: PayItem[];
  /** Kept off it until their proof of delivery is in (4.6); what each percent line was ticked to cover, the cautions about repeats and claims (4.5), the extras it suggests and the fleet's rates (4.7). */
  held?: SettlementLoad[];
  initialPercent?: PercentChoices;
  notes?: string[];
  releaseNote?: string | null;
  suggestions?: Suggestion[];
  payRates?: PayItemRate[];
  adjustmentLoads?: AdjustmentLoad[];
  /** Interest on the escrow held that this statement pays, and the quarters owed with no rate entered (settlements plan 3.2). */
  interest?: { lines: InterestLine[]; missing: string[] };
  /** The driver is out of service: their escrow goes back, by when (settlements plan 3.3). */
  escrowBack?: EscrowReturn | null;
  canEdit?: boolean;
  who?: string;
  /** W-2 or 1099, as the driver is classified now: a company driver's statement cannot come to nothing or less (settlements plan 2.1). */
  workerType?: "employee" | "contractor";
  /** The draft as the page read it: a save or finalize from an older one is refused, so a colleague's save in between is never written over. */
  version?: string;
}) {
  const router = useRouter();
  // The version this editor is working from: the page's, and then each save's own (a second save before the page refreshes must not look stale).
  const [version, setVersion] = React.useState(savedVersion ?? null);
  React.useEffect(() => setVersion(savedVersion ?? null), [savedVersion]);
  const toast = useToast();
  // The hours and adjustments typed are kept until the draft is saved, finalized or started over.
  const [form, setForm, kept] = useDraft<{ hours: typeof initialHours; rows: AdjustmentInput[]; fuel?: string[]; deductions?: DeductionChoices; percent?: PercentChoices }>(`settlement:${id}`, { hours: initialHours, fuel: initialFuel, deductions: initialDeductions, percent: initialPercent, rows: initialAdjustments.length > 0 ? initialAdjustments : [{ label: "", amount: "", type: "other" }] });
  const { hours, rows } = form;
  // Only purchases that are still on offer count: one picked in a kept draft that has since gone to another statement is left out, as the server leaves it out. So is one an open exception
  // flag holds (Fuel review 1.4): it is shown, and comes off only once the flag is cleared on Fuel.
  const offered = new Set(fuelOptions.filter((f) => !f.held).map((f) => f.id));
  const heldFuel = fuelOptions.filter((f) => f.held).length;
  const pickedFuel = (form.fuel ?? initialFuel).filter((x) => offered.has(x));
  const setFuel = (ids: string[]) => setForm((f) => ({ ...f, fuel: ids }));
  const setHours = (u: React.SetStateAction<typeof initialHours>) => setForm((f) => ({ ...f, hours: typeof u === "function" ? u(f.hours) : u }));
  const setRows = (u: React.SetStateAction<AdjustmentInput[]>) => setForm((f) => ({ ...f, rows: typeof u === "function" ? u(f.rows) : u }));
  const [tried, setTried] = React.useState(false);
  const [busy, setBusy] = React.useState<null | "save" | "finalize" | "discard">(null);
  const [confirm, setConfirm] = React.useState<null | "finalize" | "discard">(null);
  const [message, setMessage] = React.useState<string | null>(null);
  const [serverErrors, setServerErrors] = React.useState<Record<string, string>>({});
  const [confirmNegative, setConfirmNegative] = React.useState(false);
  const [confirmEstimate, setConfirmEstimate] = React.useState(false);

  // What each percent line covers: the driver's agreement unless it is ticked otherwise here (4.7).
  const percent = form.percent ?? initialPercent;
  const tickCover = (l: SettlementLoad, kind: CoverKind, on: boolean) =>
    setForm((f) => {
      const all = { ...(f.percent ?? initialPercent) };
      const now = coversOf(l, all);
      const next = on ? [...now, kind] : now.filter((k) => k !== kind);
      const same = next.length === (l.covers ?? []).length && next.every((k) => (l.covers ?? []).includes(k));
      if (same) delete all[lineKey(l)];
      else all[lineKey(l)] = next;
      return { ...f, percent: all };
    });

  // The miles typed for a relay leg, kept until they are recorded on it. They are the leg's, not the draft's, so they are kept and recorded on their own: saving the draft does not drop them.
  const [{ miles: legMiles }, setLegMiles, keptMiles] = useDraft<{ miles: Record<string, string> }>(`settlement-miles:${id}`, { miles: {} });
  const [legBusy, setLegBusy] = React.useState<string | null>(null);
  const typedMiles = (id: string, recorded: number | null | undefined) => {
    const t = legMiles[id];
    return t != null && t.trim() !== "" && Number(t.replace(/,/g, "")) !== recorded ? t : null;
  };
  const setMiles = (id: string, v: string | null) =>
    setLegMiles((all) => {
      const miles = { ...all.miles };
      if (v == null) delete miles[id];
      else miles[id] = v;
      return { miles };
    });
  async function recordMiles(id: string) {
    if (legBusy != null) return;
    setLegBusy(id);
    setServerErrors((e) => ({ ...e, [`miles.${id}`]: "" }));
    try {
      const got = await attempt(() => recordLegMilesAction(id, legMiles[id] ?? ""));
      const error = !got.ok ? got.message : got.value.ok ? null : (got.value.errors?.miles ?? got.value.error ?? "That could not be recorded.");
      if (error) return setServerErrors((e) => ({ ...e, [`miles.${id}`]: error }));
      setMiles(id, null);
      toast({ text: "Leg miles recorded.", tone: "ok" });
      router.refresh();
    } finally {
      setLegBusy(null);
    }
  }
  const milesField = (id: string, name: string, recorded: number | null | undefined, hint?: number | null) => (
    <span className="st-miles">
      <label>
        <span className="db-sr-only">Miles for {name}</span>
        <input inputMode="decimal" value={legMiles[id] ?? (recorded == null ? "" : String(recorded))} placeholder={hint != null ? `${hint}?` : "miles"} onChange={(e) => setMiles(id, e.target.value)} aria-invalid={errors[`miles.${id}`] ? true : undefined} />
      </label>
      {typedMiles(id, recorded) != null ? (
        <button type="button" className="tl-btn sm" disabled={legBusy != null} aria-busy={legBusy === id || undefined} onClick={() => void recordMiles(id)}>
          {legBusy === id ? "Recording…" : "Record"}
        </button>
      ) : null}
      {errors[`miles.${id}`] ? (
        <span className="th-err" role="alert">
          {errors[`miles.${id}`]}
        </span>
      ) : null}
    </span>
  );

  // The deductions: what is skipped this time (with why) and an escrow release (with why). Worked out by the same function the server finalizes with.
  const choices = form.deductions ?? initialDeductions;
  const setChoices = (u: (c: DeductionChoices) => DeductionChoices) => setForm((f) => ({ ...f, deductions: u(f.deductions ?? initialDeductions) }));
  const ded = deductionLines(deductionOptions, choices, escrowHeldCents);
  const releasing = (choices.release?.amount ?? "").trim() !== "";
  const st = computeStatement({ adjustmentLoads, percent, loads, hours, adjustments: rows, fuel: fuelOptions.filter((f) => pickedFuel.includes(f.id) && !f.held), deductions: [...ded.lines, ...interest.lines], notes: [missingRateText(interest.missing), ...notes, releasing ? releaseNote : null].filter((t): t is string => t != null), deductionErrors: ded.errors, reimbursements, fuelRefunds, workerType });
  const errors: Record<string, string> = { ...(tried ? st.errors : {}), ...serverErrors };
  const unrecorded = loads.filter((l) => l.loadLegId && typedMiles(l.loadLegId, l.legMiles) != null).map((l) => l.loadNumber ?? "a leg");
  const held = [...st.blockers, ...(unrecorded.length > 0 ? [`Record the miles you typed for ${unrecorded.join(", ")}.`] : [])];
  const draft = { hours, adjustments: rows, fuel: pickedFuel, deductions: choices, percent, version };
  const extras = openSuggestions(suggestions, loads.map((l) => ({ loadId: l.loadId, hourly: l.payKind === "hourly", covers: l.payKind === "percent" ? coversOf(l, percent) : [] })), rows);
  const addRow = (row: AdjustmentInput) => setRows((all) => [...all.filter((r) => r.label.trim() !== "" || r.amount.trim() !== ""), row]);
  // A copy kept from before someone else saved this draft (plan 1.5): the lines they saved that are not in it are named, so saving never drops them unseen, and can be added back.
  const same = (a: AdjustmentInput, b: AdjustmentInput) => a.label.trim() === b.label.trim() && a.amount.trim() === b.amount.trim() && (a.type ?? "") === (b.type ?? "") && (a.loadId ?? "") === (b.loadId ?? "");
  const savedOnly = canEdit && kept.kept ? initialAdjustments.filter((a) => (a.label.trim() !== "" || a.amount.trim() !== "") && !rows.some((r) => same(r, a))) : [];
  const amountText = (raw: string) => {
    const n = Number(raw.replace(/[$,\s]/g, ""));
    return Number.isFinite(n) && raw.trim() !== "" ? usd(n, 2) : raw;
  };
  const setRow = (i: number, patch: Partial<AdjustmentInput>) => setRows((r) => r.map((x, k) => (k === i ? { ...x, ...patch } : x)));

  async function save(then?: () => void) {
    if (busy != null) return;
    setTried(true);
    if (Object.keys(st.errors).length > 0) return setMessage("Fix what is marked, then save.");
    setBusy("save");
    try {
      const got = await attempt(() => saveSettlementAction(id, draft));
      if (!got.ok) return setMessage(got.message);
      const out = got.value;
      if (out.ok) {
        if (out.version) setVersion(out.version);
        setServerErrors({});
        setMessage(null);
        kept.saved();
        toast({ text: "Draft saved.", tone: "ok" });
        then?.();
        router.refresh();
      } else {
        setServerErrors(out.errors ?? {});
        setMessage(out.error ?? "Fix what is marked, then save.");
      }
    } finally {
      setBusy(null);
    }
  }

  async function finalize() {
    if (busy != null) return;
    setTried(true);
    setConfirm(null);
    setBusy("finalize");
    try {
      const got = await attempt(() => finalizeSettlementAction(id, draft, { total: st.total, lines: statementFingerprint(st) }, st.needsConfirm && confirmNegative, st.needsEstimateOk && confirmEstimate));
      if (!got.ok) return setMessage(got.message);
      const out = got.value;
      if (out.ok) {
        kept.saved();
        keptMiles.saved();
        toast({ text: `${number} finalized for ${usd(st.total, 2)}.`, tone: "ok" });
        router.refresh();
      } else {
        setServerErrors(out.errors ?? {});
        setMessage(out.error ?? "That could not be finalized.");
      }
    } finally {
      setBusy(null);
    }
  }

  /** Settlements plan 7.2: thrown away only with why, kept in the audit trail; the typed reason is kept until it goes through. */
  async function discard(reason: string): Promise<boolean> {
    if (busy != null) return false;
    // The dialog closes at once, as before; the reason stays kept (useDraft) until the discard goes through, so a second try starts from it.
    setConfirm(null);
    setBusy("discard");
    try {
      const got = await attempt(() => discardSettlementAction(id, reason));
      if (!got.ok) {
        setMessage(got.message);
        return false;
      }
      const out = got.value;
      if (out.ok) {
        toast({ text: `Draft ${number} discarded.`, tone: "ok" });
        router.push("/settlements");
        return true;
      }
      setMessage(out.error ?? "That could not be discarded.");
      return false;
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <div className="no-print">
        <ReadOnlyGate allowed={canEdit} who={who} what="this draft statement" banner>
          {canEdit ? <DraftNote draft={kept} what="this statement" /> : null}
          {savedOnly.length > 0 ? (
            <p className="tl-note dn-note" role="status">
              {`Saved on ${number} and not in your copy: ${savedOnly.map((a) => `${a.label || "a line"} ${amountText(a.amount)}`).join("; ")}. Saving replaces ${savedOnly.length === 1 ? "it" : "them"} with what is below. `}
              <button type="button" className="tl-btn ghost sm" onClick={() => setRows((all) => [...all.filter((x) => x.label.trim() !== "" || x.amount.trim() !== ""), ...savedOnly])}>
                Add {savedOnly.length === 1 ? "it" : "them"} back
              </button>
            </p>
          ) : null}
          <section className="tl-card">
            <h2>{`Loads · ${loads.length}`}</h2>
            {loads.length === 0 ? (
              <p className="tl-note">No delivered loads in this period are left to pay. Anything delivered later goes on the next statement.</p>
            ) : (
              <table className="tl-table" aria-label="Statement lines">
                <thead>
                  <tr>
                    <th>Load</th>
                    <th>Delivered</th>
                    <th>How it is worked out</th>
                    <th>{loads.some((l) => l.loadLegId) ? "Hours or miles" : "Hours"}</th>
                    <th className="num">Pay</th>
                  </tr>
                </thead>
                <tbody>
                  {st.lines.map((l, i) => {
                    const src = loads[i]!;
                    const key = lineKey(l);
                    const err = errors[`hours.${key}`];
                    return (
                      <tr key={key}>
                        <td>
                          <Link href={`/loads/${l.loadId}`}>{l.loadNumber ?? "—"}</Link>
                          <div className="tl-sub">{l.lane}</div>
                        </td>
                        <td>
                          {l.deliveredAt ? shortDate(new Date(l.deliveredAt)) : "—"}
                          <div className={`tl-sub${l.brokerStatus === "paid_short" ? " tone-neg" : ""}`}>{BROKER[l.brokerStatus]}</div>
                        </td>
                        <td>
                          {l.basis}
                          {l.milesGap ? <div className="tl-sub">{l.milesGap}</div> : null}
                          {l.estimated ? <div className="tl-sub">Estimated hours, not entered</div> : null}
                          {src.noPod ? <div className="tl-sub tone-neg">{src.podAllowed ? "No proof of delivery, allowed" : "No proof of delivery"}</div> : null}
                          {src.payKind === "percent" && (src.charges ?? []).length > 0 ? (
                            <span className="st-covers" role="group" aria-label={`Billed charges the percent covers on ${l.loadNumber ?? "this load"}`}>
                              {src.charges!.map((c) => (
                                <label key={c.kind}>
                                  <input type="checkbox" checked={coversOf(src, percent).includes(c.kind)} onChange={(e) => tickCover(src, c.kind, e.target.checked)} /> {coverLabel(c.kind)} {usd(c.amount, 2)}
                                </label>
                              ))}
                            </span>
                          ) : null}
                        </td>
                        <td style={{ width: src.loadLegId ? 170 : 130 }}>
                          {l.payKind === "hourly" ? (
                            <label>
                              <span className="db-sr-only">Hours for {l.loadNumber}</span>
                              <input inputMode="decimal" value={hours[key] ?? ""} placeholder={src.assignedHours != null ? String(src.assignedHours) : "hours"} onChange={(e) => setHours((h) => ({ ...h, [key]: e.target.value }))} aria-invalid={err ? true : undefined} style={{ width: 100 }} />
                              {err ? (
                                <span className="th-err" role="alert">
                                  {err}
                                </span>
                              ) : null}
                            </label>
                          ) : src.loadLegId && (l.payKind === "cpm" || l.payKind === "percent") ? (
                            milesField(src.loadLegId, `${l.loadNumber ?? "this load"}, ${src.legLabel ?? "this leg"}`, src.legMiles, src.legMilesHint)
                          ) : (
                            <span className="dim">—</span>
                          )}
                        </td>
                        <td className="num">{l.amount == null ? <span className="dim">{needsWhat(l)}</span> : usd(l.amount, 2)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>

          {heldLoads.length > 0 ? (
            <section className="tl-card">
              <h2>{`Held for a proof of delivery · ${heldLoads.length}`}</h2>
              <p className="tl-note st-ded-note">Delivered with none, so not paid yet. Adding the proof of delivery to the load puts it on this statement; so does an override, with why.</p>
              <table className="tl-table" aria-label="Loads held for a proof of delivery">
                <thead>
                  <tr>
                    <th scope="col">Load</th>
                    <th scope="col">Delivered</th>
                    <th scope="col" />
                  </tr>
                </thead>
                <tbody>
                  {heldLoads.map((l) => (
                    <tr key={lineKey(l)}>
                      <td>
                        <Link href={`/loads/${l.loadId}`}>{l.loadNumber ?? "—"}</Link>
                        <div className="tl-sub">{`${l.origin ?? "—"} → ${l.destination ?? "—"}`}</div>
                      </td>
                      <td>{l.deliveredAt ? shortDate(new Date(l.deliveredAt)) : "—"}</td>
                      <td className="num">{canEdit ? <AllowWithoutPod settlementId={id} loadId={l.loadId} loadNumber={l.loadNumber} number={number} /> : null}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ) : null}

          {toDecide.length > 0 ? (
            <section className="tl-card">
              <h2>{`To decide · ${toDecide.length}`}</h2>
              <p className="tl-note st-ded-note">Runs of {driverName}&apos;s that nothing pays by itself. Pay one here, or say no driver pay is owed and why; either clears it.</p>
              <table className="tl-table" aria-label="Pay to decide">
                <thead>
                  <tr>
                    <th scope="col">Load</th>
                    <th scope="col">When</th>
                    <th scope="col">What happened</th>
                    <th scope="col" />
                  </tr>
                </thead>
                <tbody>
                  {toDecide.map((i) => (
                    <tr key={i.loadId}>
                      <td>
                        <Link href={`/loads/${i.loadId}`}>{i.loadNumber ?? "—"}</Link>
                        <div className="tl-sub">{i.lane}</div>
                      </td>
                      <td>{shortDate(new Date(i.at))}</td>
                      <td>
                        {i.what === "tonu" ? "The load became a TONU" : i.what === "cancelled" ? "Cancelled after they took it" : "A leg they drove"}
                        {i.legs.map((l) => (
                          <div key={l.id} className="tl-sub">
                            {l.label}: {l.why === "decide" ? "the load never finished" : l.why === "needs_rate" ? "no rate for it" : milesField(l.id, `${i.loadNumber ?? "this load"}, ${l.label}`, null)}
                          </div>
                        ))}
                      </td>
                      <td className="num">
                        {rows.some((r) => r.loadId === i.loadId) ? (
                          <span className="tl-sub">On this statement</span>
                        ) : canEdit ? (
                          <span className="rc-act">
                            <button type="button" className="tl-btn sm" onClick={() => addRow({ label: "", amount: "", type: i.what === "tonu" ? "tonu" : "other", loadId: i.loadId })}>
                              Pay it
                            </button>{" "}
                            <NoPayOwed driverId={driverId} loadId={i.loadId} loadNumber={i.loadNumber} driverName={driverName} />
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ) : null}

          <section className="tl-card">
            <h2>Adjustments</h2>
            <p className="tl-note u-mb10">For anything that is not a load: say what it is, and the load it belongs to when there is one. What comes off is a negative amount, for example -100.</p>
            {reimbursements.length > 0 ? (
              <ul className="st-back" aria-label="Receipts paid back on this statement">
                {reimbursements.map((r) => (
                  <li key={r.receiptId}>
                    <span>{r.label}</span> <b>{usd(r.amount, 2)}</b>
                  </li>
                ))}
              </ul>
            ) : null}
            {fuelRefunds.length > 0 ? (
              <ul className="st-back" aria-label="Fuel card refunds paid back on this statement">
                {fuelRefunds.map((f) => (
                  <li key={f.fuelId}>
                    <span>{f.label}</span> <b>{usd(f.amount, 2)}</b>
                  </li>
                ))}
              </ul>
            ) : null}
            {extras.length > 0 ? (
              <ul className="st-back" aria-label="Suggested extras">
                {extras.map((s) => (
                  <li key={s.key}>
                    <span>
                      {s.loadNumber ?? "A load"}: suggest {s.text}
                    </span>{" "}
                    {canEdit ? (
                      <button type="button" className="tl-btn sm" disabled={rows.length >= MAX_ADJUSTMENTS} onClick={() => addRow({ label: s.note, amount: s.amount.toFixed(2), type: s.type, loadId: s.loadId })}>
                        Add
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {rows.map((r, i) => (
              <div key={i} className="dlg-two" style={{ alignItems: "end", marginBottom: 8, gridTemplateColumns: "150px minmax(120px,190px) 1fr 130px auto" }}>
                <Fld label="Type" error={errors[`adj${i}.type`]}>
                  <select value={r.type ?? ""} onChange={(e) => setRow(i, { type: e.target.value || undefined, ...(r.amount.trim() === "" ? { amount: typedStart(e.target.value, payRates) ?? "" } : {}) })}>
                    {r.type ? null : <option value="">Not set</option>}
                    {adjustmentTypesFor(workerType).map((t) => (
                      <option key={t.key} value={t.key}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </Fld>
                <Fld label="Load" error={errors[`adj${i}.load`]}>
                  <select value={r.loadId ?? ""} onChange={(e) => setRow(i, { loadId: e.target.value || undefined })}>
                    <option value="">None</option>
                    {r.loadId && !adjustmentLoads.some((l) => l.loadId === r.loadId) ? <option value={r.loadId}>No longer offered</option> : null}
                    {adjustmentLoads.map((l) => (
                      <option key={l.loadId} value={l.loadId}>
                        {l.loadNumber ?? "A load"} ({l.what})
                      </option>
                    ))}
                  </select>
                </Fld>
                <Fld label={i === 0 ? (r.type && r.type !== "other" ? "Note (optional)" : "What for") : `${r.type && r.type !== "other" ? "Note, optional" : "What for"} (line ${i + 1})`} error={errors[`adj${i}.label`]}>
                  <input value={r.label} onChange={(e) => setRow(i, { label: e.target.value })} placeholder="Advance" autoComplete="off" />
                </Fld>
                <Fld label="Amount ($)" error={errors[`adj${i}.amount`]}>
                  <input value={r.amount} onChange={(e) => setRow(i, { amount: e.target.value })} inputMode="decimal" placeholder="-100.00" autoComplete="off" />
                </Fld>
                <button type="button" className="tl-btn sm" aria-label={`Remove line ${i + 1}`} onClick={() => setRows((all) => (all.length === 1 ? [{ label: "", amount: "", type: "other" }] : all.filter((_, k) => k !== i)))}>
                  Remove
                </button>
              </div>
            ))}
            {errors.adjustments ? <p className="th-err" role="alert">{errors.adjustments}</p> : null}
            <button type="button" className="tl-btn sm" disabled={rows.length >= MAX_ADJUSTMENTS} onClick={() => setRows((r) => [...r, { label: "", amount: "", type: "other" }])}>
              Add a line
            </button>
          </section>

          {fuelOptions.length > 0 ? (
            <section className="tl-card">
              <h2>Fuel card purchases</h2>
              <p className="tl-note" style={{ marginBottom: 10, maxWidth: "72ch" }}>
                Bought in this period on {driverName}&apos;s truck or on a load they ran, and not yet deducted on another statement. Tick the ones that come off their pay. Nothing is deducted until you finalize.
              </p>
              <table className="tl-table" aria-label="Fuel card purchases that could be deducted">
                <thead>
                  <tr>
                    <th scope="col" style={{ width: 28 }} />
                    <th scope="col">Date</th>
                    <th scope="col">Where</th>
                    <th scope="col">Load</th>
                    <th scope="col" className="num">Gallons</th>
                    <th scope="col" className="num">Charged</th>
                  </tr>
                </thead>
                <tbody>
                  {fuelOptions.map((f) => {
                    const on = pickedFuel.includes(f.id);
                    return (
                      <tr key={f.id} aria-selected={on || undefined} className={f.held ? "dim" : undefined}>
                        <td>
                          <input type="checkbox" checked={on} disabled={!!f.held} aria-label={f.canada ? `Held: the ${f.location ?? "fuel"} purchase of ${f.on} was bought in Canada` : f.held ? `Held: the ${f.location ?? "fuel"} purchase of ${f.on} has an open flag` : `Deduct the ${f.location ?? "fuel"} purchase of ${f.on}`} onChange={(e) => setFuel(e.target.checked ? [...pickedFuel, f.id] : pickedFuel.filter((x) => x !== f.id))} />
                        </td>
                        <td>{f.on}</td>
                        <td>
                          {f.location ?? "—"}
                          {f.note ? <span className="sub tone-warn">{f.note}</span> : null}
                          {f.held ? (
                            <span className="sub">
                              <span className="t-st" data-tone="warn">
                                Held: {f.held}
                              </span>{" "}
                              {f.canada ? (
                                <>Not converted from litres and Canadian dollars: add it as an adjustment in US dollars if it comes off.</>
                              ) : (
                                <>
                                  <Link href="/fuel?flagged=1">Clear it on Fuel</Link> to deduct it.
                                </>
                              )}
                            </span>
                          ) : null}
                        </td>
                        <td>{f.loadNumber ?? "—"}</td>
                        <td className="num">{f.gallons == null ? "—" : f.gallons.toLocaleString("en-US", { maximumFractionDigits: 1 })}</td>
                        <td className="num">
                          {usd(f.amount, 2)}
                          {f.canada ? <span className="sub">as written</span> : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="dlg-row u-mt10">
                <button type="button" className="tl-btn sm" onClick={() => setFuel(fuelOptions.filter((f) => !f.held).map((f) => f.id))} disabled={pickedFuel.length === offered.size}>
                  Deduct all
                </button>
                <button type="button" className="tl-btn sm" onClick={() => setFuel([])} disabled={pickedFuel.length === 0}>
                  Deduct none
                </button>
                <span className="tl-sub" style={{ marginLeft: "auto" }}>
                  {pickedFuel.length} of {offered.size} picked{heldFuel > 0 ? ` · ${heldFuel} held by a flag` : ""} · {usd(st.fuelTotal, 2)} comes off
                </span>
              </div>
            </section>
          ) : null}

          {deductionOptions.length > 0 || escrowHeldCents > 0 || interest.lines.length > 0 ? (
            <section className="tl-card">
              <h2>Deductions, escrow and advances</h2>
              <p className="tl-note st-ded-note">
                {driverName}&apos;s recurring deductions and advance repayments, proposed for this statement. Skip one this time with a reason. Escrow is {driverName}&apos;s money held for them: {usd(escrowHeldCents / 100, 2)} held before this statement.
              </p>
              {deductionOptions.length > 0 ? (
                <table className="tl-table" aria-label="Recurring deductions on this statement">
                  <thead>
                    <tr>
                      <th scope="col">Deduction</th>
                      <th scope="col">So far</th>
                      <th scope="col" className="num">This statement</th>
                      <th scope="col">Skip this time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {deductionOptions.map((o) => {
                      const skipped = choices.skips[o.deductionId] != null;
                      const err = errors[`skip.${o.deductionId}`];
                      // A carried shortfall takes only what this statement covers, so the figure is the line's, not the rule's.
                      const takes = o.capToPay ? -(st.deductions.find((d) => d.advanceId === o.deductionId)?.amount ?? 0) : o.proposedCents / 100;
                      return (
                        <tr key={o.deductionId}>
                          <td>
                            {o.label}
                            <div className="tl-sub">
                              {o.capToPay ? o.note : `${o.source === "advance" ? "Advance" : deductionKindLabel(o.kind)} · ${usd(o.perStatementCents / 100, 2)} a statement`}
                              {o.source === "rule" && o.goalCents != null ? ` · ${o.kind === "escrow" ? "goal" : "cap"} ${usd(o.goalCents / 100, 2)}` : ""}
                            </div>
                            {o.note && !o.capToPay ? <div className="tl-sub">{o.note}</div> : null}
                          </td>
                          <td>{`${usd(o.soFarCents / 100, 2)} ${o.source === "advance" ? "owed" : o.kind === "escrow" ? "held" : "taken"}`}</td>
                          <td className="num">{skipped || takes === 0 ? <span className="dim">—</span> : usd(-takes, 2)}</td>
                          <td>
                            {o.proposedCents > 0 ? (
                              <>
                                <label className="st-ded-skip">
                                  <input type="checkbox" checked={skipped} onChange={(e) => setChoices((c) => { const skips = { ...c.skips }; if (e.target.checked) skips[o.deductionId] = ""; else delete skips[o.deductionId]; return { ...c, skips }; })} /> Skip
                                </label>
                                {skipped ? (
                                  <Fld label="Why" error={err}>
                                    <input value={choices.skips[o.deductionId] ?? ""} onChange={(e) => setChoices((c) => ({ ...c, skips: { ...c.skips, [o.deductionId]: e.target.value } }))} placeholder="Short week" autoComplete="off" />
                                  </Fld>
                                ) : null}
                              </>
                            ) : (
                              <span className="dim">Nothing to take</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : null}
              {interest.lines.length > 0 ? (
                <ul className="st-back" aria-label="Escrow interest paid on this statement">
                  {interest.lines.map((l) => (
                    <li key={l.label}>
                      <span>
                        {l.label}: {l.basis}
                      </span>{" "}
                      <b>{usd(l.amount, 2)}</b>
                    </li>
                  ))}
                </ul>
              ) : null}
              {escrowHeldCents > 0 && escrowBack ? (
                <p className={`tl-note${escrowBack.state === "ok" ? "" : " warn"} st-ded-note`}>
                  {`${usd(escrowHeldCents / 100, 2)} of escrow ${escrowReturnText(escrowBack)}. `}
                  {canEdit ? (
                    <button type="button" className="tl-btn sm" onClick={() => setChoices((c) => ({ ...c, release: { amount: (escrowHeldCents / 100).toFixed(2), reason: escrowBack.endedOn ? leaseEndText(escrowBack.endedOn) : "Lease ended" } }))}>
                      Release all escrow
                    </button>
                  ) : null}
                </p>
              ) : null}
              {escrowHeldCents > 0 ? (
                <div className="dlg-two st-ded-release">
                  <Fld label="Release escrow ($)" error={errors["release.amount"]} hint={`Up to ${usd(escrowHeldCents / 100, 2)}. Paid back as a line on this statement.`}>
                    <input value={choices.release?.amount ?? ""} onChange={(e) => setChoices((c) => ({ ...c, release: { amount: e.target.value, reason: c.release?.reason ?? "" } }))} inputMode="decimal" placeholder="0.00" autoComplete="off" />
                  </Fld>
                  <Fld label="Why it is released" error={errors["release.reason"]}>
                    <input value={choices.release?.reason ?? ""} onChange={(e) => setChoices((c) => ({ ...c, release: { amount: c.release?.amount ?? "", reason: e.target.value } }))} placeholder="Lease ended, truck returned" autoComplete="off" />
                  </Fld>
                </div>
              ) : null}
            </section>
          ) : null}

          <section className="tl-card">
            <h2>Statement</h2>
            <dl className="rc-facts">
              <div>
                <dt>Pay for loads</dt>
                <dd>{usd(st.loadsTotal, 2)}</dd>
              </div>
              {st.fuel.length > 0 ? (
                <div>
                  <dt>Fuel card</dt>
                  <dd>{usd(-st.fuelTotal, 2)}</dd>
                </div>
              ) : null}
              <div>
                <dt>Adjustments</dt>
                <dd>{usd(st.adjustmentsTotal, 2)}</dd>
              </div>
              {st.deductions.length > 0 ? (
                <div>
                  <dt>Deductions, escrow and advances</dt>
                  <dd>{usd(st.deductionsTotal, 2)}</dd>
                </div>
              ) : null}
              <div>
                <dt>
                  <b>{st.fuel.length > 0 || st.deductions.length > 0 ? `Net pay to ${driverName}` : `Total to ${driverName}`}</b>
                </dt>
                <dd>
                  <b>{usd(st.total, 2)}</b>
                </dd>
              </div>
            </dl>
            {tried || held.length > 0 ? held.map((b) => <p key={b} className="tl-note warn" role="status">{b}</p>) : null}
            {st.cautions.map((c) => (
              <p key={c} className="tl-note">{c}</p>
            ))}
            <p className="tl-note">{payNote(st)} Taxes and payroll withholding are not worked out here.</p>
            {message ? <p className="tl-note warn" role="alert">{message}</p> : null}
            {canEdit ? (
              <div className="dlg-row u-mt12">
                <button type="button" className="tl-btn" disabled={busy != null} aria-busy={busy === "save" || undefined} onClick={() => void save()}>
                  {busy === "save" ? "Saving…" : "Save draft"}
                </button>
                <button type="button" className="tl-btn primary" disabled={busy != null || held.length > 0} aria-busy={busy === "finalize" || undefined} onClick={() => setConfirm("finalize")}>
                  {busy === "finalize" ? "Finalizing…" : "Finalize statement"}
                </button>
                <button type="button" className="tl-btn" disabled={busy != null} aria-busy={busy === "discard" || undefined} onClick={() => setConfirm("discard")} style={{ marginLeft: "auto" }}>
                  {busy === "discard" ? "Discarding…" : "Discard draft"}
                </button>
              </div>
            ) : null}
          </section>
        </ReadOnlyGate>

        <ConfirmDialog open={confirm === "finalize"} onClose={() => busy == null && setConfirm(null)} onConfirm={() => void finalize()} confirmDisabled={(st.needsConfirm && !confirmNegative) || (st.needsEstimateOk && !confirmEstimate)} eyebrow="Finalize" title={`Finalize ${number} for ${usd(st.total, 2)}?`} confirmLabel="Finalize">
          {st.needsConfirm ? (
            <label className="st-ded-confirm">
              <input type="checkbox" checked={confirmNegative} onChange={(e) => setConfirmNegative(e.target.checked)} /> This statement comes to {usd(st.total, 2)}, below zero. I confirm {driverName} ends up owing it, carried forward to their next statements.
            </label>
          ) : null}
          {st.needsEstimateOk ? (
            <label className="st-ded-confirm">
              <input type="checkbox" checked={confirmEstimate} onChange={(e) => setConfirmEstimate(e.target.checked)} /> Some hours here are the assignment&apos;s estimate, not entered ({st.lines.filter((l) => l.estimated).map((l) => `${l.loadNumber ?? "a load"} ${l.hours} h`).join(", ")}). I confirm they are right.
            </label>
          ) : null}
          <p className="tl-note">
            {driverName}: {loads.length} {loads.length === 1 ? "load" : "loads"}
            {st.adjustments.length > 0 ? ` and ${st.adjustments.length} ${st.adjustments.length === 1 ? "adjustment" : "adjustments"}` : ""}. The lines and the total are frozen, and these loads cannot go on another statement. If it is wrong later, an admin can void it with a reason before it is paid.
          </p>
        </ConfirmDialog>
        <ConfirmDialog open={confirm === "discard"} onClose={() => busy == null && setConfirm(null)} onConfirm={(reason) => discard(reason)} eyebrow="Discard" title={`Discard draft ${number}?`} confirmLabel="Discard draft" destructive askReason draftKey={`settlement-discard:${id}`}>
          <p className="tl-note">The draft and what you typed on it are removed. The loads are not changed.</p>
        </ConfirmDialog>
      </div>

      <article className="rp print-only">
        <DocHead kicker="Pay statement" number={number} company={company} heroLabel={totalLabel(st)} hero={usd(st.total, 2)} sub={`${driverName} · ${periodLabel}`} stamp={{ text: "Draft", tone: "plain" }} />
        <table style={{ marginTop: 14 }} aria-label="Draft statement details">
          <tbody>
            <tr>
              <th>Paid to</th>
              <td><b>{driverName}</b></td>
              <th>Period</th>
              <td>{periodLabel}</td>
              <th>Status</th>
              <td>Draft (not yet finalized)</td>
            </tr>
          </tbody>
        </table>
        <h2>Loads</h2>
        {st.lines.length === 0 ? (
          <p>No loads on this statement.</p>
        ) : (
          <table aria-label="Draft loads paid">
            <thead>
              <tr>
                <th>Load</th>
                <th>Delivered</th>
                <th>How it was worked out</th>
                <th className="num">Pay</th>
              </tr>
            </thead>
            <tbody>
              {st.lines.map((l) => (
                <tr key={lineKey(l)}>
                  <td>
                    {l.loadNumber ?? "—"}
                    <div className="rp-meta">{l.lane}</div>
                  </td>
                  <td>{l.deliveredAt ? shortDate(l.deliveredAt) : "—"}</td>
                  <td>
                    {l.basis}
                    {l.milesGap ? <div className="rp-meta">{l.milesGap}</div> : null}
                  </td>
                  <td className="num">{l.amount == null ? needsWhat(l) : usd(l.amount, 2)}</td>
                </tr>
              ))}
              <tr>
                <td colSpan={3}><b>Pay for loads</b></td>
                <td className="num"><b>{usd(st.loadsTotal, 2)}</b></td>
              </tr>
            </tbody>
          </table>
        )}
        {st.adjustments.length > 0 ? (
          <>
            <h2>Adjustments</h2>
            <table aria-label="Draft adjustments">
              <tbody>
                {st.adjustments.map((a, i) => (
                  <tr key={i}>
                    <td>{adjustmentText(a)}</td>
                    <td className={`num ${a.amount < 0 ? "rp-bad" : ""}`}>{usd(a.amount, 2)}</td>
                  </tr>
                ))}
                <tr>
                  <td><b>Adjustments</b></td>
                  <td className="num"><b>{usd(st.adjustmentsTotal, 2)}</b></td>
                </tr>
              </tbody>
            </table>
          </>
        ) : null}
        <FuelLedger fuel={st.fuel} total={st.fuelTotal} />
        <DeductionLedger deductions={st.deductions} total={st.deductionsTotal} />
        <NetPay driverName={driverName} loadsTotal={st.loadsTotal} fuelTotal={st.fuelTotal} adjustmentsTotal={st.adjustmentsTotal} deductionsTotal={st.deductionsTotal} total={st.total} hasFuel={st.fuel.length > 0} hasDeductions={st.deductions.length > 0} />
        <p className="rp-foot">Draft. {payNote(st)} Not yet finalized.</p>
      </article>
    </>
  );
}

// ── Mark paid (outside payroll) ────────────────────────────────────────────────────────────────

const PAID_METHODS = [
  { key: "check", label: "Check" },
  { key: "transfer", label: "Bank transfer / ACH / Zelle" },
  { key: "cash", label: "Cash" },
  { key: "other", label: "Other" },
  { key: "payroll_outside", label: "Through our payroll (outside the desk)" }
] as const;

/** A company driver's (W-2) statement is recorded paid only as paid through the fleet's own payroll run, with its reference (rule E); the server refuses anything else. */
export function MarkSettlementPaid({ id, number, driverName, total, workerType = "contractor" }: { id: string; number: string; driverName: string; total: number; workerType?: "employee" | "contractor" }) {
  const employee = workerType === "employee";
  const methods = employee ? PAID_METHODS.filter((m) => m.key === "payroll_outside") : PAID_METHODS;
  const router = useRouter();
  const toast = useToast();
  const today = () => new Date().toLocaleDateString("en-CA", { timeZone: activeTz() });
  const [open, setOpen] = React.useState(false);
  // Kept until the payout is recorded.
  const [payout, setPayout, draft] = useDraft(`settlement-paid:${id}`, { paidOn: today(), method: employee ? "payroll_outside" : "check", reference: "" });
  const { paidOn, reference } = payout;
  // An employee's statement has one way; a kept draft from before cannot pick another.
  const method = employee ? "payroll_outside" : payout.method;
  const setPaidOn = (v: string) => setPayout((p) => ({ ...p, paidOn: v }));
  const setMethod = (v: string) => setPayout((p) => ({ ...p, method: v }));
  const setReference = (v: string) => setPayout((p) => ({ ...p, reference: v }));
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function submit() {
    if (busy) return;
    setErrors({});
    setMessage(null);
    setBusy(true);
    try {
      const got = await attempt(() => markSettlementPaidAction(id, paidOn, method, reference.trim() === "" ? undefined : reference));
      if (!got.ok) {
        setMessage(got.message);
        return;
      }
      const out = got.value;
      if (out.ok) {
        draft.saved();
        setOpen(false);
        toast({ text: method === "payroll_outside" ? `${number} marked paid through your payroll.` : `${number} marked paid by ${paidMethodLabel(method).toLowerCase()}.`, tone: "ok" });
        router.refresh();
      } else {
        setErrors(out.errors ?? {});
        setMessage(out.error ?? "That could not be recorded.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="tl-btn"
        onClick={() => {
          setErrors({});
          setMessage(null);
          setOpen(true);
        }}>
        Mark paid
      </button>
      <Modal
        open={open}
        onClose={() => !busy && setOpen(false)}
        eyebrow={number}
        title={`Mark ${number} paid?`}
        footer={
          <>
            {message ? <span className="tl-note warn u-push" role="alert">{message}</span> : null}
            <button type="button" className="tl-btn" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" form="mark-settlement-paid-form" className="tl-btn primary" disabled={busy} aria-busy={busy || undefined}>
              {busy ? "Saving…" : "Record payout"}
            </button>
          </>
        }>
        <form
          id="mark-settlement-paid-form"
          className="dlg-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}>
          <p className="tl-note">
            {employee ? (
              <>
                {driverName} is a company driver (W-2), so their pay goes only through payroll. Record that <b>{usd(total, 2)}</b> was paid in your own payroll run, with its reference. Once marked paid, this statement cannot be sent to payroll or voided.
              </>
            ) : (
              <>
                Record that {driverName} was paid <b>{usd(total, 2)}</b> outside the desk (a check, a transfer, cash, or your own payroll run). Once marked paid, this statement cannot be sent to payroll or voided.
              </>
            )}
          </p>
          <div className="dlg-two">
            <Fld label="Paid on" error={errors.paidOn}>
              <DateInput type="date" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
            </Fld>
            <Fld label="Payment method" error={errors.method}>
              <select value={method} onChange={(e) => setMethod(e.target.value)} disabled={employee}>
                {methods.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                  </option>
                ))}
              </select>
            </Fld>
          </div>
          {/* Settlements plan 5.4: every way of paying keeps its reference, so a check number or a transfer trace is on the statement, not in a side sheet. */}
          <Fld label={method === "payroll_outside" ? "Payroll run or check number" : method === "check" ? "Check number (optional)" : method === "transfer" ? "Transfer reference (optional)" : "Reference (optional)"} error={errors.reference}>
            <input value={reference} onChange={(e) => setReference(e.target.value)} autoComplete="off" maxLength={80} />
          </Fld>
        </form>
      </Modal>
    </>
  );
}

// ── Pay with no TIN on file (Payroll plan Phase 3, Q7) ─────────────────────────────────────────

/** An admin allows paying this one statement although the contractor has no TIN on file at the 1099 threshold. Backup withholding applies; the reason is audited. */
export function AllowWithoutTin({ id, number }: { id: string; number: string }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [reason, setReason, draft] = useDraft(`tin-override:${id}`, "");
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function submit() {
    if (busy) return;
    setMessage(null);
    setBusy(true);
    try {
      const got = await attempt(() => allowPayWithoutTinAction(id, reason));
      if (!got.ok) return setMessage(got.message);
      if (!got.value.ok) return setMessage(got.value.error);
      draft.saved();
      setOpen(false);
      toast({ text: `${number} can be paid; backup withholding applies.`, tone: "ok" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className="tl-btn" onClick={() => { setMessage(null); setOpen(true); }}>
        Pay anyway
      </button>
      <Modal
        open={open}
        onClose={() => !busy && setOpen(false)}
        eyebrow={number}
        title="Pay with no TIN on file?"
        footer={
          <>
            {message ? <span className="tl-note warn dlg-foot-msg" role="alert">{message}</span> : null}
            <button type="button" className="tl-btn" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" form="allow-without-tin-form" className="tl-btn primary" disabled={busy} aria-busy={busy || undefined}>
              {busy ? "Saving…" : "Allow this statement"}
            </button>
          </>
        }>
        <form id="allow-without-tin-form" className="dlg-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <p className="tl-note">
            24% backup withholding applies to pay sent without a TIN once a contractor reaches the 1099 threshold. If you pay directly, set it aside; payroll withholds it on its own runs. Collecting a W-9 is the better fix.
          </p>
          <Fld label="Why it is paid anyway">
            <input value={reason} onChange={(e) => setReason(e.target.value)} autoComplete="off" maxLength={300} />
          </Fld>
        </form>
      </Modal>
    </>
  );
}

// ── Void ───────────────────────────────────────────────────────────────────────────────────────

/** `carried`: it was settled below zero and its shortfall carried forward, which the void takes back with it. */
export function VoidStatement({ id, number, carried = false }: { id: string; number: string; carried?: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);

  async function run(reason: string): Promise<boolean> {
    if (busy) return false;
    setMessage(null);
    setBusy(true);
    try {
      const got = await attempt(() => voidSettlementAction(id, reason));
      if (!got.ok) {
        setMessage(got.message);
        return false;
      }
      const out = got.value;
      if (out.ok) {
        setOpen(false);
        toast({ text: `${number} voided. Its loads can be paid on another statement.`, tone: "ok" });
        router.refresh();
        return true;
      }
      setMessage(out.error ?? "That could not be voided.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="tl-btn danger"
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={() => {
          setMessage(null);
          setOpen(true);
        }}>
        {busy ? "Voiding…" : "Void statement"}
      </button>
      <ConfirmDialog open={open} onClose={() => !busy && setOpen(false)} onConfirm={(reason) => run(reason)} eyebrow="Void" title={`Void ${number}?`} confirmLabel={busy ? "Voiding…" : "Void it"} destructive askReason draftKey={`settlement-void:${id}`}>
        <p className="tl-note">It stays on record as void, with your reason. Its loads are released, so they can go on a new statement. Use it for a statement that was wrong and has not been paid.{carried ? " The shortfall it carried forward is taken back too." : ""}</p>
        {message ? <p className="tl-note warn" role="alert">{message}</p> : null}
      </ConfirmDialog>
    </>
  );
}

// ── Payroll status (admin escape hatch) ────────────────────────────────────────────────────────

export function PayrollStatusModal({
  id,
  number,
  driverName,
  state,
  reference
}: {
  id: string;
  number: string;
  driverName: string;
  state: "unconfirmed" | "sent";
  reference: string | null;
}) {
  const router = useRouter();
  const toast = useToast();
  const today = () => new Date().toLocaleDateString("en-CA", { timeZone: activeTz() });
  const [open, setOpen] = React.useState(false);
  const [form, setForm, draft] = useDraft(`payroll-status:${id}`, {
    resolution: (state === "unconfirmed" ? "released" : "cancelled") as "released" | "cleared" | "cancelled",
    reference: reference ?? "",
    paidOn: today(),
    reason: ""
  });
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);

  async function submit() {
    if (busy) return;
    setMessage(null);
    setBusy(true);
    try {
      const got = await attempt(() =>
        resolvePayrollStatusAction(id, {
          resolution: form.resolution,
          reference: form.reference,
          paidOn: form.paidOn,
          reason: form.reason
        })
      );
      if (!got.ok) {
        setMessage(got.message);
        return;
      }
      const out = got.value;
      if (out.ok) {
        draft.saved();
        setOpen(false);
        toast({ text: `${number} payroll status updated.`, tone: "ok" });
        router.refresh();
      } else {
        setMessage(out.error);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="tl-btn"
        onClick={() => {
          setMessage(null);
          setOpen(true);
        }}>
        Payroll status
      </button>
      <Modal
        open={open}
        onClose={() => !busy && setOpen(false)}
        eyebrow={number}
        title={`Resolve payroll status for ${number}`}
        footer={
          <>
            <button type="button" className="tl-btn" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" form="payroll-status-form" className="tl-btn primary" disabled={busy} aria-busy={busy || undefined}>
              {busy ? "Saving…" : "Save status"}
            </button>
          </>
        }>
        <form
          id="payroll-status-form"
          className="dlg-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}>
          <p className="tl-note">
            {state === "unconfirmed"
              ? `${driverName}'s statement was sent to payroll without a clear answer. Confirm what happened inside Gusto before releasing or marking it paid.`
              : `${driverName}'s statement is marked With payroll${reference ? ` (${reference})` : ""}. Only change this if you confirmed the outcome inside Gusto.`}
          </p>
          <Fld label="What happened at payroll?">
            <select
              value={form.resolution}
              onChange={(e) => setForm((p) => ({ ...p, resolution: e.target.value as "released" | "cleared" | "cancelled" }))}>
              <option value="released">Not sent — release back to Ready</option>
              <option value="cancelled">Cancelled at payroll — release back to Ready</option>
              <option value="cleared">Already paid by payroll — record clearing date</option>
            </select>
          </Fld>
          {form.resolution === "cleared" ? (
            <div className="dlg-two">
              <Fld label="Paid by payroll on">
                <DateInput type="date" value={form.paidOn} onChange={(e) => setForm((p) => ({ ...p, paidOn: e.target.value }))} />
              </Fld>
              <Fld label="Run reference (optional)">
                <input
                  type="text"
                  value={form.reference}
                  onChange={(e) => setForm((p) => ({ ...p, reference: e.target.value }))}
                  placeholder="e.g. GUS-12345"
                />
              </Fld>
            </div>
          ) : null}
          <Fld label="Reason (required for audit log)">
            <input
              type="text"
              value={form.reason}
              onChange={(e) => setForm((p) => ({ ...p, reason: e.target.value }))}
              placeholder="e.g. Verified in Gusto dashboard that batch did not run"
            />
          </Fld>
          {message ? (
            <p className="tl-note warn" role="alert">
              {message}
            </p>
          ) : null}
        </form>
      </Modal>
    </>
  );
}
