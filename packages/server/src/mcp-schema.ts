export const mcpSchema = [
  `CREATE TABLE IF NOT EXISTS mcp_clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, redirects TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS mcp_grants (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL, shop_id TEXT NOT NULL, resource TEXT NOT NULL, redirect_uri TEXT NOT NULL, state TEXT NOT NULL, challenge TEXT NOT NULL, code_hash TEXT UNIQUE, expires_at TEXT NOT NULL, status TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'prism:read')`,
  `CREATE TABLE IF NOT EXISTS mcp_tokens (token_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, user_id TEXT NOT NULL, shop_id TEXT NOT NULL, resource TEXT NOT NULL, expires_at TEXT NOT NULL, family_id TEXT, scope TEXT NOT NULL DEFAULT 'prism:read')`,
  `CREATE TABLE IF NOT EXISTS mcp_refresh_tokens (token_hash TEXT PRIMARY KEY, family_id TEXT NOT NULL, client_id TEXT NOT NULL, user_id TEXT NOT NULL, shop_id TEXT NOT NULL, resource TEXT NOT NULL, scope TEXT NOT NULL, expires_at TEXT NOT NULL, consumed_by TEXT)`,
  `CREATE INDEX IF NOT EXISTS mcp_refresh_family ON mcp_refresh_tokens(family_id)`,
  `CREATE INDEX IF NOT EXISTS mcp_access_family ON mcp_tokens(family_id)`,
];
