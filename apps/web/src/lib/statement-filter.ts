/**
 * Settlements plan 5.2 and 5.5: what the Finalized list (and its CSVs) is narrowed to. A search over the statement number and the driver's name, a "finalized between" period on the
 * workspace's own calendar, and a tab: every statement, the ones still to pay (not paid and not with payroll), or the ones paid. Read loosely from the URL: anything not understood is
 * left out, never an error, so a link someone kept still opens.
 */
export type StatementTab = "all" | "unpaid" | "paid";
export type StatementFilter = { q: string | null; from: string | null; to: string | null; tab: StatementTab };

export const NO_STATEMENT_FILTER: StatementFilter = { q: null, from: null, to: null, tab: "all" };

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const realDay = (s: string): boolean => {
  if (!YMD.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

const one = (v: string | string[] | null | undefined): string => (Array.isArray(v) ? (v[0] ?? "") : (v ?? "")).trim();

export function parseStatementFilter(query: Record<string, string | string[] | undefined | null>): StatementFilter {
  const q = one(query.q).replace(/\s+/g, " ").slice(0, 80);
  let from = one(query.from);
  let to = one(query.to);
  if (!realDay(from)) from = "";
  if (!realDay(to)) to = "";
  // Typed the wrong way round: read as the stretch between them.
  if (from && to && to < from) [from, to] = [to, from];
  const tab = one(query.tab);
  return { q: q === "" ? null : q, from: from || null, to: to || null, tab: tab === "unpaid" || tab === "paid" ? tab : "all" };
}

export const isFiltered = (f: StatementFilter): boolean => f.q != null || f.from != null || f.to != null || f.tab !== "all";

/** The filter as URL parameters, for the list's links and its export links (empty values left out). */
export function statementFilterParams(f: StatementFilter): Record<string, string> {
  const out: Record<string, string> = {};
  if (f.q) out.q = f.q;
  if (f.from) out.from = f.from;
  if (f.to) out.to = f.to;
  if (f.tab !== "all") out.tab = f.tab;
  return out;
}
