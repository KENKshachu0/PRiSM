import type { Shop } from "../../api";

export type GeofenceDraft = {
  latitude: number | null;
  longitude: number | null;
  radiusMeters: string;
};

export function geofenceOf(shop: Shop): GeofenceDraft {
  return {
    latitude: shop.latitude,
    longitude: shop.longitude,
    radiusMeters: String(shop.radiusMeters ?? shop.radius_meters ?? 80),
  };
}

// A saved location is one coordinate pair. A radius-only edit must leave it alone.
export function geofencePatch(saved: GeofenceDraft, draft: GeofenceDraft) {
  const { latitude, longitude } = draft;
  if (latitude === null || longitude === null || !Number.isFinite(latitude) || !Number.isFinite(longitude)
      || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
    return { error: "请在地图上选择或填写店铺位置" } as const;
  }
  const radiusMeters = Number(draft.radiusMeters);
  if (!Number.isFinite(radiusMeters) || radiusMeters < 30 || radiusMeters > 1000) {
    return { error: "店铺定位范围必须在 30 到 1000 米之间" } as const;
  }
  return {
    patch: {
      ...(latitude !== saved.latitude || longitude !== saved.longitude ? { latitude, longitude } : {}),
      ...(radiusMeters !== Number(saved.radiusMeters) ? { radiusMeters } : {}),
    },
  };
}
