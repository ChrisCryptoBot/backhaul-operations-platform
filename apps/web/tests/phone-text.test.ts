import { describe, expect, test } from "vitest";
import { phoneText, telHref } from "@/lib/contact";

/** Every phone on the desk reads the same way, whatever was typed (Drivers row 8, Chris 2026-12-07). */
describe("phoneText", () => {
  test("a US number, however it was typed, reads (214) 555-0184", () => {
    for (const typed of ["2145550184", "214-555-0184", "214.555.0184", "(214)555-0184", "(214) 555-0184", " 214 555 0184 ", "1-214-555-0184", "+1 214 555 0184", "+12145550184"]) {
      expect(phoneText(typed), typed).toBe("(214) 555-0184");
    }
  });

  test("an extension is kept and written one way", () => {
    for (const typed of ["214-555-0184 x12", "214.555.0184 ext. 12", "(214) 555-0184 ext 12", "2145550184#12", "214-555-0184 extension 12"]) {
      expect(phoneText(typed), typed).toBe("(214) 555-0184 ext. 12");
    }
  });

  test("a 7-digit local number reads 555-0184", () => {
    expect(phoneText("5550184")).toBe("555-0184");
    expect(phoneText("555.0184")).toBe("555-0184");
  });

  test("nothing is guessed: a number abroad, a partial one or words stay as typed", () => {
    expect(phoneText("+44 20 7946 0958")).toBe("+44 20 7946 0958");
    expect(phoneText("555-01")).toBe("555-01");
    expect(phoneText("1-800-FLOWERS")).toBe("1-800-FLOWERS");
    expect(phoneText(null)).toBe("");
    expect(phoneText("   ")).toBe("");
  });

  test("a tel: link dials the number, not the extension", () => {
    expect(telHref("(214) 555-0184 ext. 12")).toBe("tel:2145550184");
    expect(telHref("+1 214 555 0184")).toBe("tel:+12145550184");
  });
});
