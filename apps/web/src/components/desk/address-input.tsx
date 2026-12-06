"use client";

import React from "react";
import { createPortal } from "react-dom";
import { addressReady } from "@/lib/geo";

/** A suggestion as /geo/suggest gives it: the label alone (Mapbox's temporary results are not kept, points included). */
type Suggestion = { label: string };

/**
 * An address or city box that suggests places as you type ("dal" offers Dallas, TX). Picking one writes its label into the box; typing
 * anything else is always allowed, so a place the map does not know is still typed in full. Suggestions come from the desk's own
 * /geo/suggest (the token stays on the server); a request that a newer keystroke has overtaken is cancelled, and nothing is asked
 * until there is enough to look up. With no key or no answer the box is a plain input.
 */
import { uiZoom } from "@/lib/ui-zoom";
export function AddressInput({ value, onChange, placeholder, label, invalid, disabled, autoFocus, onEnter, suggest = true }: { value: string; onChange: (text: string) => void; placeholder?: string; label: string; invalid?: boolean; disabled?: boolean; autoFocus?: boolean; onEnter?: () => void; /** False for a role /geo/suggest refuses: the box is a plain input and never asks (Customers m1). */ suggest?: boolean }) {
  const id = React.useId();
  const [places, setPlaces] = React.useState<Suggestion[]>([]);
  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState(-1);
  // After a pick (or Escape) the box stays quiet until the next keystroke, so the list does not reopen over what was just chosen.
  const quiet = React.useRef(false);
  const focused = React.useRef(false);
  const field = React.useRef<HTMLInputElement>(null);
  // The list is drawn on the page itself, not inside the form, so a dialog or a card can never clip it; it opens upward when the box is near the bottom.
  const [place, setPlace] = React.useState<React.CSSProperties | null>(null);

  React.useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const r = field.current?.getBoundingClientRect();
      if (!r) return;
      const z = uiZoom();
      const vh = window.innerHeight / z;
      const rTop = r.top / z;
      const rBottom = r.bottom / z;
      const below = vh - rBottom - 12;
      const above = rTop - 12;
      const up = below < 180 && above > below;
      setPlace({ left: r.left / z, width: r.width / z, maxHeight: Math.max(96, Math.min(260, up ? above : below)), ...(up ? { bottom: vh - rTop + 4 } : { top: rBottom + 4 }) });
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, places.length]);

  React.useEffect(() => {
    if (!suggest || quiet.current || !focused.current || disabled || !addressReady(value)) {
      setPlaces([]);
      setOpen(false);
      return;
    }
    const ctl = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        // Lower case: the lookup does not care, so "dallas" and "Dallas" are one request, one cached answer and one count against the allowance.
        const res = await fetch(`/geo/suggest?q=${encodeURIComponent(value.trim().toLowerCase())}`, { signal: ctl.signal });
        if (!res.ok) return;
        const body = (await res.json()) as { places?: Suggestion[] };
        // The answer can land after the box was left, or after Escape. A list opened then has nothing to close it: it sits over the next field and takes its clicks, and changes the address.
        if (!focused.current || quiet.current) return;
        const next = (body.places ?? []).filter((p) => p.label.toLowerCase() !== value.trim().toLowerCase());
        setPlaces(next);
        setActive(-1);
        setOpen(next.length > 0);
      } catch {
        /* cancelled or offline: the box stays a plain input */
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
      ctl.abort();
    };
  }, [value, disabled, suggest]);

  const pick = (p: Suggestion) => {
    quiet.current = true;
    onChange(p.label);
    setOpen(false);
    setPlaces([]);
  };

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    // Before the list is open too: Escape also turns down an answer that is still on its way.
    if (e.key === "Escape") quiet.current = true;
    // Enter with no suggestion chosen moves on to the next field (the desk's fast way through a quote). With one chosen, Enter picks it, as it always has.
    if (e.key === "Enter" && onEnter && !e.nativeEvent.isComposing && !(open && places.length > 0 && active >= 0)) {
      e.preventDefault();
      onEnter();
      return;
    }
    if (!open || places.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => (a + 1) % places.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (a <= 0 ? places.length - 1 : a - 1));
    } else if (e.key === "Enter" && active >= 0) {
      e.preventDefault();
      pick(places[active]!);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
    }
  }

  return (
    <span className="ai">
      <input
        ref={field}
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open && active >= 0 ? `${id}-${active}` : undefined}
        aria-invalid={invalid ? true : undefined}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        autoFocus={autoFocus}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => {
          quiet.current = false;
          onChange(e.target.value);
        }}
        onFocus={() => {
          focused.current = true;
        }}
        onBlur={() => {
          focused.current = false;
          window.setTimeout(() => setOpen(false), 120);
        }}
        onKeyDown={onKeyDown}
      />
      {open && place
        ? createPortal(
            <ul id={`${id}-list`} role="listbox" aria-label={`${label}: suggestions`} className="ai-list" style={place}>
              {places.map((p, i) => (
                <li key={p.label} id={`${id}-${i}`} role="option" aria-selected={i === active} className="ai-opt" onMouseDown={(e) => e.preventDefault()} onClick={() => pick(p)} onMouseEnter={() => setActive(i)}>
                  {p.label}
                </li>
              ))}
            </ul>,
            document.body
          )
        : null}
      <span className="db-sr-only" role="status">
        {open ? `${places.length} suggestions` : ""}
      </span>
    </span>
  );
}
