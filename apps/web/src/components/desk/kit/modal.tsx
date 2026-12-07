"use client";

import React from "react";
import { createPortal } from "react-dom";
import { useDraft, type DraftControls } from "./use-draft";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A modal that closes on Esc, its own Close/Cancel button, or a click outside, keeps Tab inside, and hands focus back to whatever opened it. A click outside does NOT close it once
 * something in it has been typed or chosen: a stray click must not throw away a long form. Esc and the buttons still do, because those are meant.
 */
export function Modal({ open, onClose, eyebrow, title, children, footer, wide, xl }: { open: boolean; onClose: () => void; eyebrow?: string; title: string; children?: React.ReactNode; footer?: React.ReactNode; wide?: boolean; xl?: boolean }) {
  const panel = React.useRef<HTMLDivElement>(null);
  const opener = React.useRef<HTMLElement | null>(null);
  const id = React.useId();
  // The close handler is usually a new arrow function on every render. Held in a ref so typing in a form inside the dialog does not re-run the
  // effect below, which would hand focus back to the opener and then to the first field on every keystroke.
  const close = React.useRef(onClose);
  close.current = onClose;
  // Set by any typing or choosing inside the dialog; cleared each time it opens.
  const dirty = React.useRef(false);

  React.useEffect(() => {
    if (!open) return;
    dirty.current = false;
    opener.current = document.activeElement as HTMLElement | null;
    const first = panel.current?.querySelector<HTMLElement>("[data-autofocus]") ?? panel.current?.querySelector<HTMLElement>(FOCUSABLE);
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close.current();
        return;
      }
      if (e.key !== "Tab" || !panel.current) return;
      const els = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (els.length === 0) return;
      const a = els[0]!;
      const z = els[els.length - 1]!;
      if (e.shiftKey && document.activeElement === a) {
        e.preventDefault();
        z.focus();
      } else if (!e.shiftKey && document.activeElement === z) {
        e.preventDefault();
        a.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      opener.current?.focus();
    };
  }, [open]);

  if (!open) return null;
  // Portalled to the body so a table cell or a drawer around the trigger cannot style it (alignment, clipping, stacking).
  return createPortal(
    <div className="k-scrim" onMouseDown={(e) => e.target === e.currentTarget && !dirty.current && onClose()}>
      <div className={`k-modal${wide ? " wide" : ""}${xl ? " xl" : ""}`} ref={panel} role="dialog" aria-modal="true" aria-labelledby={id} onInput={() => (dirty.current = true)} onChange={() => (dirty.current = true)}>
        <header>
          {eyebrow ? <div className="eyebrow">{eyebrow}</div> : null}
          <h2 id={id}>{title}</h2>
        </header>
        <div className="body">{children}</div>
        {footer ? <footer>{footer}</footer> : null}
      </div>
    </div>,
    document.body
  );
}

/**
 * Confirm a consequential action. With `askReason`, the person gives a reason that is handed to onConfirm (and recorded by the caller). With `draftKey` too, the typed reason survives leaving
 * or refreshing (useDraft, the desk's rule for typed fields) and is let go only when onConfirm resolves true (the action went through); without it, the reason starts empty each time.
 * `draftRef` hands the kept reason's controls to a caller that learns the outcome some other way (ConfirmForm, whose action answers by redirecting).
 */
export function ConfirmDialog({ open, onClose, onConfirm, title, eyebrow, confirmLabel = "Confirm", destructive, askReason, draftKey, draftRef, confirmDisabled, children }: { open: boolean; onClose: () => void; onConfirm: (reason: string) => void | Promise<boolean | void>; title: string; eyebrow?: string; confirmLabel?: string; destructive?: boolean; askReason?: boolean; draftKey?: string; draftRef?: React.MutableRefObject<DraftControls | null>; /** Holds the confirm button until something in the body is done (a box ticked). */ confirmDisabled?: boolean; children?: React.ReactNode }) {
  const [plain, setPlain] = React.useState("");
  const [kept, setKept, draft] = useDraft(draftKey ?? "confirm-dialog:unkept", "");
  React.useEffect(() => {
    if (draftRef) draftRef.current = draftKey ? draft : null;
  });
  const reason = draftKey ? kept : plain;
  const setReason = draftKey ? setKept : setPlain;
  React.useEffect(() => {
    if (open && !draftKey) setPlain("");
  }, [open, draftKey]);
  const confirm = () => {
    const out = onConfirm(reason.trim());
    if (draftKey && out && typeof (out as Promise<boolean | void>).then === "function") void (out as Promise<boolean | void>).then((ok) => (ok === true ? draft.saved() : undefined));
  };
  const blocked = (askReason === true && reason.trim().length < 3) || confirmDisabled === true;
  return (
    <Modal
      open={open}
      onClose={onClose}
      eyebrow={eyebrow}
      title={title}
      footer={
        <>
          <button type="button" className="tl-btn" onClick={onClose}>Cancel</button>
          <button type="button" className={`tl-btn ${destructive ? "danger" : "primary"}`} disabled={blocked} onClick={confirm}>
            {confirmLabel}
          </button>
        </>
      }>
      {children}
      {askReason ? (
        <label className="tl-field u-mt12">
          Reason (recorded in the audit trail)
          <textarea data-autofocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder="A few words" />
        </label>
      ) : null}
    </Modal>
  );
}
