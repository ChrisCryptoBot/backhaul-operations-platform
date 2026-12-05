import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "vitest";

/**
 * The phone project (TrueLane), which some desk tests read to check that both sides hold the same rules: its bridge SQL, and the files the desk
 * vendors. On a developer's machine the desk sits inside it (TRUELANE/dispatch-desk), so it is the folder above the desk; CI checks it out and
 * points TRUELANE_ROOT at it.
 *
 * Without it (the desk checked out on its own) those tests are skipped, never failed, and say why. REQUIRE_PHONE_REPO=1 (set in CI whenever it
 * did check the phone project out) turns a missing checkout into a failure, so a broken checkout cannot pass as a skip.
 */
export const PHONE_ROOT = process.env.TRUELANE_ROOT ?? resolve(__dirname, "../../../..");
export const HAS_PHONE_REPO = existsSync(join(PHONE_ROOT, "supabase", "migrations"));

if (!HAS_PHONE_REPO && process.env.REQUIRE_PHONE_REPO === "1") throw new Error(`REQUIRE_PHONE_REPO is set but the phone project is not at ${PHONE_ROOT}`);

/** One of the phone project's Supabase migrations, as text. */
export const phoneSql = (file: string): string => readFileSync(join(PHONE_ROOT, "supabase", "migrations", file), "utf8");

/** A test that needs the phone project: run when it is there, skipped (and named as skipped) when it is not. */
export const phoneTest: typeof test = (HAS_PHONE_REPO ? test : test.skip) as typeof test;
