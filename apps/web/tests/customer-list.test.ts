import { describe, expect, it } from "vitest";
import { listPage } from "../src/lib/list-page";
import { customerList, type ScoreRow } from "../src/lib/customer-list";

const row = (name: string, loads: number): ScoreRow => ({ name, loads, gross: loads * 1000, rpm: null, marketVariancePct: null, avgDaysToPay: null, avgWaitMinutes: null, onTimeArrivals: null, leadDays: null, rolled: 0, lost: 0 });

describe("the Customers list the screen and its CSV share", () => {
  const records = [
    { id: "r1", name: "Redwood Load Partners", kind: "broker", mcNumber: "384859", defaultPayTermsDays: 30 },
    { id: "r2", name: "Zephyr Foods", kind: "shipper", mcNumber: null, defaultPayTermsDays: 15 }
  ];
  const { all, recordOf, sorters, text } = customerList([row("redwood load partners", 4), row("No customer", 2)], records, (n) => row(n, 0));

  it("keeps a record with no loads in the period, once, and finds each row's record whatever its capitals", () => {
    expect(all.map((b) => b.name)).toEqual(["redwood load partners", "No customer", "Zephyr Foods"]);
    expect(recordOf(all[0]!)?.id).toBe("r1");
    expect(recordOf(all[1]!)).toBeUndefined();
  });

  it("searches the MC and the kind as the screen does, and sorts by terms with no terms last", () => {
    expect(listPage(all, { q: "384859", text, sorters }).rows.map((b) => b.name)).toEqual(["redwood load partners"]);
    expect(listPage(all, { q: "shipper", text, sorters }).rows.map((b) => b.name)).toEqual(["Zephyr Foods"]);
    expect(listPage(all, { sort: "terms", text, sorters }).rows.map((b) => b.name)).toEqual(["Zephyr Foods", "redwood load partners", "No customer"]);
  });
});
