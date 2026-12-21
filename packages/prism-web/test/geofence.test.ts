import { expect, test } from "bun:test";
import { geofenceOf, geofencePatch } from "../src/ui/merchant/geofence";

const saved = geofenceOf({
  id: "shop", publicId: "code", name: "Arcade",
  latitude: 31.23, longitude: 121.47, radius_meters: 80,
  timeZone: "Asia/Tokyo", timeZoneOverride: "Asia/Tokyo",
});

test("a geofence edit never submits a stale time zone or untouched location fields", () => {
  expect(geofencePatch(saved, saved).patch).toEqual({});
  expect(geofencePatch(saved, { ...saved, radiusMeters: "120" }).patch).toEqual({ radiusMeters: 120 });
  expect(geofencePatch(saved, { ...saved, latitude: 31.25 }).patch).toEqual({ latitude: 31.25, longitude: 121.47 });
  expect(geofencePatch(saved, { latitude: 0, longitude: 0, radiusMeters: "30" }).patch)
    .toEqual({ latitude: 0, longitude: 0, radiusMeters: 30 });
});

test("geofence validation rejects incomplete coordinates and invalid radii", () => {
  for (const fields of [{ latitude: null }, { longitude: 181 }, { latitude: NaN }, { radiusMeters: "29" }, { radiusMeters: "1001" }]) {
    expect(geofencePatch(saved, { ...saved, ...fields }).error).toBeTruthy();
  }
});
