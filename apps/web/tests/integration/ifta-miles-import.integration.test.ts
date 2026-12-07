import { randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import { calculateIfta } from "@/server/partners/ifta";
import { fileIftaReturn } from "@/server/partners/ifta-filing";
import { iftaQuarterMiles } from "@/server/partners/ifta-mileage";
import { clearMilesImport, commitMilesImport, previewMilesImport } from "@/server/partners/ifta-mileage-import";
import { iftaReturn } from "@/server/partners/ifta-return";
import { saveKeysAndConnect } from "@/server/partners/setup";

/**
 * IFTA review Phase 4 (M1): a quarter's miles by state from a file. Preview, import, replace, clear; a file with any bad row refused whole; a filed quarter refused; counted ELD first, then the
 * file, then routed, on the read and on the write (routing leaves an imported truck alone); imported miles not split into loaded and empty. Network closed.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/ifta-miles-import.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "imimp-w";
const FILED = "imimp-filed";
const ENV_KEYS = ["DESK_CREDENTIAL_KEY", "DESK_AUTH", "DESK_PARTNER_SANDBOX", "MOTIVE_API_KEY", "MOTIVE_WEBHOOK_SECRET", "PROMILES_API_KEY", "PROMILES_WEBHOOK_SECRET"];
const saved: Record<string, string | undefined> = {};
const NOW = new Date("2026-11-13T15:00:00Z");
const LATER = new Date("2026-11-14T15:00:00Z");
const Q = "2026-Q3";

async function wipe() {
  for (const id of [W, FILED]) {
    await prisma.auditEvent.deleteMany({ where: { workspaceId: id } });
    await prisma.workspace.deleteMany({ where: { id } });
  }
}
const rows = (where: Prisma.IftaMileageWhereInput = {}) => prisma.iftaMileage.findMany({ where: { workspaceId: W, quarter: Q, ...where }, orderBy: [{ vehicleId: "asc" }, { externalId: "asc" }] });
const audits = (action: string) => prisma.auditEvent.findMany({ where: { workspaceId: W, action }, orderBy: { createdAt: "asc" } });

let unitA = "";
let unitB = "";
let unitC = "";

const FILE_A = ["Unit,State,Miles,Date,Odometer Start,Odometer End", "Unit 301,TX,642.55,2026-08-03,120400,121042.5", "Unit 301,OK,318,2026-08-04,121042.5,121360.5", "Unit 301,Arkansas,1204,,,", "Total,,2164.55,,,"].join("\n");

describe.skipIf(!run)("miles by state from a file", () => {
  const fetchSpy = vi.fn(() => {
    throw new Error("the desk tried to reach the network");
  });
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.DESK_CREDENTIAL_KEY = randomBytes(32).toString("base64");
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    await wipe();
    for (const id of [W, FILED]) await prisma.workspace.create({ data: { id, name: id, plan: "enterprise" } });
    expect(await saveKeysAndConnect("promiles", { PROMILES_API_KEY: "sandbox_promiles_0601" }, NOW, W)).toMatchObject({ ok: true, sandbox: true, connected: true });
    unitA = (await prisma.vehicle.create({ data: { workspaceId: W, name: "Unit 301", homeBaseAddress: "Dallas, TX" } })).id;
    unitB = (await prisma.vehicle.create({ data: { workspaceId: W, name: "Unit 302", vin: "1XKYD49X0MJ302302", homeBaseAddress: "Dallas, TX" } })).id;
    unitC = (await prisma.vehicle.create({ data: { workspaceId: W, name: "Unit 303", homeBaseAddress: "Dallas, TX" } })).id;
    // A load for each: routing would give every truck routed miles.
    for (const v of [unitA, unitB, unitC]) {
      await prisma.load.create({
        data: {
          workspaceId: W,
          vehicleId: v,
          status: "completed",
          originAddress: "Dallas, TX",
          destinationAddress: "Tulsa, OK",
          loadedMiles: 260,
          completedAt: new Date("2026-08-10T20:00:00Z"),
          stops: { create: [{ stopSequence: 1, addressString: "Dallas, TX", stopType: "pickup", arrivedAt: new Date("2026-08-10T12:00:00Z") }, { stopSequence: 2, addressString: "Tulsa, OK", stopType: "delivery", arrivedAt: new Date("2026-08-10T20:00:00Z") }] }
        }
      });
    }
    await prisma.vehicle.create({ data: { workspaceId: FILED, name: "Unit 301" } });
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await wipe();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("the preview matches the columns, reads every row and writes nothing", async () => {
    const p = await previewMilesImport(FILE_A, null, Q, W);
    if (!p.ok) throw new Error(p.error);
    expect(p).toMatchObject({ missing: [], blocked: null, total: 3, skipped: 1, problemCount: 0, filed: false, summary: { trucks: 1, jurisdictions: 3, miles: "2164.6", canadaMiles: "0.0", dated: 2, undated: 1 } });
    expect(p.map).toMatchObject({ truck: 0, jurisdiction: 1, miles: 2, date: 3, startOdometer: 4, endOdometer: 5 });
    expect(p.trucks).toEqual([{ name: "Unit 301", replacing: 0, eld: false }]);
    expect(p.sample.map((s) => [s.jurisdiction, s.miles, s.when, s.odometers])).toEqual([
      ["TX", "642.6", "Aug 3, 2026", "120400.0 to 121042.5"],
      ["OK", "318.0", "Aug 4, 2026", "121042.5 to 121360.5"],
      ["AR", "1204.0", null, null]
    ]);
    expect(await prisma.iftaMileage.count({ where: { workspaceId: W } })).toBe(0);
    // Not a quarter; an empty file; a file still missing a column.
    expect(await previewMilesImport(FILE_A, null, "2026-Q5", W)).toMatchObject({ ok: false });
    expect(await previewMilesImport("", null, Q, W)).toMatchObject({ ok: false });
    expect(await previewMilesImport("Unit,Miles\nUnit 301,4", null, Q, W)).toMatchObject({ ok: true, missing: [{ key: "jurisdiction" }], blocked: null, sample: [] });
  });

  test("a file with one bad row is refused whole, and nothing is written", async () => {
    const bad = `${FILE_A}\nUnit 999,TX,10,,,`;
    const p = await previewMilesImport(bad, null, Q, W);
    expect(p).toMatchObject({ ok: true, problemCount: 1, blocked: expect.stringContaining("1 row cannot be used, so nothing is imported") });
    expect(await commitMilesImport(bad, null, Q, "bad.csv", NOW, W)).toMatchObject({ ok: false, code: "bad_request" });
    const km = "Unit,State,Distance (km)\nUnit 301,TX,10";
    expect(await commitMilesImport(km, { truck: 0, jurisdiction: 1, miles: 2 }, Q, "km.csv", NOW, W)).toMatchObject({ ok: false, error: expect.stringContaining("kilometres") });
    expect(await prisma.iftaMileage.count({ where: { workspaceId: W } })).toBe(0);
    expect(await audits("ifta_miles_imported")).toHaveLength(0);
  });

  test("the import keeps each row as the file says, unsplit, with one audit event", async () => {
    const out = await commitMilesImport(FILE_A, null, Q, "unit-301.csv", NOW, W);
    if (!out.ok) throw new Error(out.error);
    expect(out).toMatchObject({ created: 3, replaced: 0, trucks: 1 });
    const a = await rows({ vehicleId: unitA });
    expect(a.map((r) => [r.jurisdiction, r.miles.toFixed(1), r.startOdometer?.toFixed(1) ?? null, r.startedAt?.toISOString() ?? null, r.endedAt?.toISOString() ?? null])).toEqual([
      ["TX", "642.6", "120400.0", "2026-08-03T05:00:00.000Z", "2026-08-04T05:00:00.000Z"],
      ["OK", "318.0", "121042.5", "2026-08-04T05:00:00.000Z", "2026-08-05T05:00:00.000Z"],
      ["AR", "1204.0", null, null, null]
    ]);
    for (const r of a) expect(r).toMatchObject({ method: "import", source: "csv", loaded: false, loadId: null, syncBatchId: out.batchId, syncedAt: NOW });
    const [event] = await audits("ifta_miles_imported");
    expect(event).toMatchObject({ entity: "fleet", entityId: out.batchId });
    expect(event!.summary).toBe("2026-Q3 miles imported from unit-301.csv: 2164.6 miles in 3 jurisdictions for 1 truck; 1 quarter total with no trip dates; 1 total or blank line skipped");

    // The reader: the file's miles count, not split into loaded and empty.
    const q = (await iftaQuarterMiles(Q, W))!;
    expect(q.sources).toEqual([{ method: "import", source: "csv", trucks: 1 }]);
    expect(q.trucks.find((t) => t.vehicleId === unitA)).toMatchObject({ method: "import", miles: "2164.6", loadedMiles: null, emptyMiles: null, pieces: 3 });
    expect(q).toMatchObject({ miles: "2164.6", loadedMiles: "0.0", emptyMiles: "0.0", notSplit: "2164.6" });
    // The return counts them by state.
    const r = await iftaReturn(Q, NOW, W);
    if (!r.ok) throw new Error(r.error);
    expect(r.lines.map((l) => [l.jurisdiction, l.miles])).toEqual([
      ["AR", "1204.0"],
      ["OK", "318.0"],
      ["TX", "642.6"]
    ]);
    expect(r.trucks.find((t) => t.vehicleId === unitA)).toMatchObject({ method: "import", source: "csv" });
  });

  test("a second file replaces the imported miles of the trucks it names, and only theirs", async () => {
    const fileB = "VIN,Jurisdiction,Miles,Month\n1XKYD49X0MJ302302,TX,500,Aug 2026";
    const b = await commitMilesImport(fileB, null, Q, "unit-302.csv", NOW, W);
    expect(b).toMatchObject({ ok: true, created: 1, replaced: 0, trucks: 1 });
    const [m] = await rows({ vehicleId: unitB });
    expect(m).toMatchObject({ jurisdiction: "TX", startedAt: new Date("2026-08-01T05:00:00Z"), endedAt: new Date("2026-09-01T05:00:00Z") });
    const p = await previewMilesImport("Unit,State,Miles\nUnit 301,TX,100", null, Q, W);
    expect(p).toMatchObject({ ok: true, trucks: [{ name: "Unit 301", replacing: 3, eld: false }] });
    const again = await commitMilesImport("Unit,State,Miles\nUnit 301,TX,100", null, Q, "fix.csv", LATER, W);
    expect(again).toMatchObject({ ok: true, created: 1, replaced: 3 });
    expect((await rows({ vehicleId: unitA })).map((r) => [r.jurisdiction, r.miles.toFixed(1)])).toEqual([["TX", "100.0"]]);
    expect(await rows({ vehicleId: unitB })).toHaveLength(1);
    expect((await audits("ifta_miles_imported")).at(-1)!.summary).toContain("replacing 3 imported rows");
  });

  test("routing leaves an imported truck alone; an ELD read then outranks the file", async () => {
    const out = await calculateIfta(Q, W, NOW);
    if (!out.ok) throw new Error(out.error);
    // A and B are covered by the file; only C is routed.
    expect(out).toMatchObject({ trucks: 1, eldTrucks: 2 });
    expect(await rows({ method: "routed", vehicleId: { in: [unitA, unitB] } })).toHaveLength(0);
    expect((await rows({ method: "routed", vehicleId: unitC })).length).toBeGreaterThan(0);
    const [routed] = await prisma.auditEvent.findMany({ where: { workspaceId: W, action: "ifta_miles_routed" } });
    expect(routed!.summary).toContain("2 trucks left to ELD or imported miles");
    let q = (await iftaQuarterMiles(Q, W))!;
    expect(q.sources).toEqual([
      { method: "import", source: "csv", trucks: 2 },
      { method: "routed", source: "promiles", trucks: 1 }
    ]);
    // Split miles over the routed truck only; the file's beside them.
    expect(q.notSplit).toBe("600.0");
    expect(new Prisma.Decimal(q.loadedMiles).plus(q.emptyMiles).plus(q.notSplit).toFixed(1)).toBe(q.miles);

    // The ELD reports B: its ELD miles count, the file's are kept aside.
    await prisma.iftaMileage.create({
      data: { workspaceId: W, vehicleId: unitB, quarter: Q, jurisdiction: "OK", source: "motive", externalId: "eld-b-1", method: "eld", loaded: true, startOdometer: 1000, endOdometer: 1300, miles: 300, startedAt: new Date("2026-08-12T12:00:00Z"), endedAt: new Date("2026-08-12T18:00:00Z"), syncBatchId: "eld", syncedAt: NOW }
    });
    expect(await previewMilesImport("VIN,Jurisdiction,Miles\n1XKYD49X0MJ302302,TX,1", null, Q, W)).toMatchObject({ ok: true, trucks: [{ name: "Unit 302", replacing: 1, eld: true }] });
    q = (await iftaQuarterMiles(Q, W))!;
    expect(q.trucks.find((t) => t.vehicleId === unitB)).toMatchObject({ method: "eld", miles: "300.0", loadedMiles: "300.0" });
    expect(q.sources.map((s) => s.method)).toEqual(["eld", "import", "routed"]);
    await prisma.iftaMileage.deleteMany({ where: { workspaceId: W, method: "eld" } });
  });

  test("clearing removes every imported row of the quarter with one audit event; nothing to clear writes nothing", async () => {
    const out = await clearMilesImport(Q, LATER, W);
    expect(out).toEqual({ ok: true, removed: 2 });
    expect(await rows({ method: "import" })).toHaveLength(0);
    const [event] = await audits("ifta_miles_import_cleared");
    expect(event).toMatchObject({ entity: "fleet", entityId: Q, summary: "2026-Q3 imported miles cleared: 2 rows, 600.0 miles, for 2 trucks" });
    expect(await clearMilesImport(Q, LATER, W)).toEqual({ ok: true, removed: 0 });
    expect(await audits("ifta_miles_import_cleared")).toHaveLength(1);
    // With the file gone, routing takes A and B again.
    expect(await calculateIfta(Q, W, LATER)).toMatchObject({ ok: true, trucks: 3, eldTrucks: 0 });
  });

  test("a filed quarter refuses the preview's import, the import and the clear", async () => {
    // A truck with no miles and no fuel files as a zero return.
    expect(await fileIftaReturn(Q, {}, NOW, FILED)).toMatchObject({ ok: true });
    const file = "Unit,State,Miles\nUnit 301,TX,10";
    expect(await previewMilesImport(file, null, Q, FILED)).toMatchObject({ ok: true, filed: true, blocked: `${Q} is filed. Reopen the return on IFTA first if this really needs to change.` });
    expect(await commitMilesImport(file, null, Q, "late.csv", NOW, FILED)).toMatchObject({ ok: false, code: "filed" });
    expect(await clearMilesImport(Q, NOW, FILED)).toMatchObject({ ok: false, code: "filed" });
    expect(await prisma.iftaMileage.count({ where: { workspaceId: FILED } })).toBe(0);
  });
});
