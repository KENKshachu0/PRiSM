-- The event log holds every shop event (assets, orders, visits, seats, bills)
-- alongside device events, so name the table after what it actually is.
DROP TRIGGER IF EXISTS shop_export_device_events_insert;
DROP TRIGGER IF EXISTS shop_export_device_events_update;
DROP TRIGGER IF EXISTS shop_export_device_events_delete;
DROP TRIGGER IF EXISTS shop_import_target_device_events_insert;
DROP TRIGGER IF EXISTS shop_import_target_device_events_update;
DROP TRIGGER IF EXISTS shop_import_target_device_events_delete;

ALTER TABLE device_events RENAME TO shop_events;

DROP INDEX IF EXISTS device_events_device;
DROP INDEX IF EXISTS device_events_shop_occurred;
DROP INDEX IF EXISTS device_events_shop_name;
DROP INDEX IF EXISTS device_events_orders;
DROP INDEX IF EXISTS device_events_operation;
DROP INDEX IF EXISTS device_events_order_marks;
DROP INDEX IF EXISTS device_events_asset_effects;
DROP INDEX IF EXISTS device_events_player_asset_effects;
DROP INDEX IF EXISTS device_events_via;

CREATE INDEX IF NOT EXISTS shop_events_device ON shop_events(shop_id, device_id, occurred_at);
CREATE INDEX IF NOT EXISTS shop_events_shop_occurred ON shop_events(shop_id, occurred_at, id);
CREATE INDEX IF NOT EXISTS shop_events_shop_name ON shop_events(shop_id, name, occurred_at, id);
CREATE INDEX IF NOT EXISTS shop_events_orders ON shop_events(shop_id, occurred_at, id) WHERE name IN ('gift.purchased', 'gift.redeemed', 'kiosk.exchanged');
CREATE INDEX IF NOT EXISTS shop_events_operation ON shop_events(shop_id, operation_id);
CREATE INDEX IF NOT EXISTS shop_events_order_marks ON shop_events(shop_id, json_extract(payload_json, '$.orderEventId'), occurred_at) WHERE name IN ('order.voided', 'order.restored');
CREATE INDEX IF NOT EXISTS shop_events_asset_effects ON shop_events(shop_id, occurred_at, id) WHERE instr(effects_json, '"kind":"asset"') > 0;
CREATE INDEX IF NOT EXISTS shop_events_player_asset_effects ON shop_events(shop_id, player_id, occurred_at, id) WHERE instr(effects_json, '"kind":"asset"') > 0;
CREATE INDEX IF NOT EXISTS shop_events_via ON shop_events(shop_id, via_resource_id, occurred_at) WHERE via_resource_id IS NOT NULL;

CREATE TRIGGER shop_export_shop_events_insert BEFORE INSERT ON shop_events
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=NEW.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;

CREATE TRIGGER shop_export_shop_events_update BEFORE UPDATE ON shop_events
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=OLD.shop_id OR e.shop_id=NEW.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;

CREATE TRIGGER shop_export_shop_events_delete BEFORE DELETE ON shop_events
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=OLD.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;

CREATE TRIGGER shop_import_target_shop_events_insert
AFTER INSERT ON shop_events BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE shop_id=NEW.shop_id AND kind='import' AND status='ready';
END;

CREATE TRIGGER shop_import_target_shop_events_update
AFTER UPDATE ON shop_events BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE (shop_id=NEW.shop_id OR shop_id=OLD.shop_id) AND kind='import' AND status='ready';
END;

CREATE TRIGGER shop_import_target_shop_events_delete
AFTER DELETE ON shop_events BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE shop_id=OLD.shop_id AND kind='import' AND status='ready';
END;
