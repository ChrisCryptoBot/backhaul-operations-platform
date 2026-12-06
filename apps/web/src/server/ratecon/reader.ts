import Anthropic from "@anthropic-ai/sdk";
import { buildExtractionParams, isSupportedMime, normalizeExtraction, readExtraction } from "@/truelane/rate-con/core";
import { DEMO_RATE_CON_READINGS } from "./fixtures";
import { resolveStopZones } from "@/server/geo/zones";
import { activeTz } from "@/lib/tz";
import { parseRateConExtraction } from "@/truelane/lib/rateCon/types";
import { extractionToLoadDraft, type RateConLoadDraft } from "./map";

/**
 * Reads a rate confirmation into a load draft. Two paths:
 *  - a sample (`sample: true`, the demo's own buttons, no bytes) returns the canned reading for its name: no key, no network, same normalizer. Only the demo
 *    desk asks for one (readSampleRateConAction checks it), so a live desk never fills a quote with an invented customer;
 *  - a file (its bytes) calls the model with TrueLane's schema and prompt, only when ANTHROPIC_API_KEY is set, whatever the file is called.
 * The draft is never saved here: it fills the Quote form, and a person books it from there with every booking check.
 *
 * The live path mirrors TrueLane's supabase/functions/rate-con-extract/index.ts (same params, same SDK call) but has not
 * been run from this app: it needs a key. Until it has been, treat it as unverified.
 */
/** `zone`: the desk's own clock, for a stop whose place cannot be told (server/tl/zone.ts workspaceTimezone). */
export type ReadInput = { fileName: string; mime?: string; bytes?: Uint8Array; sample?: boolean; zone?: string };

/** One read has this long (under a request's own wall clock) and this many output tokens: the bounds on what a single call can cost. */
export const READ_TIMEOUT_MS = 55_000;
export const MAX_OUTPUT_TOKENS = 8000;

export type ReadOutcome =
  | { ok: true; source: "demo" | "live"; draft: RateConLoadDraft }
  | { ok: false; reason: "no_key" | "unsupported_file" | "unreadable" | "refused" | "upstream_error" };

/** The draft, with each stop's time read in the stop's own zone (looked up from where the stop is). */
async function draftWithZones(extraction: unknown, carrierZone: string): Promise<RateConLoadDraft | null> {
  const parsed = parseRateConExtraction(extraction);
  const zones = parsed ? await resolveStopZones(parsed.stops.map((s) => s.address), carrierZone) : undefined;
  return extractionToLoadDraft(extraction, zones);
}

/** Whether a reading found a load at all: a stop with an address, or a rate. A page that is not a rate confirmation (a menu, a blank scan) reads as nothing, and the person is told so. Pure. */
export function readsAsALoad(draft: RateConLoadDraft): boolean {
  return draft.stops.some((s) => (s.addressString ?? "").trim() !== "") || (draft.load.quotedRevenue ?? 0) > 0;
}

export function demoKeyOf(fileName: string): string | null {
  const m = /RC-[A-Z]+-\d+/.exec(fileName.toUpperCase());
  return m && DEMO_RATE_CON_READINGS[m[0]] ? m[0] : null;
}

export async function readRateCon(input: ReadInput, env: { ANTHROPIC_API_KEY?: string | undefined } = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY }): Promise<ReadOutcome> {
  const carrierZone = input.zone ?? activeTz();
  // The two samples are read by their buttons (asked for as samples, no bytes). A file is always read as the file it is, whatever it is called: one that happens to be named like a
  // sample must not come back with the sample's canned answer.
  const demo = input.sample && !input.bytes ? demoKeyOf(input.fileName) : null;
  if (demo) {
    const draft = await draftWithZones(normalizeExtraction(DEMO_RATE_CON_READINGS[demo]!), carrierZone);
    return draft ? { ok: true, source: "demo", draft } : { ok: false, reason: "unreadable" };
  }
  if (!env.ANTHROPIC_API_KEY) return { ok: false, reason: "no_key" };
  if (!input.bytes || !isSupportedMime(input.mime)) return { ok: false, reason: "unsupported_file" };

  // A deadline (the SDK's own default is 10 minutes) and the phone function's output cap (8,000 tokens; the vendored builder may still carry the older 16,000 until it is refreshed).
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: READ_TIMEOUT_MS });
  const params = { ...buildExtractionParams(input.mime, Buffer.from(input.bytes).toString("base64")), max_tokens: MAX_OUTPUT_TOKENS };
  try {
    // The SDK version here predates the fallbacks/betas fields; the call shape is TrueLane's.
    const res = await (client.beta.messages as unknown as { create: (p: unknown) => Promise<unknown> }).create(params);
    const read = readExtraction(res as Parameters<typeof readExtraction>[0]);
    if (!read.ok) return { ok: false, reason: read.reason === "refusal" ? "refused" : "unreadable" };
    const draft = await draftWithZones(normalizeExtraction(read.extraction), carrierZone);
    return draft && readsAsALoad(draft) ? { ok: true, source: "live", draft } : { ok: false, reason: "unreadable" };
  } catch {
    return { ok: false, reason: "upstream_error" };
  }
}
