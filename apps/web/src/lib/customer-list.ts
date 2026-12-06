import { kindLabel } from "./customer";

/**
 * The Customers list as the screen and its CSV both read it (Customers review, also seen): every customer with finished loads in the period, then every record with none yet,
 * searched on its name, MC and kind and sorted by the same columns. One place, so the file is what was on screen. Pure.
 */
export type ScoreRow = {
  name: string;
  loads: number;
  gross: number;
  rpm: number | null;
  marketVariancePct: number | null;
  avgDaysToPay: number | null;
  avgWaitMinutes: number | null;
  onTimeArrivals: number | null;
  leadDays: number | null;
  rolled: number;
  lost: number;
};
export type ListRecord = { id: string; name: string; kind: string; mcNumber: string | null; defaultPayTermsDays: number | null };

export function customerList<B extends ScoreRow, R extends ListRecord>(brokers: readonly B[], records: readonly R[], empty: (name: string) => B) {
  const byName = new Map(records.map((r) => [r.name.toLowerCase(), r]));
  const known = new Set(brokers.map((b) => b.name.toLowerCase()));
  const all = [...brokers, ...records.filter((r) => !known.has(r.name.toLowerCase())).map((r) => empty(r.name))];
  const recordOf = (b: B): R | undefined => byName.get(b.name.toLowerCase());
  const kindOf = (b: B) => {
    const r = recordOf(b);
    return r ? kindLabel(r.kind) : null;
  };
  const sorters: Record<string, (b: B) => number | string | null> = {
    broker: (b) => b.name,
    kind: kindOf,
    terms: (b) => recordOf(b)?.defaultPayTermsDays ?? null,
    loads: (b) => b.loads,
    gross: (b) => b.gross,
    rpm: (b) => b.rpm,
    market: (b) => b.marketVariancePct,
    pay: (b) => b.avgDaysToPay,
    wait: (b) => b.avgWaitMinutes,
    ontime: (b) => b.onTimeArrivals,
    lead: (b) => b.leadDays,
    rolled: (b) => b.rolled,
    lost: (b) => b.lost
  };
  const text = (b: B) => [b.name, recordOf(b)?.mcNumber, kindOf(b)].filter(Boolean).join(" ");
  return { all, recordOf, kindOf, sorters, text };
}
