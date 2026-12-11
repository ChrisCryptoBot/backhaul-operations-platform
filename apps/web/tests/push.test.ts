import { createECDH, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import webpush from "web-push";
import { describe, expect, test, vi } from "vitest";
import { readReach, type NoticeLine } from "@/lib/notify-prefs";
import { PUSH_TEST, deviceName, isPushAddress, pushKeys, pushMessages, readPushAddress, type PushMessage } from "@/lib/push";
import { sendPush } from "@/server/push/send";

/** Pop-ups with the desk closed (Alerts review Phase 7): the pure rules, and the one call out. Nothing here leaves the machine. */
const made = webpush.generateVAPIDKeys();
const ENV = { PUSH_VAPID_PUBLIC_KEY: made.publicKey, PUSH_VAPID_PRIVATE_KEY: made.privateKey, PUSH_VAPID_SUBJECT: "mailto:desk@example.test" };
const browserKeys = () => {
  const e = createECDH("prime256v1");
  e.generateKeys();
  return { p256dh: e.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
};
const CHROME = "https://fcm.googleapis.com/fcm/send/abc:def";

describe("off until the server has its keys", () => {
  test("all three, and read right", () => {
    expect(pushKeys(ENV)).toEqual({ publicKey: made.publicKey, privateKey: made.privateKey, subject: "mailto:desk@example.test" });
    expect(pushKeys({ ...ENV, PUSH_VAPID_SUBJECT: "https://desk.example.test" })).not.toBeNull();
    expect(pushKeys({})).toBeNull();
    for (const k of Object.keys(ENV) as Array<keyof typeof ENV>) expect(pushKeys({ ...ENV, [k]: " " }), k).toBeNull();
    expect(pushKeys({ ...ENV, PUSH_VAPID_PUBLIC_KEY: made.privateKey })).toBeNull();
    expect(pushKeys({ ...ENV, PUSH_VAPID_PRIVATE_KEY: made.publicKey })).toBeNull();
    expect(pushKeys({ ...ENV, PUSH_VAPID_SUBJECT: "desk@example.test" })).toBeNull();
  });
});

describe("a browser's address", () => {
  test("the push services browsers use, and no other machine", () => {
    for (const u of [CHROME, "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-by3p.notify.windows.com/w/?token=x", "https://web.push.apple.com/x"]) expect(isPushAddress(u), u).toBe(true);
    for (const u of [
      "http://fcm.googleapis.com/x",
      "https://fcm.googleapis.com:8443/x",
      "https://user:pw@fcm.googleapis.com/x",
      "https://fcm.googleapis.com.evil.example/x",
      "https://evil.example/fcm.googleapis.com",
      "https://a.b.push.services.mozilla.com.evil.example/",
      "https://127.0.0.1/x",
      "https://169.254.169.254/latest/meta-data",
      "https://localhost/x",
      "file:///etc/passwd",
      "not an address",
      `${CHROME}${"x".repeat(1_000)}`,
      null,
      7
    ])
      expect(isPushAddress(u), String(u)).toBe(false);
  });

  test("with the two keys it seals with", () => {
    const keys = browserKeys();
    expect(readPushAddress({ endpoint: CHROME, keys })).toEqual({ endpoint: CHROME, ...keys });
    expect(readPushAddress({ endpoint: CHROME, keys: { ...keys, auth: keys.p256dh } })).toBeNull();
    expect(readPushAddress({ endpoint: CHROME, keys: { p256dh: "short", auth: keys.auth } })).toBeNull();
    expect(readPushAddress({ endpoint: CHROME })).toBeNull();
    expect(readPushAddress({ endpoint: "https://evil.example/", keys })).toBeNull();
    expect(readPushAddress(null)).toBeNull();
  });

  test("named so a person knows which it is", () => {
    expect(deviceName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36")).toBe("Chrome on Windows");
    expect(deviceName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0")).toBe("Edge on Windows");
    expect(deviceName("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15")).toBe("Safari on Mac");
    expect(deviceName("Mozilla/5.0 (Windows NT 10.0; rv:130.0) Gecko/20100101 Firefox/130.0")).toBe("Firefox on Windows");
    expect(deviceName(null)).toBe("A browser");
  });
});

describe("what is sent", () => {
  const l = (o: Partial<NoticeLine>): NoticeLine => ({ ids: ["a"], kind: "late", level: "popup", what: "L-1: late to pickup", detail: "$4,200 for Acme Foods", by: "Dana", href: "/loads/1", at: 1, read: false, cleared: false, taken: null, canTake: true, ...o });

  test("only what happened: never the detail, which the desk alone shows", () => {
    const [m] = pushMessages([l({})]);
    expect(m).toEqual({ title: "L-1: late to pickup", href: "/loads/1", urgent: false, ids: ["a"] });
    expect(JSON.stringify(m)).not.toMatch(/\$|Acme|Dana/);
  });

  test("urgent first, three at most, and one line for the rest", () => {
    const got = pushMessages([l({ at: 5, ids: ["p1"] }), l({ at: 4, ids: ["p2"] }), l({ at: 3, ids: ["p3", "p4"] }), l({ at: 2, ids: ["u1"], level: "urgent" }), l({ at: 1, ids: ["p5"] })]);
    expect(got.map((m) => m.ids[0] ?? m.title)).toEqual(["u1", "p1", "p2", "3 more on the desk"]);
    expect(got.map((m) => m.urgent)).toEqual([true, false, false, false]);
    expect(got[3]!.href).toBe("/notifications");
    expect(pushMessages([])).toEqual([]);
  });

  test("how it reaches a person: urgent ones unless they say otherwise, and an old saved choice still reads", () => {
    expect(readReach(null)).toMatchObject({ popup: { closed: false }, urgent: { closed: true } });
    expect(readReach({ popup: { sound: true, computer: false }, urgent: { sound: true, computer: true, email: false } })).toEqual({ popup: { sound: true, computer: false, email: false, closed: false }, urgent: { sound: true, computer: true, email: false, closed: true } });
    expect(readReach({ popup: { closed: true, email: true }, urgent: { closed: false } })).toMatchObject({ popup: { closed: true, email: false }, urgent: { closed: false } });
  });
});

describe("sending one", () => {
  const to = { endpoint: CHROME, ...browserKeys() };
  const keys = pushKeys(ENV)!;
  const urgent: PushMessage = { title: "L-1: a driver said no", href: "/loads/1", urgent: true, ids: ["a"] };
  const answers = (status: number) => vi.fn(async (_u: RequestInfo | URL, _i?: RequestInit) => new Response("", { status }));

  test("sealed, signed, timed, and no redirect followed", async () => {
    const f = answers(201);
    expect(await sendPush(to, urgent, keys, f as unknown as typeof fetch)).toBe("sent");
    const [url, init] = f.mock.calls[0]!;
    const h = new Headers(init!.headers);
    expect(String(url)).toBe(CHROME);
    expect(init!.redirect).toBe("error");
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    expect([h.get("urgency"), h.get("ttl"), h.get("content-encoding")]).toEqual(["high", "3600", "aes128gcm"]);
    expect(h.get("authorization")).toMatch(/^vapid t=/);
    // Nothing of it can be read on the way.
    expect(Buffer.from(init!.body as Uint8Array).toString("latin1")).not.toContain("driver said no");
    await sendPush(to, PUSH_TEST, keys, f as unknown as typeof fetch);
    expect(new Headers(f.mock.calls[1]![1]!.headers).get("ttl")).toBe("600");
  });

  test("404 and 410 mean the browser is gone; anything else is a miss; a machine that is not a push service is never called", async () => {
    for (const [status, want] of [[404, "gone"], [410, "gone"], [429, "failed"], [500, "failed"], [403, "failed"]] as const) expect(await sendPush(to, urgent, keys, answers(status) as unknown as typeof fetch), String(status)).toBe(want);
    const throws = vi.fn(async () => {
      throw new Error("timed out");
    });
    expect(await sendPush(to, urgent, keys, throws as unknown as typeof fetch)).toBe("failed");
    const f = answers(201);
    expect(await sendPush({ ...to, endpoint: "https://127.0.0.1/x" }, urgent, keys, f as unknown as typeof fetch)).toBe("gone");
    expect(f).not.toHaveBeenCalled();
  });
});

/** public/sw.js run for real, with a browser made of the few things it touches. */
describe("what the browser does with it (public/sw.js)", () => {
  type Handler = (e: unknown) => void;
  const load = (windows: Array<{ answers: boolean; visibilityState?: string }> = []) => {
    const on: Record<string, Handler> = {};
    const shown: Array<{ title: string; options: { body: string; tag: string; requireInteraction: boolean; data: { href: string; ids: string[] } } }> = [];
    const opened: string[] = [];
    const fetched: string[] = [];
    const told: unknown[] = [];
    const self = {
      location: { origin: "https://desk.example" },
      addEventListener: (k: string, h: Handler) => void (on[k] = h),
      skipWaiting: () => undefined,
      registration: { showNotification: async (title: string, options: (typeof shown)[number]["options"]) => void shown.push({ title, options }) },
      clients: {
        claim: async () => undefined,
        openWindow: async (u: string) => void opened.push(u),
        matchAll: async () =>
          windows.map((w) => {
            const c = {
              visibilityState: w.visibilityState ?? "hidden",
              focus: async () => c,
              postMessage: (m: unknown, ports: MessagePort[]) => {
                told.push(m);
                if (w.answers) ports[0]!.postMessage(true);
              }
            };
            return c;
          })
      }
    };
    const src = readFileSync(path.join(__dirname, "..", "public", "sw.js"), "utf8");
    new Function("self", "fetch", src)(self, async (u: string) => void fetched.push(u));
    const fire = async (kind: string, e: object) => {
      let work: Promise<unknown> = Promise.resolve();
      on[kind]!({ ...e, waitUntil: (p: Promise<unknown>) => void (work = p) });
      await work;
    };
    const push = (m: unknown) => fire("push", { data: { json: () => (typeof m === "string" ? JSON.parse(m) : m) } });
    const click = (data: unknown) => fire("notificationclick", { notification: { close: () => undefined, data } });
    return { push, click, shown, opened, fetched, told, on };
  };

  test("shows it: an urgent one stays, and it goes by the name the open desk gives it", async () => {
    const b = load();
    await b.push({ title: "L-1: a driver said no", href: "/loads/1", urgent: true, ids: ["n1"] });
    expect(b.shown).toEqual([{ title: "L-1: a driver said no", options: { body: "TrueLane Dispatch", tag: "n1", renotify: true, requireInteraction: true, data: { href: "/loads/1", ids: ["n1"] } } }]);
  });

  test("something it cannot read still shows something; a place off the desk is never opened", async () => {
    const b = load();
    await b.push("not json{");
    await b.push({ title: "x", href: "https://evil.example/", ids: [] });
    await b.push({ title: "x", href: "//evil.example/", ids: [] });
    await b.push({ title: "x", href: "javascript:alert(1)", ids: [] });
    expect(b.shown[0]!.title).toBe("Something new on the desk");
    expect(b.shown.map((s) => s.options.data.href)).toEqual(Array(4).fill("/notifications"));
  });

  test("clicked with no desk open: opens the load, and reads it", async () => {
    const b = load();
    await b.click({ href: "/loads/1", ids: ["n1"] });
    expect([b.opened, b.fetched]).toEqual([["/loads/1"], ["/notifications/read"]]);
  });

  test("clicked with a desk open: that desk goes, the one being looked at first; one that does not answer is passed over", async () => {
    const b = load([{ answers: true }, { answers: true, visibilityState: "visible" }]);
    await b.click({ href: "/loads/1", ids: ["n1"] });
    expect([b.told.length, b.opened]).toEqual([1, []]);
    const asleep = load([{ answers: false }]);
    await asleep.click({ href: "/loads/1", ids: ["n1"] });
    expect(asleep.opened).toEqual(["/loads/1"]);
  });

  test("it stays out of the desk's own requests", () => {
    expect(Object.keys(load().on).sort()).toEqual(["activate", "install", "notificationclick", "push"]);
  });
});
