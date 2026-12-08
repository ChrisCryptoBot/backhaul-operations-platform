import type { Prisma } from "@prisma/client";
import { terminalFilter, type Terminals } from "@/lib/scope";
import { CANADA_CODES } from "@/lib/fuel-normalize";

/**
 * The terminal fence for Fuel writes (Fuel review 1.1). A purchase belongs to the terminal of the truck it was bought on; a person limited to some terminals may clear, reopen, remove or
 * re-read only those purchases. A purchase on no truck, or on a truck based nowhere, is outside every limit (scope.ts `currentAllowed`). `allowed` is the person's limit, never the header's
 * view: looking at one terminal does not take away the right to work the others. Null is not limited and adds nothing.
 */
export const fuelInScope = (allowed: Terminals): Prisma.FuelTransactionWhereInput => (allowed == null ? {} : { vehicle: { terminal: terminalFilter(allowed) } });

/** The trucks a person limited to some terminals may set a card on or read the card of. */
export const truckInScope = (allowed: Terminals): Prisma.VehicleWhereInput => (allowed == null ? {} : { terminal: terminalFilter(allowed) });

/** The trailers a person limited to some terminals may read or change (Trailers plan 1.1). */
export const trailerInScope = (allowed: Terminals): Prisma.TrailerWhereInput => (allowed == null ? {} : { terminal: terminalFilter(allowed) });

export const OUT_OF_SCOPE_PURCHASE = "That purchase is not on this desk.";

/**
 * Canada (Fuel review 2.1): purchases bought in a province, and every other purchase. A plain `notIn` would also drop a purchase with no state (SQL's NULL is never "not in" anything), so the
 * other side says so: a purchase with no state is still counted. Put each in an AND when the query has an OR of its own.
 */
export const CANADIAN: Prisma.FuelTransactionWhereInput = { purchaseState: { in: [...CANADA_CODES] } };
export const NOT_CANADIAN: Prisma.FuelTransactionWhereInput = { OR: [{ purchaseState: null }, { purchaseState: { notIn: [...CANADA_CODES] } }] };
