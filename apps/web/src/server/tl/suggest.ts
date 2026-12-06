import { prisma } from "@/lib/db";
import { parsePayRate } from "@/lib/numbers";
import { rateConTotal } from "@/lib/pay";
import { notQuote } from "@/lib/quote-status";
import { num } from "./convert";
import { assignDriver, DispatchError } from "./dispatch";
import { pickerOptions, rankDrivers, withoutPay, type AssignDriverOption, type Suggestion } from "./driver-rank";
export type { AssignDriverOption, Suggestion } from "./driver-rank";
import type { PayKind } from "./projector";
import { loadInclude } from "./queries";
import { currentTerminal } from "./terminal";
import { currentAllowed } from "./scope";
import { currentWorkspaceId } from "./workspace";
import { inTerminal } from "./terminal-sql";
import { loadWindow } from "@/lib/schedule";
import { inScope, type Terminals } from "@/lib/scope";
import { isReasonCode, type ReasonNeed, type Reasons } from "@/lib/assign-reasons";

type PayFound = { kind: "pay"; payKind: string; rate: string } | { kind: "missing"; error: string } | { kind: "none" };

/**
 * A driver's usual pay, as the form would send it; "missing" when they have none, with who sets it. A driver who is not found, not active or outside the person's terminals is "none": left to
 * assignDriver to refuse with its own words, and never named here (DQ review m12).
 */
export async function usualPayOf(driverId: string, workspaceId = currentWorkspaceId(), allowed?: Terminals): Promise<PayFound> {
  const scope = allowed !== undefined ? allowed : await currentAllowed(workspaceId);
  const d = await prisma.driver.findFirst({ where: { id: driverId, workspaceId, active: true }, select: { name: true, defaultPayKind: true, defaultPayRate: true, terminal: true } });
  if (!d || !inScope(scope, d.terminal)) return { kind: "none" };
  if (!d.defaultPayKind || d.defaultPayRate == null) return { kind: "missing", error: `${d.name} has no usual pay set. Ask billing or an admin to set it on their driver page.` };
  return { kind: "pay", payKind: d.defaultPayKind, rate: String(d.defaultPayRate) };
}

/**
 * The pay saved for someone who may not see driver pay (billing_details), whatever the request says. The driver who already has the load keeps the pay on it: billing may have set it for this
 * load, and a re-save must not put the usual pay over it (DQ review M2). Another driver gets their usual pay.
 */
export async function payWithoutSeeing(loadId: string, driverId: string, workspaceId = currentWorkspaceId()): Promise<PayFound> {
  const allowed = await currentAllowed(workspaceId);
  const a = await prisma.assignment.findFirst({ where: { loadId, driverId, load: { workspaceId, deletedAt: null, ...inTerminal(allowed) } }, select: { payKind: true, payRate: true } });
  if (a) return { kind: "pay", payKind: a.payKind, rate: String(a.payRate) };
  return usualPayOf(driverId, workspaceId, allowed);
}

/** Only the known conditions, each a string: whatever else a client sends is dropped. */
const cleanReasons = (r: unknown): Reasons => {
  const out: Reasons = {};
  if (r && typeof r === "object") for (const [k, v] of Object.entries(r)) if (isReasonCode(k) && typeof v === "string") out[k] = v.slice(0, 300);
  return out;
};

/**
 * Who could take a load, for the Assign window on the dispatch queue and the planner. Every active driver is listed with what stops them
 * (a lapsed card, or another load at the same time); the best fits are suggested first. A fit is how much the load leaves over the cost
 * floor at that driver's usual pay: the load's own truck if it has one, else the truck the driver usually drives. Nothing here changes
 * anything; assigning is `assignDriver`, with the same checks as from the load page.
 */
export type AssignOptions = {
  loadNumber: string | null;
  lane: string;
  /** What a percent pay is taken of: the rate plus the fuel surcharge. */
  rateConTotal: number;
  hasTruck: boolean;
  drivers: AssignDriverOption[];
  suggestions: Suggestion[];
  /** Whether this person may see driver pay (billing_details): without it the pay and each fit's margin are left out, and the driver's usual pay is what gets saved. */
  seesPay: boolean;
  /** No stop of the load has a time yet, so nobody can be checked for another load at the same time: the window says so. */
  noTimes: boolean;
  /** Who has the load now, as the window opened: sent back with the assignment, so a change someone else made in between is refused instead of written over. */
  current: { assignmentVersion: number | null; driverId: string | null; status: string | null };
};

const MAX_SUGGESTIONS = 3;

export async function assignOptions(loadId: string, workspaceId = currentWorkspaceId(), opts: { limit?: number; allowed?: Terminals; seesPay?: boolean } = {}): Promise<AssignOptions | null> {
  const seesPay = opts.seesPay ?? true;
  // A person limited to some terminals reaches only those terminals' loads (and the loads not placed anywhere yet), whatever id arrives: another terminal's load is "gone", never read.
  const allowed = opts.allowed !== undefined ? opts.allowed : await currentAllowed(workspaceId);
  const load = await prisma.load.findFirst({ where: { id: loadId, workspaceId, deletedAt: null, ...notQuote, ...inTerminal(allowed) }, include: loadInclude });
  if (!load) return null;
  const { options, fits } = await rankDrivers(load, workspaceId, await currentTerminal(workspaceId), allowed);

  return {
    loadNumber: load.loadNumber,
    lane: `${load.originAddress ?? "?"} → ${load.destinationAddress ?? "?"}`,
    // A person who may not see driver pay sees neither the pay nor what the load pays (the percent base): the fits are still ranked on it, here on the server.
    rateConTotal: seesPay ? rateConTotal(num(load.quotedRevenue), num(load.fuelSurcharge)) : 0,
    hasTruck: load.vehicleId != null,
    drivers: seesPay ? pickerOptions(options) : withoutPay(pickerOptions(options)),
    suggestions: fits.slice(0, opts.limit ?? MAX_SUGGESTIONS).map((f) => (seesPay ? f : { ...f, payKind: null, payRate: null, leftOver: null })),
    seesPay,
    noTimes: loadWindow(load.stops) == null,
    current: { assignmentVersion: load.assignment?.assignmentVersion ?? null, driverId: load.assignment?.driverId ?? null, status: load.assignment?.status ?? null }
  };
}

/** `code` is the DispatchError's; `needs` lists every condition still without its own reason (src/lib/assign-reasons.ts), so the window asks for each at once. */
export type AssignOutcome = { ok: true } | { ok: false; error: string; code?: string; needs?: ReasonNeed[] };

/**
 * Assign from the dispatch queue or the planner. The same `assignDriver` as from the load page, with the same checks (a lapsed card, a load
 * already taken at that time unless a reason is given), but it answers with a result instead of sending the page somewhere: the window says what
 * went wrong in place, and the queue refreshes behind it.
 */
export async function assignFromQueue(i: { loadId: string; driverId: string; payKind: string; rate: string; reasons?: Reasons; overrideReason?: string; expected?: { assignmentVersion: number | null; driverId: string | null; status?: string | null } | null }, opts: { usualPayOnly?: boolean } = {}): Promise<AssignOutcome> {
  // Someone who may not see driver pay does not set it: the driver's usual pay is saved, whatever the request says, and a driver with none is refused with who sets it.
  if (opts.usualPayOnly) {
    const usual = await payWithoutSeeing(i.loadId, i.driverId);
    if (usual.kind === "missing") return { ok: false, code: "no_default_pay", error: usual.error };
    if (usual.kind === "none") return { ok: false, code: "driver_not_found", error: "That driver is not available." };
    i = { ...i, payKind: usual.payKind, rate: usual.rate };
  }
  const rate = parsePayRate(i.rate);
  if (rate == null) return { ok: false, error: "Type the pay rate, above zero." };
  try {
    await assignDriver({ loadId: i.loadId, driverId: i.driverId, pay: { kind: i.payKind as PayKind, rate }, reasons: cleanReasons(i.reasons), overrideReason: i.overrideReason ?? "", expected: i.expected ?? null, seesPay: !opts.usualPayOnly });
    return { ok: true };
  } catch (e) {
    if (e instanceof DispatchError) return { ok: false, error: e.message, code: e.code, ...(e.needs.length > 0 ? { needs: e.needs } : {}) };
    throw e;
  }
}
