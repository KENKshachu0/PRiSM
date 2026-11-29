-- The self-service store sells a cart: one order of several items paid with several transfer
-- receipts, and receiving codes belong to the shop (app_settings 'store.payment_qr_links').
-- No shop had been deployed with the earlier shape, so nothing is carried over.
ALTER TABLE self_service_gift_offers DROP COLUMN payment_qr_links_json;
DROP TABLE self_service_gift_orders;
CREATE TABLE IF NOT EXISTS self_service_gift_orders (shop_id TEXT NOT NULL, id TEXT NOT NULL, player_id TEXT NOT NULL, items_json TEXT NOT NULL, price INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(shop_id,id));
-- A picture's data URL, cut into parts: it can be larger than the 2,000,000 bytes a D1 row holds.
CREATE TABLE IF NOT EXISTS self_service_gift_order_proofs (shop_id TEXT NOT NULL, order_id TEXT NOT NULL, position INTEGER NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(shop_id,order_id,position,part));
CREATE TABLE IF NOT EXISTS self_service_gift_cart_items (shop_id TEXT NOT NULL, player_id TEXT NOT NULL, present_id TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 99), PRIMARY KEY(shop_id,player_id,present_id));
CREATE TRIGGER IF NOT EXISTS shop_export_self_service_gift_orders_insert BEFORE INSERT ON self_service_gift_orders
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=NEW.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;
CREATE TRIGGER IF NOT EXISTS shop_import_target_self_service_gift_orders_insert
AFTER INSERT ON self_service_gift_orders BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE shop_id=NEW.shop_id AND kind='import' AND status='ready';
END;
CREATE TRIGGER IF NOT EXISTS shop_export_self_service_gift_orders_update BEFORE UPDATE ON self_service_gift_orders
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=OLD.shop_id OR e.shop_id=NEW.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;
CREATE TRIGGER IF NOT EXISTS shop_import_target_self_service_gift_orders_update
AFTER UPDATE ON self_service_gift_orders BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE (shop_id=NEW.shop_id OR shop_id=OLD.shop_id) AND kind='import' AND status='ready';
END;
CREATE TRIGGER IF NOT EXISTS shop_export_self_service_gift_orders_delete BEFORE DELETE ON self_service_gift_orders
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=OLD.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;
CREATE TRIGGER IF NOT EXISTS shop_import_target_self_service_gift_orders_delete
AFTER DELETE ON self_service_gift_orders BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE shop_id=OLD.shop_id AND kind='import' AND status='ready';
END;
CREATE TRIGGER IF NOT EXISTS shop_export_self_service_gift_order_proofs_insert BEFORE INSERT ON self_service_gift_order_proofs
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=NEW.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;
CREATE TRIGGER IF NOT EXISTS shop_import_target_self_service_gift_order_proofs_insert
AFTER INSERT ON self_service_gift_order_proofs BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE shop_id=NEW.shop_id AND kind='import' AND status='ready';
END;
CREATE TRIGGER IF NOT EXISTS shop_export_self_service_gift_order_proofs_update BEFORE UPDATE ON self_service_gift_order_proofs
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=OLD.shop_id OR e.shop_id=NEW.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;
CREATE TRIGGER IF NOT EXISTS shop_import_target_self_service_gift_order_proofs_update
AFTER UPDATE ON self_service_gift_order_proofs BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE (shop_id=NEW.shop_id OR shop_id=OLD.shop_id) AND kind='import' AND status='ready';
END;
CREATE TRIGGER IF NOT EXISTS shop_export_self_service_gift_order_proofs_delete BEFORE DELETE ON self_service_gift_order_proofs
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=OLD.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;
CREATE TRIGGER IF NOT EXISTS shop_import_target_self_service_gift_order_proofs_delete
AFTER DELETE ON self_service_gift_order_proofs BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE shop_id=OLD.shop_id AND kind='import' AND status='ready';
END;
