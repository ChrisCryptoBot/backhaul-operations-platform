import { IFTA_MEMBERS, CA_PROVINCES, US_STATES } from "@/lib/fuel-normalize";

/**
 * The carrier's IFTA license number and base jurisdiction (IFTA review Q5): set in Settings by an admin, printed on every row of the Return CSV when set. Both optional; the base is one of the 58
 * IFTA members (the migration's workspaces_ifta_base_jurisdiction_check holds the same list). Checked here and again on the server. Pure.
 */
export type IftaIdValues = { licenseNumber: string; baseJurisdiction: string };
export type IftaId = { licenseNumber: string | null; baseJurisdiction: string | null };
export type IftaIdCheck = { ok: true; value: IftaId } | { ok: false; errors: Partial<Record<keyof IftaIdValues, string>> };

export const IFTA_LICENSE_MAX = 40;
export const IFTA_ID_LABEL: Record<keyof IftaIdValues, string> = { licenseNumber: "IFTA license number", baseJurisdiction: "Base jurisdiction" };
/** The base jurisdictions on offer, US states first, by name. */
export const IFTA_BASE_OPTIONS: ReadonlyArray<{ code: string; name: string }> = IFTA_MEMBERS.map((code) => ({ code, name: US_STATES[code] ?? CA_PROVINCES[code] ?? code }));

export const toIftaIdValues = (v: IftaId): IftaIdValues => ({ licenseNumber: v.licenseNumber ?? "", baseJurisdiction: v.baseJurisdiction ?? "" });

export function validateIftaId(v: IftaIdValues): IftaIdCheck {
  const errors: Partial<Record<keyof IftaIdValues, string>> = {};
  const license = (typeof v.licenseNumber === "string" ? v.licenseNumber : "").trim().replace(/\s+/g, " ");
  if (license.length > IFTA_LICENSE_MAX) errors.licenseNumber = `Too long (${IFTA_LICENSE_MAX} characters at most).`;
  else if (license !== "" && !/^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(license)) errors.licenseNumber = "Letters, digits, spaces and dashes only, as it is printed on the license.";
  const base = (typeof v.baseJurisdiction === "string" ? v.baseJurisdiction : "").trim().toUpperCase();
  if (base !== "" && !IFTA_MEMBERS.includes(base)) errors.baseJurisdiction = "One of the 58 IFTA members (the 48 contiguous states and 10 provinces).";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { licenseNumber: license === "" ? null : license.toUpperCase(), baseJurisdiction: base === "" ? null : base } };
}
