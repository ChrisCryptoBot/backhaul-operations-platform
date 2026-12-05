"use client";

import React from "react";
import { createPortal } from "react-dom";
import { DOC_LABEL } from "@/lib/documents";
import { sizeLabel } from "@/lib/attachments";
import { driverPayText } from "@/lib/desk-format";
import { activeTz, zoneAbbr } from "@/lib/tz";
import { DrawerFrame } from "./drawer-frame";
import { Icon } from "./kit/icons";
import type { DocItem, DeliveryStopOption } from "./load-documents";
import { LoadDocuments } from "./load-documents";

type Tab = "trip" | "money" | "paper" | "more";
const TABS: { key: Tab; label: string; kbd: string }[] = [
  { key: "trip", label: "Trip", kbd: "1" },
  { key: "money", label: "Money", kbd: "2" },
  { key: "paper", label: "Paperwork", kbd: "3" },
  { key: "more", label: "More", kbd: "4" }
];

/** The load's drawer: its summary, and four tabs (keys 1 to 4). The last tab chosen is remembered for this browser tab, after the first render, so server and browser agree. */
export function LoadCockpit({ title, sub, chips, href, actions, footer, deck, trip, money, paper, more, docsCount }: { title: string; sub: React.ReactNode; chips: React.ReactNode; href: string; /** In the head, beside the steps through the board: there on every tab. */ actions?: React.ReactNode; footer: React.ReactNode; deck: React.ReactNode; trip: React.ReactNode; money: React.ReactNode; paper: React.ReactNode; more: React.ReactNode; docsCount: number }) {
  const [tab, setTabState] = React.useState<Tab>("trip");
  React.useEffect(() => {
    try {
      const saved = window.sessionStorage?.getItem("tl_drawer_tab");
      if (saved === "money" || saved === "paper" || saved === "more") setTabState(saved);
    } catch {
      /* storage blocked: stay on Trip */
    }
  }, []);
  const setTab = React.useCallback((t: Tab) => {
    setTabState(t);
    try {
      window.sessionStorage?.setItem("tl_drawer_tab", t);
    } catch {
      /* not remembered */
    }
  }, []);
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector(".k-scrim")) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
      const hit = TABS.find((d) => d.kbd === e.key);
      if (hit) {
        e.preventDefault();
        setTab(hit.key);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [setTab]);

  const [copied, setCopied] = React.useState(false);
  const copyLoadNumber = React.useCallback(() => {
    const raw = title.replace(/^Load\s+/i, "").trim();
    if (raw && typeof navigator !== "undefined" && navigator.clipboard) {
      navigator.clipboard.writeText(raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }, [title]);

  const body = { trip, money, paper, more }[tab];
  return (
    <DrawerFrame
      label={title}
      title={
        <span className="lv-title">
          <span>{title}</span>
          <button type="button" className="cp-copy-btn" onClick={copyLoadNumber} data-copied={copied ? "true" : undefined} title={copied ? "Copied" : "Copy load number"} aria-label="Copy load number">
            <Icon name={copied ? "check" : "copy"} size={13} />
          </button>
        </span>
      }
      sub={sub}
      chips={chips}
      deck={deck}
      nav={
        <nav className="lv-tabs" role="tablist" aria-label="Load">
          {TABS.map((d) => (
            <button key={d.key} type="button" role="tab" id={`dtab-${d.key}`} aria-controls={`dpanel-${d.key}`} aria-selected={tab === d.key} title={`${d.label} (${d.kbd})`} onClick={() => setTab(d.key)}>
              {d.label}
              {d.key === "paper" && docsCount > 0 ? <span className="lv-count">{docsCount}</span> : null}
            </button>
          ))}
        </nav>
      }
      actions={actions}
      footer={footer}
      href={href}>
      <div className="cp-workbench-area">
        <div role="tabpanel" id={`dpanel-${tab}`} aria-labelledby={`dtab-${tab}`} className="cp-panel">
          {body}
        </div>
      </div>
    </DrawerFrame>
  );
}

/**
 * Split Document Workbench: Left side has document items & upload,
 * right side has integrated document inspector / iframe viewer.
 */
export function SplitDocViewer({
  loadId,
  items,
  locked,
  canRemove = true,
  papersKept = null,
  defaultKind = "pod",
  deliveryStops = []
}: {
  loadId: string;
  items: DocItem[];
  locked: string | null;
  canRemove?: boolean;
  papersKept?: string | null;
  defaultKind?: DocItem["kind"];
  deliveryStops?: DeliveryStopOption[];
}) {
  const [selectedId, setSelectedId] = React.useState<string | null>(items[0]?.id ?? null);
  const [isExpanded, setIsExpanded] = React.useState(false);
  const [mounted, setMounted] = React.useState(false);
  const [rotation, setRotation] = React.useState(0);
  const [zoom, setZoom] = React.useState(100);

  // Reset rotation & zoom when switching docs
  React.useEffect(() => {
    setRotation(0);
    setZoom(100);
  }, [selectedId]);

  React.useEffect(() => {
    setMounted(true);
  }, []);

  React.useEffect(() => {
    if (items.length > 0 && (!selectedId || !items.some((i) => i.id === selectedId))) {
      setSelectedId(items[0].id);
    }
  }, [items, selectedId]);

  const selectedDoc = items.find((i) => i.id === selectedId) ?? null;
  const currentIndex = items.findIndex((i) => i.id === selectedId);
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex !== -1 && currentIndex < items.length - 1;

  const goPrev = React.useCallback(() => {
    if (hasPrev) {
      setSelectedId(items[currentIndex - 1].id);
    }
  }, [hasPrev, currentIndex, items]);

  const goNext = React.useCallback(() => {
    if (hasNext) {
      setSelectedId(items[currentIndex + 1].id);
    }
  }, [hasNext, currentIndex, items]);

  // Handle keyboard navigation: Esc closes expanded modal; ArrowLeft/ArrowRight cycles docs
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");
      if (isInput) return;

      if (e.key === "Escape" && isExpanded) {
        e.preventDefault();
        setIsExpanded(false);
        return;
      }

      if (e.key === "ArrowLeft") {
        if (hasPrev) {
          e.preventDefault();
          goPrev();
        }
      } else if (e.key === "ArrowRight") {
        if (hasNext) {
          e.preventDefault();
          goNext();
        }
      }
    };

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isExpanded, hasPrev, hasNext, goPrev, goNext]);

  // Lock body scroll when modal is open
  React.useEffect(() => {
    if (isExpanded) {
      const prev = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      return () => {
        document.body.style.overflow = prev;
      };
    }
  }, [isExpanded]);

  return (
    <>
      <div className="cp-doc-workbench">
        {/* Document Inspection & Verification Viewer Container */}
        <div className="cp-doc-viewer">
          {/* Top Inspection & Navigation Bar */}
          <div className="cp-doc-viewer-bar">
            {/* Arrows & Document Info */}
            <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flexWrap: "wrap" }}>
              {items.length > 1 ? (
                <div className="cp-doc-arrows">
                  <button
                    type="button"
                    className="dr-btn-icon sm"
                    disabled={!hasPrev}
                    onClick={goPrev}
                    title="Previous document (ArrowLeft)"
                    aria-label="Previous document">
                    <Icon name="chevronLeft" size={14} />
                  </button>
                  <span className="cp-doc-counter">
                    {currentIndex + 1} / {items.length}
                  </span>
                  <button
                    type="button"
                    className="dr-btn-icon sm"
                    disabled={!hasNext}
                    onClick={goNext}
                    title="Next document (ArrowRight)"
                    aria-label="Next document">
                    <Icon name="chevronRight" size={14} />
                  </button>
                </div>
              ) : null}

              {selectedDoc ? (
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <Icon name="document" size={16} />
                  <strong style={{ fontSize: 13, color: "var(--db-fg)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 280 }} title={selectedDoc.name}>
                    {selectedDoc.name}
                  </strong>
                  <span className="tl-chip muted sm" style={{ textTransform: "uppercase", fontSize: 10, fontWeight: 700 }}>
                    {DOC_LABEL[selectedDoc.kind] ?? selectedDoc.kind.toUpperCase()}
                  </span>
                  <span className="tl-sub" style={{ fontSize: 11 }}>
                    {sizeLabel(selectedDoc.bytes)}
                  </span>
                </div>
              ) : (
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Icon name="document" size={16} />
                  <strong style={{ fontSize: 13, color: "var(--db-fg)" }}>Document Viewer</strong>
                </div>
              )}
            </div>

            {/* Actions: Expand, Download, Tab */}
            {selectedDoc ? (
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, marginLeft: "auto" }}>
                <div className="cp-doc-ctrls">
                <button
                  type="button"
                  className="cp-doc-ctrl-btn"
                  onClick={() => setRotation((prev) => (prev + 90) % 360)}
                  title={`Rotate document 90° clockwise (${rotation}°)`}
                  aria-label="Rotate document">
                  <Icon name="rotate" size={13} />
                </button>
                <button
                  type="button"
                  className="cp-doc-ctrl-btn"
                  disabled={zoom <= 75}
                  onClick={() => setZoom((prev) => Math.max(75, prev - 25))}
                  title="Zoom out"
                  aria-label="Zoom out">
                  <Icon name="zoomOut" size={13} />
                </button>
                <button
                  type="button"
                  className="cp-doc-ctrl-btn"
                  onClick={() => { setZoom(100); setRotation(0); }}
                  title="Reset rotation & zoom"
                  style={{ fontSize: 10, width: "auto", padding: "0 4px", fontWeight: 700 }}>
                  {zoom}%
                </button>
                <button
                  type="button"
                  className="cp-doc-ctrl-btn"
                  disabled={zoom >= 200}
                  onClick={() => setZoom((prev) => Math.min(200, prev + 25))}
                  title="Zoom in"
                  aria-label="Zoom in">
                  <Icon name="zoomIn" size={13} />
                </button>
              </div>

              <button
                  type="button"
                  onClick={() => setIsExpanded(true)}
                  className="tl-btn sm"
                  style={{ fontSize: 11, padding: "3px 8px" }}
                  title="See it full screen">
                  Expand ⛶
                </button>
                <a
                  href={`/documents/${selectedDoc.id}?download=1`}
                  download={selectedDoc.name}
                  className="tl-btn ghost sm"
                  style={{ fontSize: 11, padding: "3px 8px" }}
                  title="Download document">
                  Download ↓
                </a>
                <a
                  href={`/documents/${selectedDoc.id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="tl-btn ghost sm"
                  style={{ fontSize: 11, padding: "3px 8px" }}
                  title="Open in new browser tab">
                  Tab ↗
                </a>
              </div>
            ) : null}
          </div>

          {/* Multi-Doc Carousel Strip (When >1 doc exists) */}
          {items.length > 1 ? (
            <div className="cp-doc-carousel" role="tablist" aria-label="Load documents list">
              {items.map((doc, idx) => {
                const isActive = doc.id === selectedId;
                return (
                  <button
                    key={doc.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => setSelectedId(doc.id)}
                    className="cp-doc-pill"
                    data-active={isActive ? "true" : undefined}
                    title={`${doc.name} (${sizeLabel(doc.bytes)})`}>
                    <Icon name="document" size={13} />
                    <span>
                      {idx + 1}. {DOC_LABEL[doc.kind] ?? doc.kind.toUpperCase()}: {doc.name}
                    </span>
                    <span style={{ fontSize: 10, color: "var(--db-fg-dim)" }}>({sizeLabel(doc.bytes)})</span>
                  </button>
                );
              })}
            </div>
          ) : null}

          {/* Preview Iframe or Empty State */}
          {selectedDoc ? (
            <div className="cp-doc-frame-wrap">
              <iframe
                src={`/documents/${selectedDoc.id}`}
                title={selectedDoc.name}
                className="cp-doc-frame"
                style={{
                  transform: rotation !== 0 || zoom !== 100 ? `rotate(${rotation}deg) scale(${zoom / 100})` : undefined,
                  transformOrigin: "center center",
                  transition: "transform 150ms ease"
                }}
              />
            </div>
          ) : (
            <div className="cp-doc-empty">
              <div>
                <Icon name="document" size={36} />
                <p style={{ marginTop: 12, fontSize: 13, color: "var(--db-fg-dim)" }}>
                  No documents kept yet. Add the Rate Confirmation or Proof of Delivery below.
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Document Packet & Upload Station Card */}
        <div className="cp-doc-packet">
          <div className="cp-doc-packet-head">
            <h4>Document Packet & Uploads ({items.length})</h4>
            <span style={{ fontSize: 11, color: "var(--db-fg-dim)" }}>
              Rate Confirmations, Bills of Lading & Proof of Delivery
            </span>
          </div>

          <LoadDocuments
            loadId={loadId}
            items={items}
            locked={locked}
            canRemove={canRemove}
            papersKept={papersKept}
            defaultKind={defaultKind}
            deliveryStops={deliveryStops}
            selectedId={selectedId}
            onSelectDoc={(d) => setSelectedId(d.id)}
            onDocClick={(d) => {
              setSelectedId(d.id);
              setIsExpanded(true);
            }}
          />
        </div>
      </div>

      {/* Full-Page Expanded Document Modal Overlay (Portaled directly to document.body) */}
      {isExpanded && selectedDoc && mounted
        ? createPortal(
            <div className="cp-doc-modal" role="dialog" aria-modal="true" aria-label={selectedDoc.name}>
              <div className="cp-doc-modal-bar">
                {/* Left: Document details */}
                <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
                  <div className="cp-doc-modal-icon">
                    <Icon name="document" size={20} />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <div
                        style={{
                          fontWeight: 700,
                          fontSize: 14,
                          color: "var(--db-fg)",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          maxWidth: "min(45vw, 520px)"
                        }}
                        title={selectedDoc.name}>
                        {selectedDoc.name}
                      </div>
                      <span className="tl-chip muted sm" style={{ textTransform: "uppercase", fontWeight: 700, fontSize: 10 }}>
                        {DOC_LABEL[selectedDoc.kind] ?? selectedDoc.kind.toUpperCase()}
                      </span>
                    </div>
                    <div style={{ fontSize: 11, color: "var(--db-fg-dim)", marginTop: 2 }}>
                      Uploaded {selectedDoc.when} by {selectedDoc.by} · {sizeLabel(selectedDoc.bytes)}
                      {selectedDoc.stop ? ` · ${selectedDoc.stop}` : ""}
                    </div>
                  </div>
                </div>

                {/* Center: Multi-document arrows */}
                {items.length > 1 ? (
                  <div className="cp-doc-arrows" style={{ flexShrink: 0 }}>
                    <button
                      type="button"
                      className="tl-btn sm"
                      disabled={!hasPrev}
                      onClick={goPrev}
                      title="Previous document (ArrowLeft)"
                      aria-label="Previous document">
                      <Icon name="chevronLeft" size={14} />
                      <span>Prev</span>
                    </button>
                    <span className="cp-doc-counter" style={{ fontSize: 12, minWidth: 50, textAlign: "center" }}>
                      {currentIndex + 1} / {items.length}
                    </span>
                    <button
                      type="button"
                      className="tl-btn sm"
                      disabled={!hasNext}
                      onClick={goNext}
                      title="Next document (ArrowRight)"
                      aria-label="Next document">
                      <span>Next</span>
                      <Icon name="chevronRight" size={14} />
                    </button>
                    <span className="cp-kbd" style={{ marginLeft: 4 }}>← / →</span>
                  </div>
                ) : null}

                {/* Right: Actions */}
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0, marginLeft: "auto" }}>
                  <div className="cp-doc-ctrls">
                    <button
                      type="button"
                      className="cp-doc-ctrl-btn"
                      onClick={() => setRotation((prev) => (prev + 90) % 360)}
                      title={`Rotate document 90° clockwise (${rotation}°)`}
                      aria-label="Rotate document">
                      <Icon name="rotate" size={13} />
                    </button>
                    <button
                      type="button"
                      className="cp-doc-ctrl-btn"
                      disabled={zoom <= 75}
                      onClick={() => setZoom((prev) => Math.max(75, prev - 25))}
                      title="Zoom out"
                      aria-label="Zoom out">
                      <Icon name="zoomOut" size={13} />
                    </button>
                    <button
                      type="button"
                      className="cp-doc-ctrl-btn"
                      onClick={() => { setZoom(100); setRotation(0); }}
                      title="Reset rotation & zoom"
                      style={{ fontSize: 10, width: "auto", padding: "0 4px", fontWeight: 700 }}>
                      {zoom}%
                    </button>
                    <button
                      type="button"
                      className="cp-doc-ctrl-btn"
                      disabled={zoom >= 200}
                      onClick={() => setZoom((prev) => Math.min(200, prev + 25))}
                      title="Zoom in"
                      aria-label="Zoom in">
                      <Icon name="zoomIn" size={13} />
                    </button>
                  </div>

                  <a
                    href={`/documents/${selectedDoc.id}?download=1`}
                    download={selectedDoc.name}
                    className="tl-btn sm"
                    style={{ fontSize: 12 }}>
                    Download ↓
                  </a>
                  <a
                    href={`/documents/${selectedDoc.id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="tl-btn ghost sm"
                    style={{ fontSize: 12 }}>
                    Open in new tab ↗
                  </a>
                  <button
                    type="button"
                    onClick={() => setIsExpanded(false)}
                    className="tl-btn ghost sm"
                    style={{ fontSize: 12 }}
                    aria-label="Close expanded document view (Esc)">
                    ✕ Close (Esc)
                  </button>
                </div>
              </div>

              <div className="cp-doc-modal-body">
                <iframe
                  src={`/documents/${selectedDoc.id}`}
                  title={selectedDoc.name}
                  className="cp-doc-modal-frame"
                  style={{
                    transform: rotation !== 0 || zoom !== 100 ? `rotate(${rotation}deg) scale(${zoom / 100})` : undefined,
                    transformOrigin: "center center",
                    transition: "transform 150ms ease"
                  }}
                />
              </div>
            </div>,
            document.body
          )
        : null}
    </>
  );
}

function cabWindowText(iso: string | undefined, zone?: string): string {
  if (!iso) return "Window open";
  const z = zone ?? activeTz();
  const text = new Date(iso).toLocaleString("en-US", { timeZone: z, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const abbr = zoneAbbr(z);
  return abbr ? `${text} ${abbr}` : text;
}

export function DriverCabSheet({
  driverView,
  driverName,
  equipmentType,
  stopZones,
  originZone,
  destinationZone,
  fallbackZone
}: {
  driverView: {
    origin: { address?: string; window_earliest?: string; window_latest?: string } | null;
    destination: { address?: string; window_earliest?: string; window_latest?: string } | null;
    stops: Array<{
      seq: number;
      type: "pickup" | "delivery";
      address?: string;
      window_earliest?: string;
      window_latest?: string;
      po_number?: string;
      dock_notes?: string;
    }>;
    equipment: { trailer_type?: string | null };
    /** Only for someone who may see driver pay: the server leaves it out otherwise. */
    driver_pay?: { kind: string; rate: number; estimate?: number };
    reference: { broker_name?: string; load_number?: string };
    miles?: { loaded?: number };
  } | null;
  driverName: string | null;
  equipmentType: string | null;
  stopZones?: Record<number, string>;
  originZone?: string;
  destinationZone?: string;
  fallbackZone?: string;
}) {
  if (!driverView) return null;

  // Labelled by the kind the bridge sends (cpm | hourly | flat); a percent never reaches the driver (it goes as the set amount).
  const payDesc = driverView.driver_pay ? driverPayText(driverView.driver_pay, driverView.miles?.loaded) : null;

  const rows: Array<{ key: string; role: string; when: string; address: string; po?: string; dock?: string }> = [];
  if (driverView.origin?.address) rows.push({ key: "origin", role: "Pickup", when: cabWindowText(driverView.origin.window_earliest, originZone ?? fallbackZone), address: driverView.origin.address });
  for (const st of driverView.stops) rows.push({ key: `stop-${st.seq}`, role: `Stop ${st.seq} · ${st.type}`, when: cabWindowText(st.window_earliest, stopZones?.[st.seq] ?? fallbackZone), address: st.address ?? "", po: st.po_number, dock: st.dock_notes });
  if (driverView.destination?.address) rows.push({ key: "destination", role: "Delivery", when: cabWindowText(driverView.destination.window_earliest, destinationZone ?? fallbackZone), address: driverView.destination.address });

  return (
    <div className="cp-cab-sheet">
      <div className="cp-cab-sheet-head">
        <div>
          <h4>What the driver sees</h4>
          <span className="cp-cab-who">
            {driverName ?? "No driver yet"} · {equipmentType ?? driverView.equipment.trailer_type ?? "Any trailer"}
          </span>
        </div>
        {payDesc ? (
          <span className="cp-cab-pay">
            Their pay, estimated: <b>{payDesc}</b>
          </span>
        ) : null}
      </div>
      <ol className="cp-cab-stops">
        {rows.map((r) => (
          <li key={r.key}>
            <div className="cp-cab-line">
              <span className="cp-cab-role">{r.role}</span>
              <span className="cp-cab-when">{r.when}</span>
            </div>
            <div>{r.address}</div>
            {r.po ? <div className="cp-cab-ref">PO / reference: {r.po}</div> : null}
            {r.dock ? <div className="cp-cab-dock">Dock instructions: {r.dock}</div> : null}
          </li>
        ))}
      </ol>
      <p className="cp-cab-note">The phone gets the stops, their times and references, and the driver&apos;s own pay. The customer&apos;s rate, the revenue and the margin are never sent to it.</p>
    </div>
  );
}
