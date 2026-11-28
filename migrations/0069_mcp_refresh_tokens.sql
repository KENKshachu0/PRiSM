ALTER TABLE mcp_grants ADD COLUMN scope TEXT NOT NULL DEFAULT 'prism:read';
ALTER TABLE mcp_tokens ADD COLUMN family_id TEXT;
CREATE TABLE mcp_refresh_tokens (token_hash TEXT PRIMARY KEY, family_id TEXT NOT NULL, client_id TEXT NOT NULL, user_id TEXT NOT NULL, shop_id TEXT NOT NULL, resource TEXT NOT NULL, scope TEXT NOT NULL, expires_at TEXT NOT NULL, consumed_by TEXT);
CREATE INDEX mcp_refresh_family ON mcp_refresh_tokens(family_id);
CREATE INDEX mcp_access_family ON mcp_tokens(family_id);
