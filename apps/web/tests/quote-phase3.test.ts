import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BLANK_QUOTE, quoteNumber, readQuote, validateQuote, type QuoteValues } from "@/lib/quote";
import { readVerdict } from "@/lib/verdict";
import { isStale, KEEP_DAYS } from "@/lib/quote-file-store";
import { withoutFigures, type FitResult, type FitRow } from "@/server/tl/quote";

const read = (rel: string) => readFileSync(join(__dirname, "..", "src", rel), "utf8");

const base = (over: Partial<QuoteValues> = {}): QuoteValues => ({
  ...BLANK_QUOTE,
  offer: "1500",
  loadedMiles: "300",
  stops: [{ role: "pickup", address: "Dallas, TX", appointment: "" }, { role: "delivery", address: "Tulsa, OK", appointment: "" }],
  ...over
});

describe("numbers on a quote are read one way, on the server and on the page", () => {
  it("refuses hex, exponents and Infinity, and reads a dollar sign and commas", () => {
    expect(quoteNumber("0x10")).toBeNull();
    expect(quoteNumber("1e3")).toBeNull();
    expect(quoteNumber("Infinity")).toBeNull();
    expect(quoteNumber("$1,500")).toBe(1500);
    expect(quoteNumber(" 1,500.50 ")).toBe(1500.5);
    expect(quoteNumber("-10")).toBe(-10);
    expect(quoteNumber("")).toBeNull();
    expect(quoteNumber(42)).toBe(42);
  });

  it("an offer of 0x10 is not 16 dollars: it asks for what the load pays", () => {
    expect(readQuote(base({ offer: "0x10" }))).toBeNull();
    const check = validateQuote(base({ offer: "0x10" }));
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.errors.offer).toBe("Type what the load pays.");
  });

  it("prices $1,500 as typed, and a reefer at -10 °F saves", () => {
    expect(readQuote(base({ offer: "$1,500" }))?.offer).toBe(1500);
    const check = validateQuote(base({ trailer: "reefer", reeferSetTempF: "-10", reeferMinF: "-12", reeferMaxF: "-8" }));
    expect(check.ok ? {} : check.errors).not.toHaveProperty("reeferSetTempF");
    expect(check.ok ? {} : check.errors).not.toHaveProperty("reeferMinF");
  });

  it("the +$50 button and the brief read the offer the same way", () => {
    const desk = read("components/desk/quote-desk.tsx");
    expect(desk).toContain("const currentOfferNum = quoteNumber(values.offer) ?? 0;");
    expect(read("lib/quote-brief.ts")).not.toMatch(/`\$\$\{i\.offer\}`/);
  });
});

describe("the desk's figures on a priced quote (Chris, 2026-12-05: dispatch and billing see them; a viewer or a driver manager gets the verdict in words)", () => {
  const row = {
    key: "t:d",
    truckId: "t",
    truckName: "Unit 1",
    driverId: null,
    driverName: null,
    labourNote: "Priced with the truck's own pay.",
    labourFrom: "truck",
    emptyToPickup: 20,
    totalMiles: 320,
    band: "at_market",
    decision: "accept",
    gate: null,
    allInPerMile: 4.5,
    floorPerMile: 2.1,
    marginPerMile: 2.4,
    leftOver: 768,
    tripHours: 6,
    blocked: null,
    warnings: [],
    hos: { availableHours: null, syncedAt: null, caution: { level: "none" }, state: "none", needsReason: false },
    detail: {
      effectiveGross: 1440,
      payNeeded: 700,
      marketVariancePct: -0.05,
      marketVarianceDollars: -70,
      thinMargin: false,
      timeTrap: false,
      profitPerHour: 120,
      hourlyTarget: 25,
      fuelPerMile: 0.6,
      requiredRests: 0,
      elapsedHours: 6,
      rejectReason: null,
      routeMinimum: null,
      metrics: { loadRpm: 4.8, pickupRpm: 4.5, rph: 240, profitPerMile: 2.4, marginAfterFuelPct: 40, fuelTotal: 190, tripHours: 6, truckCostPerMile: 1.2 },
      fees: { gross: 1440, carrier: 0, carrierPct: 0, factoring: 0, factoringPct: 0, rider: 0, net: 1440 }
    },
    homeBase: null,
    terminal: null,
    trailerFits: null,
    onShift: null,
    available: true
  } as unknown as FitRow;
  const fit = { rows: [row], total: 1, scope: { inScope: 1, available: 1, priced: 1, limit: 25, ranked: "distance", measured: 1 }, skipped: [], skippedTotal: 0, trailersAvailable: null, lane: null } as FitResult;

  it("are taken out on the server: no floor, margin, left-over, fees or cost a mile in the answer", () => {
    const out = withoutFigures(fit);
    const r = out.rows[0]!;
    expect(r).toMatchObject({ floorPerMile: null, marginPerMile: null, leftOver: null, detail: null, tripHours: 6, allInPerMile: 4.5, band: "at_market" });
    expect(r.verdictOnly).toEqual({ thinMargin: false, timeTrap: false, marketPct: -0.05 });
    const sent = JSON.stringify(out);
    for (const word of ["payNeeded", "truckCostPerMile", "profitPerHour", "fees", "effectiveGross"]) expect(sent).not.toContain(word);
  });

  it("the verdict still reads, in words, with no ruler and no figure from the desk's cost", () => {
    const v = readVerdict({ band: "at_market", gate: null, allInPerMile: 4.5, floorPerMile: null, marginPerMile: null, leftOver: null, totalMiles: 320, gross: 0, marketDollars: null, marketPct: -0.05, payNeeded: null, thinMargin: false, timeTrap: false, profitPerHour: null, hourlyTarget: null });
    expect(v.state).toBe("take");
    expect(v.ruler).toBeNull();
    expect(v.sentence).not.toMatch(/\$/);
  });

  it("the action strips them for anyone who neither quotes nor bills", () => {
    const actions = read("app/(desk)/actions.ts");
    expect(actions).toContain('const seesFigures = (me: Identity) => canAny(me.role, me.grants, ["quote", "bill"]);');
    expect(actions).toContain("fit: figures ? fit : withoutFigures(fit)");
  });
});

describe("the rate confirmations this browser keeps", () => {
  it("are kept 14 days; one kept before ages were recorded counts as old", () => {
    const now = Date.UTC(2026, 11, 5);
    const day = 24 * 60 * 60 * 1000;
    expect(KEEP_DAYS).toBe(14);
    expect(isStale(now - 13 * day, now)).toBe(false);
    expect(isStale(now - 15 * day, now)).toBe(true);
    expect(isStale(undefined, now)).toBe(true);
  });

  it("are keyed by desk and person, forgotten after a save copies them and when a quote is thrown away, and cleared on the sign-in page", () => {
    const desk = read("components/desk/quote-desk.tsx");
    expect(desk).toContain("const fileKey = `${fileScope}:${draftKey}`;");
    expect(desk).toContain("if (savedKey !== fileKey) void forgetRateCon(fileKey);");
    expect(desk).toContain("void forgetRateCon(`${fileScope}:quote:${q.id}`);");
    expect(desk).toContain("void pruneRateCons();");
    expect(desk).not.toMatch(/keepRateCon\(draftKey|readRateCon<RateConMeta>\(draftKey|forgetRateCon\(draftKey/);
    const signIn = read("app/(public)/sign-in/page.tsx");
    // Both the provider's sign-in and the demo's: every sign-out ends there.
    expect(signIn.match(/<ForgetKeptFiles \/>/g)?.length).toBe(2);
    expect(read("lib/quote-file-store.ts")).toContain('const OLD_DB_NAMES = ["tl-rate-con"];');
  });
});

describe("the saved quotes list and the customer check", () => {
  const desk = read("components/desk/quote-desk.tsx");

  it("draws Discard only for someone who can change quotes, on an open quote, and asks in the desk's own dialog", () => {
    expect(desk).toContain("{canWrite && !q.passedFor ? (");
    expect(desk).not.toContain("window.confirm");
    expect(desk).toContain("<ConfirmDialog");
  });

  it("asks FMCSA only for someone the lookup answers, and reads a refusal as could-not-check", () => {
    expect(desk).toContain("if (!canMeasure || digits.length < 4");
    expect(desk).toContain("if (canMeasure) void authority.check(");
    expect(read("components/desk/customer-authority.tsx")).toContain('res.ok ? ((await res.json()) as AuthorityResult) : noAuthority("unavailable")');
  });
});
