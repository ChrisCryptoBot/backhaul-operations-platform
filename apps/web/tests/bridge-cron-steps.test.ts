import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every step of a fleet's run is a stub: the case is one step throwing, and the rest still running (DQ review m3).
vi.mock("@/lib/db", () => ({ prisma: { workspace: { findMany: async () => [{ id: "ws_a" }, { id: "ws_b" }] } } }));
vi.mock("@/server/bridge/transport", () => ({ supabaseTransport: () => ({}) }));
vi.mock("@/server/bridge/links", () => ({ fleetsWithLinksToPull: async () => [], pullDriverLinks: async () => ({ linked: 0, unlinked: 0 }) }));
vi.mock("@/server/bridge/service", () => ({
  flushBridgeOutbox: async () => ({ delivered: 1, failed: 0, retrying: 0, skipped: 0 }),
  pullBridgeResponses: async () => ({ read: 1, applied: 1, flagged: 0 }),
  pullDriverMessages: async () => ({ taken: 2 }),
  purgeDriverMessages: async () => ({ removed: 0 }),
  mirrorDriverStatus: async () => ({ written: 3 })
}));
vi.mock("@/server/bridge/stops", () => ({
  pullStopEvents: async () => {
    throw new Error("the stop events read failed");
  }
}));
vi.mock("@/server/bridge/documents", () => ({ mirrorLoadDocuments: async () => ({ sent: 0, removed: 0, failed: 0 }) }));
vi.mock("@/server/bridge/pay", () => ({ mirrorDriverPay: async () => ({ statements: 0, removed: 0, balances: 0, failed: 0 }) }));
vi.mock("@/server/bridge/receipts", () => ({ syncDriverReceipts: async () => ({ taken: 0, told: 0, waiting: 0 }) }));
vi.mock("@/server/bridge/statement-questions", () => ({ syncStatementQuestions: async () => ({ taken: 0, answered: 0 }) }));
vi.mock("@/server/bridge/outbox-purge", () => ({ purgeDeliveredOutbox: async () => ({ removed: 5 }) }));

const ENV = { BRIDGE_SUPABASE_URL: "https://bridge.test.invalid", BRIDGE_SUPABASE_SERVICE_KEY: "test-key-not-real", BRIDGE_CRON_SECRET: "the-right-secret" };
const saved: Record<string, string | undefined> = {};

describe("the driver link's schedule: one step failing never stops the fleet's other steps", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(ENV)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("the stop events read throwing still lets the messages, the clocks and the outbox purge run, for every fleet, and counts one retry each", async () => {
    const { POST } = await import("../src/app/(public)/bridge/cron/route");
    const res = await POST(new Request("http://localhost/bridge/cron", { method: "POST", headers: { "x-bridge-cron": "the-right-secret" } }) as never);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, fleets: 2, delivered: 2, applied: 2, stopEvents: 0, messages: 4, clocks: 6, outboxCleared: 10, retrying: 2 });
  });
});
