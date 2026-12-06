import { dateTime } from "./desk-format";
import { loadWindow, type StopWindow } from "./schedule";
import { inScope, type Terminals } from "./scope";

/**
 * What a driver needs to be allowed to drive a load, and the first thing that is missing. Pure.
 *
 * A card has to be good for the whole trip, not just today: a medical certificate or a CDL that lapses before the delivery means the driver cannot legally finish it (49 CFR 391.41(a)(1),
 * 391.45, 383.23). A driver who runs under their own authority also needs it active and insured for the trip (49 CFR 387.7, 392.9a); the carrier check's own verdict "failed" blocks too.
 * Those last three are only known for a driver who has been checked: a driver nobody checked (a company driver, most of them) is not blocked for it.
 */
export type Clearance = {
  cdlExpiry: Date | null;
  medicalCardExpiry: Date | null;
  /** The certificate of insurance on the driver's own authority (carrier vetting), when there is one. */
  coiExpiresAt?: Date | null;
  /** The carrier check's verdict: unchecked | clear | review | failed. */
  vetStatus?: string | null;
  /** Whether the carrier check found the operating authority active (null: not known). */
  vetAuthorityActive?: boolean | null;
};

const CARDS = (d: Clearance): Array<{ what: string; on: Date | null }> => [
  { what: "CDL", on: d.cdlExpiry },
  { what: "Medical card", on: d.medicalCardExpiry },
  { what: "Insurance certificate", on: d.coiExpiresAt ?? null }
];

/**
 * Why a driver cannot take a load, or null. `now` is when they would be given it; `until`, when given, is when the trip ends (its last delivery window): a card that lapses before then blocks
 * with the date it lapses and the date the trip needs it to. Without `until`, only what has already lapsed blocks (a driver's own page, a list of drivers).
 */
export function driverBlocker(d: Clearance, now = new Date(), until?: Date | null): string | null {
  for (const c of CARDS(d)) if (c.on && c.on.getTime() < now.getTime()) return `${c.what} expired`;
  if (d.vetAuthorityActive === false) return "Operating authority is not active";
  if (d.vetStatus === "failed") return "Failed the carrier check";
  if (until && until.getTime() > now.getTime()) {
    for (const c of CARDS(d)) if (c.on && c.on.getTime() < until.getTime()) return `${c.what} lapses ${dateTime(c.on)}, before the trip ends ${dateTime(until)}`;
  }
  return null;
}

const DAY = 86_400_000;

/** Pure: the first of a driver's cards to lapse within `days` (and has not lapsed yet), or null. */
export function clearanceSoon(d: Clearance, now: Date, days: number): { what: string; on: Date; inDays: number } | null {
  const soon = CARDS(d)
    .filter((c): c is { what: string; on: Date } => c.on != null && c.on.getTime() >= now.getTime() && c.on.getTime() - now.getTime() <= days * DAY)
    .sort((a, b) => a.on.getTime() - b.on.getTime())[0];
  return soon ? { what: soon.what, on: soon.on, inDays: Math.ceil((soon.on.getTime() - now.getTime()) / DAY) } : null;
}

/**
 * Why a load may not go to its driver now, or null (DQ review M5; Chris 2026-12-05): the driver no longer active, outside the sender's terminals, or not cleared for the whole trip, or the
 * load's truck archived. Checked at send as well as at assign: cards, vets, times, drivers and trucks change in between. Hours are not here: their reason is taken at assign. Pure.
 */
export function blockerAtSend(
  driver: Clearance & { name: string; active: boolean; terminal: string | null },
  load: { stops: StopWindow[]; scheduledDate: Date | null; vehicle: { name: string | null; archivedAt: Date | null } | null },
  scope: Terminals,
  now: Date
): { code: "driver_not_found" | "driver_outside_limit" | "driver_not_cleared" | "load_not_assignable"; message: string } | null {
  if (!driver.active) return { code: "driver_not_found", message: `${driver.name} is no longer active on the desk. Assign another driver.` };
  if (!inScope(scope, driver.terminal)) return { code: "driver_outside_limit", message: `${driver.name} is based outside the terminals you work. Ask an admin to send it, or assign another driver.` };
  const blocker = driverBlocker(driver, now, loadWindow(load.stops)?.end ?? load.scheduledDate ?? null);
  if (blocker) return { code: "driver_not_cleared", message: `${driver.name}: ${blocker}.` };
  if (load.vehicle?.archivedAt) return { code: "load_not_assignable", message: `${load.vehicle.name ?? "The truck on this load"} is archived. Put another truck on the load before sending it.` };
  return null;
}
