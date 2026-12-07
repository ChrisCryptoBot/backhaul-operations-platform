import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import * as appearance from "@/lib/appearance";
import { DEFAULT_SLEEP_MINUTES, MAX_SLEEP_MINUTES, asSleepMinutes, sleepBlurb, sleepPresetLabel } from "@/lib/appearance";

const src = (p: string) => readFileSync(join(__dirname, "..", "src", p), "utf8");

describe("appearance and sleep mode settings", () => {
  // Chris, 2026-12-06: the Cockpit style and its Night/Day themes are gone; the desk has one look, the TrueLane app style, dark.
  test("the desk has one look: the TrueLane app style, always dark, with no choice left to make or save", () => {
    const layout = src("app/layout.tsx");
    expect(layout).toContain('data-ui="app" data-theme="night"');
    expect(layout).not.toMatch(/cookies\(\)/);
    for (const gone of ["UIS", "THEMES", "UI_COOKIE", "THEME_COOKIE", "asUi", "asTheme", "effectiveTheme"]) expect(Object.keys(appearance), gone).not.toContain(gone);
    const settings = src("app/(desk)/settings/page.tsx");
    expect(settings).not.toMatch(/name="(ui|theme)"/);
    expect(settings).toContain('id="st-sleep"');
    expect(src("app/(desk)/actions.ts")).not.toMatch(/desk-ui|desk-theme|UI_COOKIE|THEME_COOKIE/);
    // No Day theme and no Cockpit-only rule is left in the stylesheets.
    for (const css of ["app/terminal.css", "app/legacy-flat.css"]) {
      expect(src(css), css).not.toMatch(/data-theme=["']?day|:not\(\[data-ui="app"\]\)/);
    }
    expect(src("components/desk/radar-map.tsx")).not.toMatch(/positron|dataset\.theme/);
  });

  test("asSleepMinutes parses off, valid minutes, clamps at MAX_SLEEP_MINUTES, and defaults cleanly", () => {
    expect(asSleepMinutes(undefined)).toBe(DEFAULT_SLEEP_MINUTES);
    expect(asSleepMinutes("")).toBe(DEFAULT_SLEEP_MINUTES);
    expect(asSleepMinutes("not-a-number")).toBe(DEFAULT_SLEEP_MINUTES);
    expect(asSleepMinutes("0")).toBe(0);
    expect(asSleepMinutes("off")).toBe(0);
    expect(asSleepMinutes("OFF")).toBe(0);
    expect(asSleepMinutes("1")).toBe(1);
    expect(asSleepMinutes("25")).toBe(25);
    expect(asSleepMinutes("9999")).toBe(MAX_SLEEP_MINUTES);
  });

  test("sleep labels and blurbs describe off, singular and plural minutes", () => {
    expect(sleepPresetLabel(0)).toBe("Off");
    expect(sleepPresetLabel(15)).toBe("15m");
    expect(sleepBlurb(0)).toContain("Off.");
    expect(sleepBlurb(1)).toContain("1 minute ");
    expect(sleepBlurb(15)).toContain("15 minutes");
  });
});
