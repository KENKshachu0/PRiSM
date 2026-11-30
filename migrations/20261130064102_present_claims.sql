

-- Who has had which present, by whatever way: what per-player limits count.
-- Only a present had by redeeming a code names one. A purchase used to be written
-- as the redemption of a code made up for each unit, which then showed among the
-- shop's redeem codes; those codes are removed and their claims keep.
CREATE TABLE present_claims (
    shop_id TEXT NOT NULL DEFAULT 'legacy',
    id TEXT NOT NULL,
    player_id TEXT NOT NULL,
    present_id TEXT NOT NULL,
    code_id TEXT,
    claimed_at TEXT NOT NULL,
    FOREIGN KEY (shop_id, player_id) REFERENCES players(shop_id, id),
    FOREIGN KEY (shop_id, code_id) REFERENCES redeem_codes(shop_id, id),
    PRIMARY KEY (shop_id, id)
);

INSERT INTO present_claims(shop_id, id, player_id, present_id, code_id, claimed_at)
SELECT r.shop_id, r.id, r.player_id, r.present_id,
  CASE WHEN EXISTS(SELECT 1 FROM redeem_codes c WHERE c.shop_id = r.shop_id AND c.id = r.code_id AND c.id GLOB 'self:*' AND c.code = c.id)
    THEN NULL ELSE r.code_id END,
  r.redeemed_at
FROM redeem_records r;

DROP TABLE redeem_records;

DELETE FROM redeem_codes WHERE id GLOB 'self:*' AND code = id;

CREATE INDEX idx_present_claims_code ON present_claims(shop_id, code_id);
CREATE INDEX idx_present_claims_player_present ON present_claims(shop_id, player_id, present_id);

CREATE TRIGGER shop_export_present_claims_insert BEFORE INSERT ON present_claims
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=NEW.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;

CREATE TRIGGER shop_export_present_claims_update BEFORE UPDATE ON present_claims
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=OLD.shop_id OR e.shop_id=NEW.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;

CREATE TRIGGER shop_export_present_claims_delete BEFORE DELETE ON present_claims
 WHEN EXISTS(SELECT 1 FROM shop_data_exports e WHERE (e.shop_id=OLD.shop_id)
  AND e.status='active' AND e.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))
 BEGIN SELECT RAISE(ABORT,'SHOP_EXPORT_LOCKED'); END;

CREATE TRIGGER shop_import_target_present_claims_insert
AFTER INSERT ON present_claims BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE shop_id=NEW.shop_id AND kind='import' AND status='ready';
END;

CREATE TRIGGER shop_import_target_present_claims_update
AFTER UPDATE ON present_claims BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE (shop_id=NEW.shop_id OR shop_id=OLD.shop_id) AND kind='import' AND status='ready';
END;

CREATE TRIGGER shop_import_target_present_claims_delete
AFTER DELETE ON present_claims BEGIN
 UPDATE shop_data_jobs SET status='stale' WHERE shop_id=OLD.shop_id AND kind='import' AND status='ready';
END;

-- Events say the same of what they did: a claim, naming a code only where one was
-- redeemed, and what a purchase gave as given by the purchase.
UPDATE device_events SET effects_json = (
  SELECT json_group_array(json(item)) FROM (
    SELECT CASE
      WHEN json_extract(effect.value, '$.kind') = 'redemption' THEN json_object(
        'kind', 'claim',
        'presentId', json_extract(effect.value, '$.presentId'),
        'codeId', CASE WHEN device_events.name = 'gift.purchased' THEN NULL ELSE json_extract(effect.value, '$.codeId') END)
      WHEN device_events.name = 'gift.purchased' AND json_extract(effect.value, '$.reason') = 'gift.redeem'
        THEN json_set(effect.value, '$.reason', 'gift.purchase')
      ELSE effect.value
    END AS item
    FROM json_each(device_events.effects_json) AS effect
    ORDER BY effect.key
  )
)
WHERE effects_json IS NOT NULL AND (name = 'gift.purchased' OR instr(effects_json, '"redemption"') > 0);
