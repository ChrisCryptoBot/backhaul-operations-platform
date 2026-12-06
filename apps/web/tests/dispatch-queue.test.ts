import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { declineNoteOf, floorSignal, NEEDS_DRIVER, queueColumnOf } from "../src/lib/dispatch-queue";
import { deskStatusOf } from "../src/server/tl/queries";

describe("where a load sits on the Dispatch queue", () => {
  it("splits Needs a driver into nobody, picked but never sent, and declined", () => {
    expect(queueColumnOf({ status: "draft", assignmentStatus: null })).toBe("no_driver");
    expect(queueColumnOf({ status: "draft", assignmentStatus: "draft" })).toBe("ready_to_send");
    expect(queueColumnOf({ status: "draft", assignmentStatus: "declined" })).toBe("declined");
    for (const c of ["no_driver", "ready_to_send", "declined"] as const) expect(NEEDS_DRIVER).toContain(c);
  });

  it("puts a sent load in Sent, an accepted or started one in Moving, and a dropped one in the yard", () => {
    expect(queueColumnOf({ status: "draft", assignmentStatus: "dispatched" })).toBe("sent");
    expect(queueColumnOf({ status: "accepted", assignmentStatus: "accepted" })).toBe("moving");
    expect(queueColumnOf({ status: "in_progress", assignmentStatus: "in_progress" })).toBe("moving");
    expect(queueColumnOf({ status: "in_progress", assignmentStatus: "in_progress" }, true)).toBe("yard");
  });

  it("reads the phone's own statuses the desk's way: scheduled is accepted, dispatched is a sent draft", () => {
    expect(queueColumnOf({ status: deskStatusOf("scheduled"), assignmentStatus: null })).toBe("moving");
    // A load the phone marked dispatched with no desk assignment row is read as sent (queries.ts assignmentStatus).
    expect(queueColumnOf({ status: deskStatusOf("dispatched"), assignmentStatus: "dispatched" })).toBe("sent");
  });

  it("leaves finished loads off the queue", () => {
    expect(queueColumnOf({ status: "completed", assignmentStatus: "completed" })).toBeNull();
    expect(queueColumnOf({ status: "cancelled", assignmentStatus: null })).toBeNull();
  });

  it("keeps the driver's reason for a no, and nothing else", () => {
    expect(declineNoteOf({ response: "declined", note: "  Out of hours " })).toBe("Out of hours");
    expect(declineNoteOf({ response: "accepted", note: "fine" })).toBeNull();
    expect(declineNoteOf(null)).toBeNull();
  });
});

describe("the floor signal on a queue row is margin: the figure only with billing_details (DQ review m10)", () => {
  it("gives the figure to billing and words in the same tone to everyone else", () => {
    const below = { perMile: 1.19, floorPerMile: 1.65, verdict: "reject" };
    const close = { perMile: 1.7, floorPerMile: 1.65, verdict: "caution" };
    expect(floorSignal(below, true)).toEqual({ level: "block", text: "$0.46/mi below floor" });
    expect(floorSignal(below, false)).toEqual({ level: "block", text: "Below floor" });
    expect(floorSignal(close, true)).toEqual({ level: "warn", text: "+$0.05/mi vs floor" });
    expect(floorSignal(close, false)).toEqual({ level: "warn", text: "Close to floor" });
    expect(floorSignal({ ...close, verdict: "accept" }, false)).toBeNull();
    expect(floorSignal({ perMile: null, floorPerMile: 1.65, verdict: "reject" }, true)).toBeNull();
  });

  it("the queue page builds its signal only through floorSignal, with the person's pay right", () => {
    const page = readFileSync("src/app/(desk)/dispatch/page.tsx", "utf8");
    expect(page).toContain("floorSignal(r, seesPay)");
    // The figure follows billing_details alone: the accounting office may see it without being allowed to assign.
    expect(page).toContain('const seesPay = (await checkAccess("billing_details")).ok;');
    expect(page).not.toMatch(/\/mi below floor|\/mi vs floor/);
  });
});

describe("Phase 5 small pins on the Dispatch queue", () => {
  const src = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

  it("m1 & m2: AssignButton keeps one draft key per load and shows shiftNote on best-fit cards", () => {
    const modal = src("src/components/desk/assign-modal.tsx");
    expect(modal).toContain("draftKey={`assign-queue:${loadId}`}");
    expect(modal).not.toContain("key={chosen}");
    expect(modal).not.toContain("draftKey={`assign-queue:${loadId}:${chosen}`}");
    expect(modal).toContain("s.shiftNote");
  });

  it("m6 & m7: drawer assign sends expected state and strict-parses rate through parsePayRate", () => {
    const view = src("src/components/desk/load-view.tsx");
    expect(view).toContain('name="expectedPresent"');
    expect(view).toContain('name="expectedVersion"');
    expect(view).toContain('name="expectedDriverId"');
    expect(view).toContain('name="expectedStatus"');
    const actions = src("src/app/(desk)/actions.ts");
    const assignBody = actions.slice(actions.indexOf("export async function assignAction"), actions.indexOf("export async function assignOptionsAction"));
    expect(assignBody).toContain("parsePayRate(rawRate)");
    expect(assignBody).toContain("expected");
    expect(assignBody).not.toContain('Number(formData.get("rate"))');
  });

  it("m8: /drivers/pick holds its load read to inTerminal(currentAllowed)", () => {
    const pick = src("src/app/(desk)/drivers/pick/route.ts");
    expect(pick).toContain("inTerminal(await currentAllowed())");
  });
});
