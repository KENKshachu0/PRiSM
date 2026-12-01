-- How many of a kiosk's product are left, for the products a shop counts: one without a row never
-- runs out. It changes with every exchange, so it is kept apart from the product catalog, whose
-- hash is the price a player agreed to. The constraint is what stops two players taking the last one.
CREATE TABLE resource_shop_stock (
  shop_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  PRIMARY KEY(shop_id,resource_id,product_id),
  CONSTRAINT resource_shop_stock_not_negative CHECK(quantity >= 0)
);

CREATE TRIGGER shop_export_resource_shop_stock_insert BEFORE INSERT ON resource_shop_stock
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=NEW.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;

CREATE TRIGGER shop_export_resource_shop_stock_update BEFORE UPDATE ON resource_shop_stock
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=OLD.shop_id OR e.shop_id=NEW.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;

CREATE TRIGGER shop_export_resource_shop_stock_delete BEFORE DELETE ON resource_shop_stock
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=OLD.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;

CREATE TRIGGER shop_import_target_resource_shop_stock_insert
AFTER INSERT ON resource_shop_stock BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE shop_id=NEW.shop_id AND kind='import' AND status='ready';
END;

CREATE TRIGGER shop_import_target_resource_shop_stock_update
AFTER UPDATE ON resource_shop_stock BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE (shop_id=NEW.shop_id OR shop_id=OLD.shop_id) AND kind='import' AND status='ready';
END;

CREATE TRIGGER shop_import_target_resource_shop_stock_delete
AFTER DELETE ON resource_shop_stock BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE shop_id=OLD.shop_id AND kind='import' AND status='ready';
END;
