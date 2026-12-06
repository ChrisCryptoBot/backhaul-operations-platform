import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { BLANK_QUOTE, readQuote, reverseStops, type QuoteStop } from "@/lib/quote";
import { stopZoneOf, zoneOfAddress } from "@/server/geo/stop-zone";
import { stopRows } from "@/server/tl/quote";

/**
 * Quote review 2026-12-05, Phase 1: Mapbox's temporary geocoding results are never stored or cached ("Temporary results are not allowed to be cached", docs.mapbox.com, Storing
 * Geocoding Results), and a stop's clock comes from public data so it does not drift when there is no stored point.
 */
const src = (rel: string) => fs.readFileSync(path.join(__dirname, "..", "src", rel), "utf8");

describe("a stop's clock from its address, with no lookup", () => {
  test("a state that spans two zones is placed by its ZIP or its city", () => {
    expect(zoneOfAddress("El Paso, TX")).toBe("America/Denver");
    expect(zoneOfAddress("1 Civic Center Plaza, El Paso, TX 79901")).toBe("America/Denver");
    expect(zoneOfAddress("Dallas, TX")).toBe("America/Chicago");
    expect(zoneOfAddress("2300 Irving Blvd, Dallas, TX 75207")).toBe("America/Chicago");
    expect(zoneOfAddress("Pensacola, FL")).toBe("America/Chicago");
    expect(zoneOfAddress("Miami, FL")).toBe("America/New_York");
  });

  test("a one-zone state is read by its state; a place nobody can name is null", () => {
    expect(zoneOfAddress("Atlanta, GA")).toBe("America/New_York");
    expect(zoneOfAddress("Nowhere Junction, TX")).toBeNull();
    expect(zoneOfAddress("")).toBeNull();
  });

  test("a stored point (the permanent geocoder's, after booking) still comes first; the carrier's clock comes last", () => {
    expect(stopZoneOf({ lat: 31.7619, lng: -106.485, addressString: "Somewhere, TX" }, "America/New_York")).toBe("America/Denver");
    expect(stopZoneOf({ lat: null, lng: null, addressString: "El Paso, TX" }, "America/New_York")).toBe("America/Denver");
    expect(stopZoneOf({ addressString: "Nowhere Junction, TX" }, "America/New_York")).toBe("America/New_York");
  });
});

describe("nothing from the temporary geocoder is kept", () => {
  test("a quote's stop rows carry no point, whatever the form sent", () => {
    const input = readQuote({ ...BLANK_QUOTE, offer: "1500", loadedMiles: "640", stops: [{ role: "pickup", address: "Dallas, TX", appointment: "", lat: 32.7, lng: -96.8 } as QuoteStop, { role: "delivery", address: "El Paso, TX", appointment: "" }] })!;
    for (const row of stopRows(input)) {
      expect(row).not.toHaveProperty("lat");
      expect(row).not.toHaveProperty("lng");
    }
  });

  test("the measure answers no points, the form keeps none, the server remembers no lookup, and suggestions are labels the browser may not keep", () => {
    expect(src("server/geo/measure.ts")).not.toMatch(/stopPoints/);
    expect(src("components/desk/quote-desk.tsx")).not.toMatch(/stopPoints/);
    expect(src("server/geo/mapbox.ts")).not.toMatch(/new Map|MEMORY_MS|lastRefusal/);
    const suggest = src("app/(desk)/geo/suggest/route.ts");
    expect(suggest).toMatch(/"Cache-Control": "no-store"/);
    expect(suggest).not.toMatch(/max-age/);
    expect(suggest).toMatch(/\.map\(\(p\) => \(\{ label: p\.label \}\)\)/);
  });

  test("the permanent fill only writes a stop that still has its address and no point", () => {
    expect(src("server/geo/persist.ts")).toMatch(/updateMany\(\{ where: \{ id: s\.id, addressString: s\.addressString, lat: null, lng: null \}/);
  });
});

describe("swapping the route moves no clock and splits no window", () => {
  test("each stop keeps its own open and close; the clock is left for the server to work out again", () => {
    const out = reverseStops([
      { role: "pickup", address: "Dallas, TX", appointment: "2027-01-12T08:00", appointmentEnd: "2027-01-12T10:00", zone: "America/Chicago" },
      { role: "delivery", address: "El Paso, TX", appointment: "2027-01-13T09:00", appointmentEnd: "2027-01-13T15:00", zone: "America/Denver" }
    ]);
    expect(out.map((s) => s.address)).toEqual(["El Paso, TX", "Dallas, TX"]);
    expect(out.map((s) => [s.appointment, s.appointmentEnd])).toEqual([
      ["2027-01-12T08:00", "2027-01-12T10:00"],
      ["2027-01-13T09:00", "2027-01-13T15:00"]
    ]);
    expect(out.every((s) => !("zone" in s))).toBe(true);
  });
});
