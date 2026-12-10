import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => fs.readFileSync(path.join(__dirname, "..", p), "utf8").replace(/\r\n/g, "\n");

/** The Fleet screens' own rules, read from the source: one look for an old position, a key that is the map's marks, and the actions that live beside what they change. */
describe("an old position is said one way", () => {
  it("is the same component on the drawer, the radar and the unit pages", () => {
    for (const p of ["load-tracker", "radar-map", "unit-where"]) expect(read(`src/components/desk/${p}.tsx`)).toContain('from "./kit/stale-fix"');
    for (const p of ["radar-map", "unit-where", "load-tracker"]) expect(read(`src/components/desk/${p}.tsx`)).not.toContain('className="t-stale"');
  });
  it("never lets an old fix's state, speed or arrival read as now", () => {
    const unit = read("src/components/desk/unit-where.tsx");
    for (const w of ["Status then", "Speed then", "Road then", "Last seen"]) expect(unit).toContain(w);
    const map = read("src/components/desk/radar-map.tsx");
    expect(map).toContain("eta.chip && !old");
    expect(map).toContain("Needs a newer position");
    expect(read("src/server/tl/radar-query.ts")).toContain("oldFix: oldFixOf(u)");
  });
});

describe("the radar's key is the radar's marks", () => {
  const map = read("src/components/desk/radar-map.tsx");
  it("has a mark for every kind of unit the map draws", () => {
    const keyed = [...map.slice(map.indexOf("const KEY_ALWAYS"), map.indexOf("function RadarKey")).matchAll(/kind: "(\w+)"/g)].map((m) => m[1]);
    // addImages: t-load, t-moving, t-idle, t-parked, t-old, t-none; tr-h, tr-d, tr-a (past its free time); -l (loaded); and the cluster.
    expect(keyed).toEqual(["load", "moving", "idle", "parked", "old", "none", "hooked", "dropped", "dwell", "loaded", "cluster"]);
    for (const name of ["t-load", "t-moving", "t-idle", "t-parked", "t-old", "t-none", "tr-h-e", "tr-d-e", "tr-a-e", "tr-d-l"]) expect(map).toContain(`put("${name}"`);
  });
  it("draws each from the same colour token as the map", () => {
    const css = read("src/app/terminal.css");
    const tokens = map.slice(map.indexOf("function readTokens"), map.indexOf("function readTokens") + 1200);
    for (const [mark, token] of [["load", "label"], ["idle", "warn-fill"], ["moving", "ink"], ["tolls", "typed"]] as const) {
      expect(css).toMatch(new RegExp(`\\.rd-mark\\[data-mark=${mark}\\]\\{[a-z]+:var\\(--${token}\\)`));
      expect(tokens).toContain(`"--${token}"`);
    }
    expect(css.slice(css.indexOf(".rd-mark{"), css.indexOf(".rd-card .t-stale"))).not.toMatch(/rgba?\(|#[0-9a-f]{3}/i);
  });
  it("counts only what adds to the map as a layer that is on", () => {
    expect(map).toContain("const layersOn = [p.hooked, showLoads, tolls, pois, showWeather]");
  });
});

describe("the actions live beside what they change", () => {
  it("an archived unit says so on every tab and where to restore it", () => {
    for (const p of ["fleet", "trailers"]) {
      const s = read(`src/app/(desk)/${p}/[id]/page.tsx`);
      expect(s).toContain('t.archivedAt && tab !== "details"');
      expect(s).toMatch(/Card\s+title="Details"\s+action=/);
    }
  });
  it("a driver's code is either the edit or the code, never both", () => {
    const s = read("src/app/(desk)/drivers/[id]/page.tsx");
    expect(s.replace(/\s+/g, " ")).toContain('canRoster ? ( <CanGate caps={["roster"]}> <DriverCodeEdit');
    expect(s.match(/<DriverCodeEdit/g)).toHaveLength(1);
    expect(s.match(/title="Changes"/g)).toHaveLength(1);
  });
});

/** Trucks review Phase 1: a truck's terminal is picked from the person's own list (Q1 = A), and its money is seen with dispatch or billing details (Q2 = C). */
describe("a truck's terminal and its money", () => {
  const forms = read("src/components/desk/fleet-forms.tsx");
  const fields = forms.slice(forms.indexOf("function TruckFields"), forms.indexOf("export type TruckInfo"));
  it("is a select fed by the server page, never a typed name or the shell's whole list", () => {
    expect(fields).toContain('<Field label="Terminal"');
    expect(fields).toMatch(/<select value=\{values\.terminal\}/);
    expect(fields).toContain("terminals.names");
    expect(fields).not.toContain("TERMINAL_LIST_ID");
    expect(fields).not.toContain("useTerminalNames");
    expect(fields).not.toContain("type a new one");
    for (const p of ["src/app/(desk)/fleet/page.tsx", "src/app/(desk)/fleet/[id]/page.tsx"]) expect(read(p)).toContain("truckTerminalChoices()");
  });
  it("hides the money columns, sorts and the Cost & floor tab without dispatch or billing details", () => {
    const list = read("src/app/(desk)/fleet/page.tsx");
    expect(list).toContain('canAny(me.role, me.grants, ["dispatch", "billing_details"])');
    expect(list).toContain("seesCost });");
    const unit = read("src/app/(desk)/fleet/[id]/page.tsx");
    expect(unit).toContain('canAny(me.role, me.grants, ["dispatch", "billing_details"])');
    expect(unit).toContain('TABS.filter((x) => x.key !== "cost")');
  });
  it("lets only someone who may import count the trucks still to place", () => {
    expect(read("src/app/(desk)/fleet/import/page.tsx")).toContain("mayImport ? await toLocate() : 0");
  });
});

/** Trucks review Phase 2: the forms carry what they opened with, "nothing changed" ignores it, "Saved." means a save, and a refused Undo says so. */
describe("a truck's forms after someone else's save", () => {
  const forms = read("src/components/desk/fleet-forms.tsx");
  it("compares values without the fingerprint and shows Saved. only after a save in this visit", () => {
    expect(forms).toContain("JSON.stringify(withoutPrint(values)) === JSON.stringify(withoutPrint(truckValues(truck)))");
    expect(forms).toContain("JSON.stringify(withoutPrint(values)) === JSON.stringify(withoutPrint(start0))");
    expect(forms).toContain('{unchanged && savedNow ? <span className="tl-sub">Saved.</span> : null}');
    expect(forms).not.toContain("unchanged && stored ?");
  });
  it("reads the Undo's answer and shows a refusal", () => {
    const row = forms.slice(forms.indexOf("export function TruckRowActions"));
    const undo = row.slice(row.indexOf('label: "Undo"'), row.indexOf('label: "Undo"') + 500);
    expect(undo).toContain("const back = await setTruckArchivedAction(truck.id, !archived);");
    expect(undo).toContain('if (!back.ok) toast({ text: back.error, tone: "bad" });');
  });
  it("sends the fingerprints from the truck page", () => {
    const unit = read("src/app/(desk)/fleet/[id]/page.tsx");
    expect(unit).toContain("fingerprint={d.profileFingerprint}");
    expect(unit).toContain("fingerprint: d.fingerprint");
  });
});

describe("an ELD roster that lists a unit twice", () => {
  it("keeps each unit once, by its first key that was already seen", async () => {
    const { uniqueBy } = await import("@/server/partners/eld-import");
    const v = (id: string, vin: string | null, number: string) => ({ id, vin, number });
    const keys = [(x: ReturnType<typeof v>) => x.id, (x: ReturnType<typeof v>) => x.vin, (x: ReturnType<typeof v>) => x.number.toLowerCase()];
    const out = uniqueBy([v("1", "A", "101"), v("1", "B", "102"), v("2", "A", "103"), v("3", null, "101"), v("4", null, "104")], keys);
    expect(out.kept.map((x) => x.id)).toEqual(["1", "4"]);
    expect(out.dropped).toBe(3);
  });
});

/** Trucks review Phase 4.4 and 4.5: the /fleet polish and the history's caps and days. */
describe("the Trucks list and a truck's history", () => {
  const list = read("src/app/(desk)/fleet/page.tsx");
  it("shows Import only to someone who may import", () => {
    expect(list).toContain('const mayImport = canAny(me.role, me.grants, ["dispatch"]);');
    expect(list).toContain('{mayImport ? <Link href="/fleet/import" className="tl-btn">Import from a file</Link> : null}');
  });
  it("marks the sort in force, the default too, as Drivers does", () => {
    expect(list).toContain("const sortParam = { key: pageData.sort.key as string, dir: pageData.sort.dir };");
    expect(list).not.toContain("searchParams?.sort ? { key: pageData.sort.key");
  });
  it("says No truck matches for a search that finds nothing, and No trucks yet only for an empty fleet", () => {
    expect(list).toContain('title="No truck matches"');
    expect(list).toContain("pageData.q || nearText ?");
  });
  it("writes the Idling time exactly beside its cash", () => {
    expect(list).toContain("durationText(l.minutes)");
    expect(list).not.toContain("idleShort(");
  });
  it("splits a stay across days on the workspace clock and says when a kind is capped", () => {
    const panel = read("src/components/desk/unit-history.tsx");
    expect(panel).not.toContain("toDateString()");
    expect(panel).toContain("dayYear(new Date(e.until)) === dayYear(new Date(e.at))");
    expect(panel).toContain("Showing the latest");
    expect(read("src/server/tl/asset-history.ts")).toContain("take: HISTORY_CAP.calls + 1");
  });
});
