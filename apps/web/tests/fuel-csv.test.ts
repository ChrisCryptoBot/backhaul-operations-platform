import { describe, expect, it } from "vitest";
import { autoFuelMap, checkFuelRows, cleanFuelMap, fuelImportTemplate, missingFuelFields, readFuelNumber, type FuelCheckContext } from "@/lib/fuel-csv";
import { parseCsv } from "@/lib/import-csv";

const NOW = Date.parse("2026-11-12T18:00:00Z");
const ctx = (over: Partial<FuelCheckContext> = {}): FuelCheckContext => ({
  truckByName: new Map([["unit 101", "t101"], ["unit 102", "t102"]]),
  truckByCard: new Map([["wex-9", "t102"]]),
  existing: new Set(),
  zone: "America/Chicago",
  nowMs: NOW,
  ...over
});
const run = (csv: string, over: Partial<FuelCheckContext> = {}) => {
  const table = parseCsv(csv);
  return checkFuelRows(table, autoFuelMap(table[0]!), ctx(over));
};

describe("fuel CSV import: reading a file (Wave 5 step 2)", () => {
  it("matches a card company's headers, and names what is still needed", () => {
    const map = autoFuelMap(["Transaction Date", "Unit", "Merchant Name", "Merchant State", "Product Description", "Qty", "PPU", "Net Amount", "Transaction ID"]);
    expect(map).toMatchObject({ date: 0, truck: 1, merchant: 2, state: 3, product: 4, gallons: 5, pricePerGallon: 6, amount: 7, transactionId: 8 });
    expect(missingFuelFields(autoFuelMap(["Unit", "Qty"])).map((m) => m.key)).toEqual(["date", "amount"]);
    // A column picked twice keeps the first field only.
    expect(cleanFuelMap({ date: 0, amount: 0, gallons: 9 }, 3)).toMatchObject({ date: 0, amount: null, gallons: null });
    // The template's own header reads back with nothing missing.
    expect(missingFuelFields(autoFuelMap(parseCsv(fuelImportTemplate())[0]!))).toEqual([]);
  });

  it("normalizes state, product, status and tax exactly as a card company's purchases are", () => {
    const c = run(
      [
        "Date,Time,Truck,Where,State,Product,Gallons,Price,Discount per gallon,Charged,Status,Bulk",
        "2026-11-03,2:05 PM,Unit 101,Pilot Flying J,Texas,ULSD,100,3.90,0.25,365.00,POSTED,",
        "2026-11-03,,unit 101,\"Love's, Little Rock, AR\",,Reefer,30,3.90,0.25,109.50,,",
        "2026-11-04,,Unit 102,Yard tank,OK,Diesel,80,3.10,,248.00,,yes",
        "2026-11-05,,Unit 101,Pilot,TX,DEF,5,4.00,,20.00,PENDING,",
        "2026-11-05,,Unit 101,Pilot,TX,Diesel,90,3.90,,351.00,Declined,"
      ].join("\n")
    );
    expect(c.problemCount).toBe(0);
    const [a, b, bulk, def, dec] = c.good.map((g) => g.item);
    expect(a).toMatchObject({ state: "TX", product: "road_diesel", status: "settled", taxPaid: true, truckId: "t101", gallons: 100, discount: 25, amount: 365, location: "Pilot Flying J, TX" });
    expect(a!.purchasedAt!.toISOString()).toBe("2026-11-03T20:05:00.000Z"); // 2:05 PM Central
    expect(b).toMatchObject({ state: "AR", city: "Little Rock", product: "reefer_diesel", location: "Love's, Little Rock, AR", purchasedAt: null });
    expect(bulk).toMatchObject({ taxPaid: false, product: "road_diesel", truckId: "t102" });
    expect(def).toMatchObject({ product: "def", status: "pending" });
    expect(dec).toMatchObject({ status: "declined" });
    // Only settled purchases are in the summary's totals; gallons are kept by product.
    expect(c.summary).toMatchObject({ purchases: 3, notCounted: 2, charged: 722.5, states: 3, first: "2026-11-03", last: "2026-11-05" });
    expect(c.summary.gallons).toEqual({ road_diesel: 180, reefer_diesel: 30 });
  });

  it("finds the truck by its card account when the file has no truck, and counts what it could not tie", () => {
    const c = run(["Date,Card,Unit,State,Product,Charged", "2026-11-03,WEX-9,,TX,Diesel,100", "2026-11-03,NOPE,Unit 999,,,50"].join("\n"));
    expect(c.good[0]!.item.truckId).toBe("t102");
    expect(c.good[1]!.item).toMatchObject({ truckId: null, state: null, product: "unknown" });
    expect(c.warnings).toEqual({ noTruck: 1, noState: 1, noProduct: 1 });
  });

  it("a purchase is kept once: by the file's transaction id, else by the row itself; earlier imports are named so a moved status can be taken", () => {
    const csv = ["Transaction ID,Date,Truck,State,Product,Gallons,Charged,Status", "T-1,2026-11-03,Unit 101,TX,Diesel,100,365,Pending", "T-1,2026-11-03,Unit 101,TX,Diesel,100,365,Posted", "T-2,2026-11-03,Unit 101,TX,Diesel,50,180,"].join("\n");
    const first = run(csv);
    expect(first.good.map((g) => g.item.externalId)).toEqual(["txn:T-1", "txn:T-2"]);
    expect(first.duplicates).toBe(1);
    const again = run(csv, { existing: new Set(["txn:T-1"]) });
    expect(again.good.map((g) => g.item.externalId)).toEqual(["txn:T-2"]);
    // Each carries the row as the file has it now, so a purchase that settled takes the settled figures (Fuel review 1.2).
    expect(again.again).toMatchObject([{ externalId: "txn:T-1", status: "pending", draft: { externalId: "txn:T-1", status: "pending" } }]);
    expect(again.again).toHaveLength(1);

    const noId = ["Date,Truck,State,Product,Gallons,Charged", "2026-11-03,Unit 101,TX,Diesel,100,365", "2026-11-03,UNIT 101,tx,diesel,100.000,365.00", "2026-11-03,Unit 101,TX,Diesel,100,366"].join("\n");
    const rows = run(noId);
    expect(rows.good).toHaveLength(2); // the second line is the first one again, written differently
    expect(rows.duplicates).toBe(1);
    expect(rows.good[0]!.item.externalId).toBe("row:unit 101|2026-11-03||100.000|365.00|TX|road_diesel");
  });

  it("leaves out a row it cannot read, saying why, and reads the rest", () => {
    const c = run(
      [
        "Date,Truck,Gallons,Charged,Tax paid",
        ",Unit 101,10,10",
        "13/45/2026,Unit 101,10,10",
        "2026-11-03,Unit 101,ten,10",
        "2026-11-03,Unit 101,10,-10",
        "2026-11-03,Unit 101,99999,10",
        "2030-01-01,Unit 101,10,10",
        "2026-11-03,Unit 101,10,",
        "2026-11-03,Unit 101,10,10,maybe",
        "11/3/2026,Unit 101,10,10"
      ].join("\n")
    );
    expect(c.problems.map((p) => [p.line, p.errors[0]])).toEqual([
      [2, "Date is empty."],
      [3, "Date is not a date (use 2026-11-03 or 11/3/2026)."],
      [4, "Gallons is not a number."],
      [5, "Charged is negative. A reversed purchase is its own row with the status Reversed, not a negative one."],
      [6, "Gallons is more than 2,000, which is a typo, not a purchase."],
      [7, "Date is in the future."],
      [8, "Charged is empty."],
      [9, "Tax paid is not yes or no."]
    ]);
    expect(c.good.map((g) => g.item.on)).toEqual(["2026-11-03"]);
  });

  it("a date with its time in one cell is read on the fleet's clock, or as given with an offset", () => {
    const c = run(["Date,Truck,Charged", "2026-11-03 06:30,Unit 101,10", "\"11/4/2026, 7:15 PM\",Unit 101,11", "2026-11-05T10:00:00Z,Unit 101,12"].join("\n"));
    expect(c.problemCount).toBe(0);
    expect(c.good.map((g) => [g.item.on, g.item.purchasedAt?.toISOString()])).toEqual([
      ["2026-11-03", "2026-11-03T12:30:00.000Z"],
      ["2026-11-04", "2026-11-05T01:15:00.000Z"],
      ["2026-11-05", "2026-11-05T10:00:00.000Z"]
    ]);
  });
});

describe("fuel CSV import: a person limited to some terminals (Fuel review 1.1)", () => {
  const FILE = ["Date,Unit,Card,State,Gallons,Amount", "2026-11-10,Unit 101,,TX,50,190", "2026-11-10,Unit 202,,TX,50,190", "2026-11-10,,HOU-7,TX,50,190", "2026-11-10,,,TX,50,190", "2026-11-10,Unit 999,,TX,50,190"].join("\n");

  it("makes another terminal's truck, and a row with no truck of theirs, a problem", () => {
    const out = run(FILE, { elsewhere: { names: new Set(["unit 202"]), cards: new Set(["hou-7"]) }, needTruck: true });
    expect(out.good.map((g) => g.item.truckId)).toEqual(["t101"]);
    expect(out.problems.map((p) => [p.line, p.errors[0]])).toEqual([
      [3, "Truck Unit 202 is not in your terminals."],
      [4, "Card HOU-7 is not in your terminals."],
      [5, "No truck in your terminals matches this row (by name or card account). Someone who covers every terminal can import it."],
      [6, "No truck in your terminals matches this row (by name or card account). Someone who covers every terminal can import it."]
    ]);
    expect(out.warnings.noTruck).toBe(0);
  });

  it("leaves someone not limited as before: a row with no truck is kept and counted", () => {
    const out = run(FILE);
    expect(out.good).toHaveLength(5);
    expect(out.warnings.noTruck).toBe(4);
  });
});

describe("fuel CSV import: numbers read strictly (Fuel review 1.5)", () => {
  it("takes a dollar sign and thousands commas, and refuses what is not a number", () => {
    expect(readFuelNumber("$1,234.50", 4)).toBe(1234.5);
    expect(readFuelNumber("3.8999", 4)).toBe(3.8999);
    expect(readFuelNumber("112.4321")).toBe(112.4321);
    for (const bad of ["3.8-0", "1e3", "0x10", "12 gal", "Infinity", "1.2.3", "$-12"]) expect(readFuelNumber(bad, 4), bad).toBe("bad");
    // More than 4 places on money or a price is a typo, as before; gallons are not capped.
    expect(readFuelNumber("3.89991", 4)).toBe("bad");
    expect(readFuelNumber("", 4)).toBeNull();
  });

  it("reads a negative, either way it is written, so the row can say it is negative", () => {
    expect(readFuelNumber("(12.00)", 4)).toBe(-12);
    expect(readFuelNumber("-12.00", 4)).toBe(-12);
    expect(readFuelNumber("($1,200.00)", 4)).toBe(-1200);
  });

  it("makes the review file's bad price a problem row instead of $3.80", () => {
    const out = run(["Date,Unit,State,Gallons,PPU,Amount", "2026-11-10,Unit 101,TX,105,3.8-0,378.00", "2026-11-10,Unit 101,TX,abc,3.80,400.00", "2026-11-10,Unit 101,TX,50,3.80,(190.00)"].join("\n"));
    expect(out.good).toHaveLength(0);
    expect(out.problems.map((p) => p.errors)).toEqual([["Price a gallon is not a number."], ["Gallons is not a number."], ["Charged is negative. A reversed purchase is its own row with the status Reversed, not a negative one."]]);
  });
});

describe("fuel CSV import: a purchase bought in Canada (Fuel review 2.1)", () => {
  it("is kept, but counted apart from the US totals", () => {
    const out = run(["Date,Unit,Where,State,Gallons,PPU,Amount", "2026-11-10,Unit 101,Pilot,TX,100,3.80,380.00", "2026-11-10,Unit 101,Petro-Canada,ON,400,1.65,660.00", "2026-11-11,Unit 101,Esso,Ontario,10,1.70,17.00"].join("\n"));
    expect(out.good).toHaveLength(3);
    expect(out.summary).toMatchObject({ purchases: 1, charged: 380, states: 1, canada: { purchases: 2, charged: 677 } });
    // Its 400 (litres) are not in the gallons either; the file names no product, so the US fill is "not said".
    expect(out.summary.gallons).toEqual({ unknown: 100 });
  });
});
