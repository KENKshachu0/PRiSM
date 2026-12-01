-- A kiosk's cart and which of its screens is up are the page's own now: the server hears of a cart
-- when it is redeemed. Only the receipt outlasts a read, so it is all that keeps a table. Unfinished
-- carts and receipts, which lasted ten minutes, are not carried over.
DROP TABLE resource_shop_cart_items;
DROP TABLE resource_shop_cart_views;
CREATE TABLE resource_shop_receipts (
  shop_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY(shop_id,resource_id,user_id)
);
