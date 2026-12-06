/**
 * Numbers as a person types them into the desk, read strictly (loads review 2026-12-05, L9). JavaScript's Number() takes "0x10", "1e3", "Infinity" and " 12 " as numbers; a rate,
 * a mile or a temperature is never written that way, so those are refused instead of saved as something nobody typed. Thousands commas and a leading dollar sign are dropped
 * ("$1,500" is 1500). Pure.
 */

/** A decimal: digits with at most one point, optionally signed when `signed`. NaN when it is not one; null when blank. */
export function readDecimal(raw: string | null | undefined, opts: { signed?: boolean } = {}): number | null {
  const s = (raw ?? "").trim().replace(/^\$/, "").replace(/,/g, "");
  if (s === "") return null;
  const ok = opts.signed ? /^-?(\d+(\.\d*)?|\.\d+)$/ : /^(\d+(\.\d*)?|\.\d+)$/;
  return ok.test(s) ? Number(s) : Number.NaN;
}

/** A pay rate as typed: strictly a positive decimal (never hex, exponent or Infinity), or null. */
export function parsePayRate(raw: string | null | undefined): number | null {
  const n = readDecimal(raw);
  return n != null && Number.isFinite(n) && n > 0 ? n : null;
}

/** A whole number: digits only (thousands commas allowed). NaN when it is not one; null when blank. */
export function readWhole(raw: string | null | undefined): number | null {
  const s = (raw ?? "").trim().replace(/,/g, "");
  if (s === "") return null;
  return /^\d+$/.test(s) ? Number(s) : Number.NaN;
}
