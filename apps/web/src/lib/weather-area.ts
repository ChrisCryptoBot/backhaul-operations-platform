/**
 * Which units sit inside a severe-weather area (Radar map row 12, Phase D): drawn from the alerts the map already has, in the browser, so the points stay free of any network call and a slow
 * NWS never holds up the map. Pure.
 */
type Ring = ReadonlyArray<ReadonlyArray<number>>;
type Geometry = { type: "Polygon"; coordinates: ReadonlyArray<Ring> } | { type: "MultiPolygon"; coordinates: ReadonlyArray<ReadonlyArray<Ring>> };

/** Ray casting on [lng, lat] pairs: inside the ring or not (a point on an edge may go either way). */
function inRing(lng: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i] as [number, number];
    const [xj, yj] = ring[j] as [number, number];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Inside a polygon: inside its outer ring and in none of its holes. */
const inPolygon = (lng: number, lat: number, rings: ReadonlyArray<Ring>): boolean => rings.length > 0 && inRing(lng, lat, rings[0]!) && !rings.slice(1).some((h) => inRing(lng, lat, h));

export function inGeometry(lng: number, lat: number, g: Geometry): boolean {
  return g.type === "Polygon" ? inPolygon(lng, lat, g.coordinates) : g.coordinates.some((p) => inPolygon(lng, lat, p));
}

/** The units (trucks first, by name) inside any of the areas. */
export function unitsInWeather<P extends { k: "t" | "r"; lat: number; lng: number; name: string }>(points: readonly P[], features: ReadonlyArray<{ geometry: Geometry }>): P[] {
  if (features.length === 0) return [];
  return points.filter((p) => features.some((f) => inGeometry(p.lng, p.lat, f.geometry))).sort((a, b) => (a.k === b.k ? a.name.localeCompare(b.name) : a.k === "t" ? -1 : 1));
}

/** "3 severe (2 from forecast zones) · 4 not drawn yet · 9 at sea, not drawn": what the weather layer shows and what it leaves out. */
export function weatherLine(w: { features: ReadonlyArray<{ properties: { byZone?: true } }>; skippedNoShape: number; marine?: number }): string {
  const byZone = w.features.filter((f) => f.properties.byZone).length;
  return [
    `${w.features.length} severe${byZone > 0 ? ` (${byZone} from forecast zones)` : ""}`,
    w.skippedNoShape > 0 ? `${w.skippedNoShape} not drawn yet` : null,
    (w.marine ?? 0) > 0 ? `${w.marine} at sea, not drawn` : null
  ]
    .filter(Boolean)
    .join(" · ");
}

/** About 500 m: finer than a warning's own edge means anything to a dispatcher, coarse enough that a coastline zone does not weigh the map down. */
export const ZONE_SIMPLIFY_DEG = 0.005;

/** Douglas-Peucker on a closed ring: the points that matter to its outline within `tol` degrees, first and last kept. */
function simplify(pts: number[][], tol: number): number[][] {
  if (pts.length <= 4) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = pts[a]!;
    const [bx, by] = pts[b]!;
    const dx = bx! - ax!;
    const dy = by! - ay!;
    const len = Math.hypot(dx, dy);
    let far = -1;
    let farD = tol;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i]!;
      const d = len === 0 ? Math.hypot(px! - ax!, py! - ay!) : Math.abs(dy * (px! - ax!) - dx * (py! - ay!)) / len;
      if (d > farD) {
        far = i;
        farD = d;
      }
    }
    if (far >= 0) {
      keep[far] = 1;
      stack.push([a, far], [far, b]);
    }
  }
  return pts.filter((_, i) => keep[i] === 1);
}

/** A Polygon or MultiPolygon's coordinates, rounded to about 100 m, the points rounding made the same dropped and each ring simplified (first and last kept, so still closed). Null when no ring is left. */
export function tidyShape(type: "Polygon" | "MultiPolygon", coordinates: unknown[]): Geometry | null {
  const g = { type, coordinates };
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  // A ring rounded, with the points rounding made the same dropped (the first and last stay, so it is still closed); a ring left with under four points is no area.
  const ring = (v: unknown): number[][] | null => {
    if (!Array.isArray(v)) return null;
    const out: number[][] = [];
    for (const pt of v) {
      if (!Array.isArray(pt) || typeof pt[0] !== "number" || typeof pt[1] !== "number") return null;
      const q = [r3(pt[0]), r3(pt[1])];
      const last = out[out.length - 1];
      if (!last || last[0] !== q[0] || last[1] !== q[1]) out.push(q);
    }
    const kept = simplify(out, ZONE_SIMPLIFY_DEG);
    return kept.length >= 4 ? kept : null;
  };
  const polygon = (v: unknown): number[][][] | null => {
    if (!Array.isArray(v)) return null;
    const rings = v.map(ring);
    return rings[0] ? (rings.filter((x): x is number[][] => x != null)) : null;
  };
  if (g.type === "Polygon") {
    const p = polygon(g.coordinates);
    return p ? { type: "Polygon", coordinates: p } : null;
  }
  const parts = g.coordinates.map(polygon).filter((x): x is number[][][] => x != null);
  return parts.length > 0 ? { type: "MultiPolygon", coordinates: parts } : null;
}
