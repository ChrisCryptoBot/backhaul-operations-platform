import { describe, expect, test } from "vitest";
import { RULES } from "@/lib/alerts";
import { ALERT_NOTICES, CLEARED_BY_ACTION, NOTICE_FOR_ACTION, NOTIFY_GROUPS, NOTIFY_ITEMS, alertNotice, hrefFor, itemsFor, notifyItem, offeredWithoutSight, startingLevel, type DoneEvent, type NotifyItem, type NotifyWho } from "@/lib/notify-catalog";
import { CAPABILITIES, type Role } from "@/lib/roles";

/** Alerts review Phase 3: the list of everything a person can be told about. */
const items = NOTIFY_ITEMS as readonly NotifyItem[];
const as = (role: Role, grants: string[] = [], platform = false): NotifyWho => ({ role, grants, platform });
const starts = (role: Role, key: string, grants: string[] = []) => startingLevel(notifyItem(key)!, as(role, grants));

describe("one list of what a person can be told", () => {
  test("every alert rule says how people are told of it, whatever its level", () => {
    for (const r of RULES) for (const level of ["block", "warn", "info"] as const) {
      // A refused phone is told when it happens (Phase 5), so its alert adds nothing then; moving up still tells it.
      const n = alertNotice({ code: r.code, level, loadNumber: "LD-1", message: "Something happened." }, true);
      expect(n, r.code).not.toBeNull();
      expect(notifyItem(n!.kind), r.code).toBeDefined();
    }
    expect(Object.keys(ALERT_NOTICES).sort()).toEqual(RULES.map((r) => r.code).sort());
  });

  test("every entry is named once, in a group, and says what a person must be able to see to hear it", () => {
    expect(new Set(items.map((i) => i.key)).size).toBe(items.length);
    for (const i of items) {
      expect(CAPABILITIES, i.key).toContain(i.needs);
      expect(NOTIFY_GROUPS.map((g) => g.key), i.key).toContain(i.group);
      expect(i.listHref, i.key).toMatch(/^\//);
    }
  });

  test("no role is offered something it may not see", () => {
    expect(offeredWithoutSight()).toEqual([]);
  });

  test("what an action clears is in the list too", () => {
    for (const kinds of Object.values(CLEARED_BY_ACTION)) for (const k of kinds!) expect(notifyItem(k), k).toBeDefined();
  });
});

describe("the words are safe to show off the desk", () => {
  const event: DoneEvent = {
    action: "x",
    summary: "INV-1042 for $1,234.00 with Acme Freight: switched on, refused at Gusto, try 1",
    loadId: null,
    loadNumber: "LD-1",
    driver: "Sam Rivera",
    before: { Status: "Driver accepted", Driver: "Sam Rivera", Pay: "$0.60/mi", Customer: "Acme Freight", Name: "Dana", Date: "Mon Dec 14" },
    after: { Status: "Released to Ready", Driver: "Ana Cruz", Amount: "$1,234.00", Customer: "Acme Freight", Kind: "Proof of delivery", Factoring: "Rejected", Name: "Dana", Date: "Mon Dec 14", "Stop 1 opens": "9 AM" }
  };
  test("no money and no customer, from anything that is recorded", () => {
    let said = 0;
    for (const [action, f] of Object.entries(NOTICE_FOR_ACTION)) {
      // These two name a teammate, who is the first thing their sentence says.
      const summary = /^member_(role|scope)/.test(action) ? "Dana: $1,234.00 Acme Freight" : event.summary;
      const n = f!({ ...event, action, summary });
      if (!n) continue;
      said += 1;
      expect(`${n.what} ${n.detail ?? ""}`, action).not.toMatch(/\$|Acme|0\.60|1,234/);
      expect(n.what, action).toMatch(/^\S.*\S$/);
      expect(notifyItem(n.kind), action).toBeDefined();
    }
    expect(said).toBeGreaterThan(40);
  });

  test("a rule's own sentence is left off when it carries money", () => {
    expect(alertNotice({ code: "DETENTION_UNBILLED", level: "info", loadNumber: "LD-1", message: "$150.00 of detention was never billed." })).toEqual({ kind: "detention", what: "LD-1: detention can still be billed", detail: null });
  });

  test("a load with no number still reads as a sentence", () => {
    expect(alertNotice({ code: "LATE_ON_ROAD", level: "warn", loadNumber: null, message: "x" })!.what).toBe("Late to delivery");
  });
});

describe("what each person starts with (Chris, 2026-12-10)", () => {
  test("a driver's no is urgent for a dispatcher, a pop-up for a driver manager, waits for an admin, and is off for the rest until they turn it on", () => {
    expect(["dispatcher", "driver_manager", "admin", "accounting", "viewer"].map((r) => starts(r as Role, "driver_no"))).toEqual(["urgent", "popup", "list", "off", "off"]);
  });

  test("a viewer and a driver manager are never offered what customers owe or what drivers are paid", () => {
    for (const role of ["viewer", "driver_manager"] as const)
      for (const k of ["invoice_overdue", "detention", "payment", "factor_refused", "payroll_refused", "statement_question", "receipt_sent", "credit_override", "voided", "below_cost", "ready_to_invoice"]) expect(starts(role, k), `${role} ${k}`).toBeNull();
  });

  test("a dispatcher who can also bill hears what Billing hears, at whichever is louder", () => {
    expect(starts("dispatcher", "factor_refused")).toBeNull();
    expect(starts("dispatcher", "factor_refused", ["bill"])).toBe("urgent");
    expect(starts("dispatcher", "ready_to_invoice")).toBe("list");
    expect(starts("dispatcher", "ready_to_invoice", ["bill"])).toBe("popup");
    expect(starts("dispatcher", "driver_no", ["bill"])).toBe("urgent");
  });

  test("keys, people and rules are the admin's, and an account request is for the people who run TrueLane", () => {
    for (const k of ["people", "keys_money", "rules"]) expect((["dispatcher", "driver_manager", "accounting", "viewer"] as const).map((r) => starts(r, k)), k).toEqual([null, null, null, null]);
    expect(starts("admin", "account_request")).toBeNull();
    expect(itemsFor(as("admin", [], true)).map((i) => i.key)).toContain("account_request");
  });
});

describe("where one goes when it is opened", () => {
  test("a load's goes to the load, a deleted one's to the audit trail, a driver's words to the conversation", () => {
    expect(hrefFor("driver_no", { loadId: "l1", loadNumber: "LD-1", driverId: "d1" })).toBe("/loads/l1");
    expect(hrefFor("load_deleted", { loadId: "l1", loadNumber: "LD 1" })).toBe("/audit?q=LD%201");
    expect(hrefFor("driver_wrote", { driverId: "d1" })).toBe("/messages?driver=d1");
    expect(hrefFor("time_off", { driverId: "d1" })).toBe("/drivers/d1");
    expect(hrefFor("statement_question", { settlementId: "s1", driverId: "d1" })).toBe("/settlements/s1");
    expect(hrefFor("people", {})).toBe("/settings?tab=team");
  });
});
