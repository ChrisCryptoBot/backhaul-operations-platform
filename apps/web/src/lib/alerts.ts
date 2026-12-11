import { daysAgoWords } from "./overdue";
import { clearanceSoon, driverBlocker, type LicenseNeed } from "./clearance";
import { trailerBlocker, trailerClearanceSoon } from "./trailer-clearance";
import { activeWindow, loadWindow, windowsOverlap, type Window } from "./schedule";
import { activeTz } from "./tz";
import { handoffLevel, waitMinutes, waitWords } from "./relay";

/**
 * Alerts, derived from the rows on every request (nothing is stored): most are about a load; some (Alerts review Phase 5) are about a driver, a trailer, or the whole fleet. Three levels:
 *   block  fix this before the load goes out, or it will go wrong
 *   warn   look at this soon
 *   info   for your information
 * `RULES` is the catalogue the Rules page lists; `deriveAlerts` applies it. Pure.
 */
export type AlertLevel = "block" | "warn" | "info";
export type AlertCode =
  | "DRIVER_CLEARANCE"
  | "DOUBLE_BOOKED"
  | "PICKUP_NO_DRIVER"
  | "NO_TRUCK"
  | "LATE_ON_ROAD"
  | "AT_DOCK"
  | "LATE_TO_PICKUP"
  | "TRUCK_DOUBLE_BOOKED"
  | "SENT_NO_ANSWER"
  | "CLEARANCE_SOON"
  | "TRAILER_COMPLIANCE"
  | "BELOW_COST_UNASSIGNED"
  | "INVOICE_OVERDUE"
  | "MISSING_REFERENCE"
  | "READY_TO_INVOICE"
  | "MISSING_POD"
  | "DETENTION_UNBILLED"
  | "HANDOFF_WAITING"
  | "HANDOFF_DISCREPANCY"
  | "DRIVER_LINK_FLAG"
  // Alerts review Phase 5: what the desk could not spot before.
  | "OFF_DUTY_BOOKED"
  | "CLAIM_DATE"
  | "HOS_LOW"
  | "NOTHING_HEARD"
  | "TRAILER_PAST_FREE"
  | "CARD_IDLE"
  | "DRIVER_LINK_DOWN"
  | "DRIVER_WAITING"
  | "PHONE_REFUSED"
  | "IFTA_DUE"
  | "ESCROW_DUE";

/** The thresholds the rules use. Fixed for now; the settings screen will own them. */
export type AlertThresholds = { pickupHours: number; sentNoAnswerHours: number; clearanceDays: number };
export const ALERT_DEFAULTS: AlertThresholds = { pickupHours: 24, sentNoAnswerHours: 4, clearanceDays: 30 };

/** The fixed thresholds of the Phase 5 rules (the plan's numbers). */
export const CLAIM_SOON_DAYS = 7;
export const HOS_LOW_MINUTES = 60;
/** A drive clock older than this says nothing about now. */
export const HOS_FRESH_MINUTES = 60;
export const QUIET_HOURS = 4;
export const WAITING_MINUTES = 30;
export const DUE_SOON_DAYS = 14;
/** A refused phone stays on the list this long, unless the driver's phone is connected first. */
export const REFUSED_DAYS = 3;

export type RuleDef = { code: AlertCode; level: AlertLevel; title: string; appliesTo: string; trigger: (t: AlertThresholds) => string };

export const RULES: RuleDef[] = [
  {
    code: "DRIVER_LINK_FLAG",
    level: "block",
    title: "The driver's phone and the desk disagree",
    appliesTo: "Open loads on the driver link, and closed ones for a week",
    trigger: () => "The driver answered on their phone, but the desk could not apply it (the offer had been changed or taken back, or the desk shows the load differently): a block. A stop time from the phone that differs from the desk's is a warning. Either stays until someone marks it handled on the load; the first also goes when the load is assigned, sent or recalled again."
  },
  {
    code: "HANDOFF_DISCREPANCY",
    level: "block",
    title: "Something was reported wrong at a handoff",
    appliesTo: "Loads waiting for the next driver at a relay point",
    trigger: () => "A driver or dispatch reported a broken seal, damage or another discrepancy at the handoff, and dispatch has not acknowledged it. Nobody can take the load until it does."
  },
  {
    code: "DRIVER_LINK_DOWN",
    level: "block",
    title: "Messages are not reaching the drivers' phones",
    appliesTo: "The whole fleet, on the driver link",
    trigger: () => "The driver link has not run for 10 minutes, or something has waited 5 minutes for the phones: a block, since nothing the desk sends arrives. A message whose delivery gave up is a warning until it is sent again. Shown only with every terminal in view."
  },
  {
    code: "CLAIM_DATE",
    level: "block",
    title: "A claim date is close, or has passed",
    appliesTo: "Undecided OS&D claims",
    trigger: () => `An undecided claim must be acknowledged within 30 days and decided within 120, with a status letter every 60 days after that (49 CFR Part 370). Within ${CLAIM_SOON_DAYS} days of the next date: a warning; past it: a block.`
  },
  {
    code: "HANDOFF_WAITING",
    level: "warn",
    title: "A load is waiting in a yard for its next driver",
    appliesTo: "Loads waiting for the next driver at a relay point",
    trigger: () => "A driver dropped the load at a relay point and no next driver has taken it: a warning after an hour, a block after four."
  },
  {
    code: "DRIVER_CLEARANCE",
    level: "block",
    title: "Driver is not cleared for this trip",
    appliesTo: "Open loads with a driver",
    trigger: () =>
      "The assigned driver's card dates do not clear them for the whole trip: their CDL or medical card (whichever their license needs; Settings, Drivers) or their insurance certificate has expired, or lapses before the last stop's window closes, or a date their license needs is not on file. Also when their operating authority is not active or they failed the carrier check."
  },
  {
    code: "TRAILER_COMPLIANCE",
    level: "block",
    title: "Trailer cannot go out, or its papers are about to lapse",
    appliesTo: "Open loads with a trailer",
    trigger: (t) => `The trailer on the load is in the shop or out of service, or its registration or inspection date is in the past (a block), or falls within ${t.clearanceDays} days (a warning).`
  },
  {
    code: "DOUBLE_BOOKED",
    level: "block",
    title: "Driver is booked on overlapping loads",
    appliesTo: "Open loads with a driver",
    trigger: () => "Two open loads for one driver run from the first stop's earliest time to the last stop's latest time, and those windows overlap."
  },
  {
    code: "PICKUP_NO_DRIVER",
    level: "block",
    title: "Pickup is close and no driver has been sent",
    appliesTo: "Loads still waiting for a driver",
    trigger: (t) => `The first pickup is within ${t.pickupHours} hours (or already past) and no driver has been sent the load. A load with no stop times counts from the day it was booked for.`
  },
  {
    code: "TRUCK_DOUBLE_BOOKED",
    level: "block",
    title: "Truck is on overlapping loads",
    appliesTo: "Open loads with a truck",
    trigger: () => "Two open loads are on one truck and their windows (first stop's earliest time to the last stop's latest) overlap, whoever drives."
  },
  {
    code: "NO_TRUCK",
    level: "warn",
    title: "Load has no truck",
    appliesTo: "Open loads",
    trigger: () => "A load that is not yet delivered has no truck set, so it has no cost floor and no verdict."
  },
  {
    code: "LATE_ON_ROAD",
    level: "warn",
    title: "On the road and past its delivery window",
    appliesTo: "Loads on the road",
    trigger: () => "The final stop's delivery window closed before the driver got there. A driver who is at the dock in time is not late, however long the dock takes."
  },
  {
    code: "AT_DOCK",
    level: "warn",
    title: "At the delivery dock past free time",
    appliesTo: "Loads on the road",
    trigger: () => "The driver has been at the final stop longer than the load's free time (counted from the arrival, or from the appointment if they came early) and has not unloaded, so detention is running."
  },
  {
    code: "LATE_TO_PICKUP",
    level: "warn",
    title: "Pickup time has passed and the driver has not picked up",
    appliesTo: "Loads a driver has accepted, not yet on the road",
    trigger: () => "The driver has accepted the load, the first stop's window has closed, and the pickup has not been entered, so the load is not on the road."
  },
  {
    code: "SENT_NO_ANSWER",
    level: "warn",
    title: "Sent to a driver and no answer yet",
    appliesTo: "Loads sent to a driver",
    trigger: (t) => `The load was sent more than ${t.sentNoAnswerHours} hours ago and the driver has not accepted or declined. It is a block, however recently it was sent, once the pickup is within ${t.sentNoAnswerHours} hours or past.`
  },
  {
    code: "CLEARANCE_SOON",
    level: "warn",
    title: "Driver's CDL, medical card or insurance lapses soon",
    appliesTo: "Open loads with a driver",
    trigger: (t) => `The assigned driver's CDL or medical card (whichever their license needs) or insurance certificate expires within ${t.clearanceDays} days (Settings, Rules), after the trip ends.`
  },
  {
    code: "OFF_DUTY_BOOKED",
    level: "warn",
    title: "Driver is off duty on a day the load works",
    appliesTo: "Open loads with a driver",
    trigger: () => "A stop still to come falls on a day the driver's schedule or time off says they are not working."
  },
  {
    code: "HOS_LOW",
    level: "warn",
    title: "Driver is nearly out of drive time",
    appliesTo: "Loads on the road",
    trigger: () => `The driver's drive clock, read from the ELD within the last ${HOS_FRESH_MINUTES} minutes, has under ${HOS_LOW_MINUTES} minutes left.`
  },
  {
    code: "TRAILER_PAST_FREE",
    level: "warn",
    title: "Trailer dropped past free time with nothing booked",
    appliesTo: "Dropped trailers",
    trigger: () => "A trailer has sat unhooked longer than the company's free time (Settings, Rules) and no open load is on it."
  },
  {
    code: "CARD_IDLE",
    level: "warn",
    title: "Driver with no load has a lapsed or lapsing card",
    appliesTo: "Drivers in service with no open load",
    trigger: (t) => `The driver's CDL, medical card or insurance has lapsed (a warning: Chris, Alerts Q7), or lapses within ${t.clearanceDays} days (for your information). Fix it before they are booked.`
  },
  {
    code: "DRIVER_WAITING",
    level: "warn",
    title: "A driver has waited for an answer",
    appliesTo: "Driver messages",
    trigger: () => `A message from a driver has not been read or answered on the desk for ${WAITING_MINUTES} minutes.`
  },
  {
    code: "PHONE_REFUSED",
    level: "warn",
    title: "A driver's phone was refused",
    appliesTo: "Drivers on the driver link",
    trigger: () => `The desk refused a phone that used a driver's code (taken out of service, or another phone). Shown for ${REFUSED_DAYS} days, or until their phone is connected.`
  },
  {
    code: "IFTA_DUE",
    level: "warn",
    title: "A fuel-tax return is due and not filed",
    appliesTo: "The whole fleet",
    trigger: () => `The last quarter's IFTA return is due within ${DUE_SOON_DAYS} days, or is past due, and has not been filed. Only for a fleet that tracks IFTA miles; only to people who see pay and tax.`
  },
  {
    code: "ESCROW_DUE",
    level: "warn",
    title: "A driver's escrow is due back",
    appliesTo: "Drivers whose lease has ended",
    trigger: () => `Escrow is still held for a driver whose lease ended, and it is due back (45 days after the lease ended, 49 CFR 376.12(k)(6)) within ${DUE_SOON_DAYS} days or already. Only to people who see pay and tax.`
  },
  {
    code: "BELOW_COST_UNASSIGNED",
    level: "warn",
    title: "Load pays below the truck's cost and has no driver sent",
    appliesTo: "Loads waiting for a driver",
    trigger: () => "The load pays less than the truck's own cost, so the verdict card says Reject, and it has not been sent to a driver."
  },
  {
    code: "INVOICE_OVERDUE",
    level: "warn",
    title: "Invoice is past its payment terms",
    appliesTo: "Invoiced loads",
    trigger: () => "The invoice date plus its payment terms is in the past and the invoice is unpaid. An invoice of several loads is said once, on its first load; a supplemental invoice on its own."
  },
  {
    code: "MISSING_REFERENCE",
    level: "info",
    title: "A stop has no reference number",
    appliesTo: "Open loads with a driver",
    trigger: () => "A stop has no pickup or delivery number, which the dock will ask the driver for."
  },
  {
    code: "READY_TO_INVOICE",
    level: "info",
    title: "Delivered and not invoiced",
    appliesTo: "Delivered loads",
    trigger: () => "The load is delivered, or closed as a TONU with a fee, and no invoice has been created."
  },
  {
    code: "MISSING_POD",
    level: "info",
    title: "Delivered with no proof of delivery",
    appliesTo: "Delivered loads",
    trigger: () =>
      `The load was closed without proof of delivery, or was delivered ${POD_ALERT_DAYS} days ago or more and none is on file for every delivery stop (a warning). Customers often hold payment, and a factor will not fund it, until they have it. It goes once the load is paid.`
  },
  {
    code: "DETENTION_UNBILLED",
    level: "info",
    title: "Detention that was never billed",
    appliesTo: "Delivered loads",
    trigger: () => "A stop waited past the truck's free time and the invoice (or no invoice yet) does not carry the detention."
  },
  {
    code: "NOTHING_HEARD",
    level: "info",
    title: "Nothing heard from a load on the road",
    appliesTo: "Loads on the road",
    trigger: () => `No check call, truck location, stop or driver message for ${QUIET_HOURS} hours.`
  }
];

export const LEVEL_LABEL: Record<AlertLevel, string> = { block: "Block", warn: "Warn", info: "Info" };

export type AlertLoad = {
  id: string;
  loadNumber: string | null;
  status: string;
  paymentStatus: string | null;
  /** The invoices that stand on this load and are past their terms, counted the way the Invoices screen counts them (server/tl/aging.ts): the load's own, and any supplemental. */
  overdue?: Array<{ number: string | null; days: number; supplement: boolean }>;
  /** Detention that is owed on a delivered load and not on any invoice, in dollars (0 or absent when none). */
  detentionUnbilled?: number;
  verdict: "accept" | "caution" | "reject" | "needs_fuel" | null;
  /** Whether a truck is set on the load. Absent is read as having one, so a caller that does not know raises nothing. */
  hasTruck?: boolean;
  /** The truck on the load, when one is set (for two loads on one truck at once). */
  vehicle?: { id: string; name: string | null } | null;
  /** The fee on a TONU, which is billed like a delivery. */
  tonuFee?: number | null;
  /** When the load was delivered, for how long a proof of delivery has been missing. */
  completedAt?: Date | null;
  /** Delivery stops with no proof of delivery file on file (a proof with no stop named covers the load); absent when not known. */
  podStopsMissing?: number | null;
  deliveryStops?: number;
  /** True when a delivered load was closed with no proof of delivery. */
  closedWithoutPod?: boolean | null;
  /** The trailer unit on the load, when one is set. */
  trailer?: { number: string; status: string; registrationExpiry: Date | null; inspectionExpiry: Date | null } | null;
  /** An answer from the driver's phone the desk could not apply, newer than anything done to the assignment since (server/bridge/service.ts). */
  linkFlag?: { message: string; at: Date } | null;
  /** A stop time from the driver's phone that the desk did not take (server/bridge/stops.ts), not marked handled since. */
  stopFlag?: { message: string; at: Date } | null;
  /** The load's free time at a dock, in minutes: what it was booked with, else the truck's, else the desk's. Absent raises nothing. */
  freeMinutes?: number;
  /** A baton waiting for the next driver (src/server/tl/relay.ts): the load is on the road with nobody holding it. */
  handoff?: { type?: string; state: string; locationName: string | null; droppedAt: Date; discrepancyFlagged: boolean; ackAt: Date | null; outDriverName: string | null } | null;
  stops: Array<{ timeWindowEarliest: Date | null; timeWindowLatest: Date | null; referenceNumbers: unknown; arrivedAt?: Date | null; waitMinutes?: number | null }>;
  /** When the active leg past the first started, on a relay load: its holder is busy from then, not from the first pickup (lib/schedule.ts activeWindow). */
  relayFrom?: Date | null;
  /** The day the load was booked for: the pickup clock when no stop has a window yet. */
  scheduledDate?: Date | null;
  /** Phase 5. The driver is off duty when a stop still to come works (server/tl/shifts.ts shiftFlagsFor): the words that say which. */
  offDuty?: string | null;
  /** Undecided OS&D claims on the load, each with its next date (lib/claims.ts claimClock). */
  claims?: Array<{ number: string; due: Date; what: "acknowledge" | "decide" | "letter" }>;
  /** The driver's drive clock from the ELD. */
  hos?: { driveMinutes: number; syncedAt: Date } | null;
  /** The newest thing heard from a load on the road (a check call, a truck location, a stop, a driver message, the trip starting); null when nothing is known. */
  heardAt?: Date | null;
  assignment: null | {
    status: string;
    dispatchedAt: Date | null;
    driver: { id: string; name: string; licenseNeed: LicenseNeed; cdlExpiry: Date | null; medicalCardExpiry: Date | null; coiExpiresAt?: Date | null; vetStatus?: string | null; vetAuthorityActive?: boolean | null };
  };
};

/**
 * One alert. `loadId` is null for one that is about a driver, a trailer or the whole fleet (Phase 5): its key then says which (`driver:<id>:CODE`, `trailer:<id>:CODE`, `fleet:CODE`), which is how
 * a signal kept from it is fenced to terminals and linked without a column of its own. `name` is what the line names instead of a load number.
 */
export type Alert = { key: string; code: AlertCode; level: AlertLevel; loadId: string | null; loadNumber: string | null; message: string; name?: string; when?: AlertWhen; driver?: string };

/**
 * The moment an alert turns on (Alerts review 6.1): the pickup it threatens, the window that closed, the date a paper lapses, when the driver wrote. `what` names it ("Pickup", "Due"). Alerts
 * are worked earliest moment first: the longest past, then the soonest coming. One with no moment goes after those of its level.
 */
export type AlertWhen = { at: number; what: string };

/** Earliest moment first; then by load number and rule, so the order is the same on every screen. */
export function byUrgency(x: Pick<Alert, "when" | "loadNumber" | "name" | "code">, y: Pick<Alert, "when" | "loadNumber" | "name" | "code">): number {
  const a = x.when?.at ?? Infinity;
  const b = y.when?.at ?? Infinity;
  if (a !== b) return a < b ? -1 : 1;
  return (x.loadNumber ?? x.name ?? "").localeCompare(y.loadNumber ?? y.name ?? "") || x.code.localeCompare(y.code);
}

/** Worst level first, then most urgent. */
export const byLevelThenUrgency = (x: Alert, y: Alert): number => ORDER[x.level] - ORDER[y.level] || byUrgency(x, y);

/** "Pickup 3 h ago", "Due in 2 d", "Wrote 45 min ago": the time on a line. */
export function whenWords(w: AlertWhen | undefined, now: number): string | null {
  if (!w) return null;
  const d = w.at - now;
  const ms = Math.abs(d);
  const amount = ms < HOUR ? `${Math.max(1, Math.round(ms / 60_000))} min` : ms < DAY ? `${Math.floor(ms / HOUR)} h` : `${Math.floor(ms / DAY)} d`;
  return d <= 0 ? `${w.what} ${amount} ago` : `${w.what} in ${amount}`;
}

/** Search on Alerts (Q8 = A): a load number, a driver (on the load, or the one it is about), a trailer, or words of the message. Case and spacing do not matter. */
export function matchAlert(a: Pick<Alert, "loadNumber" | "name" | "driver" | "message">, q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = [a.loadNumber, a.name, a.driver, a.message].filter(Boolean).join(" ").toLowerCase();
  return words.every((w) => hay.includes(w));
}

export type AlertSubject = { kind: "load"; id: string } | { kind: "driver" | "trailer"; id: string } | { kind: "fleet"; id: null };

/** What an alert is about, from its key and load: the one reading signals use too. */
export function subjectOf(a: Pick<Alert, "key" | "loadId">): AlertSubject {
  if (a.loadId) return { kind: "load", id: a.loadId };
  const [kind, id] = a.key.split(":");
  if ((kind === "driver" || kind === "trailer") && id) return { kind, id };
  return { kind: "fleet", id: null };
}

/** Where a line about an alert opens. A fleet-wide one opens the screen that settles it. */
const FLEET_HREF: Partial<Record<AlertCode, string>> = { DRIVER_LINK_DOWN: "/messages", IFTA_DUE: "/ifta" };
export function alertHref(a: Pick<Alert, "key" | "loadId" | "code">): string {
  const s = subjectOf(a);
  if (s.kind === "load") return `/loads/${s.id}`;
  if (s.kind === "driver") return a.code === "DRIVER_WAITING" ? `/messages?driver=${encodeURIComponent(s.id)}` : `/drivers/${s.id}`;
  if (s.kind === "trailer") return `/trailers/${s.id}`;
  return FLEET_HREF[a.code] ?? "/alerts";
}

/** What a line names: the load number, the driver or trailer, or the fleet. */
export const alertWho = (a: Pick<Alert, "key" | "loadId" | "loadNumber" | "name">): string => a.loadNumber ?? a.name ?? (subjectOf(a).kind === "fleet" ? "Whole fleet" : subjectOf(a).kind === "load" ? "Load" : "");

/** The word for several of them on one line: "3 loads", "2 drivers". */
export const alertNoun = (a: Pick<Alert, "key" | "loadId">, n: number): string => {
  const k = subjectOf(a).kind;
  const w = k === "fleet" ? "alert" : k;
  return `${n} ${w}${n === 1 ? "" : "s"}`;
};

const HOUR = 3_600_000;
const DAY = 86_400_000;
const OPEN = ["draft", "accepted", "in_progress"];
const CLOSED_WORDS: Record<string, string> = { cancelled: "cancelled", tonu: "a TONU", completed: "delivered", deleted: "deleted" };
/** A delivered load with no proof of delivery file is flagged after this many days. */
export const POD_ALERT_DAYS = 21;

const hours = (ms: number) => (ms >= DAY ? `${Math.floor(ms / DAY)} d` : `${Math.max(1, Math.floor(ms / HOUR))} h`);
/** The same, in minutes under an hour: how late someone arrived, where "1 h" for five minutes would be unfair. */
const span = (ms: number) => (ms < HOUR ? `${Math.max(1, Math.floor(ms / 60_000))} min` : hours(ms));
const hasRefs = (v: unknown) => Array.isArray(v) && v.some((x) => typeof x === "string" && x.trim() !== "");

const ORDER: Record<AlertLevel, number> = { block: 0, warn: 1, info: 2 };

/** `tz`: the carrier's own clock, for a day in a message (the server passes the workspace's, so a kept answer does not carry one person's cookie). */
export function deriveAlerts(loads: AlertLoad[], now: Date, t: AlertThresholds = ALERT_DEFAULTS, tz: string = activeTz()): Alert[] {
  const day = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz });
  const out: Alert[] = [];
  const add = (l: AlertLoad, code: AlertCode, level: AlertLevel, message: string, when?: AlertWhen, key: string = code) => {
    const driver = l.assignment && l.assignment.status !== "declined" ? l.assignment.driver.name : undefined;
    out.push({ key: `${l.id}:${key}`, code, level, loadId: l.id, loadNumber: l.loadNumber, message, ...(when ? { when } : {}), ...(driver ? { driver } : {}) });
  };
  const w = (at: Date | null | undefined, what: string): AlertWhen | undefined => (at ? { at: at.getTime(), what } : undefined);
  const pickupOf = (l: AlertLoad) => w(loadWindow(l.stops)?.start ?? l.scheduledDate ?? null, "Pickup");

  for (const l of loads) {
    const open = OPEN.includes(l.status);
    const a = l.assignment;
    const holding = a != null && a.status !== "declined";
    const unsent = !a || a.status === "draft" || a.status === "declined";

    // A load dropped at a relay point waits for its next driver: loud when something was reported, then louder the longer it sits.
    if (open && l.handoff) {
      const hf = l.handoff;
      const where = hf.locationName ? ` at ${hf.locationName}` : "";
      if (hf.discrepancyFlagged && !hf.ackAt) add(l, "HANDOFF_DISCREPANCY", "block", `Something was reported wrong at the handoff${where}. Acknowledge it before the next driver takes the load.`, w(hf.droppedAt, "Dropped"));
      else {
        const lvl = handoffLevel(hf, now);
        if (lvl) add(l, "HANDOFF_WAITING", lvl, `${hf.outDriverName ?? "The driver"} dropped the load${where} ${waitWords(waitMinutes(hf.droppedAt, now))} ago and no one has taken it.`, w(hf.droppedAt, "Dropped"));
      }
    }

    if (open && l.hasTruck === false) add(l, "NO_TRUCK", "warn", "No truck is set, so this load has no cost floor and no verdict. Pick one under Edit details.", pickupOf(l));

    // The driver said yes and the pickup window is over, but the pickup was never entered: the load is not on the road. (A late arrival is the driver's; a pickup nobody has
    // recorded is the desk's, and the load is wrong on the board until it is.)
    if (open && l.status !== "in_progress" && a?.status === "accepted") {
      const first = l.stops[0];
      const closes = first?.timeWindowLatest ?? first?.timeWindowEarliest ?? null;
      if (closes && closes.getTime() < now.getTime()) add(l, "LATE_TO_PICKUP", "warn", `The pickup window closed ${hours(now.getTime() - closes.getTime())} ago and the pickup has not been entered. Is ${a.driver.name} on the road?`, w(closes, "Window closed"));
    }

    if (l.status === "in_progress") {
      // The delivery is the final stop (a load of one stop has only its pickup, whose arrival says nothing about a delivery). With no closing time on it there is no deadline to be late for.
      const last = l.stops.length > 1 ? l.stops[l.stops.length - 1]! : null;
      const close = l.stops[l.stops.length - 1]?.timeWindowLatest ?? null;
      const arrived = last?.arrivedAt ?? null;
      // A truck at the dock before the window closed is on time, however long the dock takes.
      if (close && arrived && arrived.getTime() > close.getTime()) add(l, "LATE_ON_ROAD", "warn", `Arrived ${span(arrived.getTime() - close.getTime())} late and not delivered yet.`, w(close, "Window closed"));
      else if (close && !arrived && close.getTime() < now.getTime()) add(l, "LATE_ON_ROAD", "warn", `The delivery window closed ${hours(now.getTime() - close.getTime())} ago and the load is not delivered.`, w(close, "Window closed"));
      // Still being unloaded (no wait has been recorded, which is what leaving the dock writes). The wait is counted from the appointment when they came early, as the evidence sheet counts it.
      if (last && arrived && last.waitMinutes == null && l.freeMinutes != null) {
        const from = new Date(Math.max(arrived.getTime(), last.timeWindowEarliest?.getTime() ?? 0));
        const waited = waitMinutes(from, now);
        if (waited > l.freeMinutes) add(l, "AT_DOCK", "warn", `At the delivery dock ${waitWords(waited)}, ${waitWords(waited - l.freeMinutes)} past free time. Detention is running.`, w(from, "Arrived"));
      }
    }

    if (open && l.trailer) {
      const why = trailerBlocker(l.trailer, now);
      if (why) add(l, "TRAILER_COMPLIANCE", "block", `Trailer ${l.trailer.number}: ${why.toLowerCase()}.`, pickupOf(l));
      else {
        const soon = trailerClearanceSoon(l.trailer, now, t.clearanceDays);
        if (soon) add(l, "TRAILER_COMPLIANCE", "warn", `Trailer ${l.trailer.number}'s ${soon.what} lapses in ${soon.inDays} ${soon.inDays === 1 ? "day" : "days"} (${day(soon.on)}).`, w(soon.on, "Lapses"));
      }
    }

    if (open && holding) {
      // Cleared for the whole trip: a card that lapses before the last window closes is a block now, not a surprise at the dock.
      const blocker = driverBlocker(a!.driver, now, loadWindow(l.stops)?.end ?? null);
      if (blocker) add(l, "DRIVER_CLEARANCE", "block", `${a!.driver.name}: ${blocker}.`, pickupOf(l));
      else {
        const soon = clearanceSoon(a!.driver, now, t.clearanceDays);
        if (soon) add(l, "CLEARANCE_SOON", "warn", `${a!.driver.name}'s ${soon.what} lapses in ${soon.inDays} ${soon.inDays === 1 ? "day" : "days"} (${day(soon.on)}).`, w(soon.on, "Lapses"));
      }
      if (l.stops.some((s) => !hasRefs(s.referenceNumbers))) add(l, "MISSING_REFERENCE", "info", "A stop has no reference number for the driver to give the dock.", pickupOf(l));
    }

    if (l.status === "draft" && unsent) {
      // A load with no stop windows still has the day it was booked for: without it, a load nobody timed would never say it has no driver.
      const start = loadWindow(l.stops)?.start ?? l.scheduledDate ?? null;
      if (start) {
        const until = start.getTime() - now.getTime();
        if (until <= t.pickupHours * HOUR) {
          add(l, "PICKUP_NO_DRIVER", "block", until < 0 ? "The pickup time has passed and no driver has been sent." : `Pickup is in ${hours(until)} and no driver has been sent.`, w(start, "Pickup"));
        }
      }
      if (l.verdict === "reject") add(l, "BELOW_COST_UNASSIGNED", "warn", "Pays below the truck's cost and has no driver sent.", pickupOf(l));
    }

    // The phone said one thing and the desk shows another: the driver may think they have a load at a pay the desk took back. Loud until someone acts on the assignment again.
    // On a load that is no longer open (DQ review M1) there is nothing to assign or send: the call is the whole answer.
    if (l.linkFlag) {
      const then = !open ? `Call the driver: this load is ${CLOSED_WORDS[l.status] ?? l.status}. Then mark it handled.` : l.status === "in_progress" ? "Call the driver, put the load right, then mark it handled." : "Call the driver, then assign or send it again, or mark it handled.";
      add(l, "DRIVER_LINK_FLAG", "block", `The driver's phone and the desk disagree: ${l.linkFlag.message} ${then}`, w(l.linkFlag.at, "Flagged"));
    }
    // Only a time differs: nobody is on the wrong load, so it is a look, not a block.
    if (l.stopFlag) add(l, "DRIVER_LINK_FLAG", "warn", `${l.stopFlag.message} Check the times, then mark it handled.`, pickupOf(l), "DRIVER_LINK_FLAG_STOP");

    if (a?.status === "dispatched") {
      // The pickup is as close as an answer may take: waiting it out would miss it, so it is a block whatever the wait (Chris, Alerts Q3).
      const start = open ? (loadWindow(l.stops)?.start ?? l.scheduledDate ?? null) : null;
      const until = start ? start.getTime() - now.getTime() : null;
      const waited = a.dispatchedAt ? now.getTime() - a.dispatchedAt.getTime() : 0;
      if (until != null && until <= t.sentNoAnswerHours * HOUR) add(l, "SENT_NO_ANSWER", "block", until < 0 ? `The pickup time has passed and ${a.driver.name} has not answered.` : `Pickup is in ${span(until)} and ${a.driver.name} has not answered.`, w(start, "Pickup"));
      else if (waited >= t.sentNoAnswerHours * HOUR) add(l, "SENT_NO_ANSWER", "warn", `Sent to ${a.driver.name} ${hours(waited)} ago and no answer yet.`, w(a.dispatchedAt, "Sent"));
    }

    // The load's own invoice keeps the key it always had; a supplemental has its own.
    for (const o of l.overdue ?? []) add(l, "INVOICE_OVERDUE", "warn", `${o.number ?? "Invoice"} is ${o.days} ${o.days === 1 ? "day" : "days"} past its terms.`, w(new Date(now.getTime() - o.days * DAY), "Due"), o.supplement ? `INVOICE_OVERDUE:${o.number}` : "INVOICE_OVERDUE");

    // How long it has waited, on the desk's calendar, the same words as the Ready list (Invoices review 2.4).
    if (l.status === "completed" && !l.paymentStatus) add(l, "READY_TO_INVOICE", "info", l.completedAt ? `Delivered ${daysAgoWords(l.completedAt, now, tz)} and not invoiced yet.` : "Delivered and not invoiced yet.", w(l.completedAt, "Delivered"));
    // A TONU with a fee is billed like a delivery, and waits to be billed the same way.
    else if (l.status === "tonu" && (l.tonuFee ?? 0) > 0 && !l.paymentStatus) add(l, "READY_TO_INVOICE", "info", "A TONU fee is owed and not invoiced yet.", w(l.completedAt, "Closed"));
    // Once it is paid nobody is waiting on the paper.
    const chasePod = l.status === "completed" && l.paymentStatus !== "paid";
    if (chasePod && l.closedWithoutPod === true) add(l, "MISSING_POD", "info", "Closed without proof of delivery.", w(l.completedAt, "Delivered"));
    // Delivered three weeks ago and still no proof of delivery file: the customer can refuse to pay, and the factor will not buy the invoice without it.
    else if (chasePod && (l.podStopsMissing ?? 0) > 0 && l.completedAt && now.getTime() - l.completedAt.getTime() >= POD_ALERT_DAYS * DAY) {
      const of = (l.deliveryStops ?? 0) > 1 ? ` for ${l.podStopsMissing} of ${l.deliveryStops} delivery stops` : "";
      add(l, "MISSING_POD", "warn", `Delivered ${Math.floor((now.getTime() - l.completedAt.getTime()) / DAY)} days ago and no proof of delivery is on file${of}.`, w(l.completedAt, "Delivered"), "MISSING_POD_FILE");
    }
    if (l.status === "completed" && (l.detentionUnbilled ?? 0) > 0) add(l, "DETENTION_UNBILLED", "info", `$${l.detentionUnbilled!.toFixed(2)} of detention can still be billed.`, w(l.completedAt, "Delivered"));

    // ── Phase 5 ──
    // A sick call or a day off under a live load (Schedules Q5 = A): dispatch must find another driver or move the stop.
    if (open && holding && l.offDuty) add(l, "OFF_DUTY_BOOKED", "warn", `${a!.driver.name} is off duty: ${l.offDuty}`, pickupOf(l));
    // The claim dates the law sets (49 CFR Part 370), each claim on its own line.
    for (const c of l.claims ?? []) {
      const left = c.due.getTime() - now.getTime();
      const verb = c.what === "acknowledge" ? "acknowledged" : c.what === "decide" ? "decided" : "sent a status letter";
      if (left < 0) add(l, "CLAIM_DATE", "block", `Claim ${c.number} should have been ${verb} by ${day(c.due)}.`, w(c.due, "Due"), `CLAIM_DATE:${c.number}`);
      else if (left <= CLAIM_SOON_DAYS * DAY) add(l, "CLAIM_DATE", "warn", `Claim ${c.number} must be ${verb} by ${day(c.due)}.`, w(c.due, "Due"), `CLAIM_DATE:${c.number}`);
    }
    if (l.status === "in_progress" && holding) {
      // Only a clock read lately says anything about now.
      const h = l.hos;
      if (h && h.driveMinutes < HOS_LOW_MINUTES && now.getTime() - h.syncedAt.getTime() <= HOS_FRESH_MINUTES * 60_000) add(l, "HOS_LOW", "warn", `${a!.driver.name} has ${span(Math.max(1, h.driveMinutes) * 60_000)} of drive time left (read ${span(now.getTime() - h.syncedAt.getTime())} ago).`, w(new Date(h.syncedAt.getTime() + h.driveMinutes * 60_000), "Out of hours"));
      if (l.heardAt && now.getTime() - l.heardAt.getTime() >= QUIET_HOURS * HOUR) add(l, "NOTHING_HEARD", "info", `Nothing heard for ${hours(now.getTime() - l.heardAt.getTime())}: no check call, location, stop or message from ${a!.driver.name}.`, w(l.heardAt, "Last heard"));
    }
  }

  // Double booking: one driver on two open loads whose windows overlap. Reported on both loads, naming the other.
  const byDriver = new Map<string, Array<{ load: AlertLoad; win: Window }>>();
  for (const l of loads) {
    if (!OPEN.includes(l.status) || !l.assignment || l.assignment.status === "declined") continue;
    const win = activeWindow(l.stops, l.relayFrom);
    if (!win) continue;
    const list = byDriver.get(l.assignment.driver.id) ?? [];
    list.push({ load: l, win });
    byDriver.set(l.assignment.driver.id, list);
  }
  for (const list of byDriver.values()) {
    for (const x of list) {
      const clash = list.filter((y) => y.load.id !== x.load.id && windowsOverlap(x.win, y.win));
      if (clash.length === 0) continue;
      const names = clash.map((y) => y.load.loadNumber ?? "another load").join(", ");
      add(x.load, "DOUBLE_BOOKED", "block", `${x.load.assignment!.driver.name} is also booked on ${names} at the same time.`, pickupOf(x.load));
    }
  }

  // One truck on two open loads whose windows overlap, whoever drives (the driver check above does not see a truck two dispatchers put on two loads).
  const byTruck = new Map<string, Array<{ load: AlertLoad; win: Window }>>();
  for (const l of loads) {
    if (!OPEN.includes(l.status) || !l.vehicle) continue;
    // A load dropped at a relay point (a hook or a rescue) has left its truck: that truck is free for another load. A driver swap keeps the truck on it.
    if (l.handoff && l.handoff.type !== "slip_seat") continue;
    const win = activeWindow(l.stops, l.relayFrom);
    if (!win) continue;
    const list = byTruck.get(l.vehicle.id) ?? [];
    list.push({ load: l, win });
    byTruck.set(l.vehicle.id, list);
  }
  for (const list of byTruck.values()) {
    for (const x of list) {
      const clash = list.filter((y) => y.load.id !== x.load.id && windowsOverlap(x.win, y.win));
      if (clash.length === 0) continue;
      add(x.load, "TRUCK_DOUBLE_BOOKED", "block", `${x.load.vehicle!.name ?? "The truck"} is also on ${clash.map((y) => y.load.loadNumber ?? "another load").join(", ")} at the same time.`, pickupOf(x.load));
    }
  }

  return out.sort(byLevelThenUrgency);
}

/**
 * What the fleet rules read (Alerts review Phase 5): the drivers, trailers and fleet-wide facts that are not on a load. Each list is already inside the terminals in view; `link` and `ifta` are
 * only read with every terminal in view, so a terminal's people never see a fleet-wide line.
 */
export type FleetFacts = {
  /** In service, no open load, with their papers. */
  idleDrivers?: Array<{ id: string; name: string; licenseNeed: LicenseNeed; cdlExpiry: Date | null; medicalCardExpiry: Date | null; coiExpiresAt?: Date | null }>;
  /** Unhooked past free time, nothing booked. */
  trailersPastFree?: Array<{ id: string; number: string; unhookedAt: Date; location: string | null }>;
  freeHours?: number;
  /** The oldest unread driver message, by driver. */
  waiting?: Array<{ driverId: string; name: string; since: Date }>;
  /** A phone refused for a driver, newest, not connected since. */
  refused?: Array<{ driverId: string; name: string; why: string; at: Date }>;
  /** Fleet-wide: the driver link stopped (minutes), and messages that gave up. */
  link?: { stalledMinutes: number | null; failed: number } | null;
  /** Fleet-wide: last quarter's return, when it is due within the window and not filed. */
  ifta?: { quarter: string; dueDate: string; daysLeft: number } | null;
  /** Escrow due back soon or already, by driver. */
  escrow?: Array<{ driverId: string; name: string; dueBy: string; daysLeft: number }>;
};

const ymdText = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const leftText = (n: number) => (n < 0 ? `was due ${-n} ${n === -1 ? "day" : "days"} ago` : n === 0 ? "is due today" : `is due in ${n} ${n === 1 ? "day" : "days"}`);
const noStop = (s: string) => (s.endsWith(".") ? s.slice(0, -1) : s);

/** The alerts that stand on a driver, a trailer, or the whole fleet. Pure; sorted like `deriveAlerts`. */
export function deriveFleetAlerts(f: FleetFacts, now: Date, t: AlertThresholds = ALERT_DEFAULTS, tz: string = activeTz()): Alert[] {
  const day = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz });
  const out: Alert[] = [];
  const at = (d: Date | null | undefined, what: string): AlertWhen | undefined => (d ? { at: d.getTime(), what } : undefined);
  const ymdAt = (ymd: string, what: string): AlertWhen => ({ at: new Date(`${ymd}T12:00:00Z`).getTime(), what });
  const on = (kind: "driver" | "trailer", id: string, name: string, code: AlertCode, level: AlertLevel, message: string, when?: AlertWhen) =>
    out.push({ key: `${kind}:${id}:${code}`, code, level, loadId: null, loadNumber: null, name, message, ...(when ? { when } : {}), ...(kind === "driver" ? { driver: name } : {}) });
  const fleet = (code: AlertCode, level: AlertLevel, message: string, key: string = code, when?: AlertWhen) => out.push({ key: `fleet:${key}`, code, level, loadId: null, loadNumber: null, name: "Whole fleet", message, ...(when ? { when } : {}) });

  for (const d of f.idleDrivers ?? []) {
    const why = driverBlocker(d, now, null);
    const lapsed = [d.cdlExpiry, d.medicalCardExpiry, d.coiExpiresAt ?? null].filter((x): x is Date => x != null && x.getTime() < now.getTime()).sort((x, y) => x.getTime() - y.getTime())[0];
    if (why) on("driver", d.id, d.name, "CARD_IDLE", "warn", `${d.name}: ${why}. No load is booked; fix it before one is.`, at(lapsed, "Lapsed"));
    else {
      const soon = clearanceSoon(d, now, t.clearanceDays);
      if (soon) on("driver", d.id, d.name, "CARD_IDLE", "info", `${d.name}'s ${soon.what} lapses in ${soon.inDays} ${soon.inDays === 1 ? "day" : "days"} (${day(soon.on)}). No load is booked.`, at(soon.on, "Lapses"));
    }
  }
  for (const x of f.trailersPastFree ?? []) {
    const sat = hours(now.getTime() - x.unhookedAt.getTime());
    on("trailer", x.id, `Trailer ${x.number}`, "TRAILER_PAST_FREE", "warn", `Trailer ${x.number} has sat dropped ${sat}${x.location ? ` at ${x.location}` : ""}${f.freeHours != null ? `, past the ${f.freeHours} h free time,` : ""} with nothing booked.`, at(x.unhookedAt, "Dropped"));
  }
  for (const w of f.waiting ?? []) on("driver", w.driverId, w.name, "DRIVER_WAITING", "warn", `${w.name} has waited ${span(now.getTime() - w.since.getTime())} for an answer.`, at(w.since, "Wrote"));
  for (const r of f.refused ?? []) on("driver", r.driverId, r.name, "PHONE_REFUSED", "warn", `${noStop(r.why)}. Call ${r.name} if they did not expect it.`, at(r.at, "Refused"));
  if (f.link?.stalledMinutes != null) fleet("DRIVER_LINK_DOWN", "block", `The driver link has not run for ${span(f.link.stalledMinutes * 60_000)}: nothing the desk sends is reaching the phones. Call drivers with anything urgent.`, "DRIVER_LINK_DOWN", at(new Date(now.getTime() - f.link.stalledMinutes * 60_000), "Stopped"));
  if ((f.link?.failed ?? 0) > 0) fleet("DRIVER_LINK_DOWN", "warn", `${f.link!.failed} ${f.link!.failed === 1 ? "message" : "messages"} could not be delivered to a phone. Send ${f.link!.failed === 1 ? "it" : "them"} again from Messages.`, "DRIVER_LINK_DOWN:failed");
  if (f.ifta) fleet("IFTA_DUE", "warn", `The ${f.ifta.quarter.replace("-", " ")} fuel-tax return ${leftText(f.ifta.daysLeft)} (${ymdText(f.ifta.dueDate)}) and is not filed.`, `IFTA_DUE:${f.ifta.quarter}`, ymdAt(f.ifta.dueDate, "Due"));
  for (const e of f.escrow ?? []) on("driver", e.driverId, e.name, "ESCROW_DUE", "warn", `${e.name}'s escrow ${leftText(e.daysLeft)} (${ymdText(e.dueBy)}): pay it back on their final statement.`, ymdAt(e.dueBy, "Due"));
  return out.sort(byLevelThenUrgency);
}

export function alertsByLoad(alerts: Alert[]): Map<string, Alert[]> {
  const m = new Map<string, Alert[]>();
  for (const a of alerts) if (a.loadId) m.set(a.loadId, [...(m.get(a.loadId) ?? []), a]);
  return m;
}

/** Rules that tell what a customer owes or can be billed: shown only to someone with figures (Chris, Invoices Q-1A and Alerts Q2); a viewer or a driver manager does not see receivables anywhere. */
export const AR_ALERT_CODES: ReadonlySet<AlertCode> = new Set<AlertCode>(["INVOICE_OVERDUE", "DETENTION_UNBILLED"]);

/** Rules about drivers' pay and the fleet's taxes: shown only to someone who sees billing details (the plan: "the pay and tax ones need billing_details"). */
export const PAY_ALERT_CODES: ReadonlySet<AlertCode> = new Set<AlertCode>(["IFTA_DUE", "ESCROW_DUE"]);

/** The alerts this person may see: without figures, the receivables rules are left out; without billing details, the pay and tax ones. */
export function alertsFor(alerts: Alert[], seesAr: boolean, seesPay = seesAr): Alert[] {
  return alerts.filter((a) => (seesAr || !AR_ALERT_CODES.has(a.code)) && (seesPay || !PAY_ALERT_CODES.has(a.code)));
}

export function countAlerts(alerts: Alert[]): Record<AlertLevel, number> {
  return { block: alerts.filter((a) => a.level === "block").length, warn: alerts.filter((a) => a.level === "warn").length, info: alerts.filter((a) => a.level === "info").length };
}

/** The most serious level among a load's alerts. */
export function topLevel(alerts: Alert[] | undefined): AlertLevel | null {
  if (!alerts || alerts.length === 0) return null;
  return alerts.reduce<AlertLevel>((best, a) => (ORDER[a.level] < ORDER[best] ? a.level : best), "info");
}
