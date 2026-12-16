CREATE TRIGGER IF NOT EXISTS session_pricing_cap_versions_guard
BEFORE INSERT ON session_pricing_releases
WHEN EXISTS (
  SELECT 1 FROM sessions s
  WHERE s.shop_id = NEW.shop_id AND s.id = NEW.session_id
    AND json_type(s.metadata_json, '$.pricingCapVersionIds') IS NOT NULL
    AND json_extract(s.metadata_json, '$.pricingCapVersionIds') IS NOT (
      SELECT json_group_array(version_id) FROM (
        SELECT v.version_id
        FROM pricing_releases r
        CROSS JOIN json_each(r.version_ids_json) item
        CROSS JOIN pricing_config_versions v
        WHERE r.shop_id = NEW.shop_id AND r.id = NEW.release_id
          AND v.shop_id = r.shop_id AND v.version_id = item.value
          AND v.kind = 'time.cap' AND v.enabled = 1 AND v.status = 'active'
        ORDER BY v.version_id
      )
    )
)
BEGIN
  SELECT RAISE(ABORT, 'PRICING_STATE_REVISION_MISMATCH');
END;
