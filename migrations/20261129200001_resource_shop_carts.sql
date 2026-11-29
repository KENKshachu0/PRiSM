CREATE TABLE IF NOT EXISTS resource_shop_cart_items (
  shop_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 99),
  PRIMARY KEY(shop_id,resource_id,user_id,product_id)
);

CREATE TABLE IF NOT EXISTS resource_shop_cart_views (
  shop_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  view TEXT NOT NULL CHECK(view IN ('catalog','cart','receipt')),
  receipt_json TEXT,
  receipt_expires_at TEXT,
  PRIMARY KEY(shop_id,resource_id,user_id)
);
