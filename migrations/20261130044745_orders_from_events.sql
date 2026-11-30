-- A purchase's event is the record of the order: the table that repeated it goes.
DROP TABLE self_service_gift_orders;
-- Whether an order stands is read from the marks staff put on it.
CREATE INDEX IF NOT EXISTS device_events_order_marks ON device_events(shop_id, json_extract(payload_json, '$.orderEventId'), occurred_at) WHERE name IN ('order.voided', 'order.restored');
