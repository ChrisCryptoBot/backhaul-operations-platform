import { describe, expect, test } from "vitest";
import { awayNotice, EMAIL_LINES, summaryDue, summaryNotice } from "@/lib/notice-email";
import { NOTIFY_ITEMS, mayAct, mayActOnAlert, notifyItem, requiredFloor, roleRequired, startingLevel, type DeskChoices, type NotifyItem, type NotifyWho } from "@/lib/notify-catalog";
import { levelOf, mayChoose, readReach, withPreset } from "@/lib/notify-prefs";
import type { Role } from "@/lib/roles";

/** Alerts review Phase 4: what an admin sets for each role, who may say "I'm on it", and the email sent while away. */
const as = (role: Role, desk?: DeskChoices, grants: string[] = []): NotifyWho => ({ role, grants, platform: false, desk });
const item = (key: string) => notifyItem(key)! as NotifyItem;

describe("what each role is told, set by the admin", () => {
  test("a lapsed card and changed keys start required (Q6 = A); nothing else does", () => {
    const req = (NOTIFY_ITEMS as readonly NotifyItem[]).filter((i) => i.required).map((i) => i.key).sort();
    expect(req).toEqual(["card_lapsed", "keys_money"]);
    expect(requiredFloor(item("card_lapsed"), as("dispatcher"))).toBe("urgent");
    expect(requiredFloor(item("card_lapsed"), as("admin"))).toBe("popup");
    // Off for Billing: never required while it starts Off.
    expect(requiredFloor(item("card_lapsed"), as("accounting"))).toBeNull();
    expect(roleRequired(item("card_lapsed"), "accounting")).toBe(false);
  });

  test("a required one cannot be set below its floor, by a level or by a starting point", () => {
    const d = as("dispatcher");
    expect(mayChoose(item("card_lapsed"), "off", d)).toBe(false);
    expect(mayChoose(item("card_lapsed"), "list", d)).toBe(false);
    expect(mayChoose(item("card_lapsed"), "urgent", d)).toBe(true);
    expect(levelOf(item("card_lapsed"), { card_lapsed: { l: "off", at: "2026-12-10T00:00:00.000Z" } }, d)).toBe("urgent");
    const quiet = withPreset({}, "quiet", d, new Date(0));
    expect(levelOf(item("card_lapsed"), quiet, d)).toBe("urgent");
  });

  test("the admin's level for a role replaces the catalogue's, and making it optional frees it", () => {
    const desk: DeskChoices = { dispatcher: { card_lapsed: { level: "popup", required: false }, invoice_overdue: {} } };
    expect(startingLevel(item("card_lapsed"), as("dispatcher", desk))).toBe("popup");
    expect(requiredFloor(item("card_lapsed"), as("dispatcher", desk))).toBeNull();
    expect(mayChoose(item("card_lapsed"), "off", as("dispatcher", desk))).toBe(true);
    // A role an item is not offered to is never given it by a choice.
    expect(startingLevel(item("keys_money"), as("dispatcher", { dispatcher: { keys_money: { level: "urgent" } } }))).toBeNull();
  });

  test("required by the admin for a role locks it for that role only", () => {
    const desk: DeskChoices = { driver_manager: { time_off: { required: true } } };
    const floor = requiredFloor(item("time_off"), as("driver_manager", desk));
    expect(floor).not.toBeNull();
    expect(mayChoose(item("time_off"), "off", as("driver_manager", desk))).toBe(false);
    expect(requiredFloor(item("time_off"), as("admin", desk))).toBeNull();
  });

  test("a dispatcher who can also bill takes the louder floor of both roles", () => {
    const desk: DeskChoices = { accounting: { invoice_overdue: { level: "urgent", required: true } } };
    expect(requiredFloor(item("invoice_overdue"), as("dispatcher", desk, ["bill"]))).toBe("urgent");
    expect(requiredFloor(item("invoice_overdue"), as("dispatcher", desk))).toBeNull();
  });
});

describe("I'm on it: whoever may act on that item", () => {
  test("Billing picks up an overdue invoice; a dispatcher a lapsed card; a viewer nothing", () => {
    expect(mayActOnAlert("INVOICE_OVERDUE", "warn", as("accounting"))).toBe(true);
    expect(mayActOnAlert("INVOICE_OVERDUE", "warn", as("dispatcher"))).toBe(false);
    expect(mayActOnAlert("DRIVER_CLEARANCE", "block", as("dispatcher"))).toBe(true);
    expect(mayActOnAlert("DRIVER_CLEARANCE", "block", as("driver_manager"))).toBe(true);
    for (const code of ["INVOICE_OVERDUE", "DRIVER_CLEARANCE", "PICKUP_NO_DRIVER", "MISSING_POD"]) expect(mayActOnAlert(code, "block", as("viewer")), code).toBe(false);
    expect(mayActOnAlert("PICKUP_NO_DRIVER", "block", as("admin"))).toBe(true);
  });

  test("an item that names nobody is the dispatcher's; moving up is the admin's", () => {
    expect(mayAct(item("late"), as("dispatcher"))).toBe(true);
    expect(mayAct(item("late"), as("accounting"))).toBe(false);
    expect(mayAct(item("unpicked"), as("admin"))).toBe(true);
    expect(mayAct(item("unpicked"), as("dispatcher"))).toBe(false);
    expect(startingLevel(item("unpicked"), as("admin"))).toBe("urgent");
    expect(startingLevel(item("unpicked"), as("dispatcher"))).toBeNull();
  });
});

describe("email when away", () => {
  test("only urgent can be emailed, on by default; a stored pop-up email is ignored", () => {
    const r = readReach(null);
    expect(r.urgent.email).toBe(true);
    expect(r.popup.email).toBe(false);
    expect(readReach({ popup: { email: true }, urgent: { email: false } })).toMatchObject({ popup: { email: false }, urgent: { email: false } });
  });

  test("three waiting are one email; the subject counts them; links go to the desk; no more than ten lines", () => {
    const lines = [1, 2, 3].map((i) => ({ what: `LD-${i}: pickup is close and nobody is sent`, href: `/loads/l${i}` }));
    const n = awayNotice(lines, "p1:2026-12-10T10:00:00.000Z", "https://desk.example/");
    expect(n.subject).toBe("Urgent on the desk: 3 need you");
    expect(n.dedupeKey).toBe("away:p1:2026-12-10T10:00:00.000Z");
    expect(n.text).toContain("https://desk.example/loads/l2");
    expect(n.dollars).toBeNull();
    const many = awayNotice(Array.from({ length: 14 }, (_, i) => ({ what: `<b>LD-${i}</b>`, href: "/x" })), "k", null);
    expect(many.text.split("\n").filter((l) => l.startsWith("- ")).length).toBe(EMAIL_LINES + 1);
    expect(many.text).toContain("and 4 more");
    expect(many.html).not.toContain("<b>");
    expect(awayNotice([lines[0]!], "k", null).subject).toBe("Urgent on the desk: LD-1: pickup is close and nobody is sent");
  });

  test("the summary goes in the hour picked, across midnight too", () => {
    expect(summaryDue(7 * 60, 7 * 60)).toBe(true);
    expect(summaryDue(7 * 60, 7 * 60 + 59)).toBe(true);
    expect(summaryDue(7 * 60, 8 * 60)).toBe(false);
    expect(summaryDue(7 * 60, 6 * 60 + 59)).toBe(false);
    expect(summaryDue(23 * 60 + 30, 10)).toBe(true);
    expect(summaryNotice([{ what: "a", href: "/" }], "p:2026-12-10", null).dedupeKey).toBe("summary:p:2026-12-10");
  });
});
