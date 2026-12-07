-- Fuel review 2026-12-06, Phase 2.1 (Chris's OK, 2026-12-07): a fuel purchase bought in a Canadian province carries the flag "canada" (lib/fuel-exceptions.ts), and a person can clear it to
-- record that the purchase was handled outside the desk. Clearing never puts it back into US totals or driver pay; that rule is in the code. The review table only took the first ten
-- flag codes, so it is widened to take this one too. Nothing else changes, and no row is touched.

ALTER TABLE "fuel_flag_reviews" DROP CONSTRAINT IF EXISTS "fuel_flag_reviews_code_check";
ALTER TABLE "fuel_flag_reviews" ADD CONSTRAINT "fuel_flag_reviews_code_check" CHECK ("code" IN ('canada', 'over_capacity', 'duplicate', 'price_high', 'price_low', 'charge_mismatch', 'discount_over_price', 'zero_amount', 'non_diesel', 'no_state', 'no_truck'));
