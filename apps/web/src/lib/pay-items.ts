import { usd } from "./desk-format";
import type { AdjustmentType } from "./adjustments";

/**
 * The extras a fleet pays its drivers, and what a percent of the load covers (settlements plan 4.7, Q4 and Q-B). Pure. Both are the fleet's to choose, never the desk's: its rates are settings that
 * start at common figures, and a percent covers the rate and the fuel surcharge plus whichever billed charges the fleet ticks (a driver's own agreement can differ, and so can one load's). An extra is
 * only ever suggested: a person adds it.
 */
export const PAY_ITEMS = [
  { item: "detention", label: "Detention", unit: "an hour", amountCents: 3500, afterMinutes: 120 },
  { item: "layover", label: "Layover", unit: "a day", amountCents: 12500, afterMinutes: null },
  { item: "extra_stop", label: "Extra stop", unit: "each", amountCents: 4000, afterMinutes: null },
  { item: "tarp", label: "Tarp", unit: "each", amountCents: 5000, afterMinutes: null }
] as const;
export type PayItemKey = (typeof PAY_ITEMS)[number]["item"];
export type PayItemRate = { item: PayItemKey; amountCents: number; afterMinutes: number | null };
export const DEFAULT_PAY_ITEMS: readonly PayItemRate[] = PAY_ITEMS.map((p) => ({ item: p.item, amountCents: p.amountCents, afterMinutes: p.afterMinutes }));
export const payItemLabel = (k: PayItemKey): string => PAY_ITEMS.find((p) => p.item === k)!.label;

/** The fleet's rates over the defaults. A rate of zero is the fleet's choice too: it does not pay that item, so it is never suggested. */
export function resolvePayItems(rows: ReadonlyArray<{ item: string; amountCents: number; afterMinutes: number | null }>): PayItemRate[] {
  return DEFAULT_PAY_ITEMS.map((d) => {
    const r = rows.find((x) => x.item === d.item);
    return r ? { item: d.item, amountCents: r.amountCents, afterMinutes: d.afterMinutes == null ? null : (r.afterMinutes ?? d.afterMinutes) } : { ...d };
  });
}

export type PayItemForm = Record<string, { amount: string; hours?: string }>;
/** The settings form, checked: dollars and cents from 0 to 10,000; detention starts after 0 to 24 hours, to the quarter. */
export function checkPayItems(form: PayItemForm): { ok: true; rows: PayItemRate[] } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const rows: PayItemRate[] = [];
  for (const d of PAY_ITEMS) {
    const f = form[d.item];
    const m = /^\$?(\d{1,5})(?:\.(\d{1,2}))?$/.exec((f?.amount ?? "").trim().replace(/,/g, ""));
    const amountCents = m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || "0") : null;
    if (amountCents == null || amountCents > 1_000_000) errors[d.item] = "Dollars and cents, 0 to 10,000.";
    let afterMinutes: number | null = null;
    if (d.afterMinutes != null) {
      const raw = (f?.hours ?? "").trim();
      const h = /^\d{1,2}(\.\d{1,2})?$/.test(raw) ? Number(raw) : null;
      if (h == null || h > 24 || (h * 4) % 1 !== 0) errors[`${d.item}.hours`] = "Hours, 0 to 24, to the quarter.";
      else afterMinutes = h * 60;
    }
    if (amountCents != null) rows.push({ item: d.item, amountCents, afterMinutes });
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, rows };
}

// ── What a percent covers ─────────────────────────────────────────────────────────────────────

/** The billed charges a percent can cover besides the rate and the fuel surcharge, by the kind of the invoice line. A credit is never one: a short pay is not the driver's. */
export const COVER_KINDS = [
  { key: "detention", label: "Detention" },
  { key: "layover", label: "Layover" },
  { key: "stop_off", label: "Stop-offs" },
  { key: "lumper", label: "Lumper" },
  { key: "other", label: "Other charges" }
] as const;
export type CoverKind = (typeof COVER_KINDS)[number]["key"];
export const isCoverKind = (v: unknown): v is CoverKind => COVER_KINDS.some((c) => c.key === v);
export const coverLabel = (k: string): string => COVER_KINDS.find((c) => c.key === k)?.label ?? k;
/** As stored, "detention,layover"; anything else in it dropped, in the list's own order. */
export const parseCovers = (v: string | null | undefined): CoverKind[] => {
  const got = new Set((v ?? "").split(","));
  return COVER_KINDS.map((c) => c.key).filter((k) => got.has(k));
};
export const coversText = (kinds: readonly CoverKind[]): string => COVER_KINDS.map((c) => c.key).filter((k) => kinds.includes(k)).join(",");
/** A driver's own choice wins; none is the fleet's. An empty choice of the driver's own ("") is a choice: the rate and the fuel surcharge only. */
export const resolveCovers = (driver: string | null | undefined, fleet: string | null | undefined): CoverKind[] => parseCovers(driver ?? fleet);
/** "the rate and the fuel surcharge", "the rate, the fuel surcharge, detention and layover". */
export function coversWords(kinds: readonly CoverKind[]): string {
  const extra = COVER_KINDS.filter((c) => kinds.includes(c.key)).map((c) => c.label.toLowerCase());
  const all = ["the rate", "the fuel surcharge", ...extra];
  return `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
}

/** What a line's billed charges are, by kind, in whole dollars and cents; and what of them a percent takes in. */
export type BilledCharge = { kind: CoverKind; amount: number };
export const coveredCents = (charges: readonly BilledCharge[] | undefined, kinds: readonly CoverKind[]): number => (charges ?? []).reduce((n, c) => (kinds.includes(c.kind) ? n + Math.round(c.amount * 100) : n), 0);

// ── Suggested extras ──────────────────────────────────────────────────────────────────────────

export type SuggestStop = { waitMinutes: number | null };
export type SuggestLoad = { loadId: string; loadNumber: string | null; stops: readonly SuggestStop[]; layover: boolean };
export type Suggestion = { key: string; loadId: string; loadNumber: string | null; type: AdjustmentType; amount: number; text: string; note: string };

const hoursText = (minutes: number) => `${Number((minutes / 60).toFixed(2))} h`;

/**
 * The extras one load looks to have earned at the fleet's rates: the wait past the free time at each stop, a layover the load carries, the stops past the first pickup and the last drop. A tarp is not
 * on the load's record, so it is typed, at the fleet's rate. Never added by itself.
 */
export function suggestExtras(load: SuggestLoad, rates: readonly PayItemRate[]): Suggestion[] {
  const rate = (k: PayItemKey) => rates.find((r) => r.item === k)!;
  const out: Suggestion[] = [];
  const add = (type: AdjustmentType & PayItemKey, cents: number, text: string) => {
    if (cents > 0) out.push({ key: `${load.loadId}:${type}`, loadId: load.loadId, loadNumber: load.loadNumber, type, amount: cents / 100, note: text, text: `${payItemLabel(type)} ${text} = ${usd(cents / 100, 2)}` });
  };
  const det = rate("detention");
  const free = det.afterMinutes ?? 0;
  const over = load.stops.reduce((n, s) => n + Math.max(0, (s.waitMinutes ?? 0) - free), 0);
  add("detention", Math.round((over * det.amountCents) / 60), `${hoursText(over)} × ${usd(det.amountCents / 100, 2)}`);
  if (load.layover) add("layover", rate("layover").amountCents, `1 day × ${usd(rate("layover").amountCents / 100, 2)}`);
  const extra = Math.max(0, load.stops.length - 2);
  add("extra_stop", extra * rate("extra_stop").amountCents, `${extra} × ${usd(rate("extra_stop").amountCents / 100, 2)}`);
  return out;
}

/** The billed charge that is the same money as an extra, if there is one. */
export const COVERED_BY: Partial<Record<AdjustmentType, CoverKind>> = { detention: "detention", layover: "layover", extra_stop: "stop_off" };

/**
 * The suggestions still to offer on a draft as it stands: not one already on it, not one this load's percent takes in (the same money is never offered twice), and no detention on an hourly load,
 * whose wait is already in its hours.
 */
export function openSuggestions(all: readonly Suggestion[], lines: ReadonlyArray<{ loadId: string; hourly: boolean; covers: readonly CoverKind[] }>, rows: ReadonlyArray<{ type?: string; loadId?: string }>): Suggestion[] {
  return all.filter((s) => {
    const line = lines.find((l) => l.loadId === s.loadId);
    if (!line || rows.some((r) => r.type === s.type && r.loadId === s.loadId)) return false;
    if (line.hourly && s.type === "detention") return false;
    const kind = COVERED_BY[s.type];
    return !kind || !line.covers.includes(kind);
  });
}

/** What a type typed by hand starts at: the fleet's rate for one. Detention is by the hour, so it has no one amount. */
export const typedStart = (type: string, rates: readonly PayItemRate[]): string | null => {
  const r = type === "detention" ? undefined : rates.find((x) => x.item === type);
  return r && r.amountCents > 0 ? (r.amountCents / 100).toFixed(2) : null;
};
