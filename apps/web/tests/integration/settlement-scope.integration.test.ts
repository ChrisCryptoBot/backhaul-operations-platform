import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { sendToPayroll } from "@/server/partners/payroll";
import { getDriverDetail } from "@/server/tl/driver-detail";
import { driverDeductions, recordAdvance, saveDeduction, setAdvanceActive, setDeductionActive } from "@/server/tl/deductions";
import { discardSettlement, finalizeSettlement, listDriverSettlements, markSettlementPaid, saveDraft, startSettlement, voidSettlement } from "@/server/tl/settlement";

/**
 * Settlements plan 1.4: every write on a statement, a deduction or an advance is held to the person's terminal limit, as the statement's page and PDF already are. A billing person limited
 * to Dallas who has the id of a Memphis driver's statement still cannot start, save, finalize, discard, mark paid, void or send it to payroll; the Memphis driver's statements do not list
 * for them; and a driver with no terminal is outside every limit.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/settlement-scope.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "ss-w";
const DALLAS = "Dallas";
const noon = (d: string) => new Date(`${d}T12:00:00Z`);
const EMPTY = { hours: {}, adjustments: [] };

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("settlement writes are held to the person's terminals", () => {
  let dallasDriver = "";
  let memphisDriver = "";
  let homelessDriver = "";
  let n = 0;
  const load = (driverId: string, day: string) =>
    prisma.load.create({
      data: { workspaceId: W, loadNumber: `SS-${++n}`, status: "completed", completedAt: noon(day), quotedRevenue: 1000, loadedMiles: 500, originAddress: "A", destinationAddress: "B", assignment: { create: { driverId, payKind: "flat", payRate: 300, status: "completed" } } }
    });

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "SS desk", plan: "enterprise" } });
    dallasDriver = (await prisma.driver.create({ data: { workspaceId: W, name: "Dallas Driver", terminal: DALLAS, payArrangement: "contractor", payrollEmployeeId: "D-1" } })).id;
    memphisDriver = (await prisma.driver.create({ data: { workspaceId: W, name: "Memphis Driver", terminal: "Memphis", payArrangement: "contractor", payrollEmployeeId: "M-1" } })).id;
    homelessDriver = (await prisma.driver.create({ data: { workspaceId: W, name: "No Terminal", payArrangement: "contractor" } })).id;
    for (const d of [dallasDriver, memphisDriver, homelessDriver]) {
      await load(d, "2026-11-03");
      await load(d, "2026-11-10");
    }
  });
  afterAll(wipe);

  const now = new Date("2026-11-20T18:00:00Z");
  const week = (driverId: string, start = "2026-11-02", end = "2026-11-08") => ({ driverId, start, end });

  test("start: a driver outside the limit, or with no terminal, reads as not there; inside it works", async () => {
    expect(await startSettlement(week(memphisDriver), now, W, DALLAS)).toMatchObject({ ok: false, errors: { driverId: expect.any(String) } });
    expect(await startSettlement(week(homelessDriver), now, W, DALLAS)).toMatchObject({ ok: false, errors: { driverId: expect.any(String) } });
    expect(await startSettlement(week(dallasDriver), now, W, DALLAS)).toMatchObject({ ok: true });
    // Not limited: every driver.
    expect(await startSettlement(week(memphisDriver), now, W, null)).toMatchObject({ ok: true });
  });

  test("save, finalize and discard a statement outside the limit by its id: refused, and nothing changes", async () => {
    const memphis = await prisma.settlement.findFirstOrThrow({ where: { workspaceId: W, driverId: memphisDriver, status: "draft" } });
    const typed = { hours: {}, adjustments: [{ label: "Bonus", amount: "50" }] };
    expect(await saveDraft(memphis.id, typed, W, DALLAS)).toEqual({ ok: false, error: "That statement does not exist." });
    expect(await finalizeSettlement(memphis.id, EMPTY, now, W, null, false, DALLAS)).toEqual({ ok: false, error: "That statement does not exist." });
    expect(await finalizeSettlement(memphis.id, EMPTY, now, W, null, false, ["Austin", "Houston"])).toEqual({ ok: false, error: "That statement does not exist." });
    expect(await discardSettlement(memphis.id, "Not needed", now, W, DALLAS)).toEqual({ ok: false, error: "That statement does not exist." });
    const still = await prisma.settlement.findUniqueOrThrow({ where: { id: memphis.id } });
    expect(still.status).toBe("draft");
    expect(still.adjustments).toEqual(memphis.adjustments);
    // A limit that includes Memphis can.
    expect(await saveDraft(memphis.id, typed, W, ["Dallas", "Memphis"])).toMatchObject({ ok: true });
  });

  test("mark paid, void and send to payroll a final statement outside the limit: refused", async () => {
    const memphis = await prisma.settlement.findFirstOrThrow({ where: { workspaceId: W, driverId: memphisDriver, status: "draft" } });
    expect(await finalizeSettlement(memphis.id, { hours: {}, adjustments: [{ label: "Bonus", amount: "50" }] }, now, W, null, false, null)).toMatchObject({ ok: true });
    // Payroll plan Phase 2: finalize freezes the worker type (from the pay arrangement) and the payroll id on the statement.
    expect(await prisma.settlement.findUniqueOrThrow({ where: { id: memphis.id } })).toMatchObject({ workerType: "contractor", payrollEmployeeId: "M-1" });
    expect(await markSettlementPaid(memphis.id, { paidOn: "2026-11-20", method: "check" }, now, W, DALLAS)).toEqual({ ok: false, error: "That statement does not exist." });
    expect(await voidSettlement(memphis.id, "Wrong period", now, W, DALLAS)).toEqual({ ok: false, error: "That statement does not exist." });
    expect(await sendToPayroll([memphis.id], now, W, DALLAS)).toMatchObject({ ok: false, error: "A statement is not final or does not exist." });
    const still = await prisma.settlement.findUniqueOrThrow({ where: { id: memphis.id } });
    expect(still).toMatchObject({ status: "final", paidAt: null, payrollSentAt: null, voidedAt: null });
    // In scope, void still works (the limit is the only thing that changed).
    expect(await voidSettlement(memphis.id, "Wrong period", now, W, "Memphis")).toMatchObject({ ok: true });
  });

  test("a driver's statements do not list for someone outside their terminal", async () => {
    expect((await listDriverSettlements(memphisDriver, W, 25, DALLAS)).total).toBe(0);
    expect((await listDriverSettlements(memphisDriver, W, 25, DALLAS)).rows).toEqual([]);
    expect((await listDriverSettlements(memphisDriver, W, 25, null)).total).toBeGreaterThan(0);
    expect((await listDriverSettlements(dallasDriver, W, 25, DALLAS)).total).toBe(1);
  });

  test("2.3: the driver page of a driver outside the limit, or with no terminal, is not there, and neither are their deductions, advances and ledger", async () => {
    for (const id of [memphisDriver, homelessDriver]) {
      expect(await getDriverDetail(id, W, DALLAS)).toBeNull();
      expect(await driverDeductions(id, W, DALLAS)).toBeNull();
      expect(await getDriverDetail(id, W, null)).not.toBeNull();
      expect(await driverDeductions(id, W, null)).not.toBeNull();
    }
    // Inside it, whatever case the terminal was typed in, as every read does.
    expect((await getDriverDetail(dallasDriver, W, ["dallas"]))!.driver.id).toBe(dallasDriver);
    expect(await driverDeductions(dallasDriver, W, DALLAS)).not.toBeNull();
    expect(await getDriverDetail("no-such-driver", W, null)).toBeNull();
  });

  test("deductions and advances of a driver outside the limit cannot be set or changed by id", async () => {
    const rule = { kind: "eld", label: "ELD", amount: "25", goal: "", startsOn: "", endsOn: "" };
    expect(await saveDeduction(rule, memphisDriver, null, now, W, DALLAS)).toEqual({ ok: false, error: "That driver does not exist." });
    const made = await saveDeduction(rule, memphisDriver, null, now, W, null);
    expect(made).toMatchObject({ ok: true });
    if (!made.ok) return;
    expect(await setDeductionActive(made.id, false, now, W, DALLAS)).toEqual({ ok: false, error: "That deduction does not exist." });
    expect((await prisma.driverDeduction.findUniqueOrThrow({ where: { id: made.id } })).active).toBe(true);

    const adv = { amount: "200", repay: "50", givenOn: "2026-11-15", method: "cash", note: "" };
    expect(await recordAdvance(adv, memphisDriver, now, W, DALLAS)).toEqual({ ok: false, error: "That driver does not exist." });
    const given = await recordAdvance(adv, memphisDriver, now, W, null);
    expect(given).toMatchObject({ ok: true });
    if (!given.ok) return;
    expect(await setAdvanceActive(given.id, false, now, W, DALLAS)).toEqual({ ok: false, error: "That advance does not exist." });
    expect((await prisma.driverAdvance.findUniqueOrThrow({ where: { id: given.id } })).active).toBe(true);
  });
});
