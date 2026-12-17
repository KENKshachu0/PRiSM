import { allDayInUtc } from "@prism/core";
import { Database } from "bun:sqlite";
import { mcpSchema } from "./mcp-schema.js";
import { applyAllDuePricingChanges } from "./pricing-changes.js";
import type {
  D1BoundStatementLike,
  D1DatabaseLike,
  D1PreparedStatementLike,
  SqlValue,
} from "@prism/adapter-d1";
import {
  serializePricingProviderConfig,
  sqliteSchema,
} from "@prism/storage-sql";
import type { AppBindings, Env, TenantShop } from "./bindings.js";
import app from "./app.js";

export const SHOP_QUERY = `SELECT s.id, s.public_id, s.name, s.latitude, s.longitude, s.radius_meters,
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

export const platformSchema = [
  ...mcpSchema,
  // Shared mutation subscribers query this table on shop and billing changes.
  `CREATE TABLE IF NOT EXISTS live_activity_tokens (
    id TEXT PRIMARY KEY,shop_id TEXT NOT NULL REFERENCES shops(id),user_id TEXT NOT NULL REFERENCES users(id),
    activity_id TEXT NOT NULL,token TEXT NOT NULL,environment TEXT NOT NULL CHECK(environment IN ('sandbox','production')),
    bundle_id TEXT NOT NULL,session_id TEXT,attributes_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
    UNIQUE(shop_id,user_id,activity_id))`,
  `CREATE INDEX IF NOT EXISTS idx_live_activity_tokens_session ON live_activity_tokens(shop_id,session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_live_activity_tokens_user ON live_activity_tokens(shop_id,user_id)`,
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL DEFAULT 'user',
    banned_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS auth_identities (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    provider_subject TEXT NOT NULL,
    username TEXT,
    display_name TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_login_at TEXT,
    UNIQUE(provider, provider_subject),
    UNIQUE(user_id, provider)
  )`,
  `CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS auth_challenges (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    purpose TEXT NOT NULL,
    challenge TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS passkeys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT,
    device_type TEXT NOT NULL DEFAULT 'platform',
    backed_up INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL DEFAULT 'Passkey',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at TEXT,
    aaguid TEXT,
    provider_name TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS shops (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    radius_meters INTEGER NOT NULL DEFAULT 80,
    created_by TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    public_id TEXT UNIQUE,
    hero_data TEXT,
    hero_hash TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS shop_members (
    id TEXT PRIMARY KEY,
    shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'owner',
    permissions_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(shop_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS shop_billing_settings (
    shop_id TEXT PRIMARY KEY REFERENCES shops(id),
    billing_enabled INTEGER NOT NULL DEFAULT 0 CHECK(billing_enabled IN (0,1)),
    auto_register INTEGER NOT NULL DEFAULT 0 CHECK(auto_register IN (0,1)),
    identity_binding_required INTEGER NOT NULL DEFAULT 1 CHECK(identity_binding_required IN (0,1)),
    checkin_geo INTEGER NOT NULL DEFAULT 0 CHECK(checkin_geo IN (0,1)),
    checkout_geo INTEGER NOT NULL DEFAULT 0 CHECK(checkout_geo IN (0,1)),
    machine_geo INTEGER NOT NULL DEFAULT 0 CHECK(machine_geo IN (0,1)),
    entry_pricing_ids_json TEXT NOT NULL DEFAULT '[]',
    bot_contact TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS shop_staff_accounts (
    shop_id TEXT NOT NULL REFERENCES shops(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    staff_id TEXT NOT NULL,
    PRIMARY KEY(shop_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS platform_binding_codes (
    shop_id TEXT NOT NULL,
    id TEXT PRIMARY KEY,
    user_id TEXT,
    code_hash TEXT,
    expires_at TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS machines (
    id TEXT PRIMARY KEY,
    public_id TEXT NOT NULL UNIQUE,
    shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    hinata_url_encrypted TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    kind TEXT NOT NULL DEFAULT 'machine',
    aliases_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    hinata_password_encrypted TEXT,
    resource_group_id TEXT,
    pricing_config_override_id TEXT,
    capacity INTEGER NOT NULL DEFAULT 0,
    occupancy_minutes INTEGER NOT NULL DEFAULT 15
  )`,
  `CREATE TABLE IF NOT EXISTS table_seats (
    shop_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    entry_session_id TEXT,
    entry_owned INTEGER NOT NULL DEFAULT 0,
    joined_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, player_id),
    UNIQUE (shop_id, session_id)
  )`,
  `CREATE TABLE IF NOT EXISTS resource_groups (
    shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    default_pricing_config_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS page_reports (
    id TEXT PRIMARY KEY,
    reported_at TEXT NOT NULL,
    shop_id TEXT NOT NULL,
    client TEXT NOT NULL,
    asn INTEGER,
    as_organization TEXT,
    country TEXT,
    colo TEXT,
    open_ms INTEGER,
    open_failed INTEGER NOT NULL DEFAULT 0,
    document_ms INTEGER,
    document_connect_ms INTEGER,
    api_connect_ms INTEGER,
    reads INTEGER NOT NULL DEFAULT 0,
    read_failures INTEGER NOT NULL DEFAULT 0,
    read_ms INTEGER NOT NULL DEFAULT 0,
    read_max_ms INTEGER NOT NULL DEFAULT 0,
    actions INTEGER NOT NULL DEFAULT 0,
    action_failures INTEGER NOT NULL DEFAULT 0,
    action_ms INTEGER NOT NULL DEFAULT 0,
    action_max_ms INTEGER NOT NULL DEFAULT 0,
    socket_connect_ms INTEGER,
    socket_drops INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS machine_tickets (
    id TEXT PRIMARY KEY,
    machine_id TEXT NOT NULL,
    expires_at TEXT,
    claimed_by TEXT,
    claimed_at TEXT,
    operation_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS bans (
    id TEXT PRIMARY KEY,
    subject_type TEXT NOT NULL,
    subject_value TEXT NOT NULL,
    reason TEXT NOT NULL,
    expires_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS cards (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    card_type TEXT NOT NULL DEFAULT 'aime',
    access_code TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'manual',
    disabled_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, access_code)
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_credentials (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    access_token TEXT NOT NULL,
    refresh_token TEXT,
    expires_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS player_operations (
    id TEXT NOT NULL,
    shop_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','completed','failed','unknown')),
    request_hash TEXT NOT NULL DEFAULT '',
    result_json TEXT,
    device_id TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(shop_id,user_id,id)
  )`,
  `CREATE TABLE IF NOT EXISTS qq_binding_codes (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS prism_deployment_gate (
    id TEXT PRIMARY KEY CHECK(id='global'),
    owner_hash TEXT NOT NULL,
    maintenance INTEGER NOT NULL CHECK(maintenance IN (0,1)),
    permit INTEGER NOT NULL DEFAULT 0 CHECK(permit IN (0,1)),
    checked INTEGER NOT NULL DEFAULT 0 CHECK(checked IN (0,1)),
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS shop_bots (
    shop_id TEXT NOT NULL,
    id TEXT NOT NULL,
    public_id TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    adapter TEXT NOT NULL DEFAULT 'koishi',
    token_id TEXT,
    config_json TEXT NOT NULL DEFAULT '{}',
    secret_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, id),
    UNIQUE (public_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_shop_bots_shop ON shop_bots(shop_id)`,
  `CREATE INDEX IF NOT EXISTS idx_shop_bots_token ON shop_bots(shop_id, token_id) WHERE token_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS shop_bot_state (
    shop_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, bot_id, key)
  )`,
  `CREATE TABLE IF NOT EXISTS bot_webhook_dedup (
    bot_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    PRIMARY KEY (bot_id, event_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_bot_webhook_dedup_expires ON bot_webhook_dedup(bot_id, expires_at)`,
] as const;

export type SqliteD1PreparedStatement = D1PreparedStatementLike & D1BoundStatementLike;
export type SqliteD1Database = D1DatabaseLike & {
  prepare(sql: string): SqliteD1PreparedStatement;
};

export function createD1DatabaseFromSqlite(db: Database): SqliteD1Database {
  return {
    prepare(sql: string): SqliteD1PreparedStatement {
      type LocalBatchResult = {
        results: unknown[];
        success: true;
        meta: { changes: number };
      };
      type LocalBoundStatement = D1BoundStatementLike & {
        executeBatch(): Promise<LocalBatchResult>;
      };
      const createStatement = (...values: SqlValue[]): LocalBoundStatement => ({
        async first<T = unknown>() {
          return (db.query(sql).get(...values) as T | null) ?? null;
        },
        async all<T = unknown>() {
          return { results: db.query(sql).all(...values) as T[] };
        },
        async run() {
          const result = db.query(sql).run(...values);
          return { success: true, meta: { changes: result.changes } };
        },
        async executeBatch() {
          // Cloudflare D1 returns rows for SELECT/RETURNING statements inside a batch;
          // a plain .run() silently discards those rows and breaks shop-data exports.
          const returnsRows = /^(?:SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(sql.trim())
            || /\bRETURNING\b/i.test(sql);
          if (returnsRows) {
            const results = db.query(sql).all(...values) as unknown[];
            const changed = /\bRETURNING\b/i.test(sql)
              ? (db.query("SELECT changes() AS changes").get() as { changes: number } | null)?.changes ?? 0
              : 0;
            return { results, success: true as const, meta: { changes: changed } };
          }
          const result = db.query(sql).run(...values);
          return { results: [], success: true as const, meta: { changes: result.changes } };
        },
      });

      return {
        ...createStatement(),
        bind(...values: SqlValue[]) {
          return createStatement(...values);
        },
      };
    },

    async batch(statements: readonly D1BoundStatementLike[]) {
      if (statements.length === 0) return [];
      const needsTransaction = !db.inTransaction;
      if (needsTransaction) {
        db.run("BEGIN");
      }
      try {
        const results: unknown[] = [];
        for (const statement of statements) {
          const local = statement as D1BoundStatementLike & {
            executeBatch?: () => Promise<unknown>;
          };
          results.push(local.executeBatch ? await local.executeBatch() : await statement.run());
        }
        if (needsTransaction) {
          db.run("COMMIT");
        }
        return results;
      } catch (error) {
        if (needsTransaction) {
          try {
            db.run("ROLLBACK");
          } catch {}
        }
        throw error;
      }
    },
  };
}

export function initializeLocalDatabase(
  db: Database,
  defaultShopCode = "default",
): void {
  db.run("PRAGMA foreign_keys = OFF;");

  // Events moved to `shop_events` (migration 20261130075500) and say what they changed (20261130041402).
  const legacyEventTable = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'device_events'").get();
  const shopEventTable = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'shop_events'").get();
  if (legacyEventTable && !shopEventTable) {
    for (const trigger of [
      "shop_export_device_events_insert",
      "shop_export_device_events_update",
      "shop_export_device_events_delete",
      "shop_import_target_device_events_insert",
      "shop_import_target_device_events_update",
      "shop_import_target_device_events_delete",
    ]) db.run(`DROP TRIGGER IF EXISTS ${trigger}`);
    db.run("ALTER TABLE device_events RENAME TO shop_events");
    for (const index of [
      "device_events_device",
      "device_events_shop_occurred",
      "device_events_shop_name",
      "device_events_orders",
      "device_events_operation",
      "device_events_order_marks",
      "device_events_effects",
      "device_events_player_effects",
      "device_events_asset_effects",
      "device_events_player_asset_effects",
      "device_events_via",
    ]) db.run(`DROP INDEX IF EXISTS ${index}`);
  }
  const eventColumns = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('shop_events')").all();
  if (eventColumns.length && !eventColumns.some((column) => column.name === "effects_json"))
    db.run("ALTER TABLE shop_events ADD COLUMN effects_json TEXT");

  for (const statement of sqliteSchema) {
    db.run(statement);
  }
  db.run("DROP INDEX IF EXISTS device_events_effects");
  db.run("DROP INDEX IF EXISTS device_events_player_effects");

  const checkoutColumns = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('player_checkouts')").all();
  if (checkoutColumns.length && !checkoutColumns.some((c) => c.name === "cashier_staff_id")) {
    db.run("ALTER TABLE player_checkouts ADD COLUMN cashier_staff_id TEXT");
    db.run("ALTER TABLE player_checkouts ADD COLUMN cashier_method TEXT CHECK (cashier_method IN ('wechat', 'alipay', 'cash', 'other'))");
    db.run("ALTER TABLE player_checkouts ADD COLUMN cashier_collected_at TEXT");
  }
  if (db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cashier_payments'").get()) {
    db.run(`UPDATE player_checkouts SET
      cashier_staff_id = (SELECT p.staff_id FROM cashier_payments p WHERE p.shop_id = player_checkouts.shop_id AND p.checkout_id = player_checkouts.id),
      cashier_method = (SELECT p.method FROM cashier_payments p WHERE p.shop_id = player_checkouts.shop_id AND p.checkout_id = player_checkouts.id),
      cashier_collected_at = (SELECT p.collected_at FROM cashier_payments p WHERE p.shop_id = player_checkouts.shop_id AND p.checkout_id = player_checkouts.id)
      WHERE EXISTS (SELECT 1 FROM cashier_payments p WHERE p.shop_id = player_checkouts.shop_id AND p.checkout_id = player_checkouts.id)`);
    db.run("DROP TABLE cashier_payments");
  }
  if (db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'checkout_report_states'").get()) {
    db.run(`INSERT OR IGNORE INTO shop_events (shop_id, id, device_id, capability, kind, name, origin, player_id, staff_id, payload_json, occurred_at)
      SELECT a.shop_id, 'checkout-archive:' || a.checkout_id, NULL, 'shop', 'signal',
        CASE WHEN a.archived = 1 THEN 'checkout.archived' ELSE 'checkout.restored' END,
        'staff', c.player_id, a.updated_by, json_object('checkoutId', a.checkout_id), a.updated_at
      FROM checkout_report_states a JOIN player_checkouts c ON c.shop_id = a.shop_id AND c.id = a.checkout_id`);
    db.run("DROP TABLE checkout_report_states");
  }
  if (db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'machine_login_events'").get()) {
    db.run(`INSERT OR IGNORE INTO shop_events (shop_id, id, device_id, capability, kind, name, origin, player_id, staff_id, payload_json, occurred_at, via)
      SELECT m.shop_id, 'machine-login:' || e.id, e.machine_id, 'aime', 'signal', 'machine.login', 'player', NULL, NULL,
        json_object('userId', e.user_id, 'cardId', e.card_id, 'ip', e.ip, 'lat', e.latitude, 'lng', e.longitude, 'accuracy', e.accuracy, 'distanceMeters', e.distance_meters, 'riskResult', e.risk_result, 'result', e.result, 'responseCode', e.response_code, 'errorMessage', e.error_message),
        e.created_at, 'page'
      FROM machine_login_events e JOIN machines m ON m.id = e.machine_id`);
    db.run("DROP TABLE machine_login_events");
  }
  db.run("DROP TABLE IF EXISTS device_commands");
  db.run("DROP TABLE IF EXISTS device_states");
  db.run("DROP TABLE IF EXISTS machine_connections");

  const legacySeatTable = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mahjong_seats'").get();
  const tableSeatTable = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'table_seats'").get();
  if (legacySeatTable && !tableSeatTable) {
    db.run("DROP TRIGGER IF EXISTS shop_export_mahjong_seats_insert");
    db.run("DROP TRIGGER IF EXISTS shop_export_mahjong_seats_update");
    db.run("DROP TRIGGER IF EXISTS shop_export_mahjong_seats_delete");
    db.run("DROP TRIGGER IF EXISTS shop_import_target_mahjong_seats_insert");
    db.run("DROP TRIGGER IF EXISTS shop_import_target_mahjong_seats_update");
    db.run("DROP TRIGGER IF EXISTS shop_import_target_mahjong_seats_delete");
    db.run("DROP INDEX IF EXISTS mahjong_seats_device");
    db.run("ALTER TABLE mahjong_seats RENAME TO table_seats");
  }

  // Upgrade databases created by the initial MCP release before creating family indexes.
  const mcpGrants = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('mcp_grants')").all();
  if (mcpGrants.length && !mcpGrants.some(column => column.name === "scope")) db.run("ALTER TABLE mcp_grants ADD COLUMN scope TEXT NOT NULL DEFAULT 'prism:read'");
  if (mcpGrants.length && !mcpGrants.some(column => column.name === "requested_scope")) {
    db.run("ALTER TABLE mcp_grants ADD COLUMN requested_scope TEXT NOT NULL DEFAULT 'prism:read'");
    db.run("UPDATE mcp_grants SET requested_scope = scope WHERE requested_scope = 'prism:read' AND scope != 'prism:read'");
  }
  if (mcpGrants.length && !mcpGrants.some(column => column.name === "permissions_json")) db.run("ALTER TABLE mcp_grants ADD COLUMN permissions_json TEXT");
  if (mcpGrants.length && !mcpGrants.some(column => column.name === "user_agent")) db.run("ALTER TABLE mcp_grants ADD COLUMN user_agent TEXT");
  if (mcpGrants.length && !mcpGrants.some(column => column.name === "shop_ids_json")) {
    db.run("ALTER TABLE mcp_grants ADD COLUMN shop_ids_json TEXT");
    db.run("UPDATE mcp_grants SET shop_ids_json = json_array(shop_id) WHERE shop_ids_json IS NULL AND shop_id != ''");
  }
  const mcpAuthorizations = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('mcp_authorizations')").all();
  if (mcpAuthorizations.length && !mcpAuthorizations.some(column => column.name === "shop_ids_json")) {
    db.run("ALTER TABLE mcp_authorizations ADD COLUMN shop_ids_json TEXT NOT NULL DEFAULT '[]'");
    if (mcpAuthorizations.some(column => column.name === "shop_id")) {
      db.run("UPDATE mcp_authorizations SET shop_ids_json = json_array(shop_id) WHERE shop_ids_json = '[]' AND shop_id != ''");
    }
  }
  const mcpTokens = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('mcp_tokens')").all();
  if (mcpTokens.length && !mcpTokens.some(column => column.name === "family_id")) db.run("ALTER TABLE mcp_tokens ADD COLUMN family_id TEXT");
  if (mcpTokens.length && !mcpTokens.some(column => column.name === "scope")) db.run("ALTER TABLE mcp_tokens ADD COLUMN scope TEXT NOT NULL DEFAULT 'prism:read'");
  const operations = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('player_operations')").all();
  if (operations.length && !operations.some(column => column.name === "kind")) {
    db.transaction(() => {
      db.run(`CREATE TABLE player_operations_upgrade (
        id TEXT NOT NULL,shop_id TEXT NOT NULL,user_id TEXT NOT NULL,kind TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','completed','failed','unknown')),
        request_hash TEXT NOT NULL DEFAULT '',result_json TEXT,device_id TEXT,
        created_at TEXT NOT NULL,PRIMARY KEY(shop_id,user_id,id))`);
      db.run(`INSERT INTO player_operations_upgrade (id,shop_id,user_id,kind,status,device_id,created_at)
        SELECT id,shop_id,user_id,type,'unknown',${operations.some(column => column.name === "device_id") ? "device_id" : "NULL"},created_at FROM player_operations`);
      db.run("DROP TABLE player_operations");
      db.run("ALTER TABLE player_operations_upgrade RENAME TO player_operations");
    })();
  }
  for (const statement of platformSchema) {
    db.run(statement);
  }
  db.run("UPDATE mcp_tokens SET family_id=lower(hex(randomblob(16))) WHERE family_id IS NULL");
  db.run(`INSERT OR IGNORE INTO mcp_authorizations (
    id, client_id, user_id, shop_ids_json, resource, redirect_uri, requested_scope, scope,
    permissions_json, created_at, updated_at, expires_at
  )
  SELECT
    t.family_id,
    MIN(t.client_id),
    MIN(t.user_id),
    CASE
      WHEN MIN(t.shop_id) IS NOT NULL AND MIN(t.shop_id) != '' THEN json_array(MIN(t.shop_id))
      ELSE '[]'
    END,
    MIN(t.resource),
    '',
    MAX(t.scope),
    MAX(t.scope),
    CASE
      WHEN instr(' ' || MAX(t.scope) || ' ', ' prism:write ') > 0
        THEN '["read:players","read:billing","read:reports","read:resources","manage:authorizations","write:players","write:sessions","write:billing","write:resources","write:devices"]'
      ELSE '["read:players","read:billing","read:reports","read:resources","manage:authorizations"]'
    END,
    strftime('%Y-%m-%dT%H:%M:%SZ', 'now'),
    strftime('%Y-%m-%dT%H:%M:%SZ', 'now'),
    MAX(t.expires_at)
  FROM (
    SELECT family_id, client_id, user_id, shop_id, resource, scope, expires_at
    FROM mcp_tokens
    WHERE family_id IS NOT NULL
    UNION ALL
    SELECT family_id, client_id, user_id, shop_id, resource, scope, expires_at
    FROM mcp_refresh_tokens
    WHERE consumed_by IS NULL
  ) t
  GROUP BY t.family_id`);
  const reportExcluded = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('players') WHERE name='report_excluded'").get();
  if (!reportExcluded) db.run("ALTER TABLE players ADD COLUMN report_excluded INTEGER NOT NULL DEFAULT 0 CHECK (report_excluded IN (0,1))");
  const privacyMode = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('players') WHERE name='privacy_mode'").get();
  if (!privacyMode) db.run("ALTER TABLE players ADD COLUMN privacy_mode INTEGER NOT NULL DEFAULT 0 CHECK (privacy_mode IN (0,1))");
  const seatOwned = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('table_seats') WHERE name = 'entry_owned'").get();
  if (!seatOwned) db.run("ALTER TABLE table_seats ADD COLUMN entry_owned INTEGER NOT NULL DEFAULT 0");
  db.run(`CREATE TABLE IF NOT EXISTS shop_bots (
    shop_id TEXT NOT NULL,
    id TEXT NOT NULL,
    public_id TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    adapter TEXT NOT NULL DEFAULT 'koishi',
    token_id TEXT,
    config_json TEXT NOT NULL DEFAULT '{}',
    secret_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, id),
    UNIQUE (public_id)
  )`);
  db.run("CREATE INDEX IF NOT EXISTS idx_shop_bots_shop ON shop_bots(shop_id)");
  db.run("CREATE INDEX IF NOT EXISTS idx_shop_bots_token ON shop_bots(shop_id, token_id) WHERE token_id IS NOT NULL");
  db.run(`CREATE TABLE IF NOT EXISTS shop_bot_state (
    shop_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, bot_id, key)
  )`);
  db.run("UPDATE device_capabilities SET capability = 'table' WHERE capability = 'mahjong'");
  db.run("UPDATE resource_occupancies SET source = 'table' WHERE source = 'mahjong'");
  db.run("UPDATE device_operations SET capability = 'table' WHERE capability = 'mahjong'");
  db.run("UPDATE device_operations SET action = 'table.' || substr(action, 9) WHERE action LIKE 'mahjong.%'");
  db.run("UPDATE shop_events SET capability = 'table' WHERE capability = 'mahjong'");
  db.run("UPDATE shop_events SET name = 'table.' || substr(name, 9) WHERE name LIKE 'mahjong.%'");
  db.run("UPDATE device_state SET capability = 'table' WHERE capability = 'mahjong'");
  db.run(`UPDATE sessions
    SET metadata_json = json_remove(
      json_set(metadata_json, '$.tableDeviceId', json_extract(metadata_json, '$.mahjongDeviceId')),
      '$.mahjongDeviceId'
    )
    WHERE json_valid(metadata_json) AND json_extract(metadata_json, '$.mahjongDeviceId') IS NOT NULL`);
  // A local database created before resource groups or occupancy lacks their columns.
  for (const [column, type] of [
    ["resource_group_id", "TEXT"],
    ["pricing_config_override_id", "TEXT"],
    ["capacity", "INTEGER NOT NULL DEFAULT 0"],
    ["occupancy_minutes", "INTEGER NOT NULL DEFAULT 15"],
  ] as const) {
    const exists = db
      .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info('machines') WHERE name = ?")
      .get(column);
    if (!exists) db.run(`ALTER TABLE machines ADD COLUMN ${column} ${type}`);
  }

  // Standalone shop_bots data backfill (migration 20261207174418_standalone_shop_bots.sql).
  const hasLegacyBotData = !!db
    .query<{ found: number }, []>(
      "SELECT 1 AS found FROM device_capabilities WHERE capability = 'bot' UNION ALL SELECT 1 FROM device_state WHERE capability = 'bot' LIMIT 1",
    )
    .get();
  if (hasLegacyBotData) {
    const pureLegacyBotMachinesSubquery = `SELECT m.id FROM machines m
      WHERE EXISTS (SELECT 1 FROM shop_bots b WHERE b.shop_id = m.shop_id AND b.id = m.id)
        AND NOT EXISTS (SELECT 1 FROM device_capabilities c WHERE c.shop_id = m.shop_id AND c.device_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM device_operations o WHERE o.shop_id = m.shop_id AND o.device_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM table_seats s WHERE s.shop_id = m.shop_id AND s.machine_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM resource_occupancies ro WHERE ro.shop_id = m.shop_id AND ro.resource_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM resource_shop_stock rs WHERE rs.shop_id = m.shop_id AND rs.resource_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM resource_shop_receipts rr WHERE rr.shop_id = m.shop_id AND rr.resource_id = m.id)`;
    db.transaction(() => {
      db.run(`INSERT OR IGNORE INTO shop_bots
        (shop_id, id, public_id, name, enabled, adapter, token_id, config_json, secret_json, created_at, updated_at)
        SELECT
          m.shop_id,
          m.id,
          m.public_id,
          m.name,
          m.enabled,
          COALESCE(
            CASE
              WHEN json_valid(c.config_json)
                THEN NULLIF(TRIM(CAST(json_extract(c.config_json, '$.adapter') AS TEXT)), '')
            END,
            CASE
              WHEN json_valid(c.config_json)
                AND json_extract(c.config_json, '$.qqOfficial.appId') IS NOT NULL
                AND TRIM(CAST(json_extract(c.config_json, '$.qqOfficial.appId') AS TEXT)) <> ''
                THEN 'qq_official'
              ELSE 'koishi'
            END
          ),
          CASE
            WHEN json_valid(c.config_json)
              THEN NULLIF(TRIM(CAST(json_extract(c.config_json, '$.tokenId') AS TEXT)), '')
          END,
          CASE
            WHEN m.pricing_config_override_id IS NOT NULL AND TRIM(m.pricing_config_override_id) <> ''
              THEN json_set(
                CASE WHEN json_valid(c.config_json) AND json_type(c.config_json) = 'object' THEN c.config_json ELSE '{}' END,
                '$._legacyEntryPricing',
                json_object('mode', 'plan', 'targetId', m.pricing_config_override_id)
              )
            WHEN m.resource_group_id IS NOT NULL AND TRIM(m.resource_group_id) <> ''
              THEN json_set(
                CASE WHEN json_valid(c.config_json) AND json_type(c.config_json) = 'object' THEN c.config_json ELSE '{}' END,
                '$._legacyEntryPricing',
                json_object('mode', 'resource_group', 'targetId', m.resource_group_id)
              )
            ELSE json_set(
              CASE WHEN json_valid(c.config_json) AND json_type(c.config_json) = 'object' THEN c.config_json ELSE '{}' END,
              '$._legacyEntryPricing',
              json_object('mode', 'resource_group', 'targetId', NULL)
            )
          END,
          CASE WHEN json_valid(c.secret_json) AND json_type(c.secret_json) = 'object' THEN c.secret_json ELSE '{}' END,
          c.created_at,
          c.updated_at
        FROM machines m
        JOIN device_capabilities c
          ON c.shop_id = m.shop_id
         AND c.device_id = m.id
         AND c.capability = 'bot'`);
      db.run(`INSERT OR IGNORE INTO shop_bot_state (shop_id, bot_id, key, value_json, updated_at)
        SELECT ds.shop_id, ds.device_id, ds.key, ds.value_json, ds.changed_at
        FROM device_state ds
        WHERE ds.capability = 'bot'
          AND EXISTS (
            SELECT 1 FROM shop_bots b
            WHERE b.shop_id = ds.shop_id AND b.id = ds.device_id
          )`);
      db.run("DELETE FROM device_state WHERE capability = 'bot'");
      db.run("DELETE FROM device_capabilities WHERE capability = 'bot'");
      db.run(`UPDATE player_operations SET device_id = NULL WHERE device_id IN (${pureLegacyBotMachinesSubquery})`);
      db.run(`UPDATE shop_events
        SET device_id = NULL,
            payload_json = CASE
              WHEN json_valid(payload_json) AND json_extract(payload_json, '$.resourceName') IS NULL
                THEN json_set(
                  payload_json,
                  '$.resourceName',
                  (SELECT b.name FROM shop_bots b WHERE b.shop_id = shop_events.shop_id AND b.id = shop_events.device_id)
                )
              ELSE payload_json
            END
        WHERE device_id IN (${pureLegacyBotMachinesSubquery})`);
      db.run(`DELETE FROM machine_tickets WHERE machine_id IN (${pureLegacyBotMachinesSubquery})`);
      db.run(`DELETE FROM machines
        WHERE EXISTS (SELECT 1 FROM shop_bots b WHERE b.shop_id = machines.shop_id AND b.id = machines.id)
          AND NOT EXISTS (SELECT 1 FROM device_capabilities c WHERE c.shop_id = machines.shop_id AND c.device_id = machines.id)
          AND NOT EXISTS (SELECT 1 FROM device_operations o WHERE o.shop_id = machines.shop_id AND o.device_id = machines.id)
          AND NOT EXISTS (SELECT 1 FROM table_seats s WHERE s.shop_id = machines.shop_id AND s.machine_id = machines.id)
          AND NOT EXISTS (SELECT 1 FROM resource_occupancies ro WHERE ro.shop_id = machines.shop_id AND ro.resource_id = machines.id)
          AND NOT EXISTS (SELECT 1 FROM resource_shop_stock rs WHERE rs.shop_id = machines.shop_id AND rs.resource_id = machines.id)
          AND NOT EXISTS (SELECT 1 FROM resource_shop_receipts rr WHERE rr.shop_id = machines.shop_id AND rr.resource_id = machines.id)`);
    })();
  }

  // Flat scoped identity names (migration 20261203074112 replacing migration 0057 display_name).
  const identityNamesJson = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('player_identities') WHERE name = 'names_json'").get();
  if (!identityNamesJson) db.run("ALTER TABLE player_identities ADD COLUMN names_json TEXT");
  const legacyIdentityDisplayName = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('player_identities') WHERE name = 'display_name'").get();
  if (legacyIdentityDisplayName) {
    db.run(`UPDATE player_identities
      SET names_json = json_object('default', TRIM(display_name))
      WHERE display_name IS NOT NULL AND TRIM(display_name) <> '' AND names_json IS NULL`);
    db.run("ALTER TABLE player_identities DROP COLUMN display_name");
  }
  const legacyPlayerDisplayName = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('players') WHERE name = 'display_name'").get();
  if (legacyPlayerDisplayName) {
    db.run(`INSERT OR IGNORE INTO player_identities (shop_id, player_id, provider, subject, created_at, names_json)
      SELECT cp.shop_id, cp.player_id, 'cashier', cp.player_id, cp.created_at,
             CASE WHEN p.display_name IS NOT NULL AND TRIM(p.display_name) <> ''
                  THEN json_object('default', TRIM(p.display_name))
                  ELSE NULL END
      FROM cashier_profiles cp
      JOIN players p ON p.shop_id = cp.shop_id AND p.id = cp.player_id`);
    db.run("ALTER TABLE players DROP COLUMN display_name");
  }

  // Fine-grained member permissions (migration 20261201171957).
  const memberPermissions = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('shop_members') WHERE name = 'permissions_json'").get();
  if (!memberPermissions) {
    db.run("ALTER TABLE shop_members ADD COLUMN permissions_json TEXT NOT NULL DEFAULT '[]'");
    db.run(`UPDATE staff_users SET role = 'viewer', status = 'disabled'
      WHERE role = 'owner' AND status = 'active' AND EXISTS (
        SELECT 1 FROM shop_staff_accounts a JOIN shop_members m ON m.shop_id = a.shop_id AND m.user_id = a.user_id
        WHERE a.shop_id = staff_users.shop_id AND a.staff_id = staff_users.id AND m.role = 'staff'
      )`);
    db.run(`UPDATE shop_members
      SET permissions_json = '["sessions.read","sessions.operate","sessions.override","players.read","players.manage","players.balance","orders.read","orders.manage","resources.read","resources.operate","resources.manage","pricing.read","pricing.manage","assets.read","assets.manage","reports.read","reports.manage","audit.read"]'
      WHERE role = 'staff' AND EXISTS (
        SELECT 1 FROM shop_staff_accounts a JOIN staff_users s ON s.shop_id = a.shop_id AND s.id = a.staff_id
        WHERE a.shop_id = shop_members.shop_id AND a.user_id = shop_members.user_id AND s.status = 'active' AND s.role = 'manager'
      )`);
    db.run(`UPDATE shop_members
      SET permissions_json = '["sessions.read","players.read","orders.read","resources.read","pricing.read","assets.read","reports.read","audit.read"]'
      WHERE role = 'staff' AND EXISTS (
        SELECT 1 FROM shop_staff_accounts a JOIN staff_users s ON s.shop_id = a.shop_id AND s.id = a.staff_id
        WHERE a.shop_id = shop_members.shop_id AND a.user_id = shop_members.user_id AND s.status = 'active' AND s.role = 'viewer'
      )`);
  }

  // Every profile identity lives in player_identities, the web account
  // included (migration 0063).
  const hasTable = (name: string) =>
    !!db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  const notCashier = (alias: string) =>
    `NOT EXISTS (SELECT 1 FROM cashier_profiles c WHERE c.shop_id = ${alias}.shop_id AND c.player_id = ${alias}.player_id)`;
  if (hasTable("shop_platform_bindings") && hasTable("shop_player_accounts")) {
    db.run(`INSERT INTO player_identities (shop_id, player_id, provider, subject, created_at)
      SELECT b.shop_id, a.player_id, b.provider, b.subject, b.verified_at
      FROM shop_platform_bindings b
      JOIN shop_player_accounts a ON a.shop_id = b.shop_id AND a.user_id = b.user_id
      WHERE ${notCashier("a")}
      ON CONFLICT(shop_id, provider, subject) DO NOTHING`);
  }
  if (hasTable("shop_platform_bindings")) db.run("DROP TABLE shop_platform_bindings");
  if (hasTable("shop_player_accounts")) {
    db.run(`DELETE FROM player_identities
      WHERE provider = 'web-account' AND EXISTS (
        SELECT 1 FROM shop_player_accounts a
        WHERE a.shop_id = player_identities.shop_id AND a.player_id = player_identities.player_id
          AND a.user_id <> player_identities.subject)`);
    db.run(`INSERT INTO player_identities (shop_id, player_id, provider, subject, created_at)
      SELECT a.shop_id, a.player_id, 'web-account', a.user_id, a.verified_at
      FROM shop_player_accounts a
      WHERE ${notCashier("a")}
      ON CONFLICT(shop_id, provider, subject) DO UPDATE SET player_id = excluded.player_id`);
    db.run("DROP TABLE shop_player_accounts");
  }
  db.run(`DELETE FROM player_identities
    WHERE provider = 'web-account' AND rowid NOT IN (
      SELECT MIN(rowid) FROM player_identities WHERE provider = 'web-account' GROUP BY shop_id, player_id)`);
  db.run(
    "CREATE UNIQUE INDEX IF NOT EXISTS player_identities_one_account ON player_identities(shop_id, player_id) WHERE provider = 'web-account'",
  );
  db.run("CREATE INDEX IF NOT EXISTS player_identities_account ON player_identities(subject) WHERE provider = 'web-account'");

  db.run("PRAGMA foreign_keys = ON;");

  const now = new Date().toISOString();

  // 1. Ensure default platform admin user
  const adminRow = db
    .query<{ id: string }, []>(
      "SELECT id FROM users WHERE role = 'admin' LIMIT 1;",
    )
    .get();
  let adminId = adminRow?.id;

  if (!adminId) {
    adminId = "admin";
    db.run(
      "INSERT INTO users (id, role, created_at, updated_at) VALUES (?, 'admin', ?, ?) ON CONFLICT(id) DO NOTHING;",
      [adminId, now, now],
    );
    // Internal bootstrap record, not a login identity. No local platform identity
    // is provisioned; user-facing admin authentication requires MuNET / Passkey.
  }

  // 2. Ensure default shop
  const shopRow = db
    .query<{ id: string }, [string, string]>(
      "SELECT id FROM shops WHERE public_id = ? OR id = ? LIMIT 1;",
    )
    .get(defaultShopCode, defaultShopCode);

  if (!shopRow) {
    const shopId = defaultShopCode;
    db.run(
      "INSERT INTO shops (id, public_id, name, latitude, longitude, radius_meters, created_by, created_at, updated_at) VALUES (?, ?, 'Default Shop', 31.23, 121.47, 100, ?, ?, ?);",
      [shopId, defaultShopCode, adminId, now, now],
    );
    db.run(
      "INSERT INTO shop_members (id, shop_id, user_id, role, created_at) VALUES (?, ?, ?, 'owner', ?) ON CONFLICT(id) DO NOTHING;",
      [crypto.randomUUID(), shopId, adminId, now],
    );
    db.run(
      "INSERT INTO staff_users (shop_id, id, username, display_name, password_hash, password_salt, role, status, created_at, updated_at) VALUES (?, 'admin', 'admin', 'Administrator', '', '', 'owner', 'active', ?, ?) ON CONFLICT(shop_id, id) DO NOTHING;",
      [shopId, now, now],
    );
    db.run(
      "INSERT INTO shop_staff_accounts (shop_id, user_id, staff_id) VALUES (?, ?, 'admin') ON CONFLICT(shop_id, user_id) DO NOTHING;",
      [shopId, adminId],
    );

    // 3. Billing setup for default shop
    const ruleId = crypto.randomUUID();
    db.run(
      "INSERT INTO asset_definitions(shop_id, type, code, name, stackable, status) VALUES (?, 'currency', 'paid', '默认充值余额', 1, 'active') ON CONFLICT(shop_id, type, code) DO NOTHING;",
      [shopId],
    );
    db.run(
      "INSERT INTO asset_definitions(shop_id, type, code, name, stackable, status) VALUES (?, 'currency', 'free', '默认赠送余额', 1, 'active') ON CONFLICT(shop_id, type, code) DO NOTHING;",
      [shopId],
    );
    db.run(
      "INSERT INTO pricing_configs(shop_id, id, kind, name, enabled, status, provider_json, created_at, updated_at) VALUES (?, ?, 'time.priority', '标准入场', 1, 'active', ?, ?, ?);",
      [
        shopId,
        ruleId,
        JSON.stringify(
          serializePricingProviderConfig({
            id: ruleId,
            rules: [
              {
                id: crypto.randomUUID(),
                label: "全天",
                priority: 0,
                timeRange: allDayInUtc("Asia/Shanghai"),
                pricing: {
                  unitMinutes: 60,
                  unitPrice: 3000,
                  roundGraceMinutes: 5,
                  priceCap: 18000,
                },
              },
            ],
          }),
        ),
        now,
        now,
      ],
    );
    db.run(
      `INSERT INTO shop_billing_settings(shop_id, auto_register, identity_binding_required, checkin_geo, checkout_geo, machine_geo, bot_contact)
       VALUES (?, 1, 0, 0, 0, 0, '')
       ON CONFLICT(shop_id) DO UPDATE SET auto_register = excluded.auto_register;`,
      [shopId],
    );
    // The seeded plan bills the default group, where every resource starts out.
    db.run(
      `INSERT INTO resource_groups(shop_id, id, name, enabled, default_pricing_config_id, created_at, updated_at)
       VALUES (?, 'default', '默认资源组', 1, ?, ?, ?)
       ON CONFLICT(shop_id, id) DO UPDATE SET default_pricing_config_id = excluded.default_pricing_config_id;`,
      [shopId, ruleId, now, now],
    );
    db.run(
      `INSERT INTO app_settings(shop_id, key, value_json, updated_at)
       VALUES (?, 'store.profile', ?, ?)
       ON CONFLICT(shop_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at;`,
      [
        shopId,
        JSON.stringify({ name: "Default Shop", timeZone: "Asia/Shanghai" }),
        now,
      ],
    );
  }
}


export type CreateLocalServerOptions = {
  db?: Database;
  databasePath?: string;
  port?: number;
  hostname?: string;
  defaultShopCode?: string;
  env?: Partial<Env>;
};

export type LocalServer = ReturnType<typeof Bun.serve<undefined>> & {
  db: Database;
  env: Env;
};

export function createLocalServer(
  options: CreateLocalServerOptions = {},
): LocalServer {
  const databasePath =
    options.databasePath ?? process.env.PRISM_SQLITE_PATH ?? "./prism.sqlite";
  const db = options.db ?? new Database(databasePath);
  const defaultShopCode = options.defaultShopCode ?? "default";

  initializeLocalDatabase(db, defaultShopCode);

  const d1 = createD1DatabaseFromSqlite(db);
  const port =
    options.port !== undefined
      ? options.port
      : Number.parseInt(process.env.PORT ?? "8787", 10);
  const appOrigin = options.env?.APP_ORIGIN ?? `http://localhost:${port}`;

  const env: Env = {
    DB: d1,
    APP_ORIGIN: appOrigin,
    PRISM_SQLITE_PATH: databasePath,
    ...options.env,
  };

  // Device software connects through the embedded relay on the Worker; this
  // local runtime only serves the HTTP API.
  const localExecutionCtx = {
    waitUntil(promise: Promise<unknown>) {
      Promise.resolve(promise).catch(() => undefined);
    },
    passThroughOnException() {},
  };
  const server = Bun.serve({
    port,
    hostname: options.hostname,
    fetch(request) {
      return app.fetch(request, env, localExecutionCtx as unknown as ExecutionContext);
    },
  });

  // No cron here: scheduled price changes are swept every minute instead.
  const sweep = setInterval(() => {
    applyAllDuePricingChanges(env).catch(() => undefined);
  }, 60_000);
  (sweep as { unref?: () => void }).unref?.();

  return Object.assign(server, { db, env });
}
