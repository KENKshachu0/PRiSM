ALTER TABLE mcp_grants ADD COLUMN requested_scope TEXT NOT NULL DEFAULT 'prism:read';
ALTER TABLE mcp_grants ADD COLUMN permissions_json TEXT;
ALTER TABLE mcp_grants ADD COLUMN user_agent TEXT;
ALTER TABLE mcp_grants ADD COLUMN shop_ids_json TEXT;
UPDATE mcp_grants SET requested_scope = scope WHERE requested_scope = 'prism:read' AND scope != 'prism:read';
UPDATE mcp_grants SET shop_ids_json = json_array(shop_id) WHERE shop_ids_json IS NULL AND shop_id != '';

CREATE TABLE IF NOT EXISTS mcp_authorizations (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  shop_ids_json TEXT NOT NULL DEFAULT '[]',
  resource TEXT NOT NULL,
  redirect_uri TEXT NOT NULL DEFAULT '',
  requested_scope TEXT NOT NULL DEFAULT 'prism:read',
  scope TEXT NOT NULL DEFAULT 'prism:read',
  permissions_json TEXT NOT NULL,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_used_at TEXT,
  last_refreshed_at TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_reason TEXT
);

CREATE INDEX IF NOT EXISTS mcp_authorizations_user ON mcp_authorizations(user_id, revoked_at, created_at);

INSERT OR IGNORE INTO mcp_authorizations (
  id, client_id, user_id, shop_ids_json, resource, redirect_uri, requested_scope, scope,
  permissions_json, created_at, updated_at, expires_at
)
SELECT
  t.family_id,
  MIN(t.client_id),
  MIN(t.user_id),
  CASE
    WHEN MIN(t.shop_id) IS NOT NULL AND MIN(t.shop_id) != '' THEN json_array(MIN(t.shop_id))
    ELSE '[]'
  END,
  MIN(t.resource),
  '',
  MAX(t.scope),
  MAX(t.scope),
  CASE
    WHEN instr(' ' || MAX(t.scope) || ' ', ' prism:write ') > 0
      THEN '["read:players","read:billing","read:reports","read:resources","manage:authorizations","write:players","write:sessions","write:billing","write:resources","write:devices"]'
    ELSE '["read:players","read:billing","read:reports","read:resources","manage:authorizations"]'
  END,
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%SZ', 'now'),
  MAX(t.expires_at)
FROM (
  SELECT family_id, client_id, user_id, shop_id, resource, scope, expires_at
  FROM mcp_tokens
  WHERE family_id IS NOT NULL
  UNION ALL
  SELECT family_id, client_id, user_id, shop_id, resource, scope, expires_at
  FROM mcp_refresh_tokens
  WHERE consumed_by IS NULL
) t
GROUP BY t.family_id;
