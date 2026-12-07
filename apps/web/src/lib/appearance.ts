/**
 * The desk's idle-sleep setting, in a cookie so the server can read it before first paint. The desk has one look, the TrueLane app style (the phone app's charcoal and gold, Barlow
 * type), drawn dark: the Cockpit style and its Night/Day themes were removed (Chris, 2026-12-06), so there is nothing else to choose. Rows are always 30px: there is no density setting.
 */
export const SLEEP_COOKIE = "desk-sleep";

export const DEFAULT_SLEEP_MINUTES = 15;
export const MAX_SLEEP_MINUTES = 240;
export const SLEEP_PRESETS = [0, 1, 5, 15, 30, 60] as const;

/** Minutes of inactivity before the TrueLane curtain covers the desk (0 = Off, 1..240 = minutes). */
export function asSleepMinutes(v: string | number | null | undefined): number {
  if (v == null) return DEFAULT_SLEEP_MINUTES;
  const raw = String(v).trim().toLowerCase();
  if (raw === "") return DEFAULT_SLEEP_MINUTES;
  if (raw === "off" || raw === "0") return 0;
  if (!/^\d+$/.test(raw)) return DEFAULT_SLEEP_MINUTES;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_SLEEP_MINUTES, n);
}

export function sleepPresetLabel(minutes: number): string {
  return minutes === 0 ? "Off" : `${minutes}m`;
}

export function sleepBlurb(minutes: number): string {
  if (minutes <= 0) return "Off. The desk stays open when unattended.";
  if (minutes === 1) return "Drops the TrueLane curtain after 1 minute of no motion or input.";
  return `Drops the TrueLane curtain after ${minutes} minutes of no motion or input.`;
}
