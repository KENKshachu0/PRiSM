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
