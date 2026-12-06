import type { DraftDto } from "@/app/(desk)/actions";
import type { QuoteStop, QuoteValues } from "@/lib/quote";
import { toCentralLocal } from "@/lib/zoned";

export type RateConInputDraft = {
  load: {
    brokerName?: string | null;
    brokerMcNumber?: string | null;
    brokerPhone?: string | null;
    brokerEmail?: string | null;
    loadNumber?: string | null;
    rateConNumber?: string | null;
    proNumber?: string | null;
    bolNumber?: string | null;
    poNumber?: string | null;
    originAddress?: string | null;
    destinationAddress?: string | null;
    trailerType?: string | null;
    commodity?: string | null;
    pieceCount?: number | null;
    palletCount?: number | null;
    reeferSetTempF?: number | null;
    reeferMinF?: number | null;
    reeferMaxF?: number | null;
    reeferMode?: string | null;
    hazmatClass?: string | null;
    hazmatUnNumber?: string | null;
    hazmatPackingGroup?: string | null;
    hazmatEmergencyPhone?: string | null;
    quotedRevenue?: number | null;
    loadedMiles?: number | null;
    payTermsDays?: number | null;
    paymentTerms?: string | null;
  };
  stops: Array<{
    stopRole?: "pickup" | "delivery" | string;
    addressString?: string | null;
    facilityName?: string | null;
    timeWindowEarliest?: string | Date | null;
    timeWindowLatest?: string | Date | null;
    referenceNumbers?: string[] | null;
    contactName?: string | null;
    contactPhone?: string | null;
    stopNotes?: string | null;
    zone?: string;
  }>;
  printed?: {
    weightLbs?: number | null;
    dimensions?: { lengthFt?: number | null; widthFt?: number | null; heightIn?: number | null } | null;
    commodity?: string | null;
    dockTerms?: string | null;
    detentionFreeMinutes?: number | null;
    detentionHourlyRate?: number | null;
    notes?: string | null;
  } | null;
};

export type RateConToQuoteResult = {
  values: QuoteValues;
  filledCount: number;
  filledFields: string[];
  /** What the document wrote over (a value that was typed, now different) or took away, in words: "Offer $2,300 → $2,400", "Fuel surcharge cleared". Said to the person, who can Undo. */
  changed: string[];
};

/** The empty miles and the drive hours that belong to a route: a new route makes them the old lane's. */
const isRouteKey = (k: string) => k === "emptyToPickup" || k === "emptyHome" || k === "loadedHours" || k.startsWith("empty:");

const localIso = (v: string | Date | null | undefined, zone?: string): string => {
  if (!v) return "";
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? toCentralLocal(ms, zone) : "";
};

/**
 * Maps a rate confirmation reading into Quote values with zero field loss:
 * money, references (`loadNumber`, `rateConNumber`, `proNumber`, `bolNumber`, `poNumber`),
 * freight specs (`commodity`, `pieceCount`, `palletCount`, reefer, hazmat), dock/detention terms,
 * notes, and every stop's facility, open/close times, contact phone, references, and notes.
 */
export function rateConDraftToQuote(draft: DraftDto | RateConInputDraft, current: QuoteValues, opts: { fileName?: string } = {}): RateConToQuoteResult {
  const load = draft.load;
  const printed = draft.printed;
  const next: QuoteValues = {
    ...current,
    stops: [...current.stops],
    manual: [...current.manual]
  };
  const filledFields: string[] = [];
  const changed: string[] = [];
  const shown = (key: keyof QuoteValues, v: string) => (key === "offer" ? `$${Number(v).toLocaleString("en-US")}` : v);
  /** Fields that hold a code, not words ("other:Cargo van", "flatbed"): the toast names the field and leaves the value to the form. */
  const coded = (key: keyof QuoteValues) => key === "trailer" || key === "reeferMode";

  const setField = <K extends keyof QuoteValues>(key: K, val: QuoteValues[K], label: string) => {
    if (val !== undefined && val !== "" && val !== current[key]) {
      const was = current[key];
      // Typed wins until the person says otherwise: a value written over is named, so the toast can say what changed and Undo can put it back.
      if (typeof was === "string" && was.trim() !== "" && typeof val === "string") changed.push(coded(key) ? `${label} changed` : `${label} ${shown(key, was)} → ${shown(key, val)}`);
      next[key] = val;
      filledFields.push(label);
    }
  };

  if (load.quotedRevenue != null && load.quotedRevenue > 0) {
    setField("offer", String(load.quotedRevenue), "Offer");
    // A rate confirmation's total is all-in: any fuel surcharge is inside it. A surcharge typed for the old offer would be counted a second time on top, so it goes, and the person is told.
    if ((current.fsc ?? "").trim() !== "") {
      next.fsc = "";
      changed.push("Fuel surcharge cleared (the document's total includes it)");
    }
  }
  // Miles the document printed are the contract's: marked as typed, so the road measure that follows fills only the empty miles and never writes over them. With none printed, the
  // map measures them (a mark left from an earlier figure is taken off).
  if (load.loadedMiles != null && load.loadedMiles > 0) {
    setField("loadedMiles", String(load.loadedMiles), "Loaded miles");
    if (!next.manual.includes("loadedMiles")) next.manual.push("loadedMiles");
  } else {
    next.manual = next.manual.filter((m) => m !== "loadedMiles" && m !== "loadedHours");
  }
  if (load.brokerName) setField("broker", load.brokerName, "Customer");
  if (load.brokerMcNumber) setField("brokerMc", load.brokerMcNumber, "Customer MC");
  if (load.brokerPhone) setField("brokerPhone", load.brokerPhone, "Customer phone");
  if (load.brokerEmail) setField("brokerEmail", load.brokerEmail, "Customer email");
  if (load.loadNumber) setField("loadNumber", load.loadNumber, "Load #");
  const rcNumber = load.rateConNumber ?? load.loadNumber;
  if (rcNumber) setField("rateConNumber", rcNumber, "Rate con #");
  if (load.proNumber) setField("proNumber", load.proNumber, "PRO #");
  if (load.bolNumber) setField("bolNumber", load.bolNumber, "BOL #");
  if (load.poNumber) setField("poNumber", load.poNumber, "PO #");
  if (load.trailerType) setField("trailer", load.trailerType, "Trailer");
  const commodity = load.commodity ?? printed?.commodity;
  if (commodity) setField("commodity", commodity, "Commodity");
  if (load.pieceCount != null && load.pieceCount > 0) setField("pieceCount", String(load.pieceCount), "Pieces");
  if (load.palletCount != null && load.palletCount > 0) setField("palletCount", String(load.palletCount), "Pallets");
  if (printed?.weightLbs != null && printed.weightLbs > 0) setField("weightLbs", String(printed.weightLbs), "Weight");
  // The freight's size, so the truck fit sees an oversize or overheight load (lib/load-fit.ts).
  const dims = printed?.dimensions;
  if (dims?.lengthFt != null && dims.lengthFt > 0) setField("lengthFt", String(dims.lengthFt), "Length");
  if (dims?.widthFt != null && dims.widthFt > 0) setField("widthFt", String(dims.widthFt), "Width");
  if (dims?.heightIn != null && dims.heightIn > 0) setField("heightIn", String(dims.heightIn), "Height");
  if (load.reeferSetTempF != null && Number.isFinite(load.reeferSetTempF)) setField("reeferSetTempF", String(load.reeferSetTempF), "Reefer set temp");
  if (load.reeferMinF != null && Number.isFinite(load.reeferMinF)) setField("reeferMinF", String(load.reeferMinF), "Reefer min");
  if (load.reeferMaxF != null && Number.isFinite(load.reeferMaxF)) setField("reeferMaxF", String(load.reeferMaxF), "Reefer max");
  if (load.reeferMode) setField("reeferMode", load.reeferMode, "Reefer mode");
  if (load.hazmatClass) setField("hazmatClass", load.hazmatClass, "Hazmat class");
  if (load.hazmatUnNumber) setField("hazmatUnNumber", load.hazmatUnNumber, "Hazmat UN #");
  if (load.hazmatPackingGroup) setField("hazmatPackingGroup", load.hazmatPackingGroup, "Packing group");
  if (load.hazmatEmergencyPhone) setField("hazmatEmergencyPhone", load.hazmatEmergencyPhone, "Hazmat emergency phone");
  if (load.payTermsDays != null && load.payTermsDays > 0) setField("payTermsDays", String(load.payTermsDays), "Pay terms");
  if (load.paymentTerms) setField("paymentTerms", load.paymentTerms, "Payment terms text");
  const combinedNotes = [printed?.notes?.trim(), printed?.dockTerms?.trim() ? `Dock terms: ${printed.dockTerms.trim()}` : null].filter(Boolean).join("\n").slice(0, 1000);
  if (combinedNotes) setField("notes", combinedNotes, "Notes & dock terms");
  if (printed?.detentionFreeMinutes != null && printed.detentionFreeMinutes >= 0) {
    setField("detentionFreeMinutes", String(printed.detentionFreeMinutes), "Detention free time");
  }
  if (printed?.detentionHourlyRate != null && printed.detentionHourlyRate > 0) {
    setField("detentionHourlyRate", String(printed.detentionHourlyRate), "Detention hourly rate");
  }
  if (opts.fileName?.trim()) setField("rateConPath", opts.fileName.trim(), "Rate confirmation file");

  // Stops mapping: requires at least one pickup and one delivery
  if (draft.stops && draft.stops.length >= 2) {
    const stops: QuoteStop[] = draft.stops.map((s) => {
      // The time as the document printed it, on the dock's own clock (the reading worked the zone out from the stop): the form shows it as it is on the paper.
      const appointment = localIso(s.timeWindowEarliest, s.zone);
      const appointmentEnd = localIso(s.timeWindowLatest, s.zone);
      const stop: QuoteStop = {
        role: s.stopRole === "delivery" ? "delivery" : "pickup",
        address: s.addressString || "",
        appointment,
        ...(s.zone ? { zone: s.zone } : {})
      };
      if (appointmentEnd && appointmentEnd !== appointment) stop.appointmentEnd = appointmentEnd;
      if (s.facilityName) stop.facility = s.facilityName;
      if (s.contactName) stop.contactName = s.contactName;
      if (s.contactPhone) stop.contactPhone = s.contactPhone;
      if (s.stopNotes) stop.notes = s.stopNotes;
      if (Array.isArray(s.referenceNumbers) && s.referenceNumbers.length > 0) stop.refs = s.referenceNumbers.join(", ");
      return stop;
    });
    const hadRoute = current.stops.some((st) => st.address.trim() !== "");
    const sameRoute = stops.length === current.stops.length && stops.every((st, k) => st.address.trim().toLowerCase() === (current.stops[k]?.address ?? "").trim().toLowerCase());
    if (hadRoute && !sameRoute) {
      // Another route: the empty miles and drive hours on the form were the old lane's. They are cleared (typed ones too, and said so), and the map measures the new route.
      // With no stops on the form yet, what was typed was not for any lane, and stays.
      const hadTyped = current.manual.some(isRouteKey) && [current.emptyToPickup, current.emptyHome, current.loadedHours].some((v) => (v ?? "").trim() !== "");
      next.emptyToPickup = "";
      next.emptyHome = "";
      next.emptyByTruck = {};
      next.emptyHomeByTruck = {};
      next.loadedHours = "";
      next.manual = next.manual.filter((k) => !isRouteKey(k));
      changed.push(hadTyped ? "Stops replaced; the empty miles and hours you typed were for the old route" : "Stops replaced");
    }
    next.stops = stops;
    filledFields.push(`${stops.length} stops`);
  }

  return {
    values: next,
    filledCount: filledFields.length,
    filledFields,
    changed
  };
}
