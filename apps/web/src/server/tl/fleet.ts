import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { saveTruckHomeCoordinates } from "@/server/geo/persist";
import { percentText } from "@/lib/pay";
import { prisma } from "@/lib/db";
import { addressText, taxClassificationLabel, tinStatusLabel, tinTypeLabel } from "@/lib/form1099";
import { dayText, normalizeVin, PAY_KINDS, PROFILE_FIELDS, profileFieldApplies, profileFloors, validateDriver, validateDriverTax, validateProfile, validateTruck, ymdOf, type DriverTaxValues, type DriverValues,type ProfileChoices, type ProfileErrorKey, type ProfileKey, type ProfileNumbers, type TruckValues } from "@/lib/fleet-forms";
import { COST_ARCHETYPES, normalizeArchetype, normalizeFscCutAnswer } from "@/truelane/lib/domain/costArchetype";
import { categoriesCarrySplit, resolveWizardInsurance } from "@/truelane/lib/insuranceFields";
import type { AuditSnapshot } from "@/lib/audit-diff";
import { coversText, coversWords, parseCovers } from "@/lib/pay-items";
import { recordAudit } from "./audit";
import { lockWorkspace, roomFor } from "./plan";
import { num, numOrNull } from "./convert";
import { profileMathInput } from "./evaluate";
import { currentWorkspace, currentWorkspaceId } from "./workspace";
import { allocateDriverCode } from "./driver-codes";
import { cleanTerminalName, terminalNames } from "./terminal-list";
import { allowedFor } from "./scope";
import { ledgerBalances } from "./deductions";
import { resolvedWorkerType } from "./worker-type";
import { workspaceTimezone } from "./zone";
import { checkLeaseEnd, ESCROW_RETURN_DAYS, escrowDueBy } from "@/lib/lease-end";
import { toCentralLocal } from "@/lib/zoned";
import { isLicenseNeed, LICENSE_NEED_LABEL } from "@/lib/clearance";
import { inScope, terminalChoiceError, terminalFilter, type Terminals } from "@/lib/scope";
import { truckInScope } from "@/server/partners/fuel-scope";

/** A driver held to the person's terminal limit (null: not limited): a driver outside it reads as not there, so it cannot be changed by id alone. */
const driverInScope = (al: Terminals): Prisma.DriverWhereInput => (al == null ? {} : { terminal: terminalFilter(al) });

/**
 * Who drives and what they drive: adding, changing, deactivating and archiving drivers and trucks, and a truck's cost profile.
 * Nothing that is in use can be taken out of service (a driver on an open load, a truck with an open load), and every change is
 * written to the audit log in the same transaction. A cost profile's floor is recomputed here with TrueLane's function, never
 * taken from the browser.
 */
export type FieldErrors<K extends string> = Partial<Record<K, string>>;
export type SaveResult<K extends string> = { ok: true; id: string; changed: boolean } | { ok: false; errors?: FieldErrors<K>; error?: string };
/** `code` "lease_end": the act needs the day the driver's lease ended, which the form then asks for (settlements plan 3.3). */
export type ActResult = { ok: true } | { ok: false; error: string; code?: "lease_end" | "reason" };

const OPEN_LOAD = ["draft", "accepted", "in_progress"];
const OPEN_ASSIGNMENT = ["draft", "dispatched", "accepted", "in_progress"];

const list = (xs: string[]) => (xs.length <= 3 ? xs.join(", ") : `${xs.slice(0, 3).join(", ")} and ${xs.length - 3} more`);
const dollars = (n: number) => `$${n.toFixed(2)}/mi`;

// ── Drivers ────────────────────────────────────────────────────────────────────────────────────

/** "$0.65 a mile", "$22 an hour", "$450 a load", or null when no usual pay is set. */
function payText(kind: string, rate: string): string | null {
  const k = PAY_KINDS.find((x) => x.key === kind);
  if (!k || rate === "") return null;
  if (k.key === "percent") return percentText(num(rate));
  return `$${rate} ${k.key === "cpm" ? "a mile" : k.key === "hourly" ? "an hour" : "a load"}`;
}

function driverSnapshot(v: DriverValues, truckName: string | null): AuditSnapshot {
  return { Name: v.name, Phone: v.phone || null, Email: v.email || null, "CDL class": v.cdlClass || null, "CDL good through": v.cdlExpiry || null, "Medical card good through": v.medicalCardExpiry || null, Truck: truckName, "Pay arrangement": v.payArrangement || null, "Usual pay": payText(v.payKind, v.payRate), Terminal: v.terminal || null, "Carrier MC": v.carrierMc || null, "Carrier DOT": v.carrierDot || null, "Papers needed": isLicenseNeed(v.licenseNeed) ? LICENSE_NEED_LABEL[v.licenseNeed] : "Fleet default", Hired: v.hiredOn || null, "MVR reviewed": v.mvrReviewedOn || null, "Clearinghouse queried": v.clearinghouseQueriedOn || null };
}

/** The driver form's own fields as they are on file, as the form opens with them. */
function driverValuesOf(d: Prisma.DriverGetPayload<object>): DriverValues {
  return { name: d.name, phone: d.phone ?? "", email: d.email ?? "", cdlClass: d.cdlClass ?? "", cdlExpiry: ymdOf(d.cdlExpiry), medicalCardExpiry: ymdOf(d.medicalCardExpiry), assignedVehicleId: d.assignedVehicleId ?? "", payArrangement: d.payArrangement ?? "", payKind: d.defaultPayKind ?? "", payRate: d.defaultPayRate == null ? "" : String(num(d.defaultPayRate)), terminal: d.terminal ?? "", carrierMc: d.carrierMcNumber ?? "", carrierDot: d.carrierDotNumber ?? "", licenseNeed: d.licenseNeed ?? "", hiredOn: dayText(d.hiredOn), mvrReviewedOn: dayText(d.mvrReviewedOn), clearinghouseQueriedOn: dayText(d.clearinghouseQueriedOn) };
}

const fingerprintOf = (v: Record<string, string>) => createHash("sha256").update(JSON.stringify(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))).digest("hex").slice(0, 24);

/**
 * Drivers plan 4.1: what the driver form opened with, over that form's own fields only (`withPay` false: the form of someone who may not see driver pay has none). The page sends it with
 * the form and the save compares it with the row it has locked: an ELD, payroll or vetting write touches none of these fields, so it never makes a false conflict.
 */
export function driverFormFingerprint(d: Prisma.DriverGetPayload<object>, withPay: boolean): string {
  const v: Record<string, string> = { ...driverValuesOf(d) };
  if (!withPay) {
    delete v.payKind;
    delete v.payRate;
  }
  return fingerprintOf(v);
}

/** The same for the payroll and tax form, over its own fields. */
export function driverTaxFingerprint(d: Parameters<typeof driverTaxValuesOf>[0]): string {
  return fingerprintOf({ ...driverTaxValuesOf(d) });
}

export const CHANGED_SINCE_OPENED = "This driver changed since you opened it. Your typing is kept: reopen to see the new values.";

/**
 * `canPayout`: whether the person may also change how a driver is paid once money has gone to them (Payroll plan Phase 2, Q10): a dispatcher picks company or
 * contractor when adding a driver; after the driver's first finalized statement only the billing office (payout) changes it. `allowed` stands in for the request's
 * terminal limit in tests. `keepPay`: the person may not see driver pay (settlements plan 2.3), so their form has no usual pay in it; the pay on file stays, whatever was sent.
 */
export async function saveDriver(raw: Record<string, unknown>, id: string | null, now = new Date(), opts: { canPayout?: boolean; keepPay?: boolean; allowed?: Terminals } = {}): Promise<SaveResult<keyof DriverValues>> {
  // Drivers plan 4.1: the fingerprint of what the form opened with (kept in its draft); a form from before this was sent has none and is not checked.
  const openedAs = typeof raw.fingerprint === "string" && raw.fingerprint ? raw.fingerprint : null;
  // keepPay: the pay on file is read under the row lock below and never written from this form.
  if (opts.keepPay && id != null) raw = { ...raw, payKind: "", payRate: "" };
  const check = validateDriver(raw);
  if (!check.ok) return { ok: false, errors: check.errors };
  const ws = await currentWorkspace();
  const v = check.value;
  const al = await allowedFor(ws.id, opts.allowed);
  // A driver outside the person's terminals reads as not there (Drivers plan 3.1).
  const prev = id == null ? null : await prisma.driver.findFirst({ where: { id, workspaceId: ws.id, ...driverInScope(al) }, include: { assignedVehicle: true } });
  if (id != null && !prev) return { ok: false, error: "That driver does not exist." };
  // Drivers plan 3.2: the home terminal is one on the list, as the roster picks it, never a new name made here; a driver already at a terminal since retired may stay there.
  const typed = cleanTerminalName(v.terminal);
  if (typed) {
    const listed = await prisma.terminal.findFirst({ where: { workspaceId: ws.id, archivedAt: null, name: { equals: typed, mode: "insensitive" } }, select: { name: true } });
    if (listed) v.terminal = listed.name;
    else if (prev?.terminal && prev.terminal.toLowerCase() === typed.toLowerCase()) v.terminal = prev.terminal;
    else return { ok: false, errors: { terminal: "That terminal is not on the list. An admin adds terminals in Settings." } };
  } else v.terminal = "";
  // 3.1: someone limited to some terminals keeps the driver inside them.
  const outside = terminalChoiceError(al, v.terminal);
  if (outside) return { ok: false, errors: { terminal: outside } };
  const truck = v.assignedVehicleId ? await prisma.vehicle.findFirst({ where: { id: v.assignedVehicleId, workspaceId: ws.id, archivedAt: null } }) : null;
  if (v.assignedVehicleId && !truck) return { ok: false, errors: { assignedVehicleId: "That truck is not available." } };
  // 3.1: a truck based outside their terminals is not theirs to hand out (one with no terminal is anyone's; the truck already on the driver may stay).
  if (truck && truck.terminal && !inScope(al, truck.terminal) && truck.id !== prev?.assignedVehicleId) return { ok: false, errors: { assignedVehicleId: `${truck.name ?? "That truck"} is based at ${truck.terminal}, outside the terminals you work.` } };
  const data = { name: v.name, phone: v.phone || null, email: v.email || null, cdlClass: v.cdlClass || null, cdlExpiry: check.cdlExpiry, medicalCardExpiry: check.medicalCardExpiry, assignedVehicleId: truck?.id ?? null, payArrangement: v.payArrangement || null, defaultPayKind: v.payKind || null, defaultPayRate: check.payRate, terminal: v.terminal || null, carrierMcNumber: v.carrierMc || null, carrierDotNumber: v.carrierDot || null, licenseNeed: v.licenseNeed || null, hiredOn: check.hiredOn, mvrReviewedOn: check.mvrReviewedOn, clearinghouseQueriedOn: check.clearinghouseQueriedOn };
  // The driver's phone account is not on this form: it is set only by the phone link (server/bridge/links.ts), when the driver types the code the desk gave them.
  const after = driverSnapshot(v, truck?.name ?? null);

  if (id == null) {
    try {
      const created = await prisma.$transaction(async (tx) => {
        // A plan holds twice as many drivers as trucks; the count is taken with the workspace locked so two adds at the edge cannot both pass.
        await lockWorkspace(tx, ws.id);
        const room = await roomFor("driver", 1, ws.id, tx);
        if (!room.ok) return room;
        const d = await tx.driver.create({ data: { workspaceId: ws.id, ...data, code: await allocateDriverCode(tx, ws.id, v.name) } });
        await recordAudit({ entity: "fleet", entityId: d.id, action: "driver_added", summary: `${v.name} added as a driver`, before: null, after, at: now, workspaceId: ws.id }, tx);
        return d;
      });
      if ("ok" in created) return { ok: false, error: created.message };
      return { ok: true, id: created.id, changed: true };
    } catch (e) {
      // Drivers plan 4.2: another add took the same driver code at the same moment; nothing was written.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { ok: false, error: "Another driver was added at the same moment and took the same code. Save again." };
      throw e;
    }
  }

  // Drivers plan 4.1: the row is locked, then everything this save decides on is read from it: the fingerprint, the pay on file, the paid statements. Two saves from one opening cannot
  // both pass, and nothing changes between a check and the write.
  const out = await prisma.$transaction(async (tx): Promise<SaveResult<keyof DriverValues>> => {
    await tx.$queryRaw`select id from drivers where id = ${id} and workspace_id = ${ws.id} for update`;
    const cur = await tx.driver.findFirst({ where: { id, workspaceId: ws.id, ...driverInScope(al) }, include: { assignedVehicle: true } });
    if (!cur) return { ok: false, error: "That driver does not exist." };
    if (openedAs && openedAs !== driverFormFingerprint(cur, !opts.keepPay)) return { ok: false, error: CHANGED_SINCE_OPENED };
    if (opts.keepPay) {
      v.payKind = cur.defaultPayKind ?? "";
      v.payRate = cur.defaultPayRate == null ? "" : String(num(cur.defaultPayRate));
    }
    // How a driver is paid decides W-2 or 1099. Once a statement has been finalized for them it is the billing office's to change (it moves payroll and the 1099
    // from then on; statements already finalized keep the worker type frozen on them).
    if ((cur.payArrangement ?? "") !== v.payArrangement && !opts.canPayout && (await tx.settlement.count({ where: { workspaceId: ws.id, driverId: id, status: { in: ["final", "void"] } } })) > 0) {
      return { ok: false, errors: { payArrangement: `${cur.name} has been paid on a statement, so how they are paid is the billing office's to change (Accounting or Admin).` } };
    }
    const before = driverSnapshot(driverValuesOf(cur), cur.assignedVehicle?.name ?? null);
    const afterNow = driverSnapshot(v, truck?.name ?? null);
    const moved = Object.keys(afterNow).filter((k) => (before[k] ?? null) !== (afterNow[k] ?? null));
    if (moved.length === 0) return { ok: true, id, changed: false };
    const { defaultPayKind, defaultPayRate, ...rest } = data;
    await tx.driver.update({ where: { id }, data: opts.keepPay ? rest : { ...rest, defaultPayKind, defaultPayRate } });
    await recordAudit({ entity: "fleet", entityId: id, action: "driver_changed", summary: `${v.name}: changed ${moved.join(", ").toLowerCase()}`, before, after: afterNow, at: now, workspaceId: ws.id }, tx);
    return { ok: true, id, changed: true };
  });
  return out;
}

/** The tax profile in the audit log: the last four digits at most, never more (there is nothing more on the desk to write). */
function driverTaxSnapshot(v: DriverTaxValues): AuditSnapshot {
  const tin = v.tinLast4 ? `${tinTypeLabel(v.tinType) ?? "TIN"} ending ${v.tinLast4}` : null;
  return { "Payroll id": v.payrollEmployeeId || null, "Tax classification": taxClassificationLabel(v.taxClassification), "Legal name": v.legalName || null, TIN: tin, "TIN status": tinStatusLabel(v.tinStatus), "1099 address": addressText({ taxAddressLine1: v.taxAddressLine1 || null, taxAddressLine2: v.taxAddressLine2 || null, taxCity: v.taxCity || null, taxState: v.taxState || null, taxZip: v.taxZip || null }) };
}

export function driverTaxValuesOf(d: { payrollEmployeeId: string | null; taxClassification: string | null; legalName: string | null; tinType: string | null; tinLast4: string | null; tinStatus: string; taxAddressLine1: string | null; taxAddressLine2: string | null; taxCity: string | null; taxState: string | null; taxZip: string | null }): DriverTaxValues {
  return { payrollEmployeeId: d.payrollEmployeeId ?? "", taxClassification: d.taxClassification ?? "", legalName: d.legalName ?? "", tinType: d.tinType ?? "", tinLast4: d.tinLast4 ?? "", tinStatus: d.tinStatus, taxAddressLine1: d.taxAddressLine1 ?? "", taxAddressLine2: d.taxAddressLine2 ?? "", taxCity: d.taxCity ?? "", taxState: d.taxState ?? "", taxZip: d.taxZip ?? "" };
}

/**
 * A driver's 1099 tax profile: the billing office's (the caller checks `payout`). Kept apart from the driver form, which is the dispatcher's, so neither office changes the other's fields.
 * The full SSN or EIN is refused by validateDriverTax and again by the database's check; only the last four are kept.
 */
export async function saveDriverTax(raw: Record<string, unknown>, id: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<SaveResult<keyof DriverTaxValues>> {
  const check = validateDriverTax(raw);
  if (!check.ok) return { ok: false, errors: check.errors };
  const v = check.value;
  const openedAs = typeof raw.fingerprint === "string" && raw.fingerprint ? raw.fingerprint : null;
  const al = await allowedFor(workspaceId, allowed);
  const data = { payrollEmployeeId: v.payrollEmployeeId || null, taxClassification: v.taxClassification || null, legalName: v.legalName || null, tinType: v.tinType || null, tinLast4: v.tinLast4 || null, tinStatus: v.tinStatus, taxAddressLine1: v.taxAddressLine1 || null, taxAddressLine2: v.taxAddressLine2 || null, taxCity: v.taxCity || null, taxState: v.taxState || null, taxZip: v.taxZip || null };
  try {
    // Drivers plan 4.1: the row locked, the fingerprint and the payroll checks read under the lock.
    return await prisma.$transaction(async (tx): Promise<SaveResult<keyof DriverTaxValues>> => {
      await tx.$queryRaw`select id from drivers where id = ${id} and workspace_id = ${workspaceId} for update`;
      const prev = await tx.driver.findFirst({ where: { id, workspaceId, ...driverInScope(al) } });
      if (!prev) return { ok: false, error: "That driver does not exist." };
      if (openedAs && openedAs !== driverTaxFingerprint(prev)) return { ok: false, error: CHANGED_SINCE_OPENED };
      if ((prev.payrollEmployeeId ?? "") !== v.payrollEmployeeId) {
        // One payroll id is one worker: a second driver under it would have both statements paid to one person.
        if (v.payrollEmployeeId) {
          const taken = await tx.driver.findFirst({ where: { workspaceId, payrollEmployeeId: v.payrollEmployeeId, id: { not: id } }, select: { name: true } });
          if (taken) return { ok: false, errors: { payrollEmployeeId: `That payroll id is already ${taken.name}'s.` } };
        }
        // A statement that is with payroll (or was sent without an answer yet) was sent under the old id: changing it now would confuse what was paid to whom.
        const inFlight = await tx.settlement.findFirst({ where: { workspaceId, driverId: id, status: "final", paidAt: null, payrollSentAt: { not: null } }, select: { number: true } });
        if (inFlight) return { ok: false, errors: { payrollEmployeeId: `${inFlight.number} is with payroll under the current id. Change it once payroll has paid or refused it.` } };
      }
      const before = driverTaxSnapshot(driverTaxValuesOf(prev));
      const after = driverTaxSnapshot(v);
      const moved = Object.keys(after).filter((k) => (before[k] ?? null) !== (after[k] ?? null));
      if (moved.length === 0) return { ok: true, id, changed: false };
      await tx.driver.update({ where: { id }, data });
      await recordAudit({ entity: "fleet", entityId: id, action: "driver_tax_changed", summary: `${prev.name}: changed ${moved.map((k) => (k === "Legal name" ? "legal name" : k === "Payroll id" ? "payroll id" : k === "Tax classification" ? "tax classification" : k)).join(", ")} on the payroll and tax profile`, before, after, at: now, workspaceId }, tx);
      return { ok: true, id, changed: true };
    });
  } catch (e) {
    // Two saves at once giving two drivers one id: the database's unique index refuses the second.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { ok: false, errors: { payrollEmployeeId: "That payroll id was just given to another driver. Reload to see who." } };
    throw e;
  }
}

/**
 * Take a driver out of service, or bring them back. A driver on an open load cannot be taken out until they are off it. One the fleet holds escrow for is taken out only with the day their lease
 * ended: the fund is due back within 45 days of it (49 CFR 376.12(k)(6)). Held to the person's terminals, as every other change to a driver is.
 * Drivers plan Q5 (Chris: keep): a driver brought back while escrow from the old lease is still held keeps that lease's end day, so the "due back by" line stays until the fund is
 * returned; with nothing held it is cleared.
 */
export async function setDriverActive(id: string, active: boolean, now = new Date(), opts: { leaseEndedOn?: string | null; allowed?: Terminals; workspaceId?: string; reason?: string | null } = {}): Promise<ActResult> {
  const workspaceId = opts.workspaceId ?? currentWorkspaceId();
  const al = await allowedFor(workspaceId, opts.allowed);
  // Drivers plan 4.3 (Chris: required): why they are taken out of service, written on the audit row.
  const reason = (opts.reason ?? "").trim().slice(0, 500);
  const today = toCentralLocal(now.getTime(), await workspaceTimezone(workspaceId)).slice(0, 10);
  // Drivers plan 4.1: the row locked, then the open loads and the escrow read under the lock, so a load assigned between the check and the change cannot slip through.
  return prisma.$transaction(async (tx): Promise<ActResult> => {
    await tx.$queryRaw`select id from drivers where id = ${id} and workspace_id = ${workspaceId} for update`;
    const d = await tx.driver.findFirst({ where: { id, workspaceId, ...driverInScope(al) }, include: { assignments: { where: { status: { in: OPEN_ASSIGNMENT }, load: { deletedAt: null, status: { in: OPEN_LOAD } } }, include: { load: true } } } });
    if (!d) return { ok: false, error: "That driver does not exist." };
    if (d.active === active) return { ok: true };
    if (!active && d.assignments.length > 0) {
      const nums = d.assignments.map((a) => a.load.loadNumber ?? "a load");
      return { ok: false, error: `${d.name} is on ${list(nums)}. Take them off ${d.assignments.length === 1 ? "it" : "those"} first.` };
    }
    if (!active && reason.length < 3) return { ok: false, code: "reason", error: `Say why ${d.name} is taken out of service.` };
    let leaseEndedOn: string | null = null;
    const escrowHeld = ((await ledgerBalances(tx, workspaceId, [id])).get(id)?.escrowHeldCents ?? 0) > 0;
    // Brought back with the old lease's escrow still held: its end day stays (Q5).
    const keptLeaseEnd = active && escrowHeld && d.leaseEndedOn ? d.leaseEndedOn.toISOString().slice(0, 10) : null;
    if (!active && escrowHeld) {
      if (opts.leaseEndedOn == null) return { ok: false, code: "lease_end", error: `Escrow is held for ${d.name}. Enter the day their lease ended: it is due back within ${ESCROW_RETURN_DAYS} days of it.` };
      const check = checkLeaseEnd(opts.leaseEndedOn, today);
      if (!check.ok) return { ok: false, code: "lease_end", error: check.error };
      leaseEndedOn = check.day;
    }
    // Bringing a driver back is adding one to the plan's count.
    if (active) {
      await lockWorkspace(tx, d.workspaceId);
      const room = await roomFor("driver", 1, d.workspaceId, tx);
      if (!room.ok) return { ok: false, error: room.message };
    }
    await tx.driver.update({ where: { id }, data: { active, deactivatedAt: active ? null : now, ...(keptLeaseEnd ? {} : { leaseEndedOn: leaseEndedOn ? new Date(`${leaseEndedOn}T00:00:00Z`) : null }) } });
    const kept = keptLeaseEnd ? `; escrow from the lease that ended ${keptLeaseEnd} is still due back by ${escrowDueBy(keptLeaseEnd)}` : "";
    await recordAudit({ entity: "fleet", entityId: id, action: active ? "driver_reactivated" : "driver_deactivated", summary: `${d.name} ${active ? "brought back" : "taken out of service"}${leaseEndedOn ? `, lease ended ${leaseEndedOn}: escrow due back by ${escrowDueBy(leaseEndedOn)}` : ""}${kept}`, ...(!active ? { reason } : {}), before: { Status: d.active ? "Active" : "Deactivated" }, after: { Status: active ? "Active" : "Deactivated", ...(leaseEndedOn ? { "Lease ended": leaseEndedOn, "Escrow due back by": escrowDueBy(leaseEndedOn) } : {}) }, at: now, workspaceId }, tx);
    return { ok: true };
  });
}

/**
 * Whether a percent-paid contractor's statements carry the rated freight bill figures (settlements plan 3.4; 49 CFR 376.12(g)): what their loads were rated at, which no other driver is ever
 * shown. The payroll office's (the caller checks payout), only for a contractor, audited.
 */
export async function setFreightFigures(id: string, on: boolean, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<ActResult> {
  const d = await prisma.driver.findFirst({ where: { id, workspaceId, ...driverInScope(await allowedFor(workspaceId, allowed)) }, select: { name: true, freightFigures: true } });
  if (!d) return { ok: false, error: "That driver does not exist." };
  if (on && (await resolvedWorkerType(workspaceId, id)) !== "contractor") return { ok: false, error: `${d.name} is a company driver: what a load was rated at is shown only to a contractor paid a percent of it.` };
  if (d.freightFigures === on) return { ok: true };
  await prisma.$transaction(async (tx) => {
    await tx.driver.update({ where: { id }, data: { freightFigures: on } });
    await recordAudit({ entity: "fleet", entityId: id, action: "freight_figures_set", summary: `${d.name}: rated freight bill figures ${on ? "put on" : "taken off"} their statements`, before: { "Freight bill figures": d.freightFigures ? "On" : "Off" }, after: { "Freight bill figures": on ? "On" : "Off" }, at: now, workspaceId }, tx);
  });
  return { ok: true };
}

/** What this driver's percent covers when their agreement differs from the fleet's (settlements plan 4.7): a list, or null to follow the fleet. The payroll office's (the caller checks payout); audited. */
export async function setPercentCovers(id: string, covers: string | null, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<ActResult> {
  const d = await prisma.driver.findFirst({ where: { id, workspaceId, ...driverInScope(await allowedFor(workspaceId, allowed)) }, select: { name: true, percentCovers: true } });
  if (!d) return { ok: false, error: "That driver does not exist." };
  const next = covers == null ? null : coversText(parseCovers(covers));
  if (d.percentCovers === next) return { ok: true };
  const said = (v: string | null) => (v == null ? "The fleet's setting" : coversWords(parseCovers(v)));
  await prisma.$transaction(async (tx) => {
    await tx.driver.update({ where: { id }, data: { percentCovers: next } });
    await recordAudit({ entity: "fleet", entityId: id, action: "percent_covers_set", summary: `${d.name}: their percent covers ${next == null ? "what the fleet's setting says" : said(next)}`, before: { "Percent covers": said(d.percentCovers) }, after: { "Percent covers": said(next) }, at: now, workspaceId }, tx);
  });
  return { ok: true };
}

/**
 * Enter or correct the day a driver's lease ended (the billing office's): for a driver out of service, or one brought back while escrow from the old lease is still held (Drivers plan Q5).
 * Audited; the date escrow is due back moves with it. Decided under the driver's row lock, so a reactivation or a return of the escrow cannot cross it.
 */
export async function setLeaseEnd(id: string, typed: string, now = new Date(), workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<ActResult> {
  const d = await prisma.driver.findFirst({ where: { id, workspaceId, ...driverInScope(await allowedFor(workspaceId, allowed)) }, select: { name: true } });
  if (!d) return { ok: false, error: "That driver does not exist." };
  const check = checkLeaseEnd(typed, toCentralLocal(now.getTime(), await workspaceTimezone(workspaceId)).slice(0, 10));
  if (!check.ok) return { ok: false, error: check.error };
  return prisma.$transaction(async (tx): Promise<ActResult> => {
    await tx.$queryRaw`select id from drivers where id = ${id} and workspace_id = ${workspaceId} for update`;
    const locked = await tx.driver.findFirst({ where: { id, workspaceId }, select: { active: true, leaseEndedOn: true } });
    if (!locked) return { ok: false, error: "That driver does not exist." };
    // In service: only a driver brought back with an old lease's end on file and its escrow still held (Q5); a driver on their current lease has no end to date.
    if (locked.active && (!locked.leaseEndedOn || ((await ledgerBalances(tx, workspaceId, [id])).get(id)?.escrowHeldCents ?? 0) <= 0)) return { ok: false, error: `${d.name} is in service on their lease. Take them out of service first.` };
    // A calendar date, read as it is stored: no clock moves it.
    const was = locked.leaseEndedOn ? locked.leaseEndedOn.toISOString().slice(0, 10) : null;
    if (was === check.day) return { ok: true };
    await tx.driver.update({ where: { id }, data: { leaseEndedOn: new Date(`${check.day}T00:00:00Z`) } });
    await recordAudit({ entity: "fleet", entityId: id, action: "lease_end_set", summary: `${d.name}: lease ended ${check.day}${was ? ` (was ${was})` : ""}, escrow due back by ${escrowDueBy(check.day)}`, before: { "Lease ended": was }, after: { "Lease ended": check.day, "Escrow due back by": escrowDueBy(check.day) }, at: now, workspaceId }, tx);
    return { ok: true };
  });
}

// ── Trucks ─────────────────────────────────────────────────────────────────────────────────────

function truckSnapshot(v: TruckValues): AuditSnapshot {
  return {
    Name: v.name,
    Type: v.type || null,
    Make: v.make || null,
    Model: v.model || null,
    Year: v.year || null,
    "Miles per gallon": v.mpg || null,
    Fuel: v.fuelType || null,
    "Payload (lb)": v.payloadLbs || null,
    "Cargo length (ft)": v.maxLengthFt || null,
    "Cargo width (ft)": v.maxWidthFt || null,
    "Cargo height (in)": v.maxHeightIn || null,
    "Fuel tanks (gal)": v.tankGallons || null,
    Liftgate: v.hasLiftgate === "yes" ? "Yes" : null,
    Ramp: v.hasRamp === "yes" ? "Yes" : null,
    "Pallet jack": v.hasPalletJack === "yes" ? "Yes" : null,
    "Home base": v.homeBaseAddress || null,
    Terminal: v.terminal || null,
    VIN: v.vin || null
  };
}

/** A truck's values with every number written the way it is stored, so 6.80 typed over a stored 6.8 is not a change. */
const canonicalTruck = (v: TruckValues, mpg: number | null, s: { year: number | null; payloadLbs: number | null; maxLengthFt: number | null; maxWidthFt: number | null; maxHeightIn: number | null; tankGallons: number | null }): TruckValues => {
  const text = (n: number | null) => (n == null ? "" : String(n));
  return { ...v, mpg: text(mpg), year: text(s.year), payloadLbs: text(s.payloadLbs), maxLengthFt: text(s.maxLengthFt), maxWidthFt: text(s.maxWidthFt), maxHeightIn: text(s.maxHeightIn), tankGallons: text(s.tankGallons) };
};

/**
 * Trucks plan 1.1 and Q1: a truck outside the person's terminals reads as not there (so it cannot be changed by id alone), a person limited to some terminals adds and moves trucks only
 * inside them, and the terminal is one on the list, never a new name made here (a truck already at a terminal since retired may stay there). `allowed` stands in for the request's limit in tests.
 */
const NAME_TAKEN = "A truck with that name already exists.";
export const TRUCK_CHANGED_SINCE_OPENED = "This truck changed since you opened it. Your typing is kept: reopen to see the new values.";
export const COST_PROFILE_CHANGED_SINCE_OPENED = "This cost profile changed since you opened it. Your typing is kept: reopen to see the new values.";

/** Trucks plan 4.1 (Chris's note): who holds a VIN is said only to someone who may see that truck. */
export function vinClashText(other: { name: string | null; terminal: string | null; archivedAt: Date | null }, al: Terminals): string {
  if (!inScope(al, other.terminal)) return "That VIN is already on another truck on this desk.";
  return `That VIN is already on ${other.name ?? "another truck"}${other.archivedAt ? ", which is archived. Restore it instead of adding it again" : ""}.`;
}

/** Trailers plan 4.2 (Q7 = across trailers and trucks): every VIN on file in the workspace (in service or archived). */
export async function allDeskVins(workspaceId: string, tx: Prisma.TransactionClient | typeof prisma = prisma): Promise<Set<string>> {
  const [trucks, trailers] = await Promise.all([
    tx.vehicle.findMany({ where: { workspaceId, vin: { not: null } }, select: { vin: true } }),
    tx.trailer.findMany({ where: { workspaceId, vin: { not: null } }, select: { vin: true } })
  ]);
  const out = new Set<string>();
  for (const x of [...trucks, ...trailers]) {
    const v = normalizeVin(x.vin);
    if (v) out.add(v);
  }
  return out;
}

/** Cross-table VIN clash check under the transaction lock (archived rows included; out-of-scope units never named). */
export async function vinClashOnDesk(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  rawVin: string | null | undefined,
  al: Terminals,
  except: { vehicleId?: string | null; trailerId?: string | null } = {}
): Promise<string | null> {
  const vin = normalizeVin(rawVin);
  if (!vin) return null;
  const [truck, trailer] = await Promise.all([
    tx.vehicle.findFirst({
      where: { workspaceId, vin: { equals: vin, mode: "insensitive" }, ...(except.vehicleId ? { id: { not: except.vehicleId } } : {}) },
      select: { name: true, terminal: true, archivedAt: true }
    }),
    tx.trailer.findFirst({
      where: { workspaceId, vin: { equals: vin, mode: "insensitive" }, ...(except.trailerId ? { id: { not: except.trailerId } } : {}) },
      select: { number: true, terminal: true, archivedAt: true }
    })
  ]);
  if (truck) return vinClashText(truck, al);
  if (trailer) {
    if (!inScope(al, trailer.terminal)) return "That VIN is already on another trailer on this desk.";
    return `That VIN is already on ${trailer.number}${trailer.archivedAt ? ", which is archived. Restore it instead of adding it again" : ""}.`;
  }
  return null;
}

/** The one lock order (Trucks plan): lockWorkspace first, then the truck's row. */
async function lockTruck(tx: Prisma.TransactionClient, workspaceId: string, id: string): Promise<void> {
  await tx.$queryRaw`select id from vehicles where id = ${id} and workspace_id = ${workspaceId} for update`;
}

/** Another in-service truck of this name (ignoring case). Read inside the transaction, after lockWorkspace (Trucks plan 2.4). */
async function truckNameTaken(tx: Prisma.TransactionClient, workspaceId: string, name: string, exceptId: string | null): Promise<boolean> {
  return (await tx.vehicle.count({ where: { workspaceId, archivedAt: null, name: { equals: name, mode: "insensitive" }, ...(exceptId ? { id: { not: exceptId } } : {}) } })) > 0;
}

/** A stored truck as the form's values, every number written the way it is stored. */
export function truckFormOf(t: Prisma.VehicleGetPayload<object>): TruckValues {
  const stored = (d: Prisma.Decimal | null) => (d == null ? "" : String(num(d)));
  return {
    name: t.name ?? "",
    type: t.type ?? "",
    mpg: stored(t.mpg),
    fuelType: t.fuelType ?? "",
    homeBaseAddress: t.homeBaseAddress ?? "",
    terminal: t.terminal ?? "",
    make: t.make ?? "",
    model: t.model ?? "",
    year: t.year == null ? "" : String(t.year),
    payloadLbs: t.payloadLbs == null ? "" : String(t.payloadLbs),
    maxLengthFt: stored(t.maxLengthFt),
    maxWidthFt: stored(t.maxWidthFt),
    maxHeightIn: stored(t.maxHeightIn),
    tankGallons: stored(t.tankCapacityGallons),
    hasLiftgate: t.hasLiftgate ? "yes" : "",
    hasRamp: t.hasRamp ? "yes" : "",
    hasPalletJack: t.hasPalletJack ? "yes" : "",
    vin: t.vin ?? ""
  };
}

/**
 * Trucks plan 2.1: what the truck form opened with, over the form's own fields only. An ELD sync writes position, hours and idle, none of which is here, so it never makes a false
 * conflict. The page sends it with the form; the save compares it with the row it has locked.
 */
export function truckFormFingerprint(t: Prisma.VehicleGetPayload<object>): string {
  return fingerprintOf({ ...truckFormOf(t) });
}

/**
 * Trucks plan 1.5: the terminals a truck may be put in by this person: the active list, held to their limit. `limited` says the form offers no "None" (a truck with no terminal is outside
 * every limit, so they would lose it).
 */
export async function truckTerminalChoices(workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<{ names: string[]; limited: boolean }> {
  const al = await allowedFor(workspaceId, allowed);
  const names = await terminalNames(workspaceId);
  return { names: names.filter((n) => inScope(al, n)), limited: al != null };
}

export async function saveTruck(raw: Record<string, unknown>, id: string | null, now = new Date(), opts: { allowed?: Terminals } = {}): Promise<SaveResult<keyof TruckValues>> {
  const check = validateTruck(raw);
  if (!check.ok) return { ok: false, errors: check.errors };
  const openedAs = typeof raw.fingerprint === "string" && raw.fingerprint ? raw.fingerprint : null;
  const ws = await currentWorkspace();
  const v = check.value;
  const al = await allowedFor(ws.id, opts.allowed);
  const prevTruck = id == null ? null : await prisma.vehicle.findFirst({ where: { id, workspaceId: ws.id, ...truckInScope(al) }, select: { terminal: true } });
  if (id != null && !prevTruck) return { ok: false, error: "That truck does not exist." };
  const typedTerminal = cleanTerminalName(v.terminal);
  if (typedTerminal) {
    const listed = await prisma.terminal.findFirst({ where: { workspaceId: ws.id, archivedAt: null, name: { equals: typedTerminal, mode: "insensitive" } }, select: { name: true } });
    if (listed) v.terminal = listed.name;
    else if (prevTruck?.terminal && prevTruck.terminal.toLowerCase() === typedTerminal.toLowerCase()) v.terminal = prevTruck.terminal;
    else return { ok: false, errors: { terminal: "That terminal is not on the list. An admin adds terminals in Settings." } };
  } else v.terminal = "";
  const outside = terminalChoiceError(al, v.terminal);
  if (outside) return { ok: false, errors: { terminal: outside } };
  const data = {
    name: v.name,
    type: v.type || null,
    mpg: check.mpg,
    fuelType: v.fuelType || null,
    homeBaseAddress: v.homeBaseAddress || null,
    terminal: v.terminal || null,
    make: v.make || null,
    model: v.model || null,
    year: check.specs.year,
    payloadLbs: check.specs.payloadLbs,
    maxLengthFt: check.specs.maxLengthFt,
    maxWidthFt: check.specs.maxWidthFt,
    maxHeightIn: check.specs.maxHeightIn,
    tankCapacityGallons: check.specs.tankGallons,
    hasLiftgate: v.hasLiftgate === "yes",
    hasRamp: v.hasRamp === "yes",
    hasPalletJack: v.hasPalletJack === "yes",
    vin: v.vin || null
  };
  const after = truckSnapshot(canonicalTruck(v, check.mpg, check.specs));
  /** Trucks plan 4.1 & Trailers Q7: a VIN is one unit across trucks and trailers (archived included), named only within the person's terminals. */
  const vinClash = (tx: Prisma.TransactionClient, exceptId: string | null): Promise<string | null> =>
    vinClashOnDesk(tx, ws.id, v.vin, al, { vehicleId: exceptId });

  if (id == null) {
    const created = await prisma.$transaction(async (tx) => {
      // A workspace holds only its plan's number of trucks; the count is taken with the workspace locked so two adds at the edge cannot both pass. The name is checked under the
      // same lock (Trucks plan 2.4, Q3 = A), so two adds of one name cannot both pass either.
      await lockWorkspace(tx, ws.id);
      if (await truckNameTaken(tx, ws.id, v.name, null)) return { nameTaken: true as const };
      const vinTaken = await vinClash(tx, null);
      if (vinTaken) return { vinTaken };
      const room = await roomFor("truck", 1, ws.id, tx);
      if (!room.ok) return room;
      const t = await tx.vehicle.create({ data: { workspaceId: ws.id, ...data } });
      await recordAudit({ entity: "fleet", entityId: t.id, action: "truck_added", summary: `${v.name} added as a truck`, before: null, after, at: now, workspaceId: ws.id }, tx);
      return t;
    });
    if ("nameTaken" in created) return { ok: false, errors: { name: NAME_TAKEN } };
    if ("vinTaken" in created) return { ok: false, errors: { vin: created.vinTaken } };
    if ("ok" in created) return { ok: false, error: created.message };
    // The home base is found after the save has committed, and never fails it.
    await saveTruckHomeCoordinates(created.id);
    return { ok: true, id: created.id, changed: true };
  }
  // Trucks plan 2.1: the workspace, then the truck's row, are locked (the one lock order every truck write takes), and everything this save decides on is read from the locked row: the
  // fingerprint of what the form opened with, the name clash, what changed. Two saves from one opening cannot both pass.
  const out = await prisma.$transaction(async (tx): Promise<SaveResult<keyof TruckValues> & { addressMoved?: boolean }> => {
    await lockWorkspace(tx, ws.id);
    await lockTruck(tx, ws.id, id);
    const prev = await tx.vehicle.findFirst({ where: { id, workspaceId: ws.id, ...truckInScope(al) } });
    if (!prev) return { ok: false, error: "That truck does not exist." };
    if (openedAs && openedAs !== truckFormFingerprint(prev)) return { ok: false, error: TRUCK_CHANGED_SINCE_OPENED };
    if (await truckNameTaken(tx, ws.id, v.name, id)) return { ok: false, errors: { name: NAME_TAKEN } };
    const vinTaken = await vinClash(tx, id);
    if (vinTaken) return { ok: false, errors: { vin: vinTaken } };
    const before = truckSnapshot(truckFormOf(prev));
    const moved = Object.keys(after).filter((k) => String(before[k] ?? "") !== String(after[k] ?? ""));
    if (moved.length === 0) return { ok: true, id, changed: false };
    // A moved home base has no point until it is found again; the old one must not outlive the address it was found for.
    const addressMoved = (prev.homeBaseAddress ?? "") !== (v.homeBaseAddress ?? "");
    await tx.vehicle.update({ where: { id }, data: { ...data, ...(addressMoved ? { homeBaseLat: null, homeBaseLng: null } : {}) } });
    await recordAudit({ entity: "fleet", entityId: id, action: "truck_changed", summary: `${v.name}: changed ${moved.join(", ").toLowerCase()}`, before, after, at: now, workspaceId: ws.id }, tx);
    return { ok: true, id, changed: true, addressMoved };
  });
  if (!out.ok) return out;
  if (out.addressMoved) await saveTruckHomeCoordinates(id);
  return { ok: true, id, changed: out.changed };
}

/** Archive a truck (hide it from new work, keep its history), or restore it. A truck with an open load cannot be archived. */
export async function setTruckArchived(id: string, archived: boolean, now = new Date(), opts: { allowed?: Terminals; workspaceId?: string } = {}): Promise<ActResult> {
  const workspaceId = opts.workspaceId ?? currentWorkspaceId();
  const al = await allowedFor(workspaceId, opts.allowed);
  // Trucks plan 2.3: under the workspace lock and the truck's own row lock, its open loads, its drivers and (for a restore) the name are read again, so an assignment or another restore
  // in the meantime is seen before anything is written.
  return prisma.$transaction(async (tx): Promise<ActResult> => {
    await lockWorkspace(tx, workspaceId);
    await lockTruck(tx, workspaceId, id);
    const t = await tx.vehicle.findFirst({ where: { id, workspaceId, ...truckInScope(al) }, include: { loads: { where: { deletedAt: null, status: { in: OPEN_LOAD } } }, drivers: { where: { active: true } } } });
    if (!t) return { ok: false, error: "That truck does not exist." };
    const isArchived = t.archivedAt != null;
    if (isArchived === archived) return { ok: true };
    if (archived && t.loads.length > 0) {
      return { ok: false, error: `${t.name} is on ${list(t.loads.map((l) => l.loadNumber ?? "a load"))}. Finish or move ${t.loads.length === 1 ? "that load" : "those loads"} first.` };
    }
    if (archived) {
      const hooked = await tx.trailer.findFirst({ where: { workspaceId, archivedAt: null, currentVehicleId: id }, select: { number: true, terminal: true } });
      if (hooked) {
        const trLabel = inScope(al, hooked.terminal) ? hooked.number : "a trailer";
        return { ok: false, error: `${t.name} still pulls ${trLabel}. Unhook it first.` };
      }
    }
    if (!archived) {
      // Restoring a truck is adding one to the plan's count: archive, add another and restore must not get past the limit. Nor may it bring back a second truck of one name.
      if (await truckNameTaken(tx, workspaceId, t.name ?? "", id)) return { ok: false, error: `Another truck in service is named ${t.name}. Rename one of them first.` };
      const room = await roomFor("truck", 1, workspaceId, tx);
      if (!room.ok) return { ok: false, error: room.message };
    }
    await tx.vehicle.update({ where: { id }, data: archived ? { archivedAt: now, active: false } : { archivedAt: null, active: true } });
    if (archived && t.drivers.length > 0) await tx.driver.updateMany({ where: { assignedVehicleId: id }, data: { assignedVehicleId: null } });
    await recordAudit(
      {
        entity: "fleet",
        entityId: id,
        action: archived ? "truck_archived" : "truck_restored",
        summary: `${t.name} ${archived ? `archived${t.drivers.length > 0 ? `; ${list(t.drivers.map((d) => d.name))} no longer assigned to it` : ""}` : "restored"}`,
        before: { Status: isArchived ? "Archived" : "In service" },
        after: { Status: archived ? "Archived" : "In service" },
        at: now,
        workspaceId
      },
      tx
    );
    return { ok: true };
  });
}

// ── Cost profile ───────────────────────────────────────────────────────────────────────────────

/** Fields saved as null when left blank; the rest save 0 (or their own default, see profileRecord). */
const NULLABLE: ProfileKey[] = ["truckReplacementMonthly", "annualFixedCosts", "otherFixedMonthly", "lastFuelPricePerGallon", "detentionHourlyRate", "freeGraceMinutes"];
/** The daily revenue target a blank field means: the phone's own default. */
const DEFAULT_DAILY_TARGET = 350;
const PERCENT_KEYS = PROFILE_FIELDS.filter((f) => f.percent).map((f) => f.key);
const BUCKET_KEYS: ProfileKey[] = ["insuranceLiabilityMonthly", "insurancePhysicalDamageMonthly", "insuranceCargoMonthly", "insuranceGeneralLiabilityMonthly", "insuranceOtherMonthly"];
const ROUTE_KEYS: ProfileKey[] = ["routeBaseMinimum", "routeIncludedMiles", "routeIncludedStops", "routeOveragePerMile", "routeOveragePerStop"];
/** Written one by one in profileRecord, not by the general rule. */
const SPECIAL: ProfileKey[] = [...BUCKET_KEYS, ...ROUTE_KEYS, ...PERCENT_KEYS, "monthlyInsurance", "dailyRevenueTarget", "hiredDriverHourlyRate", "hiredDriverRatePerMile"];

const fraction = (percent: number | null): Prisma.Decimal | null => (percent == null ? null : new Prisma.Decimal(percent).div(100).toDecimalPlaces(4));

/** A stored cost profile as the form's numbers (percents as typed, 18 for 0.18). */
export function profileNumbersOf(p: Record<string, unknown> | null): ProfileNumbers {
  const out = {} as ProfileNumbers;
  for (const f of PROFILE_FIELDS) {
    const raw = p?.[f.key];
    out[f.key] = raw == null ? null : f.percent ? new Prisma.Decimal(raw as never).mul(100).toDecimalPlaces(4).toNumber() : numOrNull(raw as never);
  }
  return out;
}

/** The answers that are not numbers, read back from a stored profile. A truck with no profile yet starts as Owner + driver: the drivers work for the fleet. */
export function profileChoicesOf(p: Record<string, unknown> | null): ProfileChoices {
  if (!p) return { archetype: "hired_driver", payKind: "hourly", fscCut: null, insuranceItemised: false, routeMinimumOn: false };
  const buckets = {
    liability: num(p.insuranceLiabilityMonthly as never),
    physicalDamage: num(p.insurancePhysicalDamageMonthly as never),
    cargo: num(p.insuranceCargoMonthly as never),
    generalLiability: num(p.insuranceGeneralLiabilityMonthly as never),
    other: num(p.insuranceOtherMonthly as never)
  };
  return {
    archetype: normalizeArchetype(p.archetype as string | null),
    payKind: p.hiredDriverPayKind === "cpm" ? "cpm" : "hourly",
    fscCut: normalizeFscCutAnswer(p.fscCutApplies as string | null),
    insuranceItemised: categoriesCarrySplit(buckets),
    routeMinimumOn: num(p.routeBaseMinimum as never) > 0
  };
}

/**
 * What is written for a checked form. Fields the answers do not use are left as they were, as the phone does, so switching a truck
 * from Owner + driver to Leased-on and back finds the driver's pay where it was.
 */
export function profileRecord(numbers: ProfileNumbers, choices: ProfileChoices, now: Date): Record<string, unknown> {
  const n = (k: ProfileKey) => numbers[k];
  const rec: Record<string, unknown> = {};
  for (const f of PROFILE_FIELDS) if (!SPECIAL.includes(f.key)) rec[f.key] = n(f.key) ?? (NULLABLE.includes(f.key) ? null : 0);

  const ins = resolveWizardInsurance(
    n("monthlyInsurance") ?? 0,
    { liability: n("insuranceLiabilityMonthly") ?? 0, physicalDamage: n("insurancePhysicalDamageMonthly") ?? 0, cargo: n("insuranceCargoMonthly") ?? 0, generalLiability: n("insuranceGeneralLiabilityMonthly") ?? 0, other: n("insuranceOtherMonthly") ?? 0 },
    choices.insuranceItemised
  );
  rec.monthlyInsurance = ins.monthlyInsurance;
  rec.insuranceLiabilityMonthly = ins.categories.liability;
  rec.insurancePhysicalDamageMonthly = ins.categories.physicalDamage;
  rec.insuranceCargoMonthly = ins.categories.cargo;
  rec.insuranceGeneralLiabilityMonthly = ins.categories.generalLiability;
  rec.insuranceOtherMonthly = ins.categories.other;

  rec.dailyRevenueTarget = n("dailyRevenueTarget") ?? DEFAULT_DAILY_TARGET;
  rec.factoringFeePct = fraction(n("factoringFeePct")) ?? 0;
  rec.archetype = choices.archetype;
  rec.hiredDriverPayKind = choices.payKind;

  if (choices.archetype === "hired_driver") {
    if (choices.payKind === "cpm") rec.hiredDriverRatePerMile = n("hiredDriverRatePerMile");
    else rec.hiredDriverHourlyRate = n("hiredDriverHourlyRate");
    rec.laborBurdenPct = fraction(n("laborBurdenPct"));
    rec.hourlyTargetConfirmedAt = now;
  }
  if (choices.archetype === "leased_on") {
    rec.carrierCutPct = fraction(n("carrierCutPct"));
    rec.fscCutApplies = choices.fscCut;
  }
  for (const k of ROUTE_KEYS) rec[k] = choices.routeMinimumOn ? (n(k) ?? null) : null;
  return rec;
}

const CHOICE_LABEL = { archetype: "Who drives", payKind: "Driver pay basis", fscCut: "Cut taken from fuel surcharge", insuranceItemised: "Insurance itemised", routeMinimum: "Route minimum" };

/** The applicable numbers and the answers as label/value pairs, for the audit diff and the "nothing changed" check. */
function profileFlat(numbers: ProfileNumbers, choices: ProfileChoices): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  for (const f of PROFILE_FIELDS) if (profileFieldApplies(f.key, choices)) out[`${f.label} (${f.unit})`] = numbers[f.key] ?? (NULLABLE.includes(f.key) ? null : 0);
  out[CHOICE_LABEL.archetype] = COST_ARCHETYPES.find((a) => a.value === choices.archetype)?.label ?? choices.archetype;
  if (choices.archetype === "hired_driver") out[CHOICE_LABEL.payKind] = choices.payKind === "cpm" ? "Per mile" : "Hourly";
  if (choices.archetype === "leased_on") out[CHOICE_LABEL.fscCut] = choices.fscCut === "yes" ? "Yes" : choices.fscCut === "no" ? "No" : choices.fscCut === "not_sure" ? "Not sure" : null;
  out[CHOICE_LABEL.insuranceItemised] = choices.insuranceItemised ? "Yes" : "No";
  out[CHOICE_LABEL.routeMinimum] = choices.routeMinimumOn ? "On" : "Off";
  return out;
}

export async function saveCostProfile(vehicleId: string, raw: Record<string, unknown>, now = new Date(), opts: { allowed?: Terminals } = {}): Promise<SaveResult<ProfileErrorKey> & { floors?: { breakEven: number; survival: number } }> {
  const check = validateProfile(raw);
  if (!check.ok) return { ok: false, errors: check.errors };
  const workspaceId = currentWorkspaceId();
  const al = await allowedFor(workspaceId, opts.allowed);
  const openedAs = typeof raw.fingerprint === "string" && raw.fingerprint ? raw.fingerprint : null;
  // Trucks plan 2.2: the profile is read again inside the transaction, under the workspace lock and the truck's row lock, and create or update is decided from that read. Two first saves
  // on a new truck cannot both create (no P2002), and a save from a form opened before someone else's save is refused instead of silently moving the floor every open load is judged by.
  return prisma.$transaction(async (tx): Promise<SaveResult<ProfileErrorKey> & { floors?: { breakEven: number; survival: number } }> => {
    await lockWorkspace(tx, workspaceId);
    await lockTruck(tx, workspaceId, vehicleId);
    const vehicle = await tx.vehicle.findFirst({ where: { id: vehicleId, workspaceId, ...truckInScope(al) }, include: { costProfile: true } });
    if (!vehicle) return { ok: false, error: "That truck does not exist." };
    const prev = vehicle.costProfile;
    if (openedAs && openedAs !== costProfileFingerprint(prev as never)) return { ok: false, error: COST_PROFILE_CHANGED_SINCE_OPENED };

    const base = prev ? profileMathInput(prev as never) : {};
    const floors = profileFloors(check.numbers, check.choices, base);
    const breakEven = new Prisma.Decimal(floors.breakEvenRpm).toDecimalPlaces(4);
    const survival = new Prisma.Decimal(floors.survivalFloorRpm).toDecimalPlaces(4);
    const result = { floors: { breakEven: breakEven.toNumber(), survival: survival.toNumber() } };

    const before = prev ? profileFlat(profileNumbersOf(prev as never), profileChoicesOf(prev as never)) : {};
    const after = profileFlat(check.numbers, check.choices);
    const moved = Object.keys(after).filter((k) => (prev ? before[k] : undefined) !== after[k] && !(prev && before[k] === undefined && after[k] === null));
    const floorMoved = prev != null && (num(prev.breakEvenRpm) !== breakEven.toNumber() || numOrNull(prev.survivalFloorRpm) !== survival.toNumber());
    if (prev && moved.length === 0 && !floorMoved) return { ok: true, id: vehicleId, changed: false, ...result };

    const common = { ...profileRecord(check.numbers, check.choices, now), breakEvenRpm: breakEven, survivalFloorRpm: survival };
    if (prev) await tx.costProfile.update({ where: { vehicleId }, data: common as Prisma.CostProfileUncheckedUpdateInput });
    else await tx.costProfile.create({ data: { ...(common as Omit<Prisma.CostProfileUncheckedCreateInput, "vehicleId">), vehicleId } });
    await recordAudit(
      {
        entity: "fleet",
        entityId: vehicleId,
        action: "cost_profile_changed",
        summary: prev && !floorMoved ? `${vehicle.name}: cost profile changed, the break-even floor stays ${dollars(breakEven.toNumber())}` : `${vehicle.name}: break-even floor ${prev ? `${dollars(num(prev.breakEvenRpm))} to ` : ""}${dollars(breakEven.toNumber())}`,
        before: { "Break-even floor": prev ? dollars(num(prev.breakEvenRpm)) : null, "Survival floor": prev ? dollars(num(prev.survivalFloorRpm)) : null, ...Object.fromEntries(moved.map((k) => [k, before[k] ?? null])) },
        after: { "Break-even floor": dollars(breakEven.toNumber()), "Survival floor": dollars(survival.toNumber()), ...Object.fromEntries(moved.map((k) => [k, after[k] ?? null])) },
        at: now,
        workspaceId
      },
      tx
    );
    return { ok: true, id: vehicleId, changed: true, ...result };
  });
}

/** Trucks plan 2.2: what the cost-profile form opened with, over its numbers and answers; "none" when the truck has no profile yet, so two first saves from one opening cannot both pass. */
export function costProfileFingerprint(p: Record<string, unknown> | null): string {
  if (!p) return "none";
  const n = profileNumbersOf(p);
  const c = profileChoicesOf(p);
  return fingerprintOf({ ...Object.fromEntries(Object.entries(n).map(([k, v]) => [k, v == null ? "" : String(v)])), ...Object.fromEntries(Object.entries(c).map(([k, v]) => [`choice.${k}`, v == null ? "" : String(v)])) });
}

/** One truck with its cost profile as form numbers and answers, the part of the profile the form does not edit, and what is on it now. */
export async function getTruckDetail(id: string, workspaceId = currentWorkspaceId(), allowed?: Terminals) {
  // Trucks plan 1.1: a truck outside the person's terminals is not found.
  const t = await prisma.vehicle.findFirst({
    where: { id, workspaceId, ...truckInScope(await allowedFor(workspaceId, allowed)) },
    include: { costProfile: true, drivers: { where: { active: true }, orderBy: { name: "asc" } }, loads: { where: { deletedAt: null, status: { in: OPEN_LOAD } }, orderBy: { scheduledDate: "asc" } } }
  });
  if (!t) return null;
  const p = t.costProfile;
  return {
    vehicle: t,
    numbers: profileNumbersOf(p as never),
    choices: profileChoicesOf(p as never),
    /** What the form does not edit (the self-employment reserve), so the preview uses the same inputs the stored floor did. */
    base: p ? profileMathInput(p as never) : {},
    stored: p ? { breakEven: num(p.breakEvenRpm), survival: numOrNull(p.survivalFloorRpm) } : null,
    /** Trucks plan 2.1 and 2.2: what the two forms opened with, compared with the locked row on save. */
    fingerprint: truckFormFingerprint(t),
    profileFingerprint: costProfileFingerprint(p as never)
  };
}
