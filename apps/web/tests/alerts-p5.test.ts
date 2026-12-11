import { describe, expect, test } from "vitest";
import { alertHref, alertNoun, alertsByLoad, alertsFor, alertWho, deriveAlerts, deriveFleetAlerts, RULES, subjectOf, type AlertLoad } from "../src/lib/alerts";
import { groupAlerts } from "../src/lib/alert-groups";
import { ALERT_NOTICES, alertNotice } from "../src/lib/notify-catalog";

/** Alerts review Phase 5: the things the desk could not spot before. Pure. */
const NOW = new Date("2026-12-10T15:00:00Z");
const H = 3_600_000;
const D = 86_400_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const driver = { id: "d1", name: "Sam Rivera", licenseNeed: "cdl" as const, cdlExpiry: at(200 * D), medicalCardExpiry: at(200 * D) };
const load = (over: Partial<AlertLoad> = {}): AlertLoad => ({
  id: "l1",
  loadNumber: "DM-1",
  status: "in_progress",
  paymentStatus: null,
  verdict: "accept",
  stops: [
    { timeWindowEarliest: at(-5 * H), timeWindowLatest: at(-4 * H), referenceNumbers: ["PU-1"], arrivedAt: at(-5 * H) },
    { timeWindowEarliest: at(10 * H), timeWindowLatest: at(12 * H), referenceNumbers: ["DEL-1"] }
  ],
  assignment: { status: "in_progress", dispatchedAt: at(-D), driver },
  ...over
});
const said = (l: AlertLoad) => deriveAlerts([l], NOW).map((a) => [a.code, a.level]);

describe("on a load", () => {
  test("off duty on a day the load works: a warning naming the stop", () => {
    const a = deriveAlerts([load({ offDuty: "Delivery falls on a day off." })], NOW).find((x) => x.code === "OFF_DUTY_BOOKED");
    expect(a).toMatchObject({ level: "warn", message: "Sam Rivera is off duty: Delivery falls on a day off." });
    // Nobody holds it: nothing to say.
    expect(said(load({ status: "draft", assignment: null, offDuty: "x" }))).not.toContainEqual(["OFF_DUTY_BOOKED", "warn"]);
  });

  test("a claim date: a warning within 7 days, a block once past, nothing further out; one line per claim, on a delivered load too", () => {
    const l = load({
      status: "completed",
      claims: [
        { number: "OSD-1", due: at(3 * D), what: "acknowledge" },
        { number: "OSD-2", due: at(-D), what: "decide" },
        { number: "OSD-3", due: at(20 * D), what: "decide" }
      ]
    });
    const got = deriveAlerts([l], NOW).filter((a) => a.code === "CLAIM_DATE");
    expect(got.map((a) => [a.level, a.message])).toEqual([
      ["block", "Claim OSD-2 should have been decided by Dec 9."],
      ["warn", "Claim OSD-1 must be acknowledged by Dec 13."]
    ]);
    expect(new Set(got.map((a) => a.key)).size).toBe(2);
  });

  test("nearly out of drive time: only on the road, only under an hour, only a clock read in the last hour", () => {
    expect(said(load({ hos: { driveMinutes: 45, syncedAt: at(-20 * 60_000) } }))).toContainEqual(["HOS_LOW", "warn"]);
    expect(said(load({ hos: { driveMinutes: 75, syncedAt: at(-20 * 60_000) } }))).not.toContainEqual(["HOS_LOW", "warn"]);
    expect(said(load({ hos: { driveMinutes: 45, syncedAt: at(-90 * 60_000) } }))).not.toContainEqual(["HOS_LOW", "warn"]);
    expect(said(load({ status: "accepted", hos: { driveMinutes: 10, syncedAt: NOW } }))).not.toContainEqual(["HOS_LOW", "warn"]);
  });

  test("nothing heard for four hours on the road: for your information; heard lately, or nothing known, says nothing", () => {
    expect(said(load({ heardAt: at(-5 * H) }))).toContainEqual(["NOTHING_HEARD", "info"]);
    expect(said(load({ heardAt: at(-3 * H) }))).not.toContainEqual(["NOTHING_HEARD", "info"]);
    expect(said(load({ heardAt: null }))).not.toContainEqual(["NOTHING_HEARD", "info"]);
  });
});

describe("about a driver, a trailer, or the fleet", () => {
  const facts = {
    idleDrivers: [
      { id: "d2", name: "Rita Cole", licenseNeed: "cdl" as const, cdlExpiry: at(-2 * D), medicalCardExpiry: at(100 * D) },
      { id: "d3", name: "Omar Diaz", licenseNeed: "cdl" as const, cdlExpiry: at(100 * D), medicalCardExpiry: at(10 * D) }
    ],
    trailersPastFree: [{ id: "t1", number: "53-101", unhookedAt: at(-3 * D), location: "Dallas yard" }],
    freeHours: 48,
    waiting: [{ driverId: "d4", name: "Ana Ruiz", since: at(-45 * 60_000) }],
    refused: [{ driverId: "d5", name: "Lee Wu", why: "Lee Wu: a phone used their code after they were taken out of service, so the desk ended that link", at: at(-H) }],
    link: { stalledMinutes: 25, failed: 2 },
    ifta: { quarter: "2026-Q3", dueDate: "2026-11-02", daysLeft: -38 },
    escrow: [{ driverId: "d6", name: "Kim Park", dueBy: "2026-12-20", daysLeft: 10 }]
  };
  const all = deriveFleetAlerts(facts, NOW);
  const of = (code: string) => all.filter((a) => a.code === code);

  test("an idle driver's lapsed card is a warning (Q7 = A); lapsing soon is for your information", () => {
    expect(of("CARD_IDLE").map((a) => [a.level, a.key, a.loadId])).toEqual([
      ["warn", "driver:d2:CARD_IDLE", null],
      ["info", "driver:d3:CARD_IDLE", null]
    ]);
    expect(of("CARD_IDLE")[0]!.message).toMatch(/^Rita Cole: .*No load is booked/);
  });

  test("every rule speaks once, with its subject in its key, and nothing names money", () => {
    expect(all.map((a) => [a.code, a.level, a.key]).sort()).toEqual(
      [
        ["CARD_IDLE", "warn", "driver:d2:CARD_IDLE"],
        ["CARD_IDLE", "info", "driver:d3:CARD_IDLE"],
        ["TRAILER_PAST_FREE", "warn", "trailer:t1:TRAILER_PAST_FREE"],
        ["DRIVER_WAITING", "warn", "driver:d4:DRIVER_WAITING"],
        ["PHONE_REFUSED", "warn", "driver:d5:PHONE_REFUSED"],
        ["DRIVER_LINK_DOWN", "block", "fleet:DRIVER_LINK_DOWN"],
        ["DRIVER_LINK_DOWN", "warn", "fleet:DRIVER_LINK_DOWN:failed"],
        ["IFTA_DUE", "warn", "fleet:IFTA_DUE:2026-Q3"],
        ["ESCROW_DUE", "warn", "driver:d6:ESCROW_DUE"]
      ].sort()
    );
    for (const a of all) expect(a.message, a.code).not.toMatch(/\$/);
    expect(of("IFTA_DUE")[0]!.message).toBe("The 2026 Q3 fuel-tax return was due 38 days ago (Nov 2) and is not filed.");
    expect(of("DRIVER_WAITING")[0]!.message).toBe("Ana Ruiz has waited 45 min for an answer.");
    expect(of("TRAILER_PAST_FREE")[0]!.message).toBe("Trailer 53-101 has sat dropped 3 d at Dallas yard, past the 48 h free time, with nothing booked.");
  });

  test("each opens its own page and is named, not given a load", () => {
    const href = (code: string) => alertHref(of(code)[0]!);
    expect([href("CARD_IDLE"), href("TRAILER_PAST_FREE"), href("DRIVER_WAITING"), href("DRIVER_LINK_DOWN"), href("IFTA_DUE"), href("ESCROW_DUE")]).toEqual(["/drivers/d2", "/trailers/t1", "/messages?driver=d4", "/messages", "/ifta", "/drivers/d6"]);
    expect(alertWho(of("TRAILER_PAST_FREE")[0]!)).toBe("Trailer 53-101");
    expect(alertWho(of("IFTA_DUE")[0]!)).toBe("Whole fleet");
    expect(subjectOf({ key: "l9:NO_TRUCK", loadId: "l9" })).toEqual({ kind: "load", id: "l9" });
    expect(alertNoun(of("CARD_IDLE")[0]!, 2)).toBe("2 drivers");
    // Not on any load's list.
    expect(alertsByLoad(all).size).toBe(0);
  });

  test("the pay and tax ones are for someone who sees billing details; receivables stay with figures", () => {
    expect(alertsFor(all, true, false).map((a) => a.code)).not.toContain("ESCROW_DUE");
    expect(alertsFor(all, true, false).map((a) => a.code)).not.toContain("IFTA_DUE");
    expect(alertsFor(all, true, true)).toHaveLength(all.length);
  });

  test("grouped, several drivers on one line say how many drivers", () => {
    const g = groupAlerts(all).find((x) => x.code === "CARD_IDLE" && x.level === "warn")!;
    expect(g.loads[0]).toMatchObject({ href: "/drivers/d2", who: "Rita Cole" });
    expect(g.count).toBe("1 driver");
  });

  test("told in their own words, which name who; a refused phone was told when it happened", () => {
    const n = alertNotice({ ...of("DRIVER_WAITING")[0]!, loadId: null });
    expect(n).toEqual({ kind: "driver_waiting", what: "Ana Ruiz has waited 45 min for an answer.", detail: null });
    expect(alertNotice({ ...of("PHONE_REFUSED")[0]!, loadId: null })).toBeNull();
    expect(alertNotice({ ...of("PHONE_REFUSED")[0]!, loadId: null }, true)?.kind).toBe("phone_link");
  });
});

test("every new rule is on the rules page and says how people are told of it", () => {
  for (const code of ["OFF_DUTY_BOOKED", "CLAIM_DATE", "HOS_LOW", "NOTHING_HEARD", "TRAILER_PAST_FREE", "CARD_IDLE", "DRIVER_LINK_DOWN", "DRIVER_WAITING", "PHONE_REFUSED", "IFTA_DUE", "ESCROW_DUE"]) {
    expect(RULES.find((r) => r.code === code), code).toBeDefined();
    expect(ALERT_NOTICES, code).toHaveProperty(code);
  }
});
