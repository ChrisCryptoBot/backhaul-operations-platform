import React from "react";
import { checkedWords, SHORT_AUTHORITY, type StoredAuthority } from "@/lib/stored-authority";

/**
 * A customer's kept FMCSA reading as a chip and its date: the warning tone when it is over 30 days old, inactive, or no one has the MC (Chris, Customers Q2). `short` is the list
 * cell's form. No reading shows "Not checked" (dim), so a blank never reads as clear.
 */
export function StoredAuthorityChip({ a, zone, short }: { a: StoredAuthority | null; zone?: string; short?: boolean }) {
  if (!a) return <span className="dim">Not checked</span>;
  const tone = a.warn ? "warn" : a.state === "broker" ? "ok" : "info";
  const title = `FMCSA: ${a.label}${a.name ? ` (${a.name})` : ""}, ${checkedWords(a, zone)}`;
  if (short) {
    return (
      <span className={`tl-chip ${tone}`} title={title}>
        {SHORT_AUTHORITY[a.state]}
        {a.old ? " · old" : ""}
      </span>
    );
  }
  return (
    <span className="rc-authority" title={title}>
      <span className={`tl-chip ${tone}`}>{a.label}</span>
      <span className="tl-sub">
        {a.name ? `${a.name} · ` : ""}
        {checkedWords(a, zone)} · Source: FMCSA
      </span>
    </span>
  );
}
