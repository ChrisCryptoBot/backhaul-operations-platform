import { describe, expect, it } from "vitest";
import { isFiltered, NO_STATEMENT_FILTER, parseStatementFilter, statementFilterParams } from "@/lib/statement-filter";
import { lateText } from "@/server/tl/settlement";

/** Settlements plan 5.2 and 5.5: the Finalized list's filter, read loosely from the address. */
describe("statement filter", () => {
  it("reads a search, a period and a tab; anything it does not understand is left out", () => {
    expect(parseStatementFilter({})).toEqual(NO_STATEMENT_FILTER);
    expect(parseStatementFilter({ q: "  ST-0042 ", from: "2026-11-01", to: "2026-11-30", tab: "unpaid" })).toEqual({ q: "ST-0042", from: "2026-11-01", to: "2026-11-30", tab: "unpaid" });
    expect(parseStatementFilter({ from: "2026-02-30", to: "yesterday", tab: "everything" })).toEqual(NO_STATEMENT_FILTER);
    expect(parseStatementFilter({ q: ["Pat", "Sam"] }).q).toBe("Pat");
  });

  it("a period typed the wrong way round reads as the stretch between the two days", () => {
    expect(parseStatementFilter({ from: "2026-11-30", to: "2026-11-01" })).toMatchObject({ from: "2026-11-01", to: "2026-11-30" });
  });

  it("goes back into the address with only what is set", () => {
    const f = parseStatementFilter({ q: "Pat", tab: "paid" });
    expect(isFiltered(f)).toBe(true);
    expect(statementFilterParams(f)).toEqual({ q: "Pat", tab: "paid" });
    expect(statementFilterParams(NO_STATEMENT_FILTER)).toEqual({});
    expect(isFiltered(NO_STATEMENT_FILTER)).toBe(false);
  });

  it("a search is cut to 80 characters and its spaces closed up", () => {
    expect(parseStatementFilter({ q: `a   b${"x".repeat(200)}` }).q).toHaveLength(80);
    expect(parseStatementFilter({ q: "a   b" }).q).toBe("a b");
  });
});

describe("late, from a closed period (settlements plan 5.2, N-18)", () => {
  it("names the loads and the statement that already covered their days", () => {
    expect(lateText([])).toBeNull();
    expect(lateText([{ loadNumber: "L-1", number: "ST-0040" }])).toBe("Late, from a closed period: L-1 was delivered inside the period ST-0040 already settled. Check it was not paid there some other way.");
    expect(lateText([1, 2, 3, 4].map((i) => ({ loadNumber: `L-${i}`, number: "ST-0040" })))).toContain("L-1, L-2, L-3 and 1 more were delivered");
  });
});
