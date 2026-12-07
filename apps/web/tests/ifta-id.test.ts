import { describe, expect, test } from "vitest";
import { IFTA_BASE_OPTIONS, IFTA_LICENSE_MAX, toIftaIdValues, validateIftaId } from "@/lib/ifta-id";

/** IFTA review Q5: the carrier's IFTA license number and base jurisdiction, both optional, checked the same way in the form and on the server. */
describe("IFTA license details", () => {
  test("both empty is fine: nothing is printed on the Return CSV", () => {
    expect(validateIftaId({ licenseNumber: "  ", baseJurisdiction: "" })).toEqual({ ok: true, value: { licenseNumber: null, baseJurisdiction: null } });
    expect(toIftaIdValues({ licenseNumber: null, baseJurisdiction: null })).toEqual({ licenseNumber: "", baseJurisdiction: "" });
  });

  test("a license is kept as printed, upper case, its spaces tidied; the base is upper-cased", () => {
    expect(validateIftaId({ licenseNumber: " tx-12  345 ", baseJurisdiction: "tx" })).toEqual({ ok: true, value: { licenseNumber: "TX-12 345", baseJurisdiction: "TX" } });
  });

  test("a license with other characters, or too long, is refused with a reason", () => {
    const bad = validateIftaId({ licenseNumber: "TX#123", baseJurisdiction: "" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.licenseNumber).toMatch(/Letters, digits, spaces and dashes/);
    const long = validateIftaId({ licenseNumber: "A".repeat(IFTA_LICENSE_MAX + 1), baseJurisdiction: "" });
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.errors.licenseNumber).toMatch(/Too long/);
    expect(validateIftaId({ licenseNumber: "A".repeat(IFTA_LICENSE_MAX), baseJurisdiction: "" }).ok).toBe(true);
  });

  test("the base is one of the 58 IFTA members: never AK, HI, DC or a territory", () => {
    expect(IFTA_BASE_OPTIONS).toHaveLength(58);
    expect(IFTA_BASE_OPTIONS.find((o) => o.code === "ON")).toEqual({ code: "ON", name: "Ontario" });
    expect(validateIftaId({ licenseNumber: "", baseJurisdiction: "ON" }).ok).toBe(true);
    for (const code of ["AK", "HI", "DC", "YT", "NT", "NU", "ZZ"]) {
      const r = validateIftaId({ licenseNumber: "", baseJurisdiction: code });
      expect(r.ok, code).toBe(false);
      if (!r.ok) expect(r.errors.baseJurisdiction, code).toMatch(/58 IFTA members/);
    }
  });
});
