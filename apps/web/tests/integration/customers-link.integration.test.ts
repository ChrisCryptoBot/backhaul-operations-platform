import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { toCustomerValues, type CustomerValues } from "@/lib/customer";
import { toEditValues, type LoadEditValues } from "@/lib/load-edit";
import { customerVersion, getCustomerDetail, linkLoadsToCustomers, saveCustomer } from "@/server/tl/customers";
import { saveBillingDetails } from "@/server/tl/billing-details";
import { saveLoadDetails } from "@/server/tl/edit";
import { commitLoadImport } from "@/server/tl/load-import";
import { stopClocksOf } from "@/server/tl/stop-clock";

/**
 * Customers review Phase 1: a load's customer is its link (customer_id), kept by every writer, and a customer belongs to the terminals its loads are in.
 *   - B1: billing moves a load to another customer and never keeps the old link, so a later rename of the old customer leaves it alone.
 *   - A rename takes the record's own loads (linked, or its name with no link), never a load linked to another record; a saved quote keeps the name in step with no link.
 *   - The fence: a person limited to some terminals does not find, or save, a customer whose loads are all elsewhere (by id or by name); an Admin who works every terminal does,
 *     whatever the header shows. A limited person may not rename, or add, a customer whose loads reach outside their terminals (Chris, Q4: refuse).
 *   - A save of a record someone else changed since it was read is refused.
 *   - Load edit asks the kind of a new customer before it makes one, and makes it on the trail; an edit that leaves an unknown name as it was makes nothing.
 *   - The import links rows to the records, in their spelling. The backfill links old loads, leaves quotes alone and counts before it writes.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/customers-link.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const W = "cu-w";
const NOW = new Date();
const day = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const ymd = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString().slice(0, 10);
const DALLAS = ["Dallas"];

async function wipe(id: string) {
  await prisma.driverLedgerEntry.deleteMany({ where: { workspace: { id } } });
  await prisma.assignment.deleteMany({ where: { OR: [{ load: { workspace: { id } } }, { driver: { workspace: { id } } }] } });
  await prisma.workspace.deleteMany({ where: { id } });
}

describe.skipIf(!run)("a load's customer is its link, on the demo database", () => {
  const t = { dallas: "", memphis: "" };
  const c: Record<string, string> = {};
  beforeAll(async () => {
    await wipe(W);
    await prisma.workspace.create({ data: { id: W, name: "CU fleet", plan: "enterprise" } });
    t.dallas = (await prisma.vehicle.create({ data: { workspaceId: W, name: "CU Dallas Truck", terminal: "Dallas" } })).id;
    t.memphis = (await prisma.vehicle.create({ data: { workspaceId: W, name: "CU Memphis Truck", terminal: "Memphis" } })).id;
    for (const name of ["CU Redwood", "CU Harbor", "CU Memphis Only", "CU Shared", "CU Backfill"]) c[name] = (await prisma.customer.create({ data: { workspaceId: W, name, kind: "broker" } })).id;
  });
  afterAll(async () => {
    await wipe(W);
  });

  const load = (n: string, broker: string | null, over: Record<string, unknown> = {}) =>
    prisma.load.create({ data: { workspaceId: W, loadNumber: n, brokerName: broker, status: "completed", quotedRevenue: 1000, completedAt: day(-3), vehicleId: t.dallas, ...over } });
  const row = (id: string) => prisma.load.findUniqueOrThrow({ where: { id }, select: { brokerName: true, customerId: true } });
  const record = async (name: string) => prisma.customer.findFirstOrThrow({ where: { workspaceId: W, name } });
  const valuesOf = async (name: string, over: Partial<CustomerValues> = {}): Promise<CustomerValues> => ({ ...toCustomerValues(await record(name)), ...over });
  const billing = (brokerName: string) => ({ brokerName, brokerMcNumber: "", brokerPhone: "", brokerEmail: "", poNumber: "", payTermsDays: "", revenueNote: "" });

  test("B1: billing moves a load to another customer with that customer's link; renaming the old customer then leaves it alone", async () => {
    const moved = await load("CU-B1", "CU Redwood", { customerId: c["CU Redwood"] });
    expect(await saveBillingDetails(moved.id, billing("cu harbor"), NOW, W, null)).toEqual({ ok: true, changed: true });
    expect(await row(moved.id)).toEqual({ brokerName: "CU Harbor", customerId: c["CU Harbor"] });
    const nowhere = await load("CU-B1b", "CU Redwood", { customerId: c["CU Redwood"] });
    await saveBillingDetails(nowhere.id, billing("CU Not A Record"), NOW, W, null);
    expect(await row(nowhere.id)).toEqual({ brokerName: "CU Not A Record", customerId: null });
    // Linked to Redwood, unlinked with Redwood's name in other capitals, a load linked to Harbor that still says Redwood, and a saved quote.
    const linked = await load("CU-R1", "CU Redwood", { customerId: c["CU Redwood"] });
    const unlinked = await load("CU-R2", "cu redwood");
    const someoneElse = await load("CU-R3", "CU Redwood", { customerId: c["CU Harbor"] });
    const quote = await load("CU-RQ", "CU Redwood", { status: "quote", completedAt: null });
    expect(await saveCustomer(await valuesOf("CU Redwood", { name: "CU Redwood Logistics" }), c["CU Redwood"]!, NOW, W, { allowed: null })).toMatchObject({ ok: true, changed: true });
    expect(await row(moved.id)).toEqual({ brokerName: "CU Harbor", customerId: c["CU Harbor"] });
    expect(await row(linked.id)).toEqual({ brokerName: "CU Redwood Logistics", customerId: c["CU Redwood"] });
    expect(await row(unlinked.id)).toEqual({ brokerName: "CU Redwood Logistics", customerId: c["CU Redwood"] });
    expect(await row(someoneElse.id)).toEqual({ brokerName: "CU Redwood", customerId: c["CU Harbor"] });
    expect(await row(quote.id)).toEqual({ brokerName: "CU Redwood Logistics", customerId: null });
    const ev = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "customer_changed", entityId: c["CU Redwood"] }, orderBy: { createdAt: "desc" } });
    expect(ev.summary).toContain("2 loads renamed with it");
  });

  test("the fence: a customer whose loads are all in another terminal is not found or saved by a limited person; an Admin with the header narrowed still opens it", async () => {
    await load("CU-M1", "CU Memphis Only", { vehicleId: t.memphis, customerId: c["CU Memphis Only"] });
    const id = c["CU Memphis Only"]!;
    expect(await getCustomerDetail({ id }, NOW, W, DALLAS, DALLAS)).toBeNull();
    expect(await getCustomerDetail({ name: "cu memphis only" }, NOW, W, DALLAS, DALLAS)).toBeNull();
    expect(await getCustomerDetail({ id }, NOW, W, DALLAS, null)).not.toBeNull();
    expect(await saveCustomer(await valuesOf("CU Memphis Only", { notes: "Pays slow" }), id, NOW, W, { allowed: DALLAS })).toEqual({ ok: false, error: "That customer does not exist." });
    // A record with no live loads anywhere is everyone's.
    expect(await getCustomerDetail({ id: c["CU Backfill"]! }, NOW, W, DALLAS, DALLAS)).not.toBeNull();
  });

  test("Q4: a limited person may change a shared customer's details but not rename it, nor add a customer whose loads are elsewhere", async () => {
    await load("CU-S1", "CU Shared", { customerId: c["CU Shared"] });
    await load("CU-S2", "CU Shared", { vehicleId: t.memphis, customerId: c["CU Shared"] });
    const id = c["CU Shared"]!;
    expect(await saveCustomer(await valuesOf("CU Shared", { notes: "Ask for Dana" }), id, NOW, W, { allowed: DALLAS })).toMatchObject({ ok: true, changed: true });
    expect(await saveCustomer(await valuesOf("CU Shared", { name: "CU Shared Freight" }), id, NOW, W, { allowed: DALLAS })).toMatchObject({ ok: false, errors: { name: expect.stringContaining("terminals") } });
    expect((await record("CU Shared")).name).toBe("CU Shared");
    await load("CU-U1", "CU Memphis Unrecorded", { vehicleId: t.memphis });
    const blank = await valuesOf("CU Shared", { name: "CU Memphis Unrecorded", notes: "" });
    expect(await saveCustomer(blank, null, NOW, W, { allowed: DALLAS })).toMatchObject({ ok: false, errors: { name: expect.any(String) } });
    expect(await prisma.customer.count({ where: { workspaceId: W, name: "CU Memphis Unrecorded" } })).toBe(0);
  });

  test("a save of a record changed since it was read is refused, not written over", async () => {
    const before = await record("CU Harbor");
    const version = customerVersion(before);
    expect(await saveCustomer(await valuesOf("CU Harbor", { notes: "First" }), before.id, NOW, W, { allowed: null, version })).toMatchObject({ ok: true, changed: true });
    expect(await saveCustomer(await valuesOf("CU Harbor", { notes: "Second" }), before.id, NOW, W, { allowed: null, version })).toMatchObject({ ok: false, error: expect.stringMatching(/someone else/i) });
    expect((await record("CU Harbor")).notes).toBe("First");
  });

  test("load edit asks the kind of a new customer, offers the close names, then makes it on the trail; an unknown name left as it was makes nothing", async () => {
    const mk = (n: string, broker: string) =>
      prisma.load.create({
        data: {
          workspaceId: W,
          loadNumber: n,
          brokerName: broker,
          status: "draft",
          vehicleId: t.dallas,
          quotedRevenue: 2000,
          stops: {
            create: [
              { stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", timeWindowEarliest: day(3), timeWindowLatest: new Date(day(3).getTime() + 7_200_000) },
              { stopSequence: 2, stopType: "delivery", stopRole: "delivery", addressString: "Tulsa, OK", timeWindowEarliest: day(4), timeWindowLatest: new Date(day(4).getTime() + 7_200_000) }
            ]
          }
        }
      });
    const formOf = async (id: string): Promise<LoadEditValues> => {
      const clocks = await stopClocksOf(id, W);
      return toEditValues(await prisma.load.findUniqueOrThrow({ where: { id }, include: { stops: { orderBy: { stopSequence: "asc" } } } }), Object.fromEntries(clocks.map((k) => [k.id, k.zone])));
    };
    const e1 = await mk("CU-E1", "CU Harbor");
    const asked = await saveLoadDetails(e1.id, { ...(await formOf(e1.id)), brokerName: "CU Harbr" }, NOW, W, null);
    expect(asked).toMatchObject({ ok: false, newCustomer: { name: "CU Harbr", near: ["CU Harbor"] } });
    expect(await prisma.customer.count({ where: { workspaceId: W, name: "CU Harbr" } })).toBe(0);
    expect(await saveLoadDetails(e1.id, { ...(await formOf(e1.id)), brokerName: "CU Acme Shipper" }, NOW, W, null, { customerKind: "shipper" })).toMatchObject({ ok: true, changed: true });
    const made = await record("CU Acme Shipper");
    expect(made.kind).toBe("shipper");
    expect(await row(e1.id)).toEqual({ brokerName: "CU Acme Shipper", customerId: made.id });
    const ev = await prisma.auditEvent.findFirstOrThrow({ where: { workspaceId: W, action: "customer_added", entityId: made.id } });
    expect(ev.summary).toContain("while editing CU-E1");

    const e2 = await mk("CU-E2", "CU Nobody Yet");
    expect(await saveLoadDetails(e2.id, { ...(await formOf(e2.id)), notes: "Gate code 4411" }, NOW, W, null)).toMatchObject({ ok: true, changed: true });
    expect(await row(e2.id)).toEqual({ brokerName: "CU Nobody Yet", customerId: null });
    expect(await prisma.customer.count({ where: { workspaceId: W, name: { equals: "CU Nobody Yet", mode: "insensitive" } } })).toBe(0);
  });

  test("the import links each row to its customer's record, in the record's spelling; a name with no record stays unlinked", async () => {
    const header = "Load #,Broker,Pickup City,Delivery City,Pickup Date,Delivery Date,Miles,DH Pickup,DH Return,Line Haul,FSC,Unit,Invoice Date,Invoice Amount,Paid Date,Paid Amount";
    const file = [header, `CU-I1,cu harbor,"Dallas, TX","Tulsa, OK",${ymd(10)},${ymd(9)},250,0,0,900,,,,,,`, `CU-I2,CU Stranger,"Dallas, TX","Tulsa, OK",${ymd(10)},${ymd(9)},250,0,0,900,,,,,,`].join("\n");
    expect(await commitLoadImport(file, null, "cu.csv", NOW, W)).toMatchObject({ ok: true });
    const got = await prisma.load.findMany({ where: { workspaceId: W, loadNumber: { in: ["CU-I1", "CU-I2"] } }, select: { loadNumber: true, brokerName: true, customerId: true }, orderBy: { loadNumber: "asc" } });
    expect(got).toEqual([
      { loadNumber: "CU-I1", brokerName: "CU Harbor", customerId: c["CU Harbor"] },
      { loadNumber: "CU-I2", brokerName: "CU Stranger", customerId: null }
    ]);
  });

  test("the backfill counts first, then links old loads in the record's spelling, leaves quotes alone and puts one event on the record", async () => {
    const a = await load("CU-F1", "CU Backfill");
    const b = await load("CU-F2", "cu backfill");
    const q = await load("CU-FQ", "CU Backfill", { status: "quote", completedAt: null });
    const dry = await linkLoadsToCustomers(W, { apply: false });
    expect(dry.find((r) => r.name === "CU Backfill")).toEqual({ id: c["CU Backfill"], name: "CU Backfill", loads: 2 });
    expect(await row(b.id)).toEqual({ brokerName: "cu backfill", customerId: null });
    const done = await linkLoadsToCustomers(W, { apply: true, now: NOW });
    expect(done.find((r) => r.name === "CU Backfill")?.loads).toBe(2);
    expect(await row(a.id)).toEqual({ brokerName: "CU Backfill", customerId: c["CU Backfill"] });
    expect(await row(b.id)).toEqual({ brokerName: "CU Backfill", customerId: c["CU Backfill"] });
    expect(await row(q.id)).toEqual({ brokerName: "CU Backfill", customerId: null });
    expect(await prisma.auditEvent.count({ where: { workspaceId: W, action: "customer_changed", entityId: c["CU Backfill"] } })).toBe(1);
    expect((await linkLoadsToCustomers(W, { apply: false })).find((r) => r.name === "CU Backfill")).toBeUndefined();
  });
});
