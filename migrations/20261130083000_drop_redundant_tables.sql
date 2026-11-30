-- 1. Fold checkout_report_states into shop_events (checkout.archived / checkout.restored)
CREATE INDEX IF NOT EXISTS shop_events_checkout_marks
  ON shop_events(shop_id, json_extract(payload_json, '$.checkoutId'), occurred_at DESC, id DESC)
  WHERE name IN ('checkout.archived', 'checkout.restored');

INSERT OR IGNORE INTO shop_events (
  shop_id, id, device_id, capability, kind, name, origin, player_id, staff_id, payload_json, occurred_at
)
SELECT
  a.shop_id,
  'checkout-archive:' || a.checkout_id,
  NULL,
  'shop',
  'signal',
  CASE WHEN a.archived = 1 THEN 'checkout.archived' ELSE 'checkout.restored' END,
  'staff',
  c.player_id,
  a.updated_by,
  json_object('checkoutId', a.checkout_id),
  a.updated_at
FROM checkout_report_states a
JOIN player_checkouts c ON c.shop_id = a.shop_id AND c.id = a.checkout_id;

DROP TRIGGER IF EXISTS shop_export_checkout_report_states_insert;
DROP TRIGGER IF EXISTS shop_export_checkout_report_states_update;
DROP TRIGGER IF EXISTS shop_export_checkout_report_states_delete;
DROP TRIGGER IF EXISTS shop_import_target_checkout_report_states_insert;
DROP TRIGGER IF EXISTS shop_import_target_checkout_report_states_update;
DROP TRIGGER IF EXISTS shop_import_target_checkout_report_states_delete;
DROP TABLE IF EXISTS checkout_report_states;

-- 2. Fold machine_login_events into shop_events (machine.login)
CREATE INDEX IF NOT EXISTS shop_events_machine_logins
  ON shop_events(occurred_at DESC, id DESC)
  WHERE name = 'machine.login';

INSERT OR IGNORE INTO shop_events (
  shop_id, id, device_id, capability, kind, name, origin, player_id, staff_id, payload_json, occurred_at, via
)
SELECT
  m.shop_id,
  'machine-login:' || e.id,
  e.machine_id,
  'aime',
  'signal',
  'machine.login',
  'player',
  NULL,
  NULL,
  json_object(
    'userId', e.user_id,
    'cardId', e.card_id,
    'ip', e.ip,
    'lat', e.latitude,
    'lng', e.longitude,
    'accuracy', e.accuracy,
    'distanceMeters', e.distance_meters,
    'riskResult', e.risk_result,
    'result', e.result,
    'responseCode', e.response_code,
    'errorMessage', e.error_message
  ),
  e.created_at,
  'page'
FROM machine_login_events e
JOIN machines m ON m.id = e.machine_id;

DROP TABLE IF EXISTS machine_login_events;

-- 3. Fold 1:1 cashier_payments into player_checkouts
ALTER TABLE player_checkouts ADD COLUMN cashier_staff_id TEXT;
ALTER TABLE player_checkouts ADD COLUMN cashier_method TEXT CHECK (cashier_method IN ('wechat', 'alipay', 'cash', 'other'));
ALTER TABLE player_checkouts ADD COLUMN cashier_collected_at TEXT;

UPDATE player_checkouts
SET
  cashier_staff_id = (SELECT p.staff_id FROM cashier_payments p WHERE p.shop_id = player_checkouts.shop_id AND p.checkout_id = player_checkouts.id),
  cashier_method = (SELECT p.method FROM cashier_payments p WHERE p.shop_id = player_checkouts.shop_id AND p.checkout_id = player_checkouts.id),
  cashier_collected_at = (SELECT p.collected_at FROM cashier_payments p WHERE p.shop_id = player_checkouts.shop_id AND p.checkout_id = player_checkouts.id)
WHERE EXISTS (
  SELECT 1 FROM cashier_payments p WHERE p.shop_id = player_checkouts.shop_id AND p.checkout_id = player_checkouts.id
);

DROP TRIGGER IF EXISTS shop_export_cashier_payments_insert;
DROP TRIGGER IF EXISTS shop_export_cashier_payments_update;
DROP TRIGGER IF EXISTS shop_export_cashier_payments_delete;
DROP TRIGGER IF EXISTS shop_import_target_cashier_payments_insert;
DROP TRIGGER IF EXISTS shop_import_target_cashier_payments_update;
DROP TRIGGER IF EXISTS shop_import_target_cashier_payments_delete;
DROP TABLE IF EXISTS cashier_payments;

-- 4. Drop retired pre-0037 device tables (replaced by device_operations, shop_events, device_state, device_capabilities)
DROP TRIGGER IF EXISTS shop_export_device_commands_insert;
DROP TRIGGER IF EXISTS shop_export_device_commands_update;
DROP TRIGGER IF EXISTS shop_export_device_commands_delete;
DROP TRIGGER IF EXISTS shop_import_target_device_commands_insert;
DROP TRIGGER IF EXISTS shop_import_target_device_commands_update;
DROP TRIGGER IF EXISTS shop_import_target_device_commands_delete;
DROP INDEX IF EXISTS idx_device_commands_status_requested;
DROP INDEX IF EXISTS idx_device_commands_player_requested;
DROP TABLE IF EXISTS device_commands;

DROP TRIGGER IF EXISTS shop_export_device_states_insert;
DROP TRIGGER IF EXISTS shop_export_device_states_update;
DROP TRIGGER IF EXISTS shop_export_device_states_delete;
DROP TRIGGER IF EXISTS shop_import_target_device_states_insert;
DROP TRIGGER IF EXISTS shop_import_target_device_states_update;
DROP TRIGGER IF EXISTS shop_import_target_device_states_delete;
DROP INDEX IF EXISTS idx_device_states_reported_at;
DROP TABLE IF EXISTS device_states;

DROP TRIGGER IF EXISTS shop_export_machine_connections_insert;
DROP TRIGGER IF EXISTS shop_export_machine_connections_update;
DROP TRIGGER IF EXISTS shop_export_machine_connections_delete;
DROP TRIGGER IF EXISTS shop_import_target_machine_connections_insert;
DROP TRIGGER IF EXISTS shop_import_target_machine_connections_update;
DROP TRIGGER IF EXISTS shop_import_target_machine_connections_delete;
DROP INDEX IF EXISTS idx_machine_connections_status_seen;
DROP TABLE IF EXISTS machine_connections;
