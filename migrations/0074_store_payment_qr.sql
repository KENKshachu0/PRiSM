ALTER TABLE self_service_gift_offers RENAME COLUMN instructions TO payment_qr_links_json;
UPDATE self_service_gift_offers SET payment_qr_links_json='[]', enabled=0;
