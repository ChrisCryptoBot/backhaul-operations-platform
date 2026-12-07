import { describe, expect, test } from "vitest";
import { Prisma } from "@prisma/client";
import { canadaBlockerText, IFTA_ROUNDING, iftaReturnMath, isOnReturn, isZeroReturn, pieceCounted, pieceWhy, receiptWhy, roundGallons, roundMoney, roundMpg, type ReturnFuel, type ReturnMiles, type ReturnRate } from "@/lib/ifta-return";

/**
 * Wave 5 step 6: a quarter's return worked by hand, then by the code.
 *
 * Miles (each truck's counted rows):
 *   T1: TX 1000, OK 500, AR 300          T2: TX 800, KY 600, IN 400          T3: TX 500, AR 100, KY 300
 *   By state: TX 2300, OK 500, AR 400, KY 900, IN 400. Total 4500.
 * Settled road diesel:
 *   T1 TX 300.4 tax paid · T2 IN 250 tax paid · T2 KY 50.5 tax paid · T3 TX 101 BULK (no tax paid) · T3 MO 20 tax paid (no miles in MO)
 *   All of it into the tanks: 721.9 gallons.  Fleet MPG = 4500 / 721.9 = 6.23355... → 6.23
 * Not counted: reefer 40 (TX), DEF 10 (TX), pending road diesel 80 (TX), declined road diesel 60 (OK), Canadian fill 30 (ON: Canada is held, so it is the canada_activity blocker).
 *
 *   state  miles  taxable = miles/6.23   paid   net    rate    tax                 surcharge
 *   AR      400   64.205 → 64              0     64   .2850    18.24                0
 *   IN      400   64.205 → 64            250   -186   .5500  -102.30 (credit)       0
 *   KY      900  144.462 → 144          50.5→51  93   .2460    22.878 → 22.88    144 × .1020 = 14.688 → 14.69
 *   MO        0     0                     20    -20   .1950    -3.90 (credit)       0
 *   OK      500   80.257 → 80              0     80   .1900    15.20                0
 *   TX     2300  369.181 → 369          300.4→300 69  .2000    13.80                0
 *   Tax -36.08, surcharge 14.69, total -21.39 (a credit).
 */
const miles: ReturnMiles[] = [
  { vehicleId: "T1", jurisdiction: "TX", miles: "1000.0" },
  { vehicleId: "T1", jurisdiction: "OK", miles: "500.0" },
  { vehicleId: "T1", jurisdiction: "AR", miles: "300.0" },
  { vehicleId: "T2", jurisdiction: "TX", miles: "800.0" },
  { vehicleId: "T2", jurisdiction: "KY", miles: "600.0" },
  { vehicleId: "T2", jurisdiction: "IN", miles: "400.0" },
  { vehicleId: "T3", jurisdiction: "TX", miles: "500.0" },
  { vehicleId: "T3", jurisdiction: "AR", miles: "100.0" },
  { vehicleId: "T3", jurisdiction: "KY", miles: "300.0" }
];
const f = (id: string, vehicleId: string | null, state: string | null, gallons: string | null, over: Partial<ReturnFuel> = {}): ReturnFuel => ({ id, vehicleId, state, product: "road_diesel", status: "settled", taxPaid: true, gallons, ...over });
const fuel: ReturnFuel[] = [
  f("p1", "T1", "TX", "300.4"),
  f("p2", "T2", "IN", "250"),
  f("p3", "T2", "KY", "50.5"),
  f("p4", "T3", "TX", "101", { taxPaid: false }),
  f("p5", "T3", "MO", "20"),
  f("x1", "T1", "TX", "40", { product: "reefer_diesel" }),
  f("x2", "T1", "TX", "10", { product: "def" }),
  f("x3", "T2", "TX", "80", { status: "pending" }),
  f("x4", "T2", "OK", "60", { status: "declined" }),
  f("x5", "T1", "ON", "30")
];
const rate = (jurisdiction: string, r: string, surcharge = "0", isSample = false): ReturnRate => ({ jurisdiction, rate: r, surcharge, isSample });
const rates: ReturnRate[] = [rate("TX", "0.2000"), rate("OK", "0.1900"), rate("AR", "0.2850"), rate("KY", "0.2460", "0.1020"), rate("IN", "0.5500"), rate("MO", "0.1950")];
const trucks = [
  { vehicleId: "T1", name: "Unit 1", method: "eld", source: "motive" },
  { vehicleId: "T2", name: "Unit 2", method: "routed", source: "promiles" },
  { vehicleId: "T3", name: "Unit 3", method: "eld", source: "motive" }
];
const noFlags = { count: 0, ids: [] };

describe("the IFTA return, worked by hand", () => {
  test("fleet MPG from all road diesel, taxable and net gallons whole, tax and surcharge to the cent per state, then summed", () => {
    const r = iftaReturnMath({ miles, fuel, rates, trucks, openFlags: noFlags });
    expect(r).toMatchObject({ miles: "4500.0", gallons: "721.900", taxPaidGallons: "620.900", bulkGallons: "101.000", mpg: "6.23" });
    expect(r.lines.map((l) => [l.jurisdiction, l.miles, l.taxableGallons, l.taxPaidGallons, l.netGallons, l.rate, l.surchargeRate, l.tax, l.surcharge, l.total])).toEqual([
      ["AR", "400.0", "64", "0", "64", "0.2850", "0.0000", "18.24", "0.00", "18.24"],
      ["IN", "400.0", "64", "250", "-186", "0.5500", "0.0000", "-102.30", "0.00", "-102.30"],
      ["KY", "900.0", "144", "51", "93", "0.2460", "0.1020", "22.88", "14.69", "37.57"],
      ["MO", "0.0", "0", "20", "-20", "0.1950", "0.0000", "-3.90", "0.00", "-3.90"],
      ["OK", "500.0", "80", "0", "80", "0.1900", "0.0000", "15.20", "0.00", "15.20"],
      ["TX", "2300.0", "369", "300", "69", "0.2000", "0.0000", "13.80", "0.00", "13.80"]
    ]);
    expect(r).toMatchObject({ tax: "-36.08", surcharge: "14.69", total: "-21.39" });
    // The one thing between this and a filed return: the Canadian fill (Canada is held, IFTA review B3).
    expect(r.blockers).toEqual([{ code: "canada_activity", count: 1, items: ["ON"], text: "0.0 mi and 30.0 gal in Canada: the desk does not work out Canadian fuel tax; file this quarter outside the desk." }]);
    expect(r.canada).toEqual({ miles: "0.0", gallons: "30.000", jurisdictions: ["ON"] });
    // Reefer, DEF and the Canadian fill are settled but not counted; pending and declined are not settled.
    expect(r.notes).toEqual({ canadaGallons: "30.000", notFuel: 2, notSettled: 2 });
  });

  test("each truck's audit detail adds up to the fleet", () => {
    const r = iftaReturnMath({ miles, fuel, rates, trucks, openFlags: noFlags });
    expect(r.trucks.map((t) => [t.name, t.method, t.miles, t.gallons, t.bulkGallons, t.mpg, t.purchases])).toEqual([
      ["Unit 1", "eld", "1800.0", "300.400", "0.000", "5.99", 1],
      ["Unit 2", "routed", "1800.0", "300.500", "0.000", "5.99", 2],
      ["Unit 3", "eld", "900.0", "121.000", "101.000", "7.44", 2]
    ]);
    expect(r.trucks[2]!.taxPaidByState).toEqual([{ jurisdiction: "MO", gallons: "20.000" }]);
    expect(r.trucks.reduce((s, t) => s + Number(t.miles), 0)).toBe(4500);
    expect(r.trucks.reduce((s, t) => s + Number(t.gallons) * 1000, 0)).toBe(721_900);
  });

  test("blockers: a missing rate (the tax-paid state with no miles too), sample rates, open flags, fuel with no state, no truck or no product", () => {
    const r = iftaReturnMath({
      miles,
      fuel: [...fuel, f("n1", "T1", null, "12"), f("n2", null, "TX", "15"), f("n3", "T2", "TX", "9", { product: "unknown" })],
      rates: rates.filter((x) => x.jurisdiction !== "MO").map((x) => (x.jurisdiction === "OK" ? { ...x, isSample: true } : x)),
      trucks,
      openFlags: { count: 1, ids: ["p1"] }
    });
    expect(r.blockers.map((b) => [b.code, b.count, b.items])).toEqual([
      ["missing_rate", 1, ["MO"]],
      ["open_flags", 1, ["p1"]],
      ["fuel_no_state", 1, ["n1"]],
      ["fuel_no_truck", 1, ["n2"]],
      ["fuel_unknown_product", 1, ["n3"]],
      ["canada_activity", 1, ["ON"]],
      ["sample_rates", 1, ["OK"]]
    ]);
    // A missing rate leaves that line and the totals blank, never a guessed number.
    expect(r.lines.find((l) => l.jurisdiction === "MO")).toMatchObject({ rate: null, tax: null, total: null });
    expect(r).toMatchObject({ tax: null, surcharge: null, total: null });
    // The fills with no state or no truck are still road diesel in the tanks: in the MPG, not credited where no state is known.
    expect(r.gallons).toBe("748.900");
  });

  test("miles but no road diesel: no MPG, no taxable gallons, a blocker, and nothing divided by zero", () => {
    const r = iftaReturnMath({ miles, fuel: fuel.filter((x) => x.product !== "road_diesel" || x.status !== "settled"), rates, trucks, openFlags: noFlags });
    expect(r.mpg).toBeNull();
    expect(r.lines.every((l) => l.taxableGallons === null && l.tax === null)).toBe(true);
    expect(r.total).toBeNull();
    expect(r.blockers.map((b) => b.code)).toEqual(["no_fuel"]);
  });

  test("fuel but no miles: the credits stand, and it is blocked", () => {
    const r = iftaReturnMath({ miles: [], fuel, rates, trucks, openFlags: noFlags });
    expect(r.mpg).toBeNull();
    expect(r.lines.map((l) => [l.jurisdiction, l.taxableGallons, l.netGallons])).toEqual([
      ["IN", "0", "-250"],
      ["KY", "0", "-51"],
      ["MO", "0", "-20"],
      ["TX", "0", "-300"]
    ]);
    expect(r.blockers.map((b) => b.code)).toEqual(["no_miles", "canada_activity"]);
  });

  test("non-members (AK, HI, DC) count in total miles and MPG, get no line, no rate and no credit; territory fuel stays Canadian (IFTA review B2)", () => {
    // TX 1200 + DC 12 + HI 3 = 1215 mi. Fuel into the tanks: TX 150 + DC 20 = 170 gal (YT 10 is Canadian, aside). MPG 1215 / 170 = 7.147 → 7.15.
    // TX: 1200 / 7.15 = 167.83 → 168 taxable, 150 paid, net 18 × .2000 = 3.60. DC's 20 tax-paid gallons earn no credit and ask for no rate.
    const r = iftaReturnMath({
      miles: [
        { vehicleId: "T9", jurisdiction: "TX", miles: "1200.0" },
        { vehicleId: "T9", jurisdiction: "DC", miles: "12.0" },
        { vehicleId: "T9", jurisdiction: "HI", miles: "3.0" }
      ],
      fuel: [f("d1", "T9", "TX", "150"), f("d2", "T9", "DC", "20"), f("d3", "T9", "YT", "10")],
      rates: [rate("TX", "0.2000")],
      trucks: [{ vehicleId: "T9", name: "Unit 9", method: "routed", source: "promiles" }],
      openFlags: noFlags
    });
    expect(r).toMatchObject({ miles: "1215.0", gallons: "170.000", taxPaidGallons: "150.000", mpg: "7.15", tax: "3.60", surcharge: "0.00", total: "3.60" });
    // The Yukon fill is Canada's: held, so it blocks (its miles would have been non-IFTA miles, not Canada's).
    expect(r.blockers.map((b) => [b.code, b.items])).toEqual([["canada_activity", ["YT"]]]);
    expect(r.lines.map((l) => [l.jurisdiction, l.miles, l.taxableGallons, l.taxPaidGallons, l.netGallons, l.tax])).toEqual([["TX", "1200.0", "168", "150", "18", "3.60"]]);
    expect(r.nonIfta).toEqual({ miles: "15.0", jurisdictions: [{ jurisdiction: "DC", miles: "12.0" }, { jurisdiction: "HI", miles: "3.0" }] });
    expect(r.notes.canadaGallons).toBe("10.000");
    expect(r.trucks[0]).toMatchObject({ miles: "1215.0", gallons: "170.000", taxPaidByState: [{ jurisdiction: "TX", gallons: "150.000" }] });
    expect(r.trucks[0]!.milesByState.map((m) => m.jurisdiction)).toEqual(["DC", "HI", "TX"]);
    // No IFTA miles at all: nothing outside IFTA either.
    expect(iftaReturnMath({ miles, fuel, rates, trucks, openFlags: noFlags }).nonIfta).toEqual({ miles: "0.0", jurisdictions: [] });
  });

  test("Canada is held (IFTA review B3): province miles and Canadian fuel are never on the return, and any of it blocks filing with its own words", () => {
    // TX 1000, ON 300.5, QC 99.5, YT 40 (a territory: non-IFTA miles, not Canada's). US road diesel 200; Canadian 50 (ON) + 25.25 (NT).
    const r = iftaReturnMath({
      miles: [
        { vehicleId: "T7", jurisdiction: "TX", miles: "1000.0" },
        { vehicleId: "T7", jurisdiction: "ON", miles: "300.5" },
        { vehicleId: "T7", jurisdiction: "QC", miles: "99.5" },
        { vehicleId: "T7", jurisdiction: "YT", miles: "40.0" }
      ],
      fuel: [f("c1", "T7", "TX", "200"), f("c2", "T7", "ON", "50"), f("c3", "T7", "NT", "25.25")],
      rates: [rate("TX", "0.2000")],
      trucks: [{ vehicleId: "T7", name: "Unit 7", method: "eld", source: "motive" }],
      openFlags: noFlags
    });
    // Miles on the return: TX and the Yukon's non-IFTA miles; MPG from US fuel only: 1040 / 200 = 5.20.
    expect(r).toMatchObject({ miles: "1040.0", gallons: "200.000", mpg: "5.20" });
    expect(r.lines.map((l) => l.jurisdiction)).toEqual(["TX"]);
    expect(r.nonIfta.jurisdictions).toEqual([{ jurisdiction: "YT", miles: "40.0" }]);
    expect(r.canada).toEqual({ miles: "400.0", gallons: "75.250", jurisdictions: ["NT", "ON", "QC"] });
    expect(r.blockers).toEqual([{ code: "canada_activity", count: 3, items: ["NT", "ON", "QC"], text: "400.0 mi and 75.3 gal in Canada: the desk does not work out Canadian fuel tax; file this quarter outside the desk." }]);
    expect(canadaBlockerText(new Prisma.Decimal("12345.67"), new Prisma.Decimal("1500"))).toMatch(/^12,345\.7 mi and 1,500\.0 gal in Canada: /);

    // Territory miles alone do not block: they are non-IFTA miles, counted in MPG (IFTA review B2).
    const yukonOnly = iftaReturnMath({ miles: [{ vehicleId: "T7", jurisdiction: "TX", miles: "500.0" }, { vehicleId: "T7", jurisdiction: "YT", miles: "40.0" }], fuel: [f("u1", "T7", "TX", "90")], rates: [rate("TX", "0.2000")], trucks: [], openFlags: noFlags });
    expect(yukonOnly.blockers).toEqual([]);
    expect(yukonOnly.canada).toEqual({ miles: "0.0", gallons: "0.000", jurisdictions: [] });

    // How a piece and a receipt read on the truck page and in the Audit CSV.
    expect(["TX", "AK", "YT", "ON"].map((j) => [j, pieceCounted(j), pieceWhy(j)])).toEqual([
      ["TX", true, "On the return"],
      ["AK", true, "Non-IFTA miles (MPG only)"],
      ["YT", true, "Non-IFTA miles (MPG only)"],
      ["ON", false, "No, Canada (held)"]
    ]);
    const on = f("c2", "T7", "ON", "50");
    expect(isOnReturn(on)).toBe(false);
    expect(receiptWhy({ ...on, counted: isOnReturn(on) })).toBe("No, bought in Canada");
    const tx = f("c1", "T7", "TX", "200");
    expect(receiptWhy({ ...tx, counted: isOnReturn(tx) })).toBe("Yes, credited");
    // A Canadian reefer fill is still "not IFTA fuel", not "bought in Canada".
    const reefer = f("c4", "T7", "ON", "20", { product: "reefer_diesel" });
    expect(receiptWhy({ ...reefer, counted: isOnReturn(reefer) })).toBe("No, reefer diesel");
  });

  test("a zero return (IFTA review MINOR 2): no miles, no road diesel, no line, and no Canada either", () => {
    const none = iftaReturnMath({ miles: [], fuel: [f("z1", "T1", "TX", "40", { product: "reefer_diesel" })], rates: [], trucks, openFlags: noFlags });
    expect(none).toMatchObject({ miles: "0.0", gallons: "0.000", lines: [], blockers: [], tax: "0.00", surcharge: "0.00", total: "0.00" });
    expect(isZeroReturn(none)).toBe(true);
    // Canadian activity alone is not a zero return: it is held and blocks.
    const canadaOnly = iftaReturnMath({ miles: [{ vehicleId: "T1", jurisdiction: "ON", miles: "120.0" }], fuel: [], rates: [], trucks, openFlags: noFlags });
    expect(canadaOnly.lines).toEqual([]);
    expect(isZeroReturn(canadaOnly)).toBe(false);
    expect(canadaOnly.blockers.map((b) => b.code)).toEqual(["canada_activity"]);
    // Non-IFTA miles alone are miles: not a zero return.
    expect(isZeroReturn(iftaReturnMath({ miles: [{ vehicleId: "T1", jurisdiction: "AK", miles: "10.0" }], fuel: [], rates: [], trucks, openFlags: noFlags }))).toBe(false);
  });

  test("the rounding is one rule: half up, MPG to 2 places, gallons whole, money to the cent", () => {
    expect(IFTA_ROUNDING).toMatchObject({ mpgPlaces: 2, gallonPlaces: 0, moneyPlaces: 2 });
    expect(roundMpg("6.235").toFixed(2)).toBe("6.24");
    expect(roundGallons("50.5").toFixed(0)).toBe("51");
    expect(roundGallons("-185.5").toFixed(0)).toBe("-186");
    expect(roundMoney("22.875").toFixed(2)).toBe("22.88");
    // No float drift: 0.1 + 0.2 stays 0.3.
    expect(iftaReturnMath({ miles: [{ vehicleId: "T", jurisdiction: "TX", miles: "0.1" }, { vehicleId: "T", jurisdiction: "TX", miles: "0.2" }], fuel: [], rates, trucks: [], openFlags: noFlags }).miles).toBe("0.3");
  });
});
