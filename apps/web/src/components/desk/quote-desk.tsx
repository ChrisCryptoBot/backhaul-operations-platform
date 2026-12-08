"use client";

import { uiZoom } from "@/lib/ui-zoom";

import Link from "next/link";
import { useRouter } from "next/navigation";
import React from "react";
import { bookQuoteAction, discardQuoteAction, listQuotesAction, passQuoteAction, priceQuoteAction, readSampleRateConAction, readUploadedRateConAction, saveQuoteAction, type PricedQuote, type ReadResult } from "@/app/(desk)/actions";
import { rateConDraftToQuote } from "@/lib/rate-con-to-quote";
import { UNREACHABLE } from "@/lib/connection";
import { miles, perMile, shortDate, usd } from "@/lib/desk-format";
import { addressReady, roundMiles } from "@/lib/geo";
import { hosDeficit, hosDeficitLabel, hosDeficitTitle } from "@/lib/hos-deficit";
import { DRIVE_LIMIT_HOURS } from "@/lib/hos-check";

/** What the clock has to cover before the first ten-hour break: a longer trip is driven over more than one day (49 CFR 395.3), so hours left now are read against the first day. */
const firstDay = (tripHours: number | null | undefined) => (tripHours == null ? tripHours : Math.min(tripHours, DRIVE_LIMIT_HOURS));
import { CUSTOMER_KINDS } from "@/lib/customer";
import { BLANK_QUOTE, floorOffer, gateTitle, pricingKeyOf, grossPerLoadedMile, HAZMAT_CLASSES, isQuoteDirty, missingTimes, OVERRIDE_REASONS, PASS_REASONS, quoteCautions, quoteNumber, readQuote, swapRoute, validateQuote, type QuoteStop, type QuoteValues } from "@/lib/quote";
import { BRIEF_LABEL, buildBrief, type BriefKind } from "@/lib/quote-brief";
import type { CustomerOption, LaneBenchmark, PricedRow, QuoteListRow } from "@/server/tl/quote";
import type { Measured } from "@/server/geo/measure";
import { SendButton } from "./send-button";
import { forgetRateCon, keepRateCon, pruneRateCons, readRateCon } from "@/lib/quote-file-store";
import { rateConRefusal } from "@/lib/rate-con-reasons";
import { UPLOAD_MAX_BYTES } from "@/lib/attachments";
import { groundOf, readVerdict, type Benchmark, type Verdict as VerdictRead } from "@/lib/verdict";
import { ExplainScope, VerdictHead, VerdictLadder, VerdictRests, VerdictRuler, VerdictTag, type LadderLine } from "./verdict-card";
import { TRAILER_TYPES } from "@/truelane/constants/trailerData";
import { AddressInput } from "./address-input";
import { AuthorityStatus, useAuthorityLookup } from "./customer-authority";
import { LiveFuelPrice } from "./live-fuel-price";
import { Icon } from "./kit/icons";
import { DraftNote, useDraft, useDraftScope } from "./kit/use-draft";
import { ConfirmDialog, Modal } from "./kit/modal";
import { useToast } from "./kit/toast";
import { DateInput } from "./date-input";
import { parseBrokerSnippet } from "@/lib/quote-parser";
import { PACKING_GROUPS, REEFER_MODES } from "@/lib/load-edit";
import { lumperFlag, type LumperFlag } from "@/lib/lumper";
import "./quote-terminal.css";
import { clockName, zoneAbbr } from "@/lib/tz";

/** How long ago an ISO time was, in the unit that reads best: "3 min ago", "2 h ago", "1 d ago". */
const ago = (iso: string) => {
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
  return min < 90 ? `${min} min ago` : min < 60 * 36 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} d ago`;
};

/** What the reading said about a dropped rate confirmation, kept with the file until the quote is booked (lib/quote-file-store.ts). */
type RateConMeta = { fileName: string; isRealFile: boolean; warnings: string[]; lumper: LumperFlag | null; tonuOnly: boolean; fuelSurchargeIncluded: number | null };

type Initial = { id: string | null; values: QuoteValues; vehicleId: string | null; /** Why it was passed on, when it was: the quote is then read, not edited. */ passedFor: string | null; /** The saved quote's last change, so a save or booking over someone else's newer change is refused. */ version?: string | null } | null;

/** What the form held before Clear or a swap, kept for a few seconds behind an Undo. */
/** What is typed into the booking, pass and quick-paste dialogs, and which truck was picked: kept with the quote, like its fields. */
type QuoteAsk = { reason: string; notes: string; passReason: string; passNotes: string; pasteText: string; selected: string | null; hosReason?: string; pastOk?: boolean; customerKind?: string; authorityReason?: string; saferChecked?: boolean; creditReason?: string };
const BLANK_ASK: QuoteAsk = { reason: "", notes: "", passReason: "", passNotes: "", pasteText: "", selected: null, hosReason: "", pastOk: false, customerKind: "", authorityReason: "", saferChecked: false, creditReason: "" };
/** How long past a pickup can be before booking asks (the server's own line, server/tl/quote.ts). */
const PAST_PICKUP_MS = 24 * 3_600_000;

/** How the person has the module set up: which tab, how the fleet matrix is sorted and whether it is open, and the saved-quotes search. Kept for the person, not per quote. */
/** How many trucks the table shows when nothing is priced yet. */
const UNPRICED_SHOWN = 25;

type QuoteView = { viewMode: "terminal" | "saved"; matrixSort: "margin" | "deadhead"; matrixOpen: boolean; listQuery: string; listStatus: "open" | "passed" | "all" | "past" };
const BLANK_VIEW: QuoteView = { viewMode: "terminal", matrixSort: "deadhead", matrixOpen: true, listQuery: "", listStatus: "open" };

type Snap = { values: QuoteValues; quoteId: string | null; version: string | null; selected: string | null; reason: string; notes: string; lastRoute: string; measure: { state: "idle" | "busy" | "ok" | "error"; text: string } };

export type FleetTruckOption = {
  id: string;
  name: string;
  type: string | null;
  terminal: string | null;
  homeBaseAddress: string | null;
  hasCostProfile: boolean;
  drivers: Array<{ id: string; name: string }>;
};

/**
 * High-Speed Industrial Quoting Terminal for TrueLane Dispatchers.
 * Function-first, cockpit workstation mirroring the mobile app's core calculation engine:
 * - Two-pane resizable layout (Route/Deal entry on left, Fleet matrix & Verdict on right).
 * - Instant Quick-Paste broker text parser (extracts origin, dest, rate, weight, trailer, MC).
 * - Live Counter-Offer Negotiation Assistant (break-even, +10% target, +15% target, +$50/+$100/+$250 steppers).
 * - Complete keyboard navigation (Ctrl+Enter to book, Ctrl+S to save, Alt+P to pass, 1-9 to select truck).
 */
export function QuoteDesk({
  quotes: firstPage,
  brokers,
  initial,
  draftId,
  canWrite,
  fleet = [],
  canMeasure = true,
  canSend = false,
  canFuel = true,
  samples = false
}: {
  quotes: { rows: QuoteListRow[]; total: number };
  brokers: CustomerOption[];
  initial: Initial;
  /** Which quote this is for what it keeps: the quote's id, "like-<load id>" for a quote started from a load, or "new". */
  draftId: string;
  canWrite: boolean;
  fleet?: FleetTruckOption[];
  /** Whether this person may measure miles on the map (dispatch or billing): the measure route refuses anyone else, so the form does not ask. */
  canMeasure?: boolean;
  /** Whether this person may send a load to its driver (dispatch): the booked card then offers to send it now. */
  canSend?: boolean;
  /** Whether this person may look up the regional fuel price (quote or figures): the route refuses anyone else, so the form does not ask. */
  canFuel?: boolean;
  /** Whether the demo's two sample rate confirmations are offered (the demo desk only: a live desk never fills a quote with an invented customer). */
  samples?: boolean;
}) {
  const router = useRouter();
  const toast = useToast();

  // View mode (Quoting Terminal vs. Saved Quotes), the Fleet Matrix sort (closest deadhead vs best margin) and whether it is open, and the saved-quotes search: left as they were.
  const [view, setView] = useDraft<QuoteView>("quote-view", BLANK_VIEW);
  const { viewMode, matrixSort, matrixOpen, listQuery, listStatus } = view;
  const setViewMode = React.useCallback((v: QuoteView["viewMode"]) => setView((s) => ({ ...s, viewMode: v })), [setView]);
  const setMatrixSort = React.useCallback((v: QuoteView["matrixSort"]) => setView((s) => ({ ...s, matrixSort: v })), [setView]);
  const setMatrixOpen = React.useCallback((v: boolean | ((open: boolean) => boolean)) => setView((s) => ({ ...s, matrixOpen: typeof v === "function" ? v(s.matrixOpen) : v })), [setView]);
  const setListQuery = React.useCallback((v: string) => setView((s) => ({ ...s, listQuery: v })), [setView]);
  const setListStatus = React.useCallback((v: QuoteView["listStatus"]) => setView((s) => ({ ...s, listStatus: v })), [setView]);
  const [inspectedKey, setInspectedKey] = React.useState<string | null>(null);

  // Draggable resizer state for entry vs eval panes (persisted in localStorage)
  const [entryWidth, setEntryWidth] = React.useState<number>(540);
  const [isResizing, setIsResizing] = React.useState(false);

  // Quick-Paste modal state & Rate-Con ingestion state
  const [pasteOpen, setPasteOpen] = React.useState(false);
  const [readingRateCon, setReadingRateCon] = React.useState(false);
  const [draggingFile, setDraggingFile] = React.useState(false);
  const rateConInputRef = React.useRef<HTMLInputElement>(null);
  const rateConFileRef = React.useRef<File | null>(null);
  const [rateConMeta, setRateConMeta] = React.useState<RateConMeta | null>(null);

  // Keyboard shortcuts modal state
  const [shortcutsOpen, setShortcutsOpen] = React.useState(false);

  // Copy Brief, when the browser will not copy: the text opens in a dialog, selected, to copy by hand.
  const [briefFallback, setBriefFallback] = React.useState<{ label: string; text: string } | null>(null);

  // The saved quotes, searched and filtered on the server a page at a time.
  const [list, setList] = React.useState(firstPage);
  const quotes = list.rows;
  React.useEffect(() => setList(firstPage), [firstPage]);
  const listSeq = React.useRef(0);
  const refilter = (q: string, status: QuoteView["listStatus"], more = false) => {
    const mine = ++listSeq.current;
    void listQuotesAction(q, status, more ? list.rows.length : 0)
      .then((out) => {
        if (mine === listSeq.current) setList((cur) => (more ? { total: out.total, rows: [...cur.rows, ...out.rows] } : out));
      })
      .catch(() => undefined);
  };
  // A search kept from before: the list is fetched for it, so the box and the rows agree.
  React.useEffect(() => {
    if (listQuery.trim() !== "" || listStatus !== "open") refilter(listQuery, listStatus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const readOnly = !!initial?.passedFor;
  // The saved quote someone asked to throw away, while the desk's own dialog asks them to be sure.
  const [discarding, setDiscarding] = React.useState<{ id: string; lane: string; broker: string | null } | null>(null);
  const locked = readOnly || !canWrite;

  // What is typed here is kept until the person saves, books or starts over
  const draftKey = `quote:${draftId}`;
  // The dropped file is kept by desk and person, like the typed draft: another person signed in on this browser does not get it.
  const fileScope = useDraftScope();
  const fileKey = `${fileScope}:${draftKey}`;
  // Files older than the keeping time go when Quote opens, whoever kept them.
  React.useEffect(() => {
    void pruneRateCons();
  }, []);
  // A rate confirmation dropped on this quote earlier (before a refresh, or before it was saved) comes back with what the reading said about it.
  React.useEffect(() => {
    let live = true;
    void readRateCon<RateConMeta>(fileKey).then((kept) => {
      if (!live || !kept || rateConFileRef.current) return;
      rateConFileRef.current = kept.file;
      setRateConMeta(kept.meta);
    });
    return () => {
      live = false;
    };
  }, [fileKey]);
  const [values, setValues, draft] = useDraft<QuoteValues>(draftKey, initial?.values ?? BLANK_QUOTE);
  // A draft kept before 2026-12 may hold the road measure's points (Mapbox temporary results, which may not be kept): they leave this browser's storage on the first render.
  React.useEffect(() => {
    setValues((v) => (v.stops.some((s) => "lat" in s || "lng" in s) ? { ...v, stops: v.stops.map((s) => { const { lat: _lat, lng: _lng, ...rest } = s as typeof s & { lat?: unknown; lng?: unknown }; return rest; }) } : v));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);
  const [ask, setAsk, askDraft] = useDraft<QuoteAsk>(`${draftKey}:ask`, BLANK_ASK);
  const { reason, notes, passReason, passNotes, pasteText, selected } = ask;
  const setReason = React.useCallback((v: string) => setAsk((a) => ({ ...a, reason: v })), [setAsk]);
  const setNotes = React.useCallback((v: string) => setAsk((a) => ({ ...a, notes: v })), [setAsk]);
  const setPassReason = React.useCallback((v: string) => setAsk((a) => ({ ...a, passReason: v })), [setAsk]);
  const setPassNotes = React.useCallback((v: string) => setAsk((a) => ({ ...a, passNotes: v })), [setAsk]);
  const setPasteText = React.useCallback((v: string) => setAsk((a) => ({ ...a, pasteText: v })), [setAsk]);
  const setSelected = React.useCallback((v: string | null) => setAsk((a) => ({ ...a, selected: v })), [setAsk]);
  const hosReason = ask.hosReason ?? "";
  const pastOk = ask.pastOk === true;
  const setHosReason = React.useCallback((v: string) => setAsk((a) => ({ ...a, hosReason: v })), [setAsk]);
  const setPastOk = React.useCallback((v: boolean) => setAsk((a) => ({ ...a, pastOk: v })), [setAsk]);
  const customerKind = ask.customerKind ?? "";
  const setCustomerKind = React.useCallback((v: string) => setAsk((a) => ({ ...a, customerKind: v })), [setAsk]);
  // A customer with no record yet, as the server said when booking was asked for: the name it asked about and the close spellings already on the desk.
  const [newCustomer, setNewCustomer] = React.useState<{ name: string; near: string[] } | null>(null);
  const authorityReason = ask.authorityReason ?? "";
  const saferChecked = ask.saferChecked === true;
  const setAuthorityReason = React.useCallback((v: string) => setAsk((a) => ({ ...a, authorityReason: v })), [setAsk]);
  const setSaferChecked = React.useCallback((v: boolean) => setAsk((a) => ({ ...a, saferChecked: v })), [setAsk]);
  // What FMCSA said about the MC when booking was asked for, when it needs a reason (no active authority, or no one with that MC).
  const [authorityAsk, setAuthorityAsk] = React.useState<{ mc: string; label: string; name: string | null } | null>(null);
  // The customer's credit hold or limit, when booking met it (Invoices review 3.3): the words, and whether this person may book past it with a reason.
  const [creditAsk, setCreditAsk] = React.useState<{ customer: string; kind: "hold" | "limit"; message: string; canPass: boolean } | null>(null);
  const creditReason = ask.creditReason ?? "";
  const setCreditReason = React.useCallback((v: string) => setAsk((a) => ({ ...a, creditReason: v })), [setAsk]);
  const [quoteId, setQuoteId] = React.useState<string | null>(initial?.id ?? null);
  // The saved quote's version as this form last saw it: sent with a save or a booking so someone else's newer change is never written over.
  const [version, setVersion] = React.useState<string | null>(initial?.version ?? null);
  const [priced, setPriced] = React.useState<PricedQuote | null>(null);
  const [pricing, setPricing] = React.useState(false);
  const [priceFailed, setPriceFailed] = React.useState(false);
  const [priceAgain, setPriceAgain] = React.useState(0);
  // How many of the nearest trucks are priced (25 to start, 25 more at a time), and the chips that narrow the table (a view of what was priced, never an input to a price).
  const [fitLimit, setFitLimit] = React.useState(25);
  const [chips, setChips] = React.useState<{ trailer: boolean; shift: boolean; ready: boolean; terminal: string }>({ trailer: false, shift: false, ready: false, terminal: "" });
  const [tried, setTried] = React.useState(false);
  const [serverErrors, setServerErrors] = React.useState<Record<string, string>>({});
  const [message, setMessage] = React.useState<string | null>(null);
  const [asking, setAsking] = React.useState(false);
  const [passing, setPassing] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [done, setDone] = React.useState<{ loadId: string; loadNumber: string | null; note: string | null; assigned: boolean; truck: string } | null>(null);
  const seq = React.useRef(0);

  // Miles the map filled in are suggestions: a field somebody typed in is theirs
  const manual = React.useRef(new Set<string>(initial?.values.manual ?? []));
  const measureSeq = React.useRef(0);
  const [remeasure, setRemeasure] = React.useState(0);
  const routeKey = (stops: QuoteStop[]) => stops.map((s) => `${s.role}|${s.address.trim().toLowerCase()}`).join("~");
  const lastRoute = React.useRef(initial ? routeKey(initial.values.stops) : "");
  const [measure, setMeasure] = React.useState<{ state: "idle" | "busy" | "ok" | "error"; text: string }>({ state: "idle", text: "" });

  const resumed = React.useRef(false);
  React.useLayoutEffect(() => {
    if (resumed.current || !draft.kept) return;
    resumed.current = true;
    manual.current = new Set(values.manual);
    lastRoute.current = routeKey(values.stops);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.kept]);

  React.useEffect(() => {
    const now = [...manual.current].sort();
    if (JSON.stringify(now) !== JSON.stringify([...(values.manual ?? [])].sort())) setValues((v) => ({ ...v, manual: now }));
  }, [values, setValues]);

  // Load persisted entry width
  React.useEffect(() => {
    try {
      const saved = localStorage.getItem("tl_qt_entry_w");
      if (saved) {
        const parsed = parseInt(saved, 10);
        if (parsed >= 380 && parsed <= 900) setEntryWidth(parsed);
      }
    } catch {
      // ignore
    }
  }, []);

  // Split-resizer mouse drag handlers
  const startResizing = React.useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setIsResizing(true);
  }, []);

  React.useEffect(() => {
    if (!isResizing) return;
    const handleMove = (e: MouseEvent) => {
      const container = document.getElementById("qt-workspace");
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const z = uiZoom();
      const newWidth = Math.max(380, Math.min(rect.width / z - 420, (e.clientX - rect.left) / z));
      setEntryWidth(newWidth);
    };
    const handleUp = () => {
      setIsResizing(false);
      try {
        localStorage.setItem("tl_qt_entry_w", String(entryWidth));
      } catch {
        // ignore
      }
    };
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
    return () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
    };
  }, [isResizing, entryWidth]);

  // Collapsible groups
  const paperFilled = (v: QuoteValues) => [v.brokerMc, v.loadNumber, v.rateConNumber, v.proNumber, v.bolNumber, v.poNumber, v.brokerPhone, v.brokerEmail].some((x) => (x ?? "").trim() !== "");
  const [paperOpen, setPaperOpen] = React.useState(() => !!initial && paperFilled(initial.values));
  React.useEffect(() => {
    if (paperFilled(values)) setPaperOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values.brokerMc, values.loadNumber, values.rateConNumber, values.proNumber, values.bolNumber, values.poNumber, values.brokerPhone, values.brokerEmail]);

  const advancedFilled = (v: QuoteValues) => [v.dockWaitMinutes, v.towingPerMile, v.permitEscort, v.insuranceRider, v.marketBand].some((x) => (x ?? "").trim() !== "") || ((v.loadedHours ?? "").trim() !== "" && manual.current.has("loadedHours"));
  const [advancedOpen, setAdvancedOpen] = React.useState(() => !!initial && advancedFilled(initial.values));
  React.useEffect(() => {
    if (advancedFilled(values)) setAdvancedOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values.dockWaitMinutes, values.towingPerMile, values.permitEscort, values.insuranceRider, values.marketBand]);

  const specFilled = (v: QuoteValues) =>
    [v.commodity, v.pieceCount, v.palletCount, v.weightLbs, v.lengthFt, v.widthFt, v.heightIn, v.minTruckYear, v.minTrailerYear, v.reeferSetTempF, v.reeferMinF, v.reeferMaxF, v.reeferMode, v.hazmatClass, v.hazmatUnNumber, v.hazmatPackingGroup, v.hazmatEmergencyPhone, v.detentionFreeMinutes, v.detentionHourlyRate, v.paymentTerms, v.notes, v.trailer].some((x) => (x ?? "").trim() !== "") ||
    !!(v.requiresLiftgate || v.requiresRamp || v.requiresPalletJack);
  const [specOpen, setSpecOpen] = React.useState(() => !!initial && specFilled(initial.values));
  React.useEffect(() => {
    if (specFilled(values)) setSpecOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values.commodity, values.pieceCount, values.palletCount, values.weightLbs, values.lengthFt, values.widthFt, values.heightIn, values.minTruckYear, values.minTrailerYear, values.reeferSetTempF, values.reeferMinF, values.reeferMaxF, values.reeferMode, values.hazmatClass, values.hazmatUnNumber, values.hazmatPackingGroup, values.hazmatEmergencyPhone, values.detentionFreeMinutes, values.detentionHourlyRate, values.paymentTerms, values.notes, values.trailer, values.requiresLiftgate, values.requiresRamp, values.requiresPalletJack]);

  // Each stop's clock, as the server last worked it out (from where the stop is), else the one the stop came with (a reopened quote, a rate confirmation). The form checks the order of the
  // stops on these; the server works them out again for every save and booking.
  const zoneAt = React.useCallback((i: number): string | null => priced?.stopZones?.[i] || values.stops[i]?.zone || null, [priced, values.stops]);
  const zoned = React.useMemo<QuoteValues>(() => ({ ...values, stops: values.stops.map((st, i) => ({ ...st, zone: zoneAt(i) })) }), [values, zoneAt]);
  const check = validateQuote(zoned);
  const customer = brokers.find((b) => b.name.trim().toLowerCase() === values.broker.trim().toLowerCase()) ?? null;
  const filled = React.useRef<{ mc: string; phone: string; email: string; terms: string } | null>(null);
  const [filledFrom, setFilledFrom] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!customer || !(customer.mc || customer.phone || customer.email || customer.payTermsDays != null)) return;
    const was = filled.current;
    const next = { mc: customer.mc ?? "", phone: customer.phone ?? "", email: customer.email ?? "", terms: customer.payTermsDays != null ? String(customer.payTermsDays) : "" };
    setValues((v) => {
      const ours = (cur: string, old: string | undefined) => cur.trim() === "" || cur === old;
      return {
        ...v,
        broker: customer.name,
        brokerMc: ours(v.brokerMc, was?.mc) ? next.mc : v.brokerMc,
        brokerPhone: ours(v.brokerPhone, was?.phone) ? next.phone : v.brokerPhone,
        brokerEmail: ours(v.brokerEmail, was?.email) ? next.email : v.brokerEmail,
        payTermsDays: ours(v.payTermsDays, was?.terms) ? next.terms : v.payTermsDays
      };
    });
    filled.current = next;
    setFilledFrom(customer.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customer?.name]);

  const usedFuel = readQuote(zoned)?.fuelPrice ?? null;
  const cautions = React.useMemo(() => {
    const input = readQuote(zoned);
    return input ? quoteCautions(input) : {};
  }, [zoned]);
  const errors: Record<string, string> = { ...serverErrors, ...(tried && !check.ok ? check.errors : {}) };

  React.useEffect(() => {
    setServerErrors({});
    setMessage(null);
  }, [values]);

  // Price as you type: only when something the price depends on changes (lib/quote.ts pricingKeyOf), not for a PO number or a stop's contact.
  const pricingKey = React.useMemo(() => pricingKeyOf(values), [values]);
  React.useEffect(() => {
    const mine = ++seq.current;
    const timer = window.setTimeout(async () => {
      setPricing(true);
      try {
        const out = await priceQuoteAction(values, fitLimit, initial?.vehicleId ?? null);
        if (mine === seq.current) {
          setPriced(out);
          setPriceFailed(false);
        }
      } catch {
        if (mine === seq.current) {
          setPriced(null);
          setPriceFailed(true);
        }
      } finally {
        if (mine === seq.current) setPricing(false);
      }
    }, 300);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pricingKey, priceAgain, fitLimit, initial?.vehicleId]);

  // Measure on the road
  const routeNow = routeKey(values.stops);
  React.useEffect(() => {
    // Measuring on the map is for dispatch and billing (each call is paid for); anyone else types the miles, and is told so instead of shown a refusal (a reopened route included).
    if (!canMeasure) {
      if (!done && values.stops.every((s) => addressReady(s.address))) setMeasure({ state: "idle", text: "Type the miles: measuring on the map is for dispatch." });
      return;
    }
    if (done || routeNow === lastRoute.current || !values.stops.every((s) => addressReady(s.address))) return;
    const mine = ++measureSeq.current;
    const timer = window.setTimeout(async () => {
      lastRoute.current = routeNow;
      setMeasure({ state: "busy", text: "Measuring the route…" });
      try {
        const res = await fetch("/geo/measure", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ stops: values.stops.map((s) => ({ address: s.address, role: s.role })) }) });
        const out = (await res.json()) as Measured;
        if (mine !== measureSeq.current) return;
        if (!out.ok) {
          lastRoute.current = "";
          setMeasure({ state: "error", text: out.error });
          return;
        }
        setValues((v) => {
          const next: QuoteValues = { ...v, emptyByTruck: { ...v.emptyByTruck }, emptyHomeByTruck: { ...v.emptyHomeByTruck } };
          if (!manual.current.has("loadedMiles")) {
            next.loadedMiles = String(out.loadedMiles);
            if (!manual.current.has("loadedHours")) next.loadedHours = String(out.loadedHours);
          }
          for (const id of Object.keys(next.emptyByTruck)) if (!manual.current.has(`empty:${id}`) && out.perTruck[id]?.toPickup == null) delete next.emptyByTruck[id];
          for (const id of Object.keys(next.emptyHomeByTruck)) if (!manual.current.has("emptyHome") && out.perTruck[id]?.home == null) delete next.emptyHomeByTruck[id];
          for (const id of Object.keys(out.perTruck)) {
            const t = out.perTruck[id]!;
            if (t.toPickup != null && !manual.current.has(`empty:${id}`)) next.emptyByTruck[id] = String(roundMiles(t.toPickup + out.emptyMidMiles));
            if (t.home != null && !manual.current.has("emptyHome")) next.emptyHomeByTruck[id] = String(t.home);
          }
          if (!manual.current.has("emptyToPickup")) next.emptyToPickup = out.emptyMidMiles > 0 ? String(out.emptyMidMiles) : "";
          return next;
        });
        const trucks = Object.keys(out.perTruck).length;
        setMeasure({
          state: "ok",
          text: `On the road: ${out.loadedMiles.toLocaleString("en-US")} mi loaded, about ${out.loadedHours.toLocaleString("en-US")} h of driving${trucks > 0 ? `; empty miles measured from ${trucks === 1 ? "the truck's base" : `${trucks} trucks' bases`}` : ""}. Type over any figure to use your own.`
        });
      } catch {
        if (mine === measureSeq.current) {
          lastRoute.current = "";
          setMeasure({ state: "error", text: "Could not reach the map. Type the miles, or measure again." });
        }
      }
    }, 450);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeNow, remeasure, done]);

  const typedMiles = (field: "loadedMiles" | "emptyToPickup" | "emptyHome", v: string) => {
    if (v.trim() === "") {
      manual.current.delete(field);
      lastRoute.current = "";
      setRemeasure((n) => n + 1);
    } else manual.current.add(field);
    setValues((cur) => ({
      ...cur,
      [field]: v,
      ...(field === "loadedMiles" && !manual.current.has("loadedHours") ? { loadedHours: "" } : {}),
      ...(field === "emptyHome" && v.trim() !== "" ? { emptyHomeByTruck: {} } : {}),
      ...(field === "emptyToPickup" && v.trim() !== "" ? { emptyByTruck: Object.fromEntries(Object.entries(cur.emptyByTruck).filter(([id]) => manual.current.has(`empty:${id}`))) } : {})
    }));
  };

  const rows: PricedRow[] = React.useMemo(() => (priced?.ok ? priced.fit.rows : []), [priced]);
  const showFigures = priced?.ok ? priced.figures : false;
  const fitTotal = priced?.ok ? priced.fit.total : 0;
  const fitScope = priced?.ok ? priced.fit.scope : null;

  // Sorted rows based on user preference: closest deadhead vs best margin
  const displayRows = React.useMemo(() => {
    if (rows.length === 0) return [];
    // The chips narrow what was priced: equipment that suits the load, a driver on shift, nothing in the way, one terminal. An unknown (no trailer hooked, no schedule) is not a "no".
    const list = rows.filter((r) => (!chips.trailer || r.trailerFits !== false) && (!chips.shift || r.onShift !== false) && (!chips.ready || r.available) && (!chips.terminal || r.terminal === chips.terminal));
    if (matrixSort === "deadhead") {
      // Closest first among the trucks that can take it; a truck that cannot (busy, over its limits, a lapsed card) stays below them, as in the margin order.
      return list.sort((a, b) => {
        const aEmpty = quoteNumber(values.emptyByTruck[a.truckId] ?? a.emptyToPickup) ?? 0;
        const bEmpty = quoteNumber(values.emptyByTruck[b.truckId] ?? b.emptyToPickup) ?? 0;
        return (a.blocked ? 1 : 0) - (b.blocked ? 1 : 0) || aEmpty - bEmpty;
      });
    }
    return list;
  }, [rows, matrixSort, values.emptyByTruck, chips]);

  // Unpriced fleet options (shown when offer/loaded miles are not yet priced)
  const unpricedFleet = React.useMemo(() => {
    if (fleet.length === 0) return [];
    return [...fleet]
      .sort((a, b) => {
        const aEmpty = quoteNumber(values.emptyByTruck[a.id] ?? values.emptyToPickup) ?? 9999;
        const bEmpty = quoteNumber(values.emptyByTruck[b.id] ?? values.emptyToPickup) ?? 9999;
        return aEmpty - bEmpty;
      })
      .slice(0, UNPRICED_SHOWN);
  }, [fleet, values.emptyByTruck, values.emptyToPickup]);

  const termsPriced = React.useMemo(() => [...new Set(rows.map((r) => r.terminal).filter((t): t is string => !!t))].sort(), [rows]);

  const row =
    displayRows.find((r) => r.key === selected) ??
    (initial?.vehicleId ? displayRows.find((r) => r.truckId === initial.vehicleId && (r.driverId ?? "") === (initial.values.driverId ?? "") && !r.blocked) : undefined) ??
    (initial?.vehicleId ? displayRows.find((r) => r.truckId === initial.vehicleId && !r.blocked) : undefined) ??
    displayRows.find((r) => !r.blocked) ??
    displayRows[0] ??
    null;

  const authority = useAuthorityLookup();
  // An MC is checked at FMCSA however it arrives: typed (on leaving the box, or after a pause), pasted, or read from a rate confirmation. The server checks it again at booking.
  const checkedMc = React.useRef<string>("");
  React.useEffect(() => {
    const digits = values.brokerMc.replace(/\D/g, "");
    // Only for someone the lookup answers (it needs the same office as measuring): another role would get a refusal and an empty chip.
    if (!canMeasure || digits.length < 4 || digits.length > 8 || digits === checkedMc.current) return;
    const timer = window.setTimeout(() => {
      checkedMc.current = digits;
      void authority.check(values.brokerMc, values.broker, (name) => setValues((v) => (v.broker.trim() === "" ? { ...v, broker: name } : v)));
    }, 700);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values.brokerMc]);
  const set = (patch: Partial<QuoteValues>) => setValues((v) => ({ ...v, ...patch }));
  const setStop = (i: number, patch: Partial<QuoteStop>) => setValues((v) => ({ ...v, stops: v.stops.map((s, k) => (k === i ? { ...s, ...patch } : s)) }));
  const addStop = () => setValues((v) => ({ ...v, stops: [...v.stops.slice(0, -1), { role: "delivery", address: "", appointment: "" }, v.stops[v.stops.length - 1]!] }));
  const removeStop = (i: number) => setValues((v) => ({ ...v, stops: v.stops.filter((_, k) => k !== i) }));

  const reset = () => {
    draft.discard();
    setValues(BLANK_QUOTE);
    askDraft.discard();
    rateConFileRef.current = null;
    setRateConMeta(null);
    void forgetRateCon(fileKey);
    setQuoteId(null);
    setVersion(null);
    setTried(false);
    setServerErrors({});
    setMessage(null);
    setDone(null);
    setPriced(null);
    manual.current.clear();
    lastRoute.current = "";
    measureSeq.current += 1;
    setMeasure({ state: "idle", text: "" });
  };

  // Clear and the swap can be taken back: what the form held is kept for a few seconds behind an Undo.
  const snapshot = (): Snap => ({ values, quoteId, version, selected, reason, notes, lastRoute: lastRoute.current, measure });
  const restore = (snap: Snap) => {
    // A measure still on its way for the form as it is now must not land on the form as it was.
    measureSeq.current += 1;
    manual.current = new Set(snap.values.manual);
    // A snapshot taken mid-measure has no answer coming any more: measure that route again rather than sit on "Measuring" for good.
    const measuring = snap.measure.state === "busy";
    lastRoute.current = measuring ? "" : snap.lastRoute;
    setMeasure(measuring ? { state: "idle", text: "" } : snap.measure);
    setValues(snap.values);
    setQuoteId(snap.quoteId);
    setVersion(snap.version);
    setSelected(snap.selected);
    setReason(snap.reason);
    setNotes(snap.notes);
  };

  /** Clear, with an Undo. A form with nothing in it is just cleared. `reset` itself is left as it was: Pass and "Quote another" use it too. */
  const clearWithUndo = () => {
    if (!isQuoteDirty(values, BLANK_QUOTE) && quoteId == null) {
      reset();
      return;
    }
    const snap = snapshot();
    reset();
    toast({ text: "Cleared the quote.", ms: 8000, action: { label: "Undo", run: () => restore(snap) } });
  };

  /** Pickup and delivery swapped (the whole run reverses if there are stops between). The times stay in their places; the empty miles are measured again. */
  const swapStops = () => {
    if (locked || values.stops.length < 2) return;
    const snap = snapshot();
    const next = swapRoute(values);
    const clearedTyped = next.manual.length !== values.manual.length;
    measureSeq.current += 1;
    manual.current = new Set(next.manual);
    setValues(next);
    toast({
      text: clearedTyped ? "Swapped pickup and delivery. The empty miles you typed were cleared and will be measured again." : "Swapped pickup and delivery. Empty miles will be measured again.",
      ms: 8000,
      action: { label: "Undo", run: () => restore(snap) }
    });
  };

  // The fast way through a quote: Enter moves on to the next of Pickup, Delivery, Offer and Loaded miles, then to the Book button. Focus only; nothing is pressed.
  const focusAddress = (n: number) => document.querySelector<HTMLElement>(`input[aria-label="Stop ${n} address"]`)?.focus();
  const focusId = (id: string) => document.getElementById(id)?.focus();
  const focusDone = () => document.querySelector<HTMLElement>(".qt-actions button:not([disabled])")?.focus();

  async function reach<T>(call: () => Promise<T>): Promise<T | null> {
    try {
      return await call();
    } catch {
      setBusy(false);
      setMessage(UNREACHABLE);
      return null;
    }
  }

  const book = React.useCallback(async (override: { reason: string; notes: string } | null) => {
    if (!row) return;
    setBusy(true);
    setMessage(null);
    const out = await reach(() => bookQuoteAction(values, { vehicleId: row.truckId, driverId: row.driverId }, override, quoteId, { version, pastOk, hosReason: row.driverId && row.hos.needsReason ? hosReason : null, customerKind: newCustomer && newCustomer.name.trim().toLowerCase() === values.broker.trim().toLowerCase() ? customerKind : null, authorityReason: authorityAsk ? authorityReason : null, saferChecked, creditReason: creditAsk ? creditReason : null }));
    if (!out) return;
    setBusy(false);
    if (out.ok) {
      const file = rateConFileRef.current;
      let attachNote: string | null = null;
      if (file) {
        const keep = new FormData();
        keep.set("loadId", out.loadId);
        keep.set("kind", "rate_con");
        keep.set("file", file);
        try {
          const res = await fetch("/documents/upload", { method: "POST", body: keep });
          const kept = (await res.json().catch(() => null)) as { ok: boolean; error?: string } | null;
          attachNote = kept?.ok
            ? "Rate confirmation PDF attached to load documents."
            : `Load booked, but rate con file was not attached (${kept?.error ?? "upload it under Paperwork"}).`;
        } catch {
          attachNote = "Load booked, but rate con file could not be attached. Upload it under Paperwork.";
        }
      }
      // A quote saved with a rate confirmation on another computer, or before the file was kept: the load says it came from one, so say where the file goes.
      if (!file && (values.rateConPath ?? "").trim() !== "" && rateConMeta?.isRealFile !== false) attachNote = "The rate confirmation file is not on this computer. Attach it to the load under Paperwork.";
      rateConFileRef.current = null;
      setRateConMeta(null);
      void forgetRateCon(fileKey);
      setAsking(false);
      draft.saved();
      askDraft.saved();
      const combinedNote = [out.note, attachNote].filter(Boolean).join(" ") || null;
      setDone({ loadId: out.loadId, loadNumber: out.loadNumber, note: combinedNote, assigned: out.assigned, truck: row.truckName });
      router.refresh();
      return;
    }
    setServerErrors(out.errors ?? {});
    if (out.errors) setTried(true);
    // The server asks for what the form had not: a reason for the verdict, for the driver's hours, or a yes to a pickup already past. The dialog shows each one it needs.
    if (out.newCustomer) setNewCustomer(out.newCustomer);
    if (out.authority) setAuthorityAsk({ mc: out.authority.mc, label: out.authority.label, name: out.authority.name });
    if (out.credit) setCreditAsk({ customer: out.credit.stop.customer, kind: out.credit.stop.kind, message: out.credit.message, canPass: out.credit.canPass });
    if (out.gate || out.hos || out.pastPickup || out.newCustomer || out.authority || out.credit) setAsking(true);
    // The new-customer, authority and credit questions say it all in the dialog; the server's sentence would only repeat it.
    setMessage((out.newCustomer || out.authority || out.credit) && !out.gate && !out.hos && !out.pastPickup ? null : (out.error ?? (out.errors ? "Fix what is marked, then book it." : null)));
  }, [row, values, quoteId, draft, askDraft, router, version, pastOk, hosReason, fileKey, rateConMeta?.isRealFile, newCustomer, customerKind, authorityAsk, authorityReason, saferChecked, creditAsk, creditReason]);

  // What booking this row asks for before it goes: a reason for the verdict, a reason for the driver's hours, a yes to a pickup more than a day past.
  const pickupMs = readQuote(zoned)?.stops[0]?.appointment ?? null;
  const needs = {
    gate: row?.gate ?? null,
    hos: row?.driverId && row.hos.needsReason ? (row.hos.caution.message ?? "This driver's hours need a look.") : null,
    past: pickupMs != null && pickupMs < Date.now() - PAST_PICKUP_MS,
    // Only while the customer box still holds the name the server asked about: picking a close spelling instead answers it.
    customer: newCustomer && newCustomer.name.trim().toLowerCase() === values.broker.trim().toLowerCase() ? newCustomer : null,
    // Only while the MC box still holds the number FMCSA was asked about.
    authority: authorityAsk && authorityAsk.mc === values.brokerMc.replace(/\D/g, "") ? authorityAsk : null,
    // Only while the customer box still names the customer whose credit stopped it.
    credit: creditAsk && creditAsk.customer.trim().toLowerCase() === values.broker.trim().toLowerCase() ? creditAsk : null
  };
  const needsReady = (!needs.gate || (reason !== "" && (reason !== "Other" || notes.trim().length >= 3))) && (!needs.hos || hosReason.trim().length >= 3) && (!needs.past || pastOk) && (!needs.customer || customerKind !== "") && (!needs.authority || authorityReason.trim().length >= 3) && (!needs.credit || (needs.credit.canPass && creditReason.trim().length >= 3));

  const onBook = React.useCallback(() => {
    // Nothing is booked from a row that cannot take it, or by someone who may only look, whichever way it was asked for (the button, Enter, a shortcut).
    if (locked || busy || !row || row.blocked) return;
    // A TONU notice is not a haul: there is nothing to book (the fee is billed on the load that was cancelled).
    if (rateConMeta?.tonuOnly) {
      setMessage("This document is a TONU notice, not a load to haul. Bill the fee on the load that was cancelled, or dismiss the file.");
      return;
    }
    setTried(true);
    setServerErrors({});
    if (!check.ok) {
      setMessage("Fix what is marked, then book it.");
      return;
    }
    const times = missingTimes(values.stops);
    if (Object.keys(times).length > 0) {
      setServerErrors(times);
      setMessage("Add the pickup and delivery times to book it.");
      return;
    }
    if (needs.gate || needs.hos || needs.past) {
      setAsking(true);
      return;
    }
    void book(null);
  }, [locked, busy, row, check.ok, values.stops, needs.gate, needs.hos, needs.past, book, rateConMeta?.tonuOnly]);

  const onSave = React.useCallback(async () => {
    if (locked || busy) return;
    setTried(true);
    if (!check.ok) {
      setMessage("Fix what is marked, then save it.");
      return;
    }
    setBusy(true);
    const out = await reach(() => saveQuoteAction({ ...values, driverId: row?.driverId ?? "" }, quoteId, row?.truckId ?? null, version));
    if (!out) return;
    setBusy(false);
    if (out.ok) {
      setQuoteId(out.id);
      setVersion(out.version);
      // The saved quote reopens under its own key: the dropped file and what was read from it go with it.
      const savedKey = `${fileScope}:quote:${out.id}`;
      if (rateConMeta) await keepRateCon(savedKey, { file: rateConFileRef.current, meta: rateConMeta });
      // A new quote's file was copied to the saved quote's key: the copy under "new" goes, so it is not kept twice.
      if (savedKey !== fileKey) void forgetRateCon(fileKey);
      setMessage(null);
      draft.saved();
      askDraft.saved();
      toast({ text: "Quote saved. It is not on the board until you book it.", tone: "ok" });
      router.replace(`/quote?quote=${out.id}`);
      router.refresh();
    } else {
      setServerErrors(out.errors ?? {});
      setMessage(out.error ?? "Fix what is marked, then save it.");
    }
  }, [locked, busy, check.ok, values, row?.driverId, row?.truckId, quoteId, version, draft, askDraft, toast, router, rateConMeta, fileKey, fileScope]);

  const onOpenPass = React.useCallback(() => {
    if (locked || busy) return;
    setTried(true);
    if (!check.ok) {
      setMessage("Fix what is marked, then pass on it.");
      return;
    }
    setPassing(true);
  }, [locked, busy, check.ok]);

  async function onPass() {
    setBusy(true);
    let id = quoteId;
    if (!id) {
      const saved = await reach(() => saveQuoteAction({ ...values, driverId: row?.driverId ?? "" }, null, row?.truckId ?? null, null));
      if (!saved) {
        setPassing(false);
        return;
      }
      if (!saved.ok) {
        setBusy(false);
        setPassing(false);
        setServerErrors(saved.errors ?? {});
        setMessage(saved.error ?? "Fix what is marked, then pass on it.");
        return;
      }
      id = saved.id;
      setQuoteId(saved.id);
    }
    const passed = id;
    const out = await reach(() => passQuoteAction(passed, passReason, passNotes));
    if (!out) {
      setPassing(false);
      return;
    }
    setBusy(false);
    if (!out.ok) {
      setMessage(out.error);
      return;
    }
    setPassing(false);
    toast({ text: `Passed: ${passReason}. It stays in Saved quotes.`, tone: "ok" });
    reset();
    router.replace("/quote");
    router.refresh();
  }

  // Quick-Paste Broker Parser handler
  const handleApplyPaste = () => {
    const parsed = parseBrokerSnippet(pasteText);
    const updates: Partial<QuoteValues> = {};
    let appliedCount = 0;

    if (parsed.origin || parsed.destination) {
      const newStops = [...values.stops];
      if (parsed.origin && newStops[0]) {
        newStops[0] = { ...newStops[0], address: parsed.origin };
        appliedCount++;
      }
      if (parsed.destination && newStops[newStops.length - 1]) {
        newStops[newStops.length - 1] = { ...newStops[newStops.length - 1], address: parsed.destination };
        appliedCount++;
      }
      updates.stops = newStops;
    }

    if (parsed.offer) {
      updates.offer = parsed.offer;
      appliedCount++;
    }
    if (parsed.weightLbs) {
      updates.weightLbs = parsed.weightLbs;
      appliedCount++;
    }
    if (parsed.trailer) {
      updates.trailer = parsed.trailer;
      appliedCount++;
    }
    if (parsed.brokerMc) {
      updates.brokerMc = parsed.brokerMc;
      appliedCount++;
    }
    if (parsed.poNumber) {
      updates.poNumber = parsed.poNumber;
      appliedCount++;
    }
    if (parsed.loadNumber) {
      updates.loadNumber = parsed.loadNumber;
      appliedCount++;
    }

    if (appliedCount > 0) {
      set(updates);
      toast({
        text: `Extracted ${appliedCount} load fields from text.`,
        tone: "ok"
      });
      setPasteOpen(false);
      setPasteText("");
    } else {
      toast({
        text: "Could not detect load fields. Make sure origin, destination, or rate are present.",
        tone: "bad"
      });
    }
  };

  // Rate Confirmation File Ingestion (unified Quote entry)
  const applyExtractedRateCon = (res: Extract<ReadResult, { ok: true }>, fileName: string, file: File | null, snap: Snap) => {
    const mapped = rateConDraftToQuote(res.draft, values, { fileName });
    // What was on the quote before, so Undo puts the earlier file back (or none) here and in this browser's keeping.
    const priorFile = rateConFileRef.current;
    const priorMeta = rateConMeta;
    setValues(mapped.values);
    manual.current = new Set(mapped.values.manual);
    measureSeq.current += 1;
    rateConFileRef.current = file;
    const lumper = lumperFlag({
      commodity: res.draft.load.commodity ?? res.draft.printed.commodity,
      text: [res.draft.printed.notes ?? "", res.draft.printed.dockTerms ?? "", ...res.draft.printed.accessorials, ...res.draft.stops.map((s) => s.stopNotes ?? "")],
      stops: res.draft.stops.map((s) => ({ stopType: s.stopType, facilityName: s.facilityName }))
    });
    const meta: RateConMeta = {
      fileName,
      isRealFile: file !== null,
      warnings: res.draft.warnings,
      lumper,
      tonuOnly: res.draft.printed.tonuOnly,
      fuelSurchargeIncluded: res.draft.printed.fuelSurchargeIncluded
    };
    setRateConMeta(meta);
    void keepRateCon(fileKey, { file, meta });
    if (res.draft.printed.tonuOnly) {
      toast({ text: "This rate confirmation appears to be a TONU notice.", tone: "bad" });
    } else {
      toast({
        text: `Loaded ${fileName} (${mapped.filledCount} fields filled).${mapped.changed.length > 0 ? ` Changed: ${mapped.changed.join("; ")}.` : ""}`,
        ms: mapped.changed.length > 0 ? 14000 : 8000,
        action: {
          label: "Undo",
          run: () => {
            restore(snap);
            rateConFileRef.current = priorFile;
            setRateConMeta(priorMeta);
            if (priorMeta) void keepRateCon(fileKey, { file: priorFile, meta: priorMeta });
            else void forgetRateCon(fileKey);
          }
        }
      });
    }
  };

  // One read at a time, and none on a quote this person cannot change: a second drop while one is reading would be a second paid read.
  const readingNow = React.useRef(false);
  const handleRateConFile = async (file: File) => {
    if (locked || readingNow.current) return;
    // Said here, before sending: a file over the limit would be refused by the platform with its own error before the desk could explain.
    if (file.size > UPLOAD_MAX_BYTES) {
      toast({ text: rateConRefusal("too_big").text, tone: "bad" });
      return;
    }
    readingNow.current = true;
    setReadingRateCon(true);
    try {
      const snap = snapshot();
      // Always read as the file it is, with its bytes, whatever it is called: only the sample buttons ask for a sample.
      const form = new FormData();
      form.set("file", file);
      const res = await readUploadedRateConAction(form);
      if (res.ok) {
        applyExtractedRateCon(res, file.name, file, snap);
      } else {
        const said = rateConRefusal(res.reason);
        if (said.keepFile) {
          // The file is fine; the reading was not done. It stays with the quote, to go on the load at booking.
          const meta: RateConMeta = { fileName: file.name, isRealFile: true, warnings: [], lumper: null, tonuOnly: false, fuelSurchargeIncluded: null };
          rateConFileRef.current = file;
          setRateConMeta(meta);
          void keepRateCon(fileKey, { file, meta });
          set({ rateConPath: file.name });
        }
        toast({ text: said.text, tone: "bad", ms: 10000 });
      }
    } catch {
      toast({ text: "Could not reach the desk to read that file. Check the connection and try again.", tone: "bad" });
    } finally {
      readingNow.current = false;
      setReadingRateCon(false);
    }
  };

  const handleSampleRateCon = async (sampleName: string) => {
    setReadingRateCon(true);
    try {
      const snap = snapshot();
      const res = await readSampleRateConAction(sampleName);
      if (res.ok) {
        applyExtractedRateCon(res, sampleName, null, snap);
      } else {
        toast({ text: rateConRefusal(res.reason).text, tone: "bad" });
      }
    } catch {
      toast({ text: "Could not read sample rate confirmation.", tone: "bad" });
    } finally {
      setReadingRateCon(false);
    }
  };

  // Copy Brief: three texts for three readers (lib/quote-brief.ts). Only the dispatch note carries our truck and our margin.
  const copyBrief = async (kind: BriefKind) => {
    const text = buildBrief(kind, {
      stops: zoned.stops,
      loadedMiles: values.loadedMiles,
      weightLbs: values.weightLbs,
      trailer: values.trailer,
      offer: values.offer,
      customer: values.broker,
      loadNumber: values.loadNumber,
      poNumber: values.poNumber,
      internal: row ? { truckName: row.truckName, allInPerMile: row.allInPerMile, marginPerMile: row.marginPerMile } : undefined
    });
    try {
      await navigator.clipboard.writeText(text);
      toast({ text: `Copied the ${BRIEF_LABEL[kind].toLowerCase()}.`, tone: "ok" });
    } catch {
      setBriefFallback({ label: BRIEF_LABEL[kind], text });
    }
  };

  // Keyboard navigation shortcuts
  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");

      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        onBook();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void onSave();
        return;
      }
      if (e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        onOpenPass();
        return;
      }

      if (isInput) return;

      if (e.shiftKey && e.key.toUpperCase() === "P") {
        e.preventDefault();
        setPasteOpen(true);
        return;
      }
      if (e.key === "?" || (e.shiftKey && e.key === "/")) {
        e.preventDefault();
        setShortcutsOpen((o) => !o);
        return;
      }
      if (/^[1-9]$/.test(e.key)) {
        const idx = parseInt(e.key, 10) - 1;
        if (displayRows[idx]) {
          setSelected(displayRows[idx].key);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [displayRows, check, row, onBook, onSave, onOpenPass]);

  const err = (k: string) => errors[k];
  const stopCount = values.stops.length;

  if (done) {
    return (
      <div className="tl-card rc-done" role="status">
        <span className="ico ok">
          <Icon name="check" size={22} />
        </span>
        <div className="grow">
          <h3>{done.loadNumber ?? "The load"} is booked on {done.truck}</h3>
          <p className="tl-note">{done.note ?? (done.assigned ? (canSend ? "The driver is on it, not sent yet." : "The driver is on it, not sent yet. Send it from the load.") : "It is on the Dispatch queue, needing a driver.")}</p>
        </div>
        {/* Chris, 2026-11-25: send the offer to the driver's phone from here. The Dispatch queue's own button: the server's send checks, the same audit, "Send anyway" when something is missing. */}
        {done.assigned && canSend ? <SendButton loadId={done.loadId} loadNumber={done.loadNumber ?? "The load"} /> : null}
        <Link className="tl-btn primary" href={`/loads/${done.loadId}`}>
          Open the load
        </Link>
        <button type="button" className="tl-btn" onClick={reset}>
          Quote another
        </button>
      </div>
    );
  }

  const lane = priced?.ok ? priced.fit.lane : null;
  const benchmark: Benchmark = lane ? "lane" : "market";
  const verdict = row ? verdictOf(row, benchmark, Boolean(cautions.marketRate)) : null;
  const bookTo = row ? `${row.truckName}${row.driverName ? ` with ${row.driverName.split(" ")[0]}` : ""}` : "";
  const bookLabel = !row ? "Book it" : row.blocked ? `${row.truckName} cannot accept this load` : row.gate ? "Book with a reason" : `Book on ${bookTo}`;

  // Counter-offer stepper and target handlers
  // Read as the server reads it: "$1,500" and the +$50 button gives $1,550, not $50.
  const currentOfferNum = quoteNumber(values.offer) ?? 0;
  const handleApplyCounter = (val: number) => {
    set({ offer: String(val) });
    toast({ text: `Offer updated to $${val.toLocaleString()}`, tone: "ok" });
  };
  const handleStepOffer = (delta: number) => {
    const updated = Math.max(0, currentOfferNum + delta);
    set({ offer: String(updated) });
  };

  /** Below 1100 px the verdict sits under the form; the bar keeps its headline in view and this takes you to the rest. */
  const jumpToVerdict = () => {
    if (typeof window !== "undefined" && window.innerWidth <= 1100) {
      document.getElementById("qt-verdict")?.scrollIntoView({
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
        block: "start"
      });
    } else {
      const evalPane = document.querySelector(".qt-pane-eval");
      if (evalPane) evalPane.scrollTo({ top: 0, behavior: "smooth" });
    }
  };

  return (
    <div className="qt-cockpit">
      {/* ── Top Command Bar ──────────────────────────────────────────────────────── */}
      <div className="qt-cmd-strip">
        <div className="t-seg t-views" role="tablist" aria-label="Quoting view">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "terminal"}
            className="t-view"
            onClick={() => setViewMode("terminal")}>
            Quote
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "saved"}
            className="t-view"
            onClick={() => setViewMode("saved")}>
            Saved quotes
            {list.total > 0 ? <em>{list.total}</em> : null}
          </button>
        </div>

        <div className="qt-cmd-actions">
          <button
            type="button"
            className="tl-btn sm"
            onClick={() => setPasteOpen(true)}
            title="Paste load text from email, DAT, or chat (Shift+P)">
            <Icon name="message" size={14} />
            <span>Quick paste</span>
          </button>

          <details className="menu">
            <summary
              className="tl-btn ghost sm"
              title="Upload or drop a rate confirmation PDF or image to fill this quote">
              <Icon name="document" size={14} />
              <span>{readingRateCon ? "Reading PDF…" : "Rate con PDF"}</span>
            </summary>
            <div
              className="menu-pop"
              onClick={(e) => {
                const menu = e.currentTarget.closest("details");
                if (menu) menu.open = false;
              }}>
              <button
                type="button"
                disabled={readingRateCon || locked}
                onClick={() => rateConInputRef.current?.click()}>
                Upload PDF or image
              </button>
              {samples ? (
                <>
                  <button
                    type="button"
                    disabled={readingRateCon || locked}
                    onClick={() => void handleSampleRateCon("RC-AFB-482913_dallas-to-houston_cargo-van.pdf")}>
                    Sample: Acme ($800)
                  </button>
                  <button
                    type="button"
                    disabled={readingRateCon || locked}
                    onClick={() => void handleSampleRateCon("RC-RDL-77315_fort-worth-waco-austin_box-truck.pdf")}>
                    Sample: Redline ($640, 3 stops)
                  </button>
                </>
              ) : null}
            </div>
          </details>
          <input
            ref={rateConInputRef}
            type="file"
            accept="application/pdf,image/png,image/jpeg,image/webp"
            style={{ display: "none" }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleRateConFile(f);
              e.target.value = "";
            }}
          />

          <details className="menu qt-brief">
            <summary className="tl-btn ghost sm" title="Copy a ready-written brief of this quote">
              <Icon name="copy" size={14} />
              <span>Copy brief</span>
            </summary>
            <div
              className="menu-pop"
              onClick={(e) => {
                const menu = e.currentTarget.closest("details");
                if (menu) menu.open = false;
              }}>
              {(["customer", "driver", "dispatch"] as const).map((kind) => (
                <button key={kind} type="button" title={kind === "dispatch" ? "Includes our truck and margin. For the team, not the customer." : undefined} onClick={() => void copyBrief(kind)}>
                  {BRIEF_LABEL[kind]}
                </button>
              ))}
            </div>
          </details>

          <button
            type="button"
            className="tl-btn ghost sm"
            onClick={() => setShortcutsOpen(true)}
            title="Keyboard shortcuts (?)">
            <Icon name="help" size={14} />
          </button>

          <button
            type="button"
            className="tl-btn ghost sm"
            onClick={clearWithUndo}
            title="Clear form and start a new quote (Undo stays for a few seconds)">
            Clear
          </button>
        </div>
      </div>

      <div className="qt-bar">
        {row && verdict ? (
          <>
            <span className="qt-bar-word" data-tone={verdict.tone}>{verdict.word}</span>
            <span className="qt-bar-fact">{perMile(row.allInPerMile)} all-in</span>
            <span className="qt-bar-fact">{verdict.sentence}</span>
          </>
        ) : (
          <span className="qt-bar-fact">{pricing ? "Pricing…" : "Type the offer and the loaded miles to price it."}</span>
        )}
        <button type="button" className="tl-btn ghost qt-bar-jump" onClick={jumpToVerdict}>
          Verdict
        </button>
      </div>

      <div className="qt">
        {/* ── View 1: Saved Quotes List (Full Width) ─────────────────────────────── */}
        {viewMode === "saved" ? (
        <section className="qt-quotes" style={{ marginTop: 0 }}>
          <div className="rc-list-head">
            <h2 className="rc-eyebrow">Saved quotes</h2>
            <span className="tl-sub">{list.total === 0 ? "" : `${list.total} ${listStatus === "all" ? "in all" : listStatus === "past" ? "with the pickup gone by" : listStatus}`}</span>
          </div>
          <div className="qt-list-tools">
            <div className="t-seg" role="group" aria-label="Which quotes">
              {(["open", "past", "passed", "all"] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  aria-pressed={listStatus === s}
                  onClick={() => {
                    setListStatus(s);
                    refilter(listQuery, s);
                  }}>
                  {s === "open" ? "Open" : s === "past" ? "Pickup passed" : s === "passed" ? "Passed" : "All"}
                </button>
              ))}
            </div>
            <input
              className="qt-list-search"
              type="search"
              value={listQuery}
              placeholder="Search a lane, customer, load number or truck"
              aria-label="Search saved quotes"
              onChange={(e) => {
                setListQuery(e.target.value);
                refilter(e.target.value, listStatus);
              }}
            />
          </div>
          {quotes.length === 0 ? (
            <p className="tl-note">{listQuery.trim() !== "" || listStatus !== "open" ? "No quote matches that." : "Nothing saved. A quote you save waits off the board until you book it."}</p>
          ) : (
            <div className="dt-wrap qt-scroll">
              <table className="tl-table" aria-label="Saved quotes">
                <thead>
                  <tr>
                    <th>Lane</th>
                    <th>Customer</th>
                    <th className="num">Offer</th>
                    <th className="num">Loaded</th>
                    <th>Pickup</th>
                    <th>Outcome</th>
                    <th>Saved</th>
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {quotes.map((q) => (
                    <tr key={q.id} className={q.id === quoteId ? "qt-on" : undefined}>
                      <td>
                        <b>{q.lane}</b>
                      </td>
                      <td>{q.broker ?? "—"}</td>
                      <td className="num">{usd(q.offer, 0)}</td>
                      <td className="num">{miles(q.loadedMiles)}</td>
                      <td>{q.pickupAt ? shortDate(q.pickupAt) : "—"}</td>
                      <td>
                        {q.passedFor ? (
                          <span className="tl-chip muted">{`Passed · ${q.passedFor}`}</span>
                        ) : q.pickupAt && new Date(q.pickupAt).getTime() < Date.now() ? (
                          // Marked only: the quote stays open until someone passes on it or books it.
                          <span className="tl-chip warn">Pickup passed</span>
                        ) : (
                          <span className="tl-chip info">Open</span>
                        )}
                      </td>
                      <td>{shortDate(q.savedAt)}</td>
                      <td>
                        <div className="row-actions">
                          <Link className="tl-btn sm" href={`/quote?quote=${q.id}`}>
                            Reopen
                          </Link>
                          <Link className="tl-btn ghost sm" href={`/quote?like=${q.id}`}>
                            Quote like this
                          </Link>
                          {/* Only someone who can change quotes, and only an open one: a passed quote is the decision on the record (the server refuses it too). */}
                          {canWrite && !q.passedFor ? (
                            <button type="button" className="tl-btn ghost sm" onClick={() => setDiscarding({ id: q.id, lane: q.lane, broker: q.broker ?? null })}>
                              Discard
                            </button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <ConfirmDialog
            open={discarding != null}
            onClose={() => setDiscarding(null)}
            eyebrow="Saved quotes"
            title="Throw away this quote?"
            confirmLabel="Throw it away"
            destructive
            onConfirm={async () => {
              const q = discarding;
              if (!q) return;
              const out = await reach(() => discardQuoteAction(q.id));
              setDiscarding(null);
              if (out?.ok) {
                // Its file has no quote to go with any more.
                void forgetRateCon(`${fileScope}:quote:${q.id}`);
                if (q.id === quoteId) {
                  setQuoteId(null);
                  setVersion(null);
                }
                router.refresh();
                toast({ text: "Quote thrown away.", tone: "ok" });
              } else if (out) toast({ text: out.error, tone: "bad" });
            }}>
            {discarding ? (
              <p>
                The quote for <b>{discarding.lane}</b>
                {discarding.broker ? ` (${discarding.broker})` : ""} is kept in the audit trail, but it cannot be opened again.
              </p>
            ) : null}
          </ConfirmDialog>
          {list.rows.length < list.total ? (
            <button type="button" className="tl-btn ghost sm u-mt8" onClick={() => refilter(listQuery, listStatus, true)}>
              {`Show more (${list.total - list.rows.length} left)`}
            </button>
          ) : null}
        </section>
      ) : (
        /* ── View 2: Split Quoting Terminal (Cockpit Mode) ──────────────────────── */
        <div id="qt-workspace" className="qt-workspace">
          {/* ── Left Pane: Load Details & Deal Entry ────────────────────────────── */}
          <div
            className="qt-pane-entry"
            style={{ width: `${entryWidth}px` }}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes("Files")) {
                // Always taken (a file dropped and not taken would open in the tab, leaving the quote); offered only to someone who can change this quote.
                e.preventDefault();
                setDraggingFile(!locked);
              }
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                setDraggingFile(false);
              }
            }}
            onDrop={(e) => {
              if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                e.preventDefault();
                setDraggingFile(false);
                const file = e.dataTransfer.files[0];
                if (file && !locked && !readingRateCon) void handleRateConFile(file);
              }
            }}>
            {draggingFile ? (
              <div className="qt-drop-overlay">
                <Icon name="document" size={32} />
                <b>Drop rate confirmation PDF here</b>
                <span>Fills stops, offer, equipment and references</span>
              </div>
            ) : null}
            {!canWrite ? (
              <p className="tl-note warn" role="status">
                You can price a quote here, but saving, booking and passing need a dispatcher role. Ask an admin to change your role in Settings.
              </p>
            ) : null}
            {readOnly ? (
              <p className="tl-note warn" role="status">
                This quote was passed on ({initial!.passedFor}). It is kept as it was said. <Link href={`/quote?like=${initial!.id}`}>Quote like this</Link> to start a new one from it.
              </p>
            ) : null}

            {isQuoteDirty(values, initial?.values ?? BLANK_QUOTE) ? <DraftNote draft={draft} what="this quote" /> : null}

            {rateConMeta ? (
              <section className="tl-card" aria-label="Loaded rate confirmation" style={{ padding: "10px 14px", overflow: "hidden" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                  <div style={{ minWidth: 0, flex: "1 1 0%" }}>
                    <span className="tl-chip ok" style={{ maxWidth: "100%", whiteSpace: "normal", overflowWrap: "anywhere" }}>
                      {rateConMeta.isRealFile ? "PDF attached on booking" : "Sample rate con"}
                    </span>
                    <div
                      className="tl-sub"
                      title={rateConMeta.fileName}
                      style={{ marginTop: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {rateConMeta.fileName}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="tl-btn ghost sm"
                    style={{ flexShrink: 0 }}
                    onClick={() => {
                      rateConFileRef.current = null;
                      setRateConMeta(null);
                      void forgetRateCon(fileKey);
                      set({ rateConPath: "" });
                    }}>
                    Dismiss
                  </button>
                </div>
                {rateConMeta.tonuOnly ? (
                  <p className="tl-note warn" role="alert" style={{ marginTop: 8, overflowWrap: "anywhere" }}>
                    This document reads as a TONU notice, not an active haul.
                  </p>
                ) : null}
                {rateConMeta.lumper ? (
                  <p className="tl-note warn" role="note" data-testid="lumper-flag" style={{ marginTop: 8, overflowWrap: "anywhere" }}>
                    <strong>{rateConMeta.lumper.kind === "stated" ? "Lumper" : "Lumper likely"}.</strong> {rateConMeta.lumper.text}
                  </p>
                ) : null}
                {rateConMeta.fuelSurchargeIncluded ? (
                  <p className="tl-sub" style={{ marginTop: 6, overflowWrap: "anywhere" }}>
                    Printed rate includes {usd(rateConMeta.fuelSurchargeIncluded, 2)} fuel surcharge.
                  </p>
                ) : null}
                {rateConMeta.warnings.length > 0 ? (
                  <ul style={{ margin: "6px 0 0", paddingLeft: 18, overflowWrap: "anywhere" }}>
                    {rateConMeta.warnings.map((w, idx) => (
                      <li key={idx} className="tl-sub">
                        {w}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ) : null}

            {/* 1. Route Section */}
            <section className="tl-card">
              <h2>Route</h2>
              {err("stops") ? <p className="th-err" role="alert">{err("stops")}</p> : null}
              <ol className="qt-stops">
                {values.stops.map((s, i) => {
                  const first = i === 0;
                  const last = i === stopCount - 1;
                  return (
                    <React.Fragment key={i}>
                      <li className="qt-stop">
                        {first || last ? (
                          <span className="qt-role">{first ? "Pickup" : "Delivery"}</span>
                        ) : (
                          <select aria-label={`Stop ${i + 1} is a`} value={s.role} onChange={(e) => setStop(i, { role: e.target.value as QuoteStop["role"] })}>
                            <option value="pickup">Pickup</option>
                            <option value="delivery">Delivery</option>
                          </select>
                        )}
                        <label className="tl-field qt-addr">
                          <span className="db-sr-only">Stop {i + 1} address</span>
                          <AddressInput
                            label={`Stop ${i + 1} address`}
                            value={s.address}
                            placeholder={first ? "Dallas, TX" : last ? "Atlanta, GA" : "City, ST"}
                            onChange={(text) => setStop(i, { address: text, zone: null })}
                            onEnter={() => (last ? focusId("qt-offer") : focusAddress(i + 2))}
                            invalid={!!err(`stop${i}`)}
                            suggest={canMeasure}
                          />
                          {err(`stop${i}`) ? <span className="th-err">{err(`stop${i}`)}</span> : first && !canMeasure ? <span className="th-hint">Place suggestions are for dispatch and billing. Type the city and state.</span> : null}
                        </label>
                        <label className="tl-field qt-when">
                          <span className="db-sr-only">Stop {i + 1} time, {clockName(zoneAt(i) ?? undefined)}</span>
                          <DateInput type="datetime-local" value={s.appointment} onChange={(e) => setStop(i, { appointment: e.target.value })} aria-invalid={err(`stop${i}Time`) ? true : undefined} />
                          {/* The dock's own clock, as the rate confirmation prints it. */}
                          {zoneAt(i) ? <span className="tl-sub qt-zone" aria-hidden="true">{zoneAbbr(zoneAt(i))} at the dock</span> : null}
                          {err(`stop${i}Time`) ? <span className="th-err">{err(`stop${i}Time`)}</span> : null}
                        </label>
                        {!first && !last ? (
                          <button type="button" className="tl-btn ghost sm" aria-label={`Remove stop ${i + 1}`} onClick={() => removeStop(i)}>
                            <Icon name="close" size={14} />
                          </button>
                        ) : (
                          <span />
                        )}
                      </li>
                      <li style={{ listStyle: "none", marginTop: 2, marginBottom: 4 }}>
                        <details className="qt-more" open={Boolean(s.facility || s.contactName || s.contactPhone || s.notes || s.appointmentEnd || s.refs) || undefined}>
                          <summary className="tl-sub">Stop {i + 1} details (facility, closes, refs, contact &amp; notes)</summary>
                          <div className="qt-grid u-mt6">
                            <label className="tl-field">
                              Closes ({clockName(zoneAt(i) ?? undefined)})
                              <DateInput type="datetime-local" value={s.appointmentEnd ?? ""} onChange={(e) => setStop(i, { appointmentEnd: e.target.value })} aria-invalid={err(`stop${i}TimeEnd`) ? true : undefined} />
                              {err(`stop${i}TimeEnd`) ? <span className="th-err">{err(`stop${i}TimeEnd`)}</span> : null}
                            </label>
                            <label className="tl-field">
                              Reference numbers
                              <input value={s.refs ?? ""} placeholder="Comma-separated" onChange={(e) => setStop(i, { refs: e.target.value })} autoComplete="off" aria-invalid={err(`stop${i}Refs`) ? true : undefined} />
                              {err(`stop${i}Refs`) ? <span className="th-err">{err(`stop${i}Refs`)}</span> : null}
                            </label>
                            <label className="tl-field">
                              Facility
                              <input value={s.facility ?? ""} onChange={(e) => setStop(i, { facility: e.target.value })} autoComplete="off" />
                            </label>
                            <label className="tl-field">
                              Contact
                              <input value={s.contactName ?? ""} onChange={(e) => setStop(i, { contactName: e.target.value })} autoComplete="off" />
                            </label>
                            <label className="tl-field">
                              Phone
                              <input value={s.contactPhone ?? ""} inputMode="tel" onChange={(e) => setStop(i, { contactPhone: e.target.value })} autoComplete="off" />
                            </label>
                            <label className="tl-field">
                              Stop notes
                              <input value={s.notes ?? ""} onChange={(e) => setStop(i, { notes: e.target.value })} autoComplete="off" />
                            </label>
                          </div>
                        </details>
                      </li>
                      {first && stopCount >= 2 ? (
                        <li className="qt-swap">
                          <button type="button" className="tl-btn ghost sm" aria-label="Swap pickup and delivery" title="Swap pickup and delivery" disabled={locked} onClick={swapStops}>
                            <Icon name="swap" size={14} />
                          </button>
                        </li>
                      ) : null}
                    </React.Fragment>
                  );
                })}
              </ol>
              <div className="qt-stops-foot">
                <button type="button" className="tl-btn sm" onClick={addStop}>
                  Add a stop
                </button>
                <span className="tl-sub">Times are each dock&apos;s local time, as the rate confirmation prints them. Needed to book it, not to price it.</span>
              </div>
            </section>

            {/* 2. The Deal Section */}
            <section className="tl-card">
              <h2>The deal</h2>
              <div className="qt-grid">
                <label className="tl-field th-field">
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span>Customer</span>
                    {customer?.slowPay?.overdueCount ? (
                      <span className="tl-chip bad" title={`${customer.slowPay.overdueCount} invoice(s) past due (${customer.slowPay.overdueBalance.toLocaleString()})`}>
                        {customer.slowPay.overdueCount} overdue (${customer.slowPay.overdueBalance.toLocaleString()})
                      </span>
                    ) : customer?.slowPay?.isSlowPay ? (
                      <span className="tl-chip warn" title={`Takes an average of ${customer.slowPay.avgDaysToPay} days to pay`}>
                        Slow pay (avg {customer.slowPay.avgDaysToPay}d)
                      </span>
                    ) : customer?.slowPay?.avgDaysToPay != null ? (
                      <span className="tl-chip ok" title={`Average pay time: ${customer.slowPay.avgDaysToPay} days`}>
                        Avg {customer.slowPay.avgDaysToPay}d pay
                      </span>
                    ) : null}
                  </div>
                  <input list="qt-brokers" value={values.broker} onChange={(e) => set({ broker: e.target.value })} autoComplete="off" />
                  <datalist id="qt-brokers">
                    {brokers.map((b) => (
                      <option key={b.name} value={b.name} />
                    ))}
                  </datalist>
                  {customer && filledFrom === customer.name ? (
                    <span className="th-hint">{`From ${customer.name}'s record${customer.payTermsDays != null ? `: net ${customer.payTermsDays}` : ""}${customer.mc ? `, MC ${customer.mc}` : ""}. Type over anything.`}</span>
                  ) : customer ? (
                    <span className="th-hint">On your customers. Add their MC and terms on their page and they fill in here.</span>
                  ) : values.broker.trim() !== "" ? (
                    <span className="th-hint">
                      Not on your customers yet. <Link href="/customers/new">Add them</Link> to fill their MC and terms next time.
                    </span>
                  ) : null}
                </label>
                <Money label="Offer" unit="$" value={values.offer} error={err("offer")} onChange={(v) => set({ offer: v })} note={grossNote(values.offer, values.loadedMiles)} onEnter={() => focusId("qt-loaded")} />
                <div className="th-field">
                  <label htmlFor="qt-fsc">Fuel surcharge</label>
                  <div className="th-input">
                    <input id="qt-fsc" inputMode="decimal" value={values.fsc} autoComplete="off" onChange={(e) => set({ fsc: e.target.value })} aria-invalid={err("fsc") ? true : undefined} />
                    <div className="t-seg" role="group" aria-label="Surcharge unit">
                      <button type="button" aria-pressed={values.fscUnit === "percent"} onClick={() => set({ fscUnit: "percent" })}>
                        %
                      </button>
                      <button type="button" aria-pressed={values.fscUnit === "per_mile"} onClick={() => set({ fscUnit: "per_mile" })}>
                        $ a mile
                      </button>
                    </div>
                  </div>
                  {err("fsc") ? <span className="th-err">{err("fsc")}</span> : null}
                </div>
                <Money label="Market rate" unit="$ total" value={values.marketRate} error={err("marketRate")} caution={cautions.marketRate} onChange={(v) => set({ marketRate: v })} hint="Blank uses recent lane history." />
                <Money label="Pay terms" unit="days" value={values.payTermsDays} error={err("payTermsDays")} onChange={(v) => set({ payTermsDays: v })} hint="Saved with the load for invoice." />
                <Money label="Factoring fee" unit="%" value={values.factoringPct} error={err("factoringPct")} caution={cautions.factoringPct} onChange={(v) => set({ factoringPct: v })} hint="Blank uses truck's own." />
                <Money label="Fuel price" unit="$ a gallon" value={values.fuelPrice} error={err("fuelPrice")} onChange={(v) => set({ fuelPrice: v, fuelSource: v.trim() === "" ? "" : "typed" })} hint="Filled with weekly price." />
              </div>
              {/* The regional price comes through /fuel/eia, which is for people who quote or keep the figures; anyone else types a price or leaves the truck's own. */}
              {canFuel ? <LiveFuelPrice fuel="diesel" origin={values.stops[0]?.address ?? ""} destination={values.stops[values.stops.length - 1]?.address ?? ""} typed={values.fuelPrice} onUse={(price) => set({ fuelPrice: price, fuelSource: "regional" })} auto autoFilled={values.fuelSource === "regional"} /> : null}
              <details className="qt-more" open={paperOpen || undefined} onToggle={(e) => setPaperOpen((e.currentTarget as HTMLDetailsElement).open)}>
                <summary>Customer paperwork</summary>
                <div className="qt-grid">
                  <label className="tl-field">
                    MC number (brokers and carriers)
                    <input
                      value={values.brokerMc}
                      onChange={(e) => {
                        authority.reset();
                        set({ brokerMc: e.target.value });
                      }}
                      onBlur={() => {
                        if (canMeasure) void authority.check(values.brokerMc, values.broker, (name) => setValues((v) => (v.broker.trim() === "" ? { ...v, broker: name } : v)));
                      }}
                      inputMode="numeric"
                      autoComplete="off"
                      aria-invalid={err("brokerMc") ? true : undefined}
                    />
                    {err("brokerMc") ? <span className="th-err" role="alert">{err("brokerMc")}</span> : null}
                    <AuthorityStatus busy={authority.busy} result={authority.result} />
                    {authority.result?.state === "unavailable" ? (
                      // FMCSA did not answer: the booking says "not checked", and the person's own check on SAFER goes on the record beside it.
                      <span className="tl-check">
                        <input type="checkbox" checked={saferChecked} onChange={(e) => setSaferChecked(e.target.checked)} /> I checked it on SAFER
                      </span>
                    ) : null}
                  </label>
                  <label className="tl-field">
                    Customer&apos;s load number
                    <input value={values.loadNumber} onChange={(e) => set({ loadNumber: e.target.value })} autoComplete="off" />
                  </label>
                  <label className="tl-field">
                    Rate con #
                    <input value={values.rateConNumber ?? ""} onChange={(e) => set({ rateConNumber: e.target.value })} autoComplete="off" />
                  </label>
                  <label className="tl-field">
                    PRO #
                    <input value={values.proNumber ?? ""} onChange={(e) => set({ proNumber: e.target.value })} autoComplete="off" />
                  </label>
                  <label className="tl-field">
                    BOL #
                    <input value={values.bolNumber ?? ""} onChange={(e) => set({ bolNumber: e.target.value })} autoComplete="off" />
                  </label>
                  <label className="tl-field">
                    PO number
                    <input value={values.poNumber} onChange={(e) => set({ poNumber: e.target.value })} autoComplete="off" />
                  </label>
                  <label className="tl-field">
                    Phone
                    <input value={values.brokerPhone} onChange={(e) => set({ brokerPhone: e.target.value })} inputMode="tel" autoComplete="off" aria-invalid={err("brokerPhone") ? true : undefined} />
                    {err("brokerPhone") ? <span className="th-err" role="alert">{err("brokerPhone")}</span> : null}
                  </label>
                  <label className="tl-field">
                    Email
                    <input value={values.brokerEmail} onChange={(e) => set({ brokerEmail: e.target.value })} inputMode="email" autoComplete="off" aria-invalid={err("brokerEmail") ? true : undefined} />
                    {err("brokerEmail") ? <span className="th-err" role="alert">{err("brokerEmail")}</span> : null}
                  </label>
                </div>
              </details>
            </section>

            {/* 3. Miles Section */}
            <section className="tl-card">
              <h2>Miles & Deadhead</h2>
              {measure.text ? (
                <p className={`tl-note${measure.state === "error" ? " warn" : ""}`} role="status" style={{ marginBottom: 10 }}>
                  {measure.text}
                  {measure.state === "error" ? (
                    <>
                      {" "}
                      <button type="button" className="tl-btn ghost sm" onClick={() => setRemeasure((n) => n + 1)}>
                        Measure again
                      </button>
                    </>
                  ) : null}
                </p>
              ) : null}
              <div className="qt-grid">
                <Money label="Loaded" unit="miles" value={values.loadedMiles} error={err("loadedMiles")} onChange={(v) => typedMiles("loadedMiles", v)} onEnter={focusDone} />
                <Money label="Empty to the pickup" unit="miles" value={values.emptyToPickup} error={err("emptyToPickup")} onChange={(v) => typedMiles("emptyToPickup", v)} hint="Each truck with a base is measured below." />
                <Money label="Empty home after" unit="miles" value={values.emptyHome} error={err("emptyHome")} onChange={(v) => typedMiles("emptyHome", v)} />
                <Money
                  label="Drive time, loaded miles"
                  unit="hours"
                  value={values.loadedHours}
                  error={err("loadedHours")}
                  onChange={(v) => {
                    if (v.trim() === "") {
                      manual.current.delete("loadedHours");
                      lastRoute.current = "";
                      setRemeasure((n) => n + 1);
                    } else manual.current.add("loadedHours");
                    set({ loadedHours: v });
                  }}
                  hint={manual.current.has("loadedHours") ? "Typed by you. Blank hands to map." : values.loadedHours.trim() === "" ? "Blank assumes 50 mph." : "Measured on road."}
                />
              </div>
              <div className="th-field qt-after" role="group" aria-label="After the delivery">
                <span className="th-label">After the delivery</span>
                <div className="t-seg">
                  {(
                    [
                      ["home", "Back to truck's base"],
                      ["load", "A load back covers home"],
                      ["elsewhere", "Somewhere else (type miles)"]
                    ] as const
                  ).map(([key, text]) => {
                    const now = values.loadBack ? "load" : manual.current.has("emptyHome") ? "elsewhere" : "home";
                    return (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={now === key}
                        onClick={() => {
                          if (key === "load") set({ loadBack: true });
                          else {
                            set({ loadBack: false });
                            if (key === "home") typedMiles("emptyHome", "");
                            else document.getElementById("qt-empty-home-after")?.focus();
                          }
                        }}>
                        {text}
                      </button>
                    );
                  })}
                </div>
              </div>
            </section>

            {/* 4. Equipment Specs & Advanced Section */}
            <section className="tl-card">
              <details className="qt-more qt-spec" open={specOpen || undefined} onToggle={(e) => setSpecOpen((e.currentTarget as HTMLDetailsElement).open)}>
                <summary>
                  Load specs & equipment <span className="tl-sub">Weight, size, trailer, accessorials.</span>
                </summary>
                <div className="qt-grid">
                  <label className="tl-field">
                    Commodity
                    <input value={values.commodity ?? ""} onChange={(e) => set({ commodity: e.target.value })} autoComplete="off" />
                  </label>
                  <label className="tl-field">
                    Pieces
                    <input inputMode="numeric" value={values.pieceCount ?? ""} onChange={(e) => set({ pieceCount: e.target.value })} autoComplete="off" aria-invalid={err("pieceCount") ? true : undefined} />
                    {err("pieceCount") ? <span className="th-err">{err("pieceCount")}</span> : null}
                  </label>
                  <label className="tl-field">
                    Pallets
                    <input inputMode="numeric" value={values.palletCount ?? ""} onChange={(e) => set({ palletCount: e.target.value })} autoComplete="off" aria-invalid={err("palletCount") ? true : undefined} />
                    {err("palletCount") ? <span className="th-err">{err("palletCount")}</span> : null}
                  </label>
                  <Money label="Weight" unit="lb" value={values.weightLbs} error={err("weightLbs")} onChange={(v) => set({ weightLbs: v })} />
                  <Money label="Length" unit="ft" value={values.lengthFt} error={err("lengthFt")} onChange={(v) => set({ lengthFt: v })} />
                  <Money label="Width" unit="ft" value={values.widthFt} error={err("widthFt")} onChange={(v) => set({ widthFt: v })} />
                  <Money label="Height" unit="in" value={values.heightIn} error={err("heightIn")} onChange={(v) => set({ heightIn: v })} />
                  <label className="tl-field">
                    Trailer
                    <select value={values.trailer} onChange={(e) => set({ trailer: e.target.value })}>
                      <option value="">Not stated</option>
                      {TRAILER_TYPES.map((t) => (
                        <option key={t.value} value={t.value}>
                          {t.label}
                        </option>
                      ))}
                      {values.trailer && !TRAILER_TYPES.some((t) => t.value === values.trailer) ? <option value={values.trailer}>{values.trailer}</option> : null}
                    </select>
                  </label>
                  <label className="tl-field">
                    Min truck year
                    <input inputMode="numeric" maxLength={4} value={values.minTruckYear ?? ""} onChange={(e) => set({ minTruckYear: e.target.value })} placeholder="Any" autoComplete="off" aria-invalid={err("minTruckYear") ? true : undefined} />
                    {err("minTruckYear") ? <span className="th-err">{err("minTruckYear")}</span> : null}
                  </label>
                  <label className="tl-field">
                    Min trailer year
                    <input inputMode="numeric" maxLength={4} value={values.minTrailerYear ?? ""} onChange={(e) => set({ minTrailerYear: e.target.value })} placeholder="Any" autoComplete="off" aria-invalid={err("minTrailerYear") ? true : undefined} />
                    {err("minTrailerYear") ? <span className="th-err">{err("minTrailerYear")}</span> : null}
                  </label>
                  <label className="tl-field">
                    Reefer set temp (°F)
                    <input inputMode="decimal" value={values.reeferSetTempF ?? ""} onChange={(e) => set({ reeferSetTempF: e.target.value })} autoComplete="off" aria-invalid={err("reeferSetTempF") ? true : undefined} />
                    {err("reeferSetTempF") ? <span className="th-err">{err("reeferSetTempF")}</span> : null}
                  </label>
                  <label className="tl-field">
                    Reefer min (°F)
                    <input inputMode="decimal" value={values.reeferMinF ?? ""} onChange={(e) => set({ reeferMinF: e.target.value })} autoComplete="off" aria-invalid={err("reeferMinF") ? true : undefined} />
                    {err("reeferMinF") ? <span className="th-err">{err("reeferMinF")}</span> : null}
                  </label>
                  <label className="tl-field">
                    Reefer max (°F)
                    <input inputMode="decimal" value={values.reeferMaxF ?? ""} onChange={(e) => set({ reeferMaxF: e.target.value })} autoComplete="off" aria-invalid={err("reeferMaxF") ? true : undefined} />
                    {err("reeferMaxF") ? <span className="th-err">{err("reeferMaxF")}</span> : null}
                  </label>
                  <label className="tl-field">
                    Reefer mode
                    <select value={values.reeferMode ?? ""} onChange={(e) => set({ reeferMode: e.target.value })}>
                      <option value="">Not set</option>
                      {REEFER_MODES.map((m) => (
                        <option key={m} value={m}>
                          {m === "continuous" ? "Continuous" : "Cycle"}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="tl-field">
                    Hazmat class
                    <select value={values.hazmatClass} onChange={(e) => set({ hazmatClass: e.target.value })} aria-invalid={err("hazmatClass") ? true : undefined}>
                      <option value="">Not hazmat</option>
                      {HAZMAT_CLASSES.map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.label}
                        </option>
                      ))}
                      {values.hazmatClass !== "" && !HAZMAT_CLASSES.some((c) => c.value === values.hazmatClass) ? <option value={values.hazmatClass}>{values.hazmatClass}</option> : null}
                    </select>
                  </label>
                  <label className="tl-field">
                    Hazmat UN #
                    <input value={values.hazmatUnNumber ?? ""} onChange={(e) => set({ hazmatUnNumber: e.target.value })} autoComplete="off" />
                  </label>
                  <label className="tl-field">
                    Hazmat packing group
                    <select value={values.hazmatPackingGroup ?? ""} onChange={(e) => set({ hazmatPackingGroup: e.target.value })}>
                      <option value="">Not set</option>
                      {PACKING_GROUPS.map((g) => (
                        <option key={g} value={g}>
                          {g}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="tl-field">
                    Hazmat emergency phone
                    <input inputMode="tel" value={values.hazmatEmergencyPhone ?? ""} onChange={(e) => set({ hazmatEmergencyPhone: e.target.value })} autoComplete="off" aria-invalid={err("hazmatEmergencyPhone") ? true : undefined} />
                    {err("hazmatEmergencyPhone") ? <span className="th-err">{err("hazmatEmergencyPhone")}</span> : null}
                  </label>
                  <label className="tl-field">
                    Detention free (min)
                    <input inputMode="numeric" value={values.detentionFreeMinutes ?? ""} onChange={(e) => set({ detentionFreeMinutes: e.target.value })} autoComplete="off" aria-invalid={err("detentionFreeMinutes") ? true : undefined} />
                    {err("detentionFreeMinutes") ? <span className="th-err">{err("detentionFreeMinutes")}</span> : null}
                  </label>
                  <label className="tl-field">
                    Detention rate ($/hr)
                    <input inputMode="decimal" value={values.detentionHourlyRate ?? ""} onChange={(e) => set({ detentionHourlyRate: e.target.value })} autoComplete="off" aria-invalid={err("detentionHourlyRate") ? true : undefined} />
                    {err("detentionHourlyRate") ? <span className="th-err">{err("detentionHourlyRate")}</span> : null}
                  </label>
                </div>
                {values.hazmatClass || values.hazmatUnNumber || values.hazmatPackingGroup ? (
                  <p className="tl-note warn u-mt8">
                    Check the driver&apos;s H endorsement (49 CFR 383.93).{cautions.hazmat ? ` ${cautions.hazmat}` : ""}
                  </p>
                ) : cautions.hazmat ? (
                  <p className="tl-note warn u-mt8">{cautions.hazmat}</p>
                ) : null}
                <div className="qt-needs">
                  <label className="tl-check">
                    <input type="checkbox" checked={values.requiresLiftgate} onChange={(e) => set({ requiresLiftgate: e.target.checked })} /> Liftgate needed
                  </label>
                  <label className="tl-check">
                    <input type="checkbox" checked={values.requiresRamp} onChange={(e) => set({ requiresRamp: e.target.checked })} /> Ramp needed
                  </label>
                  <label className="tl-check">
                    <input type="checkbox" checked={values.requiresPalletJack} onChange={(e) => set({ requiresPalletJack: e.target.checked })} /> Pallet jack needed
                  </label>
                </div>
                <label className="tl-field u-mt8">
                  Load &amp; dock notes
                  <textarea rows={2} value={values.notes ?? ""} onChange={(e) => set({ notes: e.target.value })} placeholder="Dock terms, instructions, or notes saved on the load" />
                </label>
              </details>

              <details className="qt-more qt-advanced u-mt12" open={advancedOpen || undefined} onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}>
                <summary>
                  Other costs & tolerances <span className="tl-sub">Dock wait, towing, permits, insurance rider.</span>
                </summary>
                <div className="qt-grid">
                  <Money label="Dock wait" unit="minutes" value={values.dockWaitMinutes} error={err("dockWaitMinutes")} onChange={(v) => set({ dockWaitMinutes: v })} hint="Time at the docks." />
                  <Money label="Towing or trailer cost" unit="$ a mile" value={values.towingPerMile} error={err("towingPerMile")} onChange={(v) => set({ towingPerMile: v })} hint="Added to truck's CPM." />
                  <Money label="Permit or escort" unit="$ for the load" value={values.permitEscort} error={err("permitEscort")} onChange={(v) => set({ permitEscort: v })} hint="Spread over miles." />
                  <Money label="Insurance rider" unit="$ for the load" value={values.insuranceRider} error={err("insuranceRider")} onChange={(v) => set({ insuranceRider: v })} hint="Deducted from pay." />
                </div>
              </details>
            </section>
          </div>

          {/* ── Draggable Divider ─────────────────────────────────────────────── */}
          <div
            className="qt-resizer"
            data-active={isResizing ? "true" : undefined}
            onMouseDown={startResizing}
            title="Drag to resize panels"
          />

          {/* ── Right Pane: Fleet Evaluation Matrix & Verdict Terminal ────────── */}
          <div className="qt-pane-eval">
            {/* 1. Fleet Comparison Matrix */}
            <div className="qt-matrix-wrap">
              <div className="qt-matrix-head">
                <div className="qt-mh">
                  <h3>Which truck &amp; driver</h3>
                  <div className="t-seg" role="group" aria-label="Sort matrix">
                    <button
                      type="button"
                      aria-pressed={matrixSort === "deadhead"}
                      onClick={() => setMatrixSort("deadhead")}>
                      Closest
                    </button>
                    <button
                      type="button"
                      aria-pressed={matrixSort === "margin"}
                      onClick={() => setMatrixSort("margin")}>
                      Best margin
                    </button>
                  </div>
                </div>
                <div className="qt-mh">
                  <span className="tl-sub">
                    {pricing ? "Pricing…" : rows.length > 0 ? `${pairWords(displayRows)}, ${matrixSort === "deadhead" ? "closest first" : "best margin first"}` : `${unpricedFleet.length} of ${fitScope?.inScope ?? fleet.length} trucks, closest first`}
                  </span>
                  <button
                    type="button"
                    className="tl-btn ghost sm"
                    onClick={() => setMatrixOpen((o) => !o)}
                    aria-label={matrixOpen ? "Minimize fleet table" : "Expand fleet table"}>
                    {matrixOpen ? "Minimize" : "Expand"}
                  </button>
                </div>
              </div>
              {priced?.ok && rows.length > 0 && fitScope ? (
                <div className="qt-chips">
                  <div className="t-seg" role="group" aria-label="Narrow the trucks">
                    <button type="button" aria-pressed={chips.trailer} onClick={() => setChips((c) => ({ ...c, trailer: !c.trailer }))} title="Only trucks whose trailer or body suits the load. A longer trailer takes a shorter load.">
                      Trailer fits
                    </button>
                    <button type="button" aria-pressed={chips.shift} onClick={() => setChips((c) => ({ ...c, shift: !c.shift }))} title="Only drivers on shift for the pickup (a driver with no schedule is kept).">
                      On shift
                    </button>
                    <button type="button" aria-pressed={chips.ready} onClick={() => setChips((c) => ({ ...c, ready: !c.ready }))} title="Only trucks with nothing in the way: no other load at that time, no lapsed card, nothing over the truck's limits.">
                      Available
                    </button>
                  </div>
                  {termsPriced.length > 1 ? (
                    <select aria-label="Terminal" value={chips.terminal} onChange={(e) => setChips((c) => ({ ...c, terminal: e.target.value }))}>
                      <option value="">All terminals</option>
                      {termsPriced.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  <span className="tl-sub">
                    {fitScope.priced} of {fitScope.available} trucks priced{fitScope.inScope > fitScope.available ? ` (${fitScope.inScope} in view)` : ""} ·{" "}
                    {fitScope.ranked === "distance" ? "the nearest to the pickup" : "the first by name: add the pickup address to rank by distance"}
                    {displayRows.length !== rows.length ? ` · ${displayRows.length} shown` : ""}
                  </span>
                  {fitScope.priced < fitScope.available && fitScope.limit < 100 ? (
                    <button type="button" className="tl-btn ghost sm" onClick={() => setFitLimit((l) => (l + 25 > 100 ? 100 : l + 25))}>
                      Show 25 more
                    </button>
                  ) : null}
                </div>
              ) : null}
              {!matrixOpen ? (
                <div className="qt-matrix-collapsed-strip" role="group" aria-label="Quick truck picker">
                  {(rows.length > 0 ? displayRows : unpricedFleet).map((item, idx) => {
                    const isFit = "truckId" in item;
                    const truckId = isFit ? item.truckId : item.id;
                    const truckName = isFit ? item.truckName : item.name;
                    const dh = values.emptyByTruck[truckId] || values.emptyToPickup || "0";
                    const isSelected = isFit ? row?.key === item.key : selected ? selected.startsWith(item.id) : (initial?.vehicleId === item.id || idx === 0);
                    return (
                      <button
                        key={isFit ? item.key : item.id}
                        type="button"
                        className={`qt-matrix-pill ${isSelected ? "qt-selected" : ""}`}
                        onClick={() => setSelected(isFit ? item.key : `${item.id}:none`)}>
                        <b>{truckName}</b>
                        <span style={{ color: "var(--db-fg-dim)" }}>{dh} mi DH</span>
                        {isFit && item.allInPerMile ? <span>{perMile(item.allInPerMile)}</span> : null}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="qt-matrix-body-scroll">
                  {rows.length === 0 && unpricedFleet.length > 0 ? (
                    <table className="qt-matrix-table" aria-label="Fleet trucks by deadhead">
                      <thead>
                        <tr>
                          <th aria-label="Pick" className="qt-pick" />
                          <th>Truck and driver</th>
                          <th>Status</th>
                          <th className="num">Empty to pickup</th>
                        </tr>
                      </thead>
                      <tbody>
                        {unpricedFleet.map((t, idx) => {
                          const on = (selected ? selected.startsWith(t.id) : (initial?.vehicleId === t.id || idx === 0));
                          return (
                            <tr
                              key={t.id}
                              className={on ? "qt-selected" : undefined}
                              onClick={() => {
                                setSelected(`${t.id}:none`);
                              }}>
                              <td>
                                <input
                                  type="radio"
                                  name="qt-pick"
                                  checked={on}
                                  onChange={() => {
                                    setSelected(`${t.id}:none`);
                                  }}
                                  aria-label={`Select ${t.name}`}
                                />
                              </td>
                              <td>
                                <div className="qt-tr">
                                  <b>{t.name}</b>
                                  <kbd>{idx + 1}</kbd>
                                  {t.homeBaseAddress ? <span className="sub">{t.homeBaseAddress}</span> : null}
                                </div>
                                <span className="sub">
                                  {t.drivers.length > 0 ? t.drivers.map((d) => d.name).join(", ") : "No driver set"}
                                </span>
                              </td>
                              <td>
                                <span className="tl-sub">{t.hasCostProfile ? "Ready to price" : "No cost profile"}</span>
                              </td>
                              <td className="num">
                                <input
                                  className="qt-mini"
                                  inputMode="decimal"
                                  aria-label={`Empty miles for ${t.name}`}
                                  placeholder={values.emptyToPickup || "—"}
                                  value={values.emptyByTruck[t.id] ?? ""}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={(e) => {
                                    if (e.target.value.trim() === "") manual.current.delete(`empty:${t.id}`);
                                    else manual.current.add(`empty:${t.id}`);
                                    set({ emptyByTruck: { ...values.emptyByTruck, [t.id]: e.target.value } });
                                  }}
                                />
                                {values.emptyHomeByTruck[t.id] ? <span className="sub">+{values.emptyHomeByTruck[t.id]} home</span> : null}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  ) : rows.length === 0 ? (
                    <p className="tl-note" style={{ padding: 14 }}>
                      {pricing ? "Finding the best truck…" : priced?.ok && priced.fit.skipped.length > 0 ? "No truck has a cost profile to price against." : "Type the offer and loaded miles to evaluate your fleet."}
                    </p>
                  ) : (
                    <table className="qt-matrix-table" aria-label="Which truck and driver">
                      <thead>
                        <tr>
                          <th aria-label="Pick" className="qt-pick" />
                          <th>Truck and driver</th>
                          <th>Verdict</th>
                          <th className="num">$/mi</th>
                          {showFigures ? <th className="num">Left over</th> : null}
                          <th className="num">Empty to pickup</th>
                        </tr>
                      </thead>
                      <tbody
                        onMouseLeave={() => setInspectedKey(null)}
                        onBlur={(e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setInspectedKey(null);
                        }}>
                        {displayRows.map((r, idx) => {
                          const said = verdictOf(r, benchmark, Boolean(cautions.marketRate));
                          // A truck with two drivers is two pairs: the second sits under the first as the same truck with another driver, not as the truck over again.
                          const same = idx > 0 && displayRows[idx - 1]!.truckId === r.truckId;
                          const on = row?.key === r.key;
                          const truckInfo = { homeBaseAddress: r.homeBase };
                          // A note beside the verdict, never an input to it: the server's own hours check says "short", this words how far.
                          const deficit = hosDeficit({ level: r.hos.caution.level, availableHours: r.hos.availableHours, tripHours: firstDay(r.tripHours) });
                          return (
                            <tr
                              key={r.key}
                              className={`${on ? "qt-selected" : ""}${r.blocked ? " qt-blocked" : ""}`.trim()}
                              data-inspected={inspectedKey === r.key ? "true" : undefined}
                              onMouseEnter={() => setInspectedKey(r.key)}
                              onFocus={() => setInspectedKey(r.key)}
                              onClick={() => setSelected(r.key)}>
                              <td>
                                <input
                                  type="radio"
                                  name="qt-pick"
                                  checked={on}
                                  onChange={() => setSelected(r.key)}
                                  aria-label={`Select ${r.truckName}`}
                                />
                              </td>
                              <td>
                                <div className="qt-tr">
                                  {same ? <span className="qt-same">{r.driverName ?? "No driver set"}</span> : <b>{r.truckName}</b>}
                                  <kbd>{idx + 1}</kbd>
                                  {!same && truckInfo?.homeBaseAddress ? <span className="sub">{truckInfo.homeBaseAddress}</span> : null}
                                </div>
                                {(() => {
                                  // One line; the inspector below says all of it for the row under the pointer.
                                  const who = [same ? `same truck, ${r.truckName}` : r.driverName ?? "No driver set", r.driverName ? shortLabour(r) : null, r.hos.availableHours != null ? `${r.hos.availableHours}h left${r.hos.syncedAt ? ` (${ago(r.hos.syncedAt)})` : ""}` : null].filter(Boolean).join(" · ");
                                  return (
                                    <span className="sub cut" title={[who, r.shift?.tag].filter(Boolean).join(" · ")}>
                                      {who}
                                    </span>
                                  );
                                })()}
                                {r.blocked ? <span className="sub neg">{r.blocked}</span> : null}
                              </td>
                              <td>
                                <VerdictTag state={said.state} word={said.word} />
                                {/* Beside the verdict at the same weight, and never an input to it: cost owns the verdict. */}
                                {deficit ? (
                                  <span className="qt-beside" title={hosDeficitTitle(deficit)}>
                                    {hosDeficitLabel(deficit)}
                                  </span>
                                ) : null}
                                {r.shift?.warn ? (
                                  <span className="qt-beside" title={r.shift.title ?? undefined}>
                                    {r.shift.warn}
                                  </span>
                                ) : null}
                              </td>
                              <td className="num">
                                <b>{perMile(r.allInPerMile)}</b>
                                {r.floorPerMile != null ? <span className="sub">floor {perMile(r.floorPerMile)}</span> : null}
                              </td>
                              {showFigures ? (
                                <td className={`num ${r.leftOver != null && r.leftOver < 0 ? "qt-neg" : "qt-pos"}`}>
                                  {r.leftOver == null ? "—" : `${r.leftOver < 0 ? "−" : ""}${usd(Math.abs(r.leftOver), 0)}`}
                                </td>
                              ) : null}
                              <td className="num">
                                {same ? (
                                  <span className="sub">same</span>
                                ) : (
                                  <input
                                    className="qt-mini"
                                    inputMode="decimal"
                                    aria-label={`Empty miles for ${r.truckName}`}
                                    placeholder={values.emptyToPickup || "—"}
                                    value={values.emptyByTruck[r.truckId] ?? ""}
                                    onClick={(e) => e.stopPropagation()}
                                    onChange={(e) => {
                                      if (e.target.value.trim() === "") manual.current.delete(`empty:${r.truckId}`);
                                      else manual.current.add(`empty:${r.truckId}`);
                                      set({ emptyByTruck: { ...values.emptyByTruck, [r.truckId]: e.target.value } });
                                    }}
                                  />
                                )}
                                {!same && values.emptyHomeByTruck[r.truckId] ? <span className="sub">+{values.emptyHomeByTruck[r.truckId]} home</span> : null}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {/* The truck under the pointer or the keyboard focus, else the selected one. */}
                {priced?.ok && displayRows.length > 0 ? (() => {
                  const activeInspection = displayRows.find((r) => r.key === inspectedKey) || row;
                  if (!activeInspection) return null;
                  const deficit = hosDeficit({
                    level: activeInspection.hos.caution.level,
                    availableHours: activeInspection.hos.availableHours,
                    tripHours: firstDay(activeInspection.tripHours)
                  });
                  const isHovered = Boolean(inspectedKey && inspectedKey !== row?.key);
                  return (
                    <div className="qt-matrix-inspector" role="region" aria-label="Truck inspector" data-mode={isHovered ? "inspect" : "active"}>
                      <div className="qt-mi-left">
                        <div className="qt-mi-headline">
                          <span className="qt-mi-eyebrow">
                            <span className="qt-mi-dot" aria-hidden="true" />
                            {isHovered ? "Truck in view" : "Selected truck"} · {activeInspection.truckName}
                          </span>
                          {activeInspection.driverName ? (
                            <span className="qt-mi-driver">
                              {activeInspection.driverName} · {shortLabour(activeInspection)}
                            </span>
                          ) : (
                            <span className="qt-mi-driver" style={{ color: "var(--db-fg-dim)" }}>Unassigned driver</span>
                          )}
                        </div>
                        <div className="qt-mi-telemetry">
                          {activeInspection.hos.availableHours != null ? (
                            <span className={`qt-mi-pill ${deficit ? "warn" : "ok"}`}>
                              <i>{deficit ? "▲" : "●"}</i>
                              <span>
                                {activeInspection.hos.availableHours}h drive left{activeInspection.hos.syncedAt ? ` (${ago(activeInspection.hos.syncedAt)})` : ""}
                                {activeInspection.tripHours ? ` (${activeInspection.tripHours > DRIVE_LIMIT_HOURS ? `first day needs ${DRIVE_LIMIT_HOURS}h of a ${activeInspection.tripHours}h trip` : `trip needs ${activeInspection.tripHours}h`})` : ""}
                              </span>
                            </span>
                          ) : (
                            <span className="qt-mi-pill dim">No ELD connected</span>
                          )}
                          {activeInspection.shift?.tag ? (
                            <span className={`qt-mi-pill ${activeInspection.shift.warn ? "warn" : "ok"}`} title={activeInspection.shift.title ?? undefined}>
                              <i>{activeInspection.shift.warn ? "▲" : "●"}</i>
                              <span>
                                {activeInspection.shift.tag}
                                {activeInspection.shift.warn ? ` · ${activeInspection.shift.warn}` : ""}
                              </span>
                            </span>
                          ) : null}
                          {activeInspection.blocked ? (
                            <span className="qt-mi-pill neg">
                              <span>{activeInspection.blocked}</span>
                            </span>
                          ) : null}
                        </div>
                      </div>
                      <div className="qt-mi-right">
                        <div className="qt-mi-stat">
                          <span className="qt-mi-stat-lbl">ALL-IN $/MI</span>
                          <span className="qt-mi-stat-val">{perMile(activeInspection.allInPerMile)}</span>
                        </div>
                        {activeInspection.floorPerMile != null ? (
                          <div className="qt-mi-stat">
                            <span className="qt-mi-stat-lbl">COST FLOOR</span>
                            <span className="qt-mi-stat-val">{perMile(activeInspection.floorPerMile)}</span>
                          </div>
                        ) : null}
                        <div className="qt-mi-stat">
                          <span className="qt-mi-stat-lbl">TRIP NET</span>
                          <span className={`qt-mi-stat-val ${activeInspection.leftOver != null && activeInspection.leftOver >= 0 ? "pos" : "neg"}`}>
                            {activeInspection.leftOver == null ? "—" : `${activeInspection.leftOver < 0 ? "−" : "+"}${usd(Math.abs(activeInspection.leftOver), 0)}`}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })() : null}
            </div>

            {/* 2. Selected Truck Live Verdict Card */}
            <aside id="qt-verdict" className="qt-side qt-eval-card" data-readonly={locked ? "true" : undefined} aria-label="The verdict" aria-live="polite" data-tone={verdict?.tone ?? "none"}>
              <h2 className="rc-eyebrow">
                {row ? `Priced for ${row.truckName}${row.driverName ? ` · ${row.driverName}` : ""}` : "The verdict"}
              </h2>

              {row && verdict ? (
                <>
                  <VerdictPanel
                    row={row}
                    verdict={verdict}
                    values={values}
                    lane={lane}
                    milesFrom={manual.current.has("loadedMiles") ? "typed" : measure.state === "ok" || values.loadedHours.trim() !== "" ? "measured" : "typed"}
                    fuelFrom={usedFuel != null ? "typed" : row.detail?.fuelPerMile == null ? "none" : "own"}
                  />

                  {/* Counter-Offer Negotiation Assistant */}
                  <CounterOfferAssistant
                    currentOffer={currentOfferNum}
                    fsc={quoteNumber(values.fsc) ?? 0}
                    fscUnit={values.fscUnit}
                    loadedMiles={quoteNumber(values.loadedMiles) ?? 0}
                    row={row}
                    onApply={handleApplyCounter}
                    onStep={handleStepOffer}
                  />
                </>
              ) : (
                <p className="tl-note">
                  {priceFailed ? "Not priced." : priced && !priced.ok ? "Type the offer and loaded miles to price it." : pricing ? "Pricing…" : "Type the offer and loaded miles to price it."}
                </p>
              )}

              {priceFailed ? (
                <div className="qt-retry" role="alert">
                  <p className="tl-note warn">{UNREACHABLE}</p>
                  <button type="button" className="tl-btn sm" onClick={() => setPriceAgain((n) => n + 1)}>
                    Try again
                  </button>
                </div>
              ) : null}

              {priced?.ok && priced.fit.trailersAvailable != null ? (
                <p className="tl-sub" style={{ marginTop: 4 }}>
                  {priced.fit.trailersAvailable.toLocaleString("en-US")} {priced.fit.trailersAvailable === 1 ? "trailer is" : "trailers are"} free{values.trailer ? ` of kind (${values.trailer.replace(/_/g, " ")})` : ""}.
                </p>
              ) : null}

              {message ? (
                <p className="tl-note warn" role="alert">
                  {message}
                </p>
              ) : null}

              {/* Action Buttons */}
              <div className="qt-actions">
                {verdict?.state === "reject" ? (
                  <button type="button" className="tl-btn primary" disabled={busy || locked} onClick={onOpenPass}>
                    Reject it
                  </button>
                ) : (
                  <button type="button" className="tl-btn primary" disabled={busy || locked || !row || !!row.blocked || !!rateConMeta?.tonuOnly} aria-busy={busy || undefined} onClick={onBook}>
                    {bookLabel}
                  </button>
                )}
                <div className="qt-actions-row">
                  <button type="button" className="tl-btn" disabled={busy || locked} onClick={() => void onSave()}>
                    {quoteId ? "Update quote" : "Save as quote"}
                  </button>
                  {verdict?.state === "reject" ? (
                    <button type="button" className="tl-btn ghost" disabled={busy || locked || !row || !!row.blocked || !!rateConMeta?.tonuOnly} aria-busy={busy || undefined} onClick={onBook}>
                      Book anyway
                    </button>
                  ) : (
                    <button type="button" className="tl-btn ghost" disabled={busy || locked || !row} onClick={onOpenPass}>
                      Pass on it
                    </button>
                  )}
                </div>
              </div>
            </aside>

            {/* 3. Lane History & Customer Track Record */}
            {priced?.ok && (priced.context.lane || priced.context.broker) ? (
              <div className="qt-context" style={{ marginTop: 0 }}>
                {priced.context.lane ? (
                  <section className="tl-card">
                    <h3 style={{ fontSize: "var(--db-text-sm)", margin: "0 0 6px" }}>{`Last time on ${priced.context.lane.from} to ${priced.context.lane.to}`}</h3>
                    <p className="tl-note" style={{ marginBottom: 6, fontSize: 11 }}>
                      {priced.context.lane.count} finished {priced.context.lane.count === 1 ? "load" : "loads"}
                      {priced.context.lane.averagePerMile != null ? `, averaging ${perMile(priced.context.lane.averagePerMile)}` : ""}.
                    </p>
                    <table className="tl-table" aria-label="Lane history" style={{ fontSize: 11 }}>
                      <tbody>
                        {priced.context.lane.recent.slice(0, 3).map((l) => (
                          <tr key={l.id}>
                            <td>
                              <Link href={`/loads/${l.id}`}>{l.loadNumber ?? "Load"}</Link>
                            </td>
                            <td>{shortDate(l.on)}</td>
                            <td className="num">{usd(l.gross, 0)}</td>
                            <td className="num">{perMile(l.perMile)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </section>
                ) : null}
                {priced.context.broker ? (
                  <section className="tl-card">
                    <h3 style={{ fontSize: "var(--db-text-sm)", margin: "0 0 6px" }}>{priced.context.broker.name}</h3>
                    <dl className="tl-kv" style={{ fontSize: 11 }}>
                      <dt>Loads</dt>
                      <dd>{priced.context.broker.loads} ({priced.context.broker.finished} fin)</dd>
                      <dt>Avg RPM</dt>
                      <dd>{perMile(priced.context.broker.averagePerMile)}</dd>
                      <dt>Days to pay</dt>
                      <dd>{priced.context.broker.averageDaysToPay == null ? "None" : `${priced.context.broker.averageDaysToPay.toFixed(1)}d`}</dd>
                    </dl>
                  </section>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      )}
      </div>

      {/* ── Ask Reason Modal ───────────────────────────────────────────────────── */}
      <Modal open={asking} onClose={() => setAsking(false)} eyebrow="Before booking" title={needs.gate ? gateTitle(needs.gate, benchmark) : needs.hos ? "Put this driver on it with the hours they have?" : needs.past ? "Book a pickup that has already passed?" : needs.customer ? `New customer: ${needs.customer.name}` : needs.authority ? "Book it without active authority on file?" : needs.credit ? (needs.credit.kind === "hold" ? "Book for a customer on credit hold?" : "Book it past the credit limit?") : "Book it?"}>
        <div className="dlg-form">
          <p className="tl-note">What you say here is kept with the decision and in the audit log.</p>
          {needs.gate ? (
            <>
              <div role="radiogroup" aria-label="Reason" className="qt-reasons">
                {OVERRIDE_REASONS.map((r) => (
                  <label key={r} className="dlg-check">
                    <input type="radio" name="qt-reason" checked={reason === r} onChange={() => setReason(r)} />
                    {r}
                  </label>
                ))}
              </div>
              <label className="tl-field">
                Notes {reason === "Other" ? "(say what the reason is)" : "(optional)"}
                <textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="A few words" />
              </label>
            </>
          ) : null}
          {needs.hos ? <p className="tl-note warn">{needs.hos}</p> : null}
          {needs.hos ? (
            <label className="tl-field">
              Why put them on it?
              <textarea value={hosReason} onChange={(e) => setHosReason(e.target.value)} placeholder="For example: a 34-hour restart ends before the pickup" />
            </label>
          ) : null}
          {needs.customer ? (
            <fieldset className="qt-reasons qt-plain-set">
              <legend className="tl-sub">
                {needs.customer.name} is not on your customers yet. Booking adds it. What kind is it?
              </legend>
              {CUSTOMER_KINDS.map((k) => (
                <label key={k.key} className="dlg-check">
                  <input type="radio" name="qt-customer-kind" checked={customerKind === k.key} onChange={() => setCustomerKind(k.key)} />
                  {k.label}
                </label>
              ))}
              {needs.customer.near.length > 0 ? (
                <p className="tl-sub">
                  Or did you mean{" "}
                  {needs.customer.near.map((n, k) => (
                    <React.Fragment key={n}>
                      {k > 0 ? ", " : ""}
                      <button type="button" className="tl-btn ghost sm" onClick={() => set({ broker: n })}>
                        {n}
                      </button>
                    </React.Fragment>
                  ))}
                  ?
                </p>
              ) : null}
            </fieldset>
          ) : null}
          {needs.authority ? (
            <p className="tl-note warn">
              FMCSA: {needs.authority.label.toLowerCase()} for MC {needs.authority.mc}
              {needs.authority.name ? ` (${needs.authority.name})` : ""}. A load from an MC with no active authority is the double-brokering sign.
            </p>
          ) : null}
          {needs.authority ? (
            <label className="tl-field">
              Why book it anyway?
              <textarea value={authorityReason} onChange={(e) => setAuthorityReason(e.target.value)} placeholder="For example: authority reinstated today, confirmed with the customer by phone" />
            </label>
          ) : null}
          {needs.credit ? <p className="tl-note warn">{needs.credit.message}</p> : null}
          {needs.credit?.canPass ? (
            <label className="tl-field">
              Why book it anyway?
              <textarea value={creditReason} onChange={(e) => setCreditReason(e.target.value)} placeholder="For example: they paid by wire this morning; the remittance is not in yet" />
            </label>
          ) : null}
          {needs.past ? (
            <label className="dlg-check">
              <input type="checkbox" checked={pastOk} onChange={(e) => setPastOk(e.target.checked)} />
              The pickup is more than a day ago, and that is right.
            </label>
          ) : null}
          {message ? <p className="tl-note warn" role="alert">{message}</p> : null}
          <div className="dlg-actions">
            <button type="button" className="tl-btn" onClick={() => setAsking(false)}>
              Back
            </button>
            <button type="button" className="tl-btn primary" disabled={busy || locked || !row || !!row.blocked || !needsReady} onClick={() => void book(needs.gate ? { reason, notes } : null)}>
              {needs.gate ? "Book it anyway" : "Book it"}
            </button>
          </div>
        </div>
      </Modal>

      {/* ── Pass Reason Modal ──────────────────────────────────────────────────── */}
      <Modal open={passing} onClose={() => setPassing(false)} eyebrow={verdict?.state === "reject" ? "Reject it" : "Pass on it"} title={verdict?.state === "reject" ? "Why reject this one?" : "Why pass on this one?"}>
        <div className="dlg-form">
          <p className="tl-note">The quote is kept with the reason, so the lane and the customer are remembered.</p>
          <div role="radiogroup" aria-label="Why pass" className="qt-reasons">
            {PASS_REASONS.map((r) => (
              <label key={r} className="dlg-check">
                <input type="radio" name="qt-pass-reason" checked={passReason === r} onChange={() => setPassReason(r)} />
                {r}
              </label>
            ))}
          </div>
          <label className="tl-field">
            Notes {passReason === "Other" ? "(say what the reason is)" : "(optional)"}
            <textarea value={passNotes} onChange={(e) => setPassNotes(e.target.value)} placeholder="A few words" />
          </label>
          {message ? <p className="tl-note warn" role="alert">{message}</p> : null}
          <div className="dlg-actions">
            <button type="button" className="tl-btn" onClick={() => setPassing(false)}>
              Back
            </button>
            <button type="button" className="tl-btn primary" disabled={busy || passReason === "" || (passReason === "Other" && passNotes.trim().length < 3)} onClick={() => void onPass()}>
              {verdict?.state === "reject" ? "Reject it" : "Pass on it"}
            </button>
          </div>
        </div>
      </Modal>

      {/* ── Quick-Paste Load Parser Modal ────────────────────────────────────── */}
      <Modal
        open={pasteOpen}
        onClose={() => setPasteOpen(false)}
        eyebrow="Quick Quote"
        title="Paste Load Snippet">
        <div className="qt-paste-modal">
          <p className="tl-note">
            Paste text from an email, DAT, or customer message. We&apos;ll automatically extract the origin, destination, offer, weight, trailer, and MC.
          </p>
          <textarea
            className="qt-paste-textarea"
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder="e.g. Dallas, TX to Atlanta, GA. 42k lbs dry van paying $1,850 all-in. MC# 123456 PO: PO-9988"
            autoFocus
          />
          {pasteText.trim() ? (
            <dl className="qt-paste-preview">
              <div>
                <dt>Origin</dt>
                <dd>{parseBrokerSnippet(pasteText).origin || "—"}</dd>
              </div>
              <div>
                <dt>Destination</dt>
                <dd>{parseBrokerSnippet(pasteText).destination || "—"}</dd>
              </div>
              <div>
                <dt>Offer / Rate</dt>
                <dd>{parseBrokerSnippet(pasteText).offer ? `$${parseBrokerSnippet(pasteText).offer}` : "—"}</dd>
              </div>
              <div>
                <dt>Weight</dt>
                <dd>{parseBrokerSnippet(pasteText).weightLbs ? `${parseBrokerSnippet(pasteText).weightLbs} lbs` : "—"}</dd>
              </div>
              <div>
                <dt>Trailer</dt>
                <dd>{parseBrokerSnippet(pasteText).trailer?.replace(/_/g, " ") || "—"}</dd>
              </div>
              <div>
                <dt>Customer MC</dt>
                <dd>{parseBrokerSnippet(pasteText).brokerMc || "—"}</dd>
              </div>
            </dl>
          ) : null}
          <div className="dlg-actions">
            <button type="button" className="tl-btn" onClick={() => setPasteOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="tl-btn primary"
              disabled={!pasteText.trim()}
              onClick={handleApplyPaste}>
              Apply to Form
            </button>
          </div>
        </div>
      </Modal>

      {/* ── Keyboard Shortcuts Guide Modal ─────────────────────────────────────── */}
      <Modal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        eyebrow="Quoting Terminal"
        title="Keyboard Shortcuts">
        <div style={{ display: "grid", gap: 12, minWidth: 380 }}>
          <table className="tl-table" style={{ fontSize: 13 }}>
            <tbody>
              <tr>
                <td><kbd style={{ padding: "2px 6px", background: "var(--db-bg-input)", border: "1px solid var(--db-border)", borderRadius: 4 }}>Ctrl + Enter</kbd></td>
                <td><b>Book load</b> on selected truck</td>
              </tr>
              <tr>
                <td><kbd style={{ padding: "2px 6px", background: "var(--db-bg-input)", border: "1px solid var(--db-border)", borderRadius: 4 }}>Ctrl + S</kbd></td>
                <td><b>Save quote</b> to saved list</td>
              </tr>
              <tr>
                <td><kbd style={{ padding: "2px 6px", background: "var(--db-bg-input)", border: "1px solid var(--db-border)", borderRadius: 4 }}>Alt + P</kbd></td>
                <td><b>Pass / Reject</b> on this quote</td>
              </tr>
              <tr>
                <td><kbd style={{ padding: "2px 6px", background: "var(--db-bg-input)", border: "1px solid var(--db-border)", borderRadius: 4 }}>Shift + P</kbd></td>
                <td>Open <b>Quick-Paste parser</b></td>
              </tr>
              <tr>
                <td><kbd style={{ padding: "2px 6px", background: "var(--db-bg-input)", border: "1px solid var(--db-border)", borderRadius: 4 }}>1 – 9</kbd></td>
                <td>Select truck row 1 through 9</td>
              </tr>
              <tr>
                <td><kbd style={{ padding: "2px 6px", background: "var(--db-bg-input)", border: "1px solid var(--db-border)", borderRadius: 4 }}>Enter</kbd></td>
                <td><b>Next field</b> in Pickup, Delivery, Offer and Loaded miles, then the Book button</td>
              </tr>
              <tr>
                <td><kbd style={{ padding: "2px 6px", background: "var(--db-bg-input)", border: "1px solid var(--db-border)", borderRadius: 4 }}>?</kbd></td>
                <td>Toggle this shortcuts guide</td>
              </tr>
            </tbody>
          </table>
          <div className="dlg-actions">
            <button type="button" className="tl-btn primary" onClick={() => setShortcutsOpen(false)}>
              Got it
            </button>
          </div>
        </div>
      </Modal>

      {/* Copy Brief, when the browser would not copy it: the text is selected here, ready to copy by hand. */}
      <Modal
        open={briefFallback != null}
        onClose={() => setBriefFallback(null)}
        eyebrow="Ready to paste"
        title={briefFallback?.label ?? "Brief"}
        footer={
          <button type="button" className="tl-btn primary" onClick={() => setBriefFallback(null)}>
            Done
          </button>
        }>
        <p className="tl-note u-mb8">This browser would not copy it for you. The text is selected: copy it, then paste it where it goes.</p>
        <textarea data-autofocus readOnly value={briefFallback?.text ?? ""} rows={10} aria-label={briefFallback?.label ?? "Brief"} style={{ width: "100%" }} onFocus={(e) => e.currentTarget.select()} />
      </Modal>
    </div>
  );
}

/** Short labour note for matrix row. */
function shortLabour(r: PricedRow): string {
  const m = /: (.*?), plus/.exec(r.labourNote);
  // Someone who may not see driver pay gets whose pay it is, never the figure.
  if (!m) return r.labourFrom === "driver" ? "usual pay" : r.labourNote;
  return `pay ${m[1]}`;
}

/** The line under the Offer field: "$2.92/mi loaded", the typed offer over the typed loaded miles (gross, before any fee). Nothing until both are typed. */
function grossNote(offer: string, loadedMiles: string): string | undefined {
  const g = grossPerLoadedMile(offer, loadedMiles);
  return g == null ? undefined : `${perMile(g)} loaded`;
}

/** Form money input with inline unit. `note` is a live figure read off the form, a quiet line below the field (not announced: the verdict aside is the one live region). */
/** What the list counts: driver and truck pairs, and how many trucks they are on when a team makes the two differ. */
function pairWords(list: PricedRow[]): string {
  const trucks = new Set(list.map((r) => r.truckId)).size;
  return trucks === list.length ? `${trucks} ${trucks === 1 ? "truck" : "trucks"}` : `${list.length} driver pairs on ${trucks} ${trucks === 1 ? "truck" : "trucks"}`;
}

function Money({ label, unit, value, error, caution, onChange, hint, note, onEnter }: { label: string; unit: string; value: string; error?: string; caution?: string; onChange: (v: string) => void; hint?: string; note?: string; onEnter?: () => void }) {
  const id = `qt-${label.toLowerCase().replace(/[^a-z]+/g, "-")}`;
  return (
    <div className="th-field">
      <label htmlFor={id}>{label}</label>
      <div className="th-input">
        <input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          value={value}
          aria-invalid={error ? true : undefined}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={
            onEnter
              ? (e) => {
                  // Enter moves on to the next field of the quick way through a quote; every other key, and Tab, does what it always did.
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    onEnter();
                  }
                }
              : undefined
          }
        />
        <span>{unit}</span>
      </div>
      {error ? (
        <span className="th-err" role="alert">
          {error}
        </span>
      ) : caution ? (
        <span className="th-hint" style={{ color: "var(--db-warn)" }}>{caution}</span>
      ) : hint ? (
        <span className="th-hint">{hint}</span>
      ) : null}
      {note ? <span className="th-hint">{note}</span> : null}
    </div>
  );
}

/** What the audited math said about one way of running the load, as a verdict. */
function verdictOf(row: PricedRow, benchmark: Benchmark, marketSuspect?: boolean): VerdictRead {
  const d = row.detail;
  if (!d) {
    // The figures were not sent (a viewer, a driver manager): the same verdict, in words only.
    const only = row.verdictOnly;
    return readVerdict({
      band: row.band,
      gate: row.gate,
      allInPerMile: row.allInPerMile,
      floorPerMile: null,
      marginPerMile: null,
      leftOver: null,
      totalMiles: row.totalMiles,
      gross: 0,
      marketDollars: null,
      marketPct: only?.marketPct ?? null,
      benchmark,
      payNeeded: null,
      thinMargin: only?.thinMargin ?? false,
      timeTrap: only?.timeTrap ?? false,
      profitPerHour: null,
      hourlyTarget: null,
      marketSuspect
    });
  }
  return readVerdict({
    band: row.band,
    gate: row.gate,
    allInPerMile: row.allInPerMile,
    floorPerMile: row.floorPerMile,
    marginPerMile: row.marginPerMile,
    leftOver: row.leftOver,
    totalMiles: row.totalMiles,
    gross: d.effectiveGross,
    marketDollars: d.marketVarianceDollars,
    marketPct: d.marketVariancePct,
    benchmark,
    payNeeded: d.payNeeded,
    thinMargin: d.thinMargin,
    timeTrap: d.timeTrap,
    profitPerHour: d.profitPerHour,
    hourlyTarget: d.hourlyTarget,
    marketSuspect
  });
}

/**
 * Counter-Offer Negotiation Assistant:
 * Calculates required rates for Break-even, +10% target, +15% target, and +$50/+$100/+$250 steppers.
 */
function CounterOfferAssistant({
  currentOffer,
  fsc,
  fscUnit,
  loadedMiles,
  row,
  onApply,
  onStep
}: {
  currentOffer: number;
  fsc: number;
  fscUnit: QuoteValues["fscUnit"];
  loadedMiles: number;
  row: PricedRow;
  onApply: (val: number) => void;
  onStep: (delta: number) => void;
}) {
  const totalTripMiles = row.totalMiles || 1;
  // The offer that covers this truck's floor, from the audited figure (the carrier's cut, factoring, the rider and the surcharge all counted), never worked out here from the floor a mile.
  // A load that already clears has no floor button: the offer is above it.
  const breakEvenOffer = floorOffer({ payNeeded: row.detail?.payNeeded, gross: row.detail?.effectiveGross ?? currentOffer, marginPerMile: row.marginPerMile, fsc, fscUnit, loadedMiles });

  // A step up from the floor (or the offer, when it clears), in dollars over every mile, rounded up to the next ten: what to ask for, before fees.
  const baseForTargets = breakEvenOffer != null ? Math.max(breakEvenOffer, currentOffer) : currentOffer;
  const target10Offer = Math.ceil((baseForTargets + totalTripMiles * 0.25) / 10) * 10;
  const target15Offer = Math.ceil((baseForTargets + totalTripMiles * 0.5) / 10) * 10;

  return (
    <div className="qt-negotiate">
      <div className="qt-negotiate-head">
        <span>Counter-Offer Targets</span>
        <span className="tl-sub" style={{ fontSize: 11 }}>Click to test rate</span>
      </div>
      <div className="qt-targets">
        {breakEvenOffer != null ? (
          <button
            type="button"
            className="qt-target-chip"
            title="The offer that covers this truck's cost, after the carrier's cut, factoring and the rider"
            onClick={() => onApply(breakEvenOffer!)}>
            <span>Floor:</span>
            <b>{usd(breakEvenOffer)}</b>
            {breakEvenOffer > currentOffer ? <span className="qt-diff">+{usd(breakEvenOffer - currentOffer)}</span> : null}
          </button>
        ) : null}
        <button
          type="button"
          className="qt-target-chip"
          title="$0.25 a mile over every mile above the floor (or the offer, when it clears), before fees"
          onClick={() => onApply(target10Offer)}>
          <span>+$0.25/mi:</span>
          <b>{usd(target10Offer)}</b>
          {target10Offer > currentOffer ? <span className="qt-diff">+{usd(target10Offer - currentOffer)}</span> : null}
        </button>
        <button
          type="button"
          className="qt-target-chip"
          title="$0.50 a mile over every mile above the floor (or the offer, when it clears), before fees"
          onClick={() => onApply(target15Offer)}>
          <span>+$0.50/mi:</span>
          <b>{usd(target15Offer)}</b>
          {target15Offer > currentOffer ? <span className="qt-diff">+{usd(target15Offer - currentOffer)}</span> : null}
        </button>
      </div>
      <div className="qt-steppers">
        <span style={{ fontSize: 11, color: "var(--db-fg-dim)", marginRight: 4 }}>Bump:</span>
        <button type="button" className="qt-step-btn" onClick={() => onStep(50)}>+$50</button>
        <button type="button" className="qt-step-btn" onClick={() => onStep(100)}>+$100</button>
        <button type="button" className="qt-step-btn" onClick={() => onStep(250)}>+$250</button>
        <button type="button" className="qt-step-btn" onClick={() => onStep(500)}>+$500</button>
        {currentOffer > 0 ? (
          <button type="button" className="qt-step-btn" onClick={() => onStep(-50)} title="Reduce offer by $50">-$50</button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The Verdict card. Its skeleton does not change from load to load or from surface to surface:
 * the word, why, the figure, where the load lands, the working, what it rests on.
 */
function VerdictPanel({ row, verdict, values, lane, milesFrom, fuelFrom }: { row: PricedRow; verdict: VerdictRead; values: QuoteValues; lane: LaneBenchmark | null; milesFrom: "measured" | "typed"; fuelFrom: "own" | "typed" | "none" }) {
  const d = row.detail;
  const home = values.loadBack ? "a load covers the way home" : (quoteNumber(values.emptyHome) ?? 0) > 0 ? `${miles(quoteNumber(values.emptyHome) ?? 0)} empty home` : "no empty miles home";
  const ground = groundOf({ miles: milesFrom, fuel: fuelFrom, market: lane ? { laneLoads: lane.loads, laneDays: lane.days } : values.marketRate.trim() === "" ? "none" : "typed", driver: row.labourFrom === "driver" });
  if (!d) {
    // Without the desk's figures (a viewer, a driver manager): the word and why, the pay over every mile, what it rests on, and the cautions. No floor, ladder or working.
    return (
      <ExplainScope>
        <div className="qt-verdict">
          <VerdictHead
            verdict={verdict}
            figure={
              row.allInPerMile == null ? null : (
                <>
                  <div className="t-hero">
                    {perMile(row.allInPerMile).replace("/mi", "")}
                    <small>/mi all-in</small>
                  </div>
                  <div className="t-dim">
                    on {miles(row.totalMiles)} · {home}
                  </div>
                </>
              )
            }
          />
          <VerdictRests ground={ground} />
          <p className="t-note t-dim">The floor, the margin and what is left over are for dispatch and billing.</p>
          {row.warnings.length > 0 ? (
            <ul className="rc-warns-list">
              {row.warnings.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          ) : null}
        </div>
      </ExplainScope>
    );
  }
  const notes: string[] = [];
  if (d.routeMinimum && !d.routeMinimum.meets) notes.push(`The route minimum of ${usd(d.routeMinimum.expected, 0)} is not met.`);
  if (d.rejectReason && verdict.state !== "reject") notes.push(d.rejectReason);
  if (d.thinMargin && !verdict.sentence.includes("five cents")) notes.push("It clears, but by less than five cents a mile.");
  if (d.timeTrap && d.profitPerHour != null && !verdict.sentence.includes("an hour against")) notes.push(`Profit per trip hour is ${usd(d.profitPerHour, 2)}, under the ${usd(d.hourlyTarget, 0)} an hour target.`);
  if (d.requiredRests > 0) notes.push(`A run this long needs ${d.requiredRests} ten-hour ${d.requiredRests === 1 ? "rest" : "rests"}: about ${d.elapsedHours.toFixed(0)} hours elapsed.`);
  const sgnRate = (n: number) => `${n < 0 ? "\u2212" : "+"}${perMile(Math.abs(n))}`;
  const ladder: LadderLine[] =
    row.allInPerMile == null || row.marginPerMile == null || row.leftOver == null
      ? []
      : [
          { k: "Pay with surcharge", v: usd(d.effectiveGross, 2), tone: "typed", say: { title: "Pay with surcharge.", body: "What the load pays in all, with the fuel surcharge. It is the offer you typed." } },
          { k: "Every mile driven", v: miles(row.totalMiles), say: { title: "Every mile driven.", body: "Empty miles to the pickup, loaded miles, and the empty way home unless a load covers it." } },
          { k: "All-In", v: perMile(row.allInPerMile), say: { title: "All-In.", body: "Total pay over every mile driven, empty ones included." } },
          { k: "Floor", v: perMile(row.floorPerMile), say: { title: "Floor.", body: "What a mile costs to run this truck, from its cost profile. Right of it you make money; left of it you lose it." } },
          { k: "Margin", v: sgnRate(row.marginPerMile), tone: row.marginPerMile < 0 ? "neg" : undefined, say: { title: "Margin.", body: "All-In minus Floor, on every mile." } },
          { k: "Left over", v: `${row.leftOver < 0 ? "\u2212" : "+"}${usd(Math.abs(row.leftOver), 0)}`, tone: row.leftOver < 0 ? "neg" : undefined, sum: true, say: { title: "Left over.", body: "Margin times every mile: what the whole trip clears after the truck is paid for." } },
          ...(d.marketVariancePct != null && !verdict.marketSuspect
            ? [{ k: lane ? "Against your lane" : "Against market", v: `${d.marketVariancePct >= 0 ? "+" : "\u2212"}${Math.abs(d.marketVariancePct * 100).toFixed(1)}%${d.marketVarianceDollars != null ? ` (${d.marketVarianceDollars >= 0 ? "+" : "\u2212"}${usd(Math.abs(d.marketVarianceDollars), 0)})` : ""}`, say: { title: lane ? "Against your lane." : "Against the market.", body: "It can make a good load Caution, and one over 20% under it a Reject. It never turns a verdict green." } } as LadderLine]
            : []),
          ...(d.fuelPerMile != null ? [{ k: "Fuel", v: perMile(d.fuelPerMile), say: { title: "Fuel.", body: "What fuel costs a mile on this trip, inside the floor." } } as LadderLine] : [])
        ];
  return (
    <ExplainScope>
    <div className="qt-verdict">
      <VerdictHead
        verdict={verdict}
        figure={
          row.allInPerMile == null ? null : (
            <>
              <div className="t-hero">
                {perMile(row.allInPerMile).replace("/mi", "")}
                <small>/mi all-in</small>
              </div>
              <div className="t-dim">
                on {miles(row.totalMiles)} · {home}
              </div>
            </>
          )
        }
      />
      {verdict.ruler ? <VerdictRuler ruler={verdict.ruler} state={verdict.state} /> : <p className="t-note t-dim">No ruler: the card does not draw what it does not know.</p>}
      {ladder.length > 0 ? <VerdictLadder lines={ladder} /> : null}
      <VerdictRests ground={ground} />
      <p className="t-note">{row.labourNote}</p>
      {d.routeMinimum ? (
        <p className="tl-note" data-met={d.routeMinimum.meets ? "yes" : "no"}>
          {d.routeMinimum.meets ? `Meets route minimum of ${usd(d.routeMinimum.expected, 0)}.` : `Under route minimum of ${usd(d.routeMinimum.expected, 0)}: pay is ${usd(d.fees.net, 0)} after fees.`}
        </p>
      ) : null}
      <details className="qt-figures">
        <summary>See all the figures</summary>
        <dl className="rc-facts">
          <div>
            <dt>Load rate after fees (loaded miles)</dt>
            <dd>{perMile(d.metrics.loadRpm)}</dd>
          </div>
          <div>
            <dt>Pickup rate (to pickup too)</dt>
            <dd>{perMile(d.metrics.pickupRpm)}</dd>
          </div>
          <div>
            <dt>Truck cost a mile this load</dt>
            <dd>{perMile(d.metrics.truckCostPerMile)}</dd>
          </div>
          <div>
            <dt>Left after all trip costs</dt>
            <dd className={d.metrics.profitPerMile != null && d.metrics.profitPerMile < 0 ? "neg" : undefined}>{d.metrics.profitPerMile == null ? "—" : `${d.metrics.profitPerMile < 0 ? "−" : ""}${perMile(d.metrics.profitPerMile < 0 ? -d.metrics.profitPerMile : d.metrics.profitPerMile)}`}</dd>
          </div>
          <div>
            <dt>Margin after fuel</dt>
            <dd>{d.metrics.marginAfterFuelPct == null ? "Needs fuel" : `${d.metrics.marginAfterFuelPct < 0 ? "−" : ""}${(d.metrics.marginAfterFuelPct < 0 ? -d.metrics.marginAfterFuelPct : d.metrics.marginAfterFuelPct).toFixed(1)}%`}</dd>
          </div>
          <div>
            <dt>Fuel for the trip</dt>
            <dd>{d.metrics.fuelTotal == null ? "Needs fuel" : usd(d.metrics.fuelTotal, 0)}</dd>
          </div>
          <div>
            <dt>On the clock</dt>
            <dd>{`${d.metrics.tripHours.toFixed(1)} h`}{d.metrics.rph != null ? ` · ${usd(d.metrics.rph, 2)} an hour` : ""}</dd>
          </div>
        </dl>
        <p className="rc-eyebrow">What the pay becomes</p>
        <dl className="rc-facts">
          <div>
            <dt>Pay with surcharge</dt>
            <dd>{usd(d.fees.gross, 2)}</dd>
          </div>
          {d.fees.carrier > 0 ? (
            <div>
              <dt>{`Carrier's cut (${(d.fees.carrierPct * 100).toFixed(0)}%)`}</dt>
              <dd>{`−${usd(d.fees.carrier, 2)}`}</dd>
            </div>
          ) : null}
          {d.fees.factoring > 0 ? (
            <div>
              <dt>{`Factoring (${(d.fees.factoringPct * 100).toFixed(1)}%)`}</dt>
              <dd>{`−${usd(d.fees.factoring, 2)}`}</dd>
            </div>
          ) : null}
          {d.fees.rider > 0 ? (
            <div>
              <dt>Insurance rider</dt>
              <dd>{`−${usd(d.fees.rider, 2)}`}</dd>
            </div>
          ) : null}
          <div>
            <dt>
              <b>Net pay</b>
            </dt>
            <dd>
              <b>{usd(d.fees.net, 2)}</b>
            </dd>
          </div>
        </dl>
      </details>
      {notes.length > 0 ? (
        <ul className="rc-todo qt-notes">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
      {row.warnings.length > 0 ? (
        <ul className="rc-warns-list">
          {row.warnings.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      ) : null}
      {lane ? <p className="t-note t-dim">{`Compared with ${ground[2]!.label.toLowerCase()}: ${perMile(lane.perMile)} on loaded miles${verdict.ruler?.market ? `, ${perMile(verdict.ruler.market.value)} over every mile` : ""}.`}</p> : null}
    </div>
    </ExplainScope>
  );
}
