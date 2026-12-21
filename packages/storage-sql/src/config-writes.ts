import type { ConfigEntity, ConfigRow } from "@prism/core";
import type { Refusal } from "./effect-writes/types";
import type { SqlStatement, SqlValue } from "./repositories";

type ConfigTable = {
  table: string;
  /** The columns of `key`, besides the shop. */
  keys: readonly string[];
  /** The column holding the shop's id, when it is not `shop_id`: the shop's own row. */
  shopColumn?: string;
  /** How the table writes when a row last changed: an ISO time, or SQLite's own form. */
  updatedAt?: "iso" | "sql";
  /** The table's creation time, filled in for a new row. */
  createdAt?: "iso";
  /** What must still hold once the row has changed: statements that fail the whole commit when it does not. */
  holds?: (shop: string, change: { before: ConfigRow | null; after: ConfigRow | null }) => SqlStatement[];
  /** What the database refusing such a change means. */
  refusals?: readonly Refusal[];
  /** What goes with a row when it is removed; it runs before the row itself does. */
  remove?: (shop: string, key: Readonly<Record<string, string>>) => SqlStatement[];
};

/** Everything a resource keeps beside its own row, which goes when it does. */
function resourceRemoval(shop: string, key: Readonly<Record<string, string>>): SqlStatement[] {
  const id = key.id!;
  const statement = (sql: string, params: SqlValue[] = [id]): SqlStatement => ({ sql, params });
  return [
    // A ticket names no shop of its own; the resource's does.
    statement(`DELETE FROM machine_tickets WHERE machine_id IN (SELECT id FROM machines WHERE shop_id = ${shop} AND id = ?)`),
    // An event that changed something stays, and keeps saying where it happened.
    statement(`UPDATE shop_events SET device_id = NULL, payload_json = json_insert(payload_json, '$.resourceName',
      (SELECT name FROM machines WHERE shop_id = ${shop} AND id = ?)) WHERE shop_id = ${shop} AND device_id = ? AND effects_json IS NOT NULL`, [id, id]),
    statement(`DELETE FROM shop_events WHERE shop_id = ${shop} AND device_id = ?`),
    statement(`DELETE FROM device_state WHERE shop_id = ${shop} AND device_id = ?`),
    statement(`DELETE FROM resource_shop_stock WHERE shop_id = ${shop} AND resource_id = ?`),
    statement(`DELETE FROM resource_shop_receipts WHERE shop_id = ${shop} AND resource_id = ?`),
  ];
}

/**
 * A shop keeps an owner. Checked after the change and within its commit, so two people taking ownership from each other at
 * once cannot both succeed: when none is left, a row that cannot be one is inserted.
 */
const keepsAnOwner: Pick<ConfigTable, "holds" | "refusals"> = {
  holds: (shop, { before, after }) => (before?.role === "owner" && after?.role !== "owner" ? [{
    sql: `INSERT INTO shop_members (id, shop_id, user_id, role)
          SELECT NULL, ${shop}, NULL, NULL WHERE NOT EXISTS (SELECT 1 FROM shop_members WHERE shop_id = ${shop} AND role = 'owner')`,
    params: [],
  }] : []),
  refusals: [{ when: "NOT NULL constraint failed: shop_members.", code: "LAST_OWNER_REQUIRED", message: "至少需要保留一位店铺负责人" }],
};

const settings: ConfigTable = { table: "app_settings", keys: ["key"], updatedAt: "iso" };

export const pricingIdentityGroupRefusal: Refusal = {
  when: "IDENTITY_GROUP_NOT_FOUND",
  code: "IDENTITY_GROUP_NOT_FOUND",
  message: "计费档位引用的身份组不存在。",
};

/** Everything a bot keeps beside its own row, which goes when it does. */
function botRemoval(shop: string, key: Readonly<Record<string, string>>): SqlStatement[] {
  const id = key.id!;
  return [
    { sql: `DELETE FROM shop_bot_state WHERE shop_id = ${shop} AND bot_id = ?`, params: [id] },
    { sql: `DELETE FROM bot_webhook_dedup WHERE bot_id = ?`, params: [id] },
  ];
}

/** Where each thing a config effect changes is kept. */
export const configTables: Readonly<Record<ConfigEntity, ConfigTable>> = {
  resource: { table: "machines", keys: ["id"], updatedAt: "sql", remove: resourceRemoval },
  capability: { table: "device_capabilities", keys: ["device_id", "capability"], updatedAt: "iso", createdAt: "iso" },
  resource_group: { table: "resource_groups", keys: ["id"], updatedAt: "iso", createdAt: "iso" },
  node: { table: "shop_nodes", keys: ["id"], updatedAt: "iso", createdAt: "iso" },
  shop_bot: { table: "shop_bots", keys: ["id"], updatedAt: "iso", createdAt: "iso", remove: botRemoval },
  api_token: { table: "api_tokens", keys: ["id"], createdAt: "iso" },
  ha_connection: settings,
  location_settings: settings,
  // A plan keeps its own times, and each change that matters to billing makes a version of it (the table's triggers).
  pricing_plan: { table: "pricing_configs", keys: ["id"], refusals: [pricingIdentityGroupRefusal] },
  pricing_effect: { table: "pricing_effects", keys: ["id"] },
  asset_definition: { table: "asset_definitions", keys: ["type", "code"] },
  present: { table: "presents", keys: ["id"] },
  redeem_code: { table: "redeem_codes", keys: ["id"] },
  gift_offer: { table: "self_service_gift_offers", keys: ["present_id"] },
  shop: { table: "shops", keys: [], shopColumn: "id", updatedAt: "sql" },
  billing_settings: { table: "shop_billing_settings", keys: [] },
  identity_group: {
    table: "identity_groups", keys: ["id"], updatedAt: "iso", createdAt: "iso",
    refusals: [{ when: "IDENTITY_GROUP_IN_USE", code: "IDENTITY_GROUP_IN_USE", message: "身份组已被计费方案或待生效调价计划引用。" }],
  },
  member: { table: "shop_members", keys: ["id"], ...keepsAnOwner },
  shop_setting: settings,
};

/** The statements that take a row from `before` to `after`. `differs` says which columns the writer must set. */
export function configStatements(
  shop: string,
  input: { entity: ConfigEntity; key: Readonly<Record<string, string>>; before: ConfigRow | null; after: ConfigRow | null },
  at: Date,
): SqlStatement[] {
  const { entity, key, before, after } = input;
  const spec = configTables[entity];
  const keyed = spec.keys.map((column) => {
    const value = key[column];
    if (value === undefined) throw new Error(`A ${entity} change names no ${column}.`);
    return value;
  });
  const shopColumn = spec.shopColumn ?? "shop_id";
  const where = [`${shopColumn} = ${shop}`, ...spec.keys.map((column) => `${column} = ?`)].join(" AND ");
  const holds = spec.holds?.(shop, { before, after }) ?? [];
  if (after === null) return [...(spec.remove?.(shop, key) ?? []), { sql: `DELETE FROM ${spec.table} WHERE ${where}`, params: keyed }, ...holds];
  const columns = Object.keys(after).filter((column) => before === null || after[column] !== before[column]);
  const unsafe = columns.find((column) => !/^[a-z_]+$/.test(column));
  if (unsafe) throw new Error(`${unsafe} is not a column.`);
  const stamp = at.toISOString();
  const values: SqlValue[] = columns.map((column) => after[column]!);
  if (before === null) {
    const stamps = [spec.createdAt && !("created_at" in after) ? "created_at" : null, spec.updatedAt === "iso" && !("updated_at" in after) ? "updated_at" : null]
      .filter((column): column is string => !!column);
    const names = [...spec.keys, ...columns, ...stamps];
    return [{
      // A row added meanwhile breaks the table's uniqueness here, and with it the whole commit.
      sql: `INSERT INTO ${spec.table} (${[shopColumn, ...names].join(", ")}) VALUES (${[shop, ...names.map(() => "?")].join(", ")})`,
      params: [...keyed, ...values, ...stamps.map(() => stamp)],
    }, ...holds];
  }
  const sets = columns.map((column) => `${column} = ?`);
  if (spec.updatedAt === "sql") sets.push("updated_at = CURRENT_TIMESTAMP");
  if (spec.updatedAt === "iso") {
    sets.push("updated_at = ?");
    values.push(stamp);
  }
  return sets.length ? [{ sql: `UPDATE ${spec.table} SET ${sets.join(", ")} WHERE ${where}`, params: [...values, ...keyed] }, ...holds] : [];
}
