import { describe, expect, test } from "vitest";
import { alertsByLoad, countAlerts, deriveAlerts, RULES, topLevel, type AlertLoad } from "../src/lib/alerts";

const NOW = new Date("2026-10-28T15:00:00Z");
const H = 3_600_000;
const D = 86_400_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);

const driver = (over: Partial<{ id: string; name: string; licenseNeed: "cdl" | "medical" | "none"; cdlExpiry: Date | null; medicalCardExpiry: Date | null }> = {}) => ({
  id: "d1",
  name: "Alex Rivera",
  licenseNeed: "cdl" as "cdl" | "medical" | "none",
  cdlExpiry: at(200 * D),
  medicalCardExpiry: at(200 * D),
  ...over
});

function load(over: Partial<AlertLoad> = {}): AlertLoad {
  return {
    id: "l1",
    loadNumber: "DM-1",
    status: "draft",
    paymentStatus: null,
    verdict: "accept",
    stops: [
      { timeWindowEarliest: at(3 * D), timeWindowLatest: at(3 * D + 3 * H), referenceNumbers: ["PU-1"] },
      { timeWindowEarliest: at(4 * D), timeWindowLatest: at(4 * D + 3 * H), referenceNumbers: ["DEL-1"] }
    ],
    assignment: null,
    ...over
  };
}

const codes = (loads: AlertLoad[]) => deriveAlerts(loads, NOW).map((a) => a.code);

describe("deriveAlerts", () => {
  test("a clean load far from pickup raises nothing", () => {
    expect(codes([load()])).toEqual([]);
  });

  test("an answer from the driver's phone the desk could not apply blocks the open load until someone acts on it", () => {
    const flagged = load({ linkFlag: { message: "The phone says accepted, but the desk has taken this load off the driver.", at: at(-H) } });
    const [a] = deriveAlerts([flagged], NOW).filter((x) => x.code === "DRIVER_LINK_FLAG");
    expect(a).toMatchObject({ level: "block" });
    expect(a!.message).toContain("The phone says accepted");
    // A load that is no longer open still shows it (the driver may be rolling on it), with nothing to assign or send (DQ review M1).
    const [closed] = deriveAlerts([load({ status: "cancelled", linkFlag: flagged.linkFlag })], NOW).filter((x) => x.code === "DRIVER_LINK_FLAG");
    expect(closed!.message).toContain("Call the driver: this load is cancelled.");
    expect(closed!.message).not.toContain("assign or send it again");
  });

  test("after a relay hand-over the new driver is busy from the hand-over, not from the first pickup they never drove", () => {
    // A runs day 3 to day 5; the new driver took it on day 4. B is theirs on day 3: no clash, as they were not on A then.
    const stopsA = [
      { timeWindowEarliest: at(3 * D), timeWindowLatest: at(3 * D + 3 * H), referenceNumbers: ["x"] },
      { timeWindowEarliest: at(5 * D), timeWindowLatest: at(5 * D + 3 * H), referenceNumbers: ["x"] }
    ];
    const stopsB = [
      { timeWindowEarliest: at(3 * D + H), timeWindowLatest: at(3 * D + 2 * H), referenceNumbers: ["x"] },
      { timeWindowEarliest: at(3 * D + 8 * H), timeWindowLatest: at(3 * D + 9 * H), referenceNumbers: ["x"] }
    ];
    const held = { status: "in_progress", dispatchedAt: at(-D), driver: driver() };
    const a = load({ id: "a", status: "in_progress", stops: stopsA, assignment: held, relayFrom: at(4 * D) });
    const b = load({ id: "b", status: "accepted", stops: stopsB, assignment: { ...held, status: "accepted" } });
    expect(deriveAlerts([a, b], NOW).filter((x) => x.code === "DOUBLE_BOOKED")).toEqual([]);
    // Without the hand-over the same two loads overlap.
    expect(deriveAlerts([{ ...a, relayFrom: null }, b], NOW).filter((x) => x.code === "DOUBLE_BOOKED")).toHaveLength(2);
  });

  test("a load with no stop times still says it has no driver, on the day it was booked for", () => {
    const untimed = load({ stops: [{ timeWindowEarliest: null, timeWindowLatest: null, referenceNumbers: ["x"] }], scheduledDate: at(6 * H) });
    expect(deriveAlerts([untimed], NOW)[0]).toMatchObject({ code: "PICKUP_NO_DRIVER", message: "Pickup is in 6 h and no driver has been sent." });
    expect(codes([load({ stops: untimed.stops, scheduledDate: at(5 * 24 * H) })])).not.toContain("PICKUP_NO_DRIVER");
    expect(codes([load({ stops: untimed.stops, scheduledDate: null })])).not.toContain("PICKUP_NO_DRIVER");
  });

  test("pickup inside 24 hours with no driver sent blocks; further out does not; past pickup says so", () => {
    const soon = load({ stops: [{ timeWindowEarliest: at(5 * H), timeWindowLatest: at(8 * H), referenceNumbers: ["x"] }] });
    const [a] = deriveAlerts([soon], NOW);
    expect(a).toMatchObject({ code: "PICKUP_NO_DRIVER", level: "block" });
    expect(a!.message).toBe("Pickup is in 5 h and no driver has been sent.");

    const past = load({ stops: [{ timeWindowEarliest: at(-2 * H), timeWindowLatest: at(H), referenceNumbers: ["x"] }] });
    expect(deriveAlerts([past], NOW)[0]!.message).toBe("The pickup time has passed and no driver has been sent.");

    const sent = load({ stops: soon.stops, assignment: { status: "dispatched", dispatchedAt: at(-H), driver: driver() } });
    expect(codes([sent])).not.toContain("PICKUP_NO_DRIVER");
  });

  test("a lapsed card blocks and a card lapsing within 30 days warns; a declined driver is ignored", () => {
    const lapsed = load({ assignment: { status: "draft", dispatchedAt: null, driver: driver({ cdlExpiry: at(-D) }) } });
    expect(deriveAlerts([lapsed], NOW)[0]).toMatchObject({ code: "DRIVER_CLEARANCE", level: "block", message: "Alex Rivera: CDL expired." });

    const soon = load({ assignment: { status: "draft", dispatchedAt: null, driver: driver({ medicalCardExpiry: at(12 * D) }) } });
    expect(deriveAlerts([soon], NOW)[0]).toMatchObject({ code: "CLEARANCE_SOON", level: "warn" });
    expect(deriveAlerts([soon], NOW)[0]!.message).toContain("Medical card lapses in 12 days");

    // Drivers plan 2.1: a date the driver needs that is not on file blocks the same way; a driver of no commercial vehicle needs neither.
    const missing = load({ assignment: { status: "draft", dispatchedAt: null, driver: driver({ cdlExpiry: null }) } });
    expect(deriveAlerts([missing], NOW)[0]).toMatchObject({ code: "DRIVER_CLEARANCE", level: "block", message: "Alex Rivera: CDL date not on file." });
    const vanDriver = load({ assignment: { status: "draft", dispatchedAt: null, driver: driver({ licenseNeed: "none", cdlExpiry: null, medicalCardExpiry: null }) } });
    expect(codes([vanDriver])).not.toContain("DRIVER_CLEARANCE");

    const declined = load({ assignment: { status: "declined", dispatchedAt: null, driver: driver({ cdlExpiry: at(-D) }) } });
    expect(codes([declined])).not.toContain("DRIVER_CLEARANCE");
  });

  test("sent with no answer warns only after the wait", () => {
    const early = load({ assignment: { status: "dispatched", dispatchedAt: at(-3 * H), driver: driver() } });
    expect(codes([early])).not.toContain("SENT_NO_ANSWER");
    const late = load({ assignment: { status: "dispatched", dispatchedAt: at(-9 * H), driver: driver() } });
    const a = deriveAlerts([late], NOW).find((x) => x.code === "SENT_NO_ANSWER")!;
    expect(a.level).toBe("warn");
    expect(a.message).toBe("Sent to Alex Rivera 9 h ago and no answer yet.");
  });

  test("no answer with the pickup within the same hours is a block, however recently it was sent (Alerts Q3)", () => {
    const sent = (from: number, to: number, over: Partial<AlertLoad> = {}) =>
      load({ assignment: { status: "dispatched", dispatchedAt: at(-H / 2), driver: driver() }, stops: [{ timeWindowEarliest: at(from), timeWindowLatest: at(to), referenceNumbers: ["x"] }], ...over });
    const said = (l: AlertLoad) => deriveAlerts([l], NOW).filter((x) => x.code === "SENT_NO_ANSWER").map((x) => [x.level, x.message]);
    expect(said(sent(H, 2 * H))).toEqual([["block", "Pickup is in 1 h and Alex Rivera has not answered."]]);
    expect(said(sent(20 * 60_000, 2 * H))).toEqual([["block", "Pickup is in 20 min and Alex Rivera has not answered."]]);
    expect(said(sent(-3 * H, -H))).toEqual([["block", "The pickup time has passed and Alex Rivera has not answered."]]);
    expect(said(sent(5 * H, 6 * H))).toEqual([]);
    // It is the one thing said: nobody asks whether a driver who never answered is on the road.
    expect(codes([sent(-3 * H, -H)])).not.toContain("LATE_TO_PICKUP");
    // A yes settles it.
    expect(said(sent(H, 2 * H, { status: "accepted", assignment: { status: "accepted", dispatchedAt: at(-H / 2), driver: driver() } }))).toEqual([]);
    // With no window, the day it was booked for.
    expect(said(load({ stops: [], scheduledDate: at(2 * H), assignment: { status: "dispatched", dispatchedAt: at(-H / 2), driver: driver() } }))[0]![0]).toBe("block");
  });

  test("a stop time the phone and the desk differ on is a warning beside the block, each with its own key", () => {
    const l = load({ linkFlag: { message: "The phone says accepted.", at: at(-H) }, stopFlag: { message: "The driver's phone says stop 2: waited 40 min.", at: at(-H) } });
    expect(deriveAlerts([l], NOW).map((a) => [a.key, a.level])).toEqual([["l1:DRIVER_LINK_FLAG", "block"], ["l1:DRIVER_LINK_FLAG_STOP", "warn"]]);
    const rolling = deriveAlerts([{ ...l, status: "in_progress" }], NOW)[0]!;
    expect(rolling.message).toContain("mark it handled");
    expect(rolling.message).not.toContain("assign or send");
  });

  test("nobody is chased for a proof of delivery on a load that is paid", () => {
    const done = { status: "completed", completedAt: at(-40 * D), podStopsMissing: 1, deliveryStops: 1 };
    expect(codes([load({ ...done, paymentStatus: "invoiced" })])).toEqual(["MISSING_POD"]);
    expect(codes([load({ ...done, paymentStatus: "paid" })])).toEqual([]);
    expect(codes([load({ ...done, closedWithoutPod: true, paymentStatus: "paid" })])).toEqual([]);
  });

  test("a day in a message is the carrier's, not the reader's", () => {
    const l = load({ assignment: { status: "draft", dispatchedAt: null, driver: driver({ cdlExpiry: new Date("2026-11-05T05:30:00Z") }) } });
    const say = (tz: string) => deriveAlerts([l], NOW, undefined, tz).find((a) => a.code === "CLEARANCE_SOON")!.message;
    expect(say("America/Los_Angeles")).toContain("Nov 4");
    expect(say("America/New_York")).toContain("Nov 5");
  });

  test("a below-cost load with no driver sent warns; with a driver sent it does not", () => {
    expect(codes([load({ verdict: "reject" })])).toEqual(["BELOW_COST_UNASSIGNED"]);
    const sent = load({ verdict: "reject", assignment: { status: "dispatched", dispatchedAt: at(-H), driver: driver() } });
    expect(codes([sent])).not.toContain("BELOW_COST_UNASSIGNED");
  });

  test("one driver on two overlapping open loads is double-booked on both, back to back is fine", () => {
    const a = load({ id: "a", loadNumber: "DM-A", status: "accepted", assignment: { status: "accepted", dispatchedAt: at(-D), driver: driver() } });
    const b = load({
      id: "b",
      loadNumber: "DM-B",
      status: "accepted",
      stops: [{ timeWindowEarliest: at(3 * D + H), timeWindowLatest: at(5 * D), referenceNumbers: ["x"] }],
      assignment: { status: "accepted", dispatchedAt: at(-D), driver: driver() }
    });
    const result = deriveAlerts([a, b], NOW).filter((x) => x.code === "DOUBLE_BOOKED");
    expect(result.map((x) => x.loadId).sort()).toEqual(["a", "b"]);
    expect(result.find((x) => x.loadId === "a")!.message).toBe("Alex Rivera is also booked on DM-B at the same time.");

    const c = load({
      id: "c",
      loadNumber: "DM-C",
      status: "accepted",
      stops: [{ timeWindowEarliest: at(4 * D + 3 * H), timeWindowLatest: at(5 * D), referenceNumbers: ["x"] }],
      assignment: { status: "accepted", dispatchedAt: at(-D), driver: driver() }
    });
    expect(deriveAlerts([a, c], NOW).filter((x) => x.code === "DOUBLE_BOOKED")).toEqual([]);

    const other = load({ id: "o", loadNumber: "DM-O", status: "accepted", assignment: { status: "accepted", dispatchedAt: at(-D), driver: driver({ id: "d2", name: "Sam Okafor" }) } });
    expect(deriveAlerts([a, other], NOW).filter((x) => x.code === "DOUBLE_BOOKED")).toEqual([]);
  });

  test("money alerts: overdue invoice warns, delivered and not invoiced informs", () => {
    const overdue = load({ status: "completed", paymentStatus: "invoiced", overdue: [{ number: "INV-7", days: 10, supplement: false }] });
    expect(deriveAlerts([overdue], NOW)[0]).toMatchObject({ code: "INVOICE_OVERDUE", level: "warn", message: "INV-7 is 10 days past its terms." });
    // The load's own invoice keeps the key its signal always had; a supplemental late on the same load is its own alert.
    const both = deriveAlerts([load({ status: "completed", paymentStatus: "invoiced", overdue: [{ number: "INV-7", days: 10, supplement: false }, { number: "INV-7-S1", days: 1, supplement: true }] })], NOW);
    expect(both.map((a) => [a.key, a.message])).toEqual([["l1:INVOICE_OVERDUE", "INV-7 is 10 days past its terms."], ["l1:INVOICE_OVERDUE:INV-7-S1", "INV-7-S1 is 1 day past its terms."]]);
    const fresh = load({ status: "completed", paymentStatus: "invoiced" });
    expect(codes([fresh])).toEqual([]);
    expect(codes([load({ status: "completed" })])).toEqual(["READY_TO_INVOICE"]);
  });

  test("a stop with no reference number is an info on an assigned load", () => {
    const l = load({
      stops: [{ timeWindowEarliest: at(3 * D), timeWindowLatest: at(3 * D + H), referenceNumbers: [] }],
      assignment: { status: "draft", dispatchedAt: null, driver: driver() }
    });
    expect(deriveAlerts([l], NOW)[0]).toMatchObject({ code: "MISSING_REFERENCE", level: "info" });
  });

  test("results are ordered block, warn, info; counts and per-load grouping agree", () => {
    const blocked = load({ id: "x", loadNumber: "DM-X", stops: [{ timeWindowEarliest: at(2 * H), timeWindowLatest: at(4 * H), referenceNumbers: ["x"] }], verdict: "reject" });
    const info = load({ id: "y", loadNumber: "DM-Y", status: "completed" });
    const alerts = deriveAlerts([info, blocked], NOW);
    expect(alerts.map((a) => a.level)).toEqual(["block", "warn", "info"]);
    expect(countAlerts(alerts)).toEqual({ block: 1, warn: 1, info: 1 });
    expect(alertsByLoad(alerts).get("x")).toHaveLength(2);
    expect(topLevel(alertsByLoad(alerts).get("x"))).toBe("block");
    expect(topLevel(undefined)).toBeNull();
  });

  test("every rule code the engine can raise is in the catalogue, with plain wording", () => {
    const raised = new Set<string>();
    const cases: AlertLoad[] = [
      load({ stops: [{ timeWindowEarliest: at(H), timeWindowLatest: at(2 * H), referenceNumbers: [] }], verdict: "reject" }),
      load({ assignment: { status: "dispatched", dispatchedAt: at(-9 * H), driver: driver({ cdlExpiry: at(-D) }) } }),
      load({ assignment: { status: "draft", dispatchedAt: null, driver: driver({ cdlExpiry: at(10 * D) }) } }),
      load({ status: "completed", paymentStatus: "invoiced", overdue: [{ number: "I", days: 60, supplement: false }] }),
      load({ status: "completed" })
    ];
    for (const l of cases) for (const a of deriveAlerts([l], NOW)) raised.add(a.code);
    for (const c of raised) expect(RULES.map((r) => r.code)).toContain(c);
    for (const r of RULES) expect(r.trigger({ pickupHours: 24, sentNoAnswerHours: 4, clearanceDays: 30 })).toMatch(/\.$/);
  });
});
