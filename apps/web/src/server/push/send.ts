import webpush from "web-push";
import { isPushAddress, type PushAddress, type PushKeys, type PushMessage } from "@/lib/push";
import type { Fetch } from "@/server/notify/types";

/**
 * One pop-up to one browser, through the push service it came with. The message is sealed for that browser (web-push does the sealing and the signing), so the push service in the middle carries
 * it without being able to read it. Called with our own fetch, so it is timed, follows no redirect, and a test sends nothing.
 *
 * "gone": the push service says that browser no longer takes them (404 or 410), so the device is to be taken off.
 */
export type PushSent = "sent" | "gone" | "failed";
export const PUSH_TIMEOUT_MS = 4_000;

export async function sendPush(to: PushAddress, message: PushMessage, keys: PushKeys, fetchFn: Fetch = fetch): Promise<PushSent> {
  // Checked when it was kept, and again here: what is in the database is not trusted to name a machine to call.
  if (!isPushAddress(to.endpoint)) return "gone";
  try {
    const req = webpush.generateRequestDetails({ endpoint: to.endpoint, keys: { p256dh: to.p256dh, auth: to.auth } }, JSON.stringify(message), {
      vapidDetails: keys,
      // How long the push service holds it for a browser that is not running: an urgent one is worth hearing when the computer comes back, a pop-up is not.
      TTL: message.urgent ? 3_600 : 600,
      urgency: message.urgent ? "high" : "normal",
      contentEncoding: "aes128gcm"
    });
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => k.toLowerCase() !== "content-length").map(([k, v]) => [k, String(v)]));
    const res = await fetchFn(req.endpoint, { method: "POST", headers, body: new Uint8Array(req.body), redirect: "error", signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) });
    if (res.status === 404 || res.status === 410) return "gone";
    return res.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}
