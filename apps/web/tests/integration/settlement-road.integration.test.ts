import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { listPayroll } from "@/server/partners/payroll";
import { cancelLoad, recordTonu, reopenCancelled } from "@/server/tl/disruptions";
import { contractor1099 } from "@/server/tl/form1099";
import { decideNoPay, payItems, undecidePay } from "@/server/tl/pay-decisions";
import { finalizeSettlement, getSettlement, listSettlements, markSettlementPaid, saveDraft, startSettlement, unsettledByDriver, voidSettlement } from "@/server/tl/settlement";

/**
 * Settlements plan 4.1 and 4.2 on a database: a typed line tied to a load, and a TONU or a cancelled run that waits until a person pays it or says none is owed.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/settlement-road.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "sr-w";
const NOW = new Date("2026-11-29T18:00:00Z");
const at = (d: string, h = 18) => new Date(`${d}T${String(h).padStart(2, "0")}:00:00Z`);
const WEEK = { start: "2026-11-16", end: "2026-11-22" };

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLoad.deleteMany({ where: { settlement: { workspaceId: W } } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.load.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("what goes wrong on the road", () => {
  let co = "";
  let w2 = "";
  let n = 0;
  const load = (status: string, driverId: string | null, o: Record<string, unknown> = {}, assignment = "completed") =>
    prisma.load.create({ data: { workspaceId: W, loadNumber: `SR-${++n}`, status, quotedRevenue: 1000, loadedMiles: 500, originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK", stops: { create: [{ stopSequence: 1, stopType: "pickup", addressString: "Dallas, TX" }, { stopSequence: 2, stopType: "delivery", addressString: "Tulsa, OK" }] }, ...(status === "completed" ? { completedAt: at("2026-11-18") } : {}), ...(driverId ? { assignment: { create: { driverId, payKind: "flat", payRate: 800, status: assignment } } } : {}), ...o } as never });
  const event = (l: { id: string; loadNumber: string | null }, kind: string, driverId: string | null, when: Date) => prisma.assignmentEvent.create({ data: { workspaceId: W, loadId: l.id, loadNumber: l.loadNumber, kind, driverId, createdAt: when } });
  const start = async (driverId = co) => {
    const s = await startSettlement({ driverId, ...WEEK }, NOW, W, null);
    if (!s.ok) throw new Error(JSON.stringify(s));
    return s.id;
  };
  const waiting = async (driverId = co) => (await payItems(W, { driverId })).map((i) => [i.loadNumber, i.what]);
  const fin = (id: string, adjustments: object[], negative = false) => finalizeSettlement(id, { hours: {}, adjustments: adjustments as never }, NOW, W, null, negative, null);

  beforeAll(wipe);
  beforeEach(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "SR desk", plan: "enterprise", timezone: "America/Chicago" } });
    co = (await prisma.driver.create({ data: { workspaceId: W, name: "Carl Contractor", terminal: "Dallas", payArrangement: "contractor", tinLast4: "1234", tinStatus: "verified", payrollEmployeeId: "C-1" } })).id;
    w2 = (await prisma.driver.create({ data: { workspaceId: W, name: "Wanda W2", terminal: "Dallas", payArrangement: "company", payrollEmployeeId: "E-1" } })).id;
  });
  afterAll(wipe);

  test("4.1: a typed line for a load: saved, offered in the list total, frozen with its type and load, and on the load's own history", async () => {
    const l = await load("completed", co);
    const id = await start();
    expect((await getSettlement(id, W))!.adjustmentLoads).toEqual([{ loadId: l.id, loadNumber: l.loadNumber, what: "delivered 2026-11-18" }]);
    const rows = [{ label: "", amount: "75", type: "detention", loadId: l.id }];
    expect(await saveDraft(id, { hours: {}, adjustments: rows }, W, null)).toMatchObject({ ok: true });
    expect((await getSettlement(id, W))!.adjustmentRows).toEqual(rows);
    expect((await listSettlements(W, { status: "draft" }))[0]!.total).toBe(875);
    expect(await fin(id, rows)).toMatchObject({ ok: true });
    expect(await prisma.settlementLine.findFirstOrThrow({ where: { settlementId: id, kind: "adjustment" } })).toMatchObject({ adjustmentType: "detention", loadId: l.id, loadNumber: l.loadNumber, label: "Detention" });
    const audit = await prisma.auditEvent.findMany({ where: { workspaceId: W, loadId: l.id, action: "load_settled" } });
    expect(audit.map((a) => a.summary).some((s) => s.includes("Detention, $75.00, paid to Carl Contractor on ST-0001"))).toBe(true);
    expect((await getSettlement(id, W))!.statement.adjustments).toEqual([{ label: "Detention", amount: 75, type: "detention", loadId: l.id, loadNumber: l.loadNumber }]);
    // Paid already, it can still be named for an extra agreed late, on a later statement.
    await load("completed", co, { completedAt: at("2026-11-24") });
    const next = await startSettlement({ driverId: co, start: "2026-11-23", end: "2026-11-29" }, NOW, W, null);
    if (!next.ok) throw new Error("no draft");
    expect((await getSettlement(next.id, W))!.adjustmentLoads.map((x) => x.loadId)).toContain(l.id);
  });

  test("4.1: another driver's load, or a type that is not theirs, is refused on the server whatever the form sent", async () => {
    await load("completed", co);
    const theirs = await load("completed", w2);
    const id = await start();
    expect(await saveDraft(id, { hours: {}, adjustments: [{ label: "", amount: "75", type: "detention", loadId: theirs.id }] }, W, null)).toMatchObject({ ok: false, errors: { "adj0.load": expect.any(String) } });
    expect(await fin(id, [{ label: "", amount: "-75", type: "detention" }])).toMatchObject({ ok: false, errors: { "adj0.type": expect.any(String) } });
    expect(await fin(id, [{ label: "x", amount: "-75", type: "post_tax_deduction" }])).toMatchObject({ ok: false });
    expect((await prisma.settlement.findUniqueOrThrow({ where: { id } })).status).toBe("draft");
  });

  test("4.1: a -$200 chargeback leaves the 1099's box 1 alone; a correction lowers it", async () => {
    await load("completed", co);
    const id = await start();
    expect(await fin(id, [{ label: "Dented door", amount: "-200", type: "chargeback" }, { label: "Wrong rate", amount: "-50", type: "correction" }])).toMatchObject({ ok: true });
    await markSettlementPaid(id, { paidOn: "2026-11-29", method: "check" }, NOW, W, null);
    expect((await contractor1099(2026, {}, W)).rows[0]).toMatchObject({ gross: 750, net: 550, rowsDisagree: false, unknownKinds: [] });
  });

  test("4.1: a company driver's post-tax deduction is not taken out of their wages for payroll", async () => {
    await load("completed", w2);
    const id = await start(w2);
    expect(await fin(id, [{ label: "Uniform", amount: "-30", type: "post_tax_deduction" }])).toMatchObject({ ok: true });
    expect((await listPayroll({ filter: "all" }, W)).rows[0]).toMatchObject({ total: 770, parts: { wages: 800, reimbursements: 0, other: -30 } });
  });

  test("4.2: a TONU waits with no expiry; a typed line for it on a final statement clears it, and voiding that puts it back", async () => {
    const t = await load("tonu", co, { cancelledAt: at("2026-03-01"), tonuRevenue: 250 });
    await load("completed", co);
    expect(await waiting()).toEqual([[t.loadNumber, "tonu"]]);
    expect((await unsettledByDriver(W, NOW))[0]).toMatchObject({ driverId: co, loads: 1, toDecide: 1 });
    const id = await start();
    expect((await getSettlement(id, W))!.toDecide.map((i) => i.loadId)).toEqual([t.id]);
    // Never paid by itself.
    expect((await getSettlement(id, W))!.statement.total).toBe(800);
    expect(await fin(id, [{ label: "", amount: "100", type: "tonu", loadId: t.id }])).toMatchObject({ ok: true });
    expect(await waiting()).toEqual([]);
    expect(await voidSettlement(id, "Wrong", NOW, W, null)).toMatchObject({ ok: true });
    expect(await waiting()).toEqual([[t.loadNumber, "tonu"]]);
  });

  test("4.2: no pay owed needs a reason, clears it, is on the load's history, and can be taken back", async () => {
    const t = await load("tonu", co, { cancelledAt: at("2026-11-20") });
    expect(await decideNoPay(co, t.id, " x ", "Pat", NOW, W, null)).toMatchObject({ ok: false });
    expect(await decideNoPay(co, t.id, "Never left the yard", "Pat", NOW, W, "Houston")).toEqual({ ok: false, error: "That driver does not exist." });
    expect(await decideNoPay(co, t.id, "Never left the yard", "Pat", NOW, W, null)).toEqual({ ok: true });
    expect(await waiting()).toEqual([]);
    expect(await unsettledByDriver(W, NOW)).toEqual([]);
    expect(await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, loadId: t.id, action: "pay_decided" } })).toMatchObject({ reason: "Never left the yard", summary: expect.stringContaining("by Pat") });
    expect(await decideNoPay(co, t.id, "Never left the yard", "Pat", NOW, W, null)).toMatchObject({ ok: false, error: expect.stringContaining("already decided") });
    expect(await undecidePay(co, t.id, NOW, W, "Houston")).toMatchObject({ ok: false });
    expect(await undecidePay(co, t.id, NOW, W, null)).toEqual({ ok: true });
    expect(await undecidePay(co, t.id, NOW, W, null)).toMatchObject({ ok: false });
    expect(await waiting()).toHaveLength(1);
    expect(await decideNoPay(co, "no-such-load", "Never left", "Pat", NOW, W, null)).toMatchObject({ ok: false });
  });

  test("4.2: cancelled after the driver took it waits; cancelled before they answered, or after they were taken off, does not", async () => {
    const taken = await load("accepted", co, {}, "accepted");
    await event(taken, "accepted", co, at("2026-11-19", 10));
    await cancelLoad({ loadId: taken.id, reason: "broker_cancelled" } as never, at("2026-11-19", 12), W, null);
    const sent = await load("draft", co, {}, "dispatched");
    await cancelLoad({ loadId: sent.id, reason: "broker_cancelled" } as never, at("2026-11-19", 12), W, null);
    const arrived = await load("accepted", co, {}, "accepted");
    await prisma.stop.updateMany({ where: { loadId: arrived.id, stopSequence: 1 }, data: { arrivedAt: at("2026-11-20", 9) } });
    await cancelLoad({ loadId: arrived.id, reason: "broker_cancelled" } as never, at("2026-11-20", 12), W, null);
    const nobody = await load("accepted", null);
    await cancelLoad({ loadId: nobody.id, reason: "broker_cancelled" } as never, at("2026-11-20", 12), W, null);
    expect(await waiting()).toEqual([[taken.loadNumber, "cancelled"], [arrived.loadNumber, "cancelled"]]);
    expect(await waiting(w2)).toEqual([]);

    // Dismissed; then the load is reopened and cancelled again before anyone took it: nothing waits. Taken again and cancelled again, it waits anew, the old decision notwithstanding.
    expect(await decideNoPay(co, taken.id, "Paid on the phone", "Pat", at("2026-11-20"), W, null)).toEqual({ ok: true });
    await reopenCancelled({ loadId: taken.id, reason: "Back on" }, at("2026-11-21"), W, null);
    expect(await waiting()).toEqual([[arrived.loadNumber, "cancelled"]]);
    await prisma.assignment.create({ data: { loadId: taken.id, driverId: co, payKind: "flat", payRate: 800, status: "accepted" } });
    await prisma.load.update({ where: { id: taken.id }, data: { status: "accepted" } });
    await cancelLoad({ loadId: taken.id, reason: "broker_cancelled" } as never, at("2026-11-22"), W, null);
    expect(await waiting()).toEqual([[arrived.loadNumber, "cancelled"]]);
    await reopenCancelled({ loadId: taken.id, reason: "Back on" }, at("2026-11-23"), W, null);
    await prisma.assignment.create({ data: { loadId: taken.id, driverId: co, payKind: "flat", payRate: 800, status: "accepted" } });
    await prisma.load.update({ where: { id: taken.id }, data: { status: "accepted" } });
    await event(taken, "accepted", co, at("2026-11-24", 10));
    await cancelLoad({ loadId: taken.id, reason: "broker_cancelled" } as never, at("2026-11-25"), W, null);
    expect(await waiting()).toEqual([[arrived.loadNumber, "cancelled"], [taken.loadNumber, "cancelled"]]);
  });

  test("4.2: a TONU recorded on the desk waits for its driver, whoever else drove another load; a deleted load does not", async () => {
    const t = await load("accepted", co, {}, "accepted");
    await recordTonu({ loadId: t.id, reason: "shipper_not_ready", fee: 250 } as never, at("2026-11-20"), W, null);
    expect(await waiting()).toEqual([[t.loadNumber, "tonu"]]);
    expect(await waiting(w2)).toEqual([]);
    expect(await payItems(W, { terminal: "Houston" })).toEqual([]);
    expect(await payItems("other-w", {})).toEqual([]);
    await prisma.load.update({ where: { id: t.id }, data: { deletedAt: NOW } });
    expect(await waiting()).toEqual([]);
  });

  test("4.2: an untyped line from before does not clear it, and neither does another driver's line for the same load", async () => {
    const t = await load("tonu", co, { cancelledAt: at("2026-11-10") });
    await load("completed", co);
    await load("completed", w2);
    const mine = await start();
    expect(await fin(mine, [{ label: "TONU SR", amount: "100" }])).toMatchObject({ ok: true });
    expect(await waiting()).toEqual([[t.loadNumber, "tonu"]]);
    const other = await prisma.settlement.create({ data: { workspaceId: W, driverId: w2, number: "ST-9", status: "final", periodStart: at("2026-11-01"), periodEnd: at("2026-11-07"), total: 1, finalizedAt: NOW } });
    await prisma.settlementLine.create({ data: { workspaceId: W, settlementId: other.id, sort: 20000, kind: "adjustment", label: "x", amount: 1, loadId: t.id, adjustmentType: "other" } });
    expect(await waiting()).toEqual([[t.loadNumber, "tonu"]]);
  });
});
