import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import { clearEiaMemory } from "@/server/fuel/eia";
import { fuelPriceAnswer } from "@/server/fuel/fuel-price-answer";

/**
 * Fuel review 3.3: the day's EIA allowance is spent only on a real call. A price remembered by this server, or kept in the weekly diesel history in the last six hours, answers first; over the
 * allowance this week's kept diesel price still answers (Chris, 2026-12-07); a price is kept in the history only when it was read from EIA now. The history is every fleet's, so this test uses
 * a region and weeks (R50, December 2029 and 2030) nothing else writes, and removes them:
 *   DATABASE_URL=postgresql://demo:demo@localhost:54330/demo_test RUN_DB_INTEGRATION=true npx vitest run tests/integration/fuel-price-answer.integration.test.ts
 */
const run = process.env.RUN_DB_INTEGRATION === "true";
const NOW = new Date("2030-01-10T15:00:00Z");
const HOUR = 3_600_000;
const answer = (period: string, value: string) => ({ response: { data: [{ period, value }] } });
const eia = (period = "2030-01-06", value = "4.123") => vi.fn(async () => ({ ok: true, status: 200, json: async () => answer(period, value) })) as unknown as typeof fetch & { mock: { calls: unknown[] } };
const clean = () => prisma.dieselPrice.deleteMany({ where: { region: "R50", OR: [{ weekOf: { startsWith: "2030-" } }, { weekOf: { startsWith: "2029-12-" } }] } });

describe.skipIf(!run)("today's fuel price spends the allowance only on a real call", () => {
  beforeEach(async () => {
    clearEiaMemory();
    await clean();
  });
  afterAll(clean);

  test("no key: nothing spent, nothing asked", async () => {
    const spend = vi.fn(() => true);
    const fetchImpl = eia();
    expect(await fuelPriceAnswer("diesel", "R50", { spend, now: NOW, fetchImpl, apiKey: "" })).toEqual({ ok: false, reason: "no_key" });
    expect(spend).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("150 lane changes in six hours: one EIA call and one count; the price read now is kept in the history", async () => {
    const spend = vi.fn(() => true);
    const fetchImpl = eia();
    for (let i = 0; i < 150; i++) expect(await fuelPriceAnswer("diesel", "R50", { spend, now: NOW, fetchImpl, apiKey: "k" })).toMatchObject({ ok: true, price: { pricePerGallon: 4.123, period: "2030-01-06", padd: "R50" } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(spend).toHaveBeenCalledTimes(1);
    expect(await prisma.dieselPrice.findUnique({ where: { weekOf_region: { weekOf: "2030-01-06", region: "R50" } } })).toMatchObject({ weekOf: "2030-01-06" });
  });

  test("a server that just started answers from the history read in the last six hours: no call, nothing spent", async () => {
    await prisma.dieselPrice.create({ data: { weekOf: "2030-01-06", region: "R50", price: 4.2, fetchedAt: new Date(Date.now() - HOUR) } });
    const spend = vi.fn(() => true);
    const fetchImpl = eia();
    expect(await fuelPriceAnswer("diesel", "R50", { spend, now: new Date(), fetchImpl, apiKey: "k" })).toMatchObject({ ok: true, from: "kept", price: { pricePerGallon: 4.2, period: "2030-01-06", nationalFallback: false } });
    expect(spend).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    // Gasoline is not kept: it asks.
    expect(await fuelPriceAnswer("gasoline", "R50", { spend, now: new Date(), fetchImpl, apiKey: "k" })).toMatchObject({ ok: true, from: "eia" });
    expect(spend).toHaveBeenCalledTimes(1);
  });

  test("over the allowance: this week's kept price answers; last month's does not, and the reason is the allowance", async () => {
    const spent = vi.fn(() => false);
    const fetchImpl = eia();
    await prisma.dieselPrice.create({ data: { weekOf: "2030-01-06", region: "R50", price: 4.25, fetchedAt: new Date(NOW.getTime() - 30 * HOUR) } });
    expect(await fuelPriceAnswer("diesel", "R50", { spend: spent, now: NOW, fetchImpl, apiKey: "k" })).toMatchObject({ ok: true, from: "kept", price: { pricePerGallon: 4.25, period: "2030-01-06" } });
    await clean();
    await prisma.dieselPrice.create({ data: { weekOf: "2029-12-16", region: "R50", price: 4.0, fetchedAt: new Date(NOW.getTime() - 30 * HOUR) } });
    expect(await fuelPriceAnswer("diesel", "R50", { spend: spent, now: NOW, fetchImpl, apiKey: "k" })).toEqual({ ok: false, reason: "allowance" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test("a price EIA cannot give is 'unavailable' and nothing is kept", async () => {
    const empty = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ response: { data: [] } }) })) as unknown as typeof fetch;
    expect(await fuelPriceAnswer("diesel", "NUS", { spend: () => true, now: NOW, fetchImpl: empty, apiKey: "k" })).toEqual({ ok: false, reason: "unavailable" });
  });
});
