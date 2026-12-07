"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { calculateIftaAction, syncFuelCardsAction, syncIftaMileageAction } from "@/app/(desk)/actions";
import { tried } from "./kit/tried";
import { useToast } from "./kit/toast";

/** A button that asks the server, says what it did, and says in words why it could not. */
function useAsk() {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  const [error, setError] = React.useState("");
  const ask = (call: () => Promise<{ ok: true; text: string } | { ok: false; error: string }>) =>
    start(async () => {
      const got = await tried(call);
      if (!got.ok) return setError(got.message);
      if (!got.value.ok) return setError(got.value.error);
      setError("");
      toast({ text: got.value.text, tone: "ok" });
      router.refresh();
    });
  return { pending, error, ask };
}

const Note = ({ error }: { error: string }) =>
  error ? (
    <p className="tl-note warn" role="alert" style={{ margin: "6px 0 0" }}>
      {error}
    </p>
  ) : null;

/** Reads the last days of card purchases for every truck that has a card. */
/** Why it cannot be pressed is in its title; the page says it in a line under its head, so the head keeps its one height. */
export function FuelSyncButton({ days, reason }: { days: number; reason: string | null }) {
  const { pending, error, ask } = useAsk();
  return (
    <span className="rb">
      <button
        type="button"
        className="tl-btn"
        disabled={pending || !!reason}
        title={reason ?? undefined}
        onClick={() =>
          ask(async () => {
            const out = await syncFuelCardsAction(days);
            const trucks = `${out.ok ? out.trucks : 0} ${out.ok && out.trucks === 1 ? "truck" : "trucks"}${out.ok && out.only ? ` (${out.only} only)` : ""}`;
            const onFile = out.ok && out.onFile > 0 ? ` ${out.onFile} already imported from a file, left out.` : "";
            const moved = out.ok && out.moved > 0 ? ` ${out.moved} kept ${out.moved === 1 ? "purchase" : "purchases"} moved on (named in the audit log).` : "";
            // A shared card account's purchases for a unit no truck on it is named are left out and named (Fuel review 3.2); an account not reached is listed in Partner Issues.
            const units = out.ok && out.unmatched.purchases > 0 ? ` ${out.unmatched.purchases} for ${out.unmatched.units.length === 1 ? "a unit" : "units"} not on the desk left out (${out.unmatched.units.slice(0, 3).join(", ")}${out.unmatched.units.length > 3 ? "…" : ""}): name the truck as the card company does.` : "";
            const missed = out.ok && out.unreached.length > 0 ? ` Not reached: ${out.unreached.slice(0, 2).join(", ")}${out.unreached.length > 2 ? ` and ${out.unreached.length - 2} more` : ""} (see Partner issues).` : "";
            return out.ok ? { ok: true, text: (out.fresh > 0 ? `${out.fresh} new ${out.fresh === 1 ? "purchase" : "purchases"} read from ${trucks}.` : `Nothing new for ${trucks}.`) + onFile + moved + units + missed } : { ok: false, error: out.error };
          })
        }>
        {pending ? "Reading…" : "Read card purchases"}
      </button>
      <Note error={error} />
    </span>
  );
}

/** Works out a quarter's miles by state from the quarter's delivered loads, and keeps the answer. */
/** Read the quarter's miles by state from the ELD (money plan Wave 5 step 5a). The return screen that uses them is step 7; until then the page says what each truck counts. */
export function IftaEldMilesButton({ quarter, reason, again }: { quarter: string; reason: string | null; again: boolean }) {
  const { pending, error, ask } = useAsk();
  return (
    <span className="ifta-eld-btn">
      <button
        type="button"
        className="tl-btn"
        disabled={pending || !!reason}
        title={reason ?? undefined}
        onClick={() =>
          ask(async () => {
            const out = await syncIftaMileageAction(quarter);
            if (!out.ok) return { ok: false, error: out.error };
            const parts = [
              `${quarter}: ${Number(out.miles).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} ELD miles in ${out.states} ${out.states === 1 ? "state" : "states"} for ${out.trucks} ${out.trucks === 1 ? "truck" : "trucks"}`,
              out.notAnswered > 0 ? `${out.notAnswered} with no ELD miles` : null,
              Number(out.canadaMiles) > 0 ? `${out.canadaMiles} miles in Canada kept and held: this quarter is filed outside the desk` : null
            ].filter(Boolean);
            return { ok: true, text: `${parts.join("; ")}.` };
          })
        }>
        {pending ? "Reading…" : again ? "Read ELD miles again" : "Read ELD miles"}
      </button>
      {reason ? <span className="tl-sub">{reason}</span> : null}
      <Note error={error} />
    </span>
  );
}

export function IftaCalcButton({ quarter, reason, again }: { quarter: string; reason: string | null; again: boolean }) {
  const { pending, error, ask } = useAsk();
  return (
    <span className="ifta-eld-btn">
      <button
        type="button"
        className="tl-btn"
        disabled={pending || !!reason}
        title={reason ?? undefined}
        onClick={() =>
          ask(async () => {
            const out = await calculateIftaAction(quarter);
            if (!out.ok) return { ok: false, error: out.error };
            const parts = [
              out.trucks > 0 ? `${quarter}: ${Number(out.miles).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} routed miles in ${out.states} ${out.states === 1 ? "state" : "states"} for ${out.trucks} ${out.trucks === 1 ? "truck" : "trucks"}` : `${quarter}: no truck to route`,
              out.eldTrucks > 0 ? `${out.eldTrucks} left to ELD or imported miles` : null,
              out.unrouted > 0 ? `${out.unrouted} ${out.unrouted === 1 ? "leg" : "legs"} not routed` : null,
              out.noStart > 0 ? `${out.noStart} with no home base to start from` : null
            ].filter(Boolean);
            return { ok: true, text: `${parts.join("; ")}.` };
          })
        }>
        {pending ? "Routing…" : again ? "Route again" : "Route the other trucks"}
      </button>
      {reason ? <span className="tl-sub">{reason}</span> : null}
      <Note error={error} />
    </span>
  );
}
