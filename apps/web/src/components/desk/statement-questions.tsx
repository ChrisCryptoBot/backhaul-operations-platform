"use client";

import React from "react";
import { answerStatementQuestionAction } from "@/app/(desk)/actions";
import { usd } from "@/lib/desk-format";
import { Modal } from "./kit/modal";
import { tried as attempt } from "./kit/tried";
import { DraftNote, useDraft } from "./kit/use-draft";

/**
 * Settlements plan Phase 6: answer a driver's question about a line of their statement. What they asked, the line it is about, and the answer, kept while it is typed (useDraft) until it is
 * sent. The driver reads the answer in the Wallet on the next bridge run. Never holds the payout.
 */
export function AnswerQuestion({ id, driverName, statementNumber, lineLabel, lineCents, note, label = "Answer" }: { id: string; driverName: string; statementNumber: string; lineLabel: string; lineCents: number | null; note: string; label?: string }) {
  const [open, setOpen] = React.useState(false);
  const [answer, setAnswer, draft] = useDraft(`question-answer:${id}`, "");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  async function send() {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const got = await attempt(() => answerStatementQuestionAction(id, answer));
      if (!got.ok) return setError(got.message);
      if (!got.value.ok) return setError(got.value.error);
      draft.saved();
      setOpen(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className="tl-btn sm" onClick={() => { setError(null); setOpen(true); }}>
        {label}
      </button>
      <Modal
        open={open}
        onClose={() => !busy && setOpen(false)}
        eyebrow={`${statementNumber} · ${driverName}`}
        title="Answer the driver"
        footer={
          <>
            {error ? <span className="tl-note warn st-foot-err" role="alert">{error}</span> : null}
            <button type="button" className="tl-btn" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="submit" form={`answer-${id}`} className="tl-btn primary" disabled={busy} aria-busy={busy || undefined}>
              {busy ? "Sending…" : "Send the answer"}
            </button>
          </>
        }>
        <form
          id={`answer-${id}`}
          className="dlg-form"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}>
          <dl className="st-question">
            <dt>The line</dt>
            <dd>
              {lineLabel}
              {lineCents != null ? <b className="num"> {usd(lineCents / 100, 2)}</b> : null}
            </dd>
            <dt>{driverName} asked</dt>
            <dd>{note}</dd>
          </dl>
          <label className="tl-field">
            Your answer
            <textarea value={answer} onChange={(e) => setAnswer(e.target.value)} rows={4} maxLength={1000} placeholder="What the line is, and what happens next if anything changes." />
          </label>
          <p className="tl-note">The driver reads this in their Wallet. It is kept on the statement&apos;s history with your name. Answering does not change the statement or hold its payout.</p>
          <DraftNote draft={draft} what="this answer" />
        </form>
      </Modal>
    </>
  );
}
