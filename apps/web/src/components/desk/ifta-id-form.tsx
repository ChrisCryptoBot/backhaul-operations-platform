"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { saveIftaIdAction } from "@/app/(desk)/actions";
import { IFTA_BASE_OPTIONS, IFTA_LICENSE_MAX, toIftaIdValues, validateIftaId, type IftaIdValues } from "@/lib/ifta-id";
import { useToast } from "./kit/toast";
import { DraftNote, useDraft } from "./kit/use-draft";

/** The carrier's IFTA license number and base jurisdiction (IFTA review Q5), printed on every row of the Return CSV when set. Both optional; kept while typed (useDraft). */
export function IftaIdForm({ stored }: { stored: IftaIdValues }) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = React.useTransition();
  const [values, setValues, draft] = useDraft<IftaIdValues>("ifta-id", stored);
  const [serverErrors, setServerErrors] = React.useState<Partial<Record<keyof IftaIdValues, string>>>({});
  const check = React.useMemo(() => validateIftaId(values), [values]);
  const shown = { ...serverErrors, ...(check.ok ? {} : check.errors) };
  // Compared as saved (upper case, spaces tidied): "tx 12" typed is what "TX 12" stored already says.
  const now = validateIftaId(stored);
  const unchanged = check.ok && now.ok && check.value.licenseNumber === now.value.licenseNumber && check.value.baseJurisdiction === now.value.baseJurisdiction;

  return (
    <>
      <DraftNote draft={draft} what="the IFTA license details" />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!check.ok) return;
          setServerErrors({});
          // What the server keeps (upper case, spaces tidied), shown in the form once saved, so leaving does not keep the typed spelling as a draft.
          const asSaved = toIftaIdValues(check.value);
          start(async () => {
            const out = await saveIftaIdAction(values);
            if (out.ok) {
              setValues(asSaved);
              draft.saved();
              toast({ text: out.changed ? "IFTA license details saved." : "Nothing changed.", tone: "ok" });
              router.refresh();
            } else setServerErrors(out.errors);
          });
        }}>
        <div className="th-grid">
          <div className="th-field">
            <label htmlFor="ifta-license">IFTA license number</label>
            <input id="ifta-license" value={values.licenseNumber} maxLength={IFTA_LICENSE_MAX + 10} autoComplete="off" aria-invalid={shown.licenseNumber ? true : undefined} onChange={(e) => setValues((v) => ({ ...v, licenseNumber: e.target.value }))} />
            <span className="th-hint">As printed on the license.</span>
            {shown.licenseNumber ? (
              <span className="th-err" role="alert">
                {shown.licenseNumber}
              </span>
            ) : null}
          </div>
          <div className="th-field">
            <label htmlFor="ifta-base">Base jurisdiction</label>
            <select id="ifta-base" value={values.baseJurisdiction} aria-invalid={shown.baseJurisdiction ? true : undefined} onChange={(e) => setValues((v) => ({ ...v, baseJurisdiction: e.target.value }))}>
              <option value="">Not set</option>
              {IFTA_BASE_OPTIONS.map((o) => (
                <option key={o.code} value={o.code}>
                  {o.code} · {o.name}
                </option>
              ))}
            </select>
            <span className="th-hint">Where the license was issued and the return is filed.</span>
            {shown.baseJurisdiction ? (
              <span className="th-err" role="alert">
                {shown.baseJurisdiction}
              </span>
            ) : null}
          </div>
        </div>
        <div className="th-actions">
          <button type="submit" className="tl-btn primary" disabled={pending || !check.ok || unchanged} aria-busy={pending || undefined}>
            {pending ? "Saving…" : "Save IFTA details"}
          </button>
          {unchanged ? <span className="tl-sub">Saved.</span> : null}
        </div>
      </form>
    </>
  );
}
