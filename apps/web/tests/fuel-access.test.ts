import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { can } from "@/lib/roles";

/**
 * Who sees Fuel (Fuel review Q2 = b): someone with figures, like Invoices. Fuel shows what the cards charged and the discounts the fleet gets, which is contract money. The screen, the import
 * screen and the file all ask for it, and the sidebar offers Fuel to the same roles, so the viewer and the driver manager are turned away everywhere instead of only missing a link.
 */
const SRC = join(__dirname, "..", "src");
const read = (p: string) => readFileSync(join(SRC, p), "utf8").split(String.fromCharCode(13)).join("");

describe("fuel is for someone with figures", () => {
  test("the screen, the import screen and the file all ask for figures", () => {
    expect(read("app/(desk)/fuel/page.tsx")).toMatch(/requirePage\("figures"\)/);
    expect(read("app/(desk)/fuel/import/page.tsx")).toMatch(/requirePage\("figures"\)/);
    expect(read("app/(desk)/export/[kind]/route.ts")).toMatch(/params\.kind === "fuel"\) \{\s*const noFigures = await guardRoute\("figures"\)/);
  });

  test("the sidebar offers Fuel to exactly the roles that hold figures", () => {
    const m = read("lib/nav.ts").match(/href: "\/fuel", label: "Fuel", code: "FU", roles: \[([^\]]*)\]/);
    expect(m).not.toBeNull();
    const rail = m![1]!.split(",").map((s) => s.trim().replace(/"/g, ""));
    expect(rail).toEqual(["admin", "dispatcher", "accounting"]);
    for (const role of ["admin", "dispatcher", "accounting", "driver_manager", "viewer"] as const) expect(can(role, [], "figures"), role).toBe(rail.includes(role));
  });
});
