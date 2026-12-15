-- Standalone first-class shop Bots (`shop_bots` + `shop_bot_state`).
--
-- Bots previously lived inside `machines` + `device_capabilities (capability = 'bot')`
-- alongside physical venue hardware. Moving Bots into their own `shop_bots` table
-- decouples Bot configuration, entry pricing, and runtime state from physical
-- resources while preserving existing `id`, `public_id` (QQ Official webhook URL),
-- `token_id` (Koishi integration token), and encrypted secrets so live deployments
-- stay connected without re-provisioning.

CREATE TABLE IF NOT EXISTS shop_bots (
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
);

CREATE INDEX IF NOT EXISTS idx_shop_bots_shop
  ON shop_bots(shop_id);

CREATE INDEX IF NOT EXISTS idx_shop_bots_token
  ON shop_bots(shop_id, token_id) WHERE token_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS shop_bot_state (
  shop_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (shop_id, bot_id, key)
);

-- Migrate existing Bot capabilities into `shop_bots`, preserving `id`, `public_id`,
-- `token_id`, `secret_json`, and the legacy resource's entry pricing reference so
-- `/login` billing behavior stays identical until explicitly edited in Bot Studio.
INSERT OR IGNORE INTO shop_bots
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
 AND c.capability = 'bot';

-- Migrate Bot runtime state (`observed_chats`, `qq_groups`, `qq_status`) into `shop_bot_state`.
INSERT OR IGNORE INTO shop_bot_state (shop_id, bot_id, key, value_json, updated_at)
SELECT ds.shop_id, ds.device_id, ds.key, ds.value_json, ds.changed_at
FROM device_state ds
WHERE ds.capability = 'bot'
  AND EXISTS (
    SELECT 1 FROM shop_bots b
    WHERE b.shop_id = ds.shop_id AND b.id = ds.device_id
  );

-- Remove migrated Bot capability and runtime state from the physical device tables.
DELETE FROM device_state WHERE capability = 'bot';
DELETE FROM device_capabilities WHERE capability = 'bot';

-- Detach references from pure Bot-only machine rows before deleting them so
-- physical Resources stay clean without breaking historical event records or FKs.
UPDATE player_operations
SET device_id = NULL
WHERE device_id IN (
  SELECT m.id FROM machines m
  WHERE EXISTS (SELECT 1 FROM shop_bots b WHERE b.shop_id = m.shop_id AND b.id = m.id)
    AND NOT EXISTS (SELECT 1 FROM device_capabilities c WHERE c.shop_id = m.shop_id AND c.device_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM device_operations o WHERE o.shop_id = m.shop_id AND o.device_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM table_seats s WHERE s.shop_id = m.shop_id AND s.machine_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM resource_occupancies ro WHERE ro.shop_id = m.shop_id AND ro.resource_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM resource_shop_stock rs WHERE rs.shop_id = m.shop_id AND rs.resource_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM resource_shop_receipts rr WHERE rr.shop_id = m.shop_id AND rr.resource_id = m.id)
);

UPDATE shop_events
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
WHERE device_id IN (
  SELECT m.id FROM machines m
  WHERE EXISTS (SELECT 1 FROM shop_bots b WHERE b.shop_id = m.shop_id AND b.id = m.id)
    AND NOT EXISTS (SELECT 1 FROM device_capabilities c WHERE c.shop_id = m.shop_id AND c.device_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM device_operations o WHERE o.shop_id = m.shop_id AND o.device_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM table_seats s WHERE s.shop_id = m.shop_id AND s.machine_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM resource_occupancies ro WHERE ro.shop_id = m.shop_id AND ro.resource_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM resource_shop_stock rs WHERE rs.shop_id = m.shop_id AND rs.resource_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM resource_shop_receipts rr WHERE rr.shop_id = m.shop_id AND rr.resource_id = m.id)
);

DELETE FROM machine_tickets
WHERE machine_id IN (
  SELECT m.id FROM machines m
  WHERE EXISTS (SELECT 1 FROM shop_bots b WHERE b.shop_id = m.shop_id AND b.id = m.id)
    AND NOT EXISTS (SELECT 1 FROM device_capabilities c WHERE c.shop_id = m.shop_id AND c.device_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM device_operations o WHERE o.shop_id = m.shop_id AND o.device_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM table_seats s WHERE s.shop_id = m.shop_id AND s.machine_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM resource_occupancies ro WHERE ro.shop_id = m.shop_id AND ro.resource_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM resource_shop_stock rs WHERE rs.shop_id = m.shop_id AND rs.resource_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM resource_shop_receipts rr WHERE rr.shop_id = m.shop_id AND rr.resource_id = m.id)
);

DELETE FROM machines
WHERE EXISTS (SELECT 1 FROM shop_bots b WHERE b.shop_id = machines.shop_id AND b.id = machines.id)
  AND NOT EXISTS (SELECT 1 FROM device_capabilities c WHERE c.shop_id = machines.shop_id AND c.device_id = machines.id)
  AND NOT EXISTS (SELECT 1 FROM device_operations o WHERE o.shop_id = machines.shop_id AND o.device_id = machines.id)
  AND NOT EXISTS (SELECT 1 FROM table_seats s WHERE s.shop_id = machines.shop_id AND s.machine_id = machines.id)
  AND NOT EXISTS (SELECT 1 FROM resource_occupancies ro WHERE ro.shop_id = machines.shop_id AND ro.resource_id = machines.id)
  AND NOT EXISTS (SELECT 1 FROM resource_shop_stock rs WHERE rs.shop_id = machines.shop_id AND rs.resource_id = machines.id)
  AND NOT EXISTS (SELECT 1 FROM resource_shop_receipts rr WHERE rr.shop_id = machines.shop_id AND rr.resource_id = machines.id);

CREATE TRIGGER IF NOT EXISTS shop_export_shop_bots_insert BEFORE INSERT ON shop_bots
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=NEW.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;
CREATE TRIGGER IF NOT EXISTS shop_export_shop_bots_update BEFORE UPDATE ON shop_bots
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=OLD.shop_id OR e.shop_id=NEW.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;
CREATE TRIGGER IF NOT EXISTS shop_export_shop_bots_delete BEFORE DELETE ON shop_bots
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=OLD.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;

CREATE TRIGGER IF NOT EXISTS shop_import_target_shop_bots_insert
AFTER INSERT ON shop_bots BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE shop_id=NEW.shop_id AND kind='import' AND status='ready';
END;
CREATE TRIGGER IF NOT EXISTS shop_import_target_shop_bots_update
AFTER UPDATE ON shop_bots BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE (shop_id=NEW.shop_id OR shop_id=OLD.shop_id) AND kind='import' AND status='ready';
END;
CREATE TRIGGER IF NOT EXISTS shop_import_target_shop_bots_delete
AFTER DELETE ON shop_bots BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE shop_id=OLD.shop_id AND kind='import' AND status='ready';
END;
