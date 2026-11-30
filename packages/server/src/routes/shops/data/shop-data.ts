import type { LegacyD1Database } from "./compat.js";
import { registerShopDataJobRoutes } from "./shop-data-jobs.js";
import type { Context, Hono } from "hono";
import { requireUser } from "../../../middleware/auth.js";
import { getBillingShop, staffPrincipal, enforceRateLimits, type BillingShop, type AppBindings } from "./compat.js";
import { jsonError } from "../../../http.js";
import { businessTables } from "./shop-data-format.js";
import { addedInV8 } from "./shop-data-v2-format.js";

type C = Context<AppBindings, any, any>;
const settingsState = `(SELECT json_array(
  (SELECT COALESCE(json_group_array(json_array(key,value_json,updated_at)),'[]')
    FROM (SELECT key,value_json,updated_at FROM app_settings WHERE shop_id=s.id ORDER BY key)),
  json_array(s.name,s.latitude,s.longitude,s.radius_meters,s.hero_data,s.hero_hash,s.updated_at)) FROM shops s WHERE s.id=?)`;
const billingState = `(SELECT COALESCE(json_group_array(json_array(billing_enabled,auto_register,checkin_geo,checkout_geo,
  machine_geo,entry_pricing_ids_json,bot_contact,identity_binding_required)),'[]') FROM shop_billing_settings WHERE shop_id=?)`;
const emptyTables = [...businessTables, "api_tokens", "machines", "resource_groups", "table_seats", "device_capabilities", "device_operations", "device_events", "device_state", "player_cards", "resource_occupancies",
  ...addedInV8];
// One statement captures all target state and is reused as the atomic apply condition.
export const snapshotSql = `SELECT (${emptyTables.map(table => `(SELECT COUNT(*) FROM ${table} WHERE shop_id=?)`).join("+")})
  +(SELECT COUNT(*) FROM staff_users WHERE shop_id=? AND id NOT LIKE 'account:%')
  +(SELECT MAX(COUNT(*)-1,0) FROM shop_staff_accounts WHERE shop_id=?) AS rows,
  ${settingsState} AS settings, ${billingState} AS billing`;
export const snapshotBindings = (shopId: string) => Array(emptyTables.length + 4).fill(shopId) as string[];
type Snapshot = { rows: number; settings: string; billing: string };
export const snapshotKey = (state: Snapshot) => JSON.stringify([state.rows, state.settings, state.billing]);
export async function targetState(c: C, shopId: string) {
  const state = await (c.env.DB as LegacyD1Database).prepare(snapshotSql).bind(...snapshotBindings(shopId)).first<Snapshot>();
  if (!state) throw new Error("Missing shop data snapshot");
  return state;
}
export async function owner(c: C, rate = true) {
  const shop = await getBillingShop(c, c.req.param("shopCode")!);
  const principal = await staffPrincipal(c, shop, true);
  if (principal.staffRole !== "owner") jsonError(403, "只有店铺负责人可以导入和导出数据", "FORBIDDEN");
  if (rate) await enforceRateLimits(c, [{ key: `shop-data:${shop.id}:${requireUser(c).id}`, limit: 10, windowSeconds: 60 }]);
  return shop;
}
export function registerShopDataRoutes(app: Hono<AppBindings>) {
  registerShopDataJobRoutes(app);
}
