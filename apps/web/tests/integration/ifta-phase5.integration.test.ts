import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import { parseCsv } from "@/lib/import-csv";
import { flagContextStart, readFlags } from "@/server/partners/fuel-flags";
import { clearIftaRates, commitIftaRates } from "@/server/partners/ifta-rates";
import { iftaMonthly, iftaReturn, returnFlags } from "@/server/partners/ifta-return";
import { quarterBounds } from "@/server/partners/ifta-mileage";
import { buildExport } from "@/server/tl/exports";

/**
 * IFTA review Phase 5: a big fleet's fuel flags read from the quarter's own purchases (M3, count first), the values a rate file replaced kept in the audit log (MINOR 5), and the monthly
 * per-vehicle summary (MINOR 6). A small row limit stands in for Fuel's 30,000 (the scale timing is tests/perf/ifta-flags.perf.test.ts).
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/ifta-phase5.integration.test.ts
 */
const W = "ip5-w";
vi.mock("@/server/tl/workspace", async (orig) => ({ ...(await orig<typeof import("@/server/tl/workspace")>()), currentWorkspaceId: () => W }));

const run = process.env.RUN_DB_INTEGRATION === "true";
const NOW = new Date("2026-11-13T15:00:00Z");
const Q = "2026-Q3";
const TZ = "America/Chicago";

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

let truckA = "";
let truckB = "";
let seq = 0;
const fill = (vehicleId: string, state: string, gallons: number, bought: string, posted: string, over: Record<string, unknown> = {}) =>
  prisma.fuelTransaction.create({
    data: { workspaceId: W, provider: "wex", externalId: `p5-${++seq}`, vehicleId, purchaseState: state, location: `Stop ${seq}`, product: "road_diesel", status: "settled", taxPaid: true, gallons, pricePerGallon: 3.5, amount: gallons * 3.5, purchasedAt: new Date(bought), postedAt: new Date(posted), ...over }
  });
const piece = (vehicleId: string, method: string, source: string, jurisdiction: string, miles: number, n: number, started: string | null) => ({
  workspaceId: W,
  vehicleId,
  quarter: Q,
  jurisdiction,
  source,
  method,
  externalId: `${method}-${n}`,
  loaded: false,
  startOdometer: method === "eld" ? 1000 * n : null,
  endOdometer: method === "eld" ? 1000 * n + miles : null,
  miles,
  startedAt: started ? new Date(started) : null,
  endedAt: started ? new Date(new Date(started).getTime() + 3_600_000) : null,
  syncBatchId: "b",
  syncedAt: NOW
});
const audit = (action: string) => prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action }, orderBy: { createdAt: "desc" } });

describe.skipIf(!run)("IFTA Phase 5: scale and polish", () => {
  let late = "";
  let twin = "";
  let newer: string[] = [];

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: W, plan: "enterprise", timezone: TZ } });
    truckA = (await prisma.vehicle.create({ data: { workspaceId: W, name: "Unit 701", tankCapacityGallons: 300 } })).id;
    truckB = (await prisma.vehicle.create({ data: { workspaceId: W, name: "Unit 702", tankCapacityGallons: 300 } })).id;
    // Q3: a fill bought Sep 30 that posted Oct 3, and its twin ten minutes earlier (posted the same day): a possible duplicate across the quarter's end.
    twin = (await fill(truckA, "TX", 50, "2026-09-30T20:00:00Z", "2026-09-30T22:00:00Z")).id;
    late = (await fill(truckA, "TX", 50, "2026-09-30T20:10:00Z", "2026-10-03T12:00:00Z")).id;
    await fill(truckA, "TX", 100, "2026-07-15T15:00:00Z", "2026-07-15T18:00:00Z");
    await fill(truckA, "TX", 60, "2026-08-03T15:00:00Z", "2026-08-03T18:00:00Z", { taxPaid: false });
    await fill(truckA, "ON", 40, "2026-08-04T15:00:00Z", "2026-08-04T18:00:00Z");
    await fill(truckA, "TX", 25, "2026-08-05T15:00:00Z", "2026-08-05T18:00:00Z", { product: "reefer_diesel" });
    await fill(truckB, "AR", 80, "2026-09-06T15:00:00Z", "2026-09-06T18:00:00Z");
    // Q4, posted well after the quarter: Fuel's context holds them, the quarter's own reading never does.
    newer = [];
    for (let i = 0; i < 6; i++) newer.push((await fill(truckB, "OK", 70 + i, `2026-11-0${i + 1}T15:00:00Z`, `2026-11-0${i + 1}T18:00:00Z`)).id);
  });
  afterAll(wipe);

  test("M3: within Fuel's limit the return reads Fuel's own flags; past it, the quarter's own purchases, late postings included, nothing newer", async () => {
    const { from } = quarterBounds(Q, TZ)!;
    const quarterFuel = await prisma.fuelTransaction.findMany({ where: { workspaceId: W, purchasedAt: { gte: from, lt: quarterBounds(Q, TZ)!.to } }, select: { id: true, postedAt: true } });
    expect(quarterFuel.map((f) => f.id)).toContain(late);

    // Within the limit: exactly Fuel's reading.
    const fuelOwn = await readFlags(flagContextStart(from, NOW), W);
    const small = await returnFlags(from, NOW, quarterFuel, W);
    expect(small.window).toBe("fuel");
    expect([...small.flags.byId.keys()].sort()).toEqual([...fuelOwn.byId.keys()].sort());
    expect(small.flags.rows.map((r) => r.id)).toEqual(expect.arrayContaining(newer));
    const r = await iftaReturn(Q, NOW, W);
    if (!r.ok) throw new Error(r.error);
    expect(r.flagWindow).toBe("fuel");

    // Past it (a limit of 5 stands in for 30,000; the context holds 13): the quarter's own window, from the first posting to the day after the last.
    const big = await returnFlags(from, NOW, quarterFuel, W, 5);
    expect(big.window).toBe("quarter");
    expect(big.flags.partial).toBe(false);
    const read = big.flags.rows.map((x) => x.id);
    expect(read).toContain(late);
    expect(read.some((id) => newer.includes(id))).toBe(false);
    // The duplicate across the quarter's end is still seen, on both purchases.
    expect(big.flags.byId.get(late)?.open.map((f) => f.code)).toContain("duplicate");
    expect(big.flags.byId.get(twin)?.open.map((f) => f.code)).toContain("duplicate");
    // A bounded reading of Fuel's own: `to` is exclusive.
    const bounded = await readFlags(new Date("2026-09-30T00:00:00Z"), W, 100, new Date("2026-10-03T12:00:00Z"));
    expect(bounded.rows.map((x) => x.id)).toEqual([twin]);
  });

  test("MINOR 5: a rate file's audit keeps the values it replaced, jurisdiction by jurisdiction; clearing keeps what was cleared", async () => {
    expect(await commitIftaRates("Jurisdiction,Diesel,Surcharge\nTexas,0.20,\nOklahoma,0.19,\nArkansas,0.285,", null, Q, "final", "a.csv", NOW, W)).toMatchObject({ ok: true });
    const first = await audit("ifta_rates_imported");
    expect(first.before).toBeNull();
    expect(first.after).toMatchObject({ AR: "0.2850, final", OK: "0.1900, final", TX: "0.2000, final", "Unchanged rates": "0" });

    expect(await commitIftaRates("Jurisdiction,Diesel,Surcharge\nTexas,0.21,0.01\nArkansas,0.285,\nNew Mexico,0.21,", null, Q, "provisional", "b.csv", NOW, W)).toMatchObject({ ok: true });
    const second = await audit("ifta_rates_imported");
    expect(second.before).toMatchObject({ Rates: "3", NM: "none", OK: "0.1900, final", TX: "0.2000, final" });
    expect(second.after).toMatchObject({ NM: "0.2100, provisional", OK: "none", TX: "0.2100 + 0.0100 surcharge, provisional", AR: "0.2850, provisional", "Unchanged rates": "0" });

    // The same file again: nothing changed, nothing listed.
    expect(await commitIftaRates("Jurisdiction,Diesel,Surcharge\nTexas,0.21,0.01\nArkansas,0.285,\nNew Mexico,0.21,", null, Q, "provisional", "b.csv", NOW, W)).toMatchObject({ ok: true });
    const same = await audit("ifta_rates_imported");
    expect(Object.keys(same.after as object).filter((k) => /^[A-Z]{2}$/.test(k))).toEqual([]);
    expect(same.after).toMatchObject({ "Unchanged rates": "3" });

    expect(await clearIftaRates(Q, NOW, W)).toEqual({ ok: true, removed: 3 });
    const cleared = await audit("ifta_rates_cleared");
    expect(cleared.before).toMatchObject({ AR: "0.2850, provisional", NM: "0.2100, provisional", TX: "0.2100 + 0.0100 surcharge, provisional" });
    expect(cleared.after).toEqual({ Rates: "0" });
  });

  test("MINOR 6: the monthly summary is each truck's counted miles by the month a piece started, and its road diesel by the month bought, closed by an ALL line", async () => {
    await prisma.iftaMileage.createMany({
      data: [
        // A: ELD. The TX piece starts at 23:00 on Jul 31 in Chicago (04:00Z Aug 1): July.
        piece(truckA, "eld", "motive", "TX", 300, 1, "2026-08-01T04:00:00Z"),
        piece(truckA, "eld", "motive", "OK", 200, 2, "2026-08-02T15:00:00Z"),
        piece(truckA, "routed", "promiles", "TX", 999, 3, "2026-08-03T15:00:00Z"), // set aside: A has ELD miles
        // B: a miles file, one row dated, one quarter total.
        piece(truckB, "import", "csv", "AR", 200, 4, "2026-09-05T05:00:00Z"),
        piece(truckB, "import", "csv", "TX", 500, 5, null)
      ]
    });
    const m = await iftaMonthly(Q, {}, W);
    if (!m.ok) throw new Error(m.error);
    const row = (l: (typeof m.lines)[number]) => [l.truck, l.month, l.jurisdiction, l.miles, l.gallons, l.taxPaidGallons, l.method];
    expect(m.lines.map(row)).toEqual([
      ["Unit 701", "2026-07", "TX", "300.0", "100.000", "100.000", "eld"],
      ["Unit 701", "2026-07", "ALL", "300.0", "100.000", "100.000", "eld"],
      ["Unit 701", "2026-08", "OK", "200.0", "0.000", "0.000", "eld"],
      ["Unit 701", "2026-08", "ON", "0.0", "40.000", "40.000", "eld"],
      ["Unit 701", "2026-08", "TX", "0.0", "60.000", "0.000", "eld"],
      ["Unit 701", "2026-08", "ALL", "200.0", "60.000", "0.000", "eld"],
      ["Unit 701", "2026-09", "TX", "0.0", "100.000", "100.000", "eld"],
      ["Unit 701", "2026-09", "ALL", "0.0", "100.000", "100.000", "eld"],
      ["Unit 702", "2026-09", "AR", "200.0", "80.000", "80.000", "import"],
      ["Unit 702", "2026-09", "ALL", "200.0", "80.000", "80.000", "import"],
      ["Unit 702", null, "TX", "500.0", "0.000", "0.000", "import"],
      ["Unit 702", null, "ALL", "500.0", "0.000", "0.000", "import"]
    ]);
    // The return's own miles, every counted mile in some month: no more, no less.
    const r = await iftaReturn(Q, NOW, W);
    if (!r.ok) throw new Error(r.error);
    const all = m.lines.filter((l) => l.jurisdiction === "ALL").reduce((s, l) => s + Number(l.miles), 0);
    expect(all.toFixed(1)).toBe(r.miles);

    const csv = (await buildExport("ifta-monthly", { quarter: Q }, NOW))!;
    expect(csv.filename).toMatch(/^truelane-desk-ifta-monthly-2026-Q3-/);
    const table = parseCsv(csv.csv.replace(/^﻿/, "")).filter((x) => x.some((c) => c !== ""));
    expect(table[0]).toEqual(["Quarter", "Truck", "Month", "Jurisdiction", "Miles", "Road diesel gallons", "Tax-paid gallons", "Miles from", "Note"]);
    expect(table.find((x) => x[1] === "Unit 702" && x[3] === "TX")).toEqual([Q, "Unit 702", "Quarter total (no trip dates)", "TX", "500", "0", "0", "Miles file", "On the return"]);
    expect(table.find((x) => x[3] === "ON")?.[8]).toBe("Canada: held off the return (fuel as written)");
    expect(table.find((x) => x[3] === "ALL")?.[8]).toBe("Every mile driven; road diesel on the return");
    // One truck: the truck page's button.
    const one = (await buildExport("ifta-monthly", { quarter: Q, truck: truckB }, NOW))!;
    expect(one.filename).toMatch(/ifta-monthly-2026-Q3-Unit-702-/);
    expect(parseCsv(one.csv.replace(/^﻿/, "")).filter((x) => x[1] === "Unit 701")).toEqual([]);
    expect(await buildExport("ifta-monthly", { quarter: "2026-Q9" }, NOW)).toBeNull();
  });
});
