"use client";

import React from "react";
import { followLoadAction } from "@/app/(desk)/actions";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";

/** Follow a load: what happens on it shows on screen, even what would only have waited in the bell (Alerts review Phase 3). */
export function FollowButton({ loadId, loadNumber, following }: { loadId: string; loadNumber: string | null; following: boolean }) {
  const toast = useToast();
  const [on, setOn] = React.useState(following);
  const [busy, setBusy] = React.useState(false);
  const what = loadNumber ?? "this load";
  const press = async () => {
    setBusy(true);
    const next = !on;
    const got = await tried(() => followLoadAction(loadId, next));
    setBusy(false);
    if (!got.ok) return toast({ text: got.message, tone: "bad" });
    if (!got.value.ok) return toast({ text: got.value.error, tone: "bad" });
    setOn(next);
    toast({ text: next ? `Following ${what}. What happens on it shows on screen.` : `You are not following ${what} any more.`, tone: "ok" });
  };
  return (
    <button type="button" className="tl-btn sm" aria-pressed={on} disabled={busy} title={on ? `Stop following ${what}` : `What happens on ${what} shows on screen`} onClick={() => void press()}>
      {on ? "Following" : "Follow"}
    </button>
  );
}
