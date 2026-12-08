import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  INVITE_ALPHABET,
  INVITE_LENGTH,
  decideLink,
  deskOrgIdFor,
  formatInviteCode,
  hashInviteCode,
  inviteExpiresAt,
  linkStateOf,
  newInviteCode,
  newLinkRow,
  normalizeInviteCode,
  pullOrder,
  suggestedLinkRole,
  switchesFor,
  type LinkRow
} from "@/lib/driver-link";
import { linkKindText } from "@/lib/driver-link-roles";
import { BridgeTransportError, memoryTransport, supabaseTransport } from "@/server/bridge/transport";

const NOW = new Date("2026-11-21T12:00:00Z");

describe("invite codes", () => {
  it("are ten letters from an alphabet with no look-alikes, from the random source", () => {
    const code = newInviteCode();
    expect(code).toHaveLength(INVITE_LENGTH);
    expect([...code].every((c) => INVITE_ALPHABET.includes(c))).toBe(true);
    for (const c of "0O1IL") expect(INVITE_ALPHABET).not.toContain(c);
    let i = 0;
    expect(newInviteCode(() => i++ % INVITE_ALPHABET.length)).toBe("ABCDEFGHJK");
  });

  it("are shown with a dash, and typed back in any case, with or without it", () => {
    expect(formatInviteCode("ABCDEFGHJK")).toBe("ABCDE-FGHJK");
    expect(normalizeInviteCode(" abcde-fghjk ")).toBe("ABCDEFGHJK");
    expect(hashInviteCode("abcde fghjk")).toBe(hashInviteCode("ABCDE-FGHJK"));
  });

  it("are kept only as sha256 of the normalised code", () => {
    expect(hashInviteCode("ABCDE-FGHJK")).toBe(createHash("sha256").update("ABCDEFGHJK").digest("hex"));
    expect(hashInviteCode("ABCDE-FGHJK")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("use the same normalising rule as the bridge's SQL (phone project migration)", () => {
    const file = path.resolve(__dirname, "../../../../supabase/migrations/20261121000100_bridge_driver_links.sql");
    if (!fs.existsSync(file)) return; // the desk checked out on its own
    const sql = fs.readFileSync(file, "utf8");
    expect(sql).toContain("encode(sha256(convert_to(upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g')), 'UTF8')), 'hex')");
  });

  it("last a week", () => {
    expect(inviteExpiresAt(NOW).toISOString()).toBe("2026-11-28T12:00:00.000Z");
  });
});

describe("the tenant key and the row the desk writes", () => {
  it("is the workspace's own key once set, else one made from its id", () => {
    expect(deskOrgIdFor({ id: "ws1", bridgeOrgId: null })).toBe("desk_ws1");
    expect(deskOrgIdFor({ id: "ws1", bridgeOrgId: "org_abc" })).toBe("org_abc");
  });

  it("writes only the desk's columns, never the phone's", () => {
    const row = newLinkRow({ orgId: "desk_ws1", driverId: "d1", carrierName: "  Northline Freight ", role: "company", codeHash: "h", expiresAt: NOW });
    expect(Object.keys(row).sort()).toEqual(["carrier_name", "code_hash", "desk_driver_id", "driver_role", "expires_at", "forced_dispatch", "org_id", "relationship", "sponsored", "under_authority"]);
    expect(row).toMatchObject({ relationship: "employee", forced_dispatch: false, under_authority: false, sponsored: false });
    expect(row.carrier_name).toBe("Northline Freight");
    expect(newLinkRow({ orgId: "o", driverId: "d", carrierName: " ", role: "company", codeHash: "h", expiresAt: NOW }).carrier_name).toBe("Your carrier");
  });

  it("suggests a role from how the driver is paid", () => {
    expect(suggestedLinkRole("contractor")).toBe("owner_op_leased");
    expect(suggestedLinkRole("employee")).toBe("company");
    expect(suggestedLinkRole(null)).toBe("company");
  });
});

describe("what the pull does with a link row", () => {
  const row = (over: Partial<LinkRow> = {}): LinkRow => ({ id: "l1", org_id: "o", desk_driver_id: "d1", driver_role: "company", claimed_by: "user_phone_1", claimed_at: NOW.toISOString(), revoked_at: null, ended_by: null, ...over });
  const drivers = (phone: string | null = null) => new Map([["d1", { phoneUserId: phone }], ["d2", { phoneUserId: "user_phone_2" }]]);
  const nobody = () => null;

  it("links a claimed, live row to the driver", () => {
    expect(decideLink(row(), drivers(), nobody)).toEqual({ kind: "link", driverId: "d1", phoneUserId: "user_phone_1", claimedAt: NOW });
  });
  it("does nothing when the driver already has that phone", () => {
    expect(decideLink(row(), drivers("user_phone_1"), nobody)).toEqual({ kind: "ignore" });
  });
  it("unlinks an ended row only while the driver still holds that phone, and says who ended it", () => {
    expect(decideLink(row({ revoked_at: NOW.toISOString(), ended_by: "driver" }), drivers("user_phone_1"), nobody)).toMatchObject({ kind: "unlink", endedBy: "driver" });
    expect(decideLink(row({ revoked_at: NOW.toISOString() }), drivers("user_other"), nobody)).toEqual({ kind: "ignore" });
  });
  it("flags a phone another driver in the fleet holds, and never moves it", () => {
    expect(decideLink(row({ claimed_by: "user_phone_2" }), drivers(), (p) => (p === "user_phone_2" ? "d2" : null))).toMatchObject({ kind: "flag", driverId: "d1" });
  });
  it("ends a live claim for a driver taken out of service, whether or not they still hold that phone, and never links it (Drivers plan 1.2)", () => {
    const out = new Map([["d1", { phoneUserId: null, active: false }]]);
    expect(decideLink(row(), out, nobody)).toEqual({ kind: "end", driverId: "d1", phoneUserId: "user_phone_1", held: false });
    const held = new Map([["d1", { phoneUserId: "user_phone_1", active: false }]]);
    expect(decideLink(row(), held, nobody)).toEqual({ kind: "end", driverId: "d1", phoneUserId: "user_phone_1", held: true });
    // An ended row for them is the ordinary unlink.
    expect(decideLink(row({ revoked_at: NOW.toISOString() }), held, nobody)).toMatchObject({ kind: "unlink" });
  });
  it("ignores unclaimed rows, unknown drivers and a claimed_by that is not a plain id", () => {
    expect(decideLink(row({ claimed_by: null }), drivers(), nobody).kind).toBe("ignore");
    expect(decideLink(row({ desk_driver_id: "ghost" }), drivers(), nobody).kind).toBe("ignore");
    expect(decideLink(row({ claimed_by: "x&y=z" }), drivers(), nobody).kind).toBe("ignore");
  });
});

describe("what the driver's page says", () => {
  const later = new Date(NOW.getTime() + 3600_000);
  it("linked, waiting, ran out, or nothing", () => {
    expect(linkStateOf({ phoneUserId: "u", latest: null, now: NOW })).toEqual({ kind: "linked", since: null });
    expect(linkStateOf({ phoneUserId: null, latest: { expiresAt: later, claimedAt: null, revokedAt: null }, now: NOW })).toEqual({ kind: "pending", expiresAt: later });
    expect(linkStateOf({ phoneUserId: null, latest: { expiresAt: NOW, claimedAt: null, revokedAt: null }, now: NOW })).toEqual({ kind: "expired" });
    expect(linkStateOf({ phoneUserId: null, latest: { expiresAt: later, claimedAt: null, revokedAt: NOW }, now: NOW })).toEqual({ kind: "none" });
    expect(linkStateOf({ phoneUserId: null, latest: null, now: NOW })).toEqual({ kind: "none" });
  });
});

describe("the bridge table, in memory (claim rules as bridge.claim_driver_link)", () => {
  it("a code works once, for one phone, until it runs out or a new one replaces it", async () => {
    const t = memoryTransport();
    const h = hashInviteCode("ABCDEFGHJK");
    await t.insertLink(newLinkRow({ orgId: "o", driverId: "d1", carrierName: "C", role: "company", codeHash: h, expiresAt: inviteExpiresAt(NOW) }));
    expect(t.claim(h, "user_a", NOW)).toBe("ok");
    expect(t.claim(h, "user_a", NOW)).toBe("ok"); // a retried tap
    expect(t.claim(h, "user_b", NOW)).toBe("link_used");
    expect(await t.liveClaimedLinks("o", null, 10)).toHaveLength(1);

    const h2 = hashInviteCode("BBBBBBBBBB");
    await t.insertLink(newLinkRow({ orgId: "o", driverId: "d2", carrierName: "C", role: "company", codeHash: h2, expiresAt: inviteExpiresAt(NOW) }));
    await t.revokeUnclaimedLinks("o", "d2", NOW);
    expect(t.claim(h2, "user_c", NOW)).toBe("link_invalid");

    const h3 = hashInviteCode("CCCCCCCCCC");
    await t.insertLink(newLinkRow({ orgId: "o", driverId: "d3", carrierName: "C", role: "company", codeHash: h3, expiresAt: NOW }));
    expect(t.claim(h3, "user_d", NOW)).toBe("link_invalid");
  });

  it("ending a link from the desk withdraws it", async () => {
    const t = memoryTransport();
    const h = hashInviteCode("ABCDEFGHJK");
    await t.insertLink(newLinkRow({ orgId: "o", driverId: "d1", carrierName: "C", role: "company", codeHash: h, expiresAt: inviteExpiresAt(NOW) }));
    t.claim(h, "user_a", NOW);
    await t.endLink("o", "d1", NOW);
    expect(await t.liveClaimedLinks("o", null, 10)).toHaveLength(0);
    const [l] = await t.endedLinksFor("o", ["d1"], ["user_a"]);
    expect(l).toMatchObject({ revoked_at: NOW.toISOString(), ended_by: "desk" });
    // Only the drivers and phones asked about.
    expect(await t.endedLinksFor("o", ["d1"], ["user_b"])).toHaveLength(0);
    expect(await t.endedLinksFor("o", ["d2"], ["user_a"])).toHaveLength(0);
  });

  it("live links are read in id order, a page at a time, after the last id read", async () => {
    const t = memoryTransport();
    for (let k = 0; k < 5; k += 1) {
      const h = hashInviteCode(`PAGE${String(k).padStart(6, "0")}`);
      await t.insertLink(newLinkRow({ orgId: "o", driverId: `d${k}`, carrierName: "C", role: "owner_op_leased", codeHash: h, expiresAt: inviteExpiresAt(NOW) }));
      t.claim(h, `user_${k}`, NOW);
    }
    const first = await t.liveClaimedLinks("o", null, 2);
    const second = await t.liveClaimedLinks("o", first[1]!.id, 2);
    const third = await t.liveClaimedLinks("o", second[1]!.id, 2);
    expect([...first, ...second, ...third].map((l) => l.desk_driver_id).sort()).toEqual(["d0", "d1", "d2", "d3", "d4"]);
    expect(third).toHaveLength(1);
  });
});

describe("the real transport's link calls", () => {
  const cfg = { url: "https://x.supabase.co", key: "service-key-secret" };
  const ok = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));

  it("writes the link row on the bridge schema with the service key", async () => {
    const f = ok([{ id: "link-1" }]);
    const t = supabaseTransport(cfg, f as unknown as typeof fetch);
    expect(await t.insertLink({ org_id: "o" })).toEqual({ id: "link-1" });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://x.supabase.co/rest/v1/driver_links");
    expect((init.headers as Record<string, string>)["Content-Profile"]).toBe("bridge");
  });

  it("reads live claimed links by id, paged after the last id, with the columns the desk needs and never the hash", async () => {
    const f = ok([]);
    const t = supabaseTransport(cfg, f as unknown as typeof fetch);
    await t.liveClaimedLinks("desk_ws1", null, 50);
    await t.liveClaimedLinks("desk_ws1", "6f1c2b9e-0000-4000-8000-000000000001", 50);
    const [first] = f.mock.calls[0] as unknown as [string];
    const [next] = f.mock.calls[1] as unknown as [string];
    expect(first).toContain("org_id=eq.desk_ws1");
    expect(first).toContain("claimed_by=not.is.null");
    expect(first).toContain("revoked_at=is.null");
    expect(first).toContain("order=id.asc");
    expect(first).not.toContain("id=gt.");
    expect(first).not.toContain("code_hash");
    expect(next).toContain("id=gt.6f1c2b9e-0000-4000-8000-000000000001");
    expect(next).toContain("order=id.asc");
  });

  it("reads ended links only for the drivers and phones asked about, newest first, and asks nothing for none", async () => {
    const f = ok([]);
    const t = supabaseTransport(cfg, f as unknown as typeof fetch);
    expect(await t.endedLinksFor("o", [], ["user_a"])).toEqual([]);
    expect(f).not.toHaveBeenCalled();
    await t.endedLinksFor("o", ["d1", "d2"], ["user_a", "user_b"]);
    const [url] = f.mock.calls[0] as unknown as [string];
    expect(url).toContain("desk_driver_id=in.(d1,d2)");
    expect(url).toContain("claimed_by=in.(user_a,user_b)");
    expect(url).toContain("revoked_at=not.is.null");
    expect(url).toContain("order=updated_at.desc");
  });

  it("withdraws only unclaimed codes when a new one is made", async () => {
    const f = ok([]);
    const t = supabaseTransport(cfg, f as unknown as typeof fetch);
    await t.revokeUnclaimedLinks("o", "d1", NOW);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("claimed_by=is.null");
    expect(init.method).toBe("PATCH");
  });

  it("refuses an id that is not plain, and a failure never carries the key", async () => {
    const t = supabaseTransport(cfg, ok([]) as unknown as typeof fetch);
    await expect(t.liveClaimedLinks("o&x=y", null, 10)).rejects.toBeInstanceOf(BridgeTransportError);
    await expect(t.liveClaimedLinks("o", "x&order=y", 10)).rejects.toBeInstanceOf(BridgeTransportError);
    const down = supabaseTransport(cfg, (async () => new Response("boom service-key-secret", { status: 500 })) as unknown as typeof fetch);
    const e = await down.insertLink({}).catch((x: Error) => x);
    expect(String((e as Error).message)).not.toContain("service-key-secret");
  });
});

describe("who the driver is to the desk (two relationships, not three roles)", () => {
  it("offers an employee and a contractor, and sends them as the bridge's link roles", async () => {
    const { LINK_RELATIONSHIPS, relationshipOf, isLinkRole } = await import("@/lib/driver-link-roles");
    expect(LINK_RELATIONSHIPS.map((r) => r.value)).toEqual(["company", "owner_op_leased"]);
    for (const r of LINK_RELATIONSHIPS) expect(isLinkRole(r.value)).toBe(true);
    // An older code made as lease-purchase reads as an employee: the phone treats it as a company driver too.
    expect(relationshipOf("lease_purchase")).toBe("company");
    expect(relationshipOf("owner_op_leased")).toBe("owner_op_leased");
  });
});

describe("connection kinds (sync plan Step 3)", () => {
  const ALL = { forcedDispatch: true, underAuthority: true, sponsored: true };
  it("a contractor's code carries its switches; an employee's never does", () => {
    expect(newLinkRow({ orgId: "o", driverId: "d", carrierName: "C", role: "owner_op_leased", codeHash: "h", expiresAt: NOW, switches: ALL })).toMatchObject({ relationship: "contractor", forced_dispatch: true, under_authority: true, sponsored: true });
    expect(newLinkRow({ orgId: "o", driverId: "d", carrierName: "C", role: "company", codeHash: "h", expiresAt: NOW, switches: ALL })).toMatchObject({ relationship: "employee", forced_dispatch: false, under_authority: false, sponsored: false });
    expect(switchesFor("owner_op_leased", { forcedDispatch: "yes", underAuthority: 1, sponsored: true })).toEqual({ forcedDispatch: false, underAuthority: false, sponsored: true });
    expect(linkKindText("owner_op_leased", { forcedDispatch: true, underAuthority: false, sponsored: true })).toBe("Contractor we dispatch · forced dispatch · we pay for their app");
    expect(linkKindText("company", { forcedDispatch: true, underAuthority: true, sponsored: true })).toBe("Our employee");
  });

  it("a link the phone replaced with a newer code is unlinked before the new one is linked, whichever row came last", () => {
    const old = { id: "a", org_id: "o", desk_driver_id: "d1", driver_role: "company", claimed_by: "user_a", claimed_at: NOW.toISOString(), revoked_at: NOW.toISOString(), ended_by: "replaced" };
    const fresh = { ...old, id: "b", desk_driver_id: "d2", revoked_at: null, ended_by: null };
    expect(pullOrder([fresh, old]).map((r) => r.id)).toEqual(["a", "b"]);
    const drivers = new Map([["d1", { phoneUserId: "user_a" }], ["d2", { phoneUserId: null }]]);
    expect(decideLink(old, drivers, () => "d1")).toMatchObject({ kind: "unlink", endedBy: "replaced" });
  });

  it("the in-memory bridge keeps the phone's connection rules", async () => {
    const t = memoryTransport();
    let n = 0;
    const code = async (orgId: string, role: "company" | "owner_op_leased", switches = { forcedDispatch: false, underAuthority: false, sponsored: false }) => {
      const h = hashInviteCode(`CODE${String(++n).padStart(6, "0")}`);
      await t.insertLink(newLinkRow({ orgId, driverId: `d${n}`, carrierName: orgId, role, codeHash: h, expiresAt: inviteExpiresAt(NOW), switches }));
      return h;
    };
    // An owner-operator can work with several dispatchers; only one carrier's authority at a time.
    expect(t.claim(await code("disp_a", "owner_op_leased", { forcedDispatch: false, underAuthority: true, sponsored: false }), "u1", NOW)).toBe("ok");
    expect(t.claim(await code("disp_b", "owner_op_leased"), "u1", NOW)).toBe("ok");
    expect(t.claim(await code("disp_c", "owner_op_leased", { forcedDispatch: false, underAuthority: true, sponsored: false }), "u1", NOW)).toBe("under_other_authority");
    // An employee code (or a forced one) while other carriers are live is refused.
    expect(t.claim(await code("fleet_x", "company"), "u1", NOW)).toBe("already_linked");
    expect(t.claim(await code("disp_f", "owner_op_leased", { forcedDispatch: true, underAuthority: false, sponsored: false }), "u1", NOW)).toBe("already_linked");
    // A new code from a carrier already live replaces the old link quietly.
    expect(t.claim(await code("disp_b", "owner_op_leased"), "u1", NOW)).toBe("ok");
    const b = t.links.filter((l) => l.org_id === "disp_b" && l.claimed_by).sort((x, y) => (x.revoked_at ? 0 : 1) - (y.revoked_at ? 0 : 1));
    expect(b.map((l) => l.ended_by)).toEqual(["replaced", null]);
    // An employee works for one company: nothing else joins.
    expect(t.claim(await code("fleet_y", "company"), "u2", NOW)).toBe("ok");
    expect(t.claim(await code("disp_d", "owner_op_leased"), "u2", NOW)).toBe("already_employed");
    // Under forced dispatch: no other dispatcher.
    expect(t.claim(await code("lease_z", "owner_op_leased", { forcedDispatch: true, underAuthority: true, sponsored: false }), "u3", NOW)).toBe("ok");
    expect(t.claim(await code("disp_e", "owner_op_leased"), "u3", NOW)).toBe("forced_elsewhere");
  });
});
