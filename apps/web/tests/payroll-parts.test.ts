import { describe, expect, test } from "vitest";
import { payrollParts, rowsTotalCents } from "../src/lib/settlement";
import { toGustoPayments } from "../src/server/partners/adapters/gusto";

/**
 * Settlements plan 1.2: payroll is sent a statement in its parts, not one mixed total. Wages are pay for loads and typed adjustments; receipts paid back are a reimbursement (never wages);
 * fuel, deductions, escrow and advances are what comes off or goes back after that. The parts come to the total to the cent.
 */
describe("a statement in its parts", () => {
  const rows = [
    { kind: "load", amount: 1200 },
    { kind: "load", amount: 450.55 },
    { kind: "adjustment", amount: 50 },
    { kind: "adjustment", amount: -25 },
    { kind: "reimbursement", amount: 40 },
    { kind: "fuel", amount: -300.1 },
    { kind: "deduction", amount: -100 },
    { kind: "escrow", amount: -50 },
    { kind: "escrow_release", amount: 20 },
    { kind: "advance_repaid", amount: -75 }
  ];

  test("wages, receipts paid back and the rest, adding up to the total", () => {
    const p = payrollParts(rows);
    expect(p).toEqual({ wagesCents: 167555, reimbursementCents: 4000, otherCents: -50510 });
    expect(p.wagesCents + p.reimbursementCents + p.otherCents).toBe(rowsTotalCents(rows));
  });

  test("an employee statement with a lumper receipt and a bonus: the receipt is not in the wages", () => {
    const p = payrollParts([{ kind: "load", amount: 800 }, { kind: "adjustment", amount: 50 }, { kind: "reimbursement", amount: 40 }]);
    expect(p).toEqual({ wagesCents: 85000, reimbursementCents: 4000, otherCents: 0 });
  });

  test("the payment payroll is sent carries the parts, which come to its amount", () => {
    const { payments } = toGustoPayments({ statements: [{ id: "s1", number: "ST-0001", employeeId: "E-1", workerType: "employee", total: 890, periodStart: "2026-11-02", periodEnd: "2026-11-08", parts: { wages: 850, reimbursements: 40, other: 0 } }] });
    expect(payments[0]).toMatchObject({ worker_kind: "employee", amount: "890.00", wages: "850.00", reimbursement: "40.00", post_tax_adjustment: "0.00" });
    // Without parts (an older caller), the payment is as it was.
    const bare = toGustoPayments({ statements: [{ id: "s2", number: "ST-0002", employeeId: "E-1", workerType: "contractor", total: 10, periodStart: "2026-11-02", periodEnd: "2026-11-08" }] }).payments[0]!;
    expect(bare.wages).toBeUndefined();
  });

  test("a deduction put in wage adjustments can leave net positive while wagesCents goes below zero", () => {
    const p = payrollParts([
      { kind: "load", amount: 100 },
      { kind: "adjustment", amount: -200 },
      { kind: "reimbursement", amount: 400 }
    ]);
    expect(p).toEqual({ wagesCents: -10000, reimbursementCents: 40000, otherCents: 0 });
    expect(p.wagesCents < 0).toBe(true);
  });
});
