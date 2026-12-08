CREATE TRIGGER IF NOT EXISTS session_pricing_tier_version_guard
BEFORE INSERT ON session_pricing_releases
WHEN EXISTS (
  SELECT 1 FROM sessions s
  WHERE s.shop_id = NEW.shop_id AND s.id = NEW.session_id
    AND json_extract(s.metadata_json, '$.pricingTierVersionId') IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM pricing_releases r, json_each(r.version_ids_json) item
      JOIN pricing_config_versions v ON v.shop_id = r.shop_id AND v.version_id = item.value
      WHERE r.shop_id = NEW.shop_id AND r.id = NEW.release_id
        AND v.config_id = json_extract(s.pricing_config_ids_json, '$[0]')
        AND v.version_id = json_extract(s.metadata_json, '$.pricingTierVersionId')
    )
)
BEGIN
  SELECT RAISE(ABORT, 'PRICING_STATE_REVISION_MISMATCH');
END;
