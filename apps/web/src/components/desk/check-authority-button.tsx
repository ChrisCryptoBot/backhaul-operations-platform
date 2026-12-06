"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { checkCustomerAuthorityAction } from "@/app/(desk)/actions";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";

/** "Check authority" on a customer's record: FMCSA is read again on the server for the record's MC, the reading is kept with today's date, and the page shows it. */
export function CheckAuthorityButton({ id }: { id: string }) {
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = React.useState(false);
  return (
    <button
      type="button"
      className="tl-btn"
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={async () => {
        setBusy(true);
        const got = await tried(() => checkCustomerAuthorityAction(id));
        setBusy(false);
        if (!got.ok) return toast({ text: got.message, tone: "bad" });
        if (!got.value.ok) return toast({ text: got.value.error, tone: "bad" });
        toast({ text: `FMCSA: ${got.value.label}.`, tone: got.value.state === "broker" ? "ok" : "bad" });
        router.refresh();
      }}>
      {busy ? "Checking with FMCSA…" : "Check authority"}
    </button>
  );
}
