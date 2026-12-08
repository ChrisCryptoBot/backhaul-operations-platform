import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { raceTimeout, TIMED_CAPABILITIES } from "../src/server/partners/call";
import { partnerPaymentId } from "../src/lib/invoice-records";
import { termsLabel, TERMS_NOT_ON_FILE } from "../src/lib/invoicing";

/** Invoices review (row 5) Phase 5, the pure parts. The server side is tests/integration/invoices-r5-phase5.integration.test.ts. */
describe("Invoices review Phase 5", () => {
  test("factoring and accounting calls are held to the partner timeout, as payroll's are (finding 13)", () => {
    // Fuel review 3.2: a fuel card read is cut off too, so one hung account cannot hold a run of hundreds.
    // Trucks review m2: and the ELD, so a hung sync cannot hold a Sync click or the fleet import.
    expect([...TIMED_CAPABILITIES].sort()).toEqual(["accounting", "eld", "factoring", "fuel_card", "ifta", "payroll"]);
  });

  test("raceTimeout answers the fallback for a hung or throwing call, and the call's own answer otherwise", async () => {
    expect(await raceTimeout(new Promise<string>(() => {}), () => "late", 20)).toBe("late");
    expect(await raceTimeout(Promise.reject(new Error("boom")), () => "threw", 500)).toBe("threw");
    expect(await raceTimeout(Promise.resolve("answered"), () => "late", 500)).toBe("answered");
  });

  test("a payment's partner id is the partner's own, never one of the desk's ties (finding 17)", () => {
    expect(partnerPaymentId({ source: "accounting", externalId: " QBO-77 " })).toBe("QBO-77");
    expect(partnerPaymentId({ source: "factor", externalId: "APX-LINE-3" })).toBe("APX-LINE-3");
    expect(partnerPaymentId({ source: "desk", externalId: "over-of:cmabc" })).toBeNull();
    expect(partnerPaymentId({ source: "credit_balance", externalId: "cb:cmcredit" })).toBeNull();
    expect(partnerPaymentId({ source: "credit", externalId: "cmmemo" })).toBeNull();
    expect(partnerPaymentId({ source: "desk", externalId: null })).toBeNull();
  });

  test("no terms on the file is said so, never read as due on receipt (finding 16)", () => {
    expect([termsLabel(null), termsLabel(undefined), termsLabel(0), termsLabel(30)]).toEqual([TERMS_NOT_ON_FILE, TERMS_NOT_ON_FILE, "Due on receipt", "Net 30"]);
  });

  test("the POD rule never stops a Ready row's together tick: Invoice together asks for the reason (Finalization Gate, 2.1 R10)", () => {
    // Found on the gate's live walk: with the rule on, a load without a POD could be invoiced alone with a reason but not ticked for Invoice together, so the together
    // dialog's own POD override (the server answers needsPod) could not be reached. Any other blocker still stops the tick.
    const page = readFileSync(join(__dirname, "../src/app/(desk)/invoices/page.tsx"), "utf8");
    expect(page).toContain("blocked: r.readiness.blockers.find((b) => b !== POD_REQUIRED_BLOCKER) ?? null");
    expect(page).not.toContain("blocked: r.readiness.blockers[0]");
  });
});
