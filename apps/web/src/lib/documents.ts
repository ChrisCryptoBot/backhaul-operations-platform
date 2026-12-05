/** The kinds of document kept on a load, and what each is called. Pure, so a screen and the server say the same words (src/server/tl/documents.ts keeps them). */
export const DOC_KINDS = ["rate_con", "pod", "bol", "instructions", "lumper", "receipt", "osd_photo", "other"] as const;
export type DocKind = (typeof DOC_KINDS)[number];
export const DOC_LABEL: Record<DocKind, string> = {
  rate_con: "Rate confirmation",
  pod: "Proof of delivery",
  bol: "Bill of lading",
  instructions: "Delivery instructions",
  lumper: "Lumper receipt",
  receipt: "Receipt",
  osd_photo: "OS&D photo",
  other: "Other"
};
export const isDocKind = (v: unknown): v is DocKind => typeof v === "string" && (DOC_KINDS as readonly string[]).includes(v);

/**
 * What a driver's phone is sent (sync plan Step 4, Chris 2026-11-22). These always go to the load's driver; "other" only when the dispatcher ticks it; a rate confirmation, a money
 * receipt and a proof of delivery never do. The phone project's table holds the same list (20261122000400_bridge_load_documents.sql).
 */
export const AUTO_TO_DRIVER = ["bol", "instructions", "lumper"] as const;
export const CHOSEN_TO_DRIVER = "other" as const;
export const goesToDriver = (d: { kind: string; toDriver: boolean }): boolean => (AUTO_TO_DRIVER as readonly string[]).includes(d.kind) || (d.kind === CHOSEN_TO_DRIVER && d.toDriver);

/**
 * The delivery papers a load keeps once it is delivered, billed or paid out (loads review 2026-12-05, L7; Chris: for everyone, admin included). A bill of lading is a record kept
 * a year (49 CFR 379, App. A I.1(a)); the rest are what the invoice and the driver's pay rest on. A wrong file is answered with a newer copy, and both stay.
 */
export const KEPT_PAPERS = ["pod", "bol", "rate_con", "lumper"] as const satisfies readonly DocKind[];
export const isKeptPaper = (kind: string): boolean => (KEPT_PAPERS as readonly string[]).includes(kind);

/** Why this load's delivery papers can no longer be removed, or null while they still can. */
export function papersKeptReason(l: { status: string; paymentStatus: string | null; onStatement: boolean }): string | null {
  const why = l.onStatement ? "is on a driver statement" : l.paymentStatus ? "has been invoiced" : l.status === "completed" ? "has been delivered" : null;
  return why ? `This load ${why}, so its proof of delivery, bill of lading, rate confirmation and lumper receipt are kept. Add a newer copy instead; both stay on the load.` : null;
}
