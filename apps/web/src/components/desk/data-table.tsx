import Link from "next/link";
import React from "react";
import { FoldToggle } from "./fold-toggle";
import { RowClicks } from "./row-clicks";

/**
 * The desk's table. Server-rendered: banded column groups over a sticky header, sticky leading columns with a shadow seam,
 * tabular right-aligned figures, one row-state variable (zebra, hover, selected, flagged) and a link in the first cell as the single tab stop per row.
 * A row with an `href` opens it (row-clicks.tsx); search and sorting are added by <DataTableTools> pointing at the same id.
 */
export type Column = {
  key: string;
  label: React.ReactNode;
  /** "num" right-aligns figures (tabular); "ctr" centres. */
  align?: "num" | "ctr";
  /** Pixel width. Required on sticky columns: it sets the left offset of the next one. */
  width?: number;
  /** Pinned to the left while the rest scrolls. Sticky columns must be the first columns. */
  sticky?: boolean;
  /** Band label above this column. Consecutive columns with the same group share one band. */
  group?: string;
  /** Marks a band in the accent colour (for example the money band). */
  accentBand?: boolean;
  /** The header becomes a button that sorts the rows (ascending, descending, then back to the page's own order). A "num" column sorts by the number in its text. */
  sortable?: boolean;
  /** The widest the column may grow, in pixels: past it the words end in an ellipsis (say the whole of it in a title). For names and lanes, so one long one does not push the money off the screen. */
  max?: number;
  /** 1 always shows. 2 folds away at 1024 (under 960px of room), and its fact belongs on the first cell's second line then (`fold-2`). 3 folds away (display:none, see terminal.css) when the table's room is short, so a board fits its screen without a sideways scroll; "Show all columns" under the table brings it back (fold-toggle.tsx). Default 1. */
  priority?: 1 | 2 | 3;
};

export type Row = {
  id: string;
  /** Click anywhere on the row to go here. */
  href?: string;
  /** "bad" puts a dot at the start of the row's first cell (a load below its cost, an overdue invoice): terminal.css. Never a tint or a coloured edge; the cell that says why carries the kicker. */
  flag?: "bad";
  selected?: boolean;
  /** Text matched by the search box. */
  search?: string;
  /** What a sortable column sorts by when its text is not the right key (a date shown as "Oct 24", a figure shown with words). Null sorts last. */
  sort?: Record<string, string | number | null>;
  cells: Record<string, React.ReactNode>;
};

/**
 * Server sorting: a list read a page at a time cannot sort in the browser (it would sort only the page), so its sortable headers are links that ask for the
 * order. `sortHref` says where a column's header goes, and which way that column is sorted now.
 */
export type SortHref = (key: string) => { href: string; dir: "asc" | "desc" | "none" };

export function DataTable({ id, columns, rows, empty, label, sortHref, foldNote = true, prose = false }: { id: string; columns: Column[]; rows: Row[]; empty?: React.ReactNode; label: string; sortHref?: SortHref; /** False when every folded column's fact is already on the row another way: nothing to bring back. */ foldNote?: boolean; /** A table of sentences: cells wrap, rows are as tall as they need. */ prose?: boolean }) {
  // Left offsets of the sticky columns, from their widths.
  const left: Record<string, number> = {};
  let acc = 0;
  let lastSticky: string | null = null;
  for (const c of columns) {
    if (!c.sticky) continue;
    left[c.key] = acc;
    acc += c.width ?? 120;
    lastSticky = c.key;
  }

  // Bands: runs of consecutive columns that share a group label.
  const bands: Array<{ label: string; span: number; accent?: boolean; pr?: number }> = [];
  for (const c of columns) {
    const g = c.group ?? "";
    const prev = bands[bands.length - 1];
    if (prev && prev.label === g) {
      prev.span += 1;
      if (prev.pr !== (c.priority ?? 1)) prev.pr = undefined;
    } else bands.push({ label: g, span: 1, accent: c.accentBand, pr: c.priority ?? 1 });
  }
  const hasBands = bands.some((b) => b.label !== "");

  const folds = columns.filter((c) => (c.priority ?? 1) > 1 && typeof c.label === "string").map((c) => c.label as string);
  const cls = (c: Column, extra = "") => [c.align ?? "", c.sticky ? "is-sticky" : "", c.key === lastSticky ? "is-seam" : "", c.max ? "cap" : "", extra].filter(Boolean).join(" ");
  const style = (c: Column): React.CSSProperties | undefined => {
    const s: React.CSSProperties = {};
    if (c.sticky) s.left = left[c.key];
    if (c.width) {
      s.width = c.width;
      s.minWidth = c.width;
    }
    if (c.max) s.maxWidth = c.max;
    return Object.keys(s).length ? s : undefined;
  };

  return (
    <div className="dt-wrap">
      <table className={prose ? "dt prose" : "dt"} id={id} aria-label={label}>
        <thead>
          {hasBands ? (
            <tr className="dt-band">
              {bands.map((b, i) => (
                <th key={i} colSpan={b.span} className={b.accent ? "dt-band-accent" : undefined} data-pr={b.pr && b.pr > 1 ? b.pr : undefined} scope="colgroup">
                  {b.label}
                </th>
              ))}
            </tr>
          ) : null}
          <tr className="dt-cols">
            {columns.map((c) => (
              <th key={c.key} className={cls(c)} data-col={c.key} data-pr={c.priority && c.priority > 1 ? c.priority : undefined} style={{ ...style(c), ...(hasBands ? {} : { top: 0 }) }} scope="col" aria-sort={c.sortable ? (sortHref ? (({ asc: "ascending", desc: "descending", none: "none" }) as const)[sortHref(c.key).dir] : "none") : undefined}>
                {c.sortable && sortHref ? (
                  <Link className="dt-sortbtn" href={sortHref(c.key).href} replace scroll={false}>
                    {c.label}
                  </Link>
                ) : c.sortable ? (
                  <button type="button" className="dt-sortbtn" data-sort-col={c.key} data-sort-kind={c.align === "num" ? "num" : "text"}>
                    {c.label}
                  </button>
                ) : (
                  c.label
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr className="dt-empty-row">
              <td colSpan={columns.length}>{empty ?? "Nothing here."}</td>
            </tr>
          ) : (
            rows.map((r, i) => (
              <tr key={r.id} data-i={i} data-tall={prose ? "" : undefined} data-href={r.href} data-flag={r.flag} data-search={(r.search ?? "").toLowerCase()} aria-selected={r.selected ? "true" : undefined}>
                {columns.map((c) => (
                  <td key={c.key} className={cls(c)} data-col={c.key} data-pr={c.priority && c.priority > 1 ? c.priority : undefined} style={style(c)} title={c.max && typeof r.cells[c.key] === "string" ? (r.cells[c.key] as string) : undefined} data-v={c.sortable && r.sort?.[c.key] != null ? String(r.sort[c.key]) : undefined}>
                    {r.cells[c.key]}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
      {rows.some((r) => r.href) ? <RowClicks tableId={id} /> : null}
      {foldNote && rows.length > 0 && folds.length > 0 ? <FoldToggle tableId={id} columns={folds} /> : null}
    </div>
  );
}
