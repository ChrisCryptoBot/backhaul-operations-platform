import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { ROLES, can, type Role } from "../src/lib/roles";
import { NAV } from "../src/lib/nav";

/**
 * Messages review Phase 3 (row 13, Chris 2026-12-10). Who does what on Messages, for each of the five roles: Q1 driver managers write and mark read, Q2 a viewer reads (page and files)
 * and changes nothing, Q8 accounting keeps writing. The rail and every server door say the same thing.
 */
const src = (rel: string) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const actions = src("src/app/(desk)/actions.ts");
const bodyOf = (name: string) => {
  const at = actions.indexOf(`export async function ${name}(`);
  expect(at, name).toBeGreaterThan(-1);
  return actions.slice(at, actions.indexOf("\nexport ", at + 10));
};

const TABLE: Record<Role, { page: boolean; file: boolean; send: boolean; markRead: boolean; rail: boolean }> = {
  viewer: { page: true, file: true, send: false, markRead: false, rail: true },
  dispatcher: { page: true, file: true, send: true, markRead: true, rail: true },
  driver_manager: { page: true, file: true, send: true, markRead: true, rail: true },
  accounting: { page: true, file: true, send: true, markRead: true, rail: true },
  admin: { page: true, file: true, send: true, markRead: true, rail: true }
};

describe("Messages: the five roles", () => {
  const item = NAV.flatMap((g) => g.items).find((i) => i.href === "/messages")!;
  it.each(ROLES)("%s", (role) => {
    const want = TABLE[role];
    // The page and the files need reading only; writing and marking need "message".
    expect(can(role, [], "read")).toBe(want.page && want.file);
    expect(can(role, [], "message")).toBe(want.send);
    expect(can(role, [], "message")).toBe(want.markRead);
    expect(item.roles?.includes(role) ?? true).toBe(want.rail);
  });

  it("every server door asks for the same capability", () => {
    expect(src("src/app/(desk)/messages/send/route.ts")).toContain('guardRoute("message")');
    expect(src("src/app/(desk)/messages/file/[id]/route.ts")).toContain('guardRoute("read")');
    expect(bodyOf("markThreadReadAction")).toContain('requireCan("message")');
    expect(bodyOf("retryMessageAction")).toContain('requireCan("message")');
    // A viewer's live loop gets a quiet "nothing changed", never a thrown refusal that stops the page redrawing (review M6).
    expect(bodyOf("pullMessagesNowAction")).toContain('checkAccess("message")');
    expect(bodyOf("pullMessagesNowAction")).toContain('requireCan("read")');
  });

  it("the unread number shows only to someone who can clear it", () => {
    expect(src("src/server/tl/shell.ts")).toMatch(/checkAccess\("message"\)\)\.ok \? unreadMessages : 0/);
  });

  it("m2: the old save-only send action is gone; sending goes through the route", () => {
    expect(actions).not.toContain("sendMessageAction");
    expect(src("src/components/desk/messages/composer.tsx")).not.toContain("sendMessageAction");
  });

  it("m1: every terminal fence in the module matches names whatever their case", () => {
    for (const f of ["src/server/tl/messages.ts", "src/app/(desk)/messages/file/[id]/route.ts", "src/server/bridge/retry.ts"]) expect(src(f), f).not.toContain("terminalFilter(");
  });
});
