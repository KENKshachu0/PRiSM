-- Ordered identity-group-specific billing bindings; empty preserves the default plan.
ALTER TABLE resource_groups ADD COLUMN identity_pricing_rules_json TEXT NOT NULL DEFAULT '[]';
