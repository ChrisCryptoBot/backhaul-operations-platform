"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { customerMergeOptionsAction, mergeCustomerAction } from "@/app/(desk)/actions";
import { Modal } from "./kit/modal";
import { useToast } from "./kit/toast";
import { tried } from "./kit/tried";
import { useDraft } from "./kit/use-draft";

/**
 * "Merge into…" on a customer's record (Admin only): this record's loads move to the one picked and this record is removed. The list of records is read when the dialog
 * opens, not sent with the page. Two different MCs are likely two companies: the server says so, and the merge needs a tick to go on.
 */
export function MergeCustomer({ id, name, loads, credit }: { id: string; name: string; loads: number; /** This record's credit terms in words (3.3): the merge keeps the target's. */ credit?: string }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [options, setOptions] = React.useState<Array<{ id: string; name: string; mcNumber: string | null; credit?: string }> | null>(null);
  const [pick, setPick, draft] = useDraft<{ target: string }>(`customer-merge:${id}`, { target: "" });
  const [clash, setClash] = React.useState<string | null>(null);
  const [sure, setSure] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    setClash(null);
    setSure(false);
    setMessage(null);
    let live = true;
    void tried(() => customerMergeOptionsAction(id)).then((got) => {
      if (!live) return;
      if (got.ok) setOptions(got.value);
      else setMessage(got.message);
    });
    return () => {
      live = false;
    };
  }, [open, id]);

  const target = options?.find((o) => o.id === pick.target) ?? null;

  async function merge() {
    if (!target) return setMessage("Pick the customer to merge into.");
    setBusy(true);
    const got = await tried(() => mergeCustomerAction(id, target.id, clash != null && sure));
    setBusy(false);
    if (!got.ok) return setMessage(got.message);
    const out = got.value;
    if (!out.ok) {
      setMessage(out.error);
      if (out.mcClash) setClash(out.error);
      return;
    }
    draft.saved();
    toast({ text: `${name} merged into ${target.name}: ${out.moved} ${out.moved === 1 ? "load" : "loads"} moved.`, tone: "ok" });
    setOpen(false);
    router.push(`/customers/${out.id}`);
  }

  return (
    <>
      <button type="button" className="tl-btn" onClick={() => setOpen(true)}>
        Merge into…
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        eyebrow="Customer"
        title={`Merge ${name} into another customer`}
        footer={
          <>
            <button type="button" className="tl-btn" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="button" className="tl-btn primary" disabled={busy || !target || (clash != null && !sure)} aria-busy={busy || undefined} onClick={() => void merge()}>
              {busy ? "Merging…" : "Merge"}
            </button>
          </>
        }>
        <p className="tl-sub">
          {`${name}'s ${loads} ${loads === 1 ? "load" : "loads"} move to the customer you pick, with its name, and ${name} is removed. What the other record lacks (MC, contacts, terms, notes) is taken from ${name}. Invoices keep the name they were billed under.`}
        </p>
        <label className="tl-field">
          Merge into
          <select value={pick.target} disabled={options == null} onChange={(e) => {
              // A tick or a warning was about the customer picked before: another target asks again (an MC clash ticked for one is never sent for the next).
              setPick({ target: e.target.value });
              setClash(null);
              setSure(false);
              setMessage(null);
            }}>
            <option value="">{options == null ? "Loading customers…" : "Pick a customer"}</option>
            {(options ?? []).map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
                {o.mcNumber ? ` · MC ${o.mcNumber}` : ""}
              </option>
            ))}
          </select>
        </label>
        {target && credit != null && target.credit != null && target.credit !== credit ? (
          <p className="tl-note">
            Credit terms differ: {name} has {credit}; {target.name} has {target.credit}. {target.name}&apos;s are kept. Its invoices and any credit kept for {name} move with the loads.
          </p>
        ) : null}
        {clash ? (
          <label className="dlg-check">
            <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} />
            They are the same company: merge anyway.
          </label>
        ) : null}
        {message && !clash ? <p className="tl-note warn">{message}</p> : null}
        {clash ? <p className="tl-note warn">{clash}</p> : null}
      </Modal>
    </>
  );
}
