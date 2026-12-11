import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { ALERT_DEFAULTS, byUrgency, deriveAlerts, deriveFleetAlerts, matchAlert, RULES, whenWords, type AlertLoad } from "../src/lib/alerts";
import { groupAlerts } from "../src/lib/alert-groups";

/** Alerts review Phase 6: the Alerts page worked top to bottom. Pure, plus what the page's source must hold. */
const NOW = new Date("2026-12-10T15:00:00Z");
const H = 3_600_000;
const D = 86_400_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const draft = (n: string, pickupIn: number): AlertLoad => ({
  id: `l-${n}`,
  loadNumber: n,
  status: "draft",
  paymentStatus: null,
  verdict: "accept",
  stops: [{ timeWindowEarliest: at(pickupIn), timeWindowLatest: at(pickupIn + H), referenceNumbers: ["1"] }],
  assignment: null
});

describe("6.1 most urgent first, with the time on each", () => {
  test("blocks: the longest-passed pickup first, whatever its load number, then the soonest coming", () => {
    const got = deriveAlerts([draft("DM-1", 3 * H), draft("DM-2", -2 * H), draft("DM-3", -9 * H), draft("DM-4", H)], NOW).filter((a) => a.code === "PICKUP_NO_DRIVER");
    expect(got.map((a) => a.loadNumber)).toEqual(["DM-3", "DM-2", "DM-4", "DM-1"]);
    expect(got.map((a) => whenWords(a.when, NOW.getTime()))).toEqual(["Pickup 9 h ago", "Pickup 2 h ago", "Pickup in 1 h", "Pickup in 3 h"]);
  });

  test("one rule on many loads lists the worst first, so it is never behind All", () => {
    const loads = Array.from({ length: 12 }, (_, i) => draft(`DM-${String(i + 10)}`, (i - 11) * H));
    const g = groupAlerts(deriveAlerts(loads, NOW)).find((x) => x.code === "PICKUP_NO_DRIVER")!;
    expect(g.loads[0]!.loadNumber).toBe("DM-10");
    expect(g.loads[0]!.when?.what).toBe("Pickup");
  });

  test("one with no moment goes after those with one; a coming lapse is soonest first", () => {
    const list = [
      { when: undefined, loadNumber: "A", code: "NO_TRUCK" as const },
      { when: { at: NOW.getTime() + 5 * D, what: "Lapses" }, loadNumber: "B", code: "CLEARANCE_SOON" as const },
      { when: { at: NOW.getTime() + D, what: "Lapses" }, loadNumber: "C", code: "CLEARANCE_SOON" as const }
    ].sort(byUrgency);
    expect(list.map((x) => x.loadNumber)).toEqual(["C", "B", "A"]);
  });

  test("the fleet's lines carry their moment too", () => {
    const f = deriveFleetAlerts({ waiting: [{ driverId: "d1", name: "Ana Ruiz", since: at(-50 * 60_000) }], trailersPastFree: [{ id: "t1", number: "53-1", unhookedAt: at(-3 * D), location: null }], freeHours: 48 }, NOW);
    expect(f.map((a) => whenWords(a.when, NOW.getTime()))).toEqual(["Dropped 3 d ago", "Wrote 50 min ago"]);
  });

  test("words for a moment: minutes under an hour, hours under a day, then days", () => {
    expect(whenWords({ at: NOW.getTime() - 20_000, what: "Sent" }, NOW.getTime())).toBe("Sent 1 min ago");
    expect(whenWords({ at: NOW.getTime() + 30 * H, what: "Due" }, NOW.getTime())).toBe("Due in 1 d");
    expect(whenWords(undefined, NOW.getTime())).toBeNull();
  });
});

describe("6.4 search by load or driver (Q8 = A)", () => {
  const held: AlertLoad = {
    ...draft("DM-77", -H),
    status: "accepted",
    assignment: { status: "accepted", dispatchedAt: at(-D), driver: { id: "d1", name: "Sam Rivera", licenseNeed: "cdl", cdlExpiry: at(-D), medicalCardExpiry: at(200 * D) } }
  };
  const alerts = deriveAlerts([held, draft("DM-88", -H)], NOW, ALERT_DEFAULTS);

  test("a load number, the driver on the load (in any case), or words of the alert", () => {
    expect(new Set(alerts.filter((a) => matchAlert(a, "dm-77")).map((a) => a.loadNumber))).toEqual(new Set(["DM-77"]));
    // The driver is found on every alert of their load, not only on ones whose words name them.
    const sam = alerts.filter((a) => matchAlert(a, "sam"));
    expect(sam.length).toBe(alerts.filter((a) => a.loadNumber === "DM-77").length);
    expect(alerts.filter((a) => matchAlert(a, "no driver has been sent")).map((a) => a.loadNumber)).toEqual(["DM-88"]);
    expect(alerts.filter((a) => matchAlert(a, "  "))).toHaveLength(alerts.length);
  });

  test("a driver or trailer an alert is about", () => {
    const f = deriveFleetAlerts({ trailersPastFree: [{ id: "t1", number: "53-101", unhookedAt: at(-3 * D), location: "Dallas yard" }], waiting: [{ driverId: "d2", name: "Ana Ruiz", since: at(-H) }], freeHours: 48 }, NOW);
    expect(f.filter((a) => matchAlert(a, "53-101")).map((a) => a.code)).toEqual(["TRAILER_PAST_FREE"]);
    expect(f.filter((a) => matchAlert(a, "ana ruiz")).map((a) => a.code)).toEqual(["DRIVER_WAITING"]);
  });
});

test("6.3 the rules page says what the rules check: card dates, insurance, the 21-day rule", () => {
  const words = (code: string) => {
    const r = RULES.find((x) => x.code === code)!;
    return `${r.title} ${r.trigger(ALERT_DEFAULTS)}`;
  };
  expect(words("DRIVER_CLEARANCE")).toMatch(/CDL or medical card/);
  expect(words("DRIVER_CLEARANCE")).toMatch(/insurance/);
  expect(words("DRIVER_CLEARANCE")).toMatch(/not on file/);
  expect(words("DRIVER_CLEARANCE")).toMatch(/before the last stop/);
  expect(words("CLEARANCE_SOON")).toMatch(/insurance/);
  expect(words("MISSING_POD")).toMatch(/21 days/);
  expect(words("READY_TO_INVOICE")).toMatch(/TONU/);
});

test("6.2 the page keeps itself current, and 6.4 it has the search box", () => {
  const page = readFileSync("src/app/(desk)/alerts/page.tsx", "utf8");
  expect(page).toContain("<LiveRefresh pull={dispatch.ok} />");
  expect(page).toContain('name="q"');
  expect(page).toContain("matchAlert(a, q)");
});
