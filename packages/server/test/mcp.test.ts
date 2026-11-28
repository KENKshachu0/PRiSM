import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { sqliteSchema } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite, initializeLocalDatabase, platformSchema } from "../src/local-server.js";
import { sha256 } from "../src/crypto.js";
import { clearRateLimitMemory } from "../src/middleware/rate-limit.js";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { getOrCreateShopDependencies, readTenantShop } from "../src/middleware/tenant.js";

let db: Database;
let app: ReturnType<typeof createApp>;
const origin = "https://prism.test";
beforeEach(async () => {
  clearRateLimitMemory();
  db = new Database(":memory:");
  for (const sql of [...sqliteSchema, ...platformSchema]) db.run(sql);
  db.run("INSERT INTO users (id) VALUES ('owner')");
  for (const id of ["a", "b"]) db.run("INSERT INTO shops (id,public_id,name,latitude,longitude,created_by) VALUES (?,?,?,0,0,'owner')", [id, id, `Shop ${id}`]);
  db.run("INSERT INTO shop_members (id,shop_id,user_id,role) VALUES ('member','a','owner','owner')");
  db.run("INSERT INTO auth_sessions (id,user_id,token_hash,expires_at) VALUES ('session','owner',?,'2099-01-01')", [await sha256("session")]);
  app = createApp();
});
afterEach(() => db.close());
function request(path: string, init: RequestInit = {}, extraAllowedOrigins?: string) {
  return app.request(origin + path, init, { DB: createD1DatabaseFromSqlite(db), APP_ORIGIN: origin, EXTRA_ALLOWED_ORIGINS: extraAllowedOrigins });
}
const form = (body: Record<string, string>, loggedIn = false): RequestInit => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(loggedIn ? { cookie: "arcadelink_session=session" } : {}) }, body: new URLSearchParams(body) });
async function authorize(offlineAccess = false, consentOrigin?: string, writeAccess = false) {
  const registration = await request("/oauth/mcp/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Test", redirect_uris: ["http://localhost:1234/callback"] }) });
  const { client_id } = await registration.json() as { client_id: string };
  const verifier = "v".repeat(43);
  const parameters = { client_id, redirect_uri: "http://localhost:1234/callback", response_type: "code", code_challenge: await sha256(verifier), code_challenge_method: "S256", resource: origin + "/mcp/a", scope: ["prism:read", ...(writeAccess ? ["prism:write"] : []), ...(offlineAccess ? ["offline_access"] : [])].join(" "), state: "state" };
  const page = await request("/oauth/mcp/authorize?" + new URLSearchParams(parameters), { headers: { cookie: "arcadelink_session=session" } });
  expect(page.status).toBe(200);
  const id = (await page.text()).match(/name="request" value="([^"]+)"/)![1];
  const consentInit = form({ request: id, decision: "allow" }, true);
  if (consentOrigin) {
    const headers = new Headers(consentInit.headers);
    headers.set("origin", consentOrigin);
    consentInit.headers = headers;
  }
  const consent = await request("/oauth/mcp/consent", consentInit);
  expect(consent.status).toBe(302);
  const callback = new URL(consent.headers.get("location")!);
  expect(callback.searchParams.get("state")).toBe("state");
  return { grant_type: "authorization_code", client_id, code: callback.searchParams.get("code")!, redirect_uri: parameters.redirect_uri, resource: parameters.resource, code_verifier: verifier };
}
test("OAuth consent, PKCE, single-use code, MCP transport, tenant isolation and revocation", async () => {
  const grant = await authorize();
  expect((await request("/oauth/mcp/token", form({ ...grant, code_verifier: "x".repeat(43) }))).status).toBe(400);
  const exchange = await request("/oauth/mcp/token", form(grant));
  expect(exchange.status).toBe(200);
  const { access_token } = await exchange.json() as { access_token: string };
  expect((await request("/oauth/mcp/token", form(grant))).status).toBe(400);
  const rpc = (path: string, method: string, params = {}) => request(path, { method: "POST", headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const initialized = await rpc("/mcp/a", "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  expect(initialized.status).toBe(200);
  expect((await initialized.json() as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("prism");
  const listed = await rpc("/mcp/a", "tools/list");
  const catalog = (await listed.json() as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } }).result.tools;
  expect(catalog.map(tool => tool.name)).toContain("get_player_assets");
  expect(catalog.filter(tool => !tool.annotations.readOnlyHint).map(tool => tool.name)).toEqual(["revoke_mcp_authorization"]);
  const players = await rpc("/mcp/a", "tools/call", { name: "list_live_players", arguments: { limit: 5 } });
  expect((await players.json() as { result: { structuredContent: { players: unknown[] } } }).result.structuredContent.players).toEqual([]);
  expect((await rpc("/mcp/b", "tools/list")).status).toBe(401);
  db.run("DELETE FROM shop_members");
  expect((await rpc("/mcp/a", "tools/list")).status).toBe(403);
  await request("/oauth/mcp/revoke", form({ token: access_token, client_id: grant.client_id }));
  expect((await rpc("/mcp/a", "tools/list")).status).toBe(401);
});
test("discovery and invalid redirect metadata", async () => {
  expect((await request("/.well-known/oauth-protected-resource/mcp/a")).status).toBe(200);
  const challenge = await request("/mcp/a", { method: "POST" });
  expect(challenge.status).toBe(401);
  expect(challenge.headers.get("www-authenticate")).toContain("resource_metadata");
  const response = await request("/oauth/mcp/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://evil.test/callback"] }) });
  expect(response.status).toBe(400);
});

test("browser MCP clients require explicit origins for preflight and OAuth registration", async () => {
  const trusted = "https://chatgpt.com";
  const registration = (browserOrigin: string): RequestInit => ({
    method: "POST",
    headers: { origin: browserOrigin, "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Browser MCP", redirect_uris: ["https://chatgpt.com/callback"] }),
  });
  expect((await request("/oauth/mcp/register", registration(trusted))).status).toBe(403);
  const allowed = await request("/oauth/mcp/register", registration(trusted), trusted);
  expect(allowed.status).toBe(201);
  expect(allowed.headers.get("access-control-allow-origin")).toBe(trusted);
  const preflight = await request("/mcp/a", {
    method: "OPTIONS",
    headers: { origin: trusted, "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type, mcp-protocol-version" },
  }, trusted);
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe(trusted);
  expect(preflight.headers.get("access-control-allow-headers")).toContain("mcp-protocol-version");
  expect((await request("/oauth/mcp/register", registration("https://untrusted.example"), trusted)).status).toBe(403);
});

test("opaque-origin consent requires the user-bound nonce and leaves other endpoints blocked", async () => {
  const grant = await authorize(false, "null");
  expect((await request("/oauth/mcp/token", form(grant))).status).toBe(200);
  const invalid = form({ request: "unknown", decision: "allow" }, true);
  invalid.headers = new Headers(invalid.headers);
  invalid.headers.set("origin", "null");
  const rejected = await request("/oauth/mcp/consent", invalid);
  expect(rejected.status).toBe(400);
  expect(rejected.headers.get("access-control-allow-origin")).toBeNull();
  expect((await request("/oauth/mcp/token", invalid)).status).toBe(403);
  expect((await request("/api/v1/auth/logout", invalid)).status).toBe(403);
  const anonymous = form({ request: "unknown", decision: "allow" });
  anonymous.headers = { origin: "null", "content-type": "application/x-www-form-urlencoded" };
  expect((await request("/oauth/mcp/consent", anonymous)).status).toBe(401);
});

test("authorization codes bind client, redirect, resource and expiry and exchange atomically", async () => {
  const grant = await authorize();
  for (const changed of [{ client_id: "other" }, { redirect_uri: "http://localhost:1234/other" }, { resource: origin + "/mcp/b" }]) {
    expect((await request("/oauth/mcp/token", form({ ...grant, ...changed }))).status).toBe(400);
  }
  const exchanged = await Promise.all([request("/oauth/mcp/token", form(grant)), request("/oauth/mcp/token", form(grant))]);
  expect(exchanged.map(r => r.status).sort()).toEqual([200, 400]);
  const expired = await authorize();
  db.run("UPDATE mcp_grants SET expires_at='2000-01-01'");
  expect((await request("/oauth/mcp/token", form(expired))).status).toBe(400);
});

test("consent requires the logged-in owner, valid request and explicit approval", async () => {
  const grant = await authorize();
  const row = db.query<{ id: string }, []>("SELECT id FROM mcp_grants").get()!;
  expect((await request("/oauth/mcp/consent", form({ request: row.id, decision: "allow" }))).status).toBe(401);
  expect((await request("/oauth/mcp/consent", form({ request: row.id, decision: "allow" }, true))).status).toBe(400);
  expect((await request("/oauth/mcp/consent", form({ request: "unknown", decision: "allow" }, true))).status).toBe(400);
  db.run("UPDATE mcp_grants SET status='pending',code_hash=NULL");
  const denied = await request("/oauth/mcp/consent", form({ request: row.id, decision: "deny" }, true));
  expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  expect((await request("/oauth/mcp/token", form(grant))).status).toBe(400);
});

type Tokens = { access_token: string; refresh_token: string; scope: string };
async function offlineTokens() {
  const grant = await authorize(true);
  const response = await request("/oauth/mcp/token", form(grant));
  expect(response.status).toBe(200);
  return { grant, tokens: await response.json() as Tokens };
}
test("refresh rotates tokens, rejects binding changes and revokes the family on replay", async () => {
  const { grant, tokens } = await offlineTokens();
  expect(tokens.scope).toBe("prism:read offline_access");
  const refresh = { grant_type: "refresh_token", client_id: grant.client_id, refresh_token: tokens.refresh_token };
  const changes: Record<string, string>[] = [{ client_id: "other" }, { resource: origin + "/mcp/b" }, { scope: "prism:write" }];
  for (const changed of changes) {
    expect((await request("/oauth/mcp/token", form({ ...refresh, ...changed }))).status).toBe(400);
  }
  const rotated = await request("/oauth/mcp/token", form({ ...refresh, scope: "offline_access prism:read" }));
  expect(rotated.status).toBe(200);
  const next = await rotated.json() as Tokens;
  expect(next.refresh_token).not.toBe(tokens.refresh_token);
  expect(next.access_token).not.toBe(tokens.access_token);
  expect((await request("/oauth/mcp/token", form(refresh))).status).toBe(400);
  expect((await request("/oauth/mcp/token", form({ ...refresh, refresh_token: next.refresh_token }))).status).toBe(400);
  expect(db.query("SELECT * FROM mcp_tokens").all()).toEqual([]);
});
test("refresh respects expiry and current membership and explicit revocation removes the family", async () => {
  const { grant, tokens } = await offlineTokens();
  const refresh = { grant_type: "refresh_token", client_id: grant.client_id, refresh_token: tokens.refresh_token };
  db.run("DELETE FROM shop_members");
  expect((await request("/oauth/mcp/token", form(refresh))).status).toBe(403);
  db.run("INSERT INTO shop_members (id,shop_id,user_id,role) VALUES ('member','a','owner','owner')");
  await request("/oauth/mcp/revoke", form({ client_id: grant.client_id, token: tokens.access_token }));
  expect((await request("/oauth/mcp/token", form(refresh))).status).toBe(400);
  const another = await offlineTokens();
  db.run("UPDATE mcp_refresh_tokens SET expires_at='2000-01-01'");
  expect((await request("/oauth/mcp/token", form({ grant_type: "refresh_token", client_id: another.grant.client_id, refresh_token: another.tokens.refresh_token }))).status).toBe(400);
});
test("concurrent refresh issues at most one replacement and replay revokes it", async () => {
  const { grant, tokens } = await offlineTokens();
  const refresh = { grant_type: "refresh_token", client_id: grant.client_id, refresh_token: tokens.refresh_token };
  const responses = await Promise.all([request("/oauth/mcp/token", form(refresh)), request("/oauth/mcp/token", form(refresh))]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 400]);
  expect(db.query("SELECT * FROM mcp_tokens").all()).toEqual([]);
});

test("a separate Node MCP client connects to the real Bun HTTP listener", async () => {
  const { tokens } = await offlineTokens();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: req => app.fetch(req, { DB: createD1DatabaseFromSqlite(db), APP_ORIGIN: origin }),
  });
  try {
    const process = Bun.spawn(["node", fileURLToPath(new URL("./fixtures/mcp-http-client.mjs", import.meta.url)), `http://127.0.0.1:${server.port}/mcp/a`], {
      env: { ...Bun.env, PRISM_MCP_TEST_TOKEN: tokens.access_token },
      stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(15000),
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("MCP external Node HTTP client passed");
  } finally {
    await server.stop(true);
  }
}, 20000);

test("a failed refresh batch rolls back its claim and permits a safe retry", async () => {
  const { grant, tokens } = await offlineTokens();
  const refresh = { grant_type: "refresh_token", client_id: grant.client_id, refresh_token: tokens.refresh_token };
  db.run("CREATE TRIGGER reject_mcp_refresh BEFORE INSERT ON mcp_refresh_tokens BEGIN SELECT RAISE(ABORT,'test refresh failure'); END");
  expect((await request("/oauth/mcp/token", form(refresh))).status).toBe(500);
  expect(db.query("SELECT consumed_by FROM mcp_refresh_tokens").get()).toEqual({ consumed_by: null });
  expect(db.query("SELECT count(*) AS count FROM mcp_tokens").get()).toEqual({ count: 1 });
  db.run("DROP TRIGGER reject_mcp_refresh");
  expect((await request("/oauth/mcp/token", form(refresh))).status).toBe(200);
});

test("the consolidated D1 migration creates the complete MCP schema", () => {
  const migrated = new Database(":memory:");
  try {
    migrated.run(readFileSync(new URL("../../../migrations/0068_mcp_oauth.sql", import.meta.url), "utf8"));
    migrated.run("INSERT INTO mcp_tokens (token_hash,client_id,user_id,shop_id,resource,expires_at,family_id) VALUES ('token','client','owner','shop','resource','2099-01-01','family')");
    expect(migrated.query("SELECT scope,family_id FROM mcp_tokens").get()).toEqual({ scope: "prism:read", family_id: "family" });
    expect(migrated.query("SELECT * FROM mcp_refresh_tokens").all()).toEqual([]);
    expect(migrated.query("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('mcp_access_family','mcp_refresh_family') ORDER BY name").all()).toEqual([{ name: "mcp_access_family" }, { name: "mcp_refresh_family" }]);
    expect(migrated.query("SELECT name FROM pragma_table_info('mcp_grants') WHERE name='scope'").get()).toEqual({ name: "scope" });
  } finally {
    migrated.close();
  }
});

test("local initialization preserves early test tokens without deployed incremental migrations", () => {
  const previous = new Database(":memory:");
  try {
    previous.run("CREATE TABLE mcp_tokens (token_hash TEXT PRIMARY KEY,client_id TEXT NOT NULL,user_id TEXT NOT NULL,shop_id TEXT NOT NULL,resource TEXT NOT NULL,expires_at TEXT NOT NULL)");
    previous.run("INSERT INTO mcp_tokens VALUES ('existing','client','owner','shop','resource','2099-01-01')");
    initializeLocalDatabase(previous);
    initializeLocalDatabase(previous);
    const restored = previous.query<{ token_hash: string; family_id: string; scope: string }, []>("SELECT token_hash,family_id,scope FROM mcp_tokens").get()!;
    expect(restored.token_hash).toBe("existing");
    expect(restored.family_id).toMatch(/^[a-f0-9]{32}$/);
    expect(restored.scope).toBe("prism:read");
    expect(previous.query("SELECT * FROM mcp_refresh_tokens").all()).toEqual([]);
  } finally {
    previous.close();
  }
});

async function callTool(token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await request("/mcp/a", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);
  return (await response.json() as { result: { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, unknown> } }).result;
}

test("read tools use real shop services and preserve currency units and tenant boundaries", async () => {
  const { tokens } = await offlineTokens();
  db.run("INSERT INTO players (shop_id,id,display_name,status,created_at) VALUES ('a','p','Alice','active','2026-01-01'),('b','p','Secret other shop','active','2026-01-01')");
  db.run("INSERT INTO asset_definitions (shop_id,type,code,name) VALUES ('a','currency','paid','Paid balance')");
  db.run("INSERT INTO asset_holdings (shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('a','balance','p','currency','paid',1234)");
  db.run("INSERT INTO sessions (shop_id,id,player_id,started_at,status) VALUES ('a','session-p','p','2026-01-01','active')");
  db.run("INSERT INTO pricing_configs (shop_id,id,kind,name,enabled,provider_json,created_at,updated_at) VALUES ('a','fixed','charge.fixed','Fixed entry',1,?,'2026-01-01','2026-01-01')", [JSON.stringify({ id: "fixed", label: "Entry", amount: 500 })]);
  db.run("INSERT INTO player_checkouts (shop_id,id,player_id,subtotal,total,status,settled_at) VALUES ('a','bill','p',1234,1234,'settled','2026-06-01'),('b','bill','p',9999,9999,'settled','2026-06-01')");
  const requests: Array<[string, Record<string, unknown>]> = [
    ["get_shop_info", {}], ["list_players", { search: "alice", limit: 1 }], ["get_player", { playerId: "p" }],
    ["get_player_assets", { playerId: "p" }], ["list_player_sessions", { playerId: "p" }], ["get_player_session", { playerId: "p", sessionId: "session-p" }],
    ["list_player_redemptions", { playerId: "p" }], ["list_player_checkouts", { playerId: "p" }],
    ["list_active_sessions", {}], ["list_roster", {}], ["list_resource_occupancy", {}], ["list_resources", {}], ["list_resource_groups", {}],
    ["list_device_states", {}], ["list_machine_connections", {}], ["list_nodes", {}], ["list_asset_definitions", {}], ["list_pricing_effects", {}],
    ["list_pricing_configs", {}], ["list_pricing_changes", {}], ["list_occupancy_history", { resourceId: "missing" }], ["list_presents", {}], ["list_redemption_codes", {}], ["list_business_items", {}], ["list_business_orders", {}],
    ["get_checkout", { checkoutId: "bill" }], ["preview_session_change", { playerId: "p", pricingConfigId: "fixed" }],
    ["get_reports_analytics", { days: 7 }], ["list_operation_events", {}], ["list_mcp_authorizations", {}],
  ];
  const dates = { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z" };
  requests.push(["get_reports_summary", dates], ["list_checkouts", dates], ["list_settlements", dates], ["list_report_players", dates]);
  for (const [name, args] of requests) {
    const response = await callTool(tokens.access_token, name, args);
    expect({ name, error: response.isError ? response.content : null }).toEqual({ name, error: null });
    expect(JSON.stringify(response)).not.toContain("Secret other shop");
    expect(JSON.stringify(response)).not.toContain(tokens.refresh_token);
  }
  const assets = await callTool(tokens.access_token, "get_player_assets", { playerId: "p" });
  expect((assets.structuredContent.holdings as Array<{ quantity: number }>)[0]!.quantity).toBe(12.34);
  const bill = await callTool(tokens.access_token, "get_checkout", { checkoutId: "bill" });
  expect((bill.structuredContent.record as { total: number }).total).toBe(12.34);
  const simulation = await callTool(tokens.access_token, "simulate_billing", { sessions: [{ startedAt: "2026-06-01T00:00:00Z", endedAt: "2026-06-01T01:00:00Z", pricingConfigId: "fixed" }] });
  expect(simulation.isError).not.toBe(true);
  expect(simulation.structuredContent.total).toBe(5);
  const missing = await callTool(tokens.access_token, "get_player", { playerId: "missing" });
  expect(missing.isError).toBe(true);
  const invalidRange = await callTool(tokens.access_token, "get_reports_analytics", { startDate: "2026-01-01" });
  expect(invalidRange.isError).toBe(true);
  expect(db.query("SELECT quantity FROM asset_holdings WHERE id='balance'").get()).toEqual({ quantity: 1234 });
  expect(db.query("SELECT status FROM sessions WHERE id='session-p'").get()).toEqual({ status: "active" });
});

test("authorization management is owner-scoped and revokes access and refresh together", async () => {
  const { grant, tokens } = await offlineTokens();
  const other = await offlineTokens();
  const own = await callTool(tokens.access_token, "list_mcp_authorizations");
  const authorizations = own.structuredContent.authorizations as Array<{ id: string; current: boolean; refreshActive: boolean }>;
  expect(authorizations.length).toBe(2);
  expect(authorizations.filter(a => a.current).length).toBe(1);
  expect(authorizations.every(a => a.refreshActive)).toBe(true);
  const target = authorizations.find(a => !a.current)!;
  db.run("INSERT INTO users (id) VALUES ('other-owner')");
  db.run("INSERT INTO mcp_tokens (token_hash,client_id,user_id,shop_id,resource,expires_at,family_id) VALUES ('hidden-access','other-client','other-owner','a','resource','2099-01-01','hidden-family')");
  await callTool(tokens.access_token, "revoke_mcp_authorization", { authorizationId: "hidden-family" });
  expect(db.query("SELECT family_id FROM mcp_tokens WHERE family_id='hidden-family'").get()).not.toBeNull();
  await callTool(tokens.access_token, "revoke_mcp_authorization", { authorizationId: target.id });
  expect((await request("/oauth/mcp/token", form({ grant_type: "refresh_token", client_id: other.grant.client_id, refresh_token: other.tokens.refresh_token }))).status).toBe(400);
  expect((await request("/oauth/mcp/authorizations/a", { headers: { cookie: "arcadelink_session=session" } })).status).toBe(200);
  const current = authorizations.find(a => a.current)!;
  expect((await request(`/oauth/mcp/authorizations/a/${current.id}`, { method: "DELETE", headers: { cookie: "arcadelink_session=session" } })).status).toBe(200);
  expect((await request("/oauth/mcp/token", form({ grant_type: "refresh_token", client_id: grant.client_id, refresh_token: tokens.refresh_token }))).status).toBe(400);
});

async function writerTokens() {
  const grant = await authorize(true, undefined, true);
  const response = await request("/oauth/mcp/token", form(grant));
  expect(response.status).toBe(200);
  const tokens = await response.json() as Tokens;
  expect(tokens.scope).toContain("prism:write");
  return { grant, tokens };
}

test("MCP writers reuse normal APIs with idempotent player, wallet, asset and checkout operations", async () => {
  const { tokens } = await writerTokens();
  const create = { displayName: "MCP writer player", operationId: crypto.randomUUID() };
  const created = await callTool(tokens.access_token, "create_player", create);
  expect(created.isError).not.toBe(true);
  const playerId = (created.structuredContent.data as { player: { id: string } }).player.id;
  const replay = await callTool(tokens.access_token, "create_player", create);
  expect(replay.structuredContent.replayed).toBe(true);
  expect(db.query("SELECT count(*) AS count FROM players WHERE shop_id='a'").get()).toEqual({ count: 1 });
  db.run("INSERT INTO asset_definitions (shop_id,type,code,name) VALUES ('a','currency','free','Free balance'),('a','currency','paid','Paid balance'),('a','token','ticket','Ticket')");
  const adjustment = { playerId, amount: 12.34, reason: "MCP test credit", operationId: crypto.randomUUID() };
  const adjusted = await callTool(tokens.access_token, "adjust_wallet", adjustment);
  expect(adjusted.isError).not.toBe(true);
  expect((adjusted.structuredContent.data as { balanceAfter: number }).balanceAfter).toBe(12.34);
  expect((await callTool(tokens.access_token, "adjust_wallet", adjustment)).structuredContent.replayed).toBe(true);
  expect((await callTool(tokens.access_token, "adjust_wallet", { ...adjustment, amount: 99 })).isError).toBe(true);
  expect(db.query("SELECT quantity FROM asset_holdings WHERE player_id=? AND asset_type='currency'").get(playerId)).toEqual({ quantity: 1234 });
  const status = await callTool(tokens.access_token, "get_operation_status", { operationId: adjustment.operationId });
  expect(status.structuredContent.status).toBe("completed");
  const granted = await callTool(tokens.access_token, "grant_player_assets", { playerId, grants: [{ assetType: "token", assetCode: "ticket", amount: 2 }], reason: "MCP test tickets", operationId: crypto.randomUUID() });
  expect(granted.isError).not.toBe(true);
  const plan = await callTool(tokens.access_token, "create_pricing_config", {
    operationId: crypto.randomUUID(), kind: "time.priority", name: "Hourly", enabled: true,
    provider: { id: "hourly", rules: [{ id: "all", label: "Every hour", priority: 1, timeRange: { start: "00:00", end: "00:00" }, pricing: { unitMinutes: 60, unitPrice: 1, roundGraceMinutes: 0, priceCap: 100 } }] },
  });
  expect(plan.isError).not.toBe(true);
  const pricingConfigId = (plan.structuredContent.data as { pricingConfig: { id: string } }).pricingConfig.id;
  const preview = await callTool(tokens.access_token, "preview_session_change", { playerId, pricingConfigId });
  const started = await callTool(tokens.access_token, "start_player_session", { playerId, pricingConfigId, expectedRevision: preview.structuredContent.revision, operationId: crypto.randomUUID() });
  expect(started.isError ? started.content : null).toBeNull();
  const sessionId = (started.structuredContent.data as { session: { id: string } }).session.id;
  expect((await callTool(tokens.access_token, "stop_player_session", { playerId, sessionId, operationId: crypto.randomUUID() })).isError).not.toBe(true);
  const checkout = { playerId, operationId: crypto.randomUUID() };
  expect((await callTool(tokens.access_token, "checkout_player", checkout)).isError).not.toBe(true);
  expect((await callTool(tokens.access_token, "checkout_player", checkout)).structuredContent.replayed).toBe(true);
  expect(db.query("SELECT count(*) AS count FROM player_checkouts WHERE player_id=?").get(playerId)).toEqual({ count: 1 });
  expect(db.query("SELECT count(*) AS count FROM device_events WHERE shop_id='a' AND name='checkout.settled'").get()).toEqual({ count: 1 });
});

test("read-only scope and current staff permissions cannot be bypassed by write tools or refresh", async () => {
  const reader = await offlineTokens();
  expect((await callTool(reader.tokens.access_token, "create_player", { displayName: "Forbidden", operationId: crypto.randomUUID() })).isError).toBe(true);
  const writer = await writerTokens();
  expect((await callTool(writer.tokens.access_token, "create_player", { displayName: "Allowed", operationId: crypto.randomUUID() })).isError).not.toBe(true);
  const refreshed = await request("/oauth/mcp/token", form({ grant_type: "refresh_token", client_id: writer.grant.client_id, refresh_token: writer.tokens.refresh_token }));
  expect(refreshed.status).toBe(200);
  const next = await refreshed.json() as Tokens;
  expect(next.scope).toContain("prism:write");
  db.run("UPDATE staff_users SET role='viewer' WHERE shop_id='a'");
  expect((await callTool(next.access_token, "create_player", { displayName: "Forbidden again", operationId: crypto.randomUUID() })).isError).toBe(true);
  expect((await request("/oauth/mcp/token", form({ grant_type: "refresh_token", client_id: writer.grant.client_id, refresh_token: next.refresh_token }))).status).toBe(403);
  expect(db.query("SELECT count(*) AS count FROM players").get()).toEqual({ count: 1 });
});

test("MCP writes respect owner-only actions and resource tenant boundaries", async () => {
  const { tokens } = await writerTokens();
  await callTool(tokens.access_token, "create_player", { displayName: "Bootstrap", operationId: crypto.randomUUID() });
  db.run("UPDATE staff_users SET role='manager' WHERE shop_id='a'");
  const denied = await callTool(tokens.access_token, "set_report_settings", { stayCapHours: 12, operationId: crypto.randomUUID() });
  expect(denied.isError).toBe(true);
  expect(denied.structuredContent.status).toBe(403);
  db.run("INSERT INTO machines (id,public_id,shop_id,name,kind,enabled) VALUES ('other-resource','other-resource','b','Other resource','machine',1)");
  const operationId = crypto.randomUUID();
  const crossShop = await callTool(tokens.access_token, "request_device_action", { resourceId: "other-resource", action: "power.on", operationId });
  expect(crossShop.isError).toBe(true);
  expect(crossShop.structuredContent.status).toBe(404);
  expect(db.query("SELECT count(*) AS count FROM device_operations").get()).toEqual({ count: 0 });
  expect((await callTool(tokens.access_token, "request_device_action", { resourceId: "other-resource", action: "power.on", operationId })).structuredContent.replayed).toBe(true);
});

test("catalogue, pricing, resource and cashier write tools use their normal API contracts", async () => {
  const { tokens } = await writerTokens();
  async function mutate(name: string, args: Record<string, unknown>) {
    const response = await callTool(tokens.access_token, name, { ...args, operationId: crypto.randomUUID() });
    expect({ name, error: response.isError ? response.content : null }).toEqual({ name, error: null });
    return response.structuredContent.data as Record<string, unknown>;
  }
  const returnedId = (data: Record<string, unknown>, key: string) => (data[key] as { id: string }).id;
  await mutate("save_asset_definition", { assetType: "currency", assetCode: "free", name: "Free" });
  await mutate("save_asset_definition", { assetType: "currency", assetCode: "paid", name: "Paid" });
  await mutate("save_pricing_effect", { effectId: "discount", name: "Free visit", type: "free", scope: "unified", consumable: false });
  await mutate("save_asset_definition", { assetType: "token", assetCode: "ticket", name: "Ticket", pricingEffectId: "discount" });
  expect(db.query("SELECT type FROM pricing_effects WHERE id='discount'").get()).toEqual({ type: "free" });
  for (const action of ["archive", "restore"]) {
    await mutate(`${action}_asset_definition`, { assetType: "token", assetCode: "ticket" });
    await mutate(`${action}_pricing_effect`, { effectId: "discount" });
  }
  const presentId = returnedId(await mutate("create_present", { name: "Gift", grants: [{ assetType: "token", assetCode: "ticket", amount: 1 }] }), "present");
  await mutate("archive_present", { presentId });
  await mutate("restore_present", { presentId });
  const codeId = returnedId(await mutate("create_redemption_code", { code: "MCP-TEST", presentId, maxUseCount: 1 }), "redeemCode");
  await mutate("revoke_redemption_code", { codeId });
  await mutate("create_redemption_code_batch", { prefix: "MCP-", presentId, maxUseCount: 1, count: 2 });
  const businessItemId = returnedId(await mutate("create_business_item", { kind: "service.fee", name: "Service", price: 2, assetType: null, assetCode: null }), "businessItem");
  await mutate("archive_business_item", { businessItemId });
  await mutate("restore_business_item", { businessItemId });
  const pricingConfigId = returnedId(await mutate("create_pricing_config", { kind: "charge.fixed", name: "Admission", enabled: true, provider: { id: "admission", label: "Admission", amount: 2 } }), "pricingConfig");
  await mutate("update_pricing_config", { pricingConfigId, name: "Admission", enabled: true, provider: { id: "admission", label: "Admission", amount: 3 } });
  await mutate("archive_pricing_config", { pricingConfigId });
  await mutate("restore_pricing_config", { pricingConfigId });
  const change = await mutate("save_pricing_change", { effectiveAt: "2099-01-01T00:00:00Z", plans: [] });
  await mutate("save_pricing_change", { changeId: change.id, effectiveAt: "2099-01-02T00:00:00Z", plans: [] });
  await mutate("cancel_pricing_change", { changeId: change.id });
  const next = await mutate("save_pricing_change", { effectiveAt: "2099-01-01T00:00:00Z", plans: [] });
  await mutate("apply_pricing_change", { changeId: next.id });
  const groupId = returnedId(await mutate("create_resource_group", { name: "MCP group" }), "resourceGroup");
  await mutate("update_resource_group", { groupId, name: "Updated MCP group" });
  const resourceId = returnedId(await mutate("create_resource", { name: "MCP desk", kind: "machine", enabled: true, aliases: [], resourceGroupId: groupId, pricingConfigOverrideId: pricingConfigId, capacity: 1 }), "machine");
  await mutate("update_resource", { resourceId, name: "Updated desk", kind: "machine", enabled: true, aliases: [] });
  await mutate("update_shop_settings", { autoRegister: true, botContact: "", cashierEnabled: true, cashierResourceId: resourceId });
  const profileId = returnedId(await mutate("register_cashier_profile", { displayName: "Cashier test", card: { kind: "type-a", uid: "AABBCCDD" } }), "profile");
  await mutate("start_cashier_visit", { playerId: profileId });
  const preview = await callTool(tokens.access_token, "preview_checkout", { playerId: profileId });
  const quote = preview.structuredContent.settlementPreview as { previewedAt: string; total: number; sessionIds: string[] };
  const settled = await mutate("settle_cashier_checkout", { playerId: profileId, method: "cash", previewedAt: quote.previewedAt, expectedTotal: quote.total, sessionIds: quote.sessionIds });
  expect(settled.playerSettlement).toBeDefined();
  const bills = await callTool(tokens.access_token, "list_player_checkouts", { playerId: profileId });
  const checkoutId = (bills.structuredContent.records as Array<{ checkoutId: string }>)[0]!.checkoutId;
  await mutate("set_checkout_archived", { checkoutId, archived: true });
  await mutate("set_player_report_options", { playerId: profileId, privacyMode: true });
  await mutate("set_report_settings", { stayCapHours: 12 });
  const unusedId = returnedId(await mutate("create_resource", { name: "Unused", kind: "machine", enabled: true, aliases: [] }), "machine");
  await mutate("delete_resource", { resourceId: unusedId });
  const unusedGroup = returnedId(await mutate("create_resource_group", { name: "Unused group" }), "resourceGroup");
  await mutate("delete_resource_group", { groupId: unusedGroup });
});

test("a lost MCP result cannot cause a second debit", async () => {
  const { tokens } = await writerTokens();
  db.run("INSERT INTO players (shop_id,id,display_name,status,created_at) VALUES ('a','p','Player','active','2026-01-01')");
  db.run("INSERT INTO asset_definitions (shop_id,type,code,name) VALUES ('a','currency','free','Free balance')");
  const body = { playerId: "p", amount: 5, reason: "Lost result", operationId: crypto.randomUUID() };
  db.run("CREATE TRIGGER reject_mcp_result BEFORE UPDATE ON player_operations WHEN NEW.kind LIKE 'mcp/%' AND NEW.status='completed' BEGIN SELECT RAISE(ABORT,'test lost result'); END");
  expect((await callTool(tokens.access_token, "adjust_wallet", body)).isError).toBe(true);
  db.run("DROP TRIGGER reject_mcp_result");
  expect((await callTool(tokens.access_token, "adjust_wallet", body)).isError).toBe(true);
  expect(db.query("SELECT quantity FROM asset_holdings WHERE shop_id='a' AND player_id='p'").get()).toEqual({ quantity: 500 });
  expect((await callTool(tokens.access_token, "get_operation_status", { operationId: body.operationId })).structuredContent.status).toBe("pending");
});

test("local initialization preserves legacy operation records as uncertain and grants old tokens read-only scope", () => {
  const old = new Database(":memory:");
  try {
    old.run("CREATE TABLE player_operations (id TEXT PRIMARY KEY,shop_id TEXT,user_id TEXT,type TEXT,device_id TEXT,created_at TEXT)");
    old.run("INSERT INTO player_operations VALUES ('operation','shop','user','legacy/action','device','2026-01-01')");
    initializeLocalDatabase(old);
    initializeLocalDatabase(old);
    expect(old.query("SELECT id,kind,status,device_id FROM player_operations").get()).toEqual({ id: "operation", kind: "legacy/action", status: "unknown", device_id: "device" });
  } finally {
    old.close();
  }
});

test("remaining player, asset, refund and settlement mutations preserve normal service behavior", async () => {
  const { tokens } = await writerTokens();
  async function mutate(name: string, args: Record<string, unknown>) {
    const response = await callTool(tokens.access_token, name, { ...args, operationId: crypto.randomUUID() });
    expect({ name, error: response.isError ? response.content : null }).toEqual({ name, error: null });
    return response.structuredContent.data as Record<string, unknown>;
  }
  const created = await mutate("create_player", { displayName: "Remaining operations" });
  const playerId = (created.player as { id: string }).id;
  await mutate("set_player_status", { playerId, status: "disabled" });
  await mutate("set_player_status", { playerId, status: "active" });
  await mutate("bind_player_identity", { playerId, provider: "qq", subject: "12345678" });
  await mutate("unbind_player_identity", { playerId, provider: "qq", subject: "12345678" });
  db.run("INSERT INTO asset_definitions (shop_id,type,code,name) VALUES ('a','currency','free','Free'),('a','currency','paid','Paid'),('a','token','ticket','Ticket')");
  await mutate("grant_player_assets", { playerId, grants: [{ assetType: "token", assetCode: "ticket", amount: 3 }], reason: "Test tickets" });
  await mutate("adjust_player_assets", { playerId, adjustments: [{ assetType: "token", assetCode: "ticket", quantityDelta: -1, reason: "Test ticket use" }] });
  expect(db.query("SELECT quantity FROM asset_holdings WHERE player_id=? AND asset_type='token'").get(playerId)).toEqual({ quantity: 2 });
  await mutate("adjust_wallet", { playerId, amount: 20, reason: "Test balance" });
  db.run("INSERT INTO sessions (shop_id,id,player_id,started_at,status) VALUES ('a','override-session',?,?,'active')", [playerId, new Date().toISOString()]);
  const override = await mutate("override_player_checkout", { playerId, finalTotal: 1.23, reason: "Test override" });
  expect((override.playerSettlement as { total: number }).total).toBe(1.23);
  db.run("INSERT INTO sessions (shop_id,id,player_id,started_at,status) VALUES ('a','recharge-session',?,?,'active')", [playerId, new Date().toISOString()]);
  await mutate("recharge_and_checkout_player", { playerId, amount: 2 });
  expect(db.query("SELECT SUM(quantity) AS paid FROM asset_holdings WHERE player_id=? AND asset_type='currency' AND asset_code='paid'").get(playerId)).toEqual({ paid: 200 });
  db.run("INSERT INTO sessions (shop_id,id,player_id,started_at,status) VALUES ('a','bulk-session',?,?,'active')", [playerId, new Date().toISOString()]);
  await mutate("checkout_all_players", {});
  expect(db.query("SELECT count(*) AS count FROM sessions WHERE status='active'").get()).toEqual({ count: 0 });
  db.run("INSERT INTO sessions (shop_id,id,player_id,started_at,status) VALUES ('a','order-session',?,?,'active')", [playerId, new Date().toISOString()]);
  const item = await mutate("create_business_item", { kind: "service.fee", name: "Test order", price: 1, assetType: null, assetCode: null });
  const businessItemId = (item.businessItem as { id: string }).id;
  const adapter = createD1DatabaseFromSqlite(db);
  const shop = (await readTenantShop(adapter, "a"))!;
  const deps = getOrCreateShopDependencies(adapter, shop);
  const first = await deps.businessItemOrderCommands.purchaseBusinessItem({ playerId, businessItemId, metadata: null });
  const fulfilled = await mutate("fulfill_business_order", { orderId: first.order.id });
  expect((fulfilled.businessItemOrder as { status: string }).status).toBe("fulfilled");
  const second = await deps.businessItemOrderCommands.purchaseBusinessItem({ playerId, businessItemId, metadata: null });
  const cancelled = await mutate("cancel_business_order", { orderId: second.order.id });
  expect((cancelled.businessItemOrder as { status: string }).status).toBe("cancelled");
});
