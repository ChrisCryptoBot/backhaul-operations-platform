import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { rateConRefusal } from "@/lib/rate-con-reasons";
import { BLANK_QUOTE, mentionsHazmat, quoteCautions, readQuote, type QuoteValues } from "@/lib/quote";
import { rateConDraftToQuote, type RateConInputDraft } from "@/lib/rate-con-to-quote";
import { extractionToLoadDraft } from "@/server/ratecon/map";
import { normalizeExtraction } from "@/truelane/rate-con/core";
import { DEMO_RATE_CON_READINGS } from "@/server/ratecon/fixtures";
import { UPLOAD_MAX_BYTES, UPLOAD_MAX_TEXT } from "@/lib/attachments";

const read = (rel: string) => readFileSync(join(__dirname, "..", "src", rel), "utf8");

describe("what the Quote page says when a rate confirmation is not read", () => {
  it("says it in words, never as a code", () => {
    for (const reason of ["too_big", "too_many_pages", "unsupported_file", "empty", "no_samples", "daily_limit", "month_limit", "busy", "no_key", "upstream_error", "unreadable", "refused", "something_new"]) {
      const said = rateConRefusal(reason).text;
      expect(said, reason).not.toMatch(/_/);
      expect(said.length, reason).toBeGreaterThan(20);
    }
    expect(rateConRefusal("too_big").text).toContain(UPLOAD_MAX_TEXT);
    // The no-key wording no longer points at the sample files.
    expect(rateConRefusal("no_key").text).not.toMatch(/sample/i);
  });

  it("keeps the file when the file is fine and the reading was not done; drops it when the file itself will not do", () => {
    for (const r of ["daily_limit", "month_limit", "busy", "no_key", "upstream_error", "unreadable", "refused", "something_new"]) {
      expect(rateConRefusal(r).keepFile, r).toBe(true);
      expect(rateConRefusal(r).text, r).toMatch(/file stays with the quote/);
    }
    for (const r of ["too_big", "too_many_pages", "unsupported_file", "empty", "no_samples"]) expect(rateConRefusal(r).keepFile, r).toBe(false);
  });
});

describe("hazmat named only in the words", () => {
  it("is caught in the commodity, the notes or a stop's notes, and not when the words say it is not", () => {
    expect(mentionsHazmat("Hazmat class 3")).toBe(true);
    expect(mentionsHazmat(null, "Placards required")).toBe(true);
    expect(mentionsHazmat("Paint, UN1263")).toBe(true);
    expect(mentionsHazmat("Hazardous materials")).toBe(true);
    expect(mentionsHazmat("Dangerous goods")).toBe(true);
    expect(mentionsHazmat("Non-hazmat paper")).toBe(false);
    expect(mentionsHazmat("Hazmat: no")).toBe(false);
    expect(mentionsHazmat("Not hazardous")).toBe(false);
    expect(mentionsHazmat("No placards required")).toBe(false);
    expect(mentionsHazmat("Non-hazardous materials")).toBe(false);
    expect(mentionsHazmat("Paper rolls", "", undefined)).toBe(false);
  });

  const values = (over: Partial<QuoteValues>): QuoteValues => ({ ...BLANK_QUOTE, offer: "1500", loadedMiles: "300", stops: [{ role: "pickup", address: "Dallas, TX", appointment: "" }, { role: "delivery", address: "Tulsa, OK", appointment: "", notes: "Placarded load, call ahead" }], ...over });

  it("shows a caution until a class is set", () => {
    const input = (v: QuoteValues) => {
      const r = readQuote(v);
      if (!r) throw new Error("not a quote");
      return r;
    };
    expect(quoteCautions(input(values({}))).hazmat).toMatch(/mention hazmat/);
    expect(quoteCautions(input(values({ stops: [{ role: "pickup", address: "Dallas, TX", appointment: "" }, { role: "delivery", address: "Tulsa, OK", appointment: "", notes: "No placards required" }] }))).hazmat).toBeUndefined();
  });
});

describe("a rate confirmation laid over a quote", () => {
  const doc = (over: Partial<RateConInputDraft["load"]> = {}, stops?: RateConInputDraft["stops"]): RateConInputDraft => ({
    load: { brokerName: "RR Synthetic Brokerage", quotedRevenue: 2400, brokerPhone: "555-0100", brokerEmail: "loads@example.com", ...over },
    stops: stops ?? [
      { stopRole: "pickup", addressString: "Dallas, TX", contactName: "Dock lead", contactPhone: "555-0101" },
      { stopRole: "delivery", addressString: "El Paso, TX" }
    ],
    printed: { dimensions: { lengthFt: 53, widthFt: 8.5, heightIn: 162 } }
  });

  it("names what it wrote over, and takes a typed fuel surcharge off an all-in total", () => {
    const typed: QuoteValues = { ...BLANK_QUOTE, offer: "2300", fsc: "0.50", stops: [{ role: "pickup", address: "Dallas, TX", appointment: "" }, { role: "delivery", address: "El Paso, TX", appointment: "" }] };
    const out = rateConDraftToQuote(doc(), typed, { fileName: "RC-TQL-123456.pdf" });
    expect(out.values.offer).toBe("2400");
    expect(out.values.fsc).toBe("");
    expect(out.changed).toContain("Offer $2,300 → $2,400");
    expect(out.changed).toContain("Fuel surcharge cleared (the document's total includes it)");
    // A code-valued field is named, not spelled out.
    const again = rateConDraftToQuote({ ...doc(), load: { ...doc().load, trailerType: "flatbed" } }, { ...typed, trailer: "other:Cargo van / Sprinter" }, { fileName: "x.pdf" });
    expect(again.changed).toContain("Trailer changed");
    expect(again.changed.join(" ")).not.toContain("other:");
    // Same route: nothing said about the stops.
    expect(out.changed.some((c) => c.startsWith("Stops replaced"))).toBe(false);
  });

  it("says nothing changed on a blank quote", () => {
    expect(rateConDraftToQuote(doc(), BLANK_QUOTE, { fileName: "x.pdf" }).changed).toEqual([]);
  });

  it("carries the freight's size, the customer's phone and email, and a stop's contact name, so the truck fit sees an overheight load", () => {
    const out = rateConDraftToQuote(doc(), BLANK_QUOTE, { fileName: "x.pdf" });
    expect(out.values).toMatchObject({ lengthFt: "53", widthFt: "8.5", heightIn: "162", brokerPhone: "555-0100", brokerEmail: "loads@example.com" });
    expect(out.values.stops[0]).toMatchObject({ contactName: "Dock lead", contactPhone: "555-0101" });
  });

  it("clears the last lane's empty miles and hours when the route is another, and says the typed ones went", () => {
    const old: QuoteValues = {
      ...BLANK_QUOTE,
      emptyToPickup: "40",
      emptyHome: "120",
      loadedHours: "9",
      emptyByTruck: { t1: 40 } as never,
      manual: ["emptyToPickup", "loadedHours"],
      stops: [{ role: "pickup", address: "Houston, TX", appointment: "" }, { role: "delivery", address: "Austin, TX", appointment: "" }]
    };
    const out = rateConDraftToQuote(doc(), old, { fileName: "x.pdf" });
    expect(out.values).toMatchObject({ emptyToPickup: "", emptyHome: "", loadedHours: "", emptyByTruck: {}, emptyHomeByTruck: {} });
    expect(out.values.manual).toEqual([]);
    expect(out.changed).toContain("Stops replaced; the empty miles and hours you typed were for the old route");
  });

  it("the server's mapping keeps the dimensions, the customer's phone and email, and the stop contact it read", () => {
    const x = normalizeExtraction({ ...DEMO_RATE_CON_READINGS["RC-SLG-55102"]!, dimensions: { lengthFt: 48, widthFt: 8.5, heightIn: 150 } });
    const draft = extractionToLoadDraft(x);
    if (!draft) throw new Error("draft");
    expect(draft.printed.dimensions).toEqual({ lengthFt: 48, widthFt: 8.5, heightIn: 150 });
    expect(draft.load).toMatchObject({ brokerPhone: "555-0171", brokerEmail: "loads@example.com" });
    expect(draft.stops[0]).toHaveProperty("contactName");
  });
});

describe("the sample rate confirmations are the demo desk's only, and a file is always read as a file", () => {
  const actions = read("app/(desk)/actions.ts");
  const desk = read("components/desk/quote-desk.tsx");
  const page = read("app/(desk)/quote/page.tsx");

  it("the sample action needs the quote capability and the demo, before any reading", () => {
    const body = actions.slice(actions.indexOf("export async function readSampleRateConAction"), actions.indexOf("export async function readUploadedRateConAction"));
    expect(body).toContain('requireCan("quote")');
    expect(body.indexOf("demoLoginOn(process.env)")).toBeGreaterThan(0);
    expect(body.indexOf("demoLoginOn(process.env)")).toBeLessThan(body.indexOf("readRateCon("));
    expect(body).toContain("sample: true");
    expect(page).toContain("samples={demoLoginOn(process.env)}");
  });

  it("the upload action checks size and type before it counts or claims a read", () => {
    const body = actions.slice(actions.indexOf("export async function readUploadedRateConAction"));
    expect(body.indexOf("UPLOAD_MAX_BYTES")).toBeLessThan(body.indexOf("claimRead()"));
    expect(body.indexOf("isSupportedMime(")).toBeLessThan(body.indexOf("readMeter("));
    expect(body).not.toContain("sample: true");
  });

  it("the form sends a chosen or dropped file with its bytes, checks its size first, and offers samples only when told to", () => {
    const handler = desk.slice(desk.indexOf("const handleRateConFile = async"), desk.indexOf("const handleSampleRateCon = async"));
    expect(handler).toContain("readUploadedRateConAction(form)");
    expect(handler).not.toContain("readSampleRateConAction");
    expect(handler.indexOf("UPLOAD_MAX_BYTES")).toBeLessThan(handler.indexOf("readUploadedRateConAction"));
    expect(handler).toContain("if (locked || readingNow.current) return;");
    expect(desk).toContain("{samples ? (");
    expect(UPLOAD_MAX_BYTES).toBe(4 * 1024 * 1024);
  });
});
