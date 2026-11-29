CREATE TABLE verified_payment_receipts (
 shop_id TEXT NOT NULL, platform TEXT NOT NULL, order_number TEXT NOT NULL, purchase_id TEXT NOT NULL,
 amount_cents INTEGER NOT NULL, payment_time TEXT NOT NULL, time_zone TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(shop_id,platform,order_number)
);
