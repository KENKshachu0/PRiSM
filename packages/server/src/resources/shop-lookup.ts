import type { D1DatabaseLike } from "@prism/adapter-d1";
import type { TenantShop } from "../bindings.js";

/**
 * Normalizes shop record by ensuring numerical boolean representation for geo flags.
 */
export function normalizeShop(shopRow: TenantShop): TenantShop {
  return {
    ...shopRow,
    // Keep the three independent geofence settings; the aggregate is UI-only.
    checkin_geo: +!!shopRow.checkin_geo,
    checkout_geo: +!!shopRow.checkout_geo,
    machine_geo: +!!shopRow.machine_geo,
  };
}

const SHOP_QUERY = `SELECT s.id, s.public_id, s.name, s.latitude, s.longitude, s.radius_meters,
  COALESCE(b.auto_register, 0) AS auto_register,
  COALESCE(b.identity_binding_required, 1) AS identity_binding_required,
  COALESCE((SELECT json_extract(value_json, '$.enabled') FROM app_settings WHERE shop_id = s.id AND key = 'cashier.settings'), 0) AS cashier_enabled,
  COALESCE(b.checkin_geo, 0) AS checkin_geo,
  COALESCE(b.checkout_geo, 0) AS checkout_geo,
  COALESCE(b.machine_geo, 0) AS machine_geo,
  COALESCE(b.bot_contact, '') AS bot_contact,
  CASE WHEN s.hero_data IS NULL OR s.hero_data = '' THEN NULL ELSE '/api/v1/shops/' || s.public_id || '/hero?v=' || COALESCE(s.hero_hash, 'original') END AS hero_url,
  COALESCE((SELECT json_extract(value_json, '$.timeZone') FROM app_settings WHERE shop_id = s.id AND key = 'store.profile'), 'Asia/Shanghai') AS time_zone,
  COALESCE((SELECT json_extract(value_json, '$.enabled') FROM app_settings WHERE shop_id = s.id AND key = 'player.privacy'), 0) AS privacy_mode_enabled,
  (SELECT value_json FROM app_settings WHERE shop_id = s.id AND key = 'player.binding_policy') AS binding_policy_json
FROM shops s
LEFT JOIN shop_billing_settings b ON b.shop_id = s.id`;

async function queryShop(db: D1DatabaseLike, code: string): Promise<TenantShop | null> {
  return await db
    .prepare(`${SHOP_QUERY} WHERE s.public_id = ? OR s.id = ?`)
    .bind(code, code)
    .first<TenantShop>();
}

/** Resolve an explicit shop for authenticated cross-shop management endpoints. */
export async function findShopByCode(db: D1DatabaseLike, code: string): Promise<TenantShop | null> {
  const shop = await queryShop(db, code);
  return shop ? normalizeShop(shop) : null;
}

