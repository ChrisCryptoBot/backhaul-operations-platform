import { describe, expect, it } from "vitest";
import { blockerAtSend, clearanceSoon, driverBlocker, licenseNeedOf, missingPapers } from "../src/lib/clearance";

const at = (iso: string) => new Date(iso);
const now = at("2027-03-01T12:00:00Z");
const base = { licenseNeed: "cdl" as const, cdlExpiry: at("2031-01-01T00:00:00Z"), medicalCardExpiry: at("2031-01-01T00:00:00Z") };

describe("a driver is cleared for the whole trip, not just today", () => {
  it("blocks what has already lapsed, whatever the trip", () => {
    expect(driverBlocker({ ...base, cdlExpiry: at("2027-02-01T00:00:00Z") }, now)).toBe("CDL expired");
    expect(driverBlocker({ ...base, medicalCardExpiry: at("2027-02-01T00:00:00Z") }, now)).toBe("Medical card expired");
    expect(driverBlocker({ ...base, coiExpiresAt: at("2027-02-01T00:00:00Z") }, now)).toBe("Insurance certificate expired");
    expect(driverBlocker(base, now)).toBeNull();
  });

  it("blocks a card that lapses before the trip ends, and says both dates", () => {
    const tomorrow = at("2027-03-02T12:00:00Z");
    const threeDayTrip = at("2027-03-04T15:00:00Z");
    const why = driverBlocker({ ...base, medicalCardExpiry: tomorrow }, now, threeDayTrip);
    expect(why).toMatch(/^Medical card lapses .*Mar 2.*, before the trip ends .*Mar 4/);
    // The same driver on a trip that is over before the card lapses is fine.
    expect(driverBlocker({ ...base, medicalCardExpiry: tomorrow }, now, at("2027-03-01T22:00:00Z"))).toBeNull();
    // An insurance certificate counts the same way.
    expect(driverBlocker({ ...base, coiExpiresAt: tomorrow }, now, threeDayTrip)).toMatch(/^Insurance certificate lapses/);
  });

  it("blocks a failed carrier check and an authority that is not active, but not a driver nobody checked", () => {
    expect(driverBlocker({ ...base, vetStatus: "failed" }, now)).toBe("Failed the carrier check");
    expect(driverBlocker({ ...base, vetAuthorityActive: false }, now)).toBe("Operating authority is not active");
    expect(driverBlocker({ ...base, vetStatus: "review", vetAuthorityActive: true }, now)).toBeNull();
    expect(driverBlocker({ ...base, vetStatus: "unchecked", vetAuthorityActive: null, coiExpiresAt: null }, now)).toBeNull();
  });

  it("warns ahead of time about the insurance certificate too", () => {
    expect(clearanceSoon({ ...base, coiExpiresAt: at("2027-03-10T00:00:00Z") }, now, 30)).toMatchObject({ what: "Insurance certificate", inDays: 9 });
  });
});

describe("the papers a driver needs on file (Drivers plan 2.1)", () => {
  const none = { cdlExpiry: null, medicalCardExpiry: null };
  it("a CDL driver needs both dates on file, a medical-only driver the medical card, and a driver of no commercial vehicle neither", () => {
    expect(driverBlocker({ ...none, licenseNeed: "cdl" }, now)).toBe("CDL date not on file");
    expect(driverBlocker({ ...none, licenseNeed: "cdl", cdlExpiry: base.cdlExpiry }, now)).toBe("Medical card date not on file");
    expect(driverBlocker({ ...none, licenseNeed: "medical" }, now)).toBe("Medical card date not on file");
    expect(driverBlocker({ ...none, licenseNeed: "medical", medicalCardExpiry: base.medicalCardExpiry }, now)).toBeNull();
    expect(driverBlocker({ ...none, licenseNeed: "none" }, now)).toBeNull();
    expect(missingPapers({ ...none, licenseNeed: "cdl" })).toEqual(["CDL", "Medical card"]);
  });
  it("a date that is typed and has lapsed blocks whatever the driver needs", () => {
    expect(driverBlocker({ ...none, licenseNeed: "none", medicalCardExpiry: at("2027-02-01T00:00:00Z") }, now)).toBe("Medical card expired");
    // Lapsed is said before missing: it is the more urgent fix.
    expect(driverBlocker({ ...none, licenseNeed: "cdl", medicalCardExpiry: at("2027-02-01T00:00:00Z") }, now)).toBe("Medical card expired");
  });
  it("the driver's own setting wins, then the fleet's, then CDL; anything else is not a setting", () => {
    expect(licenseNeedOf("none", "cdl")).toBe("none");
    expect(licenseNeedOf(null, "medical")).toBe("medical");
    expect(licenseNeedOf(null, null)).toBe("cdl");
    expect(licenseNeedOf("bogus", "also bogus")).toBe("cdl");
  });
  it("send refuses a driver whose papers are not on file", () => {
    const trip = { stops: [], scheduledDate: null, vehicle: null };
    expect(blockerAtSend({ ...none, name: "Devon Price", active: true, terminal: null, licenseNeed: "cdl" }, trip, null, now)).toEqual({ code: "driver_not_cleared", message: "Devon Price: CDL date not on file." });
  });
});

describe("send checks the driver and the truck again (DQ review M5)", () => {
  const now = new Date("2026-12-05T12:00:00Z");
  const ok = { name: "Casey Brooks", active: true, terminal: "Dallas", licenseNeed: "cdl" as const, cdlExpiry: new Date("2028-01-01"), medicalCardExpiry: new Date("2027-06-01") };
  const trip = { stops: [{ timeWindowEarliest: new Date("2026-12-06T08:00:00Z"), timeWindowLatest: new Date("2026-12-07T17:00:00Z") }], scheduledDate: null, vehicle: { name: "Unit 102", archivedAt: null } };

  it("lets a cleared, active driver in the sender's terminals go on a live truck", () => {
    expect(blockerAtSend(ok, trip, null, now)).toBeNull();
    expect(blockerAtSend(ok, trip, ["Dallas"], now)).toBeNull();
  });

  it("refuses each of the four, by name", () => {
    expect(blockerAtSend({ ...ok, medicalCardExpiry: new Date("2026-12-04") }, trip, null, now)).toEqual({ code: "driver_not_cleared", message: "Casey Brooks: Medical card expired." });
    expect(blockerAtSend({ ...ok, medicalCardExpiry: new Date("2026-12-07T00:00:00Z") }, trip, null, now)?.code).toBe("driver_not_cleared");
    expect(blockerAtSend({ ...ok, active: false }, trip, null, now)?.code).toBe("driver_not_found");
    expect(blockerAtSend(ok, trip, ["Houston"], now)?.code).toBe("driver_outside_limit");
    expect(blockerAtSend(ok, { ...trip, vehicle: { name: "Unit 102", archivedAt: new Date("2026-12-01") } }, null, now)).toEqual({ code: "load_not_assignable", message: "Unit 102 is archived. Put another truck on the load before sending it." });
  });
});
