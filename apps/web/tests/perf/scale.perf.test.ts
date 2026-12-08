import { beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { openHandoffs } from "@/server/tl/relay";
import { recalledLoads } from "@/server/tl/assignment-events";
import { linkStall } from "@/server/bridge/health";

import { BLANK_QUOTE, readQuote } from "@/lib/quote";
import { listPayroll } from "@/server/partners/payroll";
import { agingSummary, clearAgingCache } from "@/server/tl/aging";
import { clearAlertCache, getAlerts } from "@/server/tl/alerts";
import { listAudit } from "@/server/tl/audit";
import { countDeletedLoads, listDeletedLoads } from "@/server/tl/deleted";
import { getDetentionRecovery } from "@/server/tl/detention";
import { buildExport } from "@/server/tl/exports";
import { listDriversPage, listTrucksPage } from "@/server/tl/fleet-list";
import { listHistory } from "@/server/tl/history";
import { clearKpiCache, getDeskKpi } from "@/server/tl/kpi";
import { getPlannerData } from "@/server/tl/planner";
import { readRadarParams } from "@/lib/radar-points";
import { getRadarData } from "@/server/tl/radar";
import { unitsNear } from "@/server/tl/radar-near";
import { radarList, radarPoints } from "@/server/tl/radar-query";
import { agingFor, countInvoices, listBoardRows, listInvoiceRows, readBoardLoads } from "@/server/tl/queries";
import { fitQuote } from "@/server/tl/quote";
import { kpiChoices } from "@/server/tl/kpi-choices";
import { previewLoadImport } from "@/server/tl/load-import";
import { getImportedHistory, previewHistoryImport } from "@/server/tl/tracker-import";
import { clearHealthCache, getDataHealth } from "@/server/tl/data-health";
import { listSignals, signalCounts, syncSignals } from "@/server/tl/signals";
import { runSignalsCron } from "@/server/tl/signals-cron";
import { buildWeeklyReport } from "@/server/tl/weekly-report";
import { clearMovesCache, getMoves } from "@/server/tl/moves";
import { freezeRecentDeliveries, getEvidencePack, listProposed } from "@/server/tl/detention-evidence";
import { listCustomerRecordsInScope } from "@/server/tl/customers";
import { listSettlements, settlementCounts, unsettledByDriver } from "@/server/tl/settlement";
import { getShellData } from "@/server/tl/shell";
import { countTrailersAvailable, listTrailersPage } from "@/server/tl/trailers";

/**
 * How long each screen's data takes on the scale database: 1,500 trucks and drivers, 50,000 loads, 100,000 stops, about 9,000 invoices out. Not run with the rest.
 *
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_scale RUN_SCALE=true npx vitest run tests/perf
 *
 * The budgets are about twice what a warm run measured on a developer's laptop (docs/DEMO_REBUILD.md keeps the numbers), so they catch a screen that goes back to reading
 * the whole fleet, not noise. Each is the best of two runs. A screen adds its own rendering to these, so the browser is the last word; the screens that add up the whole
 * fleet (the header's alerts, the KPI) are built once and kept until the data moves, so they have a first-visit budget and a kept one.
 */
const run = process.env.RUN_SCALE === "true";

async function best(fn: () => Promise<unknown>, runs = 2): Promise<number> {
  let fastest = Infinity;
  for (let i = 0; i < runs; i++) {
    const t = Date.now();
    await fn();
    fastest = Math.min(fastest, Date.now() - t);
  }
  return fastest;
}

const offer = () => {
  const input = readQuote({
    ...BLANK_QUOTE,
    stops: [
      { role: "pickup" as const, address: "Dallas, TX", appointment: "2027-02-09T08:00" },
      { role: "delivery" as const, address: "Tulsa, OK", appointment: "2027-02-09T17:00" }
    ],
    broker: "Customer 01",
    offer: "1500",
    loadedMiles: "260",
    emptyToPickup: "40",
    emptyHome: "240",
    marketRate: "1500"
  });
  if (!input) throw new Error("not priceable");
  return input;
};

describe.runIf(run)("the desk at the size of a big fleet", () => {
  beforeAll(async () => {
    const trucks = await prisma.vehicle.count();
    if (trucks < 1000) throw new Error(`RUN_SCALE needs the scale database (demo_scale, seeded by scripts/seed-scale.ts); this one has ${trucks} trucks.`);
    clearKpiCache();
    clearAlertCache();
    clearAgingCache();
  });

  test("the header and the alerts: built once, then a check of the data", async () => {
    const first = await best(() => getShellData(), 1);
    expect(first).toBeLessThan(6_000);
    expect(await best(() => getShellData())).toBeLessThan(400);
    expect(await best(() => getAlerts(new Date(), undefined, "all"))).toBeLessThan(400);
  }, 60_000);

  test("pricing an offer at 1,500 trucks prices the nearest 25 in a fraction of a second, and Show more is another 25", async () => {
    const input = offer();
    // Nothing measured: the first trucks by name, and it says it is not a distance ranking.
    expect(await best(() => fitQuote(input))).toBeLessThan(900);
    const plain = await fitQuote(input);
    expect(plain.scope).toMatchObject({ ranked: "name", limit: 25, priced: 25 });
    expect(plain.scope.inScope).toBeGreaterThan(1000);
    // Forty bases measured (what the map returns): the nearest 25 are priced, nearest first, each with its own empty miles.
    const ids = (await prisma.vehicle.findMany({ where: { costProfile: { isNot: null } }, select: { id: true }, take: 40, orderBy: { name: "asc" } })).map((v) => v.id);
    const measured = { ...input, emptyByTruck: Object.fromEntries(ids.map((id, i) => [id, 10 + i * 5])) };
    expect(await best(() => fitQuote(measured))).toBeLessThan(900);
    const near = await fitQuote(measured);
    expect(near.scope).toMatchObject({ ranked: "distance", measured: 40, priced: 25 });
    expect(near.scope.available).toBeGreaterThanOrEqual(40); // the scale trucks have no base on file, so the ones with no measured miles can fill a longer page
    expect(new Set(near.rows.map((r) => r.truckId)).size).toBe(25);
    expect(near.rows.every((r) => ids.indexOf(r.truckId) < 25)).toBe(true); // never a truck outside the nearest 25
    expect((await fitQuote(measured, undefined, undefined, null, 50)).scope.priced).toBe(50); // the forty measured, then ten with no base on file
  }, 60_000);

  test("the lists read a page at a time", async () => {
    expect(await best(() => listTrucksPage({}))).toBeLessThan(400);
    expect(await best(() => listDriversPage({}))).toBeLessThan(400);
    // Drivers plan 2.2: the papers filter and the papers sort are SQL over every driver in reach, then one page of rows.
    expect(await best(() => listDriversPage({ papers: "soon" }))).toBeLessThan(400);
    expect(await best(() => listDriversPage({ sort: "papers" }))).toBeLessThan(400);
    expect(await best(() => listTrucksPage({ q: "Unit 12" }))).toBeLessThan(500);
    expect(await best(() => listAudit({}))).toBeLessThan(400);
    expect(await best(() => listSettlements(undefined, { take: 50 }))).toBeLessThan(400);
  }, 60_000);

  test("Trailers: 5,000 of them, a page, a search, a filter and the free count", async () => {
    expect(await prisma.trailer.count()).toBeGreaterThan(4000);
    expect(await best(() => listTrailersPage({}))).toBeLessThan(500);
    expect(await best(() => listTrailersPage({ q: "T-0042" }))).toBeLessThan(500);
    expect(await best(() => listTrailersPage({ compliance: "lapsed", type: "dry_van" }))).toBeLessThan(800);
    expect(await best(() => countTrailersAvailable("dry_van", null))).toBeLessThan(800);
  }, 60_000);

  test("Dispatch queue: everything the page reads, at once, as the page reads it", async () => {
    const page = async () => {
      const ws = currentWorkspaceId();
      // The open loads once, for the board and the alerts both (DQ review M6); the Receive lists are read only when Receive is pressed (M4). At 2,000 open loads: tests/perf/dispatch-queue.perf.test.ts.
      const open = readBoardLoads(ws, "open", null);
      const [rows, , waiting] = await Promise.all([listBoardRows(ws, "open", null, open), getAlerts(new Date(), ws, "shell", undefined, null, open), openHandoffs(ws, null), linkStall(ws)]);
      await recalledLoads(rows.map((r) => r.id), ws);
      return waiting;
    };
    clearAlertCache();
    const ms = await best(page);
    // eslint-disable-next-line no-console
    console.log(`Dispatch queue reads: ${ms} ms over ${(await listBoardRows(currentWorkspaceId(), "open", null)).length} open loads`);
    expect(ms).toBeLessThan(1_500);
  }, 60_000);

  test("Loads: the open board and History", async () => {
    expect(await best(() => listBoardRows())).toBeLessThan(1_200);
    expect(await best(() => listHistory({}))).toBeLessThan(500);
    expect(await best(() => listHistory({ q: "SC-4412" }))).toBeLessThan(600);
    expect(await best(() => listHistory({ filter: "owed", sort: "pay" }))).toBeLessThan(800);
    // The terminal scope is sets the database builds once, not a test per load: it measured about as fast as no scope at all.
    const terminal = (await prisma.vehicle.findFirst({ where: { terminal: { not: null } }, select: { terminal: true } }))?.terminal ?? null;
    expect(await best(() => listHistory({ terminal }))).toBeLessThan(500);
    // The profit sorts price the latest thousand finished loads one by one (the figures come from the cost profile's math), so they cost about a second.
    expect(await best(() => listHistory({ sort: "profit", seesPay: true }))).toBeLessThan(2_000);
    expect(await best(() => listHistory({ sort: "rph", filter: "owed", seesPay: true }))).toBeLessThan(2_000);
    // One page of a file being written (a thousand rows, no month totals): a 25,000-row file is twenty-five of these.
    expect(await best(() => listHistory({ pageSize: 1000, lean: true }))).toBeLessThan(2_000);
    expect(await best(() => Promise.all([countDeletedLoads(), listDeletedLoads()]))).toBeLessThan(300);
  }, 60_000);

  test("the planner reads the days shown, not the history", async () => {
    expect(await best(() => getPlannerData(Date.now()))).toBeLessThan(1_500);
  }, 60_000);

  test("Invoices: each list a page at a time, terminal scope, aging aggregate, and 9,000-row Out CSV export", async () => {
    const terminal = (await prisma.vehicle.findFirst({ where: { terminal: { not: null } }, select: { terminal: true } }))?.terminal ?? null;
    expect(await best(() => listInvoiceRows(undefined, { scope: "ready", take: 25 }))).toBeLessThan(500);
    expect(await best(() => listInvoiceRows(undefined, { scope: "out", take: 50 }))).toBeLessThan(500);
    expect(await best(() => listInvoiceRows(undefined, { scope: "out", take: 50, terminal }))).toBeLessThan(600);
    expect(await best(() => listInvoiceRows(undefined, { scope: "out", take: 50, sort: { key: "due", dir: "asc" } }))).toBeLessThan(800);
    expect(await best(() => listInvoiceRows(undefined, { scope: "out", take: 50, sort: { key: "amount", dir: "desc" } }))).toBeLessThan(800);
    expect(await best(() => listInvoiceRows(undefined, { scope: "out", take: 50, q: "Customer 07" }))).toBeLessThan(800);
    expect(await best(() => listInvoiceRows(undefined, { scope: "paid", take: 50 }))).toBeLessThan(600);
    expect(await best(() => Promise.all([countInvoices("ready"), countInvoices("out"), countInvoices("paid")]))).toBeLessThan(300);
    clearAgingCache();
    expect(await best(() => agingSummary(), 1)).toBeLessThan(800);
    expect(await best(() => agingSummary())).toBeLessThan(200);
    expect(await best(() => agingSummary(Date.now(), undefined, terminal), 1)).toBeLessThan(800);
    expect(await best(() => agingFor())).toBeLessThan(400);
    expect(await best(() => getDetentionRecovery())).toBeLessThan(1_500);
    expect(await best(() => getDetentionRecovery(undefined, new Date(), terminal))).toBeLessThan(1_500);
    // Exporting all ~9,000 Out invoices reads light columns in 1,000-row pages without stop/truck joins.
    expect(await best(() => buildExport("invoices", { scope: "out" }), 1)).toBeLessThan(5_000);
  }, 60_000);

  test("Settlements and Payroll: pay owed, batched drafts and ready batch IDs", async () => {
    const terminal = (await prisma.driver.findFirst({ where: { terminal: { not: null } }, select: { terminal: true } }))?.terminal ?? null;
    expect(await best(() => settlementCounts())).toBeLessThan(300);
    expect(await best(() => listSettlements(undefined, { status: "draft", take: 25 }))).toBeLessThan(600);
    expect(await best(() => listSettlements(undefined, { status: "final", terminal, take: 50 }))).toBeLessThan(400);
    expect(await best(() => unsettledByDriver())).toBeLessThan(1_500);
    expect(await best(() => unsettledByDriver(undefined, new Date(), terminal))).toBeLessThan(1_500);
    expect(await best(() => listPayroll({ page: 1, filter: "ready", terminal }))).toBeLessThan(500);
  }, 60_000);

  test("KPI, Customers and Lanes: built once, then kept until the data moves", async () => {
    expect(await best(() => getDeskKpi({ period: "4w", compare: true }), 1)).toBeLessThan(12_000);
    expect(await best(() => getDeskKpi({ period: "4w", compare: true }))).toBeLessThan(300);
    expect(await best(() => getDeskKpi({ period: "all", compare: false }), 1)).toBeLessThan(20_000);
    expect(await best(() => getDeskKpi({ period: "all", compare: false }))).toBeLessThan(300);
  }, 120_000);

  test("one terminal's slice: the KPI, the header, the planner, the audit trail, the filter boxes and Customers stay as fast as the whole fleet", async () => {
    const terminal = (await prisma.vehicle.findFirst({ where: { terminal: { not: null } }, select: { terminal: true } }))?.terminal;
    if (!terminal) throw new Error("the scale database has no terminal");
    const t = [terminal];
    // Built once for the slice, then kept per slice.
    expect(await best(() => getDeskKpi({ period: "4w", compare: true, terminals: t }), 1)).toBeLessThan(12_000);
    expect(await best(() => getDeskKpi({ period: "4w", compare: true, terminals: t }))).toBeLessThan(300);
    const limited = { choice: { kind: "all" as const }, limit: { kind: "some" as const, regionIds: [], terminals: t } };
    expect(await best(() => getShellData(undefined, limited), 1)).toBeLessThan(6_000);
    expect(await best(() => getShellData(undefined, limited))).toBeLessThan(600);
    expect(await best(() => getPlannerData(Date.now(), Date.now(), 7, undefined, t, t))).toBeLessThan(1_500);
    expect(await best(() => listAudit({}, undefined, t, false))).toBeLessThan(1_000);
    expect(await best(() => kpiChoices("driver", "a", "4w", t))).toBeLessThan(800);
    expect(await best(() => kpiChoices("lane", "", "all", t))).toBeLessThan(1_500);
    expect(await best(() => listCustomerRecordsInScope(t))).toBeLessThan(800);
  }, 120_000);

  test("Load import: a 20,000-row file is read, matched against the desk's 50,000 loads and checked in seconds", async () => {
    const header = "Load #,Broker,Pickup City,Delivery City,Delivery Date,Miles,Line Haul";
    const day = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    const rows = Array.from({ length: 20_000 }, (_, i) => `PERF-IMP-${i},Customer 01,"Dallas, TX","Tulsa, OK",${day},260,1500`);
    const file = [header, ...rows].join("\n");
    expect(await best(() => previewLoadImport(file), 1)).toBeLessThan(8_000);
    const p = await previewLoadImport(file);
    expect(p).toMatchObject({ ok: true, total: 20_000, ready: 20_000, duplicates: 0, problemCount: 0 });
  }, 60_000);

  test("Weekly tracker import: a 20,000-row file is read and checked in seconds, and the imported history reads fast", async () => {
    const header = "Week,Lane,Loads,Line haul,Loaded miles";
    const rows = Array.from({ length: 20_000 }, (_, i) => `2025-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 27) + 1).padStart(2, "0")},"Lane ${i % 700}, TX to Waco, TX",3,1500,500`);
    const file = [header, ...rows].join("\n");
    expect(await best(() => previewHistoryImport(file), 1)).toBeLessThan(8_000);
    expect(await best(() => getImportedHistory())).toBeLessThan(800);
  }, 60_000);

  test("Data health: the whole fleet and one terminal, built once and kept", async () => {
    clearHealthCache();
    const terminal = (await prisma.vehicle.findFirst({ where: { terminal: { not: null } }, select: { terminal: true } }))?.terminal;
    expect(await best(() => getDataHealth({ period: "4w" }), 1)).toBeLessThan(15_000);
    expect(await best(() => getDataHealth({ period: "4w" }))).toBeLessThan(300);
    expect(await best(() => getDataHealth({ period: "all" }), 1)).toBeLessThan(25_000);
    expect(await best(() => getDataHealth({ period: "4w", terminals: terminal ? [terminal] : null }), 1)).toBeLessThan(10_000);
  }, 120_000);

  test("Signals: the first sync creates every alert's signal, the next only moves last seen; the list, its counts and one terminal's are quick", async () => {
    await prisma.signal.deleteMany({});
    clearAlertCache();
    const terminal = (await prisma.vehicle.findFirst({ where: { terminal: { not: null } }, select: { terminal: true } }))?.terminal;
    const t0 = Date.now();
    const first = await syncSignals();
    const coldMs = Date.now() - t0;
    expect(first.created).toBeGreaterThan(0);
    expect(coldMs).toBeLessThan(30_000);
    // Steady state: the alert answer is kept, so this is the diff and one update statement for everything still raised.
    const steady = await best(() => syncSignals(new Date(Date.now() + 60_000)), 2);
    expect(steady).toBeLessThan(5_000);
    expect((await syncSignals(new Date(Date.now() + 120_000))).created).toBe(0);
    expect(await best(() => listSignals({ status: "open" }, null))).toBeLessThan(1_000);
    expect(await best(() => signalCounts(null))).toBeLessThan(1_000);
    expect(await best(() => listSignals({ status: "open" }, terminal ? [terminal] : null))).toBeLessThan(2_000);
    expect(await best(() => signalCounts(terminal ? [terminal] : null))).toBeLessThan(2_000);
  }, 120_000);

  test("Notifications: a scheduled run tells at most 100 a time, quickly; the next run does not repeat them; the weekly report is built from the kept figures", async () => {
    await prisma.notificationLog.deleteMany({});
    await prisma.signal.updateMany({ data: { lastLevelSent: null } });
    await prisma.workspace.updateMany({ data: { signalMinLevel: "info", reportEnabled: true, reportDay: 1, reportHour: 7 } });
    clearAlertCache();
    const sent: string[] = [];
    const fetchFn = (async (_u: string | URL | Request, init?: RequestInit) => {
      sent.push(String(init?.body).length > 0 ? "x" : "");
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const env = { DESK_AUTH: "on", NOTIFY_WEBHOOK_URL: "https://n8n.example.com/webhook/scale", NOTIFY_WEBHOOK_SECRET: "scale-secret" };
    const monday = new Date("2026-11-09T14:00:00Z");
    const t0 = Date.now();
    const first = await runSignalsCron({ now: monday, env, fetchFn });
    const firstMs = Date.now() - t0;
    expect(first.notified.sent).toBeLessThanOrEqual(100);
    expect(first.notified.sent).toBeGreaterThan(0);
    expect(first.reports.sent).toBe(1);
    expect(firstMs).toBeLessThan(60_000);
    // The next run tells the next hundred at most, and never the same ones twice; the report is already told this week.
    const before = sent.length;
    const steady = await best(() => runSignalsCron({ now: new Date(monday.getTime() + 600_000), env, fetchFn }), 1);
    expect(steady).toBeLessThan(30_000);
    expect(sent.length - before).toBeLessThanOrEqual(100);
    const again = await runSignalsCron({ now: new Date(monday.getTime() + 1_200_000), env, fetchFn });
    expect(again.reports.already_sent).toBe(1);
    const keys = await prisma.notificationLog.groupBy({ by: ["dedupeKey"], _count: { _all: true }, having: { dedupeKey: { _count: { gt: 1 } } } });
    expect(keys).toEqual([]);
    expect(await best(() => buildWeeklyReport(monday), 2)).toBeLessThan(5_000);
  }, 180_000);

  test("Why it moved: two weeks of a big fleet by lane and by customer, built once and kept, and one terminal", async () => {
    clearMovesCache();
    const terminal = (await prisma.vehicle.findFirst({ where: { terminal: { not: null } }, select: { terminal: true } }))?.terminal;
    expect(await best(() => getMoves({ by: "lane" }), 1)).toBeLessThan(15_000);
    expect(await best(() => getMoves({ by: "lane" }))).toBeLessThan(300);
    expect(await best(() => getMoves({ by: "customer", ago: 3 }), 1)).toBeLessThan(15_000);
    expect(await best(() => getMoves({ by: "lane", terminals: terminal ? [terminal] : null }), 1)).toBeLessThan(10_000);
    const m = await getMoves({ by: "lane" });
    expect(m.rows.length).toBeLessThanOrEqual(25);
    expect(m.desk.before.loads + m.desk.after.loads).toBeGreaterThan(0);
  }, 120_000);

  test("Detention evidence: the catch-up over 200 fresh deliveries with fixes, the proposals list and one sheet", async () => {
    const ws = await prisma.workspace.findFirstOrThrow({ orderBy: { createdAt: "asc" }, select: { id: true } });
    const trucks = await prisma.vehicle.findMany({ where: { workspaceId: ws.id }, take: 200, select: { id: true, terminal: true } });
    expect(trucks.length).toBeGreaterThan(100);
    const now = Date.now();
    const MIN = 60_000;
    const PU = { lat: 33.0, lng: -96.0 };
    const ids: string[] = [];
    try {
      for (const [i, t] of trucks.entries()) {
        const l = await prisma.load.create({
          data: { workspaceId: ws.id, vehicleId: t.id, loadNumber: `EVP-${i}`, status: "completed", completedAt: new Date(now - 60 * MIN), quotedRevenue: 900, snapshotDetentionRate: 75, snapshotFreeGraceMinutes: 120,
            stops: { create: [{ stopSequence: 1, stopType: "pickup", addressString: "A", lat: PU.lat, lng: PU.lng, timeWindowEarliest: new Date(now - 600 * MIN) }, { stopSequence: 2, stopType: "delivery", addressString: "B", lat: 34.0, lng: -97.0 }] } },
          select: { id: true }
        });
        ids.push(l.id);
      }
      const rows: Array<{ workspaceId: string; vehicleId: string; lat: number; lng: number; at: Date }> = [];
      for (const t of trucks) for (let m = 0; m < 40; m++) rows.push({ workspaceId: ws.id, vehicleId: t.id, lat: PU.lat + (m < 2 || m > 37 ? 0.5 : 0.05) / 69.09, lng: PU.lng, at: new Date(now - (500 - m * 10) * MIN) });
      await prisma.vehiclePing.createMany({ data: rows, skipDuplicates: true });
      const t0 = Date.now();
      const out = await freezeRecentDeliveries(new Date(now), ws.id);
      const coldMs = Date.now() - t0;
      expect(out.failed).toBe(0);
      expect(out.created).toBeGreaterThanOrEqual(trucks.length);
      expect(coldMs).toBeLessThan(60_000);
      expect(await best(() => freezeRecentDeliveries(new Date(now), ws.id))).toBeLessThan(5_000);
      expect(await best(() => listProposed(null, ws.id))).toBeLessThan(3_000);
      expect(await best(() => getEvidencePack(ids[0]!, ws.id, null))).toBeLessThan(1_000);
    } finally {
      await prisma.load.deleteMany({ where: { id: { in: ids } } });
      await prisma.vehiclePing.deleteMany({ where: { vehicleId: { in: trucks.map((t) => t.id) }, at: { gte: new Date(now - 600 * MIN) } } });
    }
  }, 240_000);

  test("Radar: lean points, a radius search, the list and its groups, and the radius on Trucks and Trailers, at 1,500 tractors and 5,000 trailers", async () => {
    const q = (o: Record<string, string>) => readRadarParams((k) => o[k]);
    const data = await getRadarData();
    expect(data.tractors.length).toBeGreaterThan(1_000);
    expect(data.trailers.length).toBeGreaterThan(3_000);
    const all = await radarPoints(data, q({}));
    // The map is sent points, not cards: a unit costs well under 200 bytes however big the fleet is.
    expect(JSON.stringify(all.points).length / all.points.length).toBeLessThan(200);
    expect(await best(() => getRadarData())).toBeLessThan(3_000);
    expect(await best(() => radarPoints(data, q({})))).toBeLessThan(300);
    // A ZIP, a city and a state: found offline, so the cost is the measuring, not a lookup.
    for (const near of ["75201", "Atlanta, GA", "TX"]) expect(await best(() => radarPoints(data, q({ near, r: "100" })))).toBeLessThan(400);
    const dallas = await radarPoints(data, q({ near: "75201", r: "100" }));
    expect(dallas.search).toMatchObject({ ok: true });
    expect(await best(() => radarList(data, q({ near: "75201", r: "100" })))).toBeLessThan(500);
    expect(await best(() => radarList(data, q({ near: "75201", r: "100", group: "1" })))).toBeLessThan(500);
    expect(await best(() => radarList(data, q({ sort: "name", page: "40" })))).toBeLessThan(500);
    // The tables answer the same question.
    const terminal = (await prisma.vehicle.findFirst({ where: { terminal: { not: null } }, select: { terminal: true } }))?.terminal ?? null;
    const near = await unitsNear("trailers", "75201", 100, undefined, terminal);
    expect("error" in near).toBe(false);
    expect(await best(() => unitsNear("trucks", "Atlanta, GA", 100))).toBeLessThan(500);
    expect(await best(() => unitsNear("trailers", "Atlanta, GA", 100))).toBeLessThan(800);
  }, 60_000);
});
