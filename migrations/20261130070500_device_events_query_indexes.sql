-- Serve event-name filters (single-type orders, operation history) and the
-- all-orders view directly from indexes, and narrow asset-effect partial indexes
-- so visit/seat/bill/proofs/kiosk_cart events are never scanned when reading
-- asset history or report asset grants.
CREATE INDEX IF NOT EXISTS device_events_shop_name
  ON device_events(shop_id, name, occurred_at, id);
CREATE INDEX IF NOT EXISTS device_events_orders
  ON device_events(shop_id, occurred_at, id)
  WHERE name IN ('gift.purchased', 'gift.redeemed', 'kiosk.exchanged');
DROP INDEX IF EXISTS device_events_effects;
DROP INDEX IF EXISTS device_events_player_effects;
CREATE INDEX IF NOT EXISTS device_events_asset_effects
  ON device_events(shop_id, occurred_at, id)
  WHERE instr(effects_json, '"kind":"asset"') > 0;
CREATE INDEX IF NOT EXISTS device_events_player_asset_effects
  ON device_events(shop_id, player_id, occurred_at, id)
  WHERE instr(effects_json, '"kind":"asset"') > 0;
