import { daysAgoWords, daysPastDue } from "./overdue";
import { clearanceSoon, driverBlocker, type LicenseNeed } from "./clearance";
import { trailerBlocker, trailerClearanceSoon } from "./trailer-clearance";
import { activeWindow, loadWindow, windowsOverlap, type Window } from "./schedule";
import { activeTz } from "./tz";
import { handoffLevel, waitMinutes, waitWords } from "./relay";

/**
 * Per-load alerts, derived from the rows on every request (nothing is stored). Three levels:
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
  | "DRIVER_LINK_FLAG";

/** The thresholds the rules use. Fixed for now; the settings screen will own them. */
export type AlertThresholds = { pickupHours: number; sentNoAnswerHours: number; clearanceDays: number };
export const ALERT_DEFAULTS: AlertThresholds = { pickupHours: 24, sentNoAnswerHours: 4, clearanceDays: 30 };

export type RuleDef = { code: AlertCode; level: AlertLevel; title: string; appliesTo: string; trigger: (t: AlertThresholds) => string };

export const RULES: RuleDef[] = [
  {
    code: "DRIVER_LINK_FLAG",
    level: "block",
    title: "The driver's phone and the desk disagree",
    appliesTo: "Open loads on the driver link",
    trigger: () => "The driver answered on their phone, but the desk could not apply it (the offer had been changed or taken back, or the desk shows the load differently). It stays until someone assigns, sends or recalls the load again."
  },
  {
    code: "HANDOFF_DISCREPANCY",
    level: "block",
    title: "Something was reported wrong at a handoff",
    appliesTo: "Loads waiting for the next driver at a relay point",
    trigger: () => "A driver or dispatch reported a broken seal, damage or another discrepancy at the handoff, and dispatch has not acknowledged it. Nobody can take the load until it does."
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
    title: "Driver's CDL or medical card has lapsed",
    appliesTo: "Open loads with a driver",
    trigger: () => "The assigned driver's CDL or medical card expiry date is in the past."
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
    trigger: (t) => `The first pickup is within ${t.pickupHours} hours (or already past) and no driver has been sent the load.`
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
    trigger: () => "The load is on the road and its final stop's delivery window has closed without it being delivered."
  },
  {
    code: "LATE_TO_PICKUP",
    level: "warn",
    title: "Pickup time has passed and the driver has not picked up",
    appliesTo: "Loads sent to or accepted by a driver, not yet on the road",
    trigger: () => "The driver has the load (sent or accepted), the first stop's window has closed, and the pickup has not been entered, so the load is not on the road."
  },
  {
    code: "SENT_NO_ANSWER",
    level: "warn",
    title: "Sent to a driver and no answer yet",
    appliesTo: "Loads sent to a driver",
    trigger: (t) => `The load was sent more than ${t.sentNoAnswerHours} hours ago and the driver has not accepted or declined.`
  },
  {
    code: "CLEARANCE_SOON",
    level: "warn",
    title: "Driver's CDL or medical card lapses soon",
    appliesTo: "Open loads with a driver",
    trigger: (t) => `The assigned driver's CDL or medical card expires within ${t.clearanceDays} days.`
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
    trigger: () => "The invoice date plus the load's payment terms is in the past and the invoice is unpaid."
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
    trigger: () => "The load is delivered and no invoice has been created."
  },
  {
    code: "MISSING_POD",
    level: "info",
    title: "Delivered with no proof of delivery",
    appliesTo: "Delivered loads",
    trigger: () => "The load was closed without proof of delivery. Customers often hold payment, and a factor will not fund it, until they have it."
  },
  {
    code: "DETENTION_UNBILLED",
    level: "info",
    title: "Detention that was never billed",
    appliesTo: "Delivered loads",
    trigger: () => "A stop waited past the truck's free time and the invoice (or no invoice yet) does not carry the detention."
  }
];

export const LEVEL_LABEL: Record<AlertLevel, string> = { block: "Block", warn: "Warn", info: "Info" };

export type AlertLoad = {
  id: string;
  loadNumber: string | null;
  status: string;
  paymentStatus: string | null;
  invoiceNumber: string | null;
  invoicedAt: Date | null;
  payTermsDays: number | null;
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
  /** A baton waiting for the next driver (src/server/tl/relay.ts): the load is on the road with nobody holding it. */
  handoff?: { type?: string; state: string; locationName: string | null; droppedAt: Date; discrepancyFlagged: boolean; ackAt: Date | null; outDriverName: string | null } | null;
  stops: Array<{ timeWindowEarliest: Date | null; timeWindowLatest: Date | null; referenceNumbers: unknown }>;
  /** When the active leg past the first started, on a relay load: its holder is busy from then, not from the first pickup (lib/schedule.ts activeWindow). */
  relayFrom?: Date | null;
  /** The day the load was booked for: the pickup clock when no stop has a window yet. */
  scheduledDate?: Date | null;
  assignment: null | {
    status: string;
    dispatchedAt: Date | null;
    driver: { id: string; name: string; licenseNeed: LicenseNeed; cdlExpiry: Date | null; medicalCardExpiry: Date | null; coiExpiresAt?: Date | null; vetStatus?: string | null; vetAuthorityActive?: boolean | null };
  };
};

export type Alert = { key: string; code: AlertCode; level: AlertLevel; loadId: string; loadNumber: string | null; message: string };

const HOUR = 3_600_000;
const DAY = 86_400_000;
const OPEN = ["draft", "accepted", "in_progress"];
const CLOSED_WORDS: Record<string, string> = { cancelled: "cancelled", tonu: "a TONU", completed: "delivered", deleted: "deleted" };
/** A delivered load with no proof of delivery file is flagged after this many days. */
export const POD_ALERT_DAYS = 21;

const day = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: activeTz() });
const hours = (ms: number) => (ms >= DAY ? `${Math.floor(ms / DAY)} d` : `${Math.max(1, Math.floor(ms / HOUR))} h`);
const hasRefs = (v: unknown) => Array.isArray(v) && v.some((x) => typeof x === "string" && x.trim() !== "");

const ORDER: Record<AlertLevel, number> = { block: 0, warn: 1, info: 2 };

export function deriveAlerts(loads: AlertLoad[], now: Date, t: AlertThresholds = ALERT_DEFAULTS): Alert[] {
  const out: Alert[] = [];
  const add = (l: AlertLoad, code: AlertCode, level: AlertLevel, message: string, key: string = code) => out.push({ key: `${l.id}:${key}`, code, level, loadId: l.id, loadNumber: l.loadNumber, message });

  for (const l of loads) {
    const open = OPEN.includes(l.status);
    const a = l.assignment;
    const holding = a != null && a.status !== "declined";
    const unsent = !a || a.status === "draft" || a.status === "declined";

    // A load dropped at a relay point waits for its next driver: loud when something was reported, then louder the longer it sits.
    if (open && l.handoff) {
      const hf = l.handoff;
      const where = hf.locationName ? ` at ${hf.locationName}` : "";
      if (hf.discrepancyFlagged && !hf.ackAt) add(l, "HANDOFF_DISCREPANCY", "block", `Something was reported wrong at the handoff${where}. Acknowledge it before the next driver takes the load.`);
      else {
        const lvl = handoffLevel(hf, now);
        if (lvl) add(l, "HANDOFF_WAITING", lvl, `${hf.outDriverName ?? "The driver"} dropped the load${where} ${waitWords(waitMinutes(hf.droppedAt, now))} ago and no one has taken it.`);
      }
    }

    if (open && l.hasTruck === false) add(l, "NO_TRUCK", "warn", "No truck is set, so this load has no cost floor and no verdict. Pick one under Edit details.");

    // The driver has the load and its pickup window is over, but the pickup was never entered: the load is not on the road. (A late arrival is the driver's; a pickup nobody has
    // recorded is the desk's, and the load is wrong on the board until it is.)
    if (open && l.status !== "in_progress" && a != null && (a.status === "dispatched" || a.status === "accepted")) {
      const first = l.stops[0];
      const closes = first?.timeWindowLatest ?? first?.timeWindowEarliest ?? null;
      if (closes && closes.getTime() < now.getTime()) add(l, "LATE_TO_PICKUP", "warn", `The pickup window closed ${hours(now.getTime() - closes.getTime())} ago and the pickup has not been entered. Is ${a.driver.name} on the road?`);
    }

    if (l.status === "in_progress") {
      // The delivery is the final stop. With no closing time on it there is no deadline to be late for.
      const close = l.stops[l.stops.length - 1]?.timeWindowLatest ?? null;
      if (close && close.getTime() < now.getTime()) add(l, "LATE_ON_ROAD", "warn", `The delivery window closed ${hours(now.getTime() - close.getTime())} ago and the load is not delivered.`);
    }

    if (open && l.trailer) {
      const why = trailerBlocker(l.trailer, now);
      if (why) add(l, "TRAILER_COMPLIANCE", "block", `Trailer ${l.trailer.number}: ${why.toLowerCase()}.`);
      else {
        const soon = trailerClearanceSoon(l.trailer, now, t.clearanceDays);
        if (soon) add(l, "TRAILER_COMPLIANCE", "warn", `Trailer ${l.trailer.number}'s ${soon.what} lapses in ${soon.inDays} ${soon.inDays === 1 ? "day" : "days"} (${day(soon.on)}).`);
      }
    }

    if (open && holding) {
      // Cleared for the whole trip: a card that lapses before the last window closes is a block now, not a surprise at the dock.
      const blocker = driverBlocker(a!.driver, now, loadWindow(l.stops)?.end ?? null);
      if (blocker) add(l, "DRIVER_CLEARANCE", "block", `${a!.driver.name}: ${blocker}.`);
      else {
        const soon = clearanceSoon(a!.driver, now, t.clearanceDays);
        if (soon) add(l, "CLEARANCE_SOON", "warn", `${a!.driver.name}'s ${soon.what} lapses in ${soon.inDays} ${soon.inDays === 1 ? "day" : "days"} (${day(soon.on)}).`);
      }
      if (l.stops.some((s) => !hasRefs(s.referenceNumbers))) add(l, "MISSING_REFERENCE", "info", "A stop has no reference number for the driver to give the dock.");
    }

    if (l.status === "draft" && unsent) {
      // A load with no stop windows still has the day it was booked for: without it, a load nobody timed would never say it has no driver.
      const start = loadWindow(l.stops)?.start ?? l.scheduledDate ?? null;
      if (start) {
        const until = start.getTime() - now.getTime();
        if (until <= t.pickupHours * HOUR) {
          add(l, "PICKUP_NO_DRIVER", "block", until < 0 ? "The pickup time has passed and no driver has been sent." : `Pickup is in ${hours(until)} and no driver has been sent.`);
        }
      }
      if (l.verdict === "reject") add(l, "BELOW_COST_UNASSIGNED", "warn", "Pays below the truck's cost and has no driver sent.");
    }

    // The phone said one thing and the desk shows another: the driver may think they have a load at a pay the desk took back. Loud until someone acts on the assignment again.
    // On a load that is no longer open (DQ review M1) there is nothing to assign or send: the call is the whole answer.
    if (l.linkFlag) add(l, "DRIVER_LINK_FLAG", "block", `The driver's phone and the desk disagree: ${l.linkFlag.message} ${open ? "Call the driver, then assign or send it again." : `Call the driver: this load is ${CLOSED_WORDS[l.status] ?? l.status}.`}`);

    if (a?.status === "dispatched" && a.dispatchedAt) {
      const waited = now.getTime() - a.dispatchedAt.getTime();
      if (waited >= t.sentNoAnswerHours * HOUR) add(l, "SENT_NO_ANSWER", "warn", `Sent to ${a.driver.name} ${hours(waited)} ago and no answer yet.`);
    }

    if (l.paymentStatus === "invoiced" && l.invoicedAt) {
      const late = daysPastDue(l.invoicedAt, l.payTermsDays, now) ?? 0;
      if (late > 0) add(l, "INVOICE_OVERDUE", "warn", `${l.invoiceNumber ?? "Invoice"} is ${late} ${late === 1 ? "day" : "days"} past its terms.`);
    }

    // How long it has waited, on the desk's calendar, the same words as the Ready list (Invoices review 2.4).
    if (l.status === "completed" && !l.paymentStatus) add(l, "READY_TO_INVOICE", "info", l.completedAt ? `Delivered ${daysAgoWords(l.completedAt, now)} and not invoiced yet.` : "Delivered and not invoiced yet.");
    // A TONU with a fee is billed like a delivery, and waits to be billed the same way.
    else if (l.status === "tonu" && (l.tonuFee ?? 0) > 0 && !l.paymentStatus) add(l, "READY_TO_INVOICE", "info", "A TONU fee is owed and not invoiced yet.");
    if (l.status === "completed" && l.closedWithoutPod === true) add(l, "MISSING_POD", "info", "Closed without proof of delivery.");
    // Delivered three weeks ago and still no proof of delivery file: the customer can refuse to pay, and the factor will not buy the invoice without it.
    else if (l.status === "completed" && (l.podStopsMissing ?? 0) > 0 && l.completedAt && now.getTime() - l.completedAt.getTime() >= POD_ALERT_DAYS * DAY) {
      const of = (l.deliveryStops ?? 0) > 1 ? ` for ${l.podStopsMissing} of ${l.deliveryStops} delivery stops` : "";
      add(l, "MISSING_POD", "warn", `Delivered ${Math.floor((now.getTime() - l.completedAt.getTime()) / DAY)} days ago and no proof of delivery is on file${of}.`, "MISSING_POD_FILE");
    }
    if (l.status === "completed" && (l.detentionUnbilled ?? 0) > 0) add(l, "DETENTION_UNBILLED", "info", `$${l.detentionUnbilled!.toFixed(2)} of detention can still be billed.`);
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
      add(x.load, "DOUBLE_BOOKED", "block", `${x.load.assignment!.driver.name} is also booked on ${names} at the same time.`);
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
      add(x.load, "TRUCK_DOUBLE_BOOKED", "block", `${x.load.vehicle!.name ?? "The truck"} is also on ${clash.map((y) => y.load.loadNumber ?? "another load").join(", ")} at the same time.`);
    }
  }

  return out.sort((x, y) => ORDER[x.level] - ORDER[y.level] || (x.loadNumber ?? "").localeCompare(y.loadNumber ?? "") || x.code.localeCompare(y.code));
}

export function alertsByLoad(alerts: Alert[]): Map<string, Alert[]> {
  const m = new Map<string, Alert[]>();
  for (const a of alerts) m.set(a.loadId, [...(m.get(a.loadId) ?? []), a]);
  return m;
}

/** Rules that tell what a customer owes: shown only to someone with figures (Chris, Invoices Q-1A); a viewer or a driver manager does not see receivables anywhere. */
export const AR_ALERT_CODES: ReadonlySet<AlertCode> = new Set<AlertCode>(["INVOICE_OVERDUE"]);

/** The alerts this person may see: without figures, the receivables rules are left out. */
export function alertsFor(alerts: Alert[], seesAr: boolean): Alert[] {
  return seesAr ? alerts : alerts.filter((a) => !AR_ALERT_CODES.has(a.code));
}

export function countAlerts(alerts: Alert[]): Record<AlertLevel, number> {
  return { block: alerts.filter((a) => a.level === "block").length, warn: alerts.filter((a) => a.level === "warn").length, info: alerts.filter((a) => a.level === "info").length };
}

/** The most serious level among a load's alerts. */
export function topLevel(alerts: Alert[] | undefined): AlertLevel | null {
  if (!alerts || alerts.length === 0) return null;
  return alerts.reduce<AlertLevel>((best, a) => (ORDER[a.level] < ORDER[best] ? a.level : best), "info");
}
