import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { listPayroll, sendToPayroll } from "@/server/partners/payroll";
import { saveDriverTax } from "@/server/tl/fleet";
import { contractor1099, form1099Csv, setWhoFiles1099, whoFiles1099 } from "@/server/tl/form1099";
import { markSettlementPaid } from "@/server/tl/settlement";
import { allowPayWithoutTin, tinBlocks } from "@/server/tl/tin-block";

/**
 * Payroll plan Phase 3: the 1099 tells the truth.
 *   - Who files pay sent through payroll: follows the connection unless an admin says otherwise; the threshold is checked on what the carrier files.
 *   - A payroll company paid net of deductions is flagged (its 1099 may show the net, not the gross).
 *   - A corporation (C or S, or an LLC taxed as one) is shown, marked exempt, and not counted as needing a 1099.
 *   - Advances still owed at year end are shown, never added to gross.
 *   - A contractor with no TIN on file is held at the threshold (send and mark paid) until a W-9 is in or an admin allows the statement.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/payroll-1099.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "pay-1099-w";
const NOW = new Date("2026-11-20T18:00:00Z");

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: W } });
  await prisma.driverAdvance.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.partnerConnection.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

type Line = [kind: string, amount: number];
let seq = 0;
async function statement(driverId: string, lines: Line[], at: { paidAt?: string; method?: string } = {}) {
  seq += 1;
  const total = lines.reduce((n, [, a]) => n + Math.round(a * 100), 0) / 100;
  return prisma.settlement.create({
    data: {
      workspaceId: W,
      driverId,
      number: `P3-${seq}`,
      status: "final",
      periodStart: new Date("2026-06-01"),
      periodEnd: new Date("2026-06-07"),
      total,
      finalizedAt: new Date("2026-06-08T17:00:00Z"),
      workerType: "contractor",
      paidAt: at.paidAt ? new Date(at.paidAt) : null,
      paidMethod: at.paidAt ? (at.method ?? "check") : null,
      lineRows: { create: lines.map(([kind, amount], i) => ({ workspaceId: W, sort: i, kind, label: kind, amount })) }
    }
  });
}

describe.skipIf(!run)("the 1099 tells the truth (Payroll plan Phase 3)", () => {
  const id: Record<string, string> = {};
  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "1099 truth desk", plan: "enterprise" } });
    const tin = { tinType: "ssn", tinLast4: "1234", tinStatus: "collected" };
    const mk = async (key: string, data: Record<string, unknown>) => (id[key] = (await prisma.driver.create({ data: { workspaceId: W, name: key, payArrangement: "contractor", ...data } })).id);
    await mk("Split", { ...tin, payrollEmployeeId: "P3-SPLIT" });
    await mk("Corp", { ...tin, taxClassification: "s_corp" });
    await mk("Owes", { ...tin });
    await mk("NoTin", { payrollEmployeeId: "P3-NOTIN" });
    await mk("NoTinCorp", { taxClassification: "c_corp" });

    // Split: $1,500 by check, $3,000 through payroll (net of a $250 fuel deduction).
    await statement(id.Split!, [["load", 1500]], { paidAt: "2026-03-01T17:00:00Z" });
    await statement(id.Split!, [["load", 3000], ["fuel", -250]], { paidAt: "2026-04-01T17:00:00Z", method: "payroll" });
    // Corp: over the threshold, but an S corporation.
    await statement(id.Corp!, [["load", 5000]], { paidAt: "2026-05-01T17:00:00Z" });
    // Owes: an advance of $500, $200 repaid before the year ended, and $100 more repaid after it.
    await statement(id.Owes!, [["load", 900]], { paidAt: "2026-05-01T17:00:00Z" });
    const adv = await prisma.driverAdvance.create({ data: { workspaceId: W, driverId: id.Owes!, amount: 500, givenOn: new Date("2026-02-01"), method: "cash", repayAmount: 100 } });
    await prisma.driverLedgerEntry.create({ data: { workspaceId: W, driverId: id.Owes!, advanceId: adv.id, kind: "advance", label: "Advance", amount: 500, createdAt: new Date("2026-02-01T17:00:00Z") } });
    await prisma.driverLedgerEntry.create({ data: { workspaceId: W, driverId: id.Owes!, advanceId: adv.id, kind: "advance_repaid", label: "Repaid", amount: -200, createdAt: new Date("2026-09-01T17:00:00Z") } });
    await prisma.driverLedgerEntry.create({ data: { workspaceId: W, driverId: id.Owes!, advanceId: adv.id, kind: "advance_repaid", label: "Repaid", amount: -100, createdAt: new Date("2027-01-15T17:00:00Z") } });
  });
  afterAll(wipe);

  test("who files follows the connection unless an admin says otherwise, and the threshold follows who files", async () => {
    expect(await whoFiles1099(W)).toEqual({ providerFiles: false, setting: null, connected: null });
    let r = await contractor1099(2026, {}, W);
    // Nothing connected: every payment is the carrier's to file.
    expect(r.rows.find((x) => x.name === "Split")).toMatchObject({ gross: 4500, grossDirect: 1500, grossPayroll: 3000, youFileGross: 4500, overThreshold: true, payrollNetDiffers: false });

    await prisma.partnerConnection.create({ data: { workspaceId: W, capability: "payroll", provider: "gusto", status: "connected" } });
    expect(await whoFiles1099(W)).toMatchObject({ providerFiles: true, setting: null, connected: "Gusto" });
    r = await contractor1099(2026, {}, W);
    // Gusto files what it paid: the carrier files $1,500, under the threshold; payroll was paid $2,750 net, flagged.
    expect(r.rows.find((x) => x.name === "Split")).toMatchObject({ gross: 4500, youFileGross: 1500, overThreshold: false, payrollNetDiffers: true, payrollNet: 2750 });
    expect(form1099Csv(r)).toContain("Payroll paid 2750.00 net of deductions");

    // The admin says the carrier files everything: back over.
    expect(await setWhoFiles1099("self", "Pat Admin", NOW, W)).toEqual({ ok: true, changed: true });
    expect((await contractor1099(2026, {}, W)).rows.find((x) => x.name === "Split")).toMatchObject({ youFileGross: 4500, overThreshold: true, payrollNetDiffers: false });
    expect(await prisma.auditEvent.findFirst({ where: { workspaceId: W, action: "who_files_1099_set" } })).toMatchObject({ after: { "Who files": "We file everything" } });
    expect(await setWhoFiles1099("nonsense", "Pat Admin", NOW, W)).toMatchObject({ ok: false });
    await setWhoFiles1099("auto", "Pat Admin", NOW, W);
  });

  test("a corporation is shown, marked exempt, and not counted as needing a 1099; advances owed at year end are shown, not pay", async () => {
    const r = await contractor1099(2026, {}, W);
    expect(r.rows.find((x) => x.name === "Corp")).toMatchObject({ gross: 5000, exempt: true, overThreshold: true, taxClassification: "s_corp" });
    // Corp is over but exempt; Split is under for the carrier while Gusto files: nobody needs one.
    expect(r.totals).toMatchObject({ over: 0, exempt: 1 });
    expect(form1099Csv(r)).toContain("Exempt (corporation)");
    // $500 given, $200 back before the year ended (the $100 in January is next year's).
    expect(r.rows.find((x) => x.name === "Owes")).toMatchObject({ gross: 900, advancesOwed: 300 });
  });

  test("no TIN on file: held at the threshold for send and mark paid, until a W-9 is in or an admin allows the statement", async () => {
    await statement(id.NoTin!, [["load", 1900]], { paidAt: "2026-08-01T17:00:00Z" });
    const small = await statement(id.NoTin!, [["load", 50]]);
    const big = await statement(id.NoTin!, [["load", 300]]);
    // $1,900 + $50 is under $2,000: not held. $1,900 + $300 reaches it: held.
    const held = await tinBlocks(W, [small, big], NOW);
    expect(held.has(small.id)).toBe(false);
    expect(held.get(big.id)).toMatchObject({ year: 2026, ytdCents: 190000, statementCents: 30000, thresholdCents: 200000 });

    expect(await markSettlementPaid(big.id, { paidOn: "2026-11-20", method: "check" }, NOW, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("No TIN on file") });
    expect(await sendToPayroll([big.id], NOW, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("No TIN on file") });
    const page = await listPayroll({ filter: "all", now: NOW }, W);
    expect(page.rows.find((r) => r.id === big.id)!.notReady).toContain("backup withholding");
    expect(page.readyIds).not.toContain(big.id);

    // A corporation with no TIN is not held (exempt).
    const corp = await statement(id.NoTinCorp!, [["load", 9000]]);
    expect((await tinBlocks(W, [corp], NOW)).size).toBe(0);

    // An admin allows it, with a reason: then it can be paid.
    expect(await allowPayWithoutTin(big.id, "ok", "Pat Admin", NOW, W, null)).toMatchObject({ ok: false });
    expect(await allowPayWithoutTin(big.id, "Driver refuses W-9; withholding set aside", "Pat Admin", NOW, W, null)).toEqual({ ok: true });
    expect(await prisma.settlement.findUniqueOrThrow({ where: { id: big.id } })).toMatchObject({ tinOverrideBy: "Pat Admin", tinOverrideReason: "Driver refuses W-9; withholding set aside" });
    expect(await markSettlementPaid(big.id, { paidOn: "2026-11-20", method: "check" }, NOW, W, null)).toMatchObject({ ok: true });
    expect(await prisma.auditEvent.findFirst({ where: { workspaceId: W, action: "tin_override_allowed" } })).not.toBeNull();

    // With a W-9 in (TIN collected), nothing is held.
    const next = await statement(id.NoTin!, [["load", 400]]);
    expect((await tinBlocks(W, [next], NOW)).size).toBe(1);
    expect(await saveDriverTax({ payrollEmployeeId: "P3-NOTIN", tinType: "ssn", tinLast4: "9876", tinStatus: "collected" }, id.NoTin!, NOW, W, null)).toMatchObject({ ok: true });
    expect((await tinBlocks(W, [next], NOW)).size).toBe(0);
  });

  test("the tax classification saves on the payroll and tax profile, and a made-up one is refused", async () => {
    expect(await saveDriverTax({ payrollEmployeeId: "P3-SPLIT", taxClassification: "llc_c_corp", tinType: "ssn", tinLast4: "1234", tinStatus: "collected" }, id.Split!, NOW, W, null)).toMatchObject({ ok: true, changed: true });
    expect((await prisma.driver.findUniqueOrThrow({ where: { id: id.Split! } })).taxClassification).toBe("llc_c_corp");
    expect(await saveDriverTax({ taxClassification: "trust" }, id.Split!, NOW, W, null)).toMatchObject({ ok: false, errors: { taxClassification: expect.any(String) } });
  });
});
