CREATE TABLE IF NOT EXISTS self_service_gift_offers (shop_id TEXT NOT NULL, present_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, price INTEGER NOT NULL CHECK(price > 0), instructions TEXT NOT NULL, section TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(shop_id,present_id));
CREATE TABLE IF NOT EXISTS self_service_gift_orders (shop_id TEXT NOT NULL, id TEXT NOT NULL, player_id TEXT NOT NULL, present_id TEXT NOT NULL, present_name TEXT NOT NULL, price INTEGER NOT NULL, grants_json TEXT NOT NULL, proof TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(shop_id,id));

INSERT OR IGNORE INTO device_events (shop_id,id,device_id,capability,kind,name,origin,player_id,payload_json,occurred_at)
SELECT r.shop_id,'legacy:redeem:' || r.id,NULL,'shop','signal','gift.redeemed','platform',r.player_id,
 json_object('presentId',r.present_id,'presentName',p.name,'codeId',r.code_id),r.redeemed_at
FROM redeem_records r LEFT JOIN presents p ON p.shop_id=r.shop_id AND p.id=r.present_id
WHERE NOT EXISTS (SELECT 1 FROM device_events e WHERE e.shop_id=r.shop_id AND e.player_id=r.player_id AND e.name='gift.redeemed' AND e.occurred_at=r.redeemed_at);
INSERT OR IGNORE INTO device_events (shop_id,id,device_id,capability,kind,name,origin,player_id,payload_json,occurred_at)
SELECT t.shop_id,'legacy:grant:' || t.id,NULL,'shop','signal','gift.granted','platform',t.player_id,
 COALESCE(t.metadata_json,'{}'),t.created_at FROM asset_transactions t WHERE t.kind='gift.redeem';
