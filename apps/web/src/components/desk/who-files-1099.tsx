"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { setWhoFiles1099Action } from "@/app/(desk)/actions";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";
import { useDraft } from "./kit/use-draft";

/**
 * Who files the 1099 for contractor pay sent through payroll (Payroll plan Phase 3, Q3). By default it follows the connection: a connected payroll company files
 * the 1099s for what it pays (as Gusto does). An admin can say otherwise. Pay the carrier sent directly is always the carrier's to file.
 */
export type WhoFilesChoice = "auto" | "provider" | "self";

export function WhoFiles1099({ current, connected, canEdit }: { current: WhoFilesChoice; connected: string | null; canEdit: boolean }) {
  const router = useRouter();
  const toast = useToast();
  const [choice, setChoice, kept] = useDraft<WhoFilesChoice>("who-files-1099", current);
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const auto = connected ? `Follow the connection (${connected} connected: it files)` : "Follow the connection (none connected: you file)";

  if (!canEdit) return null;
  return (
    <form
      className="tl-form-row f1099-who"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setMessage(null);
        const got = await tried(() => setWhoFiles1099Action(choice));
        setBusy(false);
        if (!got.ok) return setMessage(got.message);
        if (!got.value.ok) return setMessage(got.value.error);
        kept.saved();
        toast({ text: got.value.changed ? "Who files is saved." : "Nothing had changed.", tone: "ok" });
        router.refresh();
      }}>
      <label className="tl-field">
        Who files 1099s for pay sent through payroll
        <select value={choice} onChange={(e) => setChoice(e.target.value as WhoFilesChoice)} disabled={busy}>
          <option value="auto">{auto}</option>
          <option value="provider">The payroll company files</option>
          <option value="self">We file everything ourselves</option>
        </select>
      </label>
      <button type="submit" className="tl-btn sm" disabled={busy || choice === current}>
        {busy ? "Saving…" : "Save"}
      </button>
      {message ? (
        <span className="tl-note warn" role="alert">
          {message}
        </span>
      ) : null}
    </form>
  );
}
