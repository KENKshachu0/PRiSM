-- Events carry what they changed (`effects_json`), and that is the only record of it:
-- the asset transaction and ledger tables become events and go away.
ALTER TABLE device_events ADD COLUMN effects_json TEXT;
CREATE INDEX IF NOT EXISTS device_events_effects ON device_events(shop_id, occurred_at, id) WHERE effects_json IS NOT NULL;
CREATE INDEX IF NOT EXISTS device_events_player_effects ON device_events(shop_id, player_id, occurred_at, id) WHERE effects_json IS NOT NULL;
-- Statements of `assetHistoryEventStatements` (packages/storage-sql/src/asset-history-events.ts).
INSERT INTO device_events (shop_id,id,device_id,capability,kind,name,origin,player_id,payload_json,occurred_at,effects_json)
WITH changes AS (
  SELECT l.shop_id, l.transaction_id, json_group_array(json_object('kind','asset','assetType',l.asset_type,'assetCode',l.asset_code,'delta',l.delta,'reason',l.reason)) AS effects
  FROM asset_ledger_entries l WHERE l.transaction_id IS NOT NULL GROUP BY l.shop_id, l.transaction_id
)
SELECT t.shop_id, t.id, NULL, 'shop', 'signal', 'assets.recorded', 'platform', t.player_id,
  json_set(COALESCE(t.metadata_json, '{}'), '$.kind', t.kind, '$.refId', t.ref_id), t.created_at, c.effects
FROM asset_transactions t LEFT JOIN changes c ON c.shop_id = t.shop_id AND c.transaction_id = t.id
WHERE true ON CONFLICT(shop_id, id) DO NOTHING;
INSERT INTO device_events (shop_id,id,device_id,capability,kind,name,origin,player_id,payload_json,occurred_at,effects_json)
SELECT l.shop_id, 'ledger:' || l.id, NULL, 'shop', 'signal', 'assets.recorded', 'platform', l.player_id,
  json_object('kind', l.reason, 'refId', l.ref_id), l.created_at, json_array(json_object('kind','asset','assetType',l.asset_type,'assetCode',l.asset_code,'delta',l.delta,'reason',l.reason))
FROM asset_ledger_entries l
WHERE l.transaction_id IS NULL OR NOT EXISTS (SELECT 1 FROM asset_transactions t WHERE t.shop_id = l.shop_id AND t.id = l.transaction_id)
ON CONFLICT(shop_id, id) DO NOTHING;
-- A second copy of every purchase and redemption, which their own events already say.
DELETE FROM device_events WHERE capability = 'shop' AND name = 'gift.granted';
DROP TABLE asset_ledger_entries;
DROP TABLE asset_transactions;
