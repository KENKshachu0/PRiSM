import tzLookup from "@photostructure/tz-lookup";

/** Named time zones keep daylight saving rules. Numeric offsets do not. */
export function isShopTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 100 || !/^[A-Za-z][A-Za-z0-9_+./-]*$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Resolve the UI's IANA time zone from a WGS84 location, without network requests. */
export function resolveLocationTimeZone(latitude: number, longitude: number): string {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw new RangeError("Invalid location coordinates.");
  }
  return tzLookup(latitude, longitude);
}
