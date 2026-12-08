import { describe, expect, test, vi } from "vitest";
import { endOfCentralDay } from "@/lib/fleet-forms";
import { parseCsv } from "@/lib/import-csv";

const state = vi.hoisted(() => ({
  tz: "America/New_York",
  terminal: null as string | null,
  near: { miles: new Map<string, number>() } as { error: string } | { miles: Map<string, number> },
  calls: [] as Array<Record<string, unknown>>,
  total: 0,
  rows: [] as Array<Record<string, unknown>>
}));

vi.mock("@/server/tl/workspace", () => ({ currentWorkspaceId: () => "exp-ws" }));
vi.mock("@/server/tl/zone", () => ({ workspaceTimezone: async () => state.tz }));
vi.mock("@/server/tl/terminal", () => ({ currentTerminal: async () => state.terminal }));
vi.mock("@/server/tl/radar-near", () => ({
  unitsNear: async () => state.near
}));
vi.mock("@/server/tl/trailers", () => ({
  listTrailersPage: async (q: Record<string, unknown>) => {
    state.calls.push(q);
    const size = Number(q.pageSize ?? 50);
    const page = Number(q.page ?? 1);
    const start = (page - 1) * size;
    const pages = Math.max(1, Math.ceil(state.total / size));
    return { rows: state.rows.slice(start, start + size), total: state.total, page, pages, pageSize: size, sort: { key: "number", dir: "asc" }, q: "", dwellTerms: { freeHours: 48, perDay: 75 } };
  }
}));

import { buildExport } from "@/server/tl/exports";

const row = (i: number) => ({
  id: `tr-${i}`,
  number: `T-${String(i).padStart(4, "0")}`,
  type: "dry_van",
  year: 2022,
  vin: `1GRAA0629NT${String(i).padStart(6, "0")}`,
  lengthFt: 53,
  unhookedAt: new Date("2026-12-01T12:00:00Z"),
  plate: `PL${i}`,
  plateState: "TX",
  ownership: "owned",
  status: "available",
  terminal: "Dallas",
  location: "Yard A",
  hookedTo: null,
  onLoads: [],
  registrationExpiry: endOfCentralDay("2027-03-31"),
  inspectionExpiry: endOfCentralDay("2027-06-30"),
  compliance: "ok",
  blocker: null,
  archived: false,
  dwell: { hours: 96, days: 4, overFreeHours: 48, alert: true, computedDays: 2, computedRate: 75, computedAmount: 150, billableDays: 2, rate: 75, amount: 150, waived: false, source: { days: "company", rate: "company" } },
  dwellTyped: { rate: null, days: null, waived: false, by: null, note: null }
});

describe("Phase 4.3: trailers export fidelity", () => {
  const NOW = new Date("2026-12-08T15:00:00Z");

  test("caps rows at maxRows and marks filename with -first-N, preserves Eastern calendar dates, sitting, and new columns", async () => {
    state.calls = [];
    state.tz = "America/New_York";
    state.rows = [row(1), row(2), row(3)];
    state.total = 5;

    const out = await buildExport("trailers", { sitting: "over", sort: "sitting" }, NOW, { maxRows: 2 });
    expect(out).not.toBeNull();
    expect(out!.filename).toBe("truelane-desk-trailers-first-2-2026-12-08.csv");
    expect(state.calls[0]).toMatchObject({ sitting: "over", sort: "sitting", pageSize: 2 });

    const table = parseCsv(out!.csv);
    const header = table[0]!;
    expect(header).toEqual(["Number", "Type", "Plate", "Plate state", "Year", "Length (ft)", "VIN", "Ownership", "Status", "Terminal", "Location", "Hooked to", "On now", "Sitting", "Owed", "Registration good through", "Inspection good through", "Papers"]);
    expect(table).toHaveLength(3); // header + 2 capped rows
    const idx = (col: string) => header.indexOf(col);
    expect(table[1]![idx("Year")]).toBe("2022");
    expect(table[1]![idx("Length (ft)")]).toBe("53");
    expect(table[1]![idx("VIN")]).toBe("1GRAA0629NT000001");
    expect(table[1]![idx("Sitting")]).toContain("4 days");
    expect(table[1]![idx("Owed")]).toBe("150.00");
    // 2027-03-31 saved on Central end-of-day stays 2027-03-31 even when exported for an Eastern workspace.
    expect(table[1]![idx("Registration good through")]).toBe("2027-03-31");
  });

  test("near=nowhere (error or empty) exports header only with 0 rows, never falling back to all trailers", async () => {
    state.calls = [];
    state.near = { error: "Could not locate nowhere." };
    const errOut = await buildExport("trailers", { near: "nowhere", r: "25" }, NOW);
    expect(state.calls).toHaveLength(0);
    expect(errOut!.filename).toBe("truelane-desk-trailers-2026-12-08.csv");
    expect(parseCsv(errOut!.csv)).toHaveLength(1);

    state.near = { miles: new Map() };
    const emptyOut = await buildExport("trailers", { near: "75201", r: "10" }, NOW);
    expect(state.calls).toHaveLength(0);
    expect(parseCsv(emptyOut!.csv)).toHaveLength(1);

    state.near = { miles: new Map([["tr-1", 4.2]]) };
    state.rows = [row(1)];
    state.total = 1;
    const hitOut = await buildExport("trailers", { near: "75201", r: "10" }, NOW);
    expect(state.calls[0]).toMatchObject({ onlyIds: ["tr-1"] });
    expect(parseCsv(hitOut!.csv)).toHaveLength(2);
  });
});
