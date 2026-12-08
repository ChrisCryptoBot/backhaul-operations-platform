"use client";

import { useRouter } from "next/navigation";
import { TruckPicker } from "./truck-picker";
import React from "react";
import { acceptMeasuredMilesAction, completeTripAction, correctTripAction, invoiceLoadAction, paidAction, paySupplementalAction, saveExpensesAction, saveLoadDetailsAction, startTripAction } from "@/app/(desk)/actions";
import { miles, shortDate, usd } from "@/lib/desk-format";
import { POD_REQUIRED_BLOCKER, termsLabel, typedPayment, validateInvoice, type InvoiceContext, type InvoiceForm } from "@/lib/invoicing";
import { readWhole } from "@/lib/numbers";
import { dueAt } from "@/lib/overdue";
import { isStopChangeReason, PACKING_GROUPS, REEFER_MODES, STOP_CHANGE_FEE_LABEL, STOP_CHANGE_REASONS, validateLoadEdit, type DealValues, type EditStopValues, type LoadEditValues, type StopChangeReason } from "@/lib/load-edit";
import { EXPENSE_ITEMS, validateComplete, validateCorrection, validateExpenses, validateStart, type CompleteValues, type CorrectValues, type ExpenseValues, type StartValues } from "@/lib/trip";
import { parseCentralLocal, toCentralLocal } from "@/lib/zoned";
import { TRAILER_TYPES } from "@/truelane/constants/trailerData";
import { AddressInput } from "./address-input";
import { PAID_METHODS } from "@/lib/pay-method";
import { SHORT_CODES, SHORT_CODE_LABEL, type ShortCode } from "@/lib/invoice-records";
import { AuthorityStatus, useAuthorityLookup } from "./customer-authority";
import { CUSTOMER_KINDS, type CustomerKind } from "@/lib/customer";
import { Modal } from "./kit/modal";
import { FuelImport } from "./partner-actions";
import { useToast } from "./kit/toast";
import { DraftNote, useDraft } from "./kit/use-draft";
import { tried } from "./kit/tried";
import { DateInput } from "./date-input";
import { activeTz, clockName, zoneAbbr } from "@/lib/tz";

type Errors = Record<string, string>;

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


/**
 * The rest of what a trip cost and drove, shared by the delivery and the expenses dialogs: the itemised costs (their total is kept with "other"), the insurance rider, a note on why the
 * money is what it is, the miles actually driven (the quoted miles are kept beside them), and whether a load covers the way home.
 */
function TripExtras<T extends ExpenseValues>({ v, set, errors, tonu }: { v: T; set: (patch: Partial<ExpenseValues>) => void; errors: Errors; tonu?: boolean }) {
  const items = v.items ?? {};
  const miles = v.miles ?? { pickup: "", loaded: "", home: "" };
  return (
    <>
      <details className="dlg-more" open={EXPENSE_ITEMS.some((i) => (items[i.key] ?? "") !== "")}>
        <summary>Itemised costs: lumper, scale, parking, lodging, wash, maintenance, permits, supplies</summary>
        <div className="rc-grid">
          {EXPENSE_ITEMS.map((i) => (
            <Fld key={i.key} label={`${i.label} ($)`} error={errors[`item.${i.key}`]}>
              <input inputMode="decimal" value={items[i.key] ?? ""} onChange={(e) => set({ items: { ...items, [i.key]: e.target.value } })} />
            </Fld>
          ))}
        </div>
      </details>
      <div className="rc-grid">
        <Fld label="Insurance rider ($)" error={errors.rider} hint="A rider bought for this load. Blank keeps what it has.">
          <input inputMode="decimal" value={v.rider ?? ""} onChange={(e) => set({ rider: e.target.value })} />
        </Fld>
        <Fld label="Note on the revenue" error={errors.revenueNote} hint="Why it is what it is: a short pay, a detention the customer agreed to.">
          <input value={v.revenueNote ?? ""} onChange={(e) => set({ revenueNote: e.target.value })} autoComplete="off" />
        </Fld>
      </div>
      {tonu ? (
        <Fld label="Miles driven for the TONU" error={errors.tonuMiles} hint="The truck went and the load was not ready. These are costs the TONU fee has to cover.">
          <input inputMode="decimal" value={v.tonuMiles ?? ""} onChange={(e) => set({ tonuMiles: e.target.value })} />
        </Fld>
      ) : null}
      {tonu ? null : (
      <>
      <div className="rc-grid">
        <Fld label="Miles empty to pickup" error={errors["miles.pickup"]}>
          <input inputMode="decimal" value={miles.pickup} onChange={(e) => set({ miles: { ...miles, pickup: e.target.value } })} />
        </Fld>
        <Fld label="Loaded miles" error={errors["miles.loaded"]}>
          <input inputMode="decimal" value={miles.loaded} onChange={(e) => set({ miles: { ...miles, loaded: e.target.value } })} />
        </Fld>
        <Fld label="Miles empty home" error={errors["miles.home"]}>
          <input inputMode="decimal" value={miles.home} onChange={(e) => set({ miles: { ...miles, home: e.target.value } })} />
        </Fld>
      </div>
      <p className="tl-note u-m0">The miles actually driven replace the quoted ones in every per-mile figure; the quote&apos;s miles are kept to show the difference.</p>
      <label className="dlg-check">
        <input type="checkbox" checked={v.backhaul === true} onChange={(e) => set({ backhaul: e.target.checked })} /> A load covers the way home
      </label>
      </>
      )}
    </>
  );
}

/** Now, as "2026-10-30T08:00" on the clock in `zone` (a stop's clock for a time typed for that stop), else on the carrier's. */
const nowLocal = (zone?: string) => toCentralLocal(Date.now(), zone);
/** A short name for a clock, "ET", for a label; no zone means the carrier's own. */
const clockOf = (zone?: string | null) => zoneAbbr(zone ?? activeTz());

// ── Edit a load ────────────────────────────────────────────────────────────────────────────────

/**
 * Change what a load says: who it is for, its numbers, weight and size, what it needs, notes, and each stop's place, times, references and
 * contact. A load that has started keeps its stops where they are (its details can still be corrected). A driver who already has it is asked to
 * confirm again if a place or time changes.
 */
export function LoadEditDialog({ loadId, loadNumber, initial, scheduleLocked, loadStatus, driverName, truckName, dealLocked }: { loadId: string; loadNumber: string; initial: LoadEditValues; scheduleLocked: boolean; loadStatus?: string; driverName: string | null; truckName: string | null; dealLocked: string | null }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [v, setV, kept] = useDraft<LoadEditValues>(`load-edit:${loadId}`, initial);
  const [errors, setErrors] = React.useState<Errors>({});
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  // After a stop change: the road route measured again, offered against the loaded miles on the load (never put in by itself). Kept here, so the refresh behind it does not lose it.
  const [offer, setOffer] = React.useState<{ measured: number; current: number; version: string } | null>(null);
  // A customer typed that is not on the desk yet: asked what kind it is (or offered the close names) before the save makes it, as booking a quote asks.
  const [newCustomer, setNewCustomer] = React.useState<{ name: string; near: string[] } | null>(null);
  const [customerKind, setCustomerKind] = React.useState<CustomerKind | null>(null);
  // The customer moved to is on credit hold or past their limit (Invoices review 3.3): the words, whether this person may pass it, and their reason (kept like the form).
  const [creditAsk, setCreditAsk] = React.useState<{ customer: string; message: string; canPass: boolean } | null>(null);
  const [credit, setCredit, creditKept] = useDraft<{ reason: string }>(`load-edit-credit:${loadId}`, { reason: "" });
  // "Use" changed the miles on the server after this form was saved: the form takes the same figure, and once it holds it, that is the saved state (else a later
  // open would show the old miles, and saving would put them back).
  const usedMiles = React.useRef(false);
  React.useEffect(() => {
    if (!usedMiles.current) return;
    usedMiles.current = false;
    kept.saved();
  }, [v, kept]);
  React.useEffect(() => {
    if (open) {
      authority.reset();
      setErrors({});
      setMessage(null);
      setOffer(null);
      setNewCustomer(null);
      setCustomerKind(null);
      setCreditAsk(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const authority = useAuthorityLookup();
  const isInProgress = loadStatus === "in_progress";
  const truckLocked = scheduleLocked || isInProgress;
  const lastVisitedIdx = React.useMemo(() => {
    let last = -1;
    v.stops.forEach((s, idx) => {
      if (s.visited) last = idx;
    });
    return last;
  }, [v.stops]);
  const isStopLocked = (idx: number, s: EditStopValues) => scheduleLocked || (isInProgress && (Boolean(s.visited) || idx <= lastVisitedIdx));
  const stopsChanged = React.useMemo(() => {
    if (v.stops.length !== initial.stops.length) return true;
    return v.stops.some((s, idx) => {
      const orig = initial.stops[idx];
      if (!orig) return true;
      return s.id !== orig.id || s.role !== orig.role || s.address !== orig.address || s.earliest !== orig.earliest || s.latest !== orig.latest;
    });
  }, [v.stops, initial.stops]);
  const hasHazmat = Boolean(v.hazmat.trim() || (v.hazmatUnNumber ?? "").trim() || (v.hazmatPackingGroup ?? "").trim());

  const set = (patch: Partial<LoadEditValues>) => setV((s) => ({ ...s, ...patch }));
  const setStop = (i: number, patch: Partial<EditStopValues>) => setV((s) => ({ ...s, stops: s.stops.map((x, k) => (k === i ? { ...x, ...patch } : x)) }));
  const setDeal = (patch: Partial<DealValues>) => setV((s) => (s.deal ? { ...s, deal: { ...s.deal, ...patch } } : s));
  const addStop = (role: "pickup" | "delivery") => {
    const newStop: EditStopValues = {
      id: `new:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      role,
      address: "",
      earliest: "",
      latest: "",
      facility: "",
      refs: "",
      contactName: "",
      contactPhone: "",
      notes: "",
      visited: false
    };
    setV((s) => ({ ...s, stops: [...s.stops, newStop] }));
  };
  const removeStop = (i: number) => {
    setV((s) => (s.stops.length <= 2 ? s : { ...s, stops: s.stops.filter((_, k) => k !== i) }));
  };
  const moveStop = (i: number, dir: -1 | 1) => {
    const target = i + dir;
    if (target <= lastVisitedIdx || target < 0 || target >= v.stops.length) return;
    setV((s) => {
      const next = [...s.stops];
      const cur = next[i];
      const swp = next[target];
      if (!cur || !swp) return s;
      next[i] = swp;
      next[target] = cur;
      return { ...s, stops: next };
    });
  };
  const money = (key: keyof DealValues, label: string, opts: { hint?: string; unit?: string } = {}) => (
    <Fld label={label} error={errors[`deal.${key}`]} hint={opts.hint}>
      <input value={v.deal?.[key] ?? ""} inputMode="decimal" autoComplete="off" disabled={dealLocked != null} onChange={(e) => setDeal({ [key]: e.target.value } as Partial<DealValues>)} aria-invalid={errors[`deal.${key}`] ? true : undefined} />
    </Fld>
  );
  const text = (key: keyof LoadEditValues, label: string, opts: { hint?: string; inputMode?: "decimal" | "numeric" | "tel" | "email" } = {}) => (
    <Fld label={label} error={errors[key]} hint={opts.hint}>
      <input value={String(v[key] ?? "")} inputMode={opts.inputMode} autoComplete="off" onChange={(e) => set({ [key]: e.target.value } as Partial<LoadEditValues>)} aria-invalid={errors[key] ? true : undefined} />
    </Fld>
  );

  async function save() {
    const check = validateLoadEdit(v);
    if (!check.ok) {
      setErrors(check.errors);
      setMessage("Fix what is marked, then save.");
      return;
    }
    // The kind is sent only for the name it was asked about: a customer changed since then is asked again.
    const asked = newCustomer && newCustomer.name.trim().toLowerCase() === v.brokerName.trim().toLowerCase() ? newCustomer : null;
    if (asked && !customerKind) {
      setMessage(`Say what kind ${asked.name} is, or pick the one you meant.`);
      return;
    }
    // The reason is sent only for the customer the credit question was about.
    const creditFor = creditAsk && creditAsk.customer.trim().toLowerCase() === v.brokerName.trim().toLowerCase() ? creditAsk : null;
    if (creditFor && creditFor.canPass && credit.reason.trim().length < 3) {
      setMessage(`Say why ${creditFor.customer} gets this load past their credit.`);
      return;
    }
    setBusy(true);
    const got = await tried(() => saveLoadDetailsAction(loadId, v, asked ? customerKind : null, creditFor ? credit.reason : null));
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    const out = got.value;
    if (out.ok) {
      kept.saved();
      creditKept.saved();
      setCreditAsk(null);
      toast({ text: out.changed ? "Details saved." : "Nothing changed.", tone: "ok" });
      if (out.note) toast({ text: out.note, tone: "ok" });
      router.refresh();
      if (out.milesOffer) {
        setMessage(null);
        setOffer(out.milesOffer);
      } else setOpen(false);
    } else {
      setErrors(out.errors ?? {});
      setMessage(out.error ?? "Fix what is marked, then save.");
      if (out.newCustomer) {
        setNewCustomer(out.newCustomer);
        setCustomerKind(null);
      }
      if (out.credit) {
        setCreditAsk({ customer: out.credit.stop.customer, message: out.credit.message, canPass: out.credit.canPass });
        setMessage(null);
      }
    }
  }

  async function takeMeasured() {
    if (!offer) return;
    setBusy(true);
    const got = await tried(() => acceptMeasuredMilesAction(loadId, offer.measured, offer.version));
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    if (!got.value.ok) return setMessage(got.value.error ?? "The miles could not be changed.");
    if (v.deal) {
      usedMiles.current = true;
      setDeal({ loadedMiles: String(offer.measured) });
    }
    setOpen(false);
    toast({ text: `Loaded miles are now ${miles(offer.measured)}.`, tone: "ok" });
    if (got.value.note) toast({ text: got.value.note, tone: "ok" });
    router.refresh();
  }

  if (offer) {
    return (
      <>
        <button type="button" className="tl-btn sm" onClick={() => setOpen(true)}>
          Edit details
        </button>
        <Modal
          open={open}
          onClose={() => setOpen(false)}
          eyebrow={loadNumber}
          title="Saved. The road route changed"
          footer={
            <>
              {message ? <span className="tl-note warn u-push" role="alert">{message}</span> : null}
              <button type="button" className="tl-btn" disabled={busy} onClick={() => setOpen(false)}>
                Keep {miles(offer.current)}
              </button>
              <button type="button" className="tl-btn primary" disabled={busy} aria-busy={busy || undefined} onClick={() => void takeMeasured()}>
                {busy ? "Saving…" : `Use ${miles(offer.measured)}`}
              </button>
            </>
          }>
          <p className="tl-note">
            With the new stops the road route is {miles(offer.measured)} loaded. The load says {miles(offer.current)}, and that stays unless you use the road figure. The driver&rsquo;s pay estimate follows whichever you keep.
          </p>
        </Modal>
      </>
    );
  }

  return (
    <>
      <button type="button" className="tl-btn sm" onClick={() => setOpen(true)}>
        Edit details
      </button>
      <Modal
        wide
        open={open}
        onClose={() => setOpen(false)}
        eyebrow={loadNumber}
        title="Edit this load"
        footer={
          <>
            {message ? <span className="tl-note warn u-push" role="alert">{message}</span> : null}
            <button type="button" className="tl-btn" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="button" className="tl-btn primary" disabled={busy} aria-busy={busy || undefined} onClick={() => void save()}>
              {busy ? "Saving…" : "Save details"}
            </button>
          </>
        }>
        <div className="le">
          <DraftNote draft={kept} what="this load" />
          {v.deal ? (
            <>
              <h3 className="th-group">The deal</h3>
              {dealLocked ? <p className="tl-note u-mb8">{dealLocked}</p> : null}
              <div className="rc-grid">
                <Fld label="Truck" error={errors["deal.vehicleId"]} hint={!dealLocked && truckLocked ? "A load that has started keeps its truck." : undefined}>
                  <TruckPicker
                    id={v.deal.vehicleId}
                    name={truckName ?? ""}
                    readyOnly
                    label="Truck"
                    disabled={dealLocked != null || truckLocked}
                    invalid={v.deal.vehicleId === "?" || (initial.deal?.vehicleId !== "" && v.deal.vehicleId === "")}
                    onPick={(id) => setDeal({ vehicleId: id })}
                  />
                </Fld>
                {money("rate", "Agreed rate ($)")}
                {money("fuelSurcharge", "Fuel surcharge ($)", { hint: "Dollars on the load, if it is paid on top." })}
                {money("loadedMiles", "Loaded miles")}
                {money("emptyToPickup", "Empty to the pickup (mi)")}
                {money("emptyHome", "Empty home (mi)")}
              </div>
            </>
          ) : null}
          <h3 className="th-group">Who it is for</h3>
          <div className="rc-grid">
            {text("brokerName", "Customer", { hint: "A broker, shipper or direct customer." })}
            <Fld label="MC number (brokers and carriers)" error={errors.brokerMc} hint="Leave blank for a shipper or direct customer.">
              <input
                value={v.brokerMc}
                inputMode="numeric"
                autoComplete="off"
                aria-invalid={errors.brokerMc ? true : undefined}
                onChange={(e) => {
                  authority.reset();
                  set({ brokerMc: e.target.value });
                }}
                onBlur={() => void authority.check(v.brokerMc, v.brokerName, (name) => setV((s) => (s.brokerName.trim() === "" ? { ...s, brokerName: name } : s)))}
              />
              <AuthorityStatus busy={authority.busy} result={authority.result} />
            </Fld>
            {newCustomer && newCustomer.name.trim().toLowerCase() === v.brokerName.trim().toLowerCase() ? (
              <fieldset className="qt-reasons qt-plain-set">
                <legend className="tl-sub">{newCustomer.name} is not on your customers yet. Saving adds it. What kind is it?</legend>
                {CUSTOMER_KINDS.map((k) => (
                  <label key={k.key} className="dlg-check">
                    <input type="radio" name={`load-edit-customer-kind-${loadId}`} checked={customerKind === k.key} onChange={() => setCustomerKind(k.key)} />
                    {k.label}
                  </label>
                ))}
                {newCustomer.near.length > 0 ? (
                  <p className="tl-sub">
                    Or did you mean{" "}
                    {newCustomer.near.map((n, k) => (
                      <React.Fragment key={n}>
                        {k > 0 ? ", " : ""}
                        <button type="button" className="tl-btn ghost sm" onClick={() => set({ brokerName: n })}>
                          {n}
                        </button>
                      </React.Fragment>
                    ))}
                    ?
                  </p>
                ) : null}
              </fieldset>
            ) : null}
            {creditAsk && creditAsk.customer.trim().toLowerCase() === v.brokerName.trim().toLowerCase() ? (
              <div className="qt-plain-set">
                <p className="tl-note warn">{creditAsk.message}</p>
                {creditAsk.canPass ? (
                  <Fld label="Why move it to them anyway?" hint="Required. It goes in the audit trail with this load.">
                    <input value={credit.reason} onChange={(e) => setCredit({ reason: e.target.value })} maxLength={500} />
                  </Fld>
                ) : null}
              </div>
            ) : null}
            {text("loadNumber", "Load number")}
            {text("rateConNumber", "Rate con #")}
            {text("proNumber", "PRO #")}
            {text("bolNumber", "BOL #")}
            {text("poNumber", "PO number")}
            {text("brokerPhone", "Customer phone", { inputMode: "tel" })}
            {text("brokerEmail", "Customer email", { inputMode: "email", hint: "Where the invoice and a reminder go." })}
          </div>

          <h3 className="th-group">The freight</h3>
          <div className="rc-grid">
            <Fld label="Trailer" error={errors.trailer}>
              <select value={v.trailer} onChange={(e) => set({ trailer: e.target.value })}>
                <option value="">Not stated</option>
                {TRAILER_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            </Fld>
            {text("commodity", "Commodity")}
            {text("weightLbs", "Weight (lb)", { inputMode: "numeric" })}
            {text("pieceCount", "Pieces", { inputMode: "numeric" })}
            {text("palletCount", "Pallets", { inputMode: "numeric" })}
            {text("lengthFt", "Length (ft)", { inputMode: "decimal" })}
            {text("widthFt", "Width (ft)", { inputMode: "decimal" })}
            {text("heightIn", "Height (in)", { inputMode: "decimal" })}
            {text("minTruckYear", "Min truck year", { inputMode: "numeric" })}
            {text("minTrailerYear", "Min trailer year", { inputMode: "numeric" })}
            {text("reeferSetTempF", "Reefer set temp (°F)", { inputMode: "decimal" })}
            {text("reeferMinF", "Reefer min (°F)", { inputMode: "decimal" })}
            {text("reeferMaxF", "Reefer max (°F)", { inputMode: "decimal" })}
            <Fld label="Reefer mode" error={errors.reeferMode}>
              <select value={v.reeferMode ?? ""} onChange={(e) => set({ reeferMode: e.target.value })}>
                <option value="">Not set</option>
                {REEFER_MODES.map((m) => (
                  <option key={m} value={m}>
                    {m === "continuous" ? "Continuous" : "Cycle"}
                  </option>
                ))}
              </select>
            </Fld>
            {text("hazmat", "Hazmat class")}
            {text("hazmatUnNumber", "Hazmat UN #")}
            <Fld label="Hazmat packing group" error={errors.hazmatPackingGroup}>
              <select value={v.hazmatPackingGroup ?? ""} onChange={(e) => set({ hazmatPackingGroup: e.target.value })}>
                <option value="">Not set</option>
                {PACKING_GROUPS.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
            </Fld>
            {text("hazmatEmergencyPhone", "Hazmat emergency phone", { inputMode: "tel" })}
          </div>
          {hasHazmat ? (
            <p className="tl-note warn u-mt8">
              Check the driver&apos;s H endorsement (49 CFR 383.93)
            </p>
          ) : null}
          <div className="le-checks">
            <label className="dlg-check">
              <input type="checkbox" checked={v.liftgate} onChange={(e) => set({ liftgate: e.target.checked })} /> Needs a liftgate
            </label>
            <label className="dlg-check">
              <input type="checkbox" checked={v.ramp} onChange={(e) => set({ ramp: e.target.checked })} /> Needs a ramp
            </label>
            <label className="dlg-check">
              <input type="checkbox" checked={v.palletJack} onChange={(e) => set({ palletJack: e.target.checked })} /> Needs a pallet jack
            </label>
          </div>
          <div className="rc-grid u-mt12">
            {text("payTermsDays", "Pay terms (days)", { inputMode: "numeric" })}
          </div>
          <Fld label="Notes" error={errors.notes}>
            <textarea value={v.notes} onChange={(e) => set({ notes: e.target.value })} placeholder="Anything the next person on this load should know" />
          </Fld>

          <h3 className="th-group">Stops</h3>
          {scheduleLocked ? (
            <p className="tl-note u-mb8">
              This load is finished, so where and when its stops are cannot change. The rest can still be corrected.
            </p>
          ) : isInProgress ? (
            <p className="tl-note u-mb8">
              This load has started. Visited stops stay locked, but unvisited stops after the last check-in can still be updated, added, reordered or dropped with a reason.
            </p>
          ) : driverName ? (
            <p className="tl-note u-mb8">
              {driverName} is on this load. If a place or time changes, they confirm it again.
            </p>
          ) : null}
          <ol className="rc-stops">
            {v.stops.map((s, i) => {
              const locked = isStopLocked(i, s);
              return (
                <li key={s.id} className={`rc-stop ${s.role}`}>
                  <span className="badge" aria-hidden="true">
                    {i + 1}
                  </span>
                  <div className="rc-stop-body">
                    <div className="rc-stop-head" style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span className={`tl-chip ${s.role === "pickup" ? "info" : "ok"}`}>{s.role === "pickup" ? "Pickup" : "Delivery"}</span>
                      {s.visited ? <span className="tl-chip ok">Visited</span> : locked ? <span className="tl-chip">Locked</span> : null}
                      {!locked && !scheduleLocked ? (
                        <span style={{ marginLeft: "auto", display: "inline-flex", gap: 4 }}>
                          <button type="button" className="tl-btn sm" disabled={i - 1 <= lastVisitedIdx || i === 0} onClick={() => moveStop(i, -1)}>
                            Up
                          </button>
                          <button type="button" className="tl-btn sm" disabled={i >= v.stops.length - 1} onClick={() => moveStop(i, 1)}>
                            Down
                          </button>
                          <button type="button" className="tl-btn sm" disabled={v.stops.length <= 2} onClick={() => removeStop(i)}>
                            Remove
                          </button>
                        </span>
                      ) : null}
                    </div>
                    <div className="rc-stop-grid">
                      <Fld label="Address" error={errors[`stop${i}.address`]}>
                        <AddressInput label={`Address for stop ${i + 1}`} value={s.address} disabled={locked} onChange={(text) => setStop(i, { address: text })} invalid={!!errors[`stop${i}.address`]} />
                      </Fld>
                      <Fld label={`Opens (${clockName(s.zone ?? undefined)})`} error={errors[`stop${i}.earliest`]}>
                        <DateInput type="datetime-local" value={s.earliest} disabled={locked} onChange={(e) => setStop(i, { earliest: e.target.value })} />
                      </Fld>
                      <Fld label={`Closes (${clockName(s.zone ?? undefined)})`} error={errors[`stop${i}.latest`]}>
                        <DateInput type="datetime-local" value={s.latest} disabled={locked} onChange={(e) => setStop(i, { latest: e.target.value })} />
                      </Fld>
                      <Fld label="Facility" error={errors[`stop${i}.facility`]}>
                        <input value={s.facility} onChange={(e) => setStop(i, { facility: e.target.value })} autoComplete="off" />
                      </Fld>
                      <Fld label="Reference numbers" error={errors[`stop${i}.refs`]} hint="Separate with commas.">
                        <input value={s.refs} onChange={(e) => setStop(i, { refs: e.target.value })} autoComplete="off" />
                      </Fld>
                      <Fld label="Contact" error={errors[`stop${i}.contactName`]}>
                        <input value={s.contactName} onChange={(e) => setStop(i, { contactName: e.target.value })} autoComplete="off" />
                      </Fld>
                      <Fld label="Contact phone" error={errors[`stop${i}.contactPhone`]}>
                        <input value={s.contactPhone} inputMode="tel" onChange={(e) => setStop(i, { contactPhone: e.target.value })} autoComplete="off" />
                      </Fld>
                      <Fld label="Notes for this stop" error={errors[`stop${i}.notes`]}>
                        <input value={s.notes} onChange={(e) => setStop(i, { notes: e.target.value })} autoComplete="off" />
                      </Fld>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
          {!scheduleLocked ? (
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <button type="button" className="tl-btn sm" onClick={() => addStop("pickup")}>
                + Add pickup
              </button>
              <button type="button" className="tl-btn sm" onClick={() => addStop("delivery")}>
                + Add delivery
              </button>
            </div>
          ) : null}
          {isInProgress && stopsChanged ? (
            <div className="rc-grid u-mt12">
              <Fld label="Reason for mid-trip stop change" error={errors.stopChangeReason} hint="Recorded in the audit trail.">
                <select value={v.stopChangeReason ?? ""} onChange={(e) => set({ stopChangeReason: (e.target.value || undefined) as StopChangeReason | undefined })} aria-invalid={errors.stopChangeReason ? true : undefined}>
                  <option value="">Pick a reason</option>
                  {STOP_CHANGE_REASONS.map((r) => (
                    <option key={r.key} value={r.key}>
                      {r.label}
                    </option>
                  ))}
                </select>
              </Fld>
              {text(
                "stopChangeFee",
                v.stopChangeReason && isStopChangeReason(v.stopChangeReason) ? `${STOP_CHANGE_FEE_LABEL[v.stopChangeReason]} fee ($)` : "Stop change / reconsignment fee ($)",
                { inputMode: "decimal", hint: "Optional extra charge for the customer invoice." }
              )}
            </div>
          ) : null}
        </div>
      </Modal>
    </>
  );
}

// ── Enter the trip for the driver ──────────────────────────────────────────────────────────────

/**
 * `opensLocal` is when the stop window opens, for the early-arrival advisory. Both it and `arrivedLocal` are on the clock at the stop (`zone`): a time typed for a stop is the dock's time, as
 * the rate confirmation prints it.
 */
export type TripStop = { id: string; sequence: number; role: string; place: string; arrivedLocal: string; waitMinutes: string; seal: string; opensLocal?: string; zone?: string };

/**
 * What the driver did, entered by the desk: the pickup (arrival, wait, seal), the delivery (arrival and wait at each stop, when, proof of
 * delivery or why there is none, what it cost) and the expenses on their own. Everything is audited as entered for the driver.
 */
export function TripEntry({
  loadId,
  status,
  assignmentStatus,
  driverName,
  stops,
  expenses,
  delivered,
  pod,
  quoted,
  terms,
  canDispatch = true
}: {
  loadId: string;
  status: string;
  assignmentStatus: string | null;
  driverName: string | null;
  stops: TripStop[];
  expenses: ExpenseValues;
  delivered: string;
  pod: { note: string; without: boolean };
  /** The rate on the load, as typed in the box: shown as the default of the linehaul actually paid. */
  quoted: string;
  /** The detention terms this load is held to now (its own, else the truck profile), as typed in the boxes. */
  terms?: { rate: string; grace: string };
  /** Whether this person enters the pickup and the delivery (a dispatcher does; the accounting office only corrects figures). */
  canDispatch?: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [mode, setMode] = React.useState<null | "start" | "complete" | "expenses" | "correct">(null);
  const [busy, setBusy] = React.useState(false);
  const [errors, setErrors] = React.useState<Errors>({});
  const [message, setMessage] = React.useState<string | null>(null);
  // What is typed for the driver is kept until it is saved: leaving the load or refreshing does not lose it.
  const [start, setStart, startDraft] = useDraft<StartValues>(`trip-start:${loadId}`, { arrivedAt: "", waitMinutes: "", seal: "" });
  const [done, setDone, doneDraft] = useDraft<CompleteValues>(`trip-done:${loadId}`, { stops: [], deliveredAt: "", pod: "received", podNote: "", fuel: "", tolls: "", misc: "", layover: "", actualRevenue: "" });
  const [fix, setFix, fixDraft] = useDraft<CorrectValues>(`trip-correct:${loadId}`, { stops: [], detentionRate: "", detentionGraceMinutes: "", reason: "" });
  const [spent, setSpent, spentDraft] = useDraft<ExpenseValues>(`trip-spent:${loadId}`, expenses);

  const canStart = status === "accepted" && assignmentStatus === "accepted";
  const canComplete = status === "in_progress";
  const canExpense = status === "in_progress" || status === "completed" || status === "tonu";
  const later = stops.slice(1);
  const pickupZone = stops[0]?.zone;
  const deliveryZone = stops[stops.length - 1]?.zone;
  const zoneOfStop = (id: string) => stops.find((s) => s.id === id)?.zone;

  function open(next: "start" | "complete" | "expenses" | "correct") {
    setErrors({});
    setMessage(null);
    // The starting figures go in only when nothing has been typed; what was typed stays.
    if (next === "start" && start.arrivedAt === "" && start.waitMinutes === "" && start.seal === "") setStart({ arrivedAt: nowLocal(pickupZone), waitMinutes: "", seal: "" });
    if (next === "complete" && done.deliveredAt === "") setDone({ stops: later.map((s) => ({ id: s.id, arrivedAt: s.arrivedLocal, waitMinutes: s.waitMinutes, seal: s.seal })), deliveredAt: nowLocal(deliveryZone), pod: "received", podNote: "", fuel: expenses.fuel, tolls: expenses.tolls, misc: expenses.misc, layover: expenses.layover ?? "", items: expenses.items, rider: expenses.rider, revenueNote: expenses.revenueNote, miles: expenses.miles, backhaul: expenses.backhaul, actualRevenue: "" });
    // A correction starts from what is recorded; a draft kept for other stops (the load changed) is not used.
    if (next === "correct" && (fix.stops.length !== stops.length || fix.stops.some((s, i) => s.id !== stops[i]?.id))) setFix({ stops: stops.map((s) => ({ id: s.id, arrivedAt: s.arrivedLocal, waitMinutes: s.waitMinutes, seal: s.seal })), detentionRate: "", detentionGraceMinutes: "", reason: "" });
    setMode(next);
  }

  async function run<T extends { ok: boolean; error?: string; errors?: Errors }>(call: () => Promise<T>, success: string, kept: { saved: () => void }) {
    setBusy(true);
    const got = await tried(call);
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    const out = got.value;
    if (out.ok) {
      kept.saved();
      setMode(null);
      toast({ text: success, tone: "ok" });
      router.refresh();
    } else {
      setErrors(out.errors ?? {});
      setMessage(out.error ?? "Fix what is marked.");
    }
  }

  const has = stops.some((s) => s.arrivedLocal || s.waitMinutes || s.seal);
  const itemisedTotal = EXPENSE_ITEMS.reduce((t, i) => t + (Number(expenses.items?.[i.key]) || 0), 0);
  const spentTotal = ["fuel", "tolls", "misc"].reduce((t, k) => t + (Number(expenses[k as "fuel" | "tolls" | "misc"]) || 0), 0) + itemisedTotal;

  return (
    <>
      {has || delivered || spentTotal > 0 || pod.note ? (
        <table className="tl-table u-mb12" aria-label="Stops">
          <thead>
            <tr>
              <th>Stop</th>
              <th>Arrived</th>
              <th className="num">Waited</th>
              <th>Seal</th>
            </tr>
          </thead>
          <tbody>
            {stops.map((s) => (
              <tr key={s.id}>
                <td style={{ textTransform: "capitalize" }}>
                  {s.sequence}. {s.role}
                  <div className="tl-sub">{s.place}</div>
                </td>
                <td>{s.arrivedLocal ? `${s.arrivedLocal.replace("T", " ")} ${clockOf(s.zone)}` : <span className="dim">—</span>}</td>
                <td className="num">{s.waitMinutes ? `${s.waitMinutes} min` : <span className="dim">—</span>}</td>
                <td>{s.seal || <span className="dim">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="tl-note u-mb12">Nothing recorded for the trip yet.</p>
      )}
      {delivered || pod.note || pod.without ? (
        <dl className="tl-kv u-mb12">
          {delivered ? (
            <>
              <dt>Delivered</dt>
              <dd>{delivered.replace("T", " ")} {clockName(deliveryZone)}</dd>
            </>
          ) : null}
          <dt>Proof of delivery</dt>
          <dd>{pod.without ? `None: ${pod.note}` : pod.note || (delivered ? "Received" : "—")}</dd>
          <dt>Expenses</dt>
          <dd>{spentTotal > 0 ? `${usd(spentTotal, 2)} (fuel ${usd(Number(expenses.fuel) || 0, 2)}, tolls ${usd(Number(expenses.tolls) || 0, 2)}, other ${usd((Number(expenses.misc) || 0) + itemisedTotal, 2)})` : "None entered"}</dd>
          {Number(expenses.layover) > 0 ? (
            <>
              <dt>Layover pay</dt>
              <dd>{usd(Number(expenses.layover), 2)}</dd>
            </>
          ) : null}
        </dl>
      ) : null}
      <div className="dlg-row">
        {canStart && canDispatch ? (
          <button type="button" className="tl-btn sm primary" onClick={() => open("start")}>
            Enter the pickup
          </button>
        ) : null}
        {canComplete && canDispatch ? (
          <button type="button" className="tl-btn sm primary" onClick={() => open("complete")}>
            Enter the delivery
          </button>
        ) : null}
        {canComplete || status === "completed" ? (
          <button type="button" className="tl-btn sm" onClick={() => open("correct")}>
            Correct waits and seals
          </button>
        ) : null}
        {canExpense ? (
          <button type="button" className="tl-btn sm" onClick={() => open("expenses")}>
            {spentTotal > 0 ? "Change expenses" : "Enter expenses"}
          </button>
        ) : null}
        {!canStart && !canComplete && !canExpense ? <span className="tl-sub">{status === "completed" ? "" : assignmentStatus === "accepted" ? "" : "The driver has to accept the load before their trip can be entered."}</span> : null}
      </div>

      <Modal
        open={mode === "start"}
        onClose={() => setMode(null)}
        eyebrow="Entered for the driver"
        title={`${driverName ?? "The driver"} picked up`}
        footer={
          <>
            {message ? <span className="tl-note warn u-push" role="alert">{message}</span> : null}
            <button type="button" className="tl-btn" onClick={() => setMode(null)}>
              Back
            </button>
            <button
              type="button"
              className="tl-btn primary"
              disabled={busy}
              onClick={() => {
                const c = validateStart({ ...start, zone: pickupZone });
                if (!c.ok) return setErrors(c.errors);
                void run(() => startTripAction(loadId, start), "Picked up. The load is on the road.", startDraft);
              }}>
              Record the pickup
            </button>
          </>
        }>
        <div className="dlg-form">
          <p className="tl-note">The load goes on the road. Times are on the clock at the dock ({clockName(pickupZone)}), and are what has already happened.</p>
          <Fld label={`Arrived at the pickup (${clockOf(pickupZone)})`} error={errors.arrivedAt}>
            <DateInput type="datetime-local" value={start.arrivedAt} onChange={(e) => setStart({ ...start, arrivedAt: e.target.value })} />
          </Fld>
          <div className="dlg-two">
            <Fld label="Waited (minutes)" error={errors.waitMinutes}>
              <input inputMode="numeric" value={start.waitMinutes} onChange={(e) => setStart({ ...start, waitMinutes: e.target.value })} />
            </Fld>
            <Fld label="Seal number" error={errors.seal}>
              <input value={start.seal} onChange={(e) => setStart({ ...start, seal: e.target.value })} autoComplete="off" />
            </Fld>
          </div>
        </div>
      </Modal>

      <Modal
        wide
        open={mode === "complete"}
        onClose={() => setMode(null)}
        eyebrow="Entered for the driver"
        title={`${driverName ?? "The driver"} delivered`}
        footer={
          <>
            {message ? <span className="tl-note warn u-push" role="alert">{message}</span> : null}
            <button type="button" className="tl-btn" onClick={() => setMode(null)}>
              Back
            </button>
            <button
              type="button"
              className="tl-btn primary"
              disabled={busy}
              onClick={() => {
                const c = validateComplete({ ...done, deliveredZone: deliveryZone, stops: done.stops.map((x) => ({ ...x, zone: zoneOfStop(x.id) })) });
                if (!c.ok) return setErrors(c.errors);
                void run(() => completeTripAction(loadId, done), "Delivered. It is ready to invoice.", doneDraft);
              }}>
              Record the delivery
            </button>
          </>
        }>
        <div className="dlg-form">
          {later.map((s, i) => (
            <div key={s.id} className="dlg-two">
              <Fld label={`Arrived at stop ${s.sequence} (${s.role}, ${clockOf(s.zone)})`} error={errors[`stop${i}.arrivedAt`]}>
                <DateInput type="datetime-local" value={done.stops[i]?.arrivedAt ?? ""} onChange={(e) => setDone({ ...done, stops: done.stops.map((x, k) => (k === i ? { ...x, arrivedAt: e.target.value } : x)) })} />
              </Fld>
              <Fld label="Waited (minutes)" error={errors[`stop${i}.waitMinutes`]}>
                <input inputMode="numeric" value={done.stops[i]?.waitMinutes ?? ""} onChange={(e) => setDone({ ...done, stops: done.stops.map((x, k) => (k === i ? { ...x, waitMinutes: e.target.value } : x)) })} />
              </Fld>
              <Fld label={`Seal at stop ${s.sequence} (optional)`} error={errors[`stop${i}.seal`]}>
                <input value={done.stops[i]?.seal ?? ""} onChange={(e) => setDone({ ...done, stops: done.stops.map((x, k) => (k === i ? { ...x, seal: e.target.value } : x)) })} autoComplete="off" />
              </Fld>
            </div>
          ))}
          <Fld label={`Delivered at (${clockOf(deliveryZone)})`} error={errors.deliveredAt}>
            <DateInput type="datetime-local" value={done.deliveredAt} onChange={(e) => setDone({ ...done, deliveredAt: e.target.value })} />
          </Fld>
          <div role="radiogroup" aria-label="Proof of delivery" className="le-checks">
            <label className="dlg-check">
              <input type="radio" name="pod" checked={done.pod === "received"} onChange={() => setDone({ ...done, pod: "received" })} /> Proof of delivery received
            </label>
            <label className="dlg-check">
              <input type="radio" name="pod" checked={done.pod === "none"} onChange={() => setDone({ ...done, pod: "none" })} /> None, and here is why
            </label>
          </div>
          <Fld label={done.pod === "none" ? "Why there is no proof of delivery" : "What it is and where it is (optional)"} error={errors.podNote} hint={done.pod === "received" ? "For example: signed BOL emailed on delivery." : undefined}>
            <input value={done.podNote} onChange={(e) => setDone({ ...done, podNote: e.target.value })} autoComplete="off" />
          </Fld>
          <Fld label="Linehaul actually paid ($)" error={errors.actualRevenue} hint={`Leave blank when it is the rate on the load${quoted ? ` ($${quoted})` : ""}. Type the amount when the customer paid a different linehaul (short pay or adjustment): it updates what the load earned, while the invoice bills the agreed rate.`}>
            <input inputMode="decimal" value={done.actualRevenue ?? ""} onChange={(e) => setDone({ ...done, actualRevenue: e.target.value })} placeholder={quoted} />
          </Fld>
          <div className="rc-grid">
            <Fld label="Fuel ($)" error={errors.fuel}>
              <input inputMode="decimal" value={done.fuel} onChange={(e) => setDone({ ...done, fuel: e.target.value })} />
              <FuelImport loadId={loadId} current={done.fuel} onFill={(v) => setDone((d) => ({ ...d, fuel: d.fuel.trim() === "" ? v : d.fuel }))} />
            </Fld>
            <Fld label="Tolls ($)" error={errors.tolls}>
              <input inputMode="decimal" value={done.tolls} onChange={(e) => setDone({ ...done, tolls: e.target.value })} />
            </Fld>
            <Fld label="Layover pay received ($)" error={errors.layover} hint="Paid by the customer for waiting overnight. It is revenue, not a cost.">
              <input inputMode="decimal" value={done.layover ?? ""} onChange={(e) => setDone({ ...done, layover: e.target.value })} />
            </Fld>
            <Fld label="Other ($)" error={errors.misc}>
              <input inputMode="decimal" value={done.misc} onChange={(e) => setDone({ ...done, misc: e.target.value })} />
            </Fld>
          </div>
          <TripExtras v={done} set={(p) => setDone((d) => ({ ...d, ...p }))} errors={errors} />
        </div>
      </Modal>

      <Modal
        open={mode === "correct"}
        onClose={() => setMode(null)}
        eyebrow="Correct the record"
        title="Arrivals, waits and seals"
        footer={
          <>
            {message ? <span className="tl-note warn u-push" role="alert">{message}</span> : null}
            <button type="button" className="tl-btn" onClick={() => setMode(null)}>
              Back
            </button>
            <button
              type="button"
              className="tl-btn primary"
              disabled={busy}
              onClick={() => {
                const c = validateCorrection({ ...fix, stops: fix.stops.map((x) => ({ ...x, zone: zoneOfStop(x.id) })) });
                if (!c.ok) return setErrors(c.errors);
                void run(() => correctTripAction(loadId, fix), "Corrected.", fixDraft);
              }}>
              Save the correction
            </button>
          </>
        }>
        <div className="dlg-form">
          <DraftNote draft={fixDraft} />
          {stops.map((s, i) => {
            const arrived = fix.stops[i]?.arrivedAt ?? "";
            // The wait counts from the appointment when the driver arrived early; say so, so the minutes typed are the ones that count.
            const early = s.opensLocal && arrived && arrived < s.opensLocal ? Math.round((Date.parse(`${s.opensLocal}:00Z`) - Date.parse(`${arrived}:00Z`)) / 60000) : 0;
            return (
              <div key={s.id} className="dlg-two">
                <Fld label={`Arrived at stop ${s.sequence} (${s.role}, ${clockOf(s.zone)})`} error={errors[`stop${i}.arrivedAt`]} hint={early > 0 ? `${early} min before the window opened. Free time starts when it opens, so the wait to enter is counted from then.` : undefined}>
                  <DateInput type="datetime-local" value={arrived} onChange={(e) => setFix({ ...fix, stops: fix.stops.map((x, k) => (k === i ? { ...x, arrivedAt: e.target.value } : x)) })} />
                </Fld>
                <Fld label="Waited (minutes)" error={errors[`stop${i}.waitMinutes`]}>
                  <input inputMode="numeric" value={fix.stops[i]?.waitMinutes ?? ""} onChange={(e) => setFix({ ...fix, stops: fix.stops.map((x, k) => (k === i ? { ...x, waitMinutes: e.target.value } : x)) })} />
                </Fld>
                <Fld label={`Seal at stop ${s.sequence}`} error={errors[`stop${i}.seal`]}>
                  <input value={fix.stops[i]?.seal ?? ""} onChange={(e) => setFix({ ...fix, stops: fix.stops.map((x, k) => (k === i ? { ...x, seal: e.target.value } : x)) })} autoComplete="off" />
                </Fld>
              </div>
            );
          })}
          <div className="dlg-two">
            <Fld label="Detention rate for this load ($ an hour)" error={errors.detentionRate} hint={terms?.rate ? `Now $${terms.rate}. Blank keeps it. Use it when the rate confirmation says something other than the truck profile.` : "Blank keeps it."}>
              <input inputMode="decimal" value={fix.detentionRate ?? ""} onChange={(e) => setFix({ ...fix, detentionRate: e.target.value })} />
            </Fld>
            <Fld label="Free time for this load (minutes)" error={errors.detentionGraceMinutes} hint={terms?.grace ? `Now ${terms.grace} min. Blank keeps it.` : "Blank keeps it."}>
              <input inputMode="numeric" value={fix.detentionGraceMinutes ?? ""} onChange={(e) => setFix({ ...fix, detentionGraceMinutes: e.target.value })} />
            </Fld>
          </div>
          <Fld label="What was wrong" error={errors.reason} hint="Kept in the record beside the change.">
            <input value={fix.reason} onChange={(e) => setFix({ ...fix, reason: e.target.value })} autoComplete="off" />
          </Fld>
        </div>
      </Modal>

      <Modal
        open={mode === "expenses"}
        onClose={() => setMode(null)}
        eyebrow="Expenses"
        title="What the trip cost"
        footer={
          <>
            {message ? <span className="tl-note warn u-push" role="alert">{message}</span> : null}
            <button type="button" className="tl-btn" onClick={() => setMode(null)}>
              Back
            </button>
            <button
              type="button"
              className="tl-btn primary"
              disabled={busy}
              onClick={() => {
                const c = validateExpenses(spent);
                if (!c.ok) return setErrors(c.errors);
                void run(() => saveExpensesAction(loadId, spent), "Expenses saved.", spentDraft);
              }}>
              Save expenses
            </button>
          </>
        }>
        <div className="dlg-form">
          <Fld label="Fuel ($)" error={errors.fuel}>
            <input inputMode="decimal" value={spent.fuel} onChange={(e) => setSpent({ ...spent, fuel: e.target.value })} />
            <FuelImport loadId={loadId} current={spent.fuel} onFill={(v) => setSpent((s) => ({ ...s, fuel: s.fuel.trim() === "" ? v : s.fuel }))} />
          </Fld>
          <Fld label="Tolls ($)" error={errors.tolls}>
            <input inputMode="decimal" value={spent.tolls} onChange={(e) => setSpent({ ...spent, tolls: e.target.value })} />
          </Fld>
          <Fld label="Layover pay received ($)" error={errors.layover} hint="Paid by the customer for waiting overnight. It is revenue, not a cost.">
            <input inputMode="decimal" value={spent.layover ?? ""} onChange={(e) => setSpent({ ...spent, layover: e.target.value })} />
          </Fld>
          <Fld label="Other ($)" error={errors.misc}>
            <input inputMode="decimal" value={spent.misc} onChange={(e) => setSpent({ ...spent, misc: e.target.value })} />
          </Fld>
          <TripExtras v={spent} set={(p) => setSpent((s) => ({ ...s, ...p }))} errors={errors} tonu={status === "tonu"} />
        </div>
      </Modal>
    </>
  );
}

// ── Bill a delivered load ──────────────────────────────────────────────────────────────────────

/** Create the invoice: its number and terms, the extra charges to put on it, and the total as you type. Nothing goes out; it is recorded and can be printed. */
export function InvoiceDialog({
  loadId,
  loadNumber,
  defaults,
  context,
  blockers,
  cautions,
  billTo = null,
  size = "primary"
}: {
  loadId: string;
  loadNumber: string;
  defaults: { number: string };
  /** Who the invoice is for, so it is seen before it is made. */
  billTo?: string | null;
  context: InvoiceContext;
  blockers: string[];
  cautions: string[];
  size?: "primary" | "sm";
}) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [f, setF, kept] = useDraft<InvoiceForm>(`invoice:${loadId}`, { number: defaults.number, terms: "", detention: context.detention > 0, lumper: "", layover: "", otherLabel: "", other: "", date: "" });
  const [errors, setErrors] = React.useState<Errors>({});
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const preview = validateInvoice(f, context);
  // The desk invoices only with the POD (Settings, Invoices review 2.1): when that is the one thing in the way, a reason lets it go ahead, recorded in the audit trail.
  const podBlocked = blockers.includes(POD_REQUIRED_BLOCKER);
  const otherBlockers = blockers.filter((b) => b !== POD_REQUIRED_BLOCKER);
  const [pod, setPod, podKept] = useDraft<{ reason: string }>(`invoice-pod:${loadId}`, { reason: "" });
  const blocked = otherBlockers.length > 0 || (podBlocked && pod.reason.trim().length < 3);

  // The terms in force: the chip or number chosen, else the customer's own, else the desk's. Shown with the day it makes the invoice due.
  const termsDays = readWhole(f.terms) ?? context.defaultTerms;
  // Due counts from the invoice date when one is typed (an invoice sent before it was entered here), else from today.
  const typedDay = (f.date ?? "").trim() ? parseCentralLocal(`${(f.date ?? "").trim()}T12:00`) : null;
  const dueDay = Number.isInteger(termsDays) && termsDays >= 0 && termsDays <= 120 ? dueAt(typedDay != null ? new Date(typedDay) : new Date(), termsDays) : null;

  async function create() {
    setErrors({});
    setMessage(null);
    const c = validateInvoice(f, context);
    if (!c.ok) {
      setErrors(c.errors);
      return;
    }
    setBusy(true);
    const got = await tried(() => invoiceLoadAction(loadId, f, podBlocked ? pod.reason : null));
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    const out = got.value;
    if (out.ok) {
      kept.saved();
      podKept.saved();
      setOpen(false);
      toast({ text: `${f.number} created for ${usd(out.total ?? 0, 2)}.`, tone: "ok" });
      router.refresh();
    } else {
      setErrors(out.errors ?? {});
      setMessage(out.error ?? "Fix what is marked.");
    }
  }

  return (
    <>
      <button
        type="button"
        className={`tl-btn ${size === "sm" ? "sm" : "primary"}`}
        aria-label={`Create the invoice for ${loadNumber}`}
        onClick={() => {
          setErrors({});
          setMessage(null);
          setOpen(true);
        }}>
        Create invoice
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        eyebrow={loadNumber}
        title="Create the invoice"
        footer={
          <>
            {message ? <span className="tl-note warn u-push" role="alert">{message}</span> : null}
            <button type="button" className="tl-btn" onClick={() => setOpen(false)}>
              Back
            </button>
            <button type="button" className="tl-btn primary" disabled={busy || blocked} onClick={() => void create()}>
              {podBlocked && otherBlockers.length === 0 ? "Invoice without POD" : "Create invoice"}
            </button>
          </>
        }>
        <form
          className="dlg-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!blocked && !busy) void create();
          }}>
          {billTo ? <p className="tl-note u-m0">Billed to <b>{billTo}</b></p> : null}
          {blockers.map((b) => (
            <p key={b} className="tl-note warn" role="alert">
              {b}
            </p>
          ))}
          {podBlocked && otherBlockers.length === 0 ? (
            <Fld label="Why invoice it without the POD?" hint="Recorded in the audit trail with this invoice. Add the POD instead when you have it.">
              <input value={pod.reason} onChange={(e) => setPod({ reason: e.target.value })} maxLength={300} placeholder="Customer takes the POD by portal" />
            </Fld>
          ) : null}
          {cautions.map((c) => (
            <p key={c} className="tl-note">
              {c}
            </p>
          ))}
          <DraftNote draft={kept} what="this invoice" />
          <div className="dlg-two">
            <Fld label="Invoice number" error={errors.number}>
              <input value={f.number} onChange={(e) => setF({ ...f, number: e.target.value })} autoComplete="off" />
            </Fld>
            <Fld label="Pay terms (days)" error={errors.terms} hint={`${dueDay ? `Due ${shortDate(dueDay)}. ` : ""}Blank uses ${termsLabel(context.defaultTerms)}.`}>
              <input inputMode="numeric" value={f.terms} onChange={(e) => setF({ ...f, terms: e.target.value })} />
            </Fld>
          </div>
          <Fld label="Invoice date" error={errors.date} hint="Only when it went to the customer before today. Never before delivery.">
            <DateInput type="date" value={f.date ?? ""} max={nowLocal().slice(0, 10)} onChange={(e) => setF({ ...f, date: e.target.value })} />
          </Fld>
          <div className="dlg-row" role="group" aria-label="Common terms">
            {[15, 30, 45, 0].map((d) => (
              <button key={d} type="button" className={`tl-btn sm${termsDays === d ? " primary" : ""}`} aria-pressed={termsDays === d} onClick={() => setF({ ...f, terms: String(d) })}>
                {termsLabel(d)}
              </button>
            ))}
          </div>
          {context.detention > 0 ? (
            <label className="dlg-check">
              <input type="checkbox" checked={f.detention} onChange={(e) => setF({ ...f, detention: e.target.checked })} /> Add {usd(context.detention, 2)} of detention
            </label>
          ) : null}
          <div className="dlg-two">
            <Fld label="Lumper ($)" error={errors.lumper}>
              <input inputMode="decimal" value={f.lumper} onChange={(e) => setF({ ...f, lumper: e.target.value })} />
            </Fld>
            <Fld label="Layover ($)" error={errors.layover}>
              <input inputMode="decimal" value={f.layover} onChange={(e) => setF({ ...f, layover: e.target.value })} />
            </Fld>
          </div>
          <div className="dlg-two">
            <Fld label="Another charge, for" error={errors.otherLabel}>
              <input value={f.otherLabel} onChange={(e) => setF({ ...f, otherLabel: e.target.value })} autoComplete="off" />
            </Fld>
            <Fld label="Amount ($)" error={errors.other}>
              <input inputMode="decimal" value={f.other} onChange={(e) => setF({ ...f, other: e.target.value })} />
            </Fld>
          </div>
          <dl className="rc-facts">
            {preview.ok
              ? preview.value.lines.map((l) => (
                  <div key={l.label}>
                    <dt>{l.label}</dt>
                    <dd>{usd(l.amount, 2)}</dd>
                  </div>
                ))
              : null}
            <div>
              <dt>
                <b>Total due</b>
              </dt>
              <dd>
                <b>{preview.ok ? usd(preview.value.total, 2) : "—"}</b>
              </dd>
            </div>
          </dl>
        </form>
      </Modal>
    </>
  );
}

// ── Payment ────────────────────────────────────────────────────────────────────────────────────

/** Mark an invoice paid with what came in. A payment that is not the invoice total is recorded as it came, and says by how much it differs. */
export function PaidDialog({
  loadId,
  invoiceId,
  invoiceNumber,
  billed,
  owing,
  canWriteOff = true,
  tz,
  size = "primary",
  buttonLabel,
  defaultShortCode,
  defaultOpen
}: {
  loadId: string;
  /** Set when paying a supplemental invoice record directly instead of updating the parent load. */
  invoiceId?: string;
  invoiceNumber: string | null;
  billed: number;
  owing?: number;
  /** Writing a shortfall off is an admin's: without it the dialog only offers to keep the balance open. */
  canWriteOff?: boolean;
  tz?: string;
  size?: "primary" | "sm";
  buttonLabel?: string;
  defaultShortCode?: ShortCode;
  defaultOpen?: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const zone = tz ?? activeTz();
  // What is still owed: the whole invoice, or what is left of it after part payments.
  const due = owing ?? billed;
  const received = Math.round((billed - due) * 100) / 100;
  const startWriteOff = Boolean(defaultOpen && canWriteOff && defaultShortCode);
  const [open, setOpen] = React.useState(startWriteOff);
  // What is typed is kept until the payment is recorded.
  const [{ amount, paidOn, method, shortAction, shortReason, overLabel, overWay, reference, payer, shortCode }, setPaid, draft] = useDraft<{ amount: string; paidOn: string; method: string; shortAction: "balance" | "writeoff"; shortReason: string; overLabel: string; overWay: "supplemental" | "credit"; reference: string; payer: string; shortCode: ShortCode | "" }>(`paid:${invoiceId ?? loadId}`, {
    amount: startWriteOff && due > 0 ? "0.00" : due.toFixed(2),
    paidOn: nowLocal(zone).slice(0, 10),
    method: "",
    shortAction: startWriteOff ? "writeoff" : "balance",
    shortReason: "",
    overLabel: "",
    overWay: "supplemental",
    reference: "",
    payer: "",
    shortCode: startWriteOff && defaultShortCode ? defaultShortCode : ""
  });
  React.useEffect(() => {
    if (defaultOpen && canWriteOff && defaultShortCode) {
      setOpen(true);
      setPaid((p) => ({
        ...p,
        shortAction: "writeoff",
        shortCode: defaultShortCode,
        amount: p.amount === due.toFixed(2) && due > 0 ? "0.00" : p.amount
      }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defaultOpen, defaultShortCode, canWriteOff]);
  const setAmount = (v: string) => setPaid((p) => ({ ...p, amount: v }));
  const setPaidOn = (v: string) => setPaid((p) => ({ ...p, paidOn: v }));
  const setMethod = (v: string) => setPaid((p) => ({ ...p, method: v }));
  const setShortAction = (v: "balance" | "writeoff") => setPaid((p) => ({ ...p, shortAction: v }));
  const setShortReason = (v: string) => setPaid((p) => ({ ...p, shortReason: v }));
  const setOverLabel = (v: string) => setPaid((p) => ({ ...p, overLabel: v }));
  const setOverWay = (v: "supplemental" | "credit") => setPaid((p) => ({ ...p, overWay: v }));
  const setReference = (v: string) => setPaid((p) => ({ ...p, reference: v }));
  const setPayer = (v: string) => setPaid((p) => ({ ...p, payer: v }));
  const setShortCode = (v: ShortCode | "") => setPaid((p) => ({ ...p, shortCode: v }));
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  // Left blank, the amount is what is owed (the server reads it the same way). Read as the server reads it (typedPayment): "$1,200" is 1200, and "1e3" or "0x10" is not an amount.
  const typedAmount = typedPayment(amount);
  const typed = typedAmount.ok ? (typedAmount.amount ?? due) : Number.NaN;
  const diff = Number.isFinite(typed) ? Math.round((typed - due) * 100) / 100 : 0;
  // More than is owed is never "paid over": the invoice takes what it is owed and the extra is billed as a supplemental line, named here, or kept as the customer's credit (Invoices
  // review 3.2). A stray extra zero is caught the same way: one of the two has to be picked.
  const asCredit = diff > 0 && overWay === "credit";
  const extra = { reference, payer, shortCode, ...(diff > 0 ? (asCredit ? { overCredit: true } : { overLabel }) : {}) };
  const overMissing = diff > 0 && !asCredit && overLabel.trim().length < 2;

  async function pay() {
    setMessage(null);
    setBusy(true);
    const got = await tried(() =>
      invoiceId
        ? paySupplementalAction(invoiceId, amount, paidOn, method, shortAction, shortReason, extra)
        : paidAction(loadId, amount, paidOn, method, shortAction, shortReason, extra)
    );
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    const out = got.value;
    if (out.ok) {
      draft.saved();
      setOpen(false);
      toast(
        out.balance != null
          ? { text: `Part payment recorded. ${usd(out.balance, 2)} is still owed.`, tone: "ok" }
          : out.credit
            ? { text: `Paid. The extra ${usd(out.credit, 2)} is kept as the customer's credit.`, tone: "ok" }
            : out.supplemental && out.difference
              ? { text: `Paid. The extra ${usd(out.difference, 2)} is billed and paid on ${out.supplemental}.`, tone: "ok" }
              : { text: out.difference ? `Paid, ${usd(Math.abs(out.difference), 2)} written off.` : "Marked paid.", tone: out.difference && out.difference < 0 ? "bad" : "ok" }
      );
      router.refresh();
    } else setMessage(out.error ?? "That could not be recorded.");
  }

  return (
    <>
      <button
        type="button"
        className={`tl-btn ${size === "sm" ? "sm" : "primary"}`}
        aria-label={invoiceNumber ? `${buttonLabel ?? (received > 0 ? "Record a payment" : "Mark paid")} on ${invoiceNumber}` : undefined}
        onClick={() => {
          setMessage(null);
          setOpen(true);
        }}>
        {buttonLabel ?? (received > 0 ? "Record a payment" : "Mark paid")}
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        eyebrow={invoiceNumber ?? "Invoice"}
        title="What came in?"
        footer={
          <>
            <button type="button" className="tl-btn" onClick={() => setOpen(false)}>
              Back
            </button>
            {message ? <span className="tl-note warn u-push" role="alert">{message}</span> : null}
            <button type="button" className="tl-btn primary" disabled={busy || overMissing} onClick={() => void pay()}>
              Record the payment
            </button>
          </>
        }>
        <form
          className="dlg-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && !overMissing) void pay();
          }}>
          <Fld label="Amount received ($)" error={typedAmount.ok ? undefined : typedAmount.error} hint={received > 0 ? `The invoice is ${usd(billed, 2)}; ${usd(received, 2)} has come in, so ${usd(due, 2)} is owed.` : `The invoice is ${usd(billed, 2)}.`}>
            <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus />
          </Fld>
          <div className="dlg-two">
            <Fld label="Paid on" hint={`Date in ${clockName(zone)}. Change it to enter an earlier payment.`}>
              <DateInput type="date" value={paidOn} max={nowLocal(zone).slice(0, 10)} onChange={(e) => setPaidOn(e.target.value)} />
            </Fld>
            <Fld label="How" hint="Optional.">
              <select value={method} onChange={(e) => setMethod(e.target.value)}>
                <option value="">Not recorded</option>
                {PAID_METHODS.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                  </option>
                ))}
              </select>
            </Fld>
          </div>
          <div className="dlg-two">
            <Fld label="Reference" hint="Optional. The check number, ACH trace or remittance id.">
              <input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={80} />
            </Fld>
            <Fld label="Paid by" hint="Optional. Only when not the customer billed (a factor, a quick-pay service).">
              <input value={payer} onChange={(e) => setPayer(e.target.value)} maxLength={120} />
            </Fld>
          </div>
          {diff < 0 ? (
            <fieldset className="dlg-choice" style={{ border: 0, padding: 0, margin: 0 }}>
              <legend className="tl-note warn">That is {usd(Math.abs(diff), 2)} short of what is owed. What should happen to the {usd(Math.abs(diff), 2)}?</legend>
              <label style={{ display: "block", margin: "6px 0" }}>
                <input type="radio" name="short" checked={shortAction === "balance"} onChange={() => setShortAction("balance")} /> Keep it open: {usd(Math.abs(diff), 2)} stays owed, and the invoice keeps ageing
              </label>
              {canWriteOff ? (
                <label style={{ display: "block", margin: "6px 0" }}>
                  <input type="radio" name="short" checked={shortAction === "writeoff"} onChange={() => setShortAction("writeoff")} /> Close the invoice and write the {usd(Math.abs(diff), 2)} off
                </label>
              ) : (
                <p className="tl-sub" style={{ margin: "6px 0" }}>Writing it off is for an admin. Keep it open here, and ask one to close it.</p>
              )}
              {canWriteOff && shortAction === "writeoff" ? (
                <Fld label="What kind of short pay?" hint="Counted in reports.">
                  <select value={shortCode} onChange={(e) => setShortCode(e.target.value as ShortCode | "")}>
                    <option value="">Not said</option>
                    {SHORT_CODES.map((c) => (
                      <option key={c} value={c}>
                        {SHORT_CODE_LABEL[c]}
                      </option>
                    ))}
                  </select>
                </Fld>
              ) : null}
              {canWriteOff && shortAction === "writeoff" ? (
                <Fld label="Why is it written off?" hint="Required. The customer's deduction, a damage claim, a negotiated discount. It goes in the audit trail.">
                  <input value={shortReason} onChange={(e) => setShortReason(e.target.value)} maxLength={200} />
                </Fld>
              ) : null}
            </fieldset>
          ) : diff > 0 ? (
            <fieldset className="dlg-choice" style={{ border: 0, padding: 0, margin: 0 }}>
              <legend className="tl-note warn">
                That is {usd(diff, 2)} more than is owed. The invoice takes the {usd(due, 2)} it is owed. What should happen to the {usd(diff, 2)}? Or type what is owed.
              </legend>
              <label style={{ display: "block", margin: "6px 0" }}>
                <input type="radio" name="over" checked={overWay === "supplemental"} onChange={() => setOverWay("supplemental")} /> Bill it as a supplemental invoice, paid by this same payment
              </label>
              <label style={{ display: "block", margin: "6px 0" }}>
                <input type="radio" name="over" checked={overWay === "credit"} onChange={() => setOverWay("credit")} /> Keep it as the customer&apos;s credit, to spend on their next invoices or give back
              </label>
              {overWay === "supplemental" ? (
                <Fld label={`What was the ${usd(diff, 2)} for?`} hint="The line on the supplemental invoice.">
                  <input value={overLabel} onChange={(e) => setOverLabel(e.target.value)} maxLength={80} placeholder="Detention paid by the customer" />
                </Fld>
              ) : (
                <p className="tl-sub" style={{ margin: "6px 0" }}>
                  It shows on the customer&apos;s page, where it can be marked refunded. Apply a payment can spend it on their open invoices.
                </p>
              )}
            </fieldset>
          ) : null}
        </form>
      </Modal>
    </>
  );
}
