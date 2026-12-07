"use client";

import { useRouter } from "next/navigation";
import React from "react";
import { clearMilesImportAction, commitMilesImportAction, previewMilesImportAction } from "@/app/(desk)/actions";
import { MILES_FIELDS, MILES_FIELD_OF, milesImportTemplate, type MilesFieldKey, type MilesMap } from "@/lib/ifta-mileage-csv";
import { problemsCsv } from "@/lib/import-csv";
import type { MilesImportPreview } from "@/server/partners/ifta-mileage-import";
import { ConfirmDialog } from "./kit/modal";
import { useToast } from "./kit/toast";

/**
 * A quarter's miles by state from a file (IFTA review M1): the IFTA report an ELD exports, or the fleet's own trip sheets. Choose the file, confirm which column is which, check every row,
 * import. A file with any row the desk cannot use is refused whole (a return from part of a file would leave miles out). A file replaces the imported miles of the trucks it names; "Clear
 * imported miles" takes all of the quarter's away. Both are refused on a filed quarter. The desk checks the file again when it imports.
 */
const PROBLEM_PAGE = 25;
const n = (v: number) => v.toLocaleString("en-US");
const mi = (s: string) => Number(s).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const trucksWord = (k: number) => `${n(k)} ${k === 1 ? "truck" : "trucks"}`;

function save(name: string, csv: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

type Ok = Extract<MilesImportPreview, { ok: true }>;

export function IftaMilesImportPanel({ quarter, filed, imported }: { quarter: string; filed: boolean; imported: number }) {
  const router = useRouter();
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [file, setFile] = React.useState<{ name: string; text: string } | null>(null);
  const [preview, setPreview] = React.useState<Ok | null>(null);
  const [map, setMap] = React.useState<MilesMap | null>(null);
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState<"reading" | "importing" | "clearing" | null>(null);
  const [page, setPage] = React.useState(1);
  const [sure, setSure] = React.useState(false);
  const input = React.useRef<HTMLInputElement>(null);
  const seq = React.useRef(0);

  const reset = () => {
    seq.current++;
    setFile(null);
    setPreview(null);
    setMap(null);
    setError("");
    setPage(1);
    setBusy(null);
    if (input.current) input.current.value = "";
  };
  const check = React.useCallback(
    async (text: string, m: MilesMap | null) => {
      const mine = ++seq.current;
      setBusy("reading");
      try {
        const out = await previewMilesImportAction(text, m, quarter);
        if (mine !== seq.current) return;
        if (out.ok) {
          setPreview(out);
          setMap(out.map);
          setError("");
          setPage(1);
        } else {
          setPreview(null);
          setError(out.error);
        }
      } catch {
        if (mine === seq.current) setError("The desk could not read that file.");
      } finally {
        if (mine === seq.current) setBusy(null);
      }
    },
    [quarter]
  );

  const choose = async (f: File | undefined) => {
    if (!f) return;
    setError("");
    setPreview(null);
    setMap(null);
    try {
      const text = await f.text();
      setFile({ name: f.name, text });
      await check(text, null);
    } catch {
      setError("The desk could not read that file.");
    }
  };

  const setColumn = (key: MilesFieldKey, at: number | null) => {
    if (!file || !map) return;
    const next: MilesMap = { ...map, [key]: at };
    if (at != null) for (const f of MILES_FIELDS) if (f.key !== key && next[f.key] === at) next[f.key] = null;
    setMap(next);
    void check(file.text, next);
  };

  const importNow = async () => {
    if (!file || !map) return;
    setBusy("importing");
    try {
      const out = await commitMilesImportAction(file.text, map, quarter, file.name);
      if (out.ok) {
        toast({ text: `${quarter}: ${n(out.created)} ${out.created === 1 ? "row" : "rows"} of miles imported for ${trucksWord(out.trucks)}${out.replaced > 0 ? `, replacing ${n(out.replaced)} imported before` : ""}.`, tone: "ok" });
        reset();
        setOpen(false);
        router.refresh();
      } else {
        setError(out.error);
        setBusy(null);
      }
    } catch {
      setError("The import did not finish. Nothing was added; try again.");
      setBusy(null);
    }
  };

  const clearNow = async (): Promise<boolean> => {
    setBusy("clearing");
    try {
      const out = await clearMilesImportAction(quarter);
      toast({ text: out.ok ? (out.removed > 0 ? `${quarter}: ${n(out.removed)} imported ${out.removed === 1 ? "row" : "rows"} of miles cleared.` : "There were no imported miles to clear.") : out.error, tone: out.ok ? "ok" : "bad" });
      if (!out.ok) return false;
      setSure(false);
      router.refresh();
      return true;
    } catch {
      toast({ text: "Clearing did not finish. Nothing was removed; try again.", tone: "bad" });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const filedWhy = `${quarter} is filed: reopen the return to change its miles.`;
  const pages = preview ? Math.max(1, Math.ceil(preview.problems.length / PROBLEM_PAGE)) : 1;
  const shown = preview ? preview.problems.slice((page - 1) * PROBLEM_PAGE, page * PROBLEM_PAGE) : [];
  const unmatched = preview ? preview.missing.length > 0 : true;
  const s = preview?.summary;
  const eldTrucks = preview?.trucks.filter((t) => t.eld) ?? [];
  const replacing = preview?.trucks.filter((t) => t.replacing > 0) ?? [];

  return (
    <div className="ifta-import">
      <div className="ifta-actions">
        <span className="ifta-eld-btn">
          <button type="button" className="tl-btn" disabled={filed} title={filed ? filedWhy : undefined} aria-expanded={open} onClick={() => (open ? (reset(), setOpen(false)) : setOpen(true))}>
            {open ? "Close the miles import" : "Import miles"}
          </button>
          <span className="tl-sub">{filed ? filedWhy : "A miles-by-state file: your ELD's IFTA report or your own trip sheets."}</span>
        </span>
        {imported > 0 ? (
          <span className="ifta-eld-btn">
            <button type="button" className="tl-btn ghost" disabled={filed || busy != null} title={filed ? filedWhy : undefined} onClick={() => setSure(true)}>
              {busy === "clearing" ? "Clearing…" : "Clear imported miles"}
            </button>
            <span className="tl-sub">{`${trucksWord(imported)} counted from a file.`}</span>
          </span>
        ) : null}
      </div>

      {open && !filed ? (
        <div className="ifta-import-body" aria-label={`Import miles for ${quarter}`} role="region">
          <h3 className="ifta-section">1. Choose the file</h3>
          <p className="tl-sub fimp-lead">
            A CSV with a header row and one row per truck and jurisdiction: the truck (or its VIN), the state or province and the miles driven there in {quarter}. A trip date or a month is optional; a row
            with neither is the quarter&apos;s total. Every row must be usable or nothing is imported. Loaded and empty miles are not read: imported miles are not split.
          </p>
          <div className="tl-form-row">
            <button type="button" className="tl-btn" onClick={() => save("ifta-miles-template.csv", milesImportTemplate())}>
              Download the template
            </button>
            <label className="tl-btn primary fimp-file">
              {file ? "Choose another file" : "Choose a CSV file"}
              <input ref={input} type="file" accept=".csv,text/csv" onChange={(e) => void choose(e.target.files?.[0])} />
            </label>
            {file ? <span className="tl-sub">{file.name}</span> : null}
          </div>
          {busy === "reading" ? (
            <p className="tl-note" role="status">
              Reading the file…
            </p>
          ) : null}
          {error ? (
            <p className="tl-note warn" role="alert">
              {error}
            </p>
          ) : null}

          {preview && map ? (
            <>
              <h3 className="ifta-section">2. Match the columns</h3>
              <p className="tl-sub fimp-lead">
                Each field reads one column of your file. Leave the optional ones on &quot;not in the file&quot; when the file does not have them.
                {preview.missing.length > 0 ? <b className="neg"> Still needed: {preview.missing.map((m) => m.label).join(", ")}.</b> : null}
              </p>
              <table className="tl-table" aria-label="Column match">
                <thead>
                  <tr>
                    <th scope="col">The desk&apos;s field</th>
                    <th scope="col">Your column</th>
                    <th scope="col">What the first row says</th>
                  </tr>
                </thead>
                <tbody>
                  {MILES_FIELDS.map((f) => {
                    const at = map[f.key];
                    const needed = f.required || ((f.key === "truck" || f.key === "vin") && map.truck == null && map.vin == null);
                    return (
                      <tr key={f.key}>
                        <td>
                          <b>{f.label}</b>
                          {f.required ? <span className="dim"> required</span> : f.key === "truck" || f.key === "vin" ? <span className="dim"> this or {f.key === "truck" ? "the VIN" : "the truck"}</span> : null}
                          {MILES_FIELD_OF[f.key].hint ? <span className="sub">{MILES_FIELD_OF[f.key].hint}</span> : null}
                        </td>
                        <td>
                          <label className="db-sr-only" htmlFor={`im-${f.key}`}>{`Column for ${f.label}`}</label>
                          <select id={`im-${f.key}`} value={at == null ? "" : String(at)} onChange={(e) => setColumn(f.key, e.target.value === "" ? null : Number(e.target.value))} aria-invalid={needed && at == null ? true : undefined}>
                            <option value="">{f.required ? "Choose a column" : "not in the file"}</option>
                            {preview.fileHeader.map((h, i) => (
                              <option key={i} value={i}>
                                {h.trim() === "" ? `Column ${i + 1}` : h}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="dim">{at == null ? "" : (preview.firstRow[at] ?? "")}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>

              <h3 className="ifta-section">3. Check it</h3>
              <div aria-live="polite">
                {unmatched ? (
                  <p className="tl-sub">Match the required columns above and the rows are checked here.</p>
                ) : (
                  <>
                    <p className="fimp-count">
                      <b>{n(preview.total)}</b> {preview.total === 1 ? "row" : "rows"} read · <b>{n(preview.total - preview.problemCount)}</b> with miles · <b>{n(preview.skipped)}</b> total or blank {preview.skipped === 1 ? "line" : "lines"} skipped ·{" "}
                      <b className={preview.problemCount > 0 ? "neg" : undefined}>{n(preview.problemCount)}</b> cannot be used
                    </p>
                    {preview.blocked ? (
                      <p className="tl-note warn" role="alert">
                        {preview.blocked}
                      </p>
                    ) : null}
                    {s && preview.problemCount === 0 && preview.sample.length > 0 ? (
                      <>
                        <p className="tl-sub">
                          {mi(s.miles)} miles in {n(s.jurisdictions)} {s.jurisdictions === 1 ? "jurisdiction" : "jurisdictions"} for {trucksWord(s.trucks)}.
                          {s.undated > 0 ? ` ${n(s.undated)} ${s.undated === 1 ? "row is a quarter total" : "rows are quarter totals"} with no trip dates.` : ""}
                          {Number(s.canadaMiles) > 0 ? ` ${mi(s.canadaMiles)} miles in Canada: kept and held off the return, which is then filed outside the desk.` : ""}
                        </p>
                        {replacing.length > 0 ? (
                          <p className="tl-note">
                            Replaces the miles imported before for {replacing.map((t) => `${t.name} (${n(t.replacing)} ${t.replacing === 1 ? "row" : "rows"})`).join(", ")}.
                          </p>
                        ) : null}
                        {eldTrucks.length > 0 ? (
                          <p className="tl-note warn">
                            The ELD already reported {eldTrucks.map((t) => t.name).join(", ")}: {eldTrucks.length === 1 ? "its" : "their"} ELD miles keep counting, and this file&apos;s are kept aside.
                          </p>
                        ) : null}
                        {preview.repeats.length > 0 ? (
                          <p className="tl-note warn">
                            {preview.repeats.length === 1 ? "Line" : "Lines"} {preview.repeats.join(", ")} repeat an earlier row exactly. Both are imported and both count; take the repeat out of the file if it is one.
                          </p>
                        ) : null}
                        <div className="dt-wrap fimp-wrap">
                          <table className="dt" aria-label="The first rows, as they will land">
                            <thead>
                              <tr>
                                <th scope="col">Line</th>
                                <th scope="col">Truck</th>
                                <th scope="col">Jurisdiction</th>
                                <th scope="col">When</th>
                                <th scope="col">Odometers</th>
                                <th scope="col" className="num">Miles</th>
                              </tr>
                            </thead>
                            <tbody>
                              {preview.sample.map((r) => (
                                <tr key={r.line}>
                                  <td className="num">{r.line}</td>
                                  <td>{r.truck}</td>
                                  <td>{r.jurisdiction}</td>
                                  <td>{r.when ?? <span className="dim">Quarter total</span>}</td>
                                  <td>{r.odometers ?? <span className="dim">Not in the file</span>}</td>
                                  <td className="num">{mi(r.miles)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </>
                    ) : null}
                    {preview.problemCount > 0 ? (
                      <>
                        <div className="dt-wrap fimp-wrap fimp-gap">
                          <table className="dt" aria-label="Rows that cannot be used">
                            <thead>
                              <tr>
                                <th scope="col">Line</th>
                                <th scope="col">What is wrong</th>
                                <th scope="col">The row</th>
                              </tr>
                            </thead>
                            <tbody>
                              {shown.map((p) => (
                                <tr key={p.line}>
                                  <td className="num">{p.line}</td>
                                  <td className="fimp-why">
                                    {p.errors.map((e) => (
                                      <div key={e}>{e}</div>
                                    ))}
                                  </td>
                                  <td className="dim">{p.cells.filter((c) => c.trim() !== "").slice(0, 4).join(" · ")}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        <nav className="pager" aria-label="Rows that cannot be used, pages">
                          {page > 1 ? (
                            <button type="button" className="tl-btn sm" onClick={() => setPage(page - 1)}>
                              Previous
                            </button>
                          ) : null}
                          <span>
                            {(page - 1) * PROBLEM_PAGE + 1}–{Math.min(page * PROBLEM_PAGE, preview.problems.length)} of {n(preview.problems.length)}
                            {preview.problemCount > preview.problems.length ? ` shown (${n(preview.problemCount)} in all)` : ""}
                          </span>
                          {page < pages ? (
                            <button type="button" className="tl-btn sm" onClick={() => setPage(page + 1)}>
                              Next
                            </button>
                          ) : null}
                        </nav>
                      </>
                    ) : null}
                  </>
                )}
              </div>

              <h3 className="ifta-section">4. Import</h3>
              <p className="tl-sub fimp-lead">
                The trucks in the file count these miles on the {quarter} return, unless the ELD reported them. Routing leaves them alone. One entry in the audit log records it.
              </p>
              <div className="tl-form-row">
                <button type="button" className="tl-btn primary" disabled={unmatched || preview.blocked != null || preview.sample.length === 0 || busy != null} aria-busy={busy === "importing" || undefined} onClick={() => void importNow()}>
                  {busy === "importing" ? "Importing…" : s && preview.blocked == null ? `Import ${mi(s.miles)} miles for ${trucksWord(s.trucks)}` : "Import"}
                </button>
                {preview.problemCount > 0 ? (
                  <button type="button" className="tl-btn" onClick={() => save("ifta-miles-problems.csv", problemsCsv(preview.fileHeader, preview.problems))}>
                    Download the rows to fix
                  </button>
                ) : null}
                <button type="button" className="tl-btn" onClick={reset}>
                  Start over
                </button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      <ConfirmDialog
        open={sure}
        onClose={() => setSure(false)}
        onConfirm={() => clearNow()}
        eyebrow={`IFTA ${quarter}`}
        title="Clear the imported miles?"
        confirmLabel={`Clear miles for ${trucksWord(imported)}`}
        destructive
        confirmDisabled={busy != null}>
        <p>
          Every row of miles imported from a file for {quarter} is deleted ({trucksWord(imported)}). Those trucks then count routed miles, if they have any, until a file is imported again. The audit log
          keeps what was cleared.
        </p>
      </ConfirmDialog>
    </div>
  );
}
