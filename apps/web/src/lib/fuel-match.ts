/**
 * The same fill read twice, once from a card company and once from a file (Fuel review 1.3). The card's id and the file's id never agree, and the card's time is when the purchase posted while
 * the file's is when it was pumped, so neither the purchase key nor the duplicate flag's 30 minutes catches it. Two purchases are the same fill when they are on the same truck on the same day
 * (each on the desk's clock), the charge is within a dollar, and the gallons are within half a gallon (or one side has no gallons, when the charge alone decides). Each kept purchase answers for
 * one incoming purchase at most, so two real fills of the same size on one day stay two. Pure.
 */
export type FillKey = { vehicleId: string | null; day: string; gallons: number | null; amount: number };

export const FILL_AMOUNT_GAP = 1;
export const FILL_GALLON_GAP = 0.5;

export function sameFill(a: FillKey, b: FillKey): boolean {
  if (a.vehicleId == null || a.vehicleId !== b.vehicleId || a.day !== b.day) return false;
  if (Math.abs(a.amount - b.amount) > FILL_AMOUNT_GAP) return false;
  return a.gallons == null || b.gallons == null || Math.abs(a.gallons - b.gallons) <= FILL_GALLON_GAP;
}

/** For each incoming purchase, the index of the kept purchase it is the same fill as, or nothing. A kept purchase is used once; the closest charge wins when two could. */
export function pairFills(incoming: readonly FillKey[], kept: readonly FillKey[]): Map<number, number> {
  const used = new Set<number>();
  const out = new Map<number, number>();
  incoming.forEach((a, i) => {
    let best = -1;
    let gap = Infinity;
    kept.forEach((b, j) => {
      if (used.has(j) || !sameFill(a, b)) return;
      const g = Math.abs(a.amount - b.amount);
      if (g < gap) {
        gap = g;
        best = j;
      }
    });
    if (best >= 0) {
      used.add(best);
      out.set(i, best);
    }
  });
  return out;
}
