import { describe, expect, test } from "vitest";
import { driverPapers, paperLine, papersCell, reviewDue } from "@/lib/papers";

const NOW = new Date("2026-11-23T18:00:00Z");
const d = (s: string) => new Date(`${s}T12:00:00Z`);
const day = (s: string) => new Date(`${s}T00:00:00Z`);

describe("a unit's papers in one cell", () => {
  test("the one that runs out first speaks for them, and the title says them all, with the year when it is not this one", () => {
    const c = papersCell([{ name: "CDL", expires: d("2027-05-30") }, { name: "Medical", expires: d("2027-04-10") }], NOW);
    expect(c.tone).toBe("ok");
    expect(c.text).toBe("Medical to Apr 10, 2027");
    expect(c.title).toBe("CDL to May 30, 2027 · Medical to Apr 10, 2027");
  });
  test("inside thirty days is a warning that says the days left, past is lapsed", () => {
    expect(papersCell([{ name: "CDL", expires: d("2026-12-01") }], NOW)).toMatchObject({ tone: "warn", text: "CDL lapses Dec 1 (8 days)" });
    expect(papersCell([{ name: "CDL", expires: d("2026-11-24") }], NOW)).toMatchObject({ tone: "warn", text: "CDL lapses Nov 24 (1 day)" });
    expect(papersCell([{ name: "CDL", expires: d("2027-06-01") }, { name: "Medical", expires: d("2026-11-01") }], NOW)).toMatchObject({ tone: "bad", text: "Medical lapsed Nov 1" });
  });
  test("a paper nobody entered is said as that, never as a question mark or a dash, and never hides a lapsed one", () => {
    expect(papersCell([{ name: "CDL", expires: null }, { name: "Medical", expires: null }], NOW)).toMatchObject({ tone: "muted", text: "Not on file" });
    expect(papersCell([{ name: "CDL", expires: d("2027-06-01") }, { name: "Medical", expires: null }], NOW)).toMatchObject({ tone: "warn", text: "Medical not on file" });
    expect(papersCell([{ name: "CDL", expires: d("2026-06-01") }, { name: "Medical", expires: null }], NOW)).toMatchObject({ tone: "bad", text: "CDL lapsed Jun 1" });
  });
  test("no papers needed is said, not left blank", () => {
    expect(papersCell([], NOW)).toMatchObject({ tone: "muted", text: "None needed" });
  });
  test("a review is due, not lapsing: due, due in N days, overdue since", () => {
    expect(paperLine({ name: "MVR review", expires: d("2027-03-01"), due: true }, NOW)).toBe("MVR review due Mar 1, 2027");
    expect(paperLine({ name: "MVR review", expires: d("2026-12-01"), due: true }, NOW)).toBe("MVR review due Dec 1 (8 days)");
    expect(paperLine({ name: "MVR review", expires: d("2026-11-01"), due: true }, NOW)).toBe("MVR review overdue since Nov 1");
  });
});

describe("a yearly review's due date (49 CFR 391.25, 382.701)", () => {
  test("the end of the Dallas day a year after the last one", () => {
    expect(reviewDue(day("2026-02-10"))!.toISOString()).toBe("2027-02-11T05:59:59.999Z");
    // Summer time: Dallas is UTC-5.
    expect(reviewDue(day("2026-07-04"))!.toISOString()).toBe("2027-07-05T04:59:59.999Z");
  });
  test("a review on 29 February is due on 28 February; none on file is none due", () => {
    expect(reviewDue(day("2028-02-29"))!.toISOString()).toBe("2029-03-01T05:59:59.999Z");
    expect(reviewDue(null)).toBeNull();
  });
});

describe("a driver's papers follow the license they need (Drivers plan 2.1-2.3)", () => {
  const blank = { cdlExpiry: null, medicalCardExpiry: null };
  const names = (p: ReturnType<typeof driverPapers>) => p.map((x) => x.name);
  test("CDL needs both cards, medical only the medical card, none neither", () => {
    expect(names(driverPapers({ ...blank, licenseNeed: "cdl" }))).toEqual(["CDL", "Medical"]);
    expect(names(driverPapers({ ...blank, licenseNeed: "medical" }))).toEqual(["Medical"]);
    expect(names(driverPapers({ ...blank, licenseNeed: "none" }))).toEqual([]);
  });
  test("a typed card date counts whatever they need, and so does a carrier's insurance certificate", () => {
    expect(names(driverPapers({ licenseNeed: "none", cdlExpiry: d("2027-01-01"), medicalCardExpiry: null, coiExpiresAt: d("2027-02-01") }))).toEqual(["CDL", "Insurance"]);
  });
  test("the reviews count once there is a last one; the Clearinghouse query only for a CDL driver", () => {
    const last = { mvrReviewedOn: day("2026-02-10"), clearinghouseQueriedOn: day("2026-02-10") };
    expect(names(driverPapers({ ...blank, ...last, licenseNeed: "cdl" }))).toEqual(["CDL", "Medical", "MVR review", "Clearinghouse query"]);
    expect(names(driverPapers({ ...blank, ...last, licenseNeed: "medical" }))).toEqual(["Medical", "MVR review"]);
    const mvr = driverPapers({ ...blank, ...last, licenseNeed: "cdl" })[2]!;
    expect(mvr).toMatchObject({ due: true });
    expect(mvr.expires!.toISOString()).toBe("2027-02-11T05:59:59.999Z");
  });
});
