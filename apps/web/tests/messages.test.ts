import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { arrivedLate, CANNED, MAX_BODY, ON_PHONE_NOTE, PRESENT_MS, SAVED_ONLY_NOTE, cleanBody, dayLabel, deliveryNote, groupByDay, snippet, someoneHere, stamp, THREAD_WINDOW, THREAD_WINDOW_MAX, threadCursorOf, threadCursorText, windowOf } from "../src/lib/messages";

const at = (iso: string) => new Date(iso);

describe("cleanBody", () => {
  it("trims, and refuses an empty message or anything that is not text", () => {
    expect(cleanBody("  Call me.  ")).toEqual({ ok: true, body: "Call me." });
    expect(cleanBody("   \n ")).toMatchObject({ ok: false });
    expect(cleanBody(null)).toMatchObject({ ok: false });
    expect(cleanBody(42)).toMatchObject({ ok: false });
  });
  it("flattens runs of blank lines and normalises line endings", () => {
    expect(cleanBody("a\r\n\r\n\r\n\r\nb")).toEqual({ ok: true, body: "a\n\nb" });
  });
  it("holds exactly the limit and says by how much it is over", () => {
    expect(cleanBody("x".repeat(MAX_BODY))).toMatchObject({ ok: true });
    const over = cleanBody("x".repeat(MAX_BODY + 7));
    expect(over).toEqual({ ok: false, error: `That is 7 characters over the ${MAX_BODY} limit.` });
  });
});

describe("snippet", () => {
  it("keeps a short message whole and cuts a long one at a word with an ellipsis", () => {
    expect(snippet("Leaving now")).toBe("Leaving now");
    const cut = snippet("The pickup time moved so please check the load and tell me when you are rolling out", 40);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(41);
    expect(cut).not.toMatch(/\s…$/);
  });
  it("puts a multi-line message on one line", () => {
    expect(snippet("one\n\n two")).toBe("one two");
  });
});

describe("days, by the desk's own (Central) calendar", () => {
  const now = at("2026-10-30T18:00:00Z"); // 1 pm Central, Oct 30
  it("names today, yesterday and an older date", () => {
    expect(dayLabel(at("2026-10-30T14:00:00Z"), now)).toBe("Today");
    expect(dayLabel(at("2026-10-29T20:00:00Z"), now)).toBe("Yesterday");
    expect(dayLabel(at("2026-10-20T20:00:00Z"), now)).toBe("Oct 20");
  });
  it("does not move a late-evening message to the next day (it is the Central date that counts, not UTC)", () => {
    // 11:30 pm Central on Oct 29 is already Oct 30 in UTC.
    expect(dayLabel(at("2026-10-30T04:30:00Z"), now)).toBe("Yesterday");
  });
  it("stamps the time for today and the day for earlier", () => {
    expect(stamp(at("2026-10-30T14:05:00Z"), now)).toBe("9:05 AM");
    expect(stamp(at("2026-10-29T20:00:00Z"), now)).toBe("Yesterday");
  });
  it("groups in the order sent under one heading per day", () => {
    const msgs = [
      { id: "c", sentAt: at("2026-10-30T15:00:00Z") },
      { id: "a", sentAt: at("2026-10-29T15:00:00Z") },
      { id: "b", sentAt: at("2026-10-29T16:00:00Z") }
    ];
    const g = groupByDay(msgs, now);
    expect(g.map((x) => x.day)).toEqual(["Yesterday", "Today"]);
    expect(g[0]!.items.map((m) => m.id)).toEqual(["a", "b"]);
  });
});

describe("the desk claims only what the phone link said", () => {
  const src = (rel: string) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
  it("a driver without the app: saved on the desk only, and says to call; with the app: says what Delivered and Read mean", () => {
    expect(deliveryNote(false)).toBe(SAVED_ONLY_NOTE);
    expect(SAVED_ONLY_NOTE).toMatch(/saved on the desk only/);
    expect(deliveryNote(true)).toBe(ON_PHONE_NOTE);
    expect(ON_PHONE_NOTE).toMatch(/Read means they opened it/);
  });
  it("the desk's own send never sets deliveredAt (only the bridge delivery does), and the page shows the state from deskDelivery", () => {
    expect(src("src/server/tl/messages.ts")).not.toMatch(/deliveredAt\s*:\s*(new Date|now\b)/);
    const page = src("src/app/(desk)/messages/page.tsx");
    expect(page).toContain("deskDelivery(m, convo.bridged)");
    expect(page).toContain("deliveryNote(convo.bridged)");
  });
  it("has ready-written lines, each inside the limit", () => {
    expect(CANNED.length).toBeGreaterThan(0);
    for (const c of CANNED) expect(c.length).toBeLessThanOrEqual(MAX_BODY);
  });
});

describe("Messages review Phase 2 (Chris 2026-12-10)", () => {
  const src = (rel: string) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
  it("2.1: the window is a whole number of 100s between 100 and 1,000; anything odd is 100", () => {
    expect(windowOf(undefined)).toBe(THREAD_WINDOW);
    expect(windowOf("200")).toBe(200);
    expect(windowOf("250")).toBe(200);
    expect(windowOf("99999")).toBe(THREAD_WINDOW_MAX);
    expect(windowOf("-5")).toBe(100);
    expect(windowOf("x")).toBe(100);
  });
  it("2.3/M8: someone is at the desk only with focus and a real input within two minutes", () => {
    const now = 1_000_000_000;
    expect(PRESENT_MS).toBe(2 * 60_000);
    expect(someoneHere({ focused: true, lastInputAt: now - 30_000, now })).toBe(true);
    expect(someoneHere({ focused: true, lastInputAt: now - PRESENT_MS - 1, now })).toBe(false);
    expect(someoneHere({ focused: false, lastInputAt: now - 1000, now })).toBe(false);
    // A tab nobody has touched since it opened.
    expect(someoneHere({ focused: true, lastInputAt: 0, now })).toBe(false);
  });
  it("m12: a driver message that reached the desk more than 15 minutes after the phone's time shows both", () => {
    const t = new Date("2026-12-10T09:12:00Z");
    expect(arrivedLate(t, new Date("2026-12-10T09:27:00Z"))).toBe(false);
    expect(arrivedLate(t, new Date("2026-12-10T11:40:00Z"))).toBe(true);
    expect(arrivedLate(t, null)).toBe(false);
  });
  it("2.4: a list page's start reads back as written, and anything else is the first page", () => {
    const r = { kind: "read" as const, at: new Date("2026-12-10T09:00:00.000Z"), id: "abc_1" };
    expect(threadCursorOf(threadCursorText(r))).toEqual(r);
    expect(threadCursorOf("u:200")).toEqual({ kind: "unread", offset: 200 });
    expect(threadCursorOf("r:not-a-time|x")).toEqual({ kind: "unread", offset: 0 });
    expect(threadCursorOf("u:1;drop")).toEqual({ kind: "unread", offset: 0 });
    expect(threadCursorOf(null)).toEqual({ kind: "unread", offset: 0 });
  });
  it("2.3: the page marks only the ids it drew, only when someone is there, and opens no conversation by itself", () => {
    const composer = src("src/components/desk/messages/composer.tsx");
    expect(composer).toMatch(/someoneHere\(\{ focused: document\.hasFocus\(\)/);
    expect(composer).toContain("markThreadReadAction(driverId, key.split(\",\"))");
    const page = src("src/app/(desk)/messages/page.tsx");
    expect(page).toContain("const wanted = searchParams?.driver ?? null;");
    expect(page).toContain("<MarkRead driverId={convo.driver.id} ids={unreadIds} />");
  });
});

describe("m10 (Chris 2026-12-10): ready-written lines take no room from the thread", () => {
  it("sits behind one Quick lines button in the composer's row, never as a row of chips", () => {
    const composer = fs.readFileSync(path.join(__dirname, "..", "src/components/desk/messages/composer.tsx"), "utf8");
    expect(composer).toContain('<details ref={ref} className="ms-quick">');
    expect(composer).toContain("<QuickLines onPick={put} />");
    expect(composer).not.toContain("ms-chip");
    expect(composer).not.toContain("ms-canned");
  });
});

describe("Messages review Phase 5 (Chris 2026-12-10)", () => {
  const src = (rel: string) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
  it("Q5: a load line says what happened in plain words, and marks an answer the desk recorded", async () => {
    const { threadLine, isThreadLineKind } = await import("../src/lib/messages");
    expect(threadLine("sent", "DM-40048", "Sam Ortiz")).toBe("DM-40048 was sent to Sam Ortiz.");
    expect(threadLine("reoffered", "DM-40048", "Sam Ortiz")).toBe("DM-40048 was sent to Sam Ortiz again.");
    expect(threadLine("accepted", "DM-40048", "Sam Ortiz", "phone")).toBe("Sam Ortiz accepted DM-40048.");
    expect(threadLine("declined", null, null, "dispatcher")).toBe("The driver declined A load. (The desk recorded the answer.)");
    expect(["sent", "reoffered", "accepted", "declined"].every(isThreadLineKind)).toBe(true);
    expect(["assigned", "recalled", "dropped", "cancelled"].some(isThreadLineKind)).toBe(false);
  });
  it("m3: the button says Send for a driver with the app, Save for the desk's record", () => {
    expect(src("src/components/desk/messages/composer.tsx")).toContain('{pending ? (bridged ? "Sending…" : "Saving…") : bridged ? "Send" : "Save message"}');
    expect(src("src/app/(desk)/messages/page.tsx")).toContain("bridged={convo.bridged} pickLoad={searchParams?.load ?? null}");
  });
  it("m8: a load's drawer opens the driver's conversation with that load picked, for someone who can message", () => {
    expect(src("src/components/desk/load-view.tsx")).toMatch(/may\("message"\) \? \(\s*<>\s*\{" · "\}\s*<Link href=\{`\/messages\?driver=\$\{a\.driverId\}&load=\$\{load\.id\}`\}>Message driver<\/Link>/);
  });
  it("m6: a double send that meets the unique key is a repeat, not an error", () => {
    expect(src("src/server/tl/messages.ts")).toMatch(/if \(clientId && isUniqueClash\(e\)\) \{[\s\S]{0,200}return \{ ok: true, id: again\.id, repeat: true \};/);
  });
});
