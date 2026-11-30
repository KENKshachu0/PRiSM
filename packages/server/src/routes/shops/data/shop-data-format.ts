import { z } from "zod";
import { sqliteSchema, toPricingConfig, type PricingConfigRow } from "@prism/storage-sql";
import { validatePricingConfig } from "@prism/core";

export const configurationTables = [
  "pricing_effects", "asset_definitions", "pricing_configs", "presents",
] as const;
// Dependency order is also the insertion order. Credentials and live hardware state are excluded.
export const businessTables = [
  ...configurationTables, "pricing_config_versions", "pricing_releases", "pricing_release_heads",
  "players", "player_identities", "cashier_profiles", "sessions", "session_pricing_releases",
  "asset_holdings", "redeem_codes", "present_claims",
  "player_checkouts", "checkout_timelines", "settlements", "settlement_charge_items",
  "settlement_adjustments", "pricing_history_entries", "pricing_cap_history_entries",
  "cashier_payments",
] as const;
/** Tables the platform no longer has, which older files still carry: an import leaves them out. */
export const retiredTables: readonly string[] = ["business_items", "business_item_orders", "self_service_gift_orders"];
/**
 * Files up to v8 carry the asset history in these two tables. Since v9 events say
 * what they changed; an import turns the rows into events instead of storing them.
 */
export const assetHistoryTables = ["asset_transactions", "asset_ledger_entries"] as const;
/** Files up to v9 name the claims of presents `redeem_records`; an import writes them to `present_claims`. */
export const redeemRecordsTable = "redeem_records";
export type TableName = typeof businessTables[number] | typeof assetHistoryTables[number] | typeof redeemRecordsTable;
const redeemRecordsSchema = `CREATE TABLE IF NOT EXISTS redeem_records (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    code_id TEXT NOT NULL,
    present_id TEXT NOT NULL,
    redeemed_at TEXT NOT NULL,
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id),
    FOREIGN KEY (shop_id, code_id) REFERENCES redeem_codes(shop_id, id),
    PRIMARY KEY (shop_id, id)
  )`;
const assetHistorySchema = [
  `CREATE TABLE IF NOT EXISTS asset_transactions (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    metadata_json TEXT,
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id),
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS asset_ledger_entries (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    transaction_id TEXT,
    asset_type TEXT NOT NULL,
    asset_code TEXT NOT NULL,
    delta INTEGER NOT NULL CHECK (typeof(delta) = 'integer'),
    reason TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id),
    FOREIGN KEY (shop_id, transaction_id) REFERENCES asset_transactions(shop_id, id),
    FOREIGN KEY (shop_id, asset_type, asset_code) REFERENCES asset_definitions(shop_id, type, code),
    PRIMARY KEY (shop_id, id)
  )`,
];
export type DataRow = Record<string, string | number | null>;
export const maxFileBytes = 10 * 1024 * 1024;
export const maxChunkBytes = 128 * 1024;
export const scopeSchema = z.enum(["configuration", "business"]);
const primitive = z.union([z.string(), z.number().finite(), z.null()]);
export const backupSchema = z.object({
  format: z.literal("prism-shop-data"), version: z.literal(1), scope: scopeSchema,
  exportedAt: z.string().datetime(),
  source: z.object({ publicId: z.string().min(1), name: z.string(), timeZone: z.string(), origin: z.string().url().optional(),
    location: z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), radiusMeters: z.number().positive() }).strict().optional(),
  }).strict(),
  storage: z.object({ timeZone: z.literal("UTC"), money: z.literal("minor-units") }).strict(),
  settings: z.object({
    /**
     * Retired: files from before billing moved onto resources. `false` means the
     * shop did not bill, so importing it clears every plan assignment.
     */
    billingEnabled: z.boolean().optional(),
    cashierEnabled: z.boolean(), autoRegister: z.boolean(),
    identityBindingRequired: z.boolean(), checkinGeo: z.boolean(), checkoutGeo: z.boolean(), machineGeo: z.boolean(),
    /** Older files: the default group's plan, from when it was the shop's default plan. */
    entryPricingIds: z.array(z.string().min(1)).max(30).optional(), botContact: z.string().max(500),
    coinCooldownMs: z.number().int().nonnegative(), defaultPresentId: z.string().min(1).nullable(),
    privacyModeEnabled: z.boolean().optional(),
  }).strict(),
  tables: z.record(z.array(z.record(primitive))),
}).strict();
export type ShopBackup = z.infer<typeof backupSchema>;
// Read only trusted, checked-in SQL. Imported table/column names never become SQL identifiers.
export const tableSchemas = Object.fromEntries([...businessTables, ...assetHistoryTables, redeemRecordsTable].map(table => {
  const sql = [...sqliteSchema, ...assetHistorySchema, redeemRecordsSchema].find(sql => sql.startsWith(`CREATE TABLE IF NOT EXISTS ${table} (`));
  if (!sql) throw new Error(`Missing backup schema: ${table}`);
  const columns = [...sql.matchAll(/\b([a-z_]+)\s+(TEXT|INTEGER|REAL)\b(\s+NOT NULL)?/g)]
    .filter(match => match[1] !== "shop_id")
    .map(match => ({ name: match[1]!, type: match[2]!, required: !!match[3] }));
  const keys = [...sql.matchAll(/(?:PRIMARY KEY|UNIQUE)\s*\(([^)]+)\)/g)]
    .map(match => match[1]!.split(",").map(column => column.trim()).filter(column => column !== "shop_id"));
  const foreignKeys = [...sql.matchAll(/FOREIGN KEY\s*\(([^)]+)\)\s*REFERENCES\s*(\w+)\s*\(([^)]+)\)/g)]
    .map(match => ({ table: match[2]!, columns: match[1]!.split(",").map(s => s.trim()).filter(s => s !== "shop_id"),
      referenced: match[3]!.split(",").map(s => s.trim()).filter(s => s !== "shop_id") }));
  const enums = [...sql.matchAll(/CHECK\s*\(\s*(\w+)\s+IN\s*\(([^)]+)\)\)/g)]
    .map(match => ({ column: match[1]!, values: match[2]!.split(",").map(value => {
      const trimmed = value.trim(); return trimmed.startsWith("'") ? trimmed.slice(1, -1) : Number(trimmed);
    }) }));
  return [table, { columns, keys, foreignKeys, enums }];
})) as Record<TableName, {
  columns: { name: string; type: string; required: boolean }[];
  keys: string[][];
  foreignKeys: { table: string; columns: string[]; referenced: string[] }[];
  enums: { column: string; values: (string | number)[] }[];
}>;

export function rowChunks(rows: DataRow[]): string[] {
  const result: string[] = [];
  let chunk: string[] = [], size = 2;
  for (const row of rows) {
    const json = JSON.stringify(row);
    const bytes = new TextEncoder().encode(json).length + 1;
    if (bytes > maxChunkBytes) throw new Error("单条数据超过 128 KiB 限制");
    if (chunk.length && size + bytes > maxChunkBytes) {
      result.push(`[${chunk.join(",")}]`); chunk = []; size = 2;
    }
    chunk.push(json); size += bytes;
  }
  if (chunk.length) result.push(`[${chunk.join(",")}]`);
  return result;
}
