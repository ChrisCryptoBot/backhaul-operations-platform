import Link from "next/link";
import { notFound } from "next/navigation";
import React from "react";
import type { Metadata } from "next";
import { DocHead } from "@/components/desk/doc-head";
import { PrintButton } from "@/components/desk/kpi/print-button";
import { LiveForm } from "@/components/desk/live-form";
import { PrintAudit } from "@/components/desk/messages/print-audit";
import { RECORD_DIRECTION, RECORD_MAX_ROWS, RECORD_NOTE, reachedWords, recordRange, recordStamp } from "@/lib/message-record";
import { requirePage } from "@/server/tl/access";
import { getCompany } from "@/server/tl/company";
import { getThreadRecord } from "@/server/tl/message-record";
import { currentWorkspaceId } from "@/server/tl/workspace";
import { workspaceTimezone } from "@/server/tl/zone";

export const metadata: Metadata = { title: "Conversation copy · TrueLane" };
export const dynamic = "force-dynamic";

/**
 * One driver's conversation on paper (Messages review Phase 4, M7): the days asked for (the last 30 when the page opens), oldest first, with when each message was written, reached the other
 * side and was read, who wrote it, its load, its words, its pictures and the names of its files. To print, save as a PDF or download as a CSV for a dispute or an audit; each print and each file
 * is in the audit log. Someone who answers drivers only (Chris 2026-12-10), inside their terminals.
 */
export default async function MessagesPrintPage({ searchParams }: { searchParams?: { driver?: string; from?: string; to?: string } }) {
  await requirePage("message");
  const workspaceId = currentWorkspaceId();
  const tz = await workspaceTimezone(workspaceId);
  const now = new Date();
  const range = recordRange(searchParams?.from, searchParams?.to, now, tz);
  const [record, company] = await Promise.all([getThreadRecord(String(searchParams?.driver ?? ""), range, workspaceId), getCompany()]);
  if (!record) notFound();
  const { driver, rows } = record;
  const q = new URLSearchParams({ driver: driver.id, from: range.from, to: range.to }).toString();

  return (
    <>
      <PrintAudit driverId={driver.id} from={range.from} to={range.to} />
      <div className="no-print mr-bar">
        <Link href={`/messages?driver=${driver.id}`} className="tl-btn">
          Back to the conversation
        </Link>
        <LiveForm path="/messages/print" label="Which days" className="mr-days">
          <input type="hidden" name="driver" value={driver.id} />
          <label>
            <span>From</span>
            <input type="date" name="from" defaultValue={range.from} max={range.to} />
          </label>
          <label>
            <span>To</span>
            <input type="date" name="to" defaultValue={range.to} />
          </label>
        </LiveForm>
        <PrintButton documentTitle={`Messages ${driver.name} ${range.from} to ${range.to}`} />
        <a className="tl-btn" href={`/export/messages?${q}`}>
          Download CSV
        </a>
      </div>
      <article className="rp mr">
        <DocHead kicker="Conversation with a driver" number={driver.name} company={company} heroLabel="Messages" hero={rows.length.toLocaleString("en-US")} sub={`${range.from} to ${range.to}`} />
        <p className="rp-meta">
          {[driver.code ? `Driver ${driver.code}` : null, driver.terminal ? `${driver.terminal} terminal` : null, `Prepared ${recordStamp(now, tz)}`].filter(Boolean).join(" · ")}
        </p>
        <p className="rp-meta">{RECORD_NOTE}</p>
        {record.cut ? (
          <p>
            <b>This range holds more than {RECORD_MAX_ROWS.toLocaleString("en-US")} messages; this copy has the first {RECORD_MAX_ROWS.toLocaleString("en-US")}.</b> Ask for fewer days for the rest.
          </p>
        ) : null}
        {rows.length === 0 ? (
          <p>No messages were written in these days.</p>
        ) : (
          <table aria-label="Messages">
            <thead>
              <tr>
                <th>Written</th>
                <th>From</th>
                <th>Reached the other side</th>
                <th>Read</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const pictures = r.files.filter((f) => f.kind === "image");
                const others = r.files.filter((f) => f.kind !== "image");
                return (
                  <tr key={r.id}>
                    <td className="mr-when">{recordStamp(r.sentAt, tz)}</td>
                    <td>
                      <b>{r.who}</b>
                      <br />
                      <span className="rp-meta">{RECORD_DIRECTION[r.direction]}</span>
                    </td>
                    <td className="mr-when">{r.deliveredAt ? recordStamp(r.deliveredAt, tz) : reachedWords(r) || "—"}</td>
                    <td className="mr-when">
                      {r.readAt ? (
                        <>
                          {recordStamp(r.readAt, tz)}
                          <br />
                          <span className="rp-meta">{r.direction === "out" ? "on the phone" : "on the desk"}</span>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td>
                      {r.loadNumber ? <span className="rp-meta">About {r.loadNumber}. </span> : null}
                      {r.body ? <span className="rp-pre">{r.body}</span> : null}
                      {pictures.length > 0 ? (
                        <span className="mr-pics">
                          {pictures.map((p) => (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img key={p.id} src={`/messages/file/${p.id}`} alt={p.name ?? "Picture"} loading="eager" />
                          ))}
                        </span>
                      ) : null}
                      {others.length > 0 ? <span className="rp-meta mr-files">Files: {others.map((f) => f.name ?? "file").join(", ")}</span> : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </article>
    </>
  );
}
