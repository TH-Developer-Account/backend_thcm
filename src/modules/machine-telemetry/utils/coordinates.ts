// Shared by both sync paths (ConSite and InSite) — each maps its own API's
// lat/long fields via Number(...), which silently produces NaN for a
// missing or non-numeric field. Turf's point() rejects NaN with
// "coordinates must contain numbers", and since pincode resolution runs
// as one synchronous .map() over the whole batch, a single NaN coordinate
// anywhere in that batch throws out of the entire pass — discarding every
// other machine's already-good data along with it, not just the bad one.
//
// So this check has to run BEFORE a row is treated as a success, at the
// point each row is first built — not caught later inside enrichRows.
// Any row that fails this check is handled exactly like any other
// per-machine failure (same bucket as "no record returned", "missing
// pin"/"missing VIN", etc.) — logged, counted, retried automatically on
// tomorrow's run.

// Generic enough to also guard a single numeric reading (e.g. InSite's
// RuntimeHours) — not just a lat/long pair. Same reasoning applies: a
// non-finite value must never be silently coerced into a fake number
// (Number(undefined) || 0 === 0) before it's checked.
export function isFiniteNumber(value: number): boolean {
  return Number.isFinite(value);
}

// Converts a raw API field to a number the SAME way Number(...) does, with
// one critical difference: null/undefined map to NaN, not 0.
// Number(null) === 0 in plain JS — a quietly "valid" result that would let
// a genuinely missing field (confirmed: InSite represents "missing" as
// JSON null for several fields, e.g. Burnrate, Notes) slip past
// isFiniteNumber/hasValidCoordinates undetected, becoming a fake 0 hour
// reading or a fake (0, 0) "null island" coordinate instead of the
// rejection it should trigger. Use this — not a bare Number(...) — for
// any raw field from an external API that isFiniteNumber/hasValidCoordinates
// will later validate.
export function toSafeNumber(value: unknown): number {
  if (value === null || value === undefined) return NaN;
  return Number(value);
}

export function hasValidCoordinates(
  latitude: number,
  longitude: number,
): boolean {
  return isFiniteNumber(latitude) && isFiniteNumber(longitude);
}
