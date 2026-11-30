import { cashierSchema } from "./cashier-schema";
import { deviceEventSchema } from "./device-event-schema";
import { pricingVersionSchema } from "./pricing-version-schema";
import { pricingChangeSchema } from "./pricing-change-schema";
import { utcPricingSchema } from "./utc-pricing-schema";

export const sqliteSchema = [
  `CREATE TABLE IF NOT EXISTS staff_users (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    username TEXT NOT NULL,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'viewer')),
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, id),
    UNIQUE (shop_id, username)
  )`,
  `CREATE TABLE IF NOT EXISTS admin_sessions (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    staff_user_id TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL,
    FOREIGN KEY (shop_id, staff_user_id) REFERENCES staff_users(shop_id, id),
    PRIMARY KEY (shop_id, id),
    UNIQUE (shop_id, token_hash)
  )`,
  `CREATE TABLE IF NOT EXISTS api_tokens (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    label TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('integration', 'machine')),
    token_prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT,
    PRIMARY KEY (shop_id, id),
    UNIQUE (shop_id, token_hash)
  )`,
  `CREATE TABLE IF NOT EXISTS app_settings (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, key)
  )`,
  `CREATE TABLE IF NOT EXISTS players (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    report_excluded INTEGER NOT NULL DEFAULT 0 CHECK (report_excluded IN (0, 1)),
    privacy_mode INTEGER NOT NULL DEFAULT 0 CHECK (privacy_mode IN (0, 1)),
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'banned')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS player_identities (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    player_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    subject TEXT NOT NULL,
    created_at TEXT NOT NULL,
    display_name TEXT,
    PRIMARY KEY (shop_id, provider, subject),
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS player_sessions (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL,
    revoked_at TEXT,
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id),
    PRIMARY KEY (shop_id, id),
    UNIQUE (shop_id, token_hash)
  )`,
  `CREATE TABLE IF NOT EXISTS asset_definitions (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    type TEXT NOT NULL,
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    stackable INTEGER NOT NULL DEFAULT 1 CHECK (stackable IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    pricing_effect_id TEXT,
    active_at TEXT,
    expires_at TEXT,
    metadata_json TEXT,
    PRIMARY KEY (shop_id, type, code),
    FOREIGN KEY (shop_id, pricing_effect_id) REFERENCES pricing_effects(shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS pricing_effects (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('free', 'discount', 'percentage-discount', 'surcharge')),
    scope TEXT NOT NULL CHECK (scope IN ('session', 'unified')),
    value INTEGER CHECK (value IS NULL OR typeof(value) = 'integer'),
    consumable INTEGER NOT NULL DEFAULT 0 CHECK (consumable IN (0, 1)),
    limit_per_day INTEGER,
    active_at TEXT,
    expires_at TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    config_json TEXT,
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'closed')),
    pricing_config_ids_json TEXT NOT NULL DEFAULT '[]',
    payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'paid')),
    label TEXT,
    metadata_json TEXT,
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id),
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS asset_holdings (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    asset_type TEXT NOT NULL,
    asset_code TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK (typeof(quantity) = 'integer'),
    active_at TEXT,
    expires_at TEXT,
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id),
    FOREIGN KEY (shop_id, asset_type, asset_code) REFERENCES asset_definitions(shop_id, type, code),
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS resource_shop_cart_items (
  shop_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 99),
  PRIMARY KEY(shop_id,resource_id,user_id,product_id)
)`,
  `CREATE TABLE IF NOT EXISTS resource_shop_cart_views (
    shop_id TEXT NOT NULL, resource_id TEXT NOT NULL, user_id TEXT NOT NULL,
    view TEXT NOT NULL CHECK(view IN ('catalog','cart','receipt')),
    receipt_json TEXT,
    receipt_expires_at TEXT,
    PRIMARY KEY(shop_id,resource_id,user_id)
  )`,
    `CREATE TABLE IF NOT EXISTS self_service_gift_offers (shop_id TEXT NOT NULL, present_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, price INTEGER NOT NULL CHECK(price > 0), section TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(shop_id,present_id))`,
  `CREATE TABLE IF NOT EXISTS verified_payment_receipts (
 shop_id TEXT NOT NULL, platform TEXT NOT NULL, order_number TEXT NOT NULL, purchase_id TEXT NOT NULL,
 amount_cents INTEGER NOT NULL, payment_time TEXT NOT NULL, time_zone TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(shop_id,platform,order_number)
)`,
  `CREATE TABLE IF NOT EXISTS self_service_gift_orders (shop_id TEXT NOT NULL, id TEXT NOT NULL, player_id TEXT NOT NULL, items_json TEXT NOT NULL, price INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(shop_id,id))`,
  `CREATE TABLE IF NOT EXISTS self_service_gift_order_proofs (shop_id TEXT NOT NULL, order_id TEXT NOT NULL, position INTEGER NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(shop_id,order_id,position,part))`,
  `CREATE TABLE IF NOT EXISTS identity_groups (shop_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, assets_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(shop_id,id), UNIQUE(shop_id,name))`,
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
  `CREATE TABLE IF NOT EXISTS redeem_codes (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    code TEXT NOT NULL,
    present_id TEXT NOT NULL,
    active_at TEXT,
    expires_at TEXT,
    max_use_count INTEGER NOT NULL,
    PRIMARY KEY (shop_id, id),
    UNIQUE (shop_id, code)
  )`,
  `CREATE TABLE IF NOT EXISTS presents (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    once_per_player INTEGER NOT NULL DEFAULT 0 CHECK (once_per_player IN (0, 1)),
    active_at TEXT,
    expires_at TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    grants_json TEXT NOT NULL,
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS redeem_records (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    code_id TEXT NOT NULL,
    present_id TEXT NOT NULL,
    redeemed_at TEXT NOT NULL,
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id),
    FOREIGN KEY (shop_id, code_id) REFERENCES redeem_codes(shop_id, id),
    PRIMARY KEY (shop_id, id)
  )`,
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
  `CREATE TABLE IF NOT EXISTS checkout_timelines (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    checkout_id TEXT NOT NULL,
    timeline_json TEXT NOT NULL,
    PRIMARY KEY (shop_id, checkout_id),
    FOREIGN KEY (shop_id, checkout_id) REFERENCES player_checkouts(shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS settlements (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    checkout_id TEXT,
    subtotal INTEGER NOT NULL CHECK (typeof(subtotal) = 'integer'),
    total INTEGER NOT NULL CHECK (typeof(total) = 'integer'),
    status TEXT NOT NULL CHECK (status IN ('settled')),
    settled_at TEXT NOT NULL,
    FOREIGN KEY (shop_id, session_id) REFERENCES sessions(shop_id, id),
    FOREIGN KEY (shop_id, checkout_id) REFERENCES player_checkouts(shop_id, id),
    PRIMARY KEY (shop_id, id),
    UNIQUE (shop_id, session_id)
  )`,
  `CREATE TABLE IF NOT EXISTS settlement_charge_items (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    item_order INTEGER NOT NULL,
    source TEXT NOT NULL,
    label TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer'),
    PRIMARY KEY (shop_id, session_id, id),
    FOREIGN KEY (shop_id, session_id) REFERENCES sessions(shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS settlement_adjustments (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    adjustment_order INTEGER NOT NULL,
    source TEXT NOT NULL,
    label TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer'),
    PRIMARY KEY (shop_id, session_id, id),
    FOREIGN KEY (shop_id, session_id) REFERENCES sessions(shop_id, id)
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
  `CREATE TABLE IF NOT EXISTS pricing_history_entries (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    pricing_config_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    rule_anchor_at TEXT NOT NULL,
    session_id TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer'),
    created_at TEXT NOT NULL,
    metadata_json TEXT,
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id),
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS pricing_configs (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('time.priority', 'time.cap', 'charge.fixed')),
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    provider_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS pricing_cap_history_entries (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    cap_config_id TEXT NOT NULL,
    cap_rule_id TEXT NOT NULL,
    cap_anchor_at TEXT NOT NULL,
    included_pricing_config_ids_json TEXT NOT NULL,
    session_ids_json TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (typeof(amount) = 'integer'),
    created_at TEXT NOT NULL,
    metadata_json TEXT,
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id),
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS operation_locks (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    scope TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    lock_id TEXT NOT NULL,
    acquired_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, scope, resource_id)
  )`,
  ...deviceEventSchema,
  `CREATE INDEX IF NOT EXISTS idx_sessions_player_status ON sessions(shop_id, player_id, status)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_active_plan
    ON sessions(shop_id, player_id, json_extract(pricing_config_ids_json, '$[0]'))
    WHERE status = 'active' AND json_array_length(pricing_config_ids_json) = 1 AND pricing_config_ids_json != '["default"]'`,
  `CREATE INDEX IF NOT EXISTS idx_player_identities_player ON player_identities(shop_id, player_id)`,
  `CREATE INDEX IF NOT EXISTS idx_player_sessions_token ON player_sessions(shop_id, token_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_asset_holdings_player ON asset_holdings(shop_id, player_id)`,
  `CREATE INDEX IF NOT EXISTS idx_asset_transactions_player_created ON asset_transactions(shop_id, player_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_asset_ledger_player_created ON asset_ledger_entries(shop_id, player_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_redeem_records_code ON redeem_records(shop_id, code_id)`,
  `CREATE INDEX IF NOT EXISTS idx_redeem_records_player_present ON redeem_records(shop_id, player_id, present_id)`,
  `CREATE INDEX IF NOT EXISTS idx_device_commands_status_requested ON device_commands(shop_id, status, requested_at)`,
  `CREATE INDEX IF NOT EXISTS idx_device_commands_player_requested ON device_commands(shop_id, player_id, requested_at, type, status)`,
  `CREATE INDEX IF NOT EXISTS idx_device_states_reported_at ON device_states(shop_id, reported_at)`,
  `CREATE INDEX IF NOT EXISTS idx_machine_connections_status_seen ON machine_connections(shop_id, status, last_seen_at)`,
  `CREATE INDEX IF NOT EXISTS idx_player_checkouts_player_settled ON player_checkouts(shop_id, player_id, settled_at)`,
  `CREATE INDEX IF NOT EXISTS idx_settlements_checkout ON settlements(shop_id, checkout_id)`,
  `CREATE INDEX IF NOT EXISTS idx_pricing_configs_enabled_updated ON pricing_configs(shop_id, enabled, updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_settlement_charge_items_session_order ON settlement_charge_items(shop_id, session_id, item_order)`,
  `CREATE INDEX IF NOT EXISTS idx_settlement_adjustments_session_order ON settlement_adjustments(shop_id, session_id, adjustment_order)`,
  `CREATE INDEX IF NOT EXISTS idx_pricing_history_player_rule_anchor ON pricing_history_entries(shop_id, player_id, pricing_config_id, provider_id, rule_id, rule_anchor_at)`,
  `CREATE INDEX IF NOT EXISTS idx_pricing_history_session ON pricing_history_entries(shop_id, session_id)`,
  `CREATE INDEX IF NOT EXISTS idx_pricing_cap_history_player_rule_anchor ON pricing_cap_history_entries(shop_id, player_id, cap_config_id, cap_rule_id, cap_anchor_at)`,
  `CREATE INDEX IF NOT EXISTS idx_staff_users_role_status ON staff_users(shop_id, role, status)`,
  `CREATE INDEX IF NOT EXISTS idx_admin_sessions_token ON admin_sessions(shop_id, token_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_api_tokens_role_status ON api_tokens(shop_id, role, status)`,
  `CREATE INDEX IF NOT EXISTS idx_operation_locks_expires_at ON operation_locks(shop_id, expires_at)`,
  ...pricingVersionSchema,
  ...pricingChangeSchema,
  ...utcPricingSchema,
  ...cashierSchema,
] as const;

export { cashierSchema } from "./cashier-schema";
export { pricingChangeSchema } from "./pricing-change-schema";
export { deviceEventSchema } from "./device-event-schema";
export { createDeviceEventRepository } from "./device-event-repository";
export * from "./repositories";
export * from "./read-models";

export * from "./shop-scope";

export * from "./utc-pricing-migration";
export { splitD1MigrationStatements } from "./d1-migrations";
