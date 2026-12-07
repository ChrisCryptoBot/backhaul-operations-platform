"use client";

import React from "react";
import { ConfirmDialog } from "./modal";
import type { DraftControls } from "./use-draft";
import { useSubmitOutcome } from "./use-submit-outcome";

/**
 * A button that asks "are you sure?" (optionally for a reason) and only then submits a server action.
 * The reason travels in a field called `reason`, next to the hidden `fields`.
 *
 * With `draftKey`, the typed reason is kept through a refresh or leaving (useDraft) until the action is known to have worked. The action answers by sending the person back with `?note=`
 * or `?error=` (useSubmitOutcome): a note lets the reason go, an error keeps it. When it worked the button usually goes away with the change it made (an invoice taken back has no "Take it
 * back"), so this form is gone before it can read the note: going away while the answer is awaited is read as worked too. (An error that sends the person to another page is then read
 * the same way: the reason is let go there, which is the rarer and smaller loss.)
 */
export function ConfirmForm({
  action,
  fields,
  label,
  title,
  eyebrow,
  confirmLabel,
  destructive,
  askReason,
  draftKey,
  ariaLabel,
  children
}: {
  action: (formData: FormData) => void | Promise<void>;
  fields: Record<string, string>;
  label: string;
  title: string;
  eyebrow?: string;
  confirmLabel: string;
  destructive?: boolean;
  askReason?: boolean;
  /** Keep the typed reason under this name until the action has worked. */
  draftKey?: string;
  /** What the button does and to which row, for a screen reader, where the label alone does not say ("Undo payment" on a list of invoices). */
  ariaLabel?: string;
  children?: React.ReactNode;
}) {
  const [open, setOpen] = React.useState(false);
  const form = React.useRef<HTMLFormElement>(null);
  const reason = React.useRef<HTMLInputElement>(null);
  const draft = React.useRef<DraftControls | null>(null);
  const awaiting = React.useRef(false);
  const sent = useSubmitOutcome();
  React.useEffect(
    () => () => {
      if (awaiting.current) draft.current?.saved();
    },
    []
  );
  // While the action runs the button is shut: a second press (or a double click on the confirmation) cannot send the same change twice.
  const [pending, start] = React.useTransition();
  return (
    <>
      <button type="button" className={`tl-btn sm${destructive ? " danger" : ""}`} disabled={pending} aria-busy={pending || undefined} aria-label={ariaLabel} onClick={() => setOpen(true)}>
        {label}
      </button>
      <form ref={form} hidden onSubmit={(e) => e.preventDefault()}>
        {Object.entries(fields).map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
        <input ref={reason} type="hidden" name="reason" defaultValue="" />
      </form>
      <ConfirmDialog
        open={open}
        onClose={() => setOpen(false)}
        title={title}
        eyebrow={eyebrow}
        confirmLabel={confirmLabel}
        destructive={destructive}
        askReason={askReason}
        draftKey={draftKey}
        draftRef={draft}
        onConfirm={(text) => {
          if (reason.current) reason.current.value = text;
          setOpen(false);
          if (!form.current || pending) return;
          const data = new FormData(form.current);
          if (draftKey) {
            awaiting.current = true;
            sent(
              () => {
                awaiting.current = false;
                draft.current?.saved();
              },
              () => {
                awaiting.current = false;
              }
            );
          }
          start(async () => {
            await action(data);
          });
        }}>
        {children}
      </ConfirmDialog>
    </>
  );
}
