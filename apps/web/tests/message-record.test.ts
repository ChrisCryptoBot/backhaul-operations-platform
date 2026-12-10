import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { toCsv } from "../src/lib/csv";
import { RECORD_DEFAULT_DAYS, RECORD_HEAD, RECORD_MAX_DAYS, recordCsvRow, recordFilename, recordRange, recordStamp, type RecordRow } from "../src/lib/message-record";

/** Messages review Phase 4 (row 13, Chris 2026-12-10): a conversation printed or downloaded for a dispute or an audit. */
const TZ = "America/Chicago";
const NOW = new Date("2026-12-10T18:00:00Z");
const src = (rel: string) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");

describe("recordRange", () => {
  it("opens on the last 30 days to today, on the company's calendar", () => {
    const r = recordRange(null, null, NOW, TZ);
    expect(RECORD_DEFAULT_DAYS).toBe(30);
    expect(r).toMatchObject({ from: "2026-11-11", to: "2026-12-10", days: 30 });
    // Whole days on Central time: midnight in Chicago, in winter UTC-6.
    expect(r.start.toISOString()).toBe("2026-11-11T06:00:00.000Z");
    expect(r.end.toISOString()).toBe("2026-12-11T06:00:00.000Z");
  });
  it("keeps whole days across a clock change", () => {
    const r = recordRange("2026-11-01", "2026-11-01", NOW, TZ);
    expect(r.start.toISOString()).toBe("2026-11-01T05:00:00.000Z");
    expect(r.end.toISOString()).toBe("2026-11-02T06:00:00.000Z");
  });
  it("swaps a backwards range, reads a wrong date as left out, and holds a year at most", () => {
    expect(recordRange("2026-12-05", "2026-12-01", NOW, TZ)).toMatchObject({ from: "2026-12-01", to: "2026-12-05", days: 5 });
    expect(recordRange("2026-02-30", "2026-12-10", NOW, TZ).from).toBe("2026-11-11");
    expect(recordRange("x';--", "nope", NOW, TZ)).toMatchObject({ from: "2026-11-11", to: "2026-12-10" });
    const long = recordRange("2020-01-01", "2026-12-10", NOW, TZ);
    expect(long.days).toBe(RECORD_MAX_DAYS);
    expect(long.to).toBe("2026-12-10");
  });
});

describe("a copy's rows", () => {
  const row = (o: Partial<RecordRow>): RecordRow => ({ id: "m1", direction: "in", body: "Dock is backed up", sentAt: new Date("2026-12-10T15:12:00Z"), deliveredAt: new Date("2026-12-10T17:40:00Z"), readAt: null, who: "Jordan Lee", loadNumber: "DM-40008", files: [], ...o });
  it("times are on the company's clock with its zone", () => {
    expect(recordStamp(new Date("2026-12-10T15:12:00Z"), TZ)).toBe("2026-12-10 09:12 CST");
    expect(recordStamp(new Date("2026-07-01T15:12:00Z"), TZ)).toBe("2026-07-01 10:12 CDT");
    expect(recordStamp(null, TZ)).toBe("");
  });
  it("every column a dispute turns on: written, reached, read and by whom", () => {
    expect(RECORD_HEAD).toHaveLength(8);
    expect(recordCsvRow(row({}), TZ)).toEqual(["2026-12-10 09:12 CST", "Driver to desk", "Jordan Lee", "2026-12-10 11:40 CST", "", "DM-40008", "Dock is backed up", ""]);
    const out = recordCsvRow(row({ direction: "out", who: "Sam Ortiz", deliveredAt: null, readAt: null, files: [{ id: "f", kind: "image", name: null }, { id: "g", kind: "file", name: "bol.pdf" }] }), TZ);
    expect(out[3]).toBe("Not reached the phone");
    expect(out[7]).toBe("picture; bol.pdf");
    expect(recordCsvRow(row({ direction: "out", readAt: new Date("2026-12-10T18:00:00Z") }), TZ)[4]).toBe("2026-12-10 12:00 CST (read on the phone)");
  });
  it("a message that looks like a spreadsheet formula is written as text", () => {
    const csv = toCsv([...RECORD_HEAD], [recordCsvRow(row({ body: "=HYPERLINK(\"http://x\",\"pay\")" }), TZ)]);
    expect(csv).toContain(`"'=HYPERLINK(""http://x"",""pay"")"`);
  });
  it("the file's name says whose and which days, and when it was cut short", () => {
    expect(recordFilename({ name: "Jordan Lee", code: null }, { from: "2026-11-11", to: "2026-12-10" }, false)).toBe("truelane-desk-messages-jordan-lee-2026-11-11-to-2026-12-10.csv");
    expect(recordFilename({ name: "x", code: "JL/7\"" }, { from: "2026-11-11", to: "2026-12-10" }, true)).toBe("truelane-desk-messages-jl-7-2026-11-11-to-2026-12-10-first-5000.csv");
  });
});

describe("who may take a copy (Chris 2026-12-10: someone who answers drivers, not a viewer), and that it is audited", () => {
  it("the print page, the file and the print audit ask for message", () => {
    expect(src("src/app/(desk)/messages/print/page.tsx")).toContain('await requirePage("message");');
    const route = src("src/app/(desk)/export/[kind]/route.ts");
    expect(route).toMatch(/params\.kind === "messages"\) \{\s*const noMessage = await guardRoute\("message"\);/);
    expect(src("src/app/(desk)/messages/page.tsx")).toMatch(/\{canMessage \? \(\s*<Link href=\{`\/messages\/print\?driver=/);
  });
  it("the browser's own Print counts as much as the button", () => {
    expect(src("src/components/desk/messages/print-audit.tsx")).toContain('window.addEventListener("beforeprint", said);');
    expect(src("src/app/(desk)/messages/print/page.tsx")).toContain("<PrintAudit driverId={driver.id}");
  });
});
