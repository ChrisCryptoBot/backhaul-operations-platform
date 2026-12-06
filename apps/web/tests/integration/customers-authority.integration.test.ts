import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { AUTHORITY_LABEL, type AuthorityResult, type AuthorityState } from "@/lib/fmcsa";
import { BLANK_CUSTOMER, toCustomerValues, type CustomerValues } from "@/lib/customer";
import { toEditValues, type LoadEditValues } from "@/lib/load-edit";
import { BLANK_QUOTE, type QuoteValues } from "@/lib/quote";
import { checkCustomerAuthority, saveCustomer } from "@/server/tl/customers";
import { saveLoadDetails } from "@/server/tl/edit";
import { saveCostProfile, saveTruck } from "@/server/tl/fleet";
import { invoiceLoad } from "@/server/tl/invoicing";
import { bookQuote } from "@/server/tl/quote";
import { backSolicitMonths, saveBackSolicitMonths } from "@/server/tl/back-solicit";
import { stopClocksOf } from "@/server/tl/stop-clock";

/**
 * Customers review Phase 2 on the demo database (migration 20270126000000):
 *   - 2a: the record keeps its MC's last FMCSA reading with its day. A save asks FMCSA only for a new or changed MC (or a record with none); a changed MC never keeps the old
 *     MC's reading; "Check authority" reads it again; a booking keeps its reading on the record (a record with no MC takes the one booked) and tells when it differs.
 *   - 2b: two contacts (Chris, Q1). An invoice goes to the record's accounts payable when it has one, else to the load's contact. A booking or a load edit fills the record's blank
 *     rate con contact, never a typed one.
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/customers-authority.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const WS = "demo-workspace";
const NOW = new Date();
const answer = (state: AuthorityState, name: string | null = "CA Real Brokerage LLC") => async (): Promise<AuthorityResult> => ({ state, label: AUTHORITY_LABEL[state], name, place: null });
const never = async (): Promise<AuthorityResult> => {
  throw new Error("FMCSA was asked");
};

describe.skipIf(!run)("a customer's authority and contacts, on the demo database", () => {
  const startedAt = new Date();
  let truck = "";
  beforeAll(async () => {
    const t = await saveTruck({ name: "CA Truck", type: "box_truck", mpg: "10", fuelType: "diesel" }, null);
    if (!t.ok) throw new Error("truck");
    truck = t.id;
    await saveCostProfile(truck, { monthlyInsurance: "800", monthlyAuthority: "100", monthlyPhoneSubscriptions: "60", monthlyLoanPayment: "0", estimatedMonthlyMiles: "7000", maintenanceReservePerMile: "0.15", tireReservePerMile: "0.04", lastFuelPricePerGallon: "3.9", driverHourlyTarget: "25", archetype: "solo_owner" });
  });
  afterAll(async () => {
    const mine = await prisma.load.findMany({ where: { workspaceId: WS, OR: [{ vehicleId: truck }, { brokerName: { startsWith: "CA ", mode: "insensitive" } }, { loadNumber: { startsWith: "CA-" } }] }, select: { id: true } });
    const ids = mine.map((l) => l.id);
    const invoices = await prisma.invoice.findMany({ where: { workspaceId: WS, loads: { some: { loadId: { in: ids } } } }, select: { id: true } });
    await prisma.invoice.deleteMany({ where: { id: { in: invoices.map((i) => i.id) } } });
    await prisma.auditEvent.deleteMany({ where: { OR: [{ loadId: { in: ids } }, { createdAt: { gte: startedAt }, entity: { in: ["customer", "fleet", "settings"] } }] } });
    await prisma.assignment.deleteMany({ where: { loadId: { in: ids } } });
    await prisma.load.deleteMany({ where: { id: { in: ids } } });
    await prisma.customer.deleteMany({ where: { workspaceId: WS, name: { startsWith: "CA ", mode: "insensitive" } } });
    await prisma.vehicle.deleteMany({ where: { workspaceId: WS, name: { startsWith: "CA " } } });
  });

  const rec = (name: string) => prisma.customer.findFirstOrThrow({ where: { workspaceId: WS, name } });
  const form = (over: Partial<CustomerValues>): CustomerValues => ({ ...BLANK_CUSTOMER, kind: "broker", ...over });
  const valuesOf = async (name: string, over: Partial<CustomerValues> = {}) => ({ ...toCustomerValues(await rec(name)), ...over });

  test("a new record with an MC keeps FMCSA's reading with today's date; the same MC is not asked again", async () => {
    const out = await saveCustomer(form({ name: "CA Acme", mcNumber: "384859" }), null, NOW, WS, { allowed: null, authorityLookup: answer("broker") });
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(await rec("CA Acme")).toMatchObject({ authorityState: "broker", authorityName: "CA Real Brokerage LLC", authorityCheckedAt: NOW });
    expect(await saveCustomer(await valuesOf("CA Acme", { notes: "Pays on time" }), out.id, NOW, WS, { allowed: null, authorityLookup: never })).toMatchObject({ ok: true, changed: true });
    expect((await rec("CA Acme")).authorityState).toBe("broker");
  });

  test("a changed MC never keeps the old MC's reading: a new reading, or none when FMCSA does not answer; a cleared MC clears it", async () => {
    const id = (await rec("CA Acme")).id;
    expect(await saveCustomer(await valuesOf("CA Acme", { mcNumber: "111222" }), id, NOW, WS, { allowed: null, authorityLookup: answer("unavailable", null) })).toMatchObject({ ok: true });
    expect(await rec("CA Acme")).toMatchObject({ mcNumber: "111222", authorityState: null, authorityName: null, authorityCheckedAt: null });
    expect(await saveCustomer(await valuesOf("CA Acme", { mcNumber: "222333" }), id, NOW, WS, { allowed: null, authorityLookup: answer("inactive", null) })).toMatchObject({ ok: true });
    expect((await rec("CA Acme")).authorityState).toBe("inactive");
    const ev = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: id, action: "customer_changed" }, orderBy: { createdAt: "desc" } });
    expect(ev.after).toMatchObject({ "MC number": "222333", Authority: "Found, no active authority" });
    expect(await saveCustomer(await valuesOf("CA Acme", { mcNumber: "", kind: "shipper" }), id, NOW, WS, { allowed: null, authorityLookup: never })).toMatchObject({ ok: true });
    expect(await rec("CA Acme")).toMatchObject({ mcNumber: null, authorityState: null });
  });

  test("a record with an MC and no reading takes one on a save with nothing else changed, on the trail as a check; Check authority reads again and keeps the old reading when FMCSA is down", async () => {
    const c = await prisma.customer.create({ data: { workspaceId: WS, name: "CA Unread", kind: "broker", mcNumber: "384859" } });
    expect(await saveCustomer(await valuesOf("CA Unread"), c.id, NOW, WS, { allowed: null, authorityLookup: answer("carrier") })).toEqual({ ok: true, id: c.id, changed: true });
    expect((await rec("CA Unread")).authorityState).toBe("carrier");
    expect(await prisma.auditEvent.count({ where: { entityId: c.id, action: "customer_authority_checked" } })).toBe(1);
    const later = new Date(NOW.getTime() + 60_000);
    expect(await checkCustomerAuthority(c.id, later, WS, { allowed: null, authorityLookup: answer("broker") })).toEqual({ ok: true, state: "broker", label: AUTHORITY_LABEL.broker });
    expect(await rec("CA Unread")).toMatchObject({ authorityState: "broker", authorityCheckedAt: later });
    expect(await checkCustomerAuthority(c.id, new Date(later.getTime() + 60_000), WS, { allowed: null, authorityLookup: answer("unavailable", null) })).toMatchObject({ ok: false, error: expect.stringMatching(/last reading stays/) });
    expect(await rec("CA Unread")).toMatchObject({ authorityState: "broker", authorityCheckedAt: later });
    const shipper = await prisma.customer.create({ data: { workspaceId: WS, name: "CA Shipper", kind: "shipper" } });
    expect(await checkCustomerAuthority(shipper.id, NOW, WS, { allowed: null, authorityLookup: never })).toMatchObject({ ok: false, error: expect.stringMatching(/no MC/) });
  });

  test("booking keeps the reading on the record (a record with no MC takes the one booked), fills its blank rate con contact, and tells when today's reading differs from the record's", async () => {
    await prisma.customer.create({ data: { workspaceId: WS, name: "CA Booked Broker", kind: "broker", contactEmail: "typed@ca.example" } });
    const quote = (day: string): QuoteValues => ({
      ...BLANK_QUOTE,
      stops: [
        { role: "pickup", address: "Dallas, TX", appointment: `${day}T08:00` },
        { role: "delivery", address: "Tulsa, OK", appointment: `${day}T17:00` }
      ],
      broker: "CA Booked Broker",
      brokerMc: "555124",
      brokerPhone: "555-0177",
      brokerEmail: "rep@ca.example",
      offer: "1500",
      loadedMiles: "260",
      emptyToPickup: "20",
      emptyHome: "0",
      marketRate: "1500"
    });
    const first = await bookQuote(quote("2031-06-01"), { vehicleId: truck, driverId: null }, null, null, WS, NOW, { authorityLookup: answer("broker") });
    expect(first).toMatchObject({ ok: true });
    expect(await rec("CA Booked Broker")).toMatchObject({ mcNumber: "555124", authorityState: "broker", contactPhone: "555-0177", contactEmail: "typed@ca.example" });
    const second = await bookQuote(quote("2031-06-03"), { vehicleId: truck, driverId: null }, null, null, WS, NOW, { authorityLookup: answer("inactive"), authorityReason: "Reinstated today, confirmed by phone" });
    expect(second).toMatchObject({ ok: true, note: expect.stringMatching(/last read "Broker authority active".*now reads "Found, no active authority"/) });
    expect((await rec("CA Booked Broker")).authorityState).toBe("inactive");
  });

  test("booking direct with a new shipper the desk hauled for through a broker says so in the booking's note (Customers 3c), and books it", async () => {
    const was = await backSolicitMonths(WS);
    try {
      await saveBackSolicitMonths("24", NOW, WS);
      const broker = await prisma.customer.create({ data: { workspaceId: WS, name: "CA Middle Broker", kind: "broker" } });
      await prisma.load.create({ data: { workspaceId: WS, loadNumber: "CA-VIA-1", brokerName: "CA Middle Broker", customerId: broker.id, status: "completed", completedAt: new Date(NOW.getTime() - 30 * 86_400_000), quotedRevenue: 900, stops: { create: [{ stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", facilityName: "CA Quillon Mills Plant 2" }] } } });
      const values: QuoteValues = { ...BLANK_QUOTE, stops: [{ role: "pickup", address: "Dallas, TX", appointment: "2031-06-10T08:00" }, { role: "delivery", address: "Tulsa, OK", appointment: "2031-06-10T17:00" }], broker: "CA Quillon Mills", offer: "1500", loadedMiles: "260", emptyToPickup: "20", emptyHome: "0", marketRate: "1500" };
      const booked = await bookQuote(values, { vehicleId: truck, driverId: null }, null, null, WS, NOW, { customerKind: "shipper" });
      expect(booked).toMatchObject({ ok: true, note: expect.stringMatching(/You hauled for CA Quillon Mills Plant 2 through CA Middle Broker.*\(CA-VIA-1\)/) });
    } finally {
      await prisma.workspace.update({ where: { id: WS }, data: { backSolicitMonths: was } });
    }
  });

  test("an invoice goes to the customer's accounts payable when its record has one, else to the load's contact", async () => {
    await prisma.customer.create({ data: { workspaceId: WS, name: "CA AP Co", kind: "broker", apEmail: "ap@ca.example" } });
    const mk = (n: string, broker: string) => prisma.load.create({ data: { workspaceId: WS, loadNumber: n, brokerName: broker, brokerEmail: "rep@ca.example", brokerPhone: "555-0101", status: "completed", completedAt: NOW, quotedRevenue: 1000, loadedMiles: 200 } });
    const withAp = await mk("CA-INV-1", "CA AP Co");
    const without = await mk("CA-INV-2", "CA No Record Co");
    const f = (n: string) => ({ number: n, terms: "", detention: false, lumper: "", layover: "", otherLabel: "", other: "" });
    expect(await invoiceLoad(withAp.id, { form: f("CA-INV-1") })).toMatchObject({ ok: true });
    expect(await invoiceLoad(without.id, { form: f("CA-INV-2") })).toMatchObject({ ok: true });
    const billTo = async (number: string) => prisma.invoice.findFirstOrThrow({ where: { workspaceId: WS, number }, select: { billToEmail: true, billToPhone: true } });
    expect(await billTo("CA-INV-1")).toEqual({ billToEmail: "ap@ca.example", billToPhone: "555-0101" });
    expect(await billTo("CA-INV-2")).toEqual({ billToEmail: "rep@ca.example", billToPhone: "555-0101" });
  });

  test("a load edit moved to a customer fills its blank rate con contact, never a typed one, on the trail", async () => {
    await prisma.customer.create({ data: { workspaceId: WS, name: "CA Fill Co", kind: "broker" } });
    await prisma.customer.create({ data: { workspaceId: WS, name: "CA Typed Co", kind: "broker", contactPhone: "555-0100" } });
    const mk = (n: string) =>
      prisma.load.create({
        data: {
          workspaceId: WS,
          loadNumber: n,
          brokerName: "CA Somebody",
          status: "draft",
          quotedRevenue: 2000,
          stops: {
            create: [
              { stopSequence: 1, stopType: "pickup", stopRole: "pickup", addressString: "Dallas, TX", timeWindowEarliest: new Date("2031-07-01T13:00:00Z"), timeWindowLatest: new Date("2031-07-01T15:00:00Z") },
              { stopSequence: 2, stopType: "delivery", stopRole: "delivery", addressString: "Tulsa, OK", timeWindowEarliest: new Date("2031-07-02T13:00:00Z"), timeWindowLatest: new Date("2031-07-02T15:00:00Z") }
            ]
          }
        }
      });
    const formOf = async (id: string): Promise<LoadEditValues> => {
      const clocks = await stopClocksOf(id, WS);
      return toEditValues(await prisma.load.findUniqueOrThrow({ where: { id }, include: { stops: { orderBy: { stopSequence: "asc" } } } }), Object.fromEntries(clocks.map((k) => [k.id, k.zone])));
    };
    const a = await mk("CA-E1");
    expect(await saveLoadDetails(a.id, { ...(await formOf(a.id)), brokerName: "CA Fill Co", brokerPhone: "555-0199" }, NOW, WS, null)).toMatchObject({ ok: true, changed: true });
    expect((await rec("CA Fill Co")).contactPhone).toBe("555-0199");
    const ev = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: (await rec("CA Fill Co")).id, action: "customer_changed" } });
    expect(ev.summary).toContain("rate con contact filled in while editing CA-E1");
    const b = await mk("CA-E2");
    expect(await saveLoadDetails(b.id, { ...(await formOf(b.id)), brokerName: "CA Typed Co", brokerPhone: "555-0222" }, NOW, WS, null)).toMatchObject({ ok: true });
    expect((await rec("CA Typed Co")).contactPhone).toBe("555-0100");
  });
});
