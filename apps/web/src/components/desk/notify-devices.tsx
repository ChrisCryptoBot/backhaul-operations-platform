"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { addPushDeviceAction, removePushDeviceAction, testPushDeviceAction } from "@/app/(desk)/actions";
import { dayYear } from "@/lib/desk-format";
import type { DeviceLine } from "@/server/tl/push-devices";
import { Card } from "./ui";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";

/** Where it is on, and the server's own key; no key is not set up. */
export type ClosedDesk = { publicKey: string | null; devices: DeviceLine[] };

type State = "no" | "blocked" | "can";
const browserCan = (): State => (!window.isSecureContext || !("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window) ? "no" : Notification.permission === "denied" ? "blocked" : "can");

/** This browser's own address for it: the one it has, or a new one when it has none or it was made for other keys. */
async function address(publicKey: string): Promise<PushSubscriptionJSON> {
  await navigator.serviceWorker.register("/sw.js");
  const { pushManager } = await navigator.serviceWorker.ready;
  const had = await pushManager.getSubscription();
  if (had) {
    const made = had.options.applicationServerKey;
    const key = made ? btoa(String.fromCharCode(...new Uint8Array(made))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : "";
    if (key === publicKey) return had.toJSON();
    await had.unsubscribe();
  }
  return (await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })).toJSON();
}

/** Pop-ups with the desk closed (Alerts review Phase 7): the browsers a person has it on for. */
export function ClosedDeskCard({ closed, wanted }: { closed: ClosedDesk; wanted: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [state, setState] = React.useState<State | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  React.useEffect(() => setState(browserCan()), []);
  const here = closed.devices.some((d) => d.here);

  const run = async (what: string, call: () => Promise<{ ok: true } | { ok: false; error: string }>, done: string) => {
    setBusy(what);
    const got = await tried(call);
    setBusy(null);
    const why = !got.ok ? got.message : !got.value.ok ? got.value.error : null;
    toast(why ? { text: why, tone: "bad" } : { text: done, tone: "ok" });
    router.refresh();
  };
  const turnOn = async (publicKey: string) => {
    // Asked inside the click: a browser shows no question otherwise.
    const said = await Notification.requestPermission();
    setState(browserCan());
    if (said !== "granted") return toast({ text: said === "denied" ? "This browser is blocking notifications. Allow them for this site in the browser's own settings." : "Not turned on: the browser's question was closed.", tone: "bad" });
    setBusy("add");
    let mine: PushSubscriptionJSON;
    try {
      mine = await address(publicKey);
    } catch {
      setBusy(null);
      return toast({ text: "This browser would not turn it on. A private window cannot, and some browsers have it switched off.", tone: "bad" });
    }
    await run("add", () => addPushDeviceAction({ endpoint: mine.endpoint, keys: { p256dh: mine.keys?.p256dh, auth: mine.keys?.auth } }), "On for this browser.");
  };
  const remove = async (d: DeviceLine) => {
    await run(d.id, () => removePushDeviceAction(d.id), `Off for ${d.here ? "this browser" : d.name}.`);
    if (!d.here) return;
    try {
      await (await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription())?.unsubscribe();
    } catch {
      /* the desk sends it nothing any more either way */
    }
  };

  return (
    <Card title="With the desk closed" className="tl-card">
      {closed.devices.length > 0 ? (
        <div className="nt-set">
          {closed.devices.map((d) => (
            <div key={d.id}>
              <span>
                {d.name}
                {d.here ? ", this browser" : ""}
                <span className="tl-sub"> · {d.stuck ? "the last one did not get there" : `on since ${dayYear(new Date(d.addedAt))}`}</span>
              </span>
              <span className="nt-line">
                {closed.publicKey ? (
                  <button type="button" className="tl-btn sm" disabled={busy != null} onClick={() => void run(d.id, () => testPushDeviceAction(d.id), `Sent to ${d.here ? "this browser" : d.name}. Nothing showing? The computer's own settings may have the browser's notifications off.`)}>
                    Send it a test
                  </button>
                ) : null}
                <button type="button" className="tl-btn sm" disabled={busy != null} onClick={() => void remove(d)}>
                  Remove
                </button>
              </span>
            </div>
          ))}
        </div>
      ) : null}
      {closed.publicKey && !here && state === "can" ? (
        <div className="nt-line nt-gap">
          <button type="button" className="tl-btn" disabled={busy != null} onClick={() => void turnOn(closed.publicKey!)}>
            {busy === "add" ? "Turning on…" : "Turn on for this browser"}
          </button>
        </div>
      ) : null}
      <p className="tl-sub nt-hint">
        {closed.publicKey == null
          ? "Not set up on the desk's server yet."
          : state === "blocked"
            ? "This browser is blocking notifications. Allow them for this site in the browser's own settings."
            : state === "no"
              ? "This browser cannot do it."
              : !wanted && closed.devices.length > 0
                ? "Nothing is sent: “With the desk closed” is off for both pop-ups and urgent ones, above."
                : "The browser has to be running, with no desk open in it: one that is fully quit hears nothing. They name the load and the driver, never money or a customer. Signing out turns it off for that browser."}
      </p>
    </Card>
  );
}
