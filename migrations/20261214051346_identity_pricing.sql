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

-- Resolve pinned session pricing from staged backup rows by key.
CREATE INDEX IF NOT EXISTS shop_data_rows_pricing_binding
  ON shop_data_rows(job_id, json_extract(payload_json, '$.session_id'))
  WHERE table_name = 'session_pricing_releases';

CREATE INDEX IF NOT EXISTS shop_data_rows_pricing_release
  ON shop_data_rows(job_id, json_extract(payload_json, '$.id'))
  WHERE table_name = 'pricing_releases';

CREATE INDEX IF NOT EXISTS shop_data_rows_pricing_version
  ON shop_data_rows(job_id, json_extract(payload_json, '$.version_id'))
  WHERE table_name = 'pricing_config_versions';

-- Guard current and pending pricing references at write time.
CREATE TRIGGER IF NOT EXISTS pricing_config_identity_groups_insert
BEFORE INSERT ON pricing_configs
WHEN NEW.kind = 'time.priority' AND NEW.status <> 'archived' AND EXISTS (
  SELECT 1 FROM json_each(NEW.provider_json, '$.identityTiers') tier
  JOIN json_each(tier.value, '$.identityGroupIds') member
  WHERE NOT EXISTS (
    SELECT 1 FROM identity_groups g WHERE g.shop_id = NEW.shop_id AND g.id = member.value
  )
)
BEGIN
  SELECT RAISE(ABORT, 'IDENTITY_GROUP_NOT_FOUND');
END;

CREATE TRIGGER IF NOT EXISTS pending_pricing_identity_groups_insert
BEFORE INSERT ON pricing_changes
WHEN NEW.status = 'pending' AND EXISTS (
  SELECT 1 FROM json_each(NEW.target_json, '$.configs') plan
  JOIN json_each(json_extract(plan.value, '$.provider_json'), '$.identityTiers') tier
  JOIN json_each(tier.value, '$.identityGroupIds') member
  WHERE json_extract(plan.value, '$.kind') = 'time.priority'
    AND COALESCE(json_extract(plan.value, '$.status'), 'active') <> 'archived'
    AND NOT EXISTS (
    SELECT 1 FROM identity_groups g WHERE g.shop_id = NEW.shop_id AND g.id = member.value
  )
)
BEGIN
  SELECT RAISE(ABORT, 'IDENTITY_GROUP_NOT_FOUND');
END;

CREATE TRIGGER IF NOT EXISTS pricing_config_identity_groups_update
BEFORE UPDATE OF shop_id, kind, status, provider_json ON pricing_configs
WHEN NEW.kind = 'time.priority' AND NEW.status <> 'archived' AND EXISTS (
  SELECT 1 FROM json_each(NEW.provider_json, '$.identityTiers') tier
  JOIN json_each(tier.value, '$.identityGroupIds') member
  WHERE NOT EXISTS (
    SELECT 1 FROM identity_groups g WHERE g.shop_id = NEW.shop_id AND g.id = member.value
  )
)
BEGIN
  SELECT RAISE(ABORT, 'IDENTITY_GROUP_NOT_FOUND');
END;

CREATE TRIGGER IF NOT EXISTS pending_pricing_identity_groups_update
BEFORE UPDATE OF shop_id, status, target_json ON pricing_changes
WHEN NEW.status = 'pending' AND EXISTS (
  SELECT 1 FROM json_each(NEW.target_json, '$.configs') plan
  JOIN json_each(json_extract(plan.value, '$.provider_json'), '$.identityTiers') tier
  JOIN json_each(tier.value, '$.identityGroupIds') member
  WHERE json_extract(plan.value, '$.kind') = 'time.priority'
    AND COALESCE(json_extract(plan.value, '$.status'), 'active') <> 'archived'
    AND NOT EXISTS (
    SELECT 1 FROM identity_groups g WHERE g.shop_id = NEW.shop_id AND g.id = member.value
  )
)
BEGIN
  SELECT RAISE(ABORT, 'IDENTITY_GROUP_NOT_FOUND');
END;

CREATE TRIGGER IF NOT EXISTS identity_group_pricing_delete_guard
BEFORE DELETE ON identity_groups
WHEN EXISTS (
  SELECT 1 FROM pricing_configs p
  JOIN json_each(p.provider_json, '$.identityTiers') tier
  JOIN json_each(tier.value, '$.identityGroupIds') member
  WHERE p.shop_id = OLD.shop_id AND p.kind = 'time.priority' AND p.status <> 'archived'
    AND member.value = OLD.id
) OR EXISTS (
  SELECT 1 FROM pricing_changes c
  JOIN json_each(c.target_json, '$.configs') plan
  JOIN json_each(json_extract(plan.value, '$.provider_json'), '$.identityTiers') tier
  JOIN json_each(tier.value, '$.identityGroupIds') member
  WHERE c.shop_id = OLD.shop_id AND c.status = 'pending'
    AND json_extract(plan.value, '$.kind') = 'time.priority'
    AND COALESCE(json_extract(plan.value, '$.status'), 'active') <> 'archived'
    AND member.value = OLD.id
)
BEGIN
  SELECT RAISE(ABORT, 'IDENTITY_GROUP_IN_USE');
END;
