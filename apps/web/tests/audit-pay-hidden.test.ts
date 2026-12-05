import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { describePay, summaryWithoutPay } from "@/lib/audit-diff";

/** Loads review 2026-12-05, Phase D: the drawer's trail reads a pay event without the pay for someone without billing_details; the stored text is untouched. */
const hide = (action: string, summary: string) => summaryWithoutPay({ action, summary });

describe("the trail without driver pay", () => {
  it("an assignment keeps who and which truck, not the pay (each pay kind dispatch.ts writes)", () => {
    expect(hide("assigned", `Alex Rivera assigned at ${describePay("cpm", 0.5)}, on Unit 101`)).toBe("Alex Rivera assigned, on Unit 101");
    expect(hide("assigned", `Alex Rivera assigned at ${describePay("flat", 800)}`)).toBe("Alex Rivera assigned");
    expect(hide("assigned", `Alex Rivera assigned at ${describePay("hourly", 22)}, double-booked on purpose`)).toBe("Alex Rivera assigned, double-booked on purpose");
    expect(hide("assigned", `Alex Rivera assigned at ${describePay("percent", 25)}`)).toBe("Alex Rivera assigned");
    expect(hide("reassigned", `Alex Rivera assigned again at ${describePay("cpm", 0.5)}`)).toBe("Alex Rivera assigned again");
  });

  it("a reassignment and a pay change keep the names, not the amounts", () => {
    expect(hide("reassigned", `Changed from Alex Rivera (${describePay("cpm", 0.5)}) to Sam Ortiz (${describePay("flat", 1250)})`)).toBe("Changed from Alex Rivera to Sam Ortiz");
    expect(hide("reassigned", `Alex Rivera's pay changed from ${describePay("cpm", 0.5)} to ${describePay("cpm", 0.55)}`)).toBe("Alex Rivera's pay changed");
  });

  it("a statement line keeps the statement and the leg, not the amount", () => {
    expect(hide("load_settled", "Paid to Alex Rivera on S-0003: $1,412.00 (Leg 1)")).toBe("Paid to Alex Rivera on S-0003 (Leg 1)");
    expect(hide("load_settled", "Paid to Alex Rivera on S-0003: $412.00")).toBe("Paid to Alex Rivera on S-0003");
    expect(hide("load_settled", "Detention, $50.00, paid to Alex Rivera on S-0003")).toBe("Detention, paid to Alex Rivera on S-0003");
    expect(hide("load_settled", "Advance, -$100.00, taken off Alex Rivera on S-0003")).toBe("Advance, taken off Alex Rivera on S-0003");
  });

  it("leaves every other event as written, revenue included", () => {
    expect(hide("load_edited", "Rate $1,500.00 to $1,650.00")).toBe("Rate $1,500.00 to $1,650.00");
    expect(hide("handoff_received", "Sam Ortiz took the load at Waco, TX")).toBe("Sam Ortiz took the load at Waco, TX");
  });

  it("the drawer asks for the trail as the viewer sees pay, and the reader drops before/after of a pay event", () => {
    const root = path.join(__dirname, "..", "src");
    expect(fs.readFileSync(path.join(root, "components", "desk", "load-view.tsx"), "utf8")).toContain("listLoadAudit(id, 25, undefined, { seesPay })");
    const audit = fs.readFileSync(path.join(root, "server", "tl", "audit.ts"), "utf8");
    expect(audit).toContain("summary: summaryWithoutPay(e), before: null, after: null");
  });
});
