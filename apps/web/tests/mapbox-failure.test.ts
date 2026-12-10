import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { drive, lookUp } from "@/server/geo/mapbox";
import { lookupPlace } from "@/server/geo/place-lookup";
import { EVERY_WORKSPACE, forgetMapboxHealth, noteMapboxBackgroundRefusal, noteMapboxFailure, readMapboxHealth } from "@/server/geo/provider-health";

describe("Mapbox failure and quota refusal visibility", () => {
  const saved = { token: process.env.MAPBOX_ACCESS_TOKEN, off: process.env.DESK_SERVICES_OFF, meter: process.env.DESK_SPEND_METER };
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  beforeEach(() => {
    process.env.MAPBOX_ACCESS_TOKEN = "test-token";
    delete process.env.DESK_SERVICES_OFF;
    process.env.DESK_SPEND_METER = "off";
    forgetMapboxHealth();
    errSpy.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (saved.token === undefined) delete process.env.MAPBOX_ACCESS_TOKEN;
    else process.env.MAPBOX_ACCESS_TOKEN = saved.token;
    if (saved.off === undefined) delete process.env.DESK_SERVICES_OFF;
    else process.env.DESK_SERVICES_OFF = saved.off;
    if (saved.meter === undefined) delete process.env.DESK_SPEND_METER;
    else process.env.DESK_SPEND_METER = saved.meter;
  });

  test("directions HTTP 429 records a Radar Telemetry warning and logs an error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 429 })) as unknown as typeof fetch);
    const out = await drive(
      [
        { label: "A", lat: 32.7, lng: -96.8 },
        { label: "B", lat: 29.7, lng: -95.3 }
      ],
      { geometry: true }
    );
    expect(out).toBeNull();
    expect(errSpy).toHaveBeenCalledWith("[mapbox] call failed", "mapbox_directions", "HTTP 429");
    expect(readMapboxHealth("ws-a", "America/Chicago")).toMatch(/Road routes unavailable since .* \(Mapbox 429\)/);
  });

  test("lookupPlace surfaces Mapbox geocode quota switch-off refusal instead of Could not find", async () => {
    process.env.DESK_SERVICES_OFF = "mapbox_geocode";
    const direct = await lookUp("1600 Pennsylvania Ave");
    expect(direct.refusal).toMatch(/switched off/);
    const radar = await lookupPlace("1600 Pennsylvania Ave");
    expect(radar).toEqual({ error: expect.stringMatching(/switched off/) });
  });
  test("a 4xx about one request (422 bad coordinates, 404) is logged, never the outage line every screen shows", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 422 })) as unknown as typeof fetch);
    expect(await drive([{ label: "A", lat: 32.7, lng: -96.8 }, { label: "B", lat: 29.7, lng: -95.3 }], { geometry: true })).toBeNull();
    expect(errSpy).toHaveBeenCalledWith("[mapbox] call failed", "mapbox_directions", "HTTP 422");
    expect(readMapboxHealth("ws-a", "America/Chicago")).toBeNull();
    noteMapboxFailure("mapbox_directions", 404);
    expect(readMapboxHealth("ws-a", "America/Chicago")).toBeNull();
    for (const status of [0, 401, 403, 503]) {
      forgetMapboxHealth();
      noteMapboxFailure("mapbox_directions", status);
      expect(readMapboxHealth("ws-a", "America/Chicago")).toMatch(/Road routes unavailable/);
    }
  });

  test("one desk's background allowance used up shows on that desk only; the server's own shows on every desk; it lapses with the day", () => {
    const now = Date.UTC(2026, 11, 9, 15);
    noteMapboxBackgroundRefusal("ws-a", now);
    expect(readMapboxHealth("ws-a", "America/Chicago", now)).toMatch(/Background road allowance used up today/);
    expect(readMapboxHealth("ws-b", "America/Chicago", now)).toBeNull();
    expect(readMapboxHealth("ws-a", "America/Chicago", now + 86_400_000)).toBeNull();
    noteMapboxBackgroundRefusal(EVERY_WORKSPACE, now);
    expect(readMapboxHealth("ws-b", "America/Chicago", now)).toMatch(/Background road allowance used up today/);
  });

  test("the outage time reads in the desk's own zone", () => {
    noteMapboxFailure("mapbox_directions", 503, Date.UTC(2026, 11, 9, 15, 0));
    const at = Date.UTC(2026, 11, 9, 15, 1);
    expect(readMapboxHealth("ws-a", "America/Chicago", at)).toMatch(/since 09:00/);
    expect(readMapboxHealth("ws-a", "America/New_York", at)).toMatch(/since 10:00/);
  });
});
