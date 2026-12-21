import { z } from "zod";
import { sqliteSchema } from "@prism/storage-sql";
import {
  assetHistoryTables,
  backupSchema,
  businessTables,
  configurationTables,
  redeemRecordsTable,
  tableSchemas,
  type DataRow,
} from "./shop-data-format.js";

export const extraSchema = [
  `CREATE TABLE IF NOT EXISTS shop_billing_settings (
 shop_id TEXT NOT NULL,billing_enabled INTEGER NOT NULL CHECK(billing_enabled IN (0,1)),auto_register INTEGER NOT NULL CHECK(auto_register IN (0,1)),checkin_geo INTEGER NOT NULL CHECK(checkin_geo IN (0,1)),checkout_geo INTEGER NOT NULL CHECK(checkout_geo IN (0,1)),
 machine_geo INTEGER NOT NULL CHECK(machine_geo IN (0,1)),entry_pricing_ids_json TEXT NOT NULL,bot_contact TEXT NOT NULL,identity_binding_required INTEGER NOT NULL CHECK(identity_binding_required IN (0,1)),PRIMARY KEY(shop_id))`,
  `CREATE TABLE IF NOT EXISTS resource_groups (
 shop_id TEXT NOT NULL,id TEXT NOT NULL,name TEXT NOT NULL,enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
 default_pricing_config_id TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(shop_id,id))`,
  `CREATE TABLE IF NOT EXISTS machines (
 shop_id TEXT NOT NULL,id TEXT NOT NULL,public_id TEXT NOT NULL,name TEXT NOT NULL,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('machine','door')),
 aliases_json TEXT NOT NULL,resource_group_id TEXT,pricing_config_override_id TEXT,
 capacity INTEGER,occupancy_minutes INTEGER,
 PRIMARY KEY(shop_id,id),UNIQUE(shop_id,public_id))`,
  `CREATE TABLE IF NOT EXISTS table_seats (
 shop_id TEXT NOT NULL,player_id TEXT NOT NULL,machine_id TEXT NOT NULL,session_id TEXT NOT NULL,
 entry_session_id TEXT,entry_owned INTEGER NOT NULL CHECK(entry_owned IN (0,1)),joined_at TEXT NOT NULL,PRIMARY KEY(shop_id,player_id),UNIQUE(shop_id,session_id),
 FOREIGN KEY(shop_id,player_id) REFERENCES players(shop_id,id),
 FOREIGN KEY(shop_id,machine_id) REFERENCES machines(shop_id,id),
 FOREIGN KEY(shop_id,session_id) REFERENCES sessions(shop_id,id),
 FOREIGN KEY(shop_id,entry_session_id) REFERENCES sessions(shop_id,id))`,
  `CREATE TABLE IF NOT EXISTS account_links (
 shop_id TEXT NOT NULL,source_user_id TEXT NOT NULL,player_id TEXT,staff_id TEXT,member_role TEXT CHECK(member_role IN ('owner','staff')),
 verified_at TEXT,identities_json TEXT NOT NULL,platform_bindings_json TEXT NOT NULL,
 PRIMARY KEY(shop_id,source_user_id),UNIQUE(shop_id,player_id),UNIQUE(shop_id,staff_id),
 FOREIGN KEY(shop_id,player_id) REFERENCES players(shop_id,id),
 FOREIGN KEY(shop_id,staff_id) REFERENCES staff_users(shop_id,id))`,
  `CREATE TABLE IF NOT EXISTS shop_bots (
 shop_id TEXT NOT NULL,id TEXT NOT NULL,public_id TEXT NOT NULL,name TEXT NOT NULL,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),adapter TEXT NOT NULL,token_id TEXT,
 config_json TEXT NOT NULL,secret_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 PRIMARY KEY(shop_id,id),UNIQUE(public_id))`,
] as const;

/**
 * v1 to v11 files stored cashier payments and checkout report archive flags in
 * separate tables; v12 folds cashier payments onto `player_checkouts` and turns
 * checkout archive flags into `shop_events`.
 */
const v11LegacySchema = [
  `CREATE TABLE IF NOT EXISTS player_checkouts (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    subtotal INTEGER NOT NULL CHECK (typeof(subtotal) = 'integer'),
    total INTEGER NOT NULL CHECK (typeof(total) = 'integer'),
    status TEXT NOT NULL CHECK (status IN ('settled')),
    settled_at TEXT NOT NULL,
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id),
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS cashier_payments (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    checkout_id TEXT NOT NULL,
    staff_id TEXT NOT NULL,
    method TEXT NOT NULL CHECK (method IN ('wechat','alipay','cash','other')),
    collected_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, checkout_id),
    FOREIGN KEY (shop_id, checkout_id) REFERENCES player_checkouts(shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS checkout_report_states (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    checkout_id TEXT NOT NULL,
    archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (shop_id, checkout_id),
    FOREIGN KEY (shop_id, checkout_id) REFERENCES player_checkouts(shop_id, id)
  )`,
] as const;

/** v7 files do not say whether a seat opened its entry session (`entry_owned`, added in v8). */
const v7SeatSchema = [
  `CREATE TABLE IF NOT EXISTS table_seats (
 shop_id TEXT NOT NULL,player_id TEXT NOT NULL,machine_id TEXT NOT NULL,session_id TEXT NOT NULL,
 entry_session_id TEXT,joined_at TEXT NOT NULL,PRIMARY KEY(shop_id,player_id),UNIQUE(shop_id,session_id),
 FOREIGN KEY(shop_id,player_id) REFERENCES players(shop_id,id),
 FOREIGN KEY(shop_id,machine_id) REFERENCES machines(shop_id,id),
 FOREIGN KEY(shop_id,session_id) REFERENCES sessions(shop_id,id),
 FOREIGN KEY(shop_id,entry_session_id) REFERENCES sessions(shop_id,id))`,
] as const;

/** v2 to v6 files named the table `mahjong_seats`; v7 renamed it to `table_seats`. */
const v6SeatSchema = [
  `CREATE TABLE IF NOT EXISTS mahjong_seats (
 shop_id TEXT NOT NULL,player_id TEXT NOT NULL,machine_id TEXT NOT NULL,session_id TEXT NOT NULL,
 entry_session_id TEXT,joined_at TEXT NOT NULL,PRIMARY KEY(shop_id,player_id),UNIQUE(shop_id,session_id),
 FOREIGN KEY(shop_id,player_id) REFERENCES players(shop_id,id),
 FOREIGN KEY(shop_id,machine_id) REFERENCES machines(shop_id,id),
 FOREIGN KEY(shop_id,session_id) REFERENCES sessions(shop_id,id),
 FOREIGN KEY(shop_id,entry_session_id) REFERENCES sessions(shop_id,id))`,
] as const;

/**
 * v3 to v5 files do not say where an event came into the platform. v6 does
 * (`via`, `via_resource_id`); importing an older file leaves both empty.
 */
const v5EventSchema = [
  `CREATE TABLE IF NOT EXISTS device_events (
    shop_id TEXT NOT NULL,id TEXT NOT NULL,device_id TEXT,capability TEXT NOT NULL,kind TEXT NOT NULL,
    name TEXT NOT NULL,operation_id TEXT,parent_operation_id TEXT,origin TEXT NOT NULL,
    player_id TEXT,staff_id TEXT,payload_json TEXT NOT NULL DEFAULT '{}',occurred_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, id)
  )`,
] as const;

/**
 * v3 and v4 files record when a device confirmed an operation. v5 does not:
 * what happened at a device is an event of its own. Import drops the column.
 */
const v4OperationSchema = [
  `CREATE TABLE IF NOT EXISTS device_operations (
    shop_id TEXT NOT NULL,id TEXT NOT NULL,device_id TEXT,capability TEXT NOT NULL,action TEXT NOT NULL,
    parent_id TEXT,player_id TEXT,staff_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending','succeeded','failed')),
    counts_as_play INTEGER NOT NULL DEFAULT 0 CHECK (counts_as_play IN (0,1)),
    failure TEXT,payload_json TEXT NOT NULL DEFAULT '{}',requested_at TEXT NOT NULL,settled_at TEXT,confirmed_at TEXT,
    PRIMARY KEY (shop_id, id),
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id)
  )`,
] as const;

/** v3 files predate resource groups: a machine row had no billing binding. */
const v3MachineSchema = [
  `CREATE TABLE IF NOT EXISTS machines (
 shop_id TEXT NOT NULL,id TEXT NOT NULL,public_id TEXT NOT NULL,name TEXT NOT NULL,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('machine','door')),
 aliases_json TEXT NOT NULL,PRIMARY KEY(shop_id,id),UNIQUE(shop_id,public_id))`,
] as const;

/**
 * v2 files predate device capabilities: a machine row carried its connections
 * as columns, and commands, power states and socket connections had tables of
 * their own. Import converts them; export never writes them again.
 */
const v2DeviceSchema = [
  `CREATE TABLE IF NOT EXISTS machines (
 shop_id TEXT NOT NULL,id TEXT NOT NULL,public_id TEXT NOT NULL,name TEXT NOT NULL,
 hinata_url TEXT NOT NULL,hinata_password TEXT,ha_binding_json TEXT,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('machine','door')),ttlock_lock_id INTEGER,
 coin_key INTEGER NOT NULL,coin_after_swipe INTEGER NOT NULL CHECK(coin_after_swipe IN (0,1)),mahjong_config_json TEXT,
 aliases_json TEXT NOT NULL,PRIMARY KEY(shop_id,id),UNIQUE(shop_id,public_id))`,
  `CREATE TABLE IF NOT EXISTS device_commands (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('power.on', 'power.off', 'ac.set_temperature', 'coin', 'aime.scan', 'door.open')),
    device_id TEXT,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('facility', 'game_machine')),
    executor_kind TEXT NOT NULL CHECK (executor_kind IN ('home_assistant', 'machine_ws', 'hinata_io', 'ttlock')),
    player_id TEXT,
    staff_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'acked', 'expired', 'rejected')),
    payload_json TEXT,
    requested_at TEXT NOT NULL,
    acked_at TEXT,
    expired_at TEXT,
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id),
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS device_states (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    device_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('power.on', 'power.off', 'ac.set_temperature', 'coin', 'aime.scan', 'door.open')),
    target_kind TEXT NOT NULL CHECK (target_kind IN ('facility', 'game_machine')),
    executor_kind TEXT NOT NULL CHECK (executor_kind IN ('home_assistant', 'machine_ws', 'hinata_io', 'ttlock')),
    label TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('online', 'offline', 'degraded')),
    state TEXT NOT NULL,
    metadata_json TEXT,
    reported_at TEXT NOT NULL,
    reported_by TEXT NOT NULL,
    PRIMARY KEY (shop_id, device_id)
  )`,
  `CREATE TABLE IF NOT EXISTS machine_connections (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    machine_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('online', 'offline')),
    capabilities_json TEXT NOT NULL,
    connected_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    disconnected_at TEXT,
    PRIMARY KEY (shop_id, machine_id)
  )`,
] as const;

const v3ConfigurationTables = [
  ...configurationTables,
  "app_settings",
  "shop_billing_settings",
  "api_tokens",
  "machines",
  "device_capabilities",
] as const;
const v3BusinessTables = [
  "staff_users",
  ...businessTables,
  "app_settings",
  "shop_billing_settings",
  "api_tokens",
  "machines",
  "device_capabilities",
  "mahjong_seats",
  "device_operations",
  "device_events",
  "device_state",
  "account_links",
  "checkout_report_states",
] as const;
// v4 adds resource groups; machines name the group they bill from, how many
// people they hold and how long someone counts as on them.
const v7ConfigurationTables = [
  ...configurationTables,
  "app_settings",
  "shop_billing_settings",
  "api_tokens",
  "resource_groups",
  "machines",
  "device_capabilities",
] as const;
const v7BusinessTables = [
  "staff_users",
  ...businessTables,
  "app_settings",
  "shop_billing_settings",
  "api_tokens",
  "resource_groups",
  "machines",
  "device_capabilities",
  "table_seats",
  "device_operations",
  "device_events",
  "device_state",
  "account_links",
  "checkout_report_states",
] as const;
/**
 * v8 adds what resources and the gift store point at: identity groups (who may
 * start a launcher game), the nodes resources are bound to, and the
 * self-service gift store with its orders. It also carries the price list
 * history with its scheduled changes (`pricing_changes`), which an older file's
 * import clears instead of keeping: they point at the price list being replaced.
 */
export const addedInV8 = ["identity_groups", "shop_nodes", "self_service_gift_offers", "self_service_gift_order_proofs"] as const;
// At restore time, pricing plans may reference the identity groups in the same file.
export const fullConfigurationTables = [
  "identity_groups",
  ...v7ConfigurationTables,
  "shop_nodes",
  "self_service_gift_offers",
  "shop_bots",
] as const;
export const fullBusinessTables = [
  "staff_users",
  "identity_groups",
  ...businessTables,
  "app_settings",
  "shop_billing_settings",
  "api_tokens",
  "resource_groups",
  "machines",
  "device_capabilities",
  "table_seats",
  "device_operations",
  "shop_events",
  "device_state",
  "account_links",
  "shop_nodes",
  "self_service_gift_offers",
  "self_service_gift_order_proofs",
  "pricing_changes",
  "resource_shop_stock",
  "shop_bots",
] as const;
const v6BusinessTables = [
  "staff_users",
  ...businessTables,
  "app_settings",
  "shop_billing_settings",
  "api_tokens",
  "resource_groups",
  "machines",
  "device_capabilities",
  "mahjong_seats",
  "device_operations",
  "device_events",
  "device_state",
  "account_links",
  "checkout_report_states",
] as const;
const v2ConfigurationTables = [...configurationTables, "app_settings", "shop_billing_settings", "api_tokens", "machines"] as const;
const v2BusinessTables = [
  "staff_users",
  ...businessTables,
  "app_settings",
  "shop_billing_settings",
  "api_tokens",
  "machines",
  "mahjong_seats",
  "device_commands",
  "device_states",
  "machine_connections",
  "account_links",
  "checkout_report_states",
] as const;
export type FullTable = (typeof fullBusinessTables)[number] | (typeof v6BusinessTables)[number] | (typeof v2BusinessTables)[number] | (typeof assetHistoryTables)[number] | typeof redeemRecordsTable | "cashier_payments";
/** The tables the current format carries; export writes exactly these. */
export const currentTablesFor = (scope: "business" | "configuration"): readonly FullTable[] =>
  scope === "business" ? fullBusinessTables : fullConfigurationTables;
const v7TablesFor = (scope: "business" | "configuration"): readonly FullTable[] =>
  scope === "business" ? v7BusinessTables : v7ConfigurationTables;
const v6TablesFor = (scope: "business" | "configuration"): readonly FullTable[] =>
  scope === "business" ? v6BusinessTables : v7ConfigurationTables;
const v3TablesFor = (scope: "business" | "configuration"): readonly FullTable[] =>
  scope === "business" ? v3BusinessTables : v3ConfigurationTables;
type TableSchema = (typeof tableSchemas)[(typeof businessTables)[number]];

function inferSchema(sql: string): TableSchema {
  return {
    columns: [...sql.matchAll(/\b([a-z_]+)\s+(TEXT|INTEGER|REAL)\b(\s+NOT NULL)?/g)]
      .filter((m) => m[1] !== "shop_id")
      .map((m) => ({ name: m[1]!, type: m[2]!, required: !!m[3] })),
    keys: [...sql.matchAll(/(?:PRIMARY KEY|UNIQUE)\s*\(([^)]+)\)/g)].map((m) =>
      m[1]!
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "shop_id"),
    ),
    foreignKeys: [...sql.matchAll(/FOREIGN KEY\s*\(([^)]+)\)\s*REFERENCES\s*(\w+)\s*\(([^)]+)\)/g)].map(
      (m) => ({
        table: m[2]!,
        columns: m[1]!
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== "shop_id"),
        referenced: m[3]!
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== "shop_id"),
      }),
    ),
    enums: [...sql.matchAll(/CHECK\s*\(\s*(\w+)\s+IN\s*\(([^)]+)\)\)/g)].map((m) => ({
      column: m[1]!,
      values: m[2]!
        .split(",")
        .map((s) => s.trim())
        .map((s) => (s.startsWith("'") ? s.slice(1, -1) : Number(s))),
    })),
  };
}

function buildSchemas(tables: readonly FullTable[], ddl: readonly string[]) {
  const result = { ...tableSchemas } as Record<FullTable, TableSchema>;
  for (const table of tables) {
    if (result[table]) continue;
    const sql = ddl.find((sql) => sql.startsWith(`CREATE TABLE IF NOT EXISTS ${table} (`));
    if (!sql) throw new Error(`Missing shop backup schema ${table}`);
    result[table] = inferSchema(sql);
  }
  return result;
}

/** The current (v12) table shapes. */
export const schemas = buildSchemas(fullBusinessTables, [...sqliteSchema, ...extraSchema]);
// Backups up to v10 name the event log `device_events`; v9/v10 share the current columns.
schemas.device_events = schemas.shop_events;
// A machine may only name a group the backup also carries.
schemas.machines = {
  ...schemas.machines,
  foreignKeys: [...schemas.machines.foreignKeys, { table: "resource_groups", columns: ["resource_group_id"], referenced: ["id"] }],
};
// Device storage has no foreign keys in the shared schema (it is also used
// without `machines`); a backup must still not carry capabilities or state for
// a device it does not contain.
for (const table of ["device_capabilities", "device_state"] as const)
  schemas[table] = {
    ...schemas[table],
    foreignKeys: [...schemas[table].foreignKeys, { table: "machines", columns: ["device_id"], referenced: ["id"] }],
  };
const v11PlayerCheckouts: TableSchema = {
  ...schemas.player_checkouts,
  columns: schemas.player_checkouts.columns.filter((c) => !c.name.startsWith("cashier_")),
  enums: schemas.player_checkouts.enums.filter((e) => !e.column.startsWith("cashier_")),
};
const v11Legacy = buildSchemas(["cashier_payments", "checkout_report_states"], v11LegacySchema);
const v11Schemas = { ...schemas, cashier_payments: v11Legacy.cashier_payments, checkout_report_states: v11Legacy.checkout_report_states, player_checkouts: v11PlayerCheckouts };
const v4Operations = buildSchemas(["device_operations"], v4OperationSchema).device_operations;
const v5Events = buildSchemas(["device_events"], v5EventSchema).device_events;
const v6Seat = buildSchemas(["mahjong_seats"], v6SeatSchema).mahjong_seats;
/** v8 events did not say what they changed; its two asset tables did. */
const v8Schemas = { ...v11Schemas, device_events: { ...schemas.shop_events,
  columns: schemas.shop_events.columns.filter((column) => column.name !== "effects_json") } };
const v7Schemas = { ...v8Schemas, table_seats: buildSchemas(["table_seats"], v7SeatSchema).table_seats };
const v6Schemas = { ...v7Schemas, mahjong_seats: v6Seat };
const v5Schemas = { ...v6Schemas, device_events: v5Events };
const v4Schemas = { ...v5Schemas, device_operations: v4Operations };
const v3Schemas = buildSchemas([...v3BusinessTables, "cashier_payments"], [...v3MachineSchema, ...sqliteSchema, ...extraSchema, ...v11LegacySchema, ...v6SeatSchema, ...v5EventSchema]);
for (const table of ["device_capabilities", "device_state"] as const) v3Schemas[table] = schemas[table];
v3Schemas.player_checkouts = v11PlayerCheckouts;
v3Schemas.device_operations = v4Operations;
v3Schemas.device_events = v5Events;
const v2Schemas = buildSchemas([...v2BusinessTables, "cashier_payments"], [...v2DeviceSchema, ...sqliteSchema, ...extraSchema, ...v11LegacySchema, ...v6SeatSchema]);
v2Schemas.player_checkouts = v11PlayerCheckouts;

export type FormatVersion = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15;
export function schemasFor(version: FormatVersion): Record<FullTable, TableSchema> {
  return version >= 12
    ? schemas
    : version >= 9
    ? v11Schemas
    : version === 8
    ? v8Schemas
    : version === 7
    ? v7Schemas
    : version === 6
      ? v6Schemas
      : version === 5
        ? v5Schemas
        : version === 4
          ? v4Schemas
          : version === 3
            ? v3Schemas
            : v2Schemas;
}

/** The table a file's table is written to, when a later format renamed it. */
export const importTarget = (table: FullTable): FullTable =>
  table === "mahjong_seats"
    ? "table_seats"
    : table === "device_events"
      ? "shop_events"
      : table === redeemRecordsTable
        ? "present_claims"
        : table;

/**
 * The columns of a file's row that the current table still has. A column the
 * format dropped since the file was written is left out instead of failing
 * the insert.
 */
export function importColumns(table: FullTable, version: FormatVersion): string[] {
  const target = importTarget(table);
  // `redeemed_at` is the claim's time under its older name; the importer reads it as `claimed_at`.
  const current = new Set(schemas[target]?.columns.map((c) => c.name) ?? []);
  return schemasFor(version)[table].columns.map((c) => c.name).filter((name) => current.size === 0 || current.has(name));
}
export const fullHeaderSchema = backupSchema
  .omit({ tables: true, version: true })
  .extend({
    version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(7), z.literal(8), z.literal(9), z.literal(10), z.literal(11), z.literal(12), z.literal(13), z.literal(14), z.literal(15)]),
    // Import only. The early identity-pricing branch used v14 before shop_bots landed.
    legacyIdentityPricing: z.literal(true).optional(),
    shopProfile: z
      .object({
        name: z.string().min(1).max(80),
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        radiusMeters: z.number().min(30).max(1000),
        heroData: z.string().nullable(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((value) => !value.legacyIdentityPricing || value.version === 14, "legacy identity pricing is only valid for v14")
  .refine((value) => value.version === 1 || !!value.shopProfile, "v2 and later require shopProfile");
export type FullHeader = z.infer<typeof fullHeaderSchema>;
export const hasIdentityPricing = (header: FullHeader) => header.version >= 15 || header.legacyIdentityPricing === true;
export const uploadBytes = 2 * 1024 * 1024 - 8192;
function baseTables(header: FullHeader): readonly FullTable[] {
  return header.version === 1
    ? header.scope === "business"
      ? businessTables
      : configurationTables
    : header.version === 2
      ? header.scope === "business" ? v2BusinessTables : v2ConfigurationTables
      : header.version === 3
        ? v3TablesFor(header.scope)
        : header.version <= 6
          ? v6TablesFor(header.scope)
          : header.version === 7
            ? v7TablesFor(header.scope)
            : currentTablesFor(header.scope);
}
/** The tables a file of this header carries. */
export function fullTables(header: FullHeader): readonly FullTable[] {
  // Counted stock came with v13 and standalone shop_bots came with v14; older files leave existing rows alone.
  const tables: FullTable[] = baseTables(header)
    .filter(
      (table) =>
        (header.version >= 13 || table !== "resource_shop_stock") &&
        (table !== "shop_bots" || (header.version >= 14 && !header.legacyIdentityPricing)),
    )
    .map((table) =>
    header.version < 10 && table === "present_claims"
      ? redeemRecordsTable
      : header.version < 11 && table === "shop_events"
        ? "device_events"
        : table,
  );
  if (header.scope === "business") {
    if (header.version < 12 && !tables.includes("cashier_payments")) tables.push("cashier_payments");
    if (header.version >= 2 && header.version < 12 && !tables.includes("checkout_report_states")) tables.push("checkout_report_states");
    if (header.version < 9) tables.push(...assetHistoryTables);
  }
  return tables;
}
export function validateRows(table: FullTable, rows: DataRow[], version: FormatVersion = 15): string[] {
  const errors: string[] = [],
    schema = schemasFor(version)[table];
  const columns = schema.columns
    .map((c) => c.name)
    .sort()
    .join(",");
  for (const [index, row] of rows.entries()) {
    if (table === "players") {
      // Strip legacy static `display_name` column from older backups (names now live on `player_identities.names_json`).
      if ("display_name" in row) delete row.display_name;
      if (schema.columns.some(c => c.name === "report_excluded") && row.report_excluded === undefined) row.report_excluded = 0;
      if (schema.columns.some(c => c.name === "privacy_mode") && row.privacy_mode === undefined) row.privacy_mode = 0;
    }
    if (table === "player_identities") {
      // Upgrade legacy backups that stored a plain-text `display_name` column into flat `names_json`.
      if ("display_name" in row) {
        if (row.names_json === undefined) {
          const legacy = typeof row.display_name === "string" ? row.display_name.trim() : "";
          row.names_json = legacy ? JSON.stringify({ default: legacy }) : null;
        }
        delete row.display_name;
      }
      if (schema.columns.some(c => c.name === "names_json") && row.names_json === undefined) {
        row.names_json = null;
      }
    }
    if (Object.keys(row).sort().join(",") !== columns) {
      errors.push(`${table} 第 ${index + 1} 行字段不完整或含未知字段`);
      continue;
    }
    for (const c of schema.columns) {
      const v = row[c.name];
      if (v === null && !c.required) continue;
      if (
        (c.type === "TEXT" && typeof v !== "string") ||
        (c.type === "INTEGER" && (typeof v !== "number" || !Number.isSafeInteger(v))) ||
        (c.type === "REAL" && (typeof v !== "number" || !Number.isFinite(v)))
      )
        errors.push(`${table}.${c.name} 类型错误`);
      if (c.name.endsWith("_at") && typeof v === "string" && !Number.isFinite(Date.parse(v)))
        errors.push(`${table}.${c.name} 时间无效`);
      if (c.name.endsWith("_json") && typeof v === "string") {
        try {
          JSON.parse(v);
        } catch {
          errors.push(`${table}.${c.name} 不是有效 JSON`);
        }
      }
    }
    for (const rule of schema.enums)
      if (row[rule.column] !== null && !rule.values.includes(row[rule.column] as string | number))
        errors.push(`${table}.${rule.column} 值无效`);
    if (table === "account_links") {
      const identity = z.object({ provider: z.string().min(1), subject: z.string().min(1) }).strict();
      const binding = identity.extend({
        verified_at: z.string().refine((v) => Number.isFinite(Date.parse(v))),
      });
      try {
        if (
          !z.array(identity).safeParse(JSON.parse(String(row.identities_json))).success ||
          !z.array(binding).safeParse(JSON.parse(String(row.platform_bindings_json))).success
        )
          errors.push("账号关联格式无效");
      } catch {
        errors.push("账号关联格式无效");
      }
    }
    if (table === "pricing_releases") {
      try {
        if (!z.array(z.string().min(1)).safeParse(JSON.parse(String(row.version_ids_json))).success)
          errors.push("计费发布版本列表无效");
        new Intl.DateTimeFormat("en", { timeZone: String(row.time_zone) });
      } catch {
        errors.push("历史计费发布版本的时区或版本列表无效");
      }
    }
    if (table === "shop_billing_settings") {
      try {
        if (
          !z
            .array(z.string().min(1))
            .max(30)
            .safeParse(JSON.parse(String(row.entry_pricing_ids_json))).success
        )
          errors.push("入场方案列表无效");
      } catch {
        errors.push("入场方案列表无效");
      }
    }
    if (errors.length > 20) break;
  }
  return errors.slice(0, 20);
}
