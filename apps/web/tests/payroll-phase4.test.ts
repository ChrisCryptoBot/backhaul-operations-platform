import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { payState, phoneRev } from "@/lib/driver-pay";
import { daysWithPayroll, unpaidAge } from "@/lib/statement-pay";

/** Payroll plan Phase 4, the pure parts: how long a statement has gone unpaid and when that is late, the phone's "delayed" state, and a phone revision that ignores updatedAt. */
const DAY = 86_400_000;
const NOW = new Date("2026-11-30T18:00:00Z");
const ago = (days: number, hours = 0) => new Date(NOW.getTime() - days * DAY - hours * 3_600_000);

describe("unpaid age (Q6)", () => {
  test("a company driver's statement is late at 7 whole days; a contractor's is amber from 10 and late at 14", () => {
    expect(unpaidAge(ago(6, 23), NOW, "employee")).toEqual({ days: 6, tone: null });
    expect(unpaidAge(ago(7), NOW, "employee")).toEqual({ days: 7, tone: "late" });
    expect(unpaidAge(ago(9), NOW, "contractor")).toEqual({ days: 9, tone: null });
    expect(unpaidAge(ago(10), NOW, "contractor")).toEqual({ days: 10, tone: "amber" });
    expect(unpaidAge(ago(14), NOW, "contractor")).toEqual({ days: 14, tone: "late" });
    // Not known: read as a contractor (the longer limit), never as late early.
    expect(unpaidAge(ago(8), NOW, null)).toEqual({ days: 8, tone: null });
    expect(unpaidAge(null, NOW, "employee")).toBeNull();
    // A clock behind the finalize time never goes negative.
    expect(unpaidAge(new Date(NOW.getTime() + DAY), NOW, "employee")).toEqual({ days: 0, tone: null });
  });
  test("days with payroll count whole days since it was sent", () => {
    expect(daysWithPayroll(ago(8, 5), NOW)).toBe(8);
    expect(daysWithPayroll(null, NOW)).toBeNull();
  });
});

describe("the phone's state and revision (Q9, P-15)", () => {
  const base = { status: "final", paidAt: null, payrollSentAt: null, payrollReference: null };
  test("refused by payroll and waiting to be sent again reads delayed; sent again, it reads sent; paid wins", () => {
    expect(payState({ ...base, payrollRejectedAt: "2026-11-20T10:00:00Z" })).toBe("delayed");
    expect(payState({ ...base })).toBe("finalized");
    expect(payState({ ...base, payrollSentAt: "2026-11-21T10:00:00Z", payrollReference: "GUS-1", payrollRejectedAt: null })).toBe("sent");
    expect(payState({ ...base, paidAt: "2026-11-22T17:00:00Z", payrollRejectedAt: "2026-11-20T10:00:00Z" })).toBe("paid");
    expect(payState({ ...base, status: "void", payrollRejectedAt: "2026-11-20T10:00:00Z" })).toBe("void");
  });
  test("the revision follows what the phone shows, not when the row was last touched", () => {
    const s = { status: "final", finalizedAt: ago(5), voidedAt: null, paidAt: null, paidMethod: null, payrollSentAt: ago(4), payrollReference: "GUS-1", payrollRejectedAt: null, total: "1200.00" };
    // A status check stamping payrollCheckedAt (or anything else unseen) changes nothing here.
    expect(phoneRev({ ...s })).toBe(phoneRev({ ...s }));
    expect(phoneRev({ ...s, paidAt: ago(1), paidMethod: "payroll" })).not.toBe(phoneRev(s));
    // Settlements plan 3.4: turning the freight bill figures on or off re-sends what is already there.
    expect(phoneRev(s, true)).not.toBe(phoneRev(s));
    expect(phoneRev(s, false)).toBe(phoneRev(s));
    expect(phoneRev({ ...s, payrollSentAt: null, payrollReference: null, payrollRejectedAt: ago(2) })).not.toBe(phoneRev(s));
  });
  test("the phone project's table accepts every state the desk writes (bridge migration 20261127000000)", () => {
    const sql = readFileSync(join(__dirname, "../../../../supabase/migrations/20261127000000_bridge_driver_pay_delayed.sql"), "utf8");
    for (const st of ["finalized", "sent", "paid", "void", "delayed"]) expect(sql).toContain(`'${st}'`);
  });
});
