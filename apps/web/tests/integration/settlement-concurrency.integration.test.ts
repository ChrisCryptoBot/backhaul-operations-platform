import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { statementFingerprint } from "@/lib/settlement";
import { finalizeSettlement, getSettlement, saveDraft, startSettlement } from "@/server/tl/settlement";

/**
 * Settlements plan 1.5: two people on one draft. A save or a finalize from a version someone else has saved over is refused, so a colleague's advance or chargeback is never silently
 * dropped; and finalize refuses a statement that changed line by line under the person even when it still comes to the same total.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/settlement-concurrency.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "sc-w";
const noon = (d: string) => new Date(`${d}T12:00:00Z`);
const now = new Date("2026-11-20T18:00:00Z");

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("one draft, two people", () => {
  let driverId = "";
  let id = "";
  let opened = "";

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "SC desk", plan: "enterprise" } });
    driverId = (await prisma.driver.create({ data: { workspaceId: W, name: "Two Tabs" } })).id;
    for (const [n, day] of [["SC-1", "2026-11-03"], ["SC-2", "2026-11-04"]] as const)
      await prisma.load.create({ data: { workspaceId: W, loadNumber: n, status: "completed", completedAt: noon(day), quotedRevenue: 1000, loadedMiles: 500, originAddress: "A", destinationAddress: "B", assignment: { create: { driverId, payKind: "flat", payRate: 300, status: "completed" } } } });
    const s = await startSettlement({ driverId, start: "2026-11-02", end: "2026-11-08" }, now, W);
    if (!s.ok) throw new Error("no draft");
    id = s.id;
    opened = (await getSettlement(id, W))!.version;
  });
  afterAll(wipe);

  test("tab A saves an advance; tab B, still on the version it opened, is refused and writes nothing", async () => {
    const a = await saveDraft(id, { hours: {}, adjustments: [{ label: "Advance back", amount: "-200" }], version: opened }, W);
    expect(a).toMatchObject({ ok: true, version: expect.any(String) });
    if (!a.ok) return;
    expect(a.version).not.toBe(opened);

    const b = await saveDraft(id, { hours: {}, adjustments: [{ label: "Bonus", amount: "50" }], version: opened }, W);
    expect(b).toMatchObject({ ok: false, code: "stale", error: expect.stringContaining("Someone else saved") });
    expect((await prisma.settlement.findUniqueOrThrow({ where: { id } })).adjustments).toEqual([{ label: "Advance back", amount: "-200" }]);

    // B reloads (gets A's version), adds its line to A's, and saves: both are there.
    const fresh = (await getSettlement(id, W))!;
    expect(fresh.version).toBe(a.version);
    const b2 = await saveDraft(id, { hours: {}, adjustments: [...fresh.adjustmentRows, { label: "Bonus", amount: "50" }], version: fresh.version }, W);
    expect(b2).toMatchObject({ ok: true });
  });

  test("finalize from a stale version is refused; from the current one it carries both people's lines", async () => {
    const both = { hours: {}, adjustments: [{ label: "Advance back", amount: "-200" }, { label: "Bonus", amount: "50" }] };
    expect(await finalizeSettlement(id, { ...both, version: opened }, now, W)).toMatchObject({ ok: false, code: "stale" });
    expect((await prisma.settlement.findUniqueOrThrow({ where: { id } })).status).toBe("draft");

    const view = (await getSettlement(id, W))!;
    expect(view.statement.total).toBe(600 - 200 + 50);
    // The total alone matches, but the lines do not: refused.
    expect(await finalizeSettlement(id, { ...both, version: view.version }, now, W, { total: view.statement.total, lines: "L:something-else:60000" })).toMatchObject({ ok: false, error: expect.stringContaining("changed while you were looking") });
    // What the person saw, line by line: finalized.
    expect(await finalizeSettlement(id, { ...both, version: view.version }, now, W, { total: view.statement.total, lines: statementFingerprint(view.statement) })).toMatchObject({ ok: true });
    const done = await prisma.settlement.findUniqueOrThrow({ where: { id } });
    expect(done.status).toBe("final");
    expect(Number(done.total)).toBe(450);
  });

});
