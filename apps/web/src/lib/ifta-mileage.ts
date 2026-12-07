/**
 * Which of a quarter's mileage rows count for each truck (money plan Wave 5 step 5b, IFTA review M1): ELD first, then a jurisdiction-miles file, then routed. A truck with any ELD rows uses ELD
 * rows only (from the one ELD read most recently, if two companies ever reported it); a truck with none uses its imported rows; a truck with neither uses its routed rows. Pure, and the one rule
 * every reader goes through (the summary, the return, the audit), so reading the ELD after importing or routing a truck can never count it twice, whatever order they were run in.
 */
export type IftaMethod = "eld" | "import" | "routed";
export const IFTA_METHODS: readonly IftaMethod[] = ["eld", "import", "routed"];
export const isIftaMethod = (m: unknown): m is IftaMethod => m === "eld" || m === "import" || m === "routed";

/** The order a truck's miles are taken in: higher wins. */
export const methodRank = (m: string): number => (m === "eld" ? 2 : m === "import" ? 1 : 0);
/** How a method reads on the screens and in the CSVs. */
export const methodLabel = (m: string | null | undefined): string => (m === "eld" ? "ELD" : m === "import" ? "Miles file" : m === "routed" ? "Routed" : "No miles");
/** Whether the method splits loaded from empty miles: a miles file does not (IFTA review Phase 4, the import leaves the split out). */
export const methodSplits = (m: string): boolean => m !== "import";
/** The methods that cover a truck so routing leaves it alone: ELD or a miles file. */
export const COVERS_ROUTING: readonly IftaMethod[] = ["eld", "import"];

export type MileageGroup = { vehicleId: string; method: string; source: string; syncedAt: Date | null };

/** Each truck's counted method and source. */
export function countedSource(groups: readonly MileageGroup[]): Map<string, { method: IftaMethod; source: string }> {
  const best = new Map<string, MileageGroup>();
  for (const g of groups) {
    if (!isIftaMethod(g.method)) continue;
    const had = best.get(g.vehicleId);
    const r = methodRank(g.method);
    const hr = had ? methodRank(had.method) : -1;
    const at = g.syncedAt?.getTime() ?? 0;
    const hadAt = had?.syncedAt?.getTime() ?? 0;
    if (!had || r > hr || (r === hr && at > hadAt) || (r === hr && at === hadAt && g.source < had.source)) best.set(g.vehicleId, g);
  }
  return new Map([...best].map(([v, g]) => [v, { method: g.method as IftaMethod, source: g.source }]));
}

/** Only the rows that count: each truck's counted method and source. */
export function countedRows<T extends { vehicleId: string; method: string; source: string }>(rows: readonly T[], chosen: Map<string, { method: IftaMethod; source: string }>): T[] {
  return rows.filter((r) => {
    const c = chosen.get(r.vehicleId);
    return c != null && c.method === r.method && c.source === r.source;
  });
}
