import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import { daysUntil, iftaDueDate, quarterOf } from "@/lib/ifta-return";
import { toCentralLocal } from "@/lib/zoned";
import { clearAlertCache, getAlerts, getAlertsInTerminal } from "@/server/tl/alerts";
import { listSignals, signalCounts, syncSignals } from "@/server/tl/signals";

/**
 * Alerts review (module 14), Phase 5: the things the desk could not spot before. Each is raised and cleared once; a Dallas person never sees Memphis's trailer or driver, nor a whole-fleet one;
 * the rail's block count equals the Block tab; a sync keeps every one, and tells of the ones about a driver or a trailer against that driver or trailer. A workspace of its own.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/alerts-p5.integration.test.ts
 */
vi.mock("next/headers", () => ({ cookies: () => ({ get: () => undefined }), headers: () => new Headers() }));

const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "p5-alerts-w";
const TZ = "America/Chicago";
const NOW = new Date();
const H = 3_600_000;
const D = 86_400_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const FAR = at(400 * D);

async function wipe() {
  await prisma.driverLedgerEntry.deleteMany({ where: { workspaceId: W } });
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspaceId: W } }, { driver: { workspaceId: W } }] } });
  await prisma.deskNotice.deleteMany({ where: { workspaceId: W } });
  await prisma.signal.deleteMany({ where: { workspaceId: W } });
  await prisma.auditEvent.deleteMany({ where: { workspaceId: W } });
  await prisma.workspace.deleteMany({ where: { id: W } });
}

/** Last quarter, the way the rule reads it, and whether its return is inside the 14-day window today. */
function lastQuarter() {
  const [y, q] = quarterOf(NOW, TZ).split("-Q").map((x) => parseInt(x, 10)) as [number, number];
  const last = q === 1 ? `${y - 1}-Q4` : `${y}-Q${q - 1}`;
  return { last, due: daysUntil(iftaDueDate(last)!, toCentralLocal(NOW.getTime(), TZ).slice(0, 10)) <= 14 };
}

describe.skipIf(!run)("Phase 5: the new alerts", () => {
  const id = { dTruck: "", mTruck: "", holder: "", dIdle: "", mIdle: "", dWait: "", mWait: "", refused: "", gone: "", road: "", done: "", dTrailer: "", mTrailer: "", dThread: "", mThread: "", outbox: "" };
  const keys = () => ({
    off: `${id.road}:OFF_DUTY_BOOKED`,
    hos: `${id.road}:HOS_LOW`,
    quiet: `${id.road}:NOTHING_HEARD`,
    claim: `${id.done}:CLAIM_DATE:P5-C1`,
    dIdle: `driver:${id.dIdle}:CARD_IDLE`,
    mIdle: `driver:${id.mIdle}:CARD_IDLE`,
    dWait: `driver:${id.dWait}:DRIVER_WAITING`,
    mWait: `driver:${id.mWait}:DRIVER_WAITING`,
    refused: `driver:${id.refused}:PHONE_REFUSED`,
    escrow: `driver:${id.gone}:ESCROW_DUE`,
    dTrailer: `trailer:${id.dTrailer}:TRAILER_PAST_FREE`,
    mTrailer: `trailer:${id.mTrailer}:TRAILER_PAST_FREE`,
    link: "fleet:DRIVER_LINK_DOWN:failed",
    ifta: `fleet:IFTA_DUE:${lastQuarter().last}`
  });
  const sync = async (when: Date) => {
    clearAlertCache();
    return syncSignals(when, W);
  };
  const fresh = async () => {
    clearAlertCache();
    return getAlerts(NOW, W, "all");
  };

  beforeAll(async () => {
    await wipe();
    await prisma.workspace.create({ data: { id: W, name: "P5 fleet", plan: "enterprise", timezone: TZ } });
    // A first sync with something already on the list, so the next one tells people (a desk's first sync, or one after an hour's gap, is quiet).
    await prisma.load.create({ data: { workspaceId: W, loadNumber: "P5-SEED", status: "draft", quotedRevenue: 900, stops: { create: [{ stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", referenceNumbers: ["1"], timeWindowEarliest: at(3 * H) }] } } });
    await sync(at(-10 * 60_000));
    expect(await prisma.signal.count({ where: { workspaceId: W } })).toBeGreaterThan(0);

    const truck = (name: string, terminal: string) => prisma.vehicle.create({ data: { workspaceId: W, name, terminal } });
    id.dTruck = (await truck("P5 Dallas truck", "Dallas")).id;
    id.mTruck = (await truck("P5 Memphis truck", "Memphis")).id;
    const driver = (name: string, code: string, terminal: string, extra: object = {}) =>
      prisma.driver.create({ data: { workspaceId: W, name, code, terminal, cdlExpiry: FAR, medicalCardExpiry: FAR, ...extra } }).then((d) => d.id);
    id.holder = await driver("P5 Holder", "P5HO", "Dallas", { hosDriveMinutes: 40, hosSyncedAt: at(-10 * 60_000) });
    id.dIdle = await driver("P5 Dallas Idle", "P5DI", "Dallas", { cdlExpiry: at(-2 * D) });
    id.mIdle = await driver("P5 Memphis Idle", "P5MI", "Memphis", { cdlExpiry: at(-2 * D) });
    id.dWait = await driver("P5 Dallas Waiting", "P5DW", "Dallas");
    id.mWait = await driver("P5 Memphis Waiting", "P5MW", "Memphis");
    id.refused = await driver("P5 Refused", "P5RF", "Dallas");
    id.gone = await driver("P5 Gone", "P5GO", "Dallas", { active: false, leaseEndedOn: new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate()) - 40 * D) });

    // On the road: picked up 6 hours ago and nothing since; 40 minutes of drive time; the delivery falls on a day off.
    const delivery = at(30 * H);
    const road = await prisma.load.create({
      data: {
        workspaceId: W,
        vehicleId: id.dTruck,
        loadNumber: "P5-ROAD",
        status: "in_progress",
        quotedRevenue: 1500,
        loadedMiles: 500,
        stops: {
          create: [
            { stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", referenceNumbers: ["1"], timeWindowEarliest: at(-7 * H), timeWindowLatest: at(-6 * H), arrivedAt: at(-6 * H) },
            { stopSequence: 2, stopType: "delivery", stopRole: "delivery", addressString: "Memphis, TN", referenceNumbers: ["2"], timeWindowEarliest: delivery, timeWindowLatest: new Date(delivery.getTime() + 2 * H) }
          ]
        }
      }
    });
    id.road = road.id;
    await prisma.assignment.create({ data: { loadId: road.id, driverId: id.holder, status: "in_progress", dispatchedAt: at(-D), payKind: "cpm", payRate: 0.5 } });
    // Works every day, all day; the delivery day is taken off (a driver with no schedule set is never flagged, Schedules Q5).
    await prisma.driverSchedule.create({ data: { workspaceId: W, driverId: id.holder, week: Array.from({ length: 7 }, () => ({ start: 0, end: 1440 })), setBy: "P5" } });
    await prisma.driverShiftException.create({ data: { workspaceId: W, driverId: id.holder, dateKey: toCentralLocal(delivery.getTime(), TZ).slice(0, 10), kind: "off" } });

    // Delivered, with a claim whose acknowledgement date has passed.
    id.done = (await prisma.load.create({ data: { workspaceId: W, vehicleId: id.dTruck, loadNumber: "P5-DONE", status: "completed", quotedRevenue: 1000, actualRevenue: 1000, loadedMiles: 300, completedAt: at(-5 * D) } })).id;
    await prisma.loadClaim.create({ data: { workspaceId: W, loadId: id.done, type: "damage", claimNumber: "P5-C1", ackBy: at(-D), decideBy: at(80 * D) } });

    // A trailer dropped 5 days in each terminal.
    const trailer = (number: string, terminal: string) => prisma.trailer.create({ data: { workspaceId: W, number, terminal, unhookedAt: at(-5 * D), location: `${terminal} yard` } }).then((t) => t.id);
    id.dTrailer = await trailer("P5-D53", "Dallas");
    id.mTrailer = await trailer("P5-M53", "Memphis");

    // A driver in each terminal wrote 45 minutes ago and nobody has read it.
    for (const [driverId, k] of [
      [id.dWait, "dThread"],
      [id.mWait, "mThread"]
    ] as const) {
      const t = await prisma.thread.create({ data: { workspaceId: W, driverId, lastMessageAt: at(-45 * 60_000) } });
      await prisma.message.create({ data: { threadId: t.id, direction: "in", body: "Where do I go?", sentAt: at(-45 * 60_000) } });
      id[k] = t.id;
    }

    // A phone refused an hour ago (server/bridge/links.ts writes it).
    await prisma.auditEvent.create({ data: { workspaceId: W, entity: "fleet", entityId: id.refused, action: "driver_link_flag", summary: "P5 Refused: a phone used their code after they were taken out of service", createdAt: at(-H) } });
    // A message to a phone that gave up.
    id.outbox = (await prisma.bridgeOutbox.create({ data: { workspaceId: W, kind: "message", phoneUserId: "p5-phone", status: "failed" } })).id;
    // Last quarter's miles, and no return.
    await prisma.iftaMileage.create({ data: { workspaceId: W, vehicleId: id.dTruck, quarter: lastQuarter().last, jurisdiction: "TX", source: "manual", method: "import", externalId: "p5-1", loaded: true, miles: 1000, syncBatchId: "p5", syncedAt: NOW } });
    // $500 of escrow held for a driver whose lease ended 40 days ago (due back in 5).
    await prisma.driverLedgerEntry.create({ data: { workspaceId: W, driverId: id.gone, kind: "escrow", label: "Escrow", amount: -500 } });
  });
  afterAll(wipe);

  test("each is raised, at its level", async () => {
    const all = await fresh();
    const got = new Map(all.alerts.map((a) => [a.key, a.level]));
    const k = keys();
    expect(got.get(k.off)).toBe("warn");
    expect(got.get(k.hos)).toBe("warn");
    expect(got.get(k.quiet)).toBe("info");
    expect(got.get(k.claim)).toBe("block");
    expect(got.get(k.dIdle)).toBe("warn");
    expect(got.get(k.mIdle)).toBe("warn");
    expect(got.get(k.dWait)).toBe("warn");
    expect(got.get(k.refused)).toBe("warn");
    expect(got.get(k.escrow)).toBe("warn");
    expect(got.get(k.dTrailer)).toBe("warn");
    expect(got.get(k.link)).toBe("warn");
    expect(got.get(k.ifta)).toBe(lastQuarter().due ? "warn" : undefined);
    // An idle driver with good papers, the holder, and the driver out of service are not "idle with a lapsed card".
    expect([...got.keys()].filter((x) => x.endsWith(":CARD_IDLE"))).toHaveLength(2);
  });

  test("the rail's block count is the Block tab's", async () => {
    clearAlertCache();
    const open = await getAlerts(NOW, W, "open");
    const all = await fresh();
    expect(open.counts.block).toBe(all.counts.block);
    expect(open.counts.block).toBeGreaterThan(0);
  });

  test("a Dallas person never sees Memphis's trailer or driver, nor what is the whole fleet's", async () => {
    clearAlertCache();
    const dallas = (await getAlertsInTerminal(["Dallas"], NOW, W)).alerts.map((a) => a.key);
    const k = keys();
    expect(dallas).toEqual(expect.arrayContaining([k.dIdle, k.dWait, k.dTrailer, k.refused, k.off, k.claim]));
    for (const x of [k.mIdle, k.mWait, k.mTrailer, k.link, k.ifta]) expect(dallas).not.toContain(x);
    clearAlertCache();
    const memphis = (await getAlertsInTerminal(["Memphis"], NOW, W)).alerts.map((a) => a.key);
    expect(memphis).toEqual(expect.arrayContaining([k.mIdle, k.mWait, k.mTrailer]));
    for (const x of [k.dIdle, k.dWait, k.dTrailer, k.refused, k.escrow, k.link]) expect(memphis).not.toContain(x);
  });

  test("a sync keeps every one, fenced the same way, and tells of each against its driver or trailer", async () => {
    await sync(NOW);
    const k = keys();
    const stored = new Set((await prisma.signal.findMany({ where: { workspaceId: W, status: "open" }, select: { key: true } })).map((s) => s.key));
    for (const x of Object.values(k)) if (x !== k.ifta || lastQuarter().due) expect(stored, x).toContain(x);

    const dallas = (await listSignals({ status: "open", page: 1 }, ["Dallas"], W)).rows.map((s) => s.key);
    expect(dallas).toEqual(expect.arrayContaining([k.dIdle, k.dTrailer, k.claim]));
    for (const x of [k.mIdle, k.mWait, k.mTrailer, k.link, k.ifta]) expect(dallas).not.toContain(x);
    const dallasCount = await signalCounts(["Dallas"], W);
    expect(dallasCount.open).toBe(dallas.length);
    // Without billing details, the escrow and the fuel tax are left out.
    const noPay = (await listSignals({ status: "open", page: 1 }, null, W, true, false)).rows.map((s) => s.key);
    expect(noPay).not.toContain(k.escrow);
    expect(noPay).not.toContain(k.ifta);

    const told = await prisma.deskNotice.findMany({ where: { workspaceId: W }, select: { signalKey: true, kind: true, what: true, href: true, driverId: true, trailerId: true, loadId: true } });
    const of = (key: string) => told.find((n) => n.signalKey === key);
    expect(of(k.dWait)).toMatchObject({ kind: "driver_waiting", driverId: id.dWait, trailerId: null, loadId: null, href: `/messages?driver=${id.dWait}`, what: expect.stringMatching(/^P5 Dallas Waiting has waited/) });
    expect(of(k.dTrailer)).toMatchObject({ kind: "trailer_free", trailerId: id.dTrailer, driverId: null, href: `/trailers/${id.dTrailer}` });
    expect(of(k.link)).toMatchObject({ kind: "link_down", driverId: null, trailerId: null, loadId: null });
    expect(of(k.claim)).toMatchObject({ kind: "claim_opened", loadId: id.done });
    // A refused phone was told when it happened: no second notice.
    expect(of(k.refused)).toBeUndefined();
  });

  test("each clears once it is dealt with", async () => {
    const k = keys();
    await prisma.driverShiftException.deleteMany({ where: { workspaceId: W } });
    await prisma.driver.update({ where: { id: id.holder }, data: { hosDriveMinutes: 300 } });
    await prisma.checkCall.create({ data: { workspaceId: W, loadId: id.road, at: at(-10 * 60_000), loggedBy: "P5" } });
    await prisma.loadClaim.updateMany({ where: { workspaceId: W }, data: { status: "acknowledged" } });
    await prisma.loadClaim.updateMany({ where: { workspaceId: W }, data: { decideBy: at(80 * D) } });
    await prisma.driver.updateMany({ where: { id: { in: [id.dIdle, id.mIdle] } }, data: { cdlExpiry: FAR } });
    // Dallas's driver is answered (a reply is an answer even before anyone at the desk has read the message); Memphis's message is read.
    await prisma.message.create({ data: { threadId: id.dThread, direction: "out", body: "Door 12.", sentAt: at(-5 * 60_000) } });
    await prisma.message.updateMany({ where: { threadId: id.mThread }, data: { readAt: NOW } });
    await prisma.auditEvent.create({ data: { workspaceId: W, entity: "driver", entityId: id.refused, action: "driver_linked", summary: "P5 Refused connected their phone", createdAt: at(-60_000) } });
    await prisma.bridgeOutbox.delete({ where: { id: id.outbox } });
    const q = lastQuarter().last;
    await prisma.iftaReturn.create({ data: { workspaceId: W, quarter: q, filedAt: NOW, filedBy: "P5", dueDate: iftaDueDate(q)!, rateState: "final", miles: 1000, gallons: 150, taxPaidGallons: 150, bulkGallons: 0, tax: 0, surcharge: 0, total: 0, trucks: 1 } });
    await prisma.driverLedgerEntry.create({ data: { workspaceId: W, driverId: id.gone, kind: "escrow_release", label: "Escrow back", amount: 500 } });
    await prisma.trailer.updateMany({ where: { id: { in: [id.dTrailer, id.mTrailer] } }, data: { dwellWaived: true } });

    const left = new Set((await fresh()).alerts.map((a) => a.key));
    for (const x of Object.values(k)) expect(left, x).not.toContain(x);
    await sync(at(60_000));
    const open = new Set((await prisma.signal.findMany({ where: { workspaceId: W, status: "open" }, select: { key: true } })).map((s) => s.key));
    for (const x of Object.values(k)) expect(open, x).not.toContain(x);
  });
});
