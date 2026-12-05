import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { assignDriver, dispatchLoad, DispatchError, recordDriverResponse, unassignLoad } from "@/server/tl/dispatch";
import { invoiceLoad, markLoadPaid } from "@/server/tl/invoicing";
import { listAudit, listLoadAudit } from "@/server/tl/audit";
import { searchDesk } from "@/server/tl/search";
import { getAlerts } from "@/server/tl/alerts";
import { listBoardRows } from "@/server/tl/queries";
import { getPlannerData } from "@/server/tl/planner";
import { stopClocksOf } from "@/server/tl/stop-clock";
import { saveLoadDetails } from "@/server/tl/edit";
import { startTrip } from "@/server/tl/execution";
import { toEditValues } from "@/lib/load-edit";

/**
 * Needs a seeded database (see tl-dispatch.integration.test.ts). Creates its own driver and loads, and removes them
 * and their audit events afterwards, so the demo data is left as the seed wrote it.
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const WS = "demo-workspace";
const H = 3_600_000;
const D = 86_400_000;

describe.skipIf(!run)("audit trail, unassign and the double-booking guard", () => {
  const loadIds: string[] = [];
  let driverId = "";
  const base = Date.now() + 20 * D; // far enough out that no seeded load overlaps

  async function makeLoad(loadNumber: string, startMs: number, endMs: number, over: Record<string, unknown> = {}) {
    const l = await prisma.load.create({
      data: {
        workspaceId: WS,
        loadNumber,
        status: "draft",
        brokerName: "Audit Test Broker",
        originAddress: "Dallas, TX",
        destinationAddress: "Tulsa, OK",
        loadedMiles: 260,
        quotedRevenue: 700,
        stops: {
          create: [
            { stopSequence: 1, stopType: "pickup", addressString: "Dallas, TX", timeWindowEarliest: new Date(startMs), timeWindowLatest: new Date(startMs + 2 * H), referenceNumbers: ["PU-T"] },
            { stopSequence: 2, stopType: "delivery", addressString: "Tulsa, OK", timeWindowEarliest: new Date(endMs - 2 * H), timeWindowLatest: new Date(endMs), referenceNumbers: ["DEL-T"] }
          ]
        },
        ...over
      }
    });
    loadIds.push(l.id);
    return l;
  }

  beforeAll(async () => {
    driverId = (await prisma.driver.create({ data: { workspaceId: WS, name: "Audit Test Driver", cdlExpiry: new Date(Date.now() + 400 * D), medicalCardExpiry: new Date(Date.now() + 400 * D) } })).id;
  });

  afterAll(async () => {
    await prisma.assignmentEvent.deleteMany({ where: { loadId: { in: loadIds } } });
    await prisma.auditEvent.deleteMany({ where: { loadId: { in: loadIds } } });
    await prisma.load.deleteMany({ where: { id: { in: loadIds } } }); // assignments cascade
    await prisma.driver.delete({ where: { id: driverId } });
  });

  test("assign, send, refuse a silent unassign, then unassign with a reason: each leaves one event, in order", async () => {
    const l = await makeLoad("AUD-1", base, base + D);
    await assignDriver({ loadId: l.id, driverId, pay: { kind: "cpm", rate: 0.65 } });
    await dispatchLoad(l.id);

    await expect(unassignLoad(l.id, "")).rejects.toMatchObject({ code: "reason_required" });
    expect(await prisma.assignment.count({ where: { loadId: l.id } })).toBe(1);

    await unassignLoad(l.id, "Driver called out sick", undefined, undefined, undefined, "HOS_TIMEOUT");
    expect(await prisma.assignment.count({ where: { loadId: l.id } })).toBe(0);
    expect((await prisma.load.findUniqueOrThrow({ where: { id: l.id } })).status).toBe("draft");

    const feed = (await listLoadAudit(l.id)).reverse();
    expect(feed.map((e) => e.action)).toEqual(["assigned", "sent", "unassigned"]);
    expect(feed[0]!.after).toMatchObject({ Driver: "Audit Test Driver", Pay: "$0.65/mi" });
    expect(feed[2]).toMatchObject({ reason: "Out of hours: Driver called out sick", before: { Driver: "Audit Test Driver", Status: "Sent, waiting" }, after: { Status: "Needs a driver" } });
  });

  test("changing the driver or pay is recorded as a before and after", async () => {
    const l = await makeLoad("AUD-2", base + 5 * D, base + 6 * D);
    await assignDriver({ loadId: l.id, driverId, pay: { kind: "cpm", rate: 0.6 } });
    await assignDriver({ loadId: l.id, driverId, pay: { kind: "flat", rate: 420 } });
    const [latest] = await listLoadAudit(l.id);
    expect(latest).toMatchObject({ action: "reassigned", before: { Pay: "$0.60/mi" }, after: { Pay: "Flat $420.00" } });
  });

  test("a driver cannot be put on two loads at the same time without a reason", async () => {
    const a = await makeLoad("AUD-3A", base + 10 * D, base + 11 * D);
    const b = await makeLoad("AUD-3B", base + 10 * D + 6 * H, base + 12 * D); // starts while A is still running
    const c = await makeLoad("AUD-3C", base + 11 * D, base + 12 * D); // starts as A ends: fine
    await assignDriver({ loadId: a.id, driverId, pay: { kind: "flat", rate: 400 } });

    await expect(assignDriver({ loadId: b.id, driverId, pay: { kind: "flat", rate: 400 } })).rejects.toMatchObject({ code: "reasons_needed", needs: [expect.objectContaining({ code: "double_booked" })] });
    expect(await prisma.assignment.count({ where: { loadId: b.id } })).toBe(0);

    await assignDriver({ loadId: c.id, driverId, pay: { kind: "flat", rate: 400 } });

    await assignDriver({ loadId: b.id, driverId, pay: { kind: "flat", rate: 400 }, overrideReason: "Team run, second seat" });
    const [ev] = await listLoadAudit(b.id);
    // The reason is kept beside the condition it answers (src/lib/assign-reasons.ts).
    expect(ev).toMatchObject({ action: "assigned", reason: "Double-booked: Team run, second seat" });
    expect(ev!.summary).toContain("double-booked on purpose");

    const alerts = (await getAlerts()).alerts.filter((x) => x.code === "DOUBLE_BOOKED" && [a.id, b.id].includes(x.loadId));
    expect(alerts.map((x) => x.loadId).sort()).toEqual([a.id, b.id].sort());
  });

  test("a decline is recorded with the load back on the board as assignable", async () => {
    const l = await makeLoad("AUD-4", base + 20 * D, base + 21 * D);
    await assignDriver({ loadId: l.id, driverId, pay: { kind: "flat", rate: 350 } });
    await dispatchLoad(l.id);
    await recordDriverResponse(l.id, "declined", new Date(), "Out of hours");
    const feed = await listLoadAudit(l.id);
    expect(feed[0]).toMatchObject({ action: "declined", reason: "Out of hours" });
    // Who gave the answer is on the record: here the dispatcher answered for the driver.
    expect(feed[0]!.summary).toContain("answered for them by the dispatcher");
    await unassignLoad(l.id, null); // a declined assignment needs no reason to clear
    expect(await prisma.assignment.count({ where: { loadId: l.id } })).toBe(0);
  });

  test("an answer that came from the driver's phone is recorded as theirs", async () => {
    const l = await makeLoad("AUD-4B", base + 22 * D, base + 23 * D);
    await assignDriver({ loadId: l.id, driverId, pay: { kind: "flat", rate: 350 } });
    await dispatchLoad(l.id);
    await recordDriverResponse(l.id, "accepted", new Date(), undefined, undefined, "phone");
    const feed = await listLoadAudit(l.id);
    expect(feed[0]!.summary).toContain("accepted on their phone");
    expect(feed[0]!.summary).not.toContain("answered for them");
  });

  test("the board and the planner know the clock at an Eastern dock", async () => {
    const start = base + 90 * D;
    const l = await makeLoad("AUD-ZONE", start, start + D, {
      stops: {
        create: [
          { stopSequence: 1, stopType: "pickup", addressString: "Boston, MA", timeWindowEarliest: new Date(start), timeWindowLatest: new Date(start + 2 * H), referenceNumbers: ["PU-Z"] },
          { stopSequence: 2, stopType: "delivery", addressString: "Dallas, TX", timeWindowEarliest: new Date(start + D - 2 * H), timeWindowLatest: new Date(start + D), referenceNumbers: ["DEL-Z"] }
        ]
      }
    });
    const made = l;
    const row = (await listBoardRows(WS)).find((r) => r.id === made.id);
    expect(row?.pickupZone).toBe("America/New_York");
    expect(row?.pickupAt?.getTime()).toBe(start);
    const plan = await getPlannerData(start - D, Date.now(), 7, WS);
    const item = [...plan.tray.flat()].find((i) => i.loadId === made.id);
    expect(item?.startZone).toBe("America/New_York");
    expect(item?.endZone).toBe("America/Chicago");
  });

  test("a time typed for an Eastern stop is read on Eastern time, and an unchanged edit form moves nothing", async () => {
    const start = base + 100 * D;
    const l = await makeLoad("AUD-TYPED", start, start + D, {
      stops: {
        create: [
          { stopSequence: 1, stopType: "pickup", addressString: "Boston, MA", timeWindowEarliest: new Date(start), timeWindowLatest: new Date(start + 2 * H), referenceNumbers: ["PU-T"] },
          { stopSequence: 2, stopType: "delivery", addressString: "Dallas, TX", timeWindowEarliest: new Date(start + D - 2 * H), timeWindowLatest: new Date(start + D), referenceNumbers: ["DEL-T"] }
        ]
      }
    });
    // A load made on the desk today is linked to its customer record; without the link the first save makes one, which is a change.
    const customer = (await prisma.customer.findFirst({ where: { workspaceId: WS, name: { equals: "Audit Test Broker", mode: "insensitive" } } })) ?? (await prisma.customer.create({ data: { workspaceId: WS, name: "Audit Test Broker" } }));
    await prisma.load.update({ where: { id: l.id }, data: { customerId: customer.id } });
    // The edit form shows the window on each stop's own clock and reads it back the same: saving with nothing changed changes nothing.
    const stored = await prisma.load.findUniqueOrThrow({ where: { id: l.id }, include: { stops: { orderBy: { stopSequence: "asc" } } } });
    const clocks = await stopClocksOf(l.id, WS);
    expect(clocks.map((c) => c.zone)).toEqual(["America/New_York", "America/Chicago"]);
    const form = toEditValues(stored, Object.fromEntries(clocks.map((c) => [c.id, c.zone])));
    expect(await saveLoadDetails(l.id, form)).toMatchObject({ ok: true, changed: false });
    // A pickup typed as 8:00 for the Boston dock is 13:00 UTC in January.
    await assignDriver({ loadId: l.id, driverId, pay: { kind: "flat", rate: 350 } });
    await dispatchLoad(l.id);
    await recordDriverResponse(l.id, "accepted");
    expect(await startTrip(l.id, { arrivedAt: "2026-01-15T08:00", waitMinutes: "", seal: "" })).toEqual({ ok: true });
    const pickup = await prisma.stop.findFirstOrThrow({ where: { loadId: l.id, stopSequence: 1 } });
    expect(pickup.arrivedAt!.toISOString()).toBe("2026-01-15T13:00:00.000Z");
  });

  test("the alerts say when their read of delivered loads was cut short", async () => {
    const out = await getAlerts();
    expect(out).toMatchObject({ capped: expect.any(Boolean), cap: 500 });
  });

  test("a load that is on the road cannot be unassigned", async () => {
    const l = await makeLoad("AUD-5", base + 30 * D, base + 31 * D);
    await assignDriver({ loadId: l.id, driverId, pay: { kind: "flat", rate: 350 } });
    await prisma.load.update({ where: { id: l.id }, data: { status: "in_progress" } });
    await expect(unassignLoad(l.id, "x".repeat(5))).rejects.toBeInstanceOf(DispatchError);
  });

  test("invoicing and payment leave events, and the audit list filters by group and text", async () => {
    const l = await makeLoad("AUD-6", base + 40 * D, base + 41 * D, { status: "completed", completedAt: new Date(), actualRevenue: 700, payTermsDays: 30 });
    expect(await invoiceLoad(l.id)).toMatchObject({ ok: true });
    expect(await invoiceLoad(l.id)).toMatchObject({ ok: false }); // already invoiced
    expect(await markLoadPaid(l.id)).toEqual({ ok: true });
    expect((await listLoadAudit(l.id)).map((e) => e.action)).toEqual(["paid", "invoiced"]);

    const money = await listAudit({ group: "money", q: "AUD-6" });
    expect(money.rows.map((e) => e.action).sort()).toEqual(["invoiced", "paid"]);
    expect(money.total).toBe(2);
    expect((await listAudit({ group: "intake", q: "AUD-6" })).total).toBe(0);
  });

  test("search finds the load by number, the driver by name, and the broker", async () => {
    const hits = await searchDesk("AUD-1");
    expect(hits.some((h) => h.kind === "load" && h.label === "AUD-1")).toBe(true);
    expect((await searchDesk("Audit Test Dri")).some((h) => h.kind === "driver")).toBe(true);
    expect((await searchDesk("Audit Test Br")).some((h) => h.kind === "broker" && h.href.startsWith("/loads?q="))).toBe(true);
    expect(await searchDesk("a")).toEqual([]);
  });
});
