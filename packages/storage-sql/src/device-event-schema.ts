/**
 * Device capability, event, operation and state tables.
 *
 * Mirrors migration 0037 (and 0050, which says where an event came from) except for the `machines` foreign keys: this schema is
 * also used without the platform `machines` table (adapter-sqlite, backup
 * format inference), so the reference is enforced by the D1 migration only.
 * Capability names, event kinds and action names are validated by the
 * capability catalog in code, never by CHECK constraints.
 */
/** Written as the partial indexes `shop_events_asset_effects` and `shop_events_player_asset_effects` have it, so SQLite serves asset-effect queries from them. */
export const ASSET_EFFECTS_CONDITION = `instr(effects_json, '"kind":"asset"') > 0`;
/** Written as the partial index `shop_events_orders` has it, so SQLite serves all-order queries from it without sorting. */
export const ORDER_EVENT_NAMES = ["gift.purchased", "gift.redeemed", "kiosk.exchanged"] as const;
export const ORDER_EVENTS_CONDITION = "name IN ('gift.purchased', 'gift.redeemed', 'kiosk.exchanged')";

export const deviceEventSchema = [
  `CREATE TABLE IF NOT EXISTS shop_nodes (
    shop_id TEXT NOT NULL,
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    channel TEXT NOT NULL,
    credential_hash TEXT,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, id),
    UNIQUE (channel)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS shop_nodes_credential ON shop_nodes(credential_hash) WHERE credential_hash IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS shop_nodes_shop_kind ON shop_nodes(shop_id, kind)`,
  `CREATE TABLE IF NOT EXISTS device_capabilities (
    shop_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    capability TEXT NOT NULL,
    config_json TEXT NOT NULL DEFAULT '{}',
    secret_json TEXT NOT NULL DEFAULT '{}',
    credential_hash TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, device_id, capability)
  )`,
  `CREATE TABLE IF NOT EXISTS shop_events (
    shop_id TEXT NOT NULL,
    id TEXT NOT NULL,
    device_id TEXT,
    capability TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    operation_id TEXT,
    parent_operation_id TEXT,
    origin TEXT NOT NULL,
    player_id TEXT,
    staff_id TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    occurred_at TEXT NOT NULL,
    via TEXT,
    via_resource_id TEXT,
    effects_json TEXT,
    PRIMARY KEY (shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS device_operations (
    shop_id TEXT NOT NULL,
    id TEXT NOT NULL,
    device_id TEXT,
    capability TEXT NOT NULL,
    action TEXT NOT NULL,
    parent_id TEXT,
    player_id TEXT,
    staff_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending','succeeded','failed')),
    counts_as_play INTEGER NOT NULL DEFAULT 0 CHECK (counts_as_play IN (0,1)),
    failure TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    requested_at TEXT NOT NULL,
    settled_at TEXT,
    PRIMARY KEY (shop_id, id),
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id)
  )`,
  `CREATE TABLE IF NOT EXISTS device_state (
    shop_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    capability TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    authority TEXT NOT NULL CHECK (authority IN ('owned','observed','derived')),
    event_id TEXT,
    changed_at TEXT NOT NULL,
    PRIMARY KEY (shop_id, device_id, capability, key)
  )`,
  `CREATE TABLE IF NOT EXISTS ha_event_connections (
    shop_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    since TEXT NOT NULL,
    PRIMARY KEY (shop_id, connection_id)
  )`,
  // Who occupies a resource; see migration 0042 and docs/occupancy.md.
  `CREATE TABLE IF NOT EXISTS resource_occupancies (
    shop_id TEXT NOT NULL,
    id TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    source TEXT NOT NULL,
    started_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at TEXT,
    ended_at TEXT,
    end_reason TEXT,
    session_ids_json TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (shop_id, id)
  )`,
  // A player's cards at a shop, as a keyed hash and encrypted; see migration 0041.
  `CREATE TABLE IF NOT EXISTS player_cards (
    shop_id TEXT NOT NULL,
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    card_hash TEXT NOT NULL,
    card_encrypted TEXT NOT NULL,
    card_type TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    PRIMARY KEY (shop_id, id),
    UNIQUE (shop_id, card_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS resource_occupancies_open ON resource_occupancies(shop_id, resource_id, ended_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS device_capabilities_credential ON device_capabilities(credential_hash) WHERE credential_hash IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS shop_events_device ON shop_events(shop_id, device_id, occurred_at)`,
  `CREATE INDEX IF NOT EXISTS shop_events_shop_occurred ON shop_events(shop_id, occurred_at, id)`,
  `CREATE INDEX IF NOT EXISTS shop_events_shop_name ON shop_events(shop_id, name, occurred_at, id)`,
  `CREATE INDEX IF NOT EXISTS shop_events_orders ON shop_events(shop_id, occurred_at, id) WHERE ${ORDER_EVENTS_CONDITION}`,
  `CREATE INDEX IF NOT EXISTS shop_events_operation ON shop_events(shop_id, operation_id)`,
  // Reading what changed (a player's asset history, grants in a period) looks only at events with asset effects.
  `CREATE INDEX IF NOT EXISTS shop_events_order_marks ON shop_events(shop_id, json_extract(payload_json, '$.orderEventId'), occurred_at) WHERE name IN ('order.voided', 'order.restored')`,
  `CREATE INDEX IF NOT EXISTS shop_events_checkout_marks ON shop_events(shop_id, json_extract(payload_json, '$.checkoutId'), occurred_at DESC, id DESC) WHERE name IN ('checkout.archived', 'checkout.restored')`,
  `CREATE INDEX IF NOT EXISTS shop_events_machine_logins ON shop_events(occurred_at DESC, id DESC) WHERE name = 'machine.login'`,
  `CREATE INDEX IF NOT EXISTS shop_events_asset_effects ON shop_events(shop_id, occurred_at, id) WHERE ${ASSET_EFFECTS_CONDITION}`,
  `CREATE INDEX IF NOT EXISTS shop_events_player_asset_effects ON shop_events(shop_id, player_id, occurred_at, id) WHERE ${ASSET_EFFECTS_CONDITION}`,
  `CREATE INDEX IF NOT EXISTS shop_events_via ON shop_events(shop_id, via_resource_id, occurred_at) WHERE via_resource_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS device_operations_player ON device_operations(shop_id, player_id, requested_at)`,
  `CREATE INDEX IF NOT EXISTS device_operations_device ON device_operations(shop_id, device_id, requested_at)`,
  `CREATE INDEX IF NOT EXISTS device_operations_action ON device_operations(shop_id, action, requested_at)`,
] as const;
