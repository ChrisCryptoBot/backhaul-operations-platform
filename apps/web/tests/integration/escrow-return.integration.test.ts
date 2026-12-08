import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { draftDeductionOptions, driverDeductions, escrowToReturn } from "@/server/tl/deductions";
import { setEscrowRate } from "@/server/tl/escrow-interest";
import { setDriverActive, setLeaseEnd } from "@/server/tl/fleet";
import { finalizeSettlement, getSettlement, startSettlement, unsettledByDriver } from "@/server/tl/settlement";

/**
 * Settlements plan 3.3 (49 CFR 376.12(k)(6)) on a database: taking a driver with escrow out of service asks for the day their lease ended; the fund shows as due back 45 days after it until a
 * statement returns it; coming back keeps it while the old fund is held (Drivers plan Q5); and every part of it is held to the person's terminals.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/escrow-return.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "er-w";
const NOW = new Date("2026-11-29T18:00:00Z");
const BLANK = { hours: {}, adjustments: [] };

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("escrow back when a lease ends", () => {
  let held = "";
  let none = "";
  const act = (id: string, active: boolean, leaseEndedOn?: string | null, allowed: string | null = null) => setDriverActive(id, active, NOW, { leaseEndedOn, allowed, workspaceId: W, reason: "Lease ended" });
  const row = (id: string) => prisma.driver.findUniqueOrThrow({ where: { id } });
  const owed = async (id: string) => (await unsettledByDriver(W, NOW)).find((u) => u.driverId === id);

  beforeAll(wipe);
  beforeEach(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "ER desk", plan: "enterprise", timezone: "America/Chicago" } });
    held = (await prisma.driver.create({ data: { workspaceId: W, name: "Held Escrow", terminal: "Dallas", payArrangement: "contractor" } })).id;
    none = (await prisma.driver.create({ data: { workspaceId: W, name: "No Escrow", terminal: "Dallas", payArrangement: "contractor" } })).id;
    const rule = await prisma.driverDeduction.create({ data: { workspaceId: W, driverId: held, kind: "escrow", label: "Escrow", amount: 100, goal: 5000 } });
    await prisma.driverLedgerEntry.create({ data: { workspaceId: W, driverId: held, deductionId: rule.id, kind: "escrow", label: "Escrow", amount: -1500 } });
  });
  afterAll(wipe);

  test("a driver with no escrow is taken out as before, stamped, with nothing asked and nothing due", async () => {
    expect(await act(none, false)).toEqual({ ok: true });
    expect(await row(none)).toMatchObject({ active: false, deactivatedAt: NOW, leaseEndedOn: null });
    expect(await escrowToReturn(W, NOW)).toEqual([]);
    expect(await owed(none)).toBeUndefined();
  });

  test("a driver with escrow: the day their lease ended is asked for, checked, kept, and the fund shows as due back", async () => {
    expect(await act(held, false)).toMatchObject({ ok: false, code: "lease_end" });
    for (const bad of ["", "2026-11-30", "nonsense"]) expect(await act(held, false, bad), bad).toMatchObject({ ok: false, code: "lease_end" });
    // Nothing is said of how much: the person taking a driver out of service may not see driver pay.
    expect(JSON.stringify(await act(held, false))).not.toMatch(/1,?500/);
    expect(await row(held)).toMatchObject({ active: true, deactivatedAt: null, leaseEndedOn: null });

    expect(await act(held, false, "2026-11-10")).toEqual({ ok: true });
    expect(await row(held)).toMatchObject({ active: false, deactivatedAt: NOW, leaseEndedOn: new Date("2026-11-10T00:00:00Z") });
    expect((await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "driver_deactivated" } })).summary).toContain("escrow due back by 2026-12-25");
    expect(await owed(held)).toMatchObject({ loads: 0, escrow: { heldCents: 150000, back: { dueBy: "2026-12-25", state: "ok" } } });
    expect((await driverDeductions(held, W, null))!.escrowHeldCents).toBe(150000);
  });

  test("the final statement: started with no loads, takes no more escrow, releases it all, and the row clears", async () => {
    await act(held, false, "2026-11-10");
    const s = await startSettlement({ driverId: held, start: "2026-11-09", end: "2026-11-15" }, NOW, W, null);
    if (!s.ok) throw new Error(JSON.stringify(s));
    const view = (await getSettlement(s.id, W))!;
    // The escrow rule still runs, and proposes nothing: the lease has ended.
    expect(view.deductionOptions).toEqual([]);
    expect(view.escrowBack).toMatchObject({ endedOn: "2026-11-10", dueBy: "2026-12-25" });
    expect(await finalizeSettlement(s.id, { ...BLANK, deductions: { skips: {}, release: { amount: "1500.00", reason: "Lease ended Nov 10, 2026" } } }, NOW, W, 1500, false, null)).toMatchObject({ ok: true });
    expect(await escrowToReturn(W, NOW)).toEqual([]);
    expect(await owed(held)).toBeUndefined();
  });

  test("returned while interest had no rate: they stay listed until it is paid, on a statement with nothing else on it", async () => {
    await prisma.driverLedgerEntry.updateMany({ where: { workspaceId: W }, data: { createdAt: new Date("2026-07-01T18:00:00Z") } });
    await act(held, false, "2026-11-10");
    const week = { driverId: held, start: "2026-11-09", end: "2026-11-15" };
    const s = await startSettlement(week, NOW, W, null);
    if (!s.ok) throw new Error(JSON.stringify(s));
    expect(await finalizeSettlement(s.id, { ...BLANK, deductions: { skips: {}, release: { amount: "1500.00", reason: "Lease ended" } } }, NOW, W, null, false, null)).toMatchObject({ ok: true });
    expect(await escrowToReturn(W, NOW)).toMatchObject([{ driverId: held, heldCents: 0, interest: true }]);
    expect(await owed(held)).toMatchObject({ loads: 0, escrow: { heldCents: 0, interest: true } });
    await setEscrowRate("2026-Q3", "5", "Pat", NOW, W);
    expect(await escrowToReturn(W, NOW)).toHaveLength(1); // Q4 to the day it went back is still owed
    await setEscrowRate("2026-Q4", "4", "Pat", NOW, W);
    const last = await startSettlement(week, NOW, W, null);
    if (!last.ok) throw new Error(JSON.stringify(last));
    // Q3: 1500 x 5% x 92/365 = 18.90. Q4, Oct 1 to Nov 28 (it went back on the 29th): 1500 x 4% x 59/365 = 9.70.
    expect((await getSettlement(last.id, W))!.statement.total).toBe(28.6);
    expect(await finalizeSettlement(last.id, BLANK, NOW, W, null, false, null)).toMatchObject({ ok: true });
    expect(await escrowToReturn(W, NOW)).toEqual([]);
    expect(await owed(held)).toBeUndefined();
  });

  test("the date is corrected by billing, audited, only for a driver out of service; coming back keeps it while the old fund is held (Drivers plan Q5), and takes no new escrow", async () => {
    expect(await setLeaseEnd(held, "2026-11-01", NOW, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("in service") });
    await act(held, false, "2026-11-10");
    expect(await setLeaseEnd(held, "2026-12-01", NOW, W, null)).toMatchObject({ ok: false });
    expect(await setLeaseEnd(held, "2026-10-01", NOW, W, null)).toEqual({ ok: true });
    expect((await escrowToReturn(W, NOW))[0]).toMatchObject({ back: { dueBy: "2026-11-15", state: "late", daysLeft: -14 } });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "lease_end_set" } });
    expect(audit.summary).toContain("lease ended 2026-10-01 (was 2026-11-10)");
    expect(await act(held, true)).toEqual({ ok: true });
    expect(await row(held)).toMatchObject({ active: true, deactivatedAt: null, leaseEndedOn: new Date("2026-10-01T00:00:00Z") });
    expect((await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "driver_reactivated" } })).summary).toContain("escrow from the lease that ended 2026-10-01 is still due back by 2026-11-15");
    expect(await escrowToReturn(W, NOW)).toMatchObject([{ driverId: held, heldCents: 150000, back: { dueBy: "2026-11-15", state: "late" } }]);
    // Billing can still correct the day while the old fund is held.
    expect(await setLeaseEnd(held, "2026-10-05", NOW, W, null)).toEqual({ ok: true });
    const s = await startSettlement({ driverId: held, start: "2026-11-09", end: "2026-11-15" }, NOW, W, null);
    if (!s.ok) throw new Error("no draft");
    expect((await getSettlement(s.id, W))!).toMatchObject({ escrowBack: { dueBy: "2026-11-19" }, deductionOptions: [] });
  });

  test("Drivers plan Q5: once the old fund has gone back, a driver brought back pays escrow as usual and is off the list; with none held, coming back clears the day", async () => {
    await act(held, false, "2026-11-10");
    await act(held, true);
    await prisma.driverLedgerEntry.create({ data: { workspaceId: W, driverId: held, kind: "escrow_release", label: "Escrow back", amount: 1500 } });
    expect(await escrowToReturn(W, NOW)).toEqual([]);
    expect(await setLeaseEnd(held, "2026-11-01", NOW, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("in service") });
    // Nothing is left to settle, so the next statement's offer is read directly: escrow is taken again.
    expect((await draftDeductionOptions(prisma, W, [{ driverId: held, start: "2026-11-09", end: "2026-11-15", workerType: "contractor" }]))[0]).toMatchObject({ options: [{ label: "Escrow", proposedCents: 10000 }], escrowHeldCents: 0 });
    // Out and back again with nothing held: the day goes.
    await act(held, false, null);
    await act(held, true);
    expect(await row(held)).toMatchObject({ active: true, leaseEndedOn: null });
  });

  test("one already out of service before this, with no date: due back, date unknown, until it is entered", async () => {
    await prisma.driver.update({ where: { id: held }, data: { active: false } });
    expect(await escrowToReturn(W, NOW)).toMatchObject([{ driverId: held, heldCents: 150000, back: { state: "unknown", dueBy: null } }]);
    expect(await setLeaseEnd(held, "2026-11-20", NOW, W, null)).toEqual({ ok: true });
    expect((await escrowToReturn(W, NOW))[0]!.back).toMatchObject({ state: "ok", dueBy: "2027-01-04" });
  });

  test("held to the person's terminals: another terminal's driver is not there to take out, bring back or date", async () => {
    expect(await act(held, false, "2026-11-10", "Houston")).toEqual({ ok: false, error: "That driver does not exist." });
    await act(held, false, "2026-11-10");
    expect(await act(held, true, null, "Houston")).toMatchObject({ ok: false });
    expect(await setLeaseEnd(held, "2026-11-01", NOW, W, "Houston")).toEqual({ ok: false, error: "That driver does not exist." });
    expect(await escrowToReturn(W, NOW, "Houston")).toEqual([]);
    expect(await escrowToReturn(W, NOW, "Dallas")).toHaveLength(1);
    expect(await setDriverActive(held, true, NOW, { allowed: null, workspaceId: "other-w" })).toMatchObject({ ok: false });
  });
});
