import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { parseStatementFilter } from "@/lib/statement-filter";
import { buildJournal } from "@/lib/journal";
import { mirrorDriverPay } from "@/server/bridge/pay";
import { memoryTransport, type BridgeTransport } from "@/server/bridge/transport";
import { countSettlements, eligibleFuel, eligibleLoads, eligibleLoadsFor, finalizeSettlement, getSettlement, listSettlements, markSettlementPaid, startSettlement, startSettlementsFor, unsettledByDriver } from "@/server/tl/settlement";

/**
 * Settlements plan Phase 5 on the test database: start statements for a period (start only, Q-C), the Finalized list's filter, a check number kept, fuel that follows the truck the driver
 * had, the late-from-a-closed-period caution, the batched reads behind the phone pay copy, and an ended phone link that keeps its statements 60 days (Q-G).
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/settlement-scale.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "p5-w";
const ORG = "org_p5_test";
const noon = (d: string) => new Date(`${d}T17:00:00Z`);
const EMPTY = { hours: {}, adjustments: [] };

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: W } });
  await prisma.fuelTransaction.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLoad.deleteMany({ where: { settlement: { workspaceId: W } } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("settlements at scale (plan Phase 5)", () => {
  const d: Record<string, string> = {};
  const t: Record<string, string> = {};
  let n = 0;
  const load = (driverId: string, day: string, over: Record<string, unknown> = {}) =>
    prisma.load.create({
      data: { workspaceId: W, loadNumber: `P5-${++n}`, status: "completed", completedAt: noon(day), createdAt: new Date(`${day}T08:00:00Z`), quotedRevenue: 1000, loadedMiles: 500, originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", ...over, assignment: { create: { driverId, payKind: "flat", payRate: 300, status: "completed" } } }
    });

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "P5 desk", plan: "enterprise", bridgeOrgId: ORG } });
    t.one = (await prisma.vehicle.create({ data: { workspaceId: W, name: "P5 Unit 1" } })).id;
    t.two = (await prisma.vehicle.create({ data: { workspaceId: W, name: "P5 Unit 2" } })).id;
    d.ann = (await prisma.driver.create({ data: { workspaceId: W, name: "Ann Able", terminal: "Dallas", payArrangement: "contractor", assignedVehicleId: t.two } })).id;
    d.bob = (await prisma.driver.create({ data: { workspaceId: W, name: "Bob Baker", terminal: "Dallas", payArrangement: "contractor" } })).id;
    d.cy = (await prisma.driver.create({ data: { workspaceId: W, name: "Cy Cole", terminal: "Memphis", payArrangement: "contractor" } })).id;
    // Week of Nov 2-8: Ann on truck 1 (then moved to truck 2), Bob also on truck 1 the same Tuesday, Cy in Memphis.
    await load(d.ann, "2026-11-03", { vehicleId: t.one });
    await load(d.bob, "2026-11-03", { vehicleId: t.one, createdAt: new Date("2026-11-03T06:00:00Z") });
    await load(d.cy, "2026-11-04");
    // Fuel on truck 1 on Tuesday (no load on it): Ann had the truck, and so did Bob.
    await prisma.fuelTransaction.create({ data: { workspaceId: W, provider: "wex", externalId: "p5-1", postedAt: new Date("2026-11-03T15:00:00Z"), amount: 250, location: "Pilot, Waco, TX", vehicleId: t.one } });
    // Fuel on truck 1 two weeks later: nobody of these had it then, and it is not Ann's current truck.
    await prisma.fuelTransaction.create({ data: { workspaceId: W, provider: "wex", externalId: "p5-2", postedAt: new Date("2026-11-05T15:00:00Z"), amount: 90, location: "Love's, Ardmore, OK", vehicleId: t.one } });
  });
  afterAll(wipe);

  const now = new Date("2026-11-20T18:00:00Z");

  test("5.1 start all: one draft per owed driver inside the terminals, nothing finalized; again, all skipped", async () => {
    const first = await startSettlementsFor({ start: "2026-11-02", end: "2026-11-08" }, now, W, "Dallas");
    if (!first.ok) throw new Error(first.error);
    expect(first.started.map((s) => s.driverName).sort()).toEqual(["Ann Able", "Bob Baker"]);
    expect(first).toMatchObject({ skipped: [], next: null, total: 2 });
    const drafts = await prisma.settlement.findMany({ where: { workspaceId: W } });
    expect(drafts.every((s) => s.status === "draft")).toBe(true);
    expect(await prisma.auditEvent.count({ where: { workspaceId: W, action: "statement_started" } })).toBe(2);
    const again = await startSettlementsFor({ start: "2026-11-02", end: "2026-11-08", cursor: 0 }, now, W, "Dallas");
    if (!again.ok) throw new Error(again.error);
    expect(again.started).toHaveLength(0);
    expect(again.skipped.map((s) => s.why)).toEqual([expect.stringContaining("already a draft"), expect.stringContaining("already a draft")]);
    // A bad period is refused before anything is read.
    expect(await startSettlementsFor({ start: "2026-11-08", end: "2026-11-02" }, now, W, null)).toMatchObject({ ok: false, errors: { end: expect.any(String) } });
  });

  test("5.6 fuel: offered on the truck Ann had that day, though she drives another now; says Bob also had it; not the purchase after", async () => {
    const ann = await eligibleFuel(d.ann, "2026-11-02", "2026-11-08", W);
    expect(ann.map((f) => [f.location, f.note ?? null])).toEqual([["Pilot, Waco, TX", "Bob Baker also ran this truck then"]]);
    const bob = await eligibleFuel(d.bob, "2026-11-02", "2026-11-08", W);
    expect(bob.map((f) => f.note)).toEqual(["Ann Able also ran this truck then"]);
  });

  test("5.3 the batched read gives each driver exactly what one at a time does", async () => {
    const many = await eligibleLoadsFor([d.ann, d.bob, d.cy], "2026-11-01", "2026-11-30", W);
    for (const id of [d.ann, d.bob, d.cy]) expect(many.get(id)).toEqual(await eligibleLoads(id, "2026-11-01", "2026-11-30", W));
    expect((await eligibleLoadsFor([], "2026-11-01", "2026-11-30", W)).size).toBe(0);
  });

  test("5.4 a check number is kept on the statement, the sheet's view and the journal memo", async () => {
    const ann = await prisma.settlement.findFirstOrThrow({ where: { workspaceId: W, driverId: d.ann, status: "draft" } });
    expect(await finalizeSettlement(ann.id, EMPTY, now, W)).toMatchObject({ ok: true });
    expect(await markSettlementPaid(ann.id, { paidOn: "2026-11-20", method: "check", reference: " 1042 " }, now, W)).toMatchObject({ ok: true });
    const s = await prisma.settlement.findUniqueOrThrow({ where: { id: ann.id } });
    expect([s.paidReference, s.payrollReference]).toEqual(["1042", null]);
    expect((await getSettlement(ann.id, W))?.paidReference).toBe("1042");
    const j = buildJournal({ invoices: [], fuel: [], settlements: [{ id: s.id, number: s.number, driver: "Ann Able", workerType: "contractor", finalizedAt: s.finalizedAt!, total: 300, rows: [{ kind: "load", amount: 300 }], paidAt: s.paidAt, paidMethod: s.paidMethod, paidReference: s.paidReference }] }, { zone: "America/Chicago" });
    expect(j.entries.find((e) => e.source === "settlement_paid")?.memo).toContain("ref 1042");
  });

  test("5.2 the Finalized list's filter: search, tabs and the finalized period", async () => {
    const bob = await prisma.settlement.findFirstOrThrow({ where: { workspaceId: W, driverId: d.bob, status: "draft" } });
    expect(await finalizeSettlement(bob.id, EMPTY, now, W)).toMatchObject({ ok: true });
    const f = (q: Record<string, string>) => parseStatementFilter(q);
    expect((await countSettlements(W, { status: "final", filter: f({}) })).count).toBe(2);
    expect((await countSettlements(W, { status: "final", filter: f({ tab: "unpaid" }) })).count).toBe(1);
    expect((await listSettlements(W, { status: "final", filter: f({ tab: "paid" }) })).map((s) => s.driverName)).toEqual(["Ann Able"]);
    expect((await listSettlements(W, { status: "final", filter: f({ q: "baker" }) })).map((s) => s.driverName)).toEqual(["Bob Baker"]);
    expect((await countSettlements(W, { status: "final", filter: f({ q: bob.number }) })).count).toBe(1);
    expect((await countSettlements(W, { status: "final", filter: f({ from: "2026-11-20", to: "2026-11-20" }) })).count).toBe(2);
    expect((await countSettlements(W, { status: "final", filter: f({ to: "2026-11-19" }) })).count).toBe(0);
    expect((await countSettlements(W, { status: "final", terminal: "Memphis", filter: f({}) })).count).toBe(0);
  });

  test("5.2 a delivery backdated into a settled week is late, from a closed period, on the owed list and the draft", async () => {
    await load(d.bob, "2026-11-06");
    const owed = (await unsettledByDriver(W, now, null)).find((u) => u.driverId === d.bob)!;
    expect(owed).toMatchObject({ loads: 1, late: 1, older: 0 });
    const made = await startSettlement({ driverId: d.bob, start: "2026-11-02", end: "2026-11-15" }, now, W);
    if (!made.ok) throw new Error(made.error);
    const view = await getSettlement(made.id, W);
    expect(view?.statement.cautions.join(" ")).toMatch(/Late, from a closed period: P5-\d+ was delivered inside the period ST-\d+ already settled/);
  });

  test("5.3 an ended phone link keeps its statements 60 days; a refused one is stamped for Data health and cleared once it goes", async () => {
    const mem = memoryTransport();
    let refuse = true;
    const t2: BridgeTransport = { ...mem, upsertDriverStatement: async (row) => (refuse ? Promise.reject(new Error("check constraint driver_statements_lines_check")) : mem.upsertDriverStatement(row)) };
    await prisma.driver.update({ where: { id: d.ann }, data: { phoneUserId: "user_p5_ann" } });
    const ann = await prisma.settlement.findFirstOrThrow({ where: { workspaceId: W, driverId: d.ann, status: "final" } });

    // Refused: stamped, the PDF taken back down, nothing left on the bridge.
    expect(await mirrorDriverPay(t2, { workspaceId: W, now })).toMatchObject({ statements: 0, failed: 1 });
    const stamped = await prisma.settlement.findUniqueOrThrow({ where: { id: ann.id } });
    expect(stamped.phoneRefusedReason).toContain("check constraint");
    expect(mem.files.size).toBe(0);
    // Tried again only after a while.
    expect(await mirrorDriverPay(t2, { workspaceId: W, now: new Date(now.getTime() + 60_000) })).toMatchObject({ statements: 0, failed: 1 });
    refuse = false;
    const later = new Date(now.getTime() + 11 * 60_000);
    expect(await mirrorDriverPay(t2, { workspaceId: W, now: later })).toMatchObject({ statements: 1, failed: 0 });
    expect((await prisma.settlement.findUniqueOrThrow({ where: { id: ann.id } })).phoneRefusedAt).toBeNull();

    // The link ends: the statement stays on that phone, and is taken down after 60 days.
    await prisma.driver.update({ where: { id: d.ann }, data: { phoneUserId: null, lastPhoneUserId: "user_p5_ann", unlinkedAt: later } });
    expect(await mirrorDriverPay(t2, { workspaceId: W, now: new Date(later.getTime() + 59 * 86_400_000) })).toMatchObject({ removed: 0 });
    expect(mem.statements.filter((s) => s.driver_sub === "user_p5_ann")).toHaveLength(1);
    expect(await mirrorDriverPay(t2, { workspaceId: W, now: new Date(later.getTime() + 61 * 86_400_000) })).toMatchObject({ removed: 1 });
    expect(mem.statements.filter((s) => s.driver_sub === "user_p5_ann")).toHaveLength(0);
  });
});
