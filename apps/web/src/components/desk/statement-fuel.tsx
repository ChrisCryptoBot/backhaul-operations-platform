import React from "react";
import { dayYear, gallons, usd } from "@/lib/desk-format";
import type { FuelLine } from "@/lib/settlement";
import { DEDUCTION_ROW_LABEL, hasEscrow, type DeductionLine, type EscrowAccounting } from "@/lib/deductions";

/** A purchase's day is a calendar date: read it at noon UTC so no clock moves it to a neighbouring day. */
const dayOf = (on: string) => dayYear(new Date(`${on}T12:00:00Z`), "UTC");

/**
 * The fuel card ledger on a driver statement: each purchase deducted with its day, where, gallons and what the card was charged, and the total that came off. Plain table markup, so it prints as
 * the sheet's other tables do (the `.rp` sheet). Nothing here when no fuel was deducted.
 */
export function FuelLedger({ fuel, total, caption = "Fuel card purchases deducted" }: { fuel: FuelLine[]; total: number; caption?: string }) {
  if (fuel.length === 0) return null;
  return (
    <>
      <h2>Fuel card</h2>
      <table aria-label={caption}>
        <thead>
          <tr>
            <th>Date</th>
            <th>Where</th>
            <th>Load</th>
            <th className="num">Gallons</th>
            <th className="num">Charged</th>
          </tr>
        </thead>
        <tbody>
          {fuel.map((f) => (
            <tr key={f.id}>
              <td>{dayOf(f.on)}</td>
              <td>{f.location ?? "—"}</td>
              <td>{f.loadNumber ?? "—"}</td>
              <td className="num">{gallons(f.gallons)}</td>
              <td className="num rp-bad">{usd(-f.amount, 2)}</td>
            </tr>
          ))}
          <tr>
            <td colSpan={4}>
              <b>Fuel card, {fuel.length} {fuel.length === 1 ? "purchase" : "purchases"}</b>
            </td>
            <td className="num rp-bad">
              <b>{usd(-total, 2)}</b>
            </td>
          </tr>
        </tbody>
      </table>
    </>
  );
}

/**
 * Recurring deductions, escrow held and escrow released on a statement (Wave 4 step 3), each signed as it is on the statement, and what they come to. Nothing here when there are none.
 */
export function DeductionLedger({ deductions, total }: { deductions: DeductionLine[]; total: number }) {
  if (deductions.length === 0) return null;
  return (
    <>
      <h2>Deductions, escrow and advances</h2>
      <table aria-label="Deductions, escrow and advances">
        <tbody>
          {deductions.map((d, i) => (
            <tr key={i}>
              <td>
                {d.label}
                <div className="rp-meta">
                  {DEDUCTION_ROW_LABEL[d.kind]}
                  {d.basis ? ` · ${d.basis}` : ""}
                </div>
              </td>
              <td className={`num ${d.amount < 0 ? "rp-bad" : ""}`}>{usd(d.amount, 2)}</td>
            </tr>
          ))}
          <tr>
            <td>
              <b>Deductions, escrow and advances</b>
            </td>
            <td className={`num ${total < 0 ? "rp-bad" : ""}`}>
              <b>{usd(total, 2)}</b>
            </td>
          </tr>
        </tbody>
      </table>
    </>
  );
}

/** The escrow fund as this statement found and left it (49 CFR 376.12(k)(3)): nothing here for a driver with no escrow. */
export function EscrowLedger({ escrow }: { escrow: EscrowAccounting | null }) {
  if (!hasEscrow(escrow)) return null;
  const rows: Array<[string, number]> = [
    ["Held before this statement", escrow.beforeCents],
    ["Added on this statement", escrow.heldCents],
    ["Released on this statement", 0 - escrow.releasedCents]
  ];
  return (
    <>
      <h2>Escrow held for the driver</h2>
      <table aria-label="Escrow held for the driver">
        <tbody>
          {rows.map(([label, c]) => (
            <tr key={label}>
              <td>{label}</td>
              <td className="num">{usd(c / 100, 2)}</td>
            </tr>
          ))}
          <tr>
            <td>
              <b>Held after this statement</b>
            </td>
            <td className="num">
              <b>{usd(escrow.afterCents / 100, 2)}</b>
            </td>
          </tr>
        </tbody>
      </table>
    </>
  );
}

/** The statement's bottom line: pay for the loads, less fuel, plus the adjustments and the deductions, and the net. With neither fuel nor deductions it is the single total line it always was. */
export function NetPay({ driverName, loadsTotal, fuelTotal, adjustmentsTotal, deductionsTotal = 0, total, hasFuel, hasDeductions = false, label = "Total" }: { driverName: string; loadsTotal: number; fuelTotal: number; adjustmentsTotal: number; deductionsTotal?: number; total: number; hasFuel: boolean; hasDeductions?: boolean; label?: string }) {
  const net = hasFuel || hasDeductions;
  return (
    <>
      <h2>{net ? "Net pay" : label}</h2>
      <table aria-label={net ? "Net pay" : label}>
        <tbody>
          {net ? (
            <>
              <tr>
                <td>Pay for loads</td>
                <td className="num">{usd(loadsTotal, 2)}</td>
              </tr>
              {hasFuel ? (
                <tr>
                  <td>Fuel card</td>
                  <td className="num rp-bad">{usd(-fuelTotal, 2)}</td>
                </tr>
              ) : null}
              <tr>
                <td>Adjustments</td>
                <td className={`num ${adjustmentsTotal < 0 ? "rp-bad" : ""}`}>{usd(adjustmentsTotal, 2)}</td>
              </tr>
              {hasDeductions ? (
                <tr>
                  <td>Deductions, escrow and advances</td>
                  <td className={`num ${deductionsTotal < 0 ? "rp-bad" : ""}`}>{usd(deductionsTotal, 2)}</td>
                </tr>
              ) : null}
            </>
          ) : null}
          <tr>
            <td>
              <b>{net ? `Net pay to ${driverName}` : `Total to ${driverName}`}</b>
            </td>
            <td className="num">
              <b>{usd(total, 2)}</b>
            </td>
          </tr>
        </tbody>
      </table>
    </>
  );
}
