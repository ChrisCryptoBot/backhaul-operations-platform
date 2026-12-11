import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { toCentralLocal } from "@/lib/zoned";
import { prisma } from "@/lib/db";
import { agingSummary, clearAgingCache, overdueInvoices } from "@/server/tl/aging";
import { clearAlertCache, getAlerts, getAlertsInTerminal, getLoadAlerts, RULE_CAP } from "@/server/tl/alerts";
import { recordAudit } from "@/server/tl/audit";
import { recordDriverResponse } from "@/server/tl/dispatch";
import { podStopsMissing } from "@/server/tl/documents";
import { startTrip } from "@/server/tl/execution";
import { clearLinkFlag } from "@/server/tl/link-flags";
import { listSignals, signalCounts, syncSignals } from "@/server/tl/signals";

/**
 * Alerts review (module 14), Phase 1: the list tells the truth. A workspace of its own.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/alerts-r14.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "ar14-w";
const NOW = new Date();
const days = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);

async function wipe() {
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspaceId: W } }, { driver: { workspaceId: W } }] } });
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.assignmentEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.signal.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

describe.skipIf(!run)("the Alerts list tells the truth", () => {
  let dallas = "";
  let memphis = "";
  let driverId = "";
  const load = (n: string, data: object = {}) => prisma.load.create({ data: { workspaceId: W, vehicleId: dallas, loadNumber: n, quotedRevenue: 1000, loadedMiles: 300, ...data } });
  const stop = (seq: number, role: string, more: object = {}) => ({ stopSequence: seq, stopType: role, stopRole: role, addressString: "Dallas, TX", referenceNumbers: ["1"], ...more });
  const of = async (id: string, scope: "open" | "all" = "all") => {
    clearAlertCache();
    return (await getAlerts(NOW, W, scope)).alerts.filter((a) => a.loadId === id);
  };

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "AR14 fleet", plan: "enterprise", timezone: "America/Chicago" } });
    dallas = (await prisma.vehicle.create({ data: { workspaceId: W, name: "AR14 Dallas", terminal: "Dallas" } })).id;
    memphis = (await prisma.vehicle.create({ data: { workspaceId: W, name: "AR14 Memphis", terminal: "Memphis" } })).id;
    driverId = (await prisma.driver.create({ data: { workspaceId: W, name: "Pat Rowe", terminal: "Dallas", licenseNeed: "none" } })).id;
  });
  beforeEach(() => {
    clearAlertCache();
    clearAgingCache();
  });
  afterAll(wipe);

  describe("1.1 delivered loads are read in full", () => {
    test("an old load with no proof of delivery is listed behind hundreds of newer deliveries, and its signal stays open", async () => {
      await prisma.load.createMany({ data: Array.from({ length: 600 }, (_, i) => ({ workspaceId: W, vehicleId: dallas, loadNumber: `AR-N${i}`, status: "completed", quotedRevenue: 1000, completedAt: days(1) })) });
      const old = await load("AR-OLD", { status: "completed", completedAt: days(30), paymentStatus: "invoiced", invoicedAt: days(1), payTermsDays: 30, stops: { create: [stop(1, "pickup"), stop(2, "delivery")] } });
      expect((await of(old.id)).map((a) => [a.code, a.level, a.message])).toEqual([["MISSING_POD", "warn", "Delivered 30 days ago and no proof of delivery is on file."]]);
      clearAlertCache();
      await syncSignals(NOW, W);
      clearAlertCache();
      await syncSignals(hours(1), W);
      expect(await prisma.signal.findFirst({ where: { workspaceId: W, loadId: old.id, code: "MISSING_POD" } })).toMatchObject({ status: "open" });
      const all = await getAlerts(NOW, W, "all");
      expect(all.alerts.filter((a) => a.code === "READY_TO_INVOICE")).toHaveLength(600);
      expect(all.capped).toEqual([]);
    });

    test("a rule past its cap says so, keeps the oldest, and clears no signal it did not read", async () => {
      const newest = await load("AR-NEWEST", { status: "completed", completedAt: days(0.5) });
      clearAlertCache();
      await syncSignals(NOW, W);
      await prisma.load.createMany({ data: Array.from({ length: RULE_CAP }, (_, i) => ({ workspaceId: W, vehicleId: dallas, loadNumber: `AR-C${i}`, status: "completed", quotedRevenue: 1000, completedAt: days(2) })) });
      clearAlertCache();
      const all = await getAlerts(NOW, W, "all");
      expect(all.capped).toEqual(["READY_TO_INVOICE"]);
      expect(all.byLoad.get(newest.id)).toBeUndefined();
      await syncSignals(NOW, W);
      expect(await prisma.signal.findFirst({ where: { workspaceId: W, loadId: newest.id, code: "READY_TO_INVOICE" } })).toMatchObject({ status: "open" });
      await prisma.load.deleteMany({ where: { workspaceId: W, OR: [{ loadNumber: { startsWith: "AR-C" } }, { loadNumber: { startsWith: "AR-N" } }] } });
    }, 60_000);

    test("the proof of delivery read agrees with the desk's own count, stop by stop", async () => {
      const done = (n: string, more: object = {}) => load(n, { status: "completed", completedAt: days(40), paymentStatus: "invoiced", stops: { create: [stop(1, "pickup"), stop(2, "delivery"), stop(3, "delivery")] }, ...more });
      const doc = (loadId: string, stopId: string | null) => prisma.loadDocument.create({ data: { workspaceId: W, loadId, stopId, kind: "pod", name: "pod.pdf", mime: "application/pdf", bytes: 1, sha256: `${loadId}${stopId}`, storageKey: `${loadId}${stopId}`, addedBy: "t" } });
      const none = await done("AR-P0");
      const one = await done("AR-P1");
      const whole = await done("AR-P2");
      const imported = await done("AR-P3", { channel: "import:x" });
      const paid = await done("AR-P4", { paymentStatus: "paid" });
      const said = await done("AR-P5", { closedWithoutPod: true, completedAt: days(2) });
      const recent = await done("AR-P6", { completedAt: days(5) });
      await doc(one.id, (await prisma.stop.findFirstOrThrow({ where: { loadId: one.id, stopSequence: 3 } })).id);
      await doc(whole.id, null);
      clearAlertCache();
      const pod = new Map((await getAlerts(NOW, W, "all")).alerts.filter((a) => a.code === "MISSING_POD").map((a) => [a.loadId, a.message]));
      const missing = await podStopsMissing([none.id, one.id, whole.id, imported.id], W);
      expect([missing.get(none.id), missing.get(one.id), missing.get(whole.id), missing.get(imported.id)]).toEqual([2, 1, 0, undefined]);
      expect(pod.get(none.id)).toMatch(/2 of 2 delivery stops/);
      expect(pod.get(one.id)).toMatch(/1 of 2 delivery stops/);
      for (const id of [whole.id, imported.id, paid.id, recent.id]) expect(pod.has(id)).toBe(false);
      expect(pod.get(said.id)).toBe("Closed without proof of delivery.");
    });

    test("detention is found on a load that is already invoiced, and not on one it was waived on", async () => {
      const waited = (n: string, more: object = {}) => load(n, { status: "completed", completedAt: days(10), paymentStatus: "invoiced", snapshotDetentionRate: 60, snapshotFreeGraceMinutes: 120, quotedRevenue: 1000, invoicedAmount: 1000, stops: { create: [stop(1, "pickup"), stop(2, "delivery", { waitMinutes: 240 })] }, ...more });
      const owed = await waited("AR-D1");
      const waived = await waited("AR-D2", { detentionWaivedAt: NOW });
      expect((await of(owed.id)).find((a) => a.code === "DETENTION_UNBILLED")?.message).toBe("$120.00 of detention can still be billed.");
      expect((await of(waived.id)).map((a) => a.code)).not.toContain("DETENTION_UNBILLED");
    });
  });

  test("1.7 overdue is the Invoices count: one for a shared invoice, one for a supplemental, inside the terminal", async () => {
    // Counted in calendar days on the carrier's clock, as the rule counts them: so many times 24 hours ago is a day short late in the evening when the clocks changed in between.
    const [y, m, d] = toCentralLocal(NOW.getTime(), "America/Chicago").slice(0, 10).split("-").map(Number) as [number, number, number];
    const billed = (ago: number) => new Date(Date.UTC(y, m - 1, d - ago, 18));
    const out = (n: string, more: object = {}) => load(n, { status: "completed", completedAt: days(60), paymentStatus: "invoiced", invoicedAt: billed(50), payTermsDays: 30, invoiceNumber: "INV-S", invoicedAmount: 1000, ...more });
    const lead = await out("AR-S1");
    const second = await out("AR-S2");
    const other = await out("AR-S3", { vehicleId: memphis, invoiceNumber: "INV-M" });
    const inv = await prisma.invoice.create({ data: { workspaceId: W, number: "INV-S", issuedAt: billed(50), termsDays: 30, total: 2000 } });
    await prisma.invoiceLoad.createMany({ data: [{ invoiceId: inv.id, loadId: lead.id, isLead: true }, { invoiceId: inv.id, loadId: second.id, isLead: false }] });
    await prisma.invoice.create({ data: { workspaceId: W, number: "INV-S-S1", issuedAt: billed(40), termsDays: 30, total: 150, supplementOfId: inv.id } });
    clearAlertCache();
    clearAgingCache();
    const mine = (await getAlerts(NOW, W, "all")).alerts.filter((a) => a.code === "INVOICE_OVERDUE" && a.loadNumber?.startsWith("AR-S"));
    expect(mine.map((a) => [a.loadNumber, a.message]).sort()).toEqual([
      ["AR-S1", "INV-S is 20 days past its terms."],
      ["AR-S1", "INV-S-S1 is 10 days past its terms."],
      ["AR-S3", "INV-M is 20 days past its terms."]
    ]);
    expect(new Set(mine.map((a) => a.key)).size).toBe(3);
    const every = (await getAlerts(NOW, W, "all")).alerts.filter((a) => a.code === "INVOICE_OVERDUE").length;
    expect(every).toBe((await agingSummary(NOW.getTime(), W)).overdueCount);
    const inDallas = (await getAlertsInTerminal(["Dallas"], NOW, W)).alerts.filter((a) => a.code === "INVOICE_OVERDUE").map((a) => a.loadId);
    expect(inDallas).not.toContain(other.id);
    expect(inDallas).toHaveLength((await agingSummary(NOW.getTime(), W, ["Dallas"])).overdueCount);
    // The load's own page says it too; the open-load counts never read it.
    clearAlertCache();
    expect((await getLoadAlerts(lead.id, NOW, W)).filter((a) => a.code === "INVOICE_OVERDUE")).toHaveLength(2);
    expect((await getAlerts(NOW, W, "open")).alerts.some((a) => a.code === "INVOICE_OVERDUE")).toBe(false);
    expect(await overdueInvoices(NOW.getTime(), W, null, second.id)).toEqual([]);
  });

  describe("1.6 a phone disagreement can be cleared", () => {
    const flag = (l: { id: string; loadNumber: string | null }, entity: "assignment" | "load", summary: string, at: Date) => recordAudit({ entity, action: "driver_link_flag", loadId: l.id, loadNumber: l.loadNumber, summary, at, workspaceId: W, actor: "Driver's phone" });
    // Read through the kept answer, never cleared by hand: pressing Handled has to move it (the page and the action do not share one copy of it).
    const linked = async (id: string) => (await getAlerts(NOW, W, "open")).alerts.filter((a) => a.loadId === id && a.code === "DRIVER_LINK_FLAG").map((a) => a.level);

    test("handled takes both kinds off, says who and why, and a newer flag shows again", async () => {
      const l = await load("AR-F1", { status: "in_progress", stops: { create: [stop(1, "pickup"), stop(2, "delivery")] } });
      await flag(l, "assignment", "The phone says delivered, but the desk could not record it.", hours(-2));
      await flag(l, "load", "The driver's phone says stop 2: waited 40 min (the desk has 20 min). The desk's entry was kept.", hours(-1));
      expect(await linked(l.id)).toEqual(["block", "warn"]);
      expect(await clearLinkFlag(l.id, " x ", NOW, W, null)).toMatchObject({ ok: false });
      expect(await clearLinkFlag(l.id, "Called Pat, all fine", NOW, W, ["Memphis"])).toEqual({ ok: false, error: "That load does not exist." });
      expect(await linked(l.id)).toEqual(["block", "warn"]);
      expect(await clearLinkFlag(l.id, "Called Pat, all fine", NOW, W, ["Dallas"])).toEqual({ ok: true });
      expect(await linked(l.id)).toEqual([]);
      const said = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, loadId: l.id, action: "driver_link_flag_cleared" } });
      expect(said).toMatchObject({ reason: "Called Pat, all fine", actor: "Dispatcher" });
      expect(await clearLinkFlag(l.id, "Again", NOW, W, null)).toMatchObject({ ok: false });
      await flag(l, "assignment", "The phone says something else.", hours(1));
      expect(await linked(l.id)).toEqual(["block"]);
    });

    test("a load that has closed or been deleted shows it for a week, and can be handled", async () => {
      const gone = await load("AR-F2", { status: "cancelled", deletedAt: NOW });
      const old = await load("AR-F3", { status: "completed", completedAt: days(9), paymentStatus: "paid" });
      await flag(gone, "assignment", "Pat's phone says they accepted it after the desk took the load off them.", hours(-1));
      await flag(old, "load", "The driver's phone sent a time for stop 1 after the load was invoiced; it was not applied.", days(8));
      expect((await of(gone.id, "open")).map((a) => a.message).join()).toContain("this load is deleted");
      expect(await linked(old.id)).toEqual([]);
      expect(await clearLinkFlag(gone.id, "They know", hours(0.1), W, null)).toEqual({ ok: true });
      expect(await linked(gone.id)).toEqual([]);
    });
  });

  test("1.8 what a customer owes is left out of Signals for someone without figures", async () => {
    clearAlertCache();
    clearAgingCache();
    await syncSignals(NOW, W);
    const codes = async (seesAr: boolean) => new Set((await listSignals({ level: null, page: 1 }, null, W, seesAr)).rows.map((s) => s.code));
    expect(await codes(true)).toContain("INVOICE_OVERDUE");
    const without = await codes(false);
    expect(without).not.toContain("INVOICE_OVERDUE");
    expect(without).not.toContain("DETENTION_UNBILLED");
    const all = await signalCounts(null, W, true);
    const some = await signalCounts(null, W, false);
    const hidden = await prisma.signal.count({ where: { workspaceId: W, status: "open", code: { in: ["INVOICE_OVERDUE", "DETENTION_UNBILLED"] } } });
    expect(hidden).toBeGreaterThan(0);
    expect(all.open - some.open).toBe(hidden);
  });

  test("1.9 what the driver's phone sent is the driver's, whoever's page took it in", async () => {
    const l = await load("AR-A1", { status: "draft", stops: { create: [stop(1, "pickup", { timeWindowEarliest: hours(1) }), stop(2, "delivery", { timeWindowEarliest: hours(9) })] } });
    await prisma.assignment.create({ data: { loadId: l.id, driverId, payKind: "cpm", payRate: 0.5, status: "dispatched", dispatchedAt: hours(-0.5) } });
    expect((await of(l.id, "open")).find((a) => a.code === "SENT_NO_ANSWER")?.level).toBe("block");
    await recordDriverResponse(l.id, "accepted", NOW, undefined, W, "phone", null);
    expect((await of(l.id, "open")).map((a) => a.code)).not.toContain("SENT_NO_ANSWER");
    const r = await startTrip(l.id, { arrivedAt: NOW.toLocaleString("sv-SE", { timeZone: "America/Chicago" }).slice(0, 16).replace(" ", "T"), waitMinutes: "", seal: "" }, NOW, W, "phone", null);
    expect(r).toEqual({ ok: true });
    const rows = await prisma.auditEvent.findMany({ where: { workspaceId: W, loadId: l.id, action: { in: ["accepted", "trip_started"] } } });
    expect(rows.map((x) => x.actor)).toEqual(["Driver's phone", "Driver's phone"]);
  });
});
