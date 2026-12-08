"use client";

import type { UnitUse } from "@/lib/plans";
import { AtLimit, countText } from "./plan-limit";
import { TruckPicker } from "./truck-picker";
import Link from "next/link";
import { useRouter } from "next/navigation";
import React from "react";
import { saveCostProfileAction, saveDriverAction, saveDriverTaxAction, saveTruckAction, setDriverActiveAction, setFreightFiguresAction, setTruckArchivedAction } from "@/app/(desk)/actions";
import { readDecimal } from "@/lib/numbers";
import { CDL_CLASSES, DEFAULT_BURDEN_PERCENT, DEFAULT_CARRIER_CUT_PERCENT, FUEL_TYPES, PAY_KINDS, PROFILE_FIELDS, TRUCK_TYPES, canonicalTruckType, industryValues, normalizeVin, VIN_FORMAT, vinCheckDigitOk, previewOf, profileField, profileSummary, profileWarnings, readChoices, truckMpg, typicalBands, validateDriver, validateDriverTax, validateProfile, validateTruck, type DriverTaxValues, type DriverValues, type ProfileChoices, type ProfileErrorKey, type ProfileKey, type ProfileNumbers, type ProfileValues, type TruckValues } from "@/lib/fleet-forms";
import { pickMake, pickModel, specFill, truckMakes, truckModels, truckYears, withCurrent } from "@/lib/truck-specs";
import { RATE_CON_BASIS } from "@/lib/pay";
import { isPayArrangement, PAY_ARRANGEMENTS, PAY_ARRANGEMENT_LABEL, payKindsForArrangement, type PayArrangement } from "@/lib/pay-arrangement";
import { AddressInput } from "./address-input";
import { COST_ARCHETYPES } from "@/truelane/lib/domain/costArchetype";
import type { CostProfileMathInput } from "@/truelane/lib/domain/calculators";
import { deltaOf } from "@/lib/kpi-view";
import { perMile, usd } from "@/lib/desk-format";
import { DeltaChip } from "./kpi/parts";
import { ConfirmDialog, Modal } from "./kit/modal";
import { fuelKindOf } from "@/lib/eia";
import { useToast } from "./kit/toast";
import { LiveFuelPrice } from "./live-fuel-price";
import { DraftNote, useDraft, type DraftControls } from "./kit/use-draft";
import { DateInput } from "./date-input";
import { activeTz } from "@/lib/tz";
import { useTerminalNames } from "./terminal-names";
import { POSTAL_STATES, TAX_CLASSIFICATIONS, TIN_STATUSES, TIN_TYPES } from "@/lib/form1099";
import { LICENSE_NEED_LABEL, LICENSE_NEEDS, type LicenseNeed } from "@/lib/clearance";

// ── Small pieces ───────────────────────────────────────────────────────────────────────────────

function Field({ label, error, children, hint }: { label: string; error?: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="tl-field">
      {label}
      {children}
      {hint ? <span className="th-hint">{hint}</span> : null}
      {error ? (
        <span className="th-err" role="alert">
          {error}
        </span>
      ) : null}
    </label>
  );
}

/**
 * Which validation messages to show now. A blank form says nothing until a field has been changed; pressing the button
 * then shows every message, so a form that will not save always says why.
 */
function useShownErrors<K extends string>() {
  const [touched, setTouched] = React.useState<K[]>([]);
  const [tried, setTried] = React.useState(false);
  return {
    touch: (k: K) => setTouched((t) => (t.includes(k) ? t : [...t, k])),
    tried: () => setTried(true),
    /** Something has been changed or the button pressed. */
    active: tried || touched.length > 0,
    reset: () => {
      setTouched([]);
      setTried(false);
    },
    filter: (all: Partial<Record<K, string>>): Partial<Record<K, string>> =>
      tried ? all : (Object.fromEntries(Object.entries(all).filter(([k]) => touched.includes(k as K))) as Partial<Record<K, string>>)
  };
}

// ── Drivers ────────────────────────────────────────────────────────────────────────────────────

export type DriverRow = { id: string; name: string; phone: string | null; email: string | null; cdlClass: string | null; cdlExpiry: string; medicalCardExpiry: string; truckId: string | null; truckName: string | null; payArrangement: string; payKind: string; payRate: string; terminal: string; carrierMc: string; carrierDot: string; licenseNeed: string; hiredOn: string; mvrReviewedOn: string; clearinghouseQueriedOn: string; active: boolean; onLoads: number; onLoadNumbers: string[]; /** Drivers plan 4.1: what the form opens with, from the server (server/tl/fleet.ts driverFormFingerprint). */ fingerprint?: string };

/**
 * `seesPay` false: the usual pay of a driver on file is not in the form (nor in what the page sent), and the server keeps it as it is. A new driver's can still be typed.
 * `fleetNeed`: the fleet's default for which papers a driver must have on file (Settings), named on the "Fleet default" choice.
 */
function DriverDialog({ open, onClose, driver, defaultArrangement = "company", seesPay = true, fleetNeed = "cdl" }: { open: boolean; onClose: () => void; driver?: DriverRow; defaultArrangement?: PayArrangement; seesPay?: boolean; fleetNeed?: LicenseNeed }) {
  const payShown = seesPay || !driver;
  const terminalNames = useTerminalNames();
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  const blank: Record<keyof DriverValues, string> = { name: "", phone: "", email: "", cdlClass: "A", cdlExpiry: "", medicalCardExpiry: "", assignedVehicleId: "", payArrangement: "", payKind: "", payRate: "", terminal: "", carrierMc: "", carrierDot: "", licenseNeed: "", hiredOn: "", mvrReviewedOn: "", clearinghouseQueriedOn: "" };
  const initial: Record<keyof DriverValues, string> & { fingerprint?: string } = driver ? { fingerprint: driver.fingerprint ?? "", name: driver.name, phone: driver.phone ?? "", email: driver.email ?? "", cdlClass: driver.cdlClass ?? "", cdlExpiry: driver.cdlExpiry, medicalCardExpiry: driver.medicalCardExpiry, assignedVehicleId: driver.truckId ?? "", payArrangement: driver.payArrangement, payKind: driver.payKind, payRate: driver.payRate, terminal: driver.terminal, carrierMc: driver.carrierMc, carrierDot: driver.carrierDot, licenseNeed: driver.licenseNeed, hiredOn: driver.hiredOn, mvrReviewedOn: driver.mvrReviewedOn, clearinghouseQueriedOn: driver.clearinghouseQueriedOn } : blank;
  // The fingerprint of what the form opened with rides in the draft with the typing (Drivers plan 4.1): a draft kept from before someone else's save is refused, not saved over it.
  const [values, setValues, draft] = useDraft<Record<keyof DriverValues, string> & { fingerprint?: string }>(`driver:${driver?.id ?? "new"}${payShown ? "" : ":no-pay"}`, initial);
  const [serverErrors, setServerErrors] = React.useState<Partial<Record<keyof DriverValues, string>>>({});
  const [message, setMessage] = React.useState("");
  const shown = useShownErrors<keyof DriverValues>();
  React.useEffect(() => {
    if (open) {
      setServerErrors({});
      setMessage("");
      shown.reset();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const check = validateDriver(values);
  const errors = { ...serverErrors, ...shown.filter(check.ok ? {} : check.errors) };
  const set = (k: keyof DriverValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    shown.touch(k);
    setValues((v) => ({ ...v, [k]: e.target.value }));
  };

  return (
    <Modal open={open} onClose={onClose} eyebrow={driver ? "Edit driver" : "New driver"} title={driver ? driver.name : "Add a driver"}>
      <DraftNote draft={draft} what="this driver" />
      <form
        className="dlg-form"
        onSubmit={(e) => {
          e.preventDefault();
          shown.tried();
          if (!check.ok) return;
          start(async () => {
            const out = await saveDriverAction(values, driver?.id ?? null);
            if (out.ok) {
              draft.saved();
              toast({ text: out.changed ? (driver ? `${values.name} saved.` : `${values.name} added.`) : "Nothing changed.", tone: "ok" });
              router.refresh();
              onClose();
            } else {
              setServerErrors(out.errors ?? {});
              setMessage(out.error ?? "");
            }
          });
        }}>
        <Field label="Name" error={errors.name}>
          <input data-autofocus value={values.name} onChange={set("name")} autoComplete="off" />
        </Field>
        <div className="dlg-two">
          <Field label="Phone" error={errors.phone}>
            <input value={values.phone} onChange={set("phone")} inputMode="tel" autoComplete="off" />
          </Field>
          <Field label="Email" error={errors.email}>
            <input value={values.email} onChange={set("email")} inputMode="email" autoComplete="off" />
          </Field>
        </div>
        <div className="dlg-two">
          <Field label="CDL class" error={errors.cdlClass}>
            <select value={values.cdlClass} onChange={set("cdlClass")}>
              <option value="">None</option>
              {CDL_CLASSES.map((c) => (
                <option key={c} value={c}>
                  Class {c}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Drives" error={errors.assignedVehicleId}>
            <TruckPicker
              id={values.assignedVehicleId}
              name={driver?.truckName ?? ""}
              invalid={values.assignedVehicleId === "?"}
              onPick={(id) => {
                shown.touch("assignedVehicleId");
                setValues((v) => ({ ...v, assignedVehicleId: id }));
              }}
            />
          </Field>
        </div>
        <Field label="Pay arrangement" error={errors.payArrangement} hint="Company drivers are W-2 employees, paid through payroll; contractors are 1099. After their first finalized statement, only Accounting or Admin can change this.">
          <select value={values.payArrangement} onChange={set("payArrangement")}>
            <option value="">Workspace default ({PAY_ARRANGEMENT_LABEL[defaultArrangement]})</option>
            {PAY_ARRANGEMENTS.map((a) => (
              <option key={a} value={a}>
                {PAY_ARRANGEMENT_LABEL[a]}
              </option>
            ))}
          </select>
        </Field>
        {payShown ? (
        <div className="dlg-two">
          <Field label="Usual pay" error={errors.payKind} hint="New loads start from it. The pay on a load can still be changed.">
            <select value={values.payKind} onChange={set("payKind")}>
              <option value="">Not set</option>
              {PAY_KINDS.filter((k) => payKindsForArrangement(isPayArrangement(values.payArrangement) ? values.payArrangement : defaultArrangement).includes(k.key as never) || k.key === values.payKind).map((k) => (
                <option key={k.key} value={k.key}>
                  {k.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label={`Rate${values.payKind ? ` (${PAY_KINDS.find((k) => k.key === values.payKind)?.unit})` : ""}`} error={errors.payRate} hint={values.payKind === "percent" ? `A share of ${RATE_CON_BASIS}.` : undefined}>
            <input value={values.payRate} onChange={set("payRate")} inputMode="decimal" autoComplete="off" disabled={!values.payKind} />
          </Field>
        </div>
        ) : null}
        <Field label="Papers needed" error={errors.licenseNeed} hint="What must be on file before they can take a load. A van or pickup driver may need neither; a typed date that has lapsed blocks either way.">
          <select value={values.licenseNeed} onChange={set("licenseNeed")}>
            <option value="">Fleet default ({LICENSE_NEED_LABEL[fleetNeed]})</option>
            {LICENSE_NEEDS.map((n) => (
              <option key={n} value={n}>
                {LICENSE_NEED_LABEL[n]}
              </option>
            ))}
          </select>
        </Field>
        <div className="dlg-two">
          <Field label="CDL good through" error={errors.cdlExpiry} hint="A card that has lapsed blocks assignments.">
            <DateInput type="date" value={values.cdlExpiry} onChange={set("cdlExpiry")} />
          </Field>
          <Field label="Medical card good through" error={errors.medicalCardExpiry}>
            <DateInput type="date" value={values.medicalCardExpiry} onChange={set("medicalCardExpiry")} />
          </Field>
        </div>
        <div className="dlg-three">
          <Field label="Hired" error={errors.hiredOn}>
            <DateInput type="date" value={values.hiredOn} onChange={set("hiredOn")} />
          </Field>
          <Field label="Last MVR review" error={errors.mvrReviewedOn} hint="Due every 12 months.">
            <DateInput type="date" value={values.mvrReviewedOn} onChange={set("mvrReviewedOn")} />
          </Field>
          <Field label="Last Clearinghouse query" error={errors.clearinghouseQueriedOn} hint="Due every 12 months for a CDL driver.">
            <DateInput type="date" value={values.clearinghouseQueriedOn} onChange={set("clearinghouseQueriedOn")} />
          </Field>
        </div>
        <Field label="Home terminal" error={errors.terminal} hint="Their home base, not a limit: any driver can be given a load from anywhere. An admin adds terminals in Settings.">
          <select value={values.terminal} onChange={set("terminal")}>
            <option value="">None</option>
            {(terminalNames.includes(values.terminal) || !values.terminal ? terminalNames : [...terminalNames, values.terminal]).map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </Field>
        <div className="dlg-two">
          <Field label="Carrier MC" error={errors.carrierMc} hint="Only if they drive under their own authority.">
            <input value={values.carrierMc} onChange={set("carrierMc")} inputMode="numeric" autoComplete="off" />
          </Field>
          <Field label="Carrier DOT" error={errors.carrierDot}>
            <input value={values.carrierDot} onChange={set("carrierDot")} inputMode="numeric" autoComplete="off" />
          </Field>
        </div>
        {message ? (
          <p className="tl-note warn" role="alert">
            {message}
          </p>
        ) : null}
        <div className="dlg-actions">
          <button type="button" className="tl-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="tl-btn primary" disabled={pending} aria-busy={pending || undefined}>
            {pending ? "Saving…" : driver ? "Save driver" : "Add driver"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * A driver's 1099 tax profile (the billing office's: the action checks payout). Only the last four digits of an SSN or EIN are ever typed here: a box that gets more than four digits is
 * emptied at once, so a full number never sits in the form, its draft or the browser's storage, and the server refuses it again.
 */
const TIN_FULL_ERROR = "Only the last four digits. Never type the full number here: it stays with the payroll company.";

function DriverTaxDialog({ open, onClose, driverId, driverName, initial }: { open: boolean; onClose: () => void; driverId: string; driverName: string; initial: DriverTaxValues & { fingerprint?: string } }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  // The fingerprint of what the form opened with is kept in the draft with the typing (Drivers plan 4.1).
  const [values, setValues, draft] = useDraft<DriverTaxValues & { fingerprint?: string }>(`driver-tax:${driverId}`, initial);
  const [serverErrors, setServerErrors] = React.useState<Partial<Record<keyof DriverTaxValues, string>>>({});
  const [tinRefused, setTinRefused] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const shown = useShownErrors<keyof DriverTaxValues>();
  React.useEffect(() => {
    if (open) {
      setServerErrors({});
      setMessage("");
      setTinRefused(false);
      shown.reset();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const check = validateDriverTax(values);
  const errors = { ...serverErrors, ...shown.filter(check.ok ? {} : check.errors), ...(tinRefused ? { tinLast4: TIN_FULL_ERROR } : {}) };
  const set = (k: keyof DriverTaxValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    shown.touch(k);
    let next = e.target.value;
    if (k === "tinLast4") {
      const tooMany = next.replace(/\D/g, "").length > 4;
      setTinRefused(tooMany);
      if (tooMany) next = "";
    }
    setValues((v) => ({ ...v, [k]: next }));
  };

  return (
    <Modal open={open} onClose={onClose} eyebrow="Payroll and tax" title={driverName}>
      <DraftNote draft={draft} what="this payroll and tax profile" />
      <form
        className="dlg-form"
        onSubmit={(e) => {
          e.preventDefault();
          shown.tried();
          if (!check.ok) return;
          start(async () => {
            const out = await saveDriverTaxAction(values, driverId);
            if (out.ok) {
              draft.saved();
              toast({ text: out.changed ? `${driverName}'s payroll and tax profile saved.` : "Nothing changed.", tone: "ok" });
              router.refresh();
              onClose();
            } else {
              setServerErrors(out.errors ?? {});
              setMessage(out.error ?? "");
            }
          });
        }}>
        <Field label="Payroll id" error={errors.payrollEmployeeId} hint="What the payroll company calls them. One driver per id; it cannot change while a statement is with payroll.">
          <input data-autofocus value={values.payrollEmployeeId} onChange={set("payrollEmployeeId")} autoComplete="off" maxLength={60} />
        </Field>
        <Field label="Tax classification" error={errors.taxClassification} hint="Line 3 of their W-9. A corporation (C or S, or an LLC taxed as one) is generally exempt from a 1099.">
          <select value={values.taxClassification} onChange={set("taxClassification")}>
            <option value="">Not collected</option>
            {TAX_CLASSIFICATIONS.map((t) => (
              <option key={t.key} value={t.key}>
                {t.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Legal name" error={errors.legalName} hint="As on their W-9: a person's name, or their company's.">
          <input value={values.legalName} onChange={set("legalName")} autoComplete="off" maxLength={120} />
        </Field>
        <div className="dlg-two">
          <Field label="TIN type" error={errors.tinType}>
            <select value={values.tinType} onChange={set("tinType")}>
              <option value="">Not set</option>
              {TIN_TYPES.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.label}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Last four digits" error={errors.tinLast4} hint="Only the last four. The full number stays with the payroll company.">
            <input value={values.tinLast4} onChange={set("tinLast4")} inputMode="numeric" autoComplete="off" />
          </Field>
          <Field label="TIN status" error={errors.tinStatus}>
            <select value={values.tinStatus} onChange={set("tinStatus")}>
              {TIN_STATUSES.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="Mailing address" error={errors.taxAddressLine1} hint="Where the 1099 is mailed.">
          <input value={values.taxAddressLine1} onChange={set("taxAddressLine1")} autoComplete="off" maxLength={120} />
        </Field>
        <Field label="Address line 2" error={errors.taxAddressLine2}>
          <input value={values.taxAddressLine2} onChange={set("taxAddressLine2")} autoComplete="off" maxLength={120} />
        </Field>
        <div className="dlg-two">
          <Field label="City" error={errors.taxCity}>
            <input value={values.taxCity} onChange={set("taxCity")} autoComplete="off" maxLength={60} />
          </Field>
          <Field label="State" error={errors.taxState}>
            <select value={values.taxState} onChange={set("taxState")}>
              <option value="">Pick</option>
              {POSTAL_STATES.map((st) => (
                <option key={st} value={st}>
                  {st}
                </option>
              ))}
            </select>
          </Field>
          <Field label="ZIP" error={errors.taxZip}>
            <input value={values.taxZip} onChange={set("taxZip")} inputMode="numeric" autoComplete="off" maxLength={10} />
          </Field>
        </div>
        {message ? (
          <p className="tl-note warn" role="alert">
            {message}
          </p>
        ) : null}
        <div className="dlg-actions">
          <button type="button" className="tl-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="tl-btn primary" disabled={pending} aria-busy={pending || undefined}>
            {pending ? "Saving…" : "Save tax profile"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function DriverTaxEdit({ driverId, driverName, initial }: { driverId: string; driverName: string; initial: DriverTaxValues & { fingerprint?: string } }) {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <button type="button" className="tl-btn ghost sm" onClick={() => setOpen(true)}>
        Edit payroll and tax
      </button>
      <DriverTaxDialog open={open} onClose={() => setOpen(false)} driverId={driverId} driverName={driverName} initial={initial} />
    </>
  );
}

export function AddDriver({ use, defaultArrangement = "company", fleetNeed = "cdl" }: { use?: UnitUse; defaultArrangement?: PayArrangement; fleetNeed?: LicenseNeed }) {
  const [open, setOpen] = React.useState(false);
  if (use?.full) return <AtLimit use={use} label="Add a driver" />;
  return (
    <>
      <button type="button" className="tl-btn primary" onClick={() => setOpen(true)}>
        Add a driver{countText(use)}
      </button>
      <DriverDialog open={open} onClose={() => setOpen(false)} defaultArrangement={defaultArrangement} fleetNeed={fleetNeed} />
    </>
  );
}

/** The switch on the payroll and tax card: a percent-paid contractor's statements carry what their loads were rated at (49 CFR 376.12(g)). */
export function FreightFiguresSwitch({ driverId, on, canEdit }: { driverId: string; on: boolean; canEdit: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  return (
    <>
      {on ? "On their statements" : <span className="dim">Not on their statements</span>}
      {canEdit ? (
        <>
          {" "}
          <button
            type="button"
            className="tl-btn ghost sm"
            disabled={pending}
            title="Each percent-paid load's rate, fuel surcharge and accessorials, on the PDF and on their phone. Customer names are left off."
            onClick={() =>
              start(async () => {
                const out = await setFreightFiguresAction(driverId, !on);
                toast(out.ok ? { text: on ? "Freight bill figures taken off their statements." : "Freight bill figures put on their statements.", tone: "ok" } : { text: out.error, tone: "bad" });
                if (out.ok) router.refresh();
              })
            }>
            {on ? "Turn off" : "Turn on"}
          </button>
        </>
      ) : null}
    </>
  );
}

/** Edit, and take out of service or bring back. A driver on an open load shows that and cannot be taken out until they are off it. */
/** `list`: in a table the row opens the driver, so only Edit is there (and Reactivate on one out of service); taking someone out of service is on their page. */
export function DriverRowActions({ driver, list = false, defaultArrangement = "company", seesPay = false, fleetNeed = "cdl" }: { driver: DriverRow; list?: boolean; defaultArrangement?: PayArrangement; seesPay?: boolean; fleetNeed?: LicenseNeed }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [pending, start] = React.useTransition();
  const locked = driver.active && driver.onLoads > 0;
  // Asked only when the fleet holds escrow for them (settlements plan 3.3): the day the lease ended, from which it is due back. Kept until it is used.
  const [leaseOpen, setLeaseOpen] = React.useState(false);
  const [leaseError, setLeaseError] = React.useState("");
  const [leaseEnd, setLeaseEnd, leaseKept] = useDraft(`lease-end:${driver.id}`, new Date().toLocaleDateString("en-CA", { timeZone: activeTz() }));
  // Drivers plan 4.3 (Chris: required): why they are taken out of service, asked first and written on the audit row. Kept for the lease-end step when the fleet holds escrow.
  const [reasonOpen, setReasonOpen] = React.useState(false);
  const reasonRef = React.useRef("");
  const reasonDraft = React.useRef<DraftControls | null>(null);
  const toggle = (active: boolean, leaseEndedOn: string | null = null, reason: string | null = null) =>
    new Promise<boolean>((resolve) =>
      start(async () => {
        const out = await setDriverActiveAction(driver.id, active, leaseEndedOn, reason);
        if (!out.ok) {
          if (out.code === "lease_end") {
            setReasonOpen(false);
            setLeaseError(leaseEndedOn == null ? "" : out.error);
            setLeaseOpen(true);
            // The reason stays in its draft until the lease day goes through too.
            resolve(false);
            return;
          }
          toast({ text: out.error, tone: "bad" });
          resolve(false);
          return;
        }
        resolve(true);
        if (!active) reasonDraft.current?.saved();
        if (leaseEndedOn != null) leaseKept.saved();
        setReasonOpen(false);
        setLeaseOpen(false);
        router.refresh();
      if (out.phone === "not_unlinked") {
        toast({ text: `${driver.name} taken out of service. The phone link could not be reached, so their phone is still linked: the desk ends it when the link is back, or a driver manager can end it on the driver page.`, tone: "bad", ms: 12000 });
        return;
      }
      const undo = {
        label: "Undo",
        run: async () => {
          const undone = await setDriverActiveAction(driver.id, !active, leaseEndedOn, active ? "Brought back by mistake: undone" : null);
          if (!undone.ok) toast({ text: undone.error, tone: "bad" });
          router.refresh();
        }
      };
      toast({
        text: active ? `${driver.name} is back in service.` : out.phone === "unlinked" ? `${driver.name} taken out of service and their phone unlinked. A new code links it again if they come back.` : `${driver.name} taken out of service.`,
        tone: "ok",
        // Bringing them back does not bring the phone link back, so there is no one-click undo once it has ended.
        ...(out.phone === "unlinked" ? {} : { action: undo })
      });
      })
    );
  return (
    <div className="row-actions">
      {locked && !list ? (
        <span className="tl-chip info" title={`On ${driver.onLoadNumbers.join(", ")}`}>
          On {driver.onLoads} {driver.onLoads === 1 ? "load" : "loads"}
        </span>
      ) : null}
      <button type="button" className="tl-btn ghost sm" onClick={() => setOpen(true)}>
        Edit
      </button>
      {driver.active ? (
        list ? null : (
          <button type="button" className="tl-btn ghost sm" disabled={pending || locked} title={locked ? "Take them off their open loads first" : undefined} onClick={() => setReasonOpen(true)}>
            Deactivate
          </button>
        )
      ) : (
        <button type="button" className="tl-btn sm" disabled={pending} onClick={() => void toggle(true)}>
          Reactivate
        </button>
      )}
      <ConfirmDialog
        open={reasonOpen}
        onClose={() => !pending && setReasonOpen(false)}
        onConfirm={(reason) => {
          reasonRef.current = reason;
          return toggle(false, null, reason);
        }}
        eyebrow="Take out of service"
        title={driver.name}
        confirmLabel={pending ? "Saving…" : "Deactivate"}
        destructive
        askReason
        draftKey={`deactivate-reason:${driver.id}`}
        draftRef={reasonDraft}>
        <p className="tl-note">They cannot be given a load until they are brought back. Say why: it goes in the change log.</p>
      </ConfirmDialog>
      <Modal open={leaseOpen} onClose={() => !pending && setLeaseOpen(false)} eyebrow="Take out of service" title={driver.name}>
        <form
          className="dlg-form"
          onSubmit={(e) => {
            e.preventDefault();
            void toggle(false, leaseEnd, reasonRef.current);
          }}>
          <p className="tl-note">Escrow is held for {driver.name}. It is due back within 45 days of the day their lease ended (49 CFR 376.12(k)(6)).</p>
          <Field label="Lease ended on" error={leaseError || undefined}>
            <DateInput type="date" value={leaseEnd} onChange={(e) => setLeaseEnd(e.target.value)} />
          </Field>
          <div className="dlg-actions">
            <button type="button" className="tl-btn" disabled={pending} onClick={() => setLeaseOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="tl-btn primary" disabled={pending} aria-busy={pending || undefined}>
              {pending ? "Saving…" : "Deactivate"}
            </button>
          </div>
        </form>
      </Modal>
      <DriverDialog open={open} onClose={() => setOpen(false)} driver={driver} defaultArrangement={defaultArrangement} seesPay={seesPay} fleetNeed={fleetNeed} />
    </div>
  );
}

// ── Trucks ─────────────────────────────────────────────────────────────────────────────────────

type TruckErrors = Partial<Record<keyof TruckValues, string>>;

/** Trucks plan 1.5: the terminals this person may put a truck in (the active list, held to their limit), from the server page. Limited: no "None". */
export type TruckTerminals = { names: readonly string[]; limited: boolean };

/** Trucks plan 4.1 (Q4): a well-formed VIN whose 9th character is not its check digit is saved, with a word to check it. */
function vinHint(raw: string): string | undefined {
  const vin = normalizeVin(raw);
  // A malformed one has its error at the field; the hint would only say it again.
  if (!vin) return "17 letters and digits, from the title or the door frame.";
  if (!VIN_FORMAT.test(vin)) return undefined;
  return vinCheckDigitOk(vin) ? undefined : "The 9th character is not the check digit this VIN should carry. It saves; check it against the title.";
}

function TruckFields({ values, set, errors, onMake, onModel, terminals }: { values: Record<keyof TruckValues, string>; set: (k: keyof TruckValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => void; errors: TruckErrors; onMake: (make: string) => void; onModel: (model: string) => void; terminals: TruckTerminals }) {
  // A truck that is not in the phone's list is typed in. A stored make or model that is not in the list opens as typing, so editing it shows what is there.
  const [typeMake, setTypeMake] = React.useState(values.make !== "" && !truckMakes().includes(values.make));
  const [typeModel, setTypeModel] = React.useState(values.model !== "" && !truckModels(values.make).includes(values.model));
  const makeBox = React.useRef<HTMLInputElement>(null);
  const modelBox = React.useRef<HTMLInputElement>(null);
  // A make that is not listed has no models to choose from, so its model is typed too.
  const modelTyped = typeMake || typeModel;
  const makes = truckMakes();
  const models = truckModels(values.make);
  // A year is picked only when the dataset has years for this model; otherwise it is typed (a one-item list made of what was typed would swallow the keyboard).
  const listedYears = truckYears(values.make, values.model);
  const years = withCurrent(listedYears, values.year === "" || Number.isNaN(Number(values.year)) ? "" : Number(values.year));
  const known = specFill(values.make, values.model);
  const modelHint = known ? "Type, miles per gallon, payload and cargo size fill in from this model. Change any that are not right for this truck." : values.model ? "No specs on file for this one. Enter them below." : undefined;
  const makeHint = typeMake ? "Not in the list? Type the make and model, then enter the specs below." : undefined;
  const typeIn = (which: "make" | "model") => {
    if (which === "make") {
      onMake("");
      setTypeMake(true);
      setTimeout(() => makeBox.current?.focus(), 0);
    } else {
      onModel("");
      setTypeModel(true);
      setTimeout(() => modelBox.current?.focus(), 0);
    }
  };
  const backToList = (which: "make" | "model") => {
    if (which === "make") {
      onMake("");
      setTypeMake(false);
      setTypeModel(false);
    } else {
      onModel("");
      setTypeModel(false);
    }
  };
  const NOT_LISTED = "__not_listed__";
  return (
    <>
      <div className="dlg-two">
        <Field label="Name" error={errors.name}>
          <input data-autofocus value={values.name} onChange={set("name")} placeholder="Unit 104" autoComplete="off" />
        </Field>
        <Field label="VIN" error={errors.vin} hint={vinHint(values.vin)}>
          <input value={values.vin} onChange={set("vin")} maxLength={24} autoComplete="off" spellCheck={false} />
        </Field>
      </div>
      <div className="dlg-two">
        <Field label="Make" error={errors.make} hint={makeHint}>
          {typeMake ? (
            <>
              <input ref={makeBox} value={values.make} onChange={set("make")} placeholder="Make" autoComplete="off" />
              <button type="button" className="tl-btn sm u-mt6" onClick={() => backToList("make")}>
                Pick from the list instead
              </button>
            </>
          ) : (
            <select value={values.make} onChange={(e) => (e.target.value === NOT_LISTED ? typeIn("make") : onMake(e.target.value))}>
              <option value="">Not set</option>
              {makes.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
              <option value={NOT_LISTED}>Not listed, type it in</option>
            </select>
          )}
        </Field>
        <Field label="Model" error={errors.model} hint={modelHint}>
          {modelTyped ? (
            <>
              <input ref={modelBox} value={values.model} onChange={set("model")} placeholder="Model" autoComplete="off" />
              {!typeMake ? (
                <button type="button" className="tl-btn sm u-mt6" onClick={() => backToList("model")}>
                  Pick from the list instead
                </button>
              ) : null}
            </>
          ) : (
            <select value={values.model} onChange={(e) => (e.target.value === NOT_LISTED ? typeIn("model") : onModel(e.target.value))} disabled={values.make === ""}>
              <option value="">{values.make === "" ? "Pick a make first" : "Not set"}</option>
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
              <option value={NOT_LISTED}>Not listed, type it in</option>
            </select>
          )}
        </Field>
      </div>
      <div className="dlg-two">
        <Field label="Year" error={errors.year}>
          {listedYears.length > 0 ? (
            <select value={values.year} onChange={set("year")}>
              <option value="">Not set</option>
              {years.map((y) => (
                <option key={y} value={String(y)}>
                  {y}
                </option>
              ))}
            </select>
          ) : (
            <input value={values.year} onChange={set("year")} inputMode="numeric" placeholder="2022" autoComplete="off" />
          )}
        </Field>
        <Field label="Type" error={errors.type}>
          <select value={values.type} onChange={set("type")}>
            <option value="">Not set</option>
            {TRUCK_TYPES.map((t) => (
              <option key={t.key} value={t.key}>
                {t.label}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div className="dlg-two">
        <Field label="Fuel" error={errors.fuelType}>
          <select value={values.fuelType} onChange={set("fuelType")}>
            <option value="">Not set</option>
            {FUEL_TYPES.map((t) => (
              <option key={t.key} value={t.key}>
                {t.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Miles per gallon" error={errors.mpg} hint="Verdicts use this for fuel.">
          <input value={values.mpg} onChange={set("mpg")} inputMode="decimal" autoComplete="off" />
        </Field>
      </div>
      <div className="dlg-two">
        <Field label="Fuel tanks (gal)" error={errors.tankGallons} hint="Both tanks together. A fill bigger than this is flagged on Fuel; blank skips the check.">
          <input value={values.tankGallons} onChange={set("tankGallons")} inputMode="decimal" autoComplete="off" />
        </Field>
      </div>
      <div className="dlg-two">
        <Field label="Payload (lb)" error={errors.payloadLbs}>
          <input value={values.payloadLbs} onChange={set("payloadLbs")} inputMode="numeric" autoComplete="off" />
        </Field>
        <Field label="Cargo length (ft)" error={errors.maxLengthFt}>
          <input value={values.maxLengthFt} onChange={set("maxLengthFt")} inputMode="decimal" autoComplete="off" />
        </Field>
      </div>
      <div className="dlg-two">
        <Field label="Cargo width (ft)" error={errors.maxWidthFt}>
          <input value={values.maxWidthFt} onChange={set("maxWidthFt")} inputMode="decimal" autoComplete="off" />
        </Field>
        <Field label="Cargo height (in)" error={errors.maxHeightIn}>
          <input value={values.maxHeightIn} onChange={set("maxHeightIn")} inputMode="decimal" autoComplete="off" />
        </Field>
      </div>
      <Field label="Carries" hint="Loads that need one are checked against this.">
        <div className="th-checks">
          {(
            [
              ["hasLiftgate", "Liftgate"],
              ["hasRamp", "Ramp"],
              ["hasPalletJack", "Pallet jack"]
            ] as const
          ).map(([k, label]) => (
            <label key={k} className="dlg-check">
              <input type="checkbox" checked={values[k] === "yes"} onChange={(e) => set(k)({ target: { value: e.target.checked ? "yes" : "" } } as React.ChangeEvent<HTMLInputElement>)} />
              {label}
            </label>
          ))}
        </div>
      </Field>
      <Field label="Home base" error={errors.homeBaseAddress}>
        <AddressInput label="Home base" value={values.homeBaseAddress} placeholder="Dallas, TX" onChange={(text) => set("homeBaseAddress")({ target: { value: text } } as React.ChangeEvent<HTMLInputElement>)} />
      </Field>
      <Field label="Terminal" error={errors.terminal} hint="The yard or branch that runs this truck. An admin adds terminals in Settings.">
        <select value={values.terminal} onChange={set("terminal")}>
          {!terminals.limited || !values.terminal ? <option value="">{terminals.limited ? "Pick a terminal" : "None"}</option> : null}
          {(terminals.names.includes(values.terminal) || !values.terminal ? terminals.names : [...terminals.names, values.terminal]).map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </Field>
    </>
  );
}

export type TruckInfo = {
  id: string;
  name: string | null;
  type: string | null;
  mpg: number | null;
  fuelType: string | null;
  homeBase: string | null;
  terminal?: string | null;
  make?: string | null;
  model?: string | null;
  year?: number | null;
  payloadLbs?: number | null;
  maxLengthFt?: number | null;
  maxWidthFt?: number | null;
  maxHeightIn?: number | null;
  tankCapacityGallons?: number | null;
  hasLiftgate?: boolean;
  hasRamp?: boolean;
  hasPalletJack?: boolean;
  vin?: string | null;
  /** Trucks plan 2.1: what the form opens with, from the server (server/tl/fleet.ts truckFormFingerprint). */
  fingerprint?: string;
};

/** A form's values without the fingerprint it carries: what "nothing changed" compares (Trucks plan 2.6). */
function withoutPrint<T extends { fingerprint?: string }>(v: T): Omit<T, "fingerprint"> {
  const { fingerprint, ...rest } = v;
  void fingerprint;
  return rest;
}

const text = (n: number | null | undefined) => (n == null ? "" : String(n));
const BLANK_TRUCK: TruckInfo = { id: "", name: null, type: null, mpg: null, fuelType: null, homeBase: null };
const truckValues = (t?: TruckInfo): Record<keyof TruckValues, string> & { fingerprint?: string } => ({
  fingerprint: t?.fingerprint ?? "",
  name: t?.name ?? "",
  type: t?.type ?? "",
  mpg: text(t?.mpg),
  fuelType: t?.fuelType ?? "",
  homeBaseAddress: t?.homeBase ?? "",
  terminal: t?.terminal ?? "",
  make: t?.make ?? "",
  model: t?.model ?? "",
  year: text(t?.year),
  payloadLbs: text(t?.payloadLbs),
  maxLengthFt: text(t?.maxLengthFt),
  maxWidthFt: text(t?.maxWidthFt),
  maxHeightIn: text(t?.maxHeightIn),
  tankGallons: text(t?.tankCapacityGallons),
  hasLiftgate: t?.hasLiftgate ? "yes" : "",
  hasRamp: t?.hasRamp ? "yes" : "",
  hasPalletJack: t?.hasPalletJack ? "yes" : "",
  vin: t?.vin ?? ""
});

/** Add a truck (a dialog), or edit one's details (inline on its own page). */
export function TruckForm({ truck, onDone, inline, terminals }: { truck?: TruckInfo; onDone?: () => void; inline?: boolean; terminals: TruckTerminals }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  // Someone held to one terminal adds a truck there without picking it (Trucks plan 1.5).
  const start0 = truck ?? (terminals.limited && terminals.names.length === 1 ? { ...BLANK_TRUCK, terminal: terminals.names[0] } : undefined);
  const [values, setValues, draft] = useDraft(`truck:${truck?.id ?? "new"}`, truckValues(start0));
  const [serverErrors, setServerErrors] = React.useState<Partial<Record<keyof TruckValues, string>>>({});
  const [message, setMessage] = React.useState("");
  const shown = useShownErrors<keyof TruckValues>();
  const check = validateTruck(values);
  const errors = { ...serverErrors, ...shown.filter(check.ok ? {} : check.errors) };
  const set = (k: keyof TruckValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    shown.touch(k);
    setValues((v) => ({ ...v, [k]: e.target.value }));
  };
  const onMake = (make: string) => {
    shown.touch("make");
    setValues((v) => pickMake(v, make));
  };
  const onModel = (model: string) => {
    shown.touch("model");
    setValues((v) => pickModel(v, model));
  };
  const unchanged = truck != null && JSON.stringify(withoutPrint(values)) === JSON.stringify(withoutPrint(truckValues(truck)));
  return (
    <>
    <DraftNote draft={draft} what="this truck" />
    <form
      className="dlg-form"
      onSubmit={(e) => {
        e.preventDefault();
        shown.tried();
        if (!check.ok) return;
        start(async () => {
          const out = await saveTruckAction(values, truck?.id ?? null);
          if (out.ok) {
            draft.saved();
            toast({ text: out.changed ? (truck ? `${values.name} saved.` : `${values.name} added.`) : "Nothing changed.", tone: "ok" });
            router.refresh();
            if (!truck) router.push(`/fleet/${out.id}`);
            onDone?.();
          } else {
            setServerErrors(out.errors ?? {});
            setMessage(out.error ?? "");
          }
        });
      }}>
      <TruckFields values={values} set={set} errors={errors} onMake={onMake} onModel={onModel} terminals={terminals} />
      {message ? (
        <p className="tl-note warn" role="alert">
          {message}
        </p>
      ) : null}
      <div className={inline ? "th-actions" : "dlg-actions"}>
        {!inline ? (
          <button type="button" className="tl-btn" onClick={onDone}>
            Cancel
          </button>
        ) : null}
        <button type="submit" className="tl-btn primary" disabled={pending || unchanged} aria-busy={pending || undefined}>
          {pending ? "Saving…" : truck ? "Save truck" : "Add truck"}
        </button>
      </div>
    </form>
    </>
  );
}

export function AddTruck({ use, terminals }: { use?: UnitUse; terminals: TruckTerminals }) {
  const [open, setOpen] = React.useState(false);
  if (use?.full) return <AtLimit use={use} label="Add a truck" />;
  return (
    <>
      <button type="button" className="tl-btn primary" onClick={() => setOpen(true)}>
        Add a truck{countText(use)}
      </button>
      <Modal open={open} onClose={() => setOpen(false)} eyebrow="New truck" title="Add a truck">
        <p className="tl-note u-mb10">You set its costs next, on its own page. Until it has a cost profile, loads on it show no verdict.</p>
        <TruckForm onDone={() => setOpen(false)} terminals={terminals} />
      </Modal>
    </>
  );
}

/** Open the truck, and archive or restore it. A truck with an open load shows that and cannot be archived until the load is done. */
/** `list`: in a table the row opens the truck, so nothing is repeated down it but Restore on an archived one; archiving is on the truck's page. */
export function TruckRowActions({ truck, hideOpen, list = false }: { list?: boolean; truck: { id: string; name: string | null; archived: boolean; open: number }; hideOpen?: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  const locked = !truck.archived && truck.open > 0;
  const toggle = (archived: boolean) =>
    start(async () => {
      const out = await setTruckArchivedAction(truck.id, archived);
      if (!out.ok) {
        toast({ text: out.error, tone: "bad" });
        return;
      }
      router.refresh();
      toast({
        text: archived ? `${truck.name} archived.` : `${truck.name} restored.`,
        tone: "ok",
        action: {
          label: "Undo",
          run: async () => {
            // Trucks plan 2.3: an Undo can be refused too (a load went on the truck, the name was taken, the plan is full); say so instead of refreshing as if it worked.
            const back = await setTruckArchivedAction(truck.id, !archived);
            if (!back.ok) toast({ text: back.error, tone: "bad" });
            router.refresh();
          }
        }
      });
    });
  if (list && !truck.archived) return null;
  return (
    <div className="row-actions">
      {locked ? (
        <span className="tl-chip info">
          On {truck.open} open {truck.open === 1 ? "load" : "loads"}
        </span>
      ) : null}
      {hideOpen || list ? null : (
        <Link href={`/fleet/${truck.id}`} className="tl-btn ghost sm">
          Open
        </Link>
      )}
      {truck.archived ? (
        <button type="button" className="tl-btn sm" disabled={pending} onClick={() => toggle(false)}>
          Restore
        </button>
      ) : (
        <button type="button" className="tl-btn ghost sm" disabled={pending || locked} title={locked ? "Finish or move its open loads first" : undefined} onClick={() => toggle(true)}>
          Archive
        </button>
      )}
    </div>
  );
}

// ── Cost profile ───────────────────────────────────────────────────────────────────────────────

/**
 * A truck's costs, in the phone's four steps (fixed bills, miles and upkeep, who drives, targets) on one page, with the numbers they
 * give redrawn as you type. The floor is TrueLane's own function, the same one the server runs on save; "was" is the floor stored
 * today. Open loads on the truck are judged on the new floor, finished loads keep theirs. Before saving, anything the phone would
 * ask "did you mean" about (a percent of 50 or more, a fuel price or reserve outside its usual range) is confirmed.
 */
export function CostProfileForm({
  vehicleId,
  vehicleType,
  mpg,
  numbers,
  choices,
  base,
  stored,
  openLoads,
  fuelType,
  homeBase,
  fingerprint
}: {
  vehicleId: string;
  vehicleType: string | null;
  mpg: number | null;
  numbers: ProfileNumbers;
  choices: ProfileChoices;
  base: Partial<CostProfileMathInput>;
  stored: { breakEven: number; survival: number | null } | null;
  openLoads: number;
  /** The truck's fuel and where it is based, so today's price is the right one for it. */
  fuelType?: string | null;
  homeBase?: string | null;
  /** Trucks plan 2.2: what the profile was when this page was read (server/tl/fleet.ts costProfileFingerprint). */
  fingerprint?: string;
}) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  const [savedNow, setSavedNow] = React.useState(false);
  const isNew = stored == null;
  const text = (n: number | null) => (n == null ? "" : String(n));
  const start0 = React.useMemo(() => {
    const v = Object.fromEntries(PROFILE_FIELDS.map((f) => [f.key, text(numbers[f.key])])) as Record<string, string>;
    // A truck with no profile yet starts from the industry numbers for its type, as the phone's wizard does.
    if (isNew) Object.assign(v, industryValues(vehicleType));
    return { ...v, archetype: choices.archetype, payKind: choices.payKind, fscCut: choices.fscCut ?? "", insuranceItemised: choices.insuranceItemised ? "1" : "", routeMinimumOn: choices.routeMinimumOn ? "1" : "", fingerprint: fingerprint ?? "" } as ProfileValues & { fingerprint?: string };
  }, [numbers, choices, isNew, vehicleType, fingerprint]);
  // The fingerprint rides in the draft with the typing (Trucks plan 2.2): a draft kept from before someone else's save is refused, not saved over it.
  const [values, setValues, draft] = useDraft<ProfileValues & { fingerprint?: string }>(`cost-profile:${vehicleId}`, start0);
  const [serverErrors, setServerErrors] = React.useState<Partial<Record<ProfileErrorKey, string>>>({});
  const [warnings, setWarnings] = React.useState<string[] | null>(null);
  const shown = useShownErrors<ProfileErrorKey>();

  const check = validateProfile(values);
  const errors = { ...serverErrors, ...shown.filter(check.ok ? {} : check.errors) };
  const preview = previewOf(values, base);
  const live = readChoices(values).choices;
  const unchanged = JSON.stringify(withoutPrint(values)) === JSON.stringify(withoutPrint(start0));
  const typical = typicalBands(vehicleType);
  const truckMpgInfo = truckMpg(vehicleType, mpg);
  const summary = preview ? profileSummary(preview.floors, preview.numbers, truckMpgInfo.mpg, truckMpgInfo.typical) : null;
  const typeLabel = TRUCK_TYPES.find((t) => t.key === canonicalTruckType(vehicleType))?.label.toLowerCase();

  const set = (k: keyof ProfileValues, v: string) => {
    shown.touch(k as ProfileErrorKey);
    setValues((s) => ({
      ...s,
      [k]: v,
      // Choosing who drives starts the number that goes with it where the phone starts it, so a blank is never read as 0%.
      ...(k === "archetype" && v === "hired_driver" && s.laborBurdenPct === "" ? { laborBurdenPct: String(DEFAULT_BURDEN_PERCENT) } : {}),
      ...(k === "archetype" && v === "leased_on" && s.carrierCutPct === "" ? { carrierCutPct: String(DEFAULT_CARRIER_CUT_PERCENT) } : {})
    }));
  };

  function save() {
    setServerErrors({});
    setWarnings(null);
    start(async () => {
      const out = await saveCostProfileAction(vehicleId, values);
      if (out.ok) {
        draft.saved();
        setSavedNow(true);
        toast({ text: out.changed ? `Cost profile saved. The floor is ${perMile(out.floors?.breakEven)}.` : "Nothing changed.", tone: "ok" });
        router.refresh();
      } else {
        shown.tried();
        setServerErrors(out.errors ?? {});
        if (out.error) toast({ text: out.error, tone: "bad" });
      }
    });
  }

  function field(key: ProfileKey, opts: { label?: string; hint?: string } = {}) {
    const f = profileField(key);
    const id = `cp-${key}`;
    const hint = opts.hint ?? typical[key] ?? f.hint;
    const err = errors[key];
    return (
      <div className="th-field" key={key}>
        <label htmlFor={id}>{opts.label ?? f.label}</label>
        <div className="th-input">
          <input id={id} inputMode="decimal" autoComplete="off" value={values[key]} aria-invalid={err ? true : undefined} onChange={(e) => set(key, e.target.value)} />
          <span>{f.unit}</span>
        </div>
        {hint ? <span className="th-hint">{hint}</span> : null}
        {err ? (
          <span className="th-err" role="alert">
            {err}
          </span>
        ) : null}
      </div>
    );
  }

  /** A row of choices where exactly one is on. */
  function choice(label: string, name: "archetype" | "payKind" | "fscCut", options: Array<{ key: string; label: string }>, err?: string) {
    return (
      <div className="th-field" role="group" aria-label={label}>
        <span className="th-label">{label}</span>
        <div className="t-seg">
          {options.map((o) => (
            <button key={o.key} type="button" aria-pressed={values[name] === o.key} onClick={() => set(name, o.key)}>
              {o.label}
            </button>
          ))}
        </div>
        {err ? (
          <span className="th-err" role="alert">
            {err}
          </span>
        ) : null}
      </div>
    );
  }

  function itemise(on: boolean) {
    shown.touch("monthlyInsurance");
    setValues((s) => {
      const sum = ["insuranceLiabilityMonthly", "insurancePhysicalDamageMonthly", "insuranceCargoMonthly", "insuranceGeneralLiabilityMonthly", "insuranceOtherMonthly"].reduce((t, k) => t + (readDecimal((s as Record<string, string>)[k]) || 0), 0);
      if (on) return { ...s, insuranceItemised: "1", insuranceLiabilityMonthly: sum > 0 ? s.insuranceLiabilityMonthly : s.monthlyInsurance };
      // Back to one total: it becomes the sum of what was itemised, so the floor does not move.
      return { ...s, insuranceItemised: "", monthlyInsurance: sum > 0 ? String(sum) : s.monthlyInsurance, insuranceLiabilityMonthly: "", insurancePhysicalDamageMonthly: "", insuranceCargoMonthly: "", insuranceGeneralLiabilityMonthly: "", insuranceOtherMonthly: "" };
    });
  }

  const blurb = COST_ARCHETYPES.find((a) => a.value === live.archetype)?.blurb;
  const targetLabel = live.archetype === "hired_driver" ? "Truck profit target" : "Driver pay target";

  return (
    <>
    <DraftNote draft={draft} what="this cost profile" />
    <form
      className="cp"
      onSubmit={(e) => {
        e.preventDefault();
        shown.tried();
        if (!check.ok) return;
        const w = profileWarnings(check.numbers, check.choices);
        if (w.length > 0) setWarnings(w);
        else save();
      }}>
      <div className="cp-fields">
        <div className="cp-top">
          <p className="tl-note">{isNew ? `Started from typical numbers for a ${typeLabel ?? "truck"}. Change what is different here.` : "Every number a verdict on this truck is measured against."}</p>
          <button
            type="button"
            className="tl-btn sm"
            onClick={() => {
              setValues((s) => ({ ...s, ...industryValues(vehicleType), insuranceItemised: "", insuranceLiabilityMonthly: "", insurancePhysicalDamageMonthly: "", insuranceCargoMonthly: "", insuranceGeneralLiabilityMonthly: "", insuranceOtherMonthly: "" }));
              toast({ text: "Insurance, authority, phone, miles, upkeep and burden are back to typical. Save to keep them.", tone: "ok" });
            }}>
            Fill with typical numbers
          </button>
        </div>

        <h3 className="th-group">Insurance</h3>
        <div className="t-seg u-mb10" role="group" aria-label="How insurance is entered">
          <button type="button" aria-pressed={!live.insuranceItemised} onClick={() => itemise(false)}>
            One total
          </button>
          <button type="button" aria-pressed={live.insuranceItemised} onClick={() => itemise(true)}>
            Itemise
          </button>
        </div>
        {live.insuranceItemised ? (
          <div className="th-grid">
            {field("insuranceLiabilityMonthly")}
            {field("insurancePhysicalDamageMonthly")}
            {field("insuranceCargoMonthly")}
            {field("insuranceGeneralLiabilityMonthly")}
            {field("insuranceOtherMonthly")}
            <div className="th-field">
              <span className="th-label">Total</span>
              <div className="cp-total">{preview?.numbers.monthlyInsurance != null ? `${usd(preview.numbers.monthlyInsurance)} a month` : "\u2014"}</div>
            </div>
          </div>
        ) : (
          <div className="th-grid">{field("monthlyInsurance")}</div>
        )}

        <h3 className="th-group">Other fixed bills</h3>
        <div className="th-grid">
          {field("monthlyAuthority")}
          {field("monthlyPhoneSubscriptions")}
          {field("monthlyLoanPayment")}
          {field("truckReplacementMonthly")}
          {field("annualFixedCosts")}
          {field("otherFixedMonthly")}
        </div>

        <h3 className="th-group">Miles and upkeep</h3>
        <div className="th-grid">
          {field("estimatedMonthlyMiles")}
          {field("maintenanceReservePerMile")}
          {field("tireReservePerMile")}
        </div>

        <h3 className="th-group">Fuel</h3>
        <div className="th-grid">{field("lastFuelPricePerGallon", { hint: `${truckMpgInfo.typical ? `No mpg is set on the truck, so a typical ${truckMpgInfo.mpg} mpg is used.` : `Uses the truck's ${truckMpgInfo.mpg} mpg.`} Blank gives no verdict until fuel is known.` })}</div>
        <LiveFuelPrice fuel={fuelKindOf(fuelType)} origin={homeBase ?? ""} typed={values.lastFuelPricePerGallon} onUse={(price) => set("lastFuelPricePerGallon", price)} auto idle={homeBase ? "Looks up this week's price for the truck's home base region. It fills the box; you still save." : "No home base is set, so this is the national price. It fills the box; you still save."} />

        <h3 className="th-group">Who drives</h3>
        {choice("This truck is run", "archetype", COST_ARCHETYPES.map((a) => ({ key: a.value, label: a.value === "hired_driver" ? "By a paid driver" : a.value === "leased_on" ? "Leased on to a carrier" : "By its owner" })), errors.archetype)}
        {blurb ? <p className="tl-note u-mt6">{live.archetype === "hired_driver" ? "A driver you pay runs it. Their pay and payroll burden count in every verdict." : live.archetype === "leased_on" ? "It runs under another carrier's authority, and the carrier keeps a cut." : "The owner drives it. No labour line in the verdict."}</p> : null}
        <div className="th-grid u-mt12">
          {field("driverHourlyTarget", { label: targetLabel, hint: live.archetype === "hired_driver" ? "What the truck should clear for you an hour, after the driver is paid." : undefined })}
          {live.archetype === "hired_driver" ? (
            <>
              {choice("Driver is paid", "payKind", [{ key: "hourly", label: "By the hour" }, { key: "cpm", label: "Per mile" }], errors.payKind)}
              {live.payKind === "cpm" ? field("hiredDriverRatePerMile") : field("hiredDriverHourlyRate")}
              {field("laborBurdenPct")}
            </>
          ) : null}
          {live.archetype === "leased_on" ? (
            <>
              {field("carrierCutPct")}
              {choice("Does the carrier take its cut from fuel surcharge?", "fscCut", [{ key: "yes", label: "Yes" }, { key: "no", label: "No" }, { key: "not_sure", label: "Not sure" }], errors.fscCut)}
            </>
          ) : null}
          {field("factoringFeePct")}
        </div>
        {live.archetype === "hired_driver" ? <p className="tl-note u-mt6">A driver&apos;s own usual pay is on the Drivers page; a load&apos;s pay is set when it is assigned.</p> : null}

        <h3 className="th-group">Targets</h3>
        <div className="th-grid">{field("dailyRevenueTarget")}</div>
        <div className="t-seg" role="group" aria-label="Route minimum" style={{ margin: "14px 0 10px" }}>
          <button type="button" aria-pressed={!live.routeMinimumOn} onClick={() => set("routeMinimumOn", "")}>
            No route minimum
          </button>
          <button type="button" aria-pressed={live.routeMinimumOn} onClick={() => set("routeMinimumOn", "1")}>
            Price routes with a minimum
          </button>
        </div>
        {live.routeMinimumOn ? (
          <div className="th-grid">
            {field("routeBaseMinimum")}
            {field("routeIncludedMiles")}
            {field("routeIncludedStops")}
            {field("routeOveragePerMile")}
            {field("routeOveragePerStop")}
          </div>
        ) : null}

        <h3 className="th-group">Detention</h3>
        <div className="th-grid">
          {field("detentionHourlyRate")}
          {field("freeGraceMinutes")}
        </div>

        <div className="th-actions">
          <button type="submit" className="tl-btn primary" disabled={pending || (!isNew && unchanged)} aria-busy={pending || undefined}>
            {pending ? "Saving…" : stored ? "Save cost profile" : "Create cost profile"}
          </button>
          {unchanged && savedNow ? <span className="tl-sub">Saved.</span> : null}
          {shown.active && !check.ok ? <span className="tl-sub">Some fields need attention.</span> : null}
        </div>
      </div>

      <aside className="cp-preview" aria-live="polite" aria-label="The floor these costs give">
        <div className="km-label">Break-even floor</div>
        <div className="km-value">{preview ? perMile(preview.floors.breakEvenRpm) : "—"}</div>
        <div className="cp-was">
          {stored ? <>was {perMile(stored.breakEven)} </> : <>no profile yet </>}
          {preview && stored ? <DeltaChip delta={deltaOf(preview.floors.breakEvenRpm, stored.breakEven, { kind: "pct", lowerIsBetter: true })} /> : null}
        </div>
        <div className="km-label" style={{ marginTop: 16 }}>Survival floor</div>
        <div className="cp-sub">{preview ? perMile(preview.floors.survivalFloorRpm) : "—"} <span>fixed costs only, nothing for upkeep</span></div>
        {summary ? (
          <>
            <dl className="tl-kv" style={{ marginTop: 16 }}>
              {summary.hero.map((m) => (
                <React.Fragment key={m.key}>
                  <dt>{m.kicker}</dt>
                  <dd>
                    {m.value}
                    <span className="tl-sub">{m.unit}</span>
                  </dd>
                </React.Fragment>
              ))}
            </dl>
            {summary.buildUp ? (
              <details className="cp-build">
                <summary>
                  What builds it <span className="tl-sub">{summary.buildUp.sub}</span>
                </summary>
                <dl className="tl-kv">
                  {summary.buildUp.lines.map((l) => (
                    <React.Fragment key={l.key}>
                      <dt>{l.label}</dt>
                      <dd>{l.value}</dd>
                    </React.Fragment>
                  ))}
                </dl>
              </details>
            ) : null}
          </>
        ) : (
          <p className="tl-note u-mt12">Type the miles driven in a month to see the floor.</p>
        )}
        <p className="tl-note" style={{ marginTop: 14 }}>
          {openLoads > 0 ? `${openLoads} open ${openLoads === 1 ? "load is" : "loads are"} on this truck and will be judged on the new floor. ` : ""}
          Finished loads keep the floor they were accepted at. Each verdict adds fuel for the load&apos;s own miles{live.archetype === "hired_driver" ? " and the driver's pay" : ""} on top.
        </p>
      </aside>

      <ConfirmDialog open={warnings != null} onClose={() => setWarnings(null)} onConfirm={save} eyebrow="Before saving" title="Check these numbers" confirmLabel="Save as typed">
        <ul className="cp-warn">{warnings?.map((w) => <li key={w}>{w}</li>)}</ul>
        <p className="tl-note">A typo is the usual cause: a comma read as a decimal point, or 100 typed for 10. Go back to change them, or save them as typed.</p>
      </ConfirmDialog>
    </form>
    </>
  );
}
