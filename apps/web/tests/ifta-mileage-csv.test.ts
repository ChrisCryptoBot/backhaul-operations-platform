import { describe, expect, test } from "vitest";
import { countedRows, countedSource, methodLabel, methodSplits } from "@/lib/ifta-mileage";
import { autoMilesMap, checkMilesRows, cleanMilesMap, missingMilesFields, milesImportTemplate, readMiles, readMonth, type MilesTruck } from "@/lib/ifta-mileage-csv";
import { parseCsv } from "@/lib/import-csv";

/**
 * IFTA review Phase 4 (M1): a quarter's miles by state from a file. What a file means (the columns, the trucks, the days, the refusals), worked by hand; and the counting order ELD, then the
 * file, then routed.
 */
const ZONE = "America/Chicago";
const Q = "2026-Q3";
const TRUCKS: MilesTruck[] = [
  { id: "t1", name: "Unit 101", vin: "1XKYD49X0MJ123456" },
  { id: "t2", name: "Unit 102", vin: null },
  { id: "t3", name: "Spare", vin: "1FUJGLDR5CLBP1111" },
  { id: "t4", name: "Spare", vin: null },
  { id: "t5", name: "Old 99", vin: null } // archived on the desk: still found
];
const check = (csv: string) => {
  const table = parseCsv(csv);
  return checkMilesRows(table, autoMilesMap(table[0]!), { trucks: TRUCKS, quarter: Q, zone: ZONE });
};

describe("the columns", () => {
  test("an ELD's IFTA report header is matched on its own; the template reads back clean", () => {
    const map = autoMilesMap(["Unit Number", "VIN", "State", "Total Miles", "Trip Date", "Odometer Start", "Odometer End"]);
    expect(map).toEqual({ truck: 0, vin: 1, jurisdiction: 2, miles: 3, date: 4, month: null, startOdometer: 5, endOdometer: 6 });
    expect(missingMilesFields(map)).toEqual([]);
    const t = parseCsv(milesImportTemplate());
    const c = checkMilesRows(t, autoMilesMap(t[0]!), { trucks: TRUCKS, quarter: Q, zone: ZONE });
    expect(c.problemCount).toBe(0);
    expect(c.rows.map((r) => [r.vehicleId, r.jurisdiction, r.miles, r.span?.kind ?? null])).toEqual([
      ["t1", "TX", "642.5", "day"],
      ["t1", "OK", "318.0", "day"],
      ["t2", "AR", "1204.0", null]
    ]);
  });

  test("a truck or a VIN is needed, with the jurisdiction and the miles; a column is used once", () => {
    expect(missingMilesFields(autoMilesMap(["State", "Miles"])).map((m) => m.label)).toEqual(["Truck or VIN"]);
    expect(missingMilesFields(autoMilesMap(["VIN", "Miles"])).map((m) => m.label)).toEqual(["Jurisdiction"]);
    expect(cleanMilesMap({ truck: 0, vin: 0, jurisdiction: 9, miles: 1.5 }, 3)).toMatchObject({ truck: 0, vin: null, jurisdiction: null, miles: null });
  });
});

describe("the rows", () => {
  test("blank, total and footer lines are skipped and counted, never refused", () => {
    const c = check("Truck,State,Miles\nUnit 101,TX,100\n,,\nTotal,,100\nGrand total,,100\n,,\nUnit 102,OK,5");
    expect(c.problemCount).toBe(0);
    expect(c.total).toBe(2);
    expect(c.skipped).toBe(2); // the all-blank rows are not rows at all
    expect(c.summary).toMatchObject({ trucks: 2, jurisdictions: 2, miles: "105.0", undated: 2, dated: 0 });
  });

  test("a truck is found by VIN first, then by its one name; an archived truck is found; two of one name need the VIN", () => {
    const c = check("Truck,VIN,State,Miles\nSomething else,1XKYD49X0MJ123456,TX,1\nOld 99,,TX,2\nSpare,,TX,3\nSpare,1FUJ GLDR5CLBP1111,TX,4\nNobody,,TX,5\n,,TX,6\n,NOPE,TX,7");
    expect(c.rows.map((r) => [r.line, r.vehicleId])).toEqual([
      [2, "t1"],
      [3, "t5"],
      [5, "t3"]
    ]);
    expect(c.problems.map((p) => [p.line, p.errors[0]])).toEqual([
      [4, '2 trucks are named "Spare": give the VIN to say which.'],
      [6, 'No truck named "Nobody" on the desk.'],
      [7, "No truck: give the truck's name or its VIN."],
      [8, "No truck has the VIN NOPE."]
    ]);
  });

  test("a jurisdiction is a code or a name, US or Canadian; Canadian miles are summed apart; anything else is a problem", () => {
    const c = check("Truck,State,Miles\nUnit 101,Texas,10\nUnit 101,on,20\nUnit 101,DC,1\nUnit 101,ZZ,4\nUnit 101,,5");
    expect(c.rows.map((r) => r.jurisdiction)).toEqual(["TX", "ON", "DC"]);
    expect(c.summary).toMatchObject({ miles: "11.0", canadaMiles: "20.0", jurisdictions: 3 });
    expect(c.problems.map((p) => p.errors[0])).toEqual(['"ZZ" is not a US state, DC, or a Canadian province or territory.', "No jurisdiction."]);
  });

  test("miles are exact, kept to a tenth half up; not negative, not past 100,000, and a number", () => {
    expect(readMiles("1,204.55")!.toString()).toBe("1204.55");
    expect(readMiles("")).toBeNull();
    expect(readMiles("12 mi")).toBe("bad");
    const c = check("Truck,State,Miles\nUnit 101,TX,0.05\nUnit 101,OK,0.04\nUnit 101,AR,\"1,204.25\"\nUnit 101,TN,-1\nUnit 101,GA,100000.1\nUnit 101,AL,lots");
    expect(c.rows.map((r) => r.miles)).toEqual(["0.1", "0.0", "1204.3"]);
    expect(c.problems.map((p) => p.errors[0])).toEqual(["Miles cannot be below zero.", "100000.1 miles in one row is past 100,000: a typo?", '"lots" is not a number of miles.']);
  });

  test("a day or a month is read in the fleet's calendar and must be in the quarter; a row with neither is a quarter total", () => {
    expect(readMonth("Aug 2026")).toEqual([2026, 7]);
    expect(readMonth("Sept 2026")).toEqual([2026, 8]);
    expect(readMonth("08/2026")).toEqual([2026, 7]);
    expect(readMonth("2026-13")).toBe("bad");
    const c = check("Truck,State,Miles,Date,Month\nUnit 101,TX,1,2026-07-01,\nUnit 101,TX,2,,September 2026\nUnit 101,TX,3,,\nUnit 101,TX,4,2026-10-01,\nUnit 101,TX,5,,2026-06\nUnit 101,TX,6,soon,");
    expect(c.rows.map((r) => [r.miles, r.span?.kind ?? null, r.span?.from.toISOString() ?? null, r.span?.to.toISOString() ?? null])).toEqual([
      // Central: midnight is 05:00Z in summer.
      ["1.0", "day", "2026-07-01T05:00:00.000Z", "2026-07-02T05:00:00.000Z"],
      ["2.0", "month", "2026-09-01T05:00:00.000Z", "2026-10-01T05:00:00.000Z"],
      ["3.0", null, null, null]
    ]);
    expect(c.summary).toMatchObject({ dated: 2, undated: 1 });
    expect(c.problems.map((p) => p.errors[0])).toEqual(["2026-10-01 is not in 2026-Q3.", "2026-06 is not in 2026-Q3.", '"soon" is not a date (2026-08-03 or 8/3/2026).']);
  });

  test("odometers are both or neither, the end at or past the start", () => {
    const c = check("Truck,State,Miles,Start odometer,End odometer\nUnit 101,TX,10,100,110.04\nUnit 101,TX,1,100,\nUnit 101,TX,1,200,199\nUnit 101,TX,1,x,5");
    expect(c.rows.map((r) => [r.startOdometer, r.endOdometer])).toEqual([["100.0", "110.0"]]);
    expect(c.problems.map((p) => p.errors[0])).toEqual(["Give both odometers or neither.", "The end odometer is before the start.", '"x" is not an odometer reading.']);
  });

  test("an exact repeat is kept and said; a kilometres column refuses the file", () => {
    const c = check("Truck,State,Miles,Date\nUnit 101,TX,10,2026-07-01\nUnit 101,TX,10,2026-07-01\nUnit 101,TX,10,2026-07-02");
    expect(c.rows).toHaveLength(3);
    expect(c.repeats).toEqual([3]);
    // A kilometres column is not matched on its own; matched by hand, the file is refused.
    const t = parseCsv("Truck,State,Distance (km)\nUnit 101,TX,10");
    expect(autoMilesMap(t[0]!).miles).toBeNull();
    const km = checkMilesRows(t, cleanMilesMap({ truck: 0, jurisdiction: 1, miles: 2 }, 3), { trucks: TRUCKS, quarter: Q, zone: ZONE });
    expect(km.kilometres).toBe(true);
    expect(km.rows).toEqual([]);
  });
});

describe("the counting order", () => {
  const t1 = new Date("2026-10-01T00:00:00Z");
  const t2 = new Date("2026-10-02T00:00:00Z");
  test("ELD, then a miles file, then routed, per truck, whichever came last", () => {
    const chosen = countedSource([
      { vehicleId: "a", method: "import", source: "csv", syncedAt: t2 },
      { vehicleId: "a", method: "eld", source: "motive", syncedAt: t1 },
      { vehicleId: "b", method: "routed", source: "promiles", syncedAt: t2 },
      { vehicleId: "b", method: "import", source: "csv", syncedAt: t1 },
      { vehicleId: "c", method: "routed", source: "promiles", syncedAt: t1 }
    ]);
    expect([...chosen].sort()).toEqual([
      ["a", { method: "eld", source: "motive" }],
      ["b", { method: "import", source: "csv" }],
      ["c", { method: "routed", source: "promiles" }]
    ]);
    const rows = [
      { vehicleId: "a", method: "import", source: "csv", miles: 1 },
      { vehicleId: "a", method: "eld", source: "motive", miles: 2 },
      { vehicleId: "b", method: "import", source: "csv", miles: 3 },
      { vehicleId: "b", method: "routed", source: "promiles", miles: 4 },
      { vehicleId: "c", method: "routed", source: "promiles", miles: 5 }
    ];
    expect(countedRows(rows, chosen).map((r) => r.miles)).toEqual([2, 3, 5]);
  });

  test("how each method reads, and that a file's miles are not split", () => {
    expect(["eld", "import", "routed", null].map(methodLabel)).toEqual(["ELD", "Miles file", "Routed", "No miles"]);
    expect(["eld", "import", "routed"].map(methodSplits)).toEqual([true, false, true]);
  });
});
