import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { openSuggestions } from "@/lib/pay-items";
import { listPayroll } from "@/server/partners/payroll";
import { setPercentCovers } from "@/server/tl/fleet";
import { payItemRates, savePayItems } from "@/server/tl/pay-items";
import { setWorkspacePaySettings } from "@/server/tl/pay-settings";
import { receiptQueue } from "@/server/tl/receipts";
import { allowWithoutPod, finalizeSettlement, getSettlement, listSettlements, saveDraft, startSettlement, unsettledByDriver, type Draft } from "@/server/tl/settlement";

/**
 * Settlements plan 4.4 to 4.7 on a database: hours nobody entered, what looks paid twice, delivery papers and the 15 days, and what a percent and the fleet's rates make of a load.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/settlement-papers.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "sp-w";
const NOW = new Date("2026-11-29T18:00:00Z");
const at = (d: string, h = 18) => new Date(`${d}T${String(h).padStart(2, "0")}:00:00Z`);
const WEEK = { start: "2026-11-16", end: "2026-11-22" };

async function wipe() {
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.driverReceipt.deleteMany({ where: { workspaceId: W } });
  await prisma.fuelTransaction.deleteMany({ where: { workspaceId: W } });
  await prisma.invoice.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLine.deleteMany({ where: { workspaceId: W } });
  await prisma.settlementLoad.deleteMany({ where: { settlement: { workspaceId: W } } });
  await prisma.settlement.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { load: { workspaceId: W } } });
  await prisma.load.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("hours, papers, repeats and extras", () => {
  let co = "";
  let w2 = "";
  let n = 0;
  type Pay = { payKind?: string; payRate?: number; payEstimate?: number };
  const load = (driverId: string, o: Record<string, unknown> = {}, pay: Pay = {}) =>
    prisma.load.create({ data: { workspaceId: W, loadNumber: `SP-${++n}`, status: "completed", quotedRevenue: 2000, loadedMiles: 500, completedAt: at("2026-11-18"), stops: { create: [{ stopSequence: 1, stopType: "pickup", addressString: "Dallas, TX" }, { stopSequence: 2, stopType: "delivery", addressString: "Tulsa, OK" }] }, assignment: { create: { driverId, payKind: "flat", payRate: 800, status: "completed", ...pay } }, ...o } as never });
  const start = async (driverId = co, week = WEEK) => {
    const s = await startSettlement({ driverId, ...week }, NOW, W, null);
    if (!s.ok) throw new Error(JSON.stringify(s));
    return s.id;
  };
  const view = async (id: string) => (await getSettlement(id, W))!;
  const fin = (id: string, draft: Partial<Draft> = {}, estimate = false) => finalizeSettlement(id, { hours: {}, adjustments: [], ...draft }, NOW, W, null, false, null, estimate);
  const pod = (loadId: string, createdAt: Date, kind = "pod") => prisma.loadDocument.create({ data: { workspaceId: W, loadId, kind, name: "pod.pdf", mime: "application/pdf", bytes: 1, sha256: `${++n}`, storageKey: `sp/${n}`, addedBy: "t", createdAt } });
  const bill = (loadId: string, lines: Array<[string, number]>, status = "open") => prisma.invoice.create({ data: { workspaceId: W, number: `SP-I-${++n}`, kind: "invoice", status, billToName: "Acme", issuedAt: NOW, termsDays: 30, total: 1, lines: { create: lines.map(([kind, amount], sort) => ({ loadId, kind, label: kind, amount, sort })) } } });
  const receipt = (o: Record<string, unknown> = {}) => prisma.driverReceipt.create({ data: { workspaceId: W, driverId: co, bridgeId: `sp-${++n}`, kind: "lumper", amount: 90, spentOn: new Date("2026-11-17"), sentAt: at("2026-11-17"), ...o } as never });

  beforeAll(wipe);
  beforeEach(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "SP desk", plan: "enterprise", timezone: "America/Chicago" } });
    co = (await prisma.driver.create({ data: { workspaceId: W, name: "Carl Contractor", terminal: "Dallas", payArrangement: "contractor", tinLast4: "1234", tinStatus: "verified", payrollEmployeeId: "C-1" } })).id;
    w2 = (await prisma.driver.create({ data: { workspaceId: W, name: "Wanda W2", terminal: "Dallas", payArrangement: "company", payrollEmployeeId: "E-1" } })).id;
  });
  afterAll(wipe);

  test("4.4: a contractor's estimate needs the tick, recorded; a company driver's is refused until hours are typed, and the owed list says so", async () => {
    const hourly = { payKind: "hourly", payRate: 25, payEstimate: 200 };
    await load(co, {}, hourly);
    const l = await load(w2, {}, hourly);
    const owed = await unsettledByDriver(W, NOW);
    expect(owed.find((u) => u.driverId === co)).toMatchObject({ amount: 200, hourlyWithoutHours: 0 });
    expect(owed.find((u) => u.driverId === w2)).toMatchObject({ amount: 0, hourlyWithoutHours: 1 });
    const id = await start();
    expect((await view(id)).statement).toMatchObject({ total: 200, needsEstimateOk: true });
    expect(await fin(id)).toMatchObject({ ok: false, error: expect.stringContaining("estimated hours") });
    expect(await fin(id, {}, true)).toMatchObject({ ok: true });
    expect((await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "statement_finalized" } })).after).toMatchObject({ "Estimated hours": "Confirmed" });
    const theirs = await start(w2);
    expect(await fin(theirs, {}, true)).toMatchObject({ ok: false, error: expect.stringContaining("Enter the hours") });
    expect(await fin(theirs, { hours: { [l.id]: "9" } })).toMatchObject({ ok: true });
    expect((await view(theirs)).statement.total).toBe(225);
  });

  test("4.5: the same trip twice, a receipt sent twice, fuel the card paid for and an open claim are each said, and none stops it", async () => {
    const trip = { scheduledDate: new Date("2026-11-16"), originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK" };
    const first = await load(co, trip);
    expect(await fin(await start())).toMatchObject({ ok: true });
    const again = await load(co, trip);
    const other = await load(co, { ...trip, quotedRevenue: 2100 }); // the same lane at another rate is another trip
    await prisma.loadClaim.create({ data: { workspaceId: W, claimNumber: "CL-0001", loadId: other.id, type: "damage", ackBy: NOW, decideBy: NOW } });
    const truck = await prisma.vehicle.create({ data: { workspaceId: W, name: "T-1" } as never });
    await prisma.driver.update({ where: { id: co }, data: { assignedVehicleId: truck.id } });
    await prisma.fuelTransaction.create({ data: { workspaceId: W, provider: "wex", externalId: `sp-${++n}`, vehicleId: truck.id, postedAt: at("2026-11-17", 20), location: "Pilot 12", amount: 412.6 } });
    await receipt({ state: "approved", decidedAt: NOW });
    const twin = await receipt({ spentOn: new Date("2026-11-19"), sentAt: at("2026-11-19") });
    const fuel = await receipt({ kind: "fuel", amount: 413 });
    await receipt({ kind: "tolls", amount: 12 });
    const q = await receiptQueue(W, null);
    expect(Object.fromEntries(q.waiting.filter((r) => r.looksLike).map((r) => [r.id, r.looksLike!.full]))).toEqual({ [twin.id]: "Looks like a receipt already sent on Nov 17", [fuel.id]: "Looks like a fuel card purchase that day ($412.60, Pilot 12)" });
    await prisma.driverReceipt.updateMany({ where: { workspaceId: W, state: "submitted" }, data: { state: "approved", decidedAt: NOW } });
    const id = await start();
    const notes = (await view(id)).notes.join("\n");
    expect(notes).toContain(`${again.loadNumber} looks like ${first.loadNumber}, paid on ST-0001`);
    expect(notes).toContain("already sent for Nov 17");
    expect(notes).toContain("the card already paid for it");
    expect(notes).toContain(`${other.loadNumber} has an open claim (damage)`);
    expect(notes.split("\n")).toHaveLength(4);
    expect(await fin(id)).toMatchObject({ ok: true });
  });

  test("4.5: two like trips on one draft; a declined receipt, one eight days off, and a closed claim are not said", async () => {
    const trip = { scheduledDate: new Date("2026-11-16"), originAddress: "Dallas, TX", destinationAddress: "Tulsa, OK" };
    await load(co, trip);
    const b = await load(co, trip);
    await prisma.loadClaim.create({ data: { workspaceId: W, claimNumber: "CL-0002", loadId: b.id, type: "damage", ackBy: NOW, decideBy: NOW, status: "paid" } });
    await receipt({ state: "declined" });
    await receipt({ state: "approved", decidedAt: NOW, spentOn: new Date("2026-11-09"), sentAt: at("2026-11-09") });
    await receipt({ state: "approved", decidedAt: NOW, spentOn: new Date("2026-11-18"), sentAt: at("2026-11-18") });
    const notes = (await view(await start())).notes;
    expect(notes).toEqual([expect.stringContaining("look like one trip entered twice")]);
  });

  test("4.5: escrow going back says the claims open on what they hauled, whenever it was", async () => {
    const old = await load(co, { completedAt: at("2026-09-01") });
    await load(co);
    await prisma.loadClaim.create({ data: { workspaceId: W, claimNumber: "CL-0003", loadId: old.id, type: "shortage", ackBy: NOW, decideBy: NOW, status: "acknowledged" } });
    await prisma.driverLedgerEntry.create({ data: { workspaceId: W, driverId: co, kind: "escrow", label: "Escrow", amount: -500, createdAt: at("2026-10-01") } });
    const v = await view(await start());
    expect(v.escrowHeldCents).toBe(50000);
    expect(v.releaseNote).toContain(old.loadNumber!);
  });

  test("4.6: delivered without a POD is said; the hold keeps a contractor's off every list until one is filed, and never a company driver's", async () => {
    const l = await load(co, { closedWithoutPod: true });
    await load(w2, { closedWithoutPod: true });
    const id = await start();
    expect((await view(id)).statement.cautions.join(" ")).toContain("no proof of delivery");
    expect((await unsettledByDriver(W, NOW)).find((u) => u.driverId === co)).toMatchObject({ loads: 1, held: 0 });
    expect(await setWorkspacePaySettings({ podHold: "on" }, NOW, W)).toEqual({ ok: true, changed: true });
    const v = await view(id);
    expect([v.loads.length, v.held.map((x) => x.loadId), v.statement.total]).toEqual([0, [l.id], 0]);
    const owed = await unsettledByDriver(W, NOW);
    expect(owed.find((u) => u.driverId === co)).toMatchObject({ loads: 0, held: 1, amount: 0 });
    expect(owed.find((u) => u.driverId === w2)).toMatchObject({ loads: 1, held: 0, amount: 800 });
    expect((await listSettlements(W, { status: "draft" }))[0]!.total).toBe(0);
    // A picture that is not the proof of delivery is not it.
    await pod(l.id, NOW, "bol");
    expect((await view(id)).held).toHaveLength(1);
    await pod(l.id, NOW);
    expect((await view(id)).statement.total).toBe(800);
    expect((await unsettledByDriver(W, NOW)).find((u) => u.driverId === co)).toMatchObject({ loads: 1, held: 0 });
  });

  test("4.6: an override needs a reason and the right terminal, is audited, and pays that load only; a held load alone still starts a statement", async () => {
    await setWorkspacePaySettings({ podHold: "on" }, NOW, W);
    const l = await load(co, { closedWithoutPod: true });
    await load(co, { closedWithoutPod: true });
    const id = await start();
    expect(await allowWithoutPod(id, l.id, " x ", "Pat", NOW, W, null)).toMatchObject({ ok: false });
    expect(await allowWithoutPod(id, l.id, "Receiver confirmed", "Pat", NOW, W, ["Houston"])).toMatchObject({ ok: false });
    expect(await allowWithoutPod(id, "nope", "Receiver confirmed", "Pat", NOW, W, null)).toMatchObject({ ok: false });
    expect(await allowWithoutPod(id, l.id, "Receiver confirmed", "Pat", NOW, W, null)).toMatchObject({ ok: true });
    expect(await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "pod_override" } })).toMatchObject({ loadId: l.id, reason: "Receiver confirmed", summary: expect.stringContaining("by Pat") });
    const v = await view(id);
    expect([v.statement.total, v.held.length]).toEqual([800, 1]);
    expect(await allowWithoutPod(id, l.id, "Receiver confirmed", "Pat", NOW, W, null)).toMatchObject({ ok: false });
    expect(await fin(id)).toMatchObject({ ok: true });
    expect((await unsettledByDriver(W, NOW))[0]).toMatchObject({ loads: 0, held: 1 });
  });

  test("4.6: a TONU is never held; a relay's earlier leg does not wait on the delivering driver's papers", async () => {
    await setWorkspacePaySettings({ podHold: "on" }, NOW, W);
    const t = await prisma.load.create({ data: { workspaceId: W, loadNumber: "SP-T", status: "tonu", quotedRevenue: 1000, loadedMiles: 500, closedWithoutPod: true, cancelledAt: at("2026-11-18"), assignment: { create: { driverId: co, payKind: "flat", payRate: 1, status: "completed" } } } as never });
    const r = await load(co, { closedWithoutPod: true, assignment: undefined });
    for (const [seq, driverId] of [[1, co], [2, w2]] as const) await prisma.loadLeg.create({ data: { workspaceId: W, loadId: r.id, seq, kind: "haul", status: "closed", driverId, payKind: "flat", payRate: 300, startedAt: at("2026-11-17"), endedAt: at("2026-11-18"), milesDriven: 100, milesSource: "eld" } });
    const id = await start();
    const v = await view(id);
    expect(v.held).toEqual([]);
    expect(v.toDecide.map((i) => i.loadId)).toEqual([t.id]);
    expect(v.statement.total).toBe(300);
    expect((await unsettledByDriver(W, NOW)).find((u) => u.driverId === co)).toMatchObject({ loads: 1, held: 0, amount: 300 });
  });

  test("4.6: the 15 days run from the earliest papers on it, for a contractor; a company driver's from the finalize", async () => {
    await load(co, { completedAt: at("2026-11-12") });
    const late = await load(co, { completedAt: at("2026-11-13"), closedWithoutPod: true });
    await pod(late.id, at("2026-11-25"));
    await load(w2, { completedAt: at("2026-11-12") });
    const WK = { start: "2026-11-09", end: "2026-11-15" };
    const mine = await start(co, WK);
    const theirs = await start(w2, WK);
    expect(await fin(mine)).toMatchObject({ ok: true });
    expect(await fin(theirs)).toMatchObject({ ok: true });
    expect((await prisma.settlement.findUniqueOrThrow({ where: { id: mine } })).payClockFrom).toEqual(at("2026-11-12"));
    expect((await prisma.settlement.findUniqueOrThrow({ where: { id: theirs } })).payClockFrom).toBeNull();
    const rows = (await listPayroll({ filter: "all", now: NOW }, W)).rows;
    expect(rows.find((r) => r.id === mine)!.age!.days).toBeGreaterThan(14);
    expect(rows.find((r) => r.id === theirs)!.age!.days).toBe(0);
  });

  test("4.7: a 4 h 30 min wait is suggested, not added; added it finalizes as a typed line, and is not suggested again after a later statement", async () => {
    const l = await load(co, { stops: { create: [{ stopSequence: 1, stopType: "pickup", addressString: "Dallas, TX", waitMinutes: 270 }, { stopSequence: 2, stopType: "delivery", addressString: "Tulsa, OK" }] } });
    const id = await start();
    const v = await view(id);
    expect(v.suggestions.map((s) => s.text)).toEqual(["Detention 2.5 h × $35.00 = $87.50"]);
    expect(v.statement.total).toBe(800);
    const s = v.suggestions[0]!;
    const rows = [{ label: s.note, amount: s.amount.toFixed(2), type: s.type, loadId: s.loadId }];
    expect(openSuggestions(v.suggestions, [{ loadId: l.id, hourly: false, covers: [] }], rows)).toEqual([]);
    expect(await fin(id, { adjustments: rows })).toMatchObject({ ok: true });
    expect(await prisma.settlementLine.findFirstOrThrow({ where: { settlementId: id, kind: "adjustment" } })).toMatchObject({ adjustmentType: "detention", loadId: l.id });
    expect((await view(id)).statement.total).toBe(887.5);
  });

  test("4.7: the fleet's rates: defaults, saved with their audit, refused when wrong", async () => {
    expect((await payItemRates(W)).map((r) => r.amountCents)).toEqual([3500, 12500, 4000, 5000]);
    const form = { detention: { amount: "40", hours: "1" }, layover: { amount: "125" }, extra_stop: { amount: "0" }, tarp: { amount: "50" } };
    expect(await savePayItems(form, NOW, W)).toEqual({ ok: true, changed: true });
    expect(await savePayItems(form, NOW, W)).toEqual({ ok: true, changed: false });
    expect((await payItemRates(W))[0]).toEqual({ item: "detention", amountCents: 4000, afterMinutes: 60 });
    expect(await savePayItems({ ...form, tarp: { amount: "x" } }, NOW, W)).toMatchObject({ ok: false });
    expect((await prisma.auditEvent.findMany({ where: { workspaceId: W, action: "pay_settings_changed" } })).map((a) => a.summary)).toEqual([expect.stringContaining("detention $40.00 an hour after 1 h")]);
  });

  test("Q-B: the fleet's setting, the driver's agreement and the line's own ticks decide what a percent covers; voided bills never count", async () => {
    const l = await load(co, { brokerName: "Acme" }, { payKind: "percent", payRate: 25 });
    await bill(l.id, [["linehaul", 2000], ["detention", 300], ["lumper", 100]]);
    await bill(l.id, [["detention", 999]], "void");
    const id = await start();
    const total = async () => (await view(id)).statement.total;
    expect(await total()).toBe(500);
    expect(await setWorkspacePaySettings({ percentCovers: "detention" }, NOW, W)).toEqual({ ok: true, changed: true });
    expect(await total()).toBe(575);
    expect((await unsettledByDriver(W, NOW))[0]).toMatchObject({ amount: 575 });
    expect((await listSettlements(W, { status: "draft" }))[0]!.total).toBe(575);
    expect(await setPercentCovers(co, "detention,lumper", NOW, W, ["Houston"])).toMatchObject({ ok: false });
    expect(await setPercentCovers(co, "detention,lumper", NOW, W, null)).toEqual({ ok: true });
    expect(await total()).toBe(600);
    expect(await setPercentCovers(co, "", NOW, W, null)).toEqual({ ok: true });
    expect(await total()).toBe(500);
    // This statement only: ticked on the line, kept with the draft, and frozen with how it was worked out.
    const draft = { hours: {}, adjustments: [], percent: { [l.id]: ["lumper" as const], elsewhere: ["detention" as const] } };
    expect(await saveDraft(id, draft, W, null)).toMatchObject({ ok: true });
    expect((await view(id)).percent).toEqual({ [l.id]: ["lumper"] });
    expect(await total()).toBe(525);
    expect((await unsettledByDriver(W, NOW))[0]).toMatchObject({ amount: 500 });
    expect(await fin(id, { percent: draft.percent })).toMatchObject({ ok: true });
    expect((await view(id)).statement.lines[0]).toMatchObject({ amount: 525, basis: "25% of $2,100.00 (with lumper)" });
    expect((await prisma.auditEvent.findMany({ where: { workspaceId: W, action: "percent_covers_set" } }))).toHaveLength(2);
  });
});
