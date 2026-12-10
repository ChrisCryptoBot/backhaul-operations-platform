import { afterEach, describe, expect, it } from "vitest";
import { NWS_ALERTS_URL, NWS_USER_AGENT, WEATHER_TIMEOUT_MS, WEATHER_TTL_MS, ZONE_MAX, ZONE_TTL_MS, forgetWeather, isLandZone, radarWeather, readAlerts, readZoneShape } from "@/server/tl/radar-weather";
import { inGeometry, unitsInWeather, weatherLine } from "@/lib/weather-area";

/**
 * The radar's weather (src/server/tl/radar-weather.ts): the NWS's active alerts, cut to severe and extreme ones with a drawn area and to the five fields the tooltip shows; cached five minutes;
 * three seconds at most; any failure is an empty layer, never an error. The fetch is stubbed: nothing leaves the machine.
 */
const square: number[][][] = [[[-97, 32], [-96, 32], [-96, 33], [-97, 33], [-97, 32]]];
const alert = (over: Record<string, unknown>) => ({
  type: "Feature",
  id: "https://api.weather.gov/alerts/x",
  geometry: { type: "Polygon", coordinates: square },
  properties: { id: "urn:1", event: "Tornado Warning", severity: "Extreme", headline: "Tornado Warning issued", expires: "2026-11-13T23:00:00-06:00", description: "LONG TEXT", instruction: "TAKE COVER", areaDesc: "Dallas", senderName: "NWS Fort Worth", ...over }
});
const body = {
  features: [
    alert({}),
    alert({ id: "urn:2", event: "Severe Thunderstorm Warning", severity: "Severe" }),
    { ...alert({ id: "urn:3", event: "Flood Warning", severity: "Severe" }), geometry: { type: "MultiPolygon", coordinates: [square, square] } },
    { ...alert({ id: "urn:4", event: "Winter Storm Warning", severity: "Severe" }), geometry: null },
    alert({ id: "urn:5", event: "Wind Advisory", severity: "Moderate" }),
    alert({ id: "urn:6", event: "Special Weather Statement", severity: "Minor" }),
    { ...alert({ id: "urn:7", event: "Odd", severity: "Severe" }), geometry: { type: "Point", coordinates: [-97, 32] } }
  ]
};
const ok = (json: unknown) => (async () => ({ ok: true, json: async () => json })) as unknown as typeof fetch;

afterEach(() => forgetWeather());

describe("which alerts are drawn", () => {
  it("keeps severe and extreme alerts with a Polygon or MultiPolygon, and counts the ones with no area and no zone", () => {
    const { features, skippedNoShape, zoneOnly, marine } = readAlerts(body);
    expect(features.map((f) => f.properties.id)).toEqual(["urn:1", "urn:2", "urn:3"]);
    expect(features.map((f) => f.geometry.type)).toEqual(["Polygon", "Polygon", "MultiPolygon"]);
    expect(skippedNoShape).toBe(1); // the winter storm with no geometry and no zones; moderate, minor and the point are not counted
    expect([zoneOnly, marine]).toEqual([[], 0]);
  });

  it("an alert with no area keeps its land zones to be drawn; one over water only is counted as at sea", () => {
    const z = (id: string, zones: string[]) => ({ ...alert({ id, event: "Winter Storm Warning", severity: "Severe", affectedZones: zones }), geometry: null });
    const out = readAlerts({ features: [z("urn:w", ["https://api.weather.gov/zones/forecast/MTZ060", "https://api.weather.gov/zones/forecast/PKZ782", "https://api.weather.gov/zones/forecast/MTZ060"]), z("urn:s", ["https://api.weather.gov/zones/forecast/PKZ782"]), z("urn:x", ["https://evil.example/zones/forecast/MTZ001"])] });
    expect(out.zoneOnly).toEqual([{ properties: expect.objectContaining({ id: "urn:w" }), zones: ["https://api.weather.gov/zones/forecast/MTZ060"] }]);
    expect(out.marine).toBe(1);
    expect(out.skippedNoShape).toBe(1); // a zone not at the NWS's own address is never asked for
    expect([isLandZone("https://api.weather.gov/zones/county/TXC113"), isLandZone("https://api.weather.gov/zones/forecast/GMZ250")]).toEqual([true, false]);
  });

  it("sends the browser only the five fields the tooltip shows, none of NOAA's other text", () => {
    const f = readAlerts(body).features[0]!;
    expect(Object.keys(f.properties).sort()).toEqual(["event", "expires", "headline", "id", "severity"]);
    expect(JSON.stringify(f)).not.toMatch(/LONG TEXT|TAKE COVER|NWS Fort Worth|areaDesc/);
  });

  it("reads nothing from a body that is not a feature collection", () => {
    for (const bad of [null, "", 7, {}, { features: "no" }]) expect(readAlerts(bad)).toEqual({ features: [], skippedNoShape: 0, zoneOnly: [], marine: 0 });
  });
});

describe("asking the National Weather Service", () => {
  it("asks the one alerts address, names itself with no person's address, and keeps the answer five minutes", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return { ok: true, json: async () => body };
    }) as unknown as typeof fetch;
    let t = 1_000_000;
    const first = await radarWeather({ fetch: f, now: () => t });
    expect(first).toMatchObject({ mode: "weather", ok: true, skippedNoShape: 1 });
    expect(first.features).toHaveLength(3);
    expect(calls[0]!.url).toBe(NWS_ALERTS_URL);
    expect(NWS_ALERTS_URL).toBe("https://api.weather.gov/alerts/active?status=actual&message_type=alert");
    expect((calls[0]!.init?.headers as Record<string, string>)["User-Agent"]).toBe(NWS_USER_AGENT);
    expect(NWS_USER_AGENT).not.toContain("@");
    t += WEATHER_TTL_MS - 1;
    await radarWeather({ fetch: f, now: () => t });
    expect(calls).toHaveLength(1);
    t += 2;
    await radarWeather({ fetch: f, now: () => t });
    expect(calls).toHaveLength(2);
  });

  it("fails soft: an error status, a network failure or a body it cannot read is an empty layer, and a failure is not kept", async () => {
    const empty = { mode: "weather", ok: false, features: [], skippedNoShape: 0, marine: 0, asOf: null };
    expect(await radarWeather({ fetch: (async () => ({ ok: false, json: async () => ({}) })) as unknown as typeof fetch })).toEqual(empty);
    expect(await radarWeather({ fetch: (async () => Promise.reject(new Error("offline"))) as unknown as typeof fetch })).toEqual(empty);
    expect(await radarWeather({ fetch: (async () => ({ ok: true, json: async () => Promise.reject(new SyntaxError("bad")) })) as unknown as typeof fetch })).toEqual(empty);
    expect((await radarWeather({ fetch: ok(body) })).ok).toBe(true);
  });

  it("gives up after three seconds: the request is aborted", async () => {
    expect(WEATHER_TIMEOUT_MS).toBe(3_000);
    let aborted = false;
    const slow = ((_: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      })) as unknown as typeof fetch;
    const started = Date.now();
    const out = await radarWeather({ fetch: slow });
    expect(out.ok).toBe(false);
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(WEATHER_TIMEOUT_MS + 1_500);
  });
});

describe("warnings drawn from their forecast zones", () => {
  const zoneUrl = (n: number) => `https://api.weather.gov/zones/forecast/MTZ${String(n).padStart(3, "0")}`;
  const zoneBody = (lng: number) => ({ type: "Feature", geometry: { type: "Polygon", coordinates: [[[lng, 45.123456], [lng + 1, 45.123456], [lng + 1, 46], [lng, 46], [lng, 45.123456]]] }, properties: { name: "Zone" } });
  const zoneAlert = (id: string, zones: string[]) => ({ ...alert({ id, event: "High Wind Warning", severity: "Severe", affectedZones: zones }), geometry: null });
  const nws = (alerts: unknown[], zone: (url: string) => unknown = () => zoneBody(-110)) => {
    const asked: string[] = [];
    const f = (async (url: string) => {
      asked.push(url);
      if (url === NWS_ALERTS_URL) return { ok: true, json: async () => ({ features: alerts }) };
      const b = zone(url);
      return b == null ? { ok: false, json: async () => ({}) } : { ok: true, json: async () => b };
    }) as unknown as typeof fetch;
    return { f, asked };
  };

  it("a zone-only warning is drawn as one area of its zones, marked as such, with the zones' points rounded", async () => {
    const { f, asked } = nws([zoneAlert("urn:wind", [zoneUrl(1), zoneUrl(2)])]);
    const out = await radarWeather({ fetch: f, now: () => 1_000 });
    expect(asked).toEqual([NWS_ALERTS_URL, zoneUrl(1), zoneUrl(2)]);
    expect(out.features).toHaveLength(1);
    expect(out.features[0]).toMatchObject({ geometry: { type: "MultiPolygon" }, properties: { id: "urn:wind", event: "High Wind Warning", byZone: true } });
    expect((out.features[0]!.geometry.coordinates as number[][][][]).length).toBe(2);
    expect(JSON.stringify(out.features[0]!.geometry)).toContain("45.123");
    expect(JSON.stringify(out.features[0]!.geometry)).not.toContain("45.1234");
    expect(out.skippedNoShape).toBe(0);
  });

  it("a zone is kept a day and shared between warnings; a failed one is asked again only after ten minutes", async () => {
    let t = 1_000_000;
    let down = true;
    const { f, asked } = nws([zoneAlert("urn:a", [zoneUrl(1)]), zoneAlert("urn:b", [zoneUrl(1), zoneUrl(2)])], (u) => (u === zoneUrl(2) && down ? null : zoneBody(-110)));
    const first = await radarWeather({ fetch: f, now: () => t });
    expect(asked.filter((u) => u !== NWS_ALERTS_URL)).toEqual([zoneUrl(1), zoneUrl(2)]); // zone 1 asked once for both warnings
    expect(first.features.map((x) => x.properties.id)).toEqual(["urn:a", "urn:b"]); // urn:b drawn from zone 1 alone for now
    down = false;
    t += WEATHER_TTL_MS;
    await radarWeather({ fetch: f, now: () => t });
    expect(asked.filter((u) => u !== NWS_ALERTS_URL)).toHaveLength(2); // five minutes on: zone 2 not asked again yet, zone 1 kept
    t += 6 * 60_000;
    await radarWeather({ fetch: f, now: () => t });
    expect(asked.filter((u) => u !== NWS_ALERTS_URL)).toEqual([zoneUrl(1), zoneUrl(2), zoneUrl(2)]);
    t += ZONE_TTL_MS;
    await radarWeather({ fetch: f, now: () => t });
    expect(asked.filter((u) => u === zoneUrl(1))).toHaveLength(2); // a day on, asked again
  });

  it("at most ZONE_MAX new zones a pass; the rest wait, counted as not drawn yet", async () => {
    const many = Array.from({ length: ZONE_MAX + 5 }, (_, i) => zoneAlert(`urn:${i}`, [zoneUrl(i + 1)]));
    const { f, asked } = nws(many);
    const out = await radarWeather({ fetch: f, now: () => 5 });
    expect(asked.filter((u) => u !== NWS_ALERTS_URL)).toHaveLength(ZONE_MAX);
    expect([out.features.length, out.skippedNoShape]).toEqual([ZONE_MAX, 5]);
  });

  it("a zone's outline is simplified to about 500 m and stays a closed ring", () => {
    // A square edge with 200 points wobbling 10 m off the line: only the corners matter.
    const edge = Array.from({ length: 200 }, (_, i) => [-110 + i / 200, 45 + (i % 2) * 0.0001]);
    const ring = [...edge, [-109, 45], [-109, 46], [-110, 46], [-110, 45]];
    const g = readZoneShape({ geometry: { type: "Polygon", coordinates: [ring] } })!;
    const out = g.coordinates[0] as number[][];
    expect(out.length).toBeLessThanOrEqual(6);
    expect(out[0]).toEqual(out[out.length - 1]);
    expect(inGeometry(-109.5, 45.5, g)).toBe(true);
  });

  it("a zone answer with no usable shape is none", () => {
    for (const bad of [null, {}, { geometry: null }, { geometry: { type: "Point", coordinates: [1, 2] } }]) expect(readZoneShape(bad)).toBeNull();
  });
});

describe("units inside a severe area, and the layer's line", () => {
  const box = { type: "Polygon" as const, coordinates: [[[-97, 32], [-96, 32], [-96, 33], [-97, 33], [-97, 32]], [[-96.6, 32.4], [-96.4, 32.4], [-96.4, 32.6], [-96.6, 32.6], [-96.6, 32.4]]] };
  it("inside the outer ring and in no hole; a MultiPolygon is any of its parts", () => {
    expect(inGeometry(-96.8, 32.2, box)).toBe(true);
    expect(inGeometry(-96.5, 32.5, box)).toBe(false); // in the hole
    expect(inGeometry(-95.5, 32.5, box)).toBe(false);
    expect(inGeometry(-110.5, 45.5, { type: "MultiPolygon", coordinates: [box.coordinates, [[[-111, 45], [-110, 45], [-110, 46], [-111, 46], [-111, 45]]]] })).toBe(true);
  });
  it("lists trucks first, by name", () => {
    const pts = [{ k: "r" as const, lat: 32.2, lng: -96.8, name: "A-TRL", id: "1" }, { k: "t" as const, lat: 32.2, lng: -96.7, name: "Zed", id: "2" }, { k: "t" as const, lat: 32.3, lng: -96.9, name: "Abe", id: "3" }, { k: "t" as const, lat: 40, lng: -90, name: "Far", id: "4" }];
    expect(unitsInWeather(pts, [{ geometry: box }]).map((p) => p.name)).toEqual(["Abe", "Zed", "A-TRL"]);
    expect(unitsInWeather(pts, [])).toEqual([]);
  });
  it("says what is drawn and what is not", () => {
    expect(weatherLine({ features: [{ properties: {} }, { properties: { byZone: true } }], skippedNoShape: 2, marine: 9 })).toBe("2 severe (1 from forecast zones) · 2 not drawn yet · 9 at sea, not drawn");
    expect(weatherLine({ features: [], skippedNoShape: 0, marine: 0 })).toBe("0 severe");
  });
});
