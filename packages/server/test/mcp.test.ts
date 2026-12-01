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
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { MCP_TOOL_PERMISSION_MAP } from "../src/mcp-permissions.js";
import { purgeExpiredPlatformState } from "../src/tasks/cron-handlers.js";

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
async function authorize(offlineAccess = false, consentOrigin?: string, writeAccess = false, selectedShopIds?: string[]) {
  const registration = await request("/oauth/mcp/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Test", redirect_uris: ["http://localhost:1234/callback"] }) });
  const { client_id } = await registration.json() as { client_id: string };
  const verifier = "v".repeat(43);
  const parameters = { client_id, redirect_uri: "http://localhost:1234/callback", response_type: "code", code_challenge: await sha256(verifier), code_challenge_method: "S256", resource: origin + "/mcp", scope: ["prism:read", ...(writeAccess ? ["prism:write"] : []), ...(offlineAccess ? ["offline_access"] : [])].join(" "), state: "state" };
  const page = await request("/oauth/mcp/authorize?" + new URLSearchParams(parameters), { headers: { cookie: "arcadelink_session=session" } });
  expect(page.status).toBe(200);
  const id = (await page.text()).match(/name="request" value="([^"]+)"/)![1];
  const consentBody = new URLSearchParams({ request: id, decision: "allow" });
  if (selectedShopIds) {
    consentBody.set("shops_submitted", "1");
    for (const shopId of selectedShopIds) consentBody.append("shop", shopId);
  }
  const consentInit: RequestInit = {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: "arcadelink_session=session",
      ...(consentOrigin ? { origin: consentOrigin } : {}),
    },
    body: consentBody,
  };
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
  const initialized = await rpc("/mcp", "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  expect(initialized.status).toBe(200);
  expect((await initialized.json() as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("prism");
  const listed = await rpc("/mcp", "tools/list");
  const catalog = (await listed.json() as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } }).result.tools;
  expect(catalog.map(tool => tool.name)).toContain("list_authorized_shops");
  expect(catalog.map(tool => tool.name)).toContain("list_events");
  expect(catalog.filter(tool => !tool.annotations.readOnlyHint).map(tool => tool.name)).toEqual(["revoke_mcp_authorization"]);
  const players = await rpc("/mcp", "tools/call", { name: "list_players", arguments: { liveOnly: true, limit: 5 } });
  expect((await players.json() as { result: { structuredContent: { players: unknown[] } } }).result.structuredContent.players).toEqual([]);
  const otherShop = await rpc("/mcp", "tools/call", { name: "get_shop_info", arguments: { shopCode: "b" } });
  expect((await otherShop.json() as { result: { isError?: boolean } }).result.isError).toBe(true);
  expect((await rpc("/mcp/a", "tools/list")).status).toBe(404);
  db.run("DELETE FROM shop_members");
  expect((await rpc("/mcp", "tools/list")).status).toBe(403);
  await request("/oauth/mcp/revoke", form({ token: access_token, client_id: grant.client_id }));
  expect((await rpc("/mcp", "tools/list")).status).toBe(401);
});
test("discovery and invalid redirect metadata", async () => {
  expect((await request("/.well-known/oauth-protected-resource/mcp")).status).toBe(200);
  expect((await request("/.well-known/oauth-protected-resource")).status).toBe(200);
  expect((await request("/.well-known/oauth-protected-resource/mcp/a")).status).toBe(404);
  const legacyAuthorize = await request("/oauth/mcp/authorize?" + new URLSearchParams({
    client_id: "c", redirect_uri: "http://localhost:1234/callback", response_type: "code",
    code_challenge: "v".repeat(43), code_challenge_method: "S256", resource: origin + "/mcp/a",
  }));
  expect(legacyAuthorize.status).toBe(400);
  const challenge = await request("/mcp", { method: "POST" });
  expect(challenge.status).toBe(401);
  expect(challenge.headers.get("www-authenticate")).toContain("resource_metadata");
  expect(challenge.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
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
  const preflight = await request("/mcp", {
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
  for (const changed of [{ client_id: "other" }, { redirect_uri: "http://localhost:1234/other" }, { resource: origin + "/other-mcp" }]) {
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
  const changes: Record<string, string>[] = [{ client_id: "other" }, { resource: origin + "/other-mcp" }, { scope: "prism:write" }];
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
  expect(db.query("SELECT revoked_reason FROM mcp_authorizations").get()).toEqual({
    revoked_reason: "refresh_replay",
  });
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
    const process = Bun.spawn(["node", fileURLToPath(new URL("./fixtures/mcp-http-client.mjs", import.meta.url)), `http://127.0.0.1:${server.port}/mcp`], {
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
  const response = await request("/mcp", {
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
    ["list_authorized_shops", {}],
    ["get_shop_info", {}],
    ["list_players", { search: "alice", limit: 1 }],
    ["list_players", { liveOnly: true, limit: 5 }],
    ["get_player", { playerId: "p", includeAssets: true, includeRecentSessions: true }],
    ["get_player_session", { playerId: "p", sessionId: "session-p" }],
    ["get_live_status", { view: "roster" }],
    ["get_live_status", { view: "sessions" }],
    ["preview_player_action", { action: "checkout", playerId: "p" }],
    ["preview_player_action", { action: "session_change", playerId: "p", pricingConfigId: "fixed" }],
    ["list_resources", { view: "resources" }],
    ["list_resources", { view: "groups" }],
    ["list_resources", { view: "occupancy" }],
    ["list_resources", { view: "states" }],
    ["list_resources", { view: "connections" }],
    ["list_resources", { view: "nodes" }],
    ["list_billing_catalog", { kind: "asset_definitions" }],
    ["list_billing_catalog", { kind: "pricing_effects" }],
    ["list_billing_catalog", { kind: "pricing_configs" }],
    ["list_billing_catalog", { kind: "pricing_changes" }],
    ["list_billing_catalog", { kind: "presents" }],
    ["list_billing_catalog", { kind: "redemption_codes" }],
    ["query_checkouts", { checkoutId: "bill" }],
    ["query_checkouts", { playerId: "p" }],
    ["get_reports", { view: "analytics", days: 7 }],
    ["list_events", {}],
    ["list_event_types", {}],
    ["list_mcp_authorizations", {}],
  ];
  const dates = { from: "2026-01-01T00:00:00Z", to: "2027-01-01T00:00:00Z" };
  requests.push(
    ["get_reports", { view: "summary", ...dates }],
    ["get_reports", { view: "players", ...dates }],
    ["get_reports", { view: "settlements", ...dates }],
    ["query_checkouts", dates],
  );
  for (const [name, args] of requests) {
    const response = await callTool(tokens.access_token, name, args);
    expect({ name, error: response.isError ? response.content : null }).toEqual({ name, error: null });
    expect(JSON.stringify(response)).not.toContain("Secret other shop");
    expect(JSON.stringify(response)).not.toContain(tokens.refresh_token);
  }
  const player = await callTool(tokens.access_token, "get_player", { playerId: "p", includeAssets: true });
  expect((player.structuredContent.holdings as Array<{ quantity: number }>)[0]!.quantity).toBe(12.34);
  const bill = await callTool(tokens.access_token, "query_checkouts", { checkoutId: "bill" });
  expect((bill.structuredContent.record as { total: number }).total).toBe(12.34);
  const simulation = await callTool(tokens.access_token, "simulate_billing", { sessions: [{ startedAt: "2026-06-01T00:00:00Z", endedAt: "2026-06-01T01:00:00Z", pricingConfigId: "fixed" }] });
  expect(simulation.isError).not.toBe(true);
  expect(simulation.structuredContent.total).toBe(5);
  const missing = await callTool(tokens.access_token, "get_player", { playerId: "missing" });
  expect(missing.isError).toBe(true);
  const invalidRange = await callTool(tokens.access_token, "get_reports", { view: "analytics", startDate: "2026-01-01" });
  expect(invalidRange.isError).toBe(true);
  expect(db.query("SELECT quantity FROM asset_holdings WHERE id='balance'").get()).toEqual({ quantity: 1234 });
  expect(db.query("SELECT status FROM sessions WHERE id='session-p'").get()).toEqual({ status: "active" });
});

test("unified list_events supports time-range, names, onlyEffects, and omits raw payload while list_event_types exposes catalog", async () => {
  const { tokens } = await offlineTokens();
  db.run("INSERT INTO players (shop_id,id,display_name,status,created_at) VALUES ('a','p1','Alice','active','2026-01-01')");
  db.run(
    "INSERT INTO shop_events (shop_id,id,device_id,capability,kind,name,origin,player_id,payload_json,occurred_at,effects_json) VALUES " +
      "('a','e1',NULL,'shop','signal','gift.redeemed','platform','p1','{\"secret\":\"hidden\",\"presentName\":\"VIP\"}','2026-05-01T10:00:00.000Z','[{\"kind\":\"claim\",\"presentId\":\"pr1\",\"codeId\":\"c1\"}]')," +
      "('a','e2',NULL,'shop','signal','checkout.settled','platform','p1','{\"total\":1500}','2026-05-02T10:00:00.000Z','[{\"kind\":\"bill\",\"checkoutId\":\"chk1\"}]')," +
      "('a','e3','m1','power','signal','power.on','platform','p1','{}','2026-05-03T10:00:00.000Z',NULL)",
  );
  const types = await callTool(tokens.access_token, "list_event_types", { category: "redeem" });
  expect(types.isError).not.toBe(true);
  const redeemNames = (types.structuredContent.events as Array<{ name: string }>).map((e) => e.name);
  expect(redeemNames).toContain("gift.redeemed");
  expect(redeemNames).toContain("gift.purchased");

  const byNames = await callTool(tokens.access_token, "list_events", {
    playerId: "p1",
    names: ["gift.redeemed"],
  });
  expect(byNames.isError).not.toBe(true);
  const byNamesEvents = byNames.structuredContent.events as Array<Record<string, unknown>>;
  expect(byNamesEvents.map((e) => e.id)).toEqual(["e1"]);
  expect(byNamesEvents[0]!.payload).toBeUndefined();
  expect(JSON.stringify(byNames)).not.toContain("hidden");

  const byTime = await callTool(tokens.access_token, "list_events", {
    from: "2026-05-01T12:00:00Z",
    to: "2026-05-02T12:00:00Z",
  });
  expect((byTime.structuredContent.events as Array<{ id: string }>).map((e) => e.id)).toEqual(["e2"]);

  const onlyEffects = await callTool(tokens.access_token, "list_events", {
    onlyEffects: true,
  });
  expect((onlyEffects.structuredContent.events as Array<{ id: string }>).map((e) => e.id)).toEqual(["e2", "e1"]);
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
  expect((await request("/oauth/mcp/authorizations", { headers: { cookie: "arcadelink_session=session" } })).status).toBe(200);
  const current = authorizations.find(a => a.current)!;
  expect((await request(`/oauth/mcp/authorizations/${current.id}`, { method: "DELETE", headers: { cookie: "arcadelink_session=session" } })).status).toBe(200);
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
  const create = { action: "create", displayName: "MCP writer player", operationId: crypto.randomUUID() };
  const created = await callTool(tokens.access_token, "manage_player", create);
  expect(created.isError).not.toBe(true);
  const playerId = (created.structuredContent.data as { player: { id: string } }).player.id;
  const replay = await callTool(tokens.access_token, "manage_player", create);
  expect(replay.structuredContent.replayed).toBe(true);
  expect(db.query("SELECT count(*) AS count FROM players WHERE shop_id='a'").get()).toEqual({ count: 1 });
  db.run("INSERT INTO asset_definitions (shop_id,type,code,name) VALUES ('a','currency','free','Free balance'),('a','currency','paid','Paid balance'),('a','token','ticket','Ticket')");
  const adjustment = { action: "adjust_wallet", playerId, amount: 12.34, reason: "MCP test credit", operationId: crypto.randomUUID() };
  const adjusted = await callTool(tokens.access_token, "adjust_player_balance", adjustment);
  expect(adjusted.isError).not.toBe(true);
  expect((adjusted.structuredContent.data as { balanceAfter: number }).balanceAfter).toBe(12.34);
  expect((await callTool(tokens.access_token, "adjust_player_balance", adjustment)).structuredContent.replayed).toBe(true);
  expect((await callTool(tokens.access_token, "adjust_player_balance", { ...adjustment, amount: 99 })).isError).toBe(true);
  expect(db.query("SELECT quantity FROM asset_holdings WHERE player_id=? AND asset_type='currency'").get(playerId)).toEqual({ quantity: 1234 });
  const status = await callTool(tokens.access_token, "get_operation_status", { operationId: adjustment.operationId });
  expect(status.structuredContent.status).toBe("completed");
  const granted = await callTool(tokens.access_token, "adjust_player_balance", { action: "grant_assets", playerId, grants: [{ assetType: "token", assetCode: "ticket", amount: 2 }], reason: "MCP test tickets", operationId: crypto.randomUUID() });
  expect(granted.isError).not.toBe(true);
  const plan = await callTool(tokens.access_token, "manage_pricing", {
    action: "create_config",
    operationId: crypto.randomUUID(), kind: "time.priority", name: "Hourly", enabled: true,
    provider: { id: "hourly", rules: [{ id: "all", label: "Every hour", priority: 1, timeRange: { start: "00:00", end: "00:00" }, pricing: { unitMinutes: 60, unitPrice: 1, roundGraceMinutes: 0, priceCap: 100 } }] },
  });
  expect(plan.isError).not.toBe(true);
  const pricingConfigId = (plan.structuredContent.data as { pricingConfig: { id: string } }).pricingConfig.id;
  const preview = await callTool(tokens.access_token, "preview_player_action", { action: "session_change", playerId, pricingConfigId });
  const started = await callTool(tokens.access_token, "manage_player_session", { action: "start", playerId, pricingConfigId, expectedRevision: preview.structuredContent.revision, operationId: crypto.randomUUID() });
  expect(started.isError ? started.content : null).toBeNull();
  const sessionId = (started.structuredContent.data as { session: { id: string } }).session.id;
  expect((await callTool(tokens.access_token, "manage_player_session", { action: "stop", playerId, sessionId, operationId: crypto.randomUUID() })).isError).not.toBe(true);
  const checkout = { mode: "normal", playerId, operationId: crypto.randomUUID() };
  expect((await callTool(tokens.access_token, "checkout_player", checkout)).isError).not.toBe(true);
  expect((await callTool(tokens.access_token, "checkout_player", checkout)).structuredContent.replayed).toBe(true);
  expect(db.query("SELECT count(*) AS count FROM player_checkouts WHERE player_id=?").get(playerId)).toEqual({ count: 1 });
  expect(db.query("SELECT count(*) AS count FROM shop_events WHERE shop_id='a' AND name='checkout.settled'").get()).toEqual({ count: 1 });
});

test("read-only scope and current staff permissions cannot be bypassed by write tools or refresh", async () => {
  const reader = await offlineTokens();
  expect((await callTool(reader.tokens.access_token, "manage_player", { action: "create", displayName: "Forbidden", operationId: crypto.randomUUID() })).isError).toBe(true);
  const writer = await writerTokens();
  expect((await callTool(writer.tokens.access_token, "manage_player", { action: "create", displayName: "Allowed", operationId: crypto.randomUUID() })).isError).not.toBe(true);
  const refreshed = await request("/oauth/mcp/token", form({ grant_type: "refresh_token", client_id: writer.grant.client_id, refresh_token: writer.tokens.refresh_token }));
  expect(refreshed.status).toBe(200);
  const next = await refreshed.json() as Tokens;
  expect(next.scope).toContain("prism:write");
  db.run("UPDATE shop_members SET role='staff', permissions_json='[\"players.read\",\"reports.read\",\"resources.read\",\"pricing.read\",\"assets.read\",\"sessions.read\",\"orders.read\",\"audit.read\"]' WHERE shop_id='a'");
  db.run("UPDATE staff_users SET role='viewer' WHERE shop_id='a'");
  expect((await callTool(next.access_token, "manage_player", { action: "create", displayName: "Forbidden again", operationId: crypto.randomUUID() })).isError).toBe(true);
  expect((await request("/oauth/mcp/token", form({ grant_type: "refresh_token", client_id: writer.grant.client_id, refresh_token: next.refresh_token }))).status).toBe(403);
  expect(db.query("SELECT count(*) AS count FROM players").get()).toEqual({ count: 1 });
});

test("MCP writes respect owner-only actions and resource tenant boundaries", async () => {
  const { tokens } = await writerTokens();
  await callTool(tokens.access_token, "manage_player", { action: "create", displayName: "Bootstrap", operationId: crypto.randomUUID() });
  db.run("UPDATE shop_members SET role='staff', permissions_json='[\"players.read\",\"players.manage\",\"resources.read\",\"resources.operate\",\"resources.manage\"]' WHERE shop_id='a'");
  db.run("UPDATE staff_users SET role='manager' WHERE shop_id='a'");
  const denied = await callTool(tokens.access_token, "update_shop_settings", { target: "report", stayCapHours: 12, operationId: crypto.randomUUID() });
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
  await mutate("manage_asset_definition", { action: "save", assetType: "currency", assetCode: "free", name: "Free" });
  await mutate("manage_asset_definition", { action: "save", assetType: "currency", assetCode: "paid", name: "Paid" });
  await mutate("manage_pricing_effect", { action: "save", effectId: "discount", name: "Free visit", type: "free", scope: "unified", consumable: false });
  await mutate("manage_asset_definition", { action: "save", assetType: "token", assetCode: "ticket", name: "Ticket", pricingEffectId: "discount" });
  expect(db.query("SELECT type FROM pricing_effects WHERE id='discount'").get()).toEqual({ type: "free" });
  for (const action of ["archive", "restore"]) {
    await mutate("manage_asset_definition", { action, assetType: "token", assetCode: "ticket" });
    await mutate("manage_pricing_effect", { action, effectId: "discount" });
  }
  const presentId = returnedId(await mutate("manage_presents", { action: "create_present", name: "Gift", grants: [{ assetType: "token", assetCode: "ticket", amount: 1 }] }), "present");
  await mutate("manage_presents", { action: "archive_present", presentId });
  await mutate("manage_presents", { action: "restore_present", presentId });
  const codeId = returnedId(await mutate("manage_presents", { action: "create_code", code: "MCP-TEST", presentId, maxUseCount: 1 }), "redeemCode");
  await mutate("manage_presents", { action: "revoke_code", codeId });
  await mutate("manage_presents", { action: "create_code_batch", prefix: "MCP-", presentId, maxUseCount: 1, count: 2 });
  const pricingConfigId = returnedId(await mutate("manage_pricing", { action: "create_config", kind: "charge.fixed", name: "Admission", enabled: true, provider: { id: "admission", label: "Admission", amount: 2 } }), "pricingConfig");
  await mutate("manage_pricing", { action: "update_config", pricingConfigId, name: "Admission", enabled: true, provider: { id: "admission", label: "Admission", amount: 3 } });
  await mutate("manage_pricing", { action: "archive_config", pricingConfigId });
  await mutate("manage_pricing", { action: "restore_config", pricingConfigId });
  const change = await mutate("manage_pricing", { action: "save_change", effectiveAt: "2099-01-01T00:00:00Z", plans: [] });
  await mutate("manage_pricing", { action: "save_change", changeId: change.id, effectiveAt: "2099-01-02T00:00:00Z", plans: [] });
  await mutate("manage_pricing", { action: "cancel_change", changeId: change.id });
  const next = await mutate("manage_pricing", { action: "save_change", effectiveAt: "2099-01-01T00:00:00Z", plans: [] });
  await mutate("manage_pricing", { action: "apply_change", changeId: next.id });
  const groupId = returnedId(await mutate("manage_resource", { target: "group", action: "create", name: "MCP group" }), "resourceGroup");
  await mutate("manage_resource", { target: "group", action: "update", groupId, name: "Updated MCP group" });
  const resourceId = returnedId(await mutate("manage_resource", { target: "resource", action: "create", name: "MCP desk", kind: "machine", enabled: true, aliases: [], resourceGroupId: groupId, pricingConfigOverrideId: pricingConfigId, capacity: 1 }), "machine");
  await mutate("manage_resource", { target: "resource", action: "update", resourceId, name: "Updated desk", kind: "machine", enabled: true, aliases: [] });
  await mutate("update_shop_settings", { target: "shop", autoRegister: true, botContact: "", cashierEnabled: true, cashierResourceId: resourceId });
  const profileId = returnedId(await mutate("manage_cashier", { action: "register", displayName: "Cashier test", card: { kind: "type-a", uid: "AABBCCDD" } }), "profile");
  await mutate("manage_cashier", { action: "start_visit", playerId: profileId });
  const preview = await callTool(tokens.access_token, "preview_player_action", { action: "checkout", playerId: profileId });
  const quote = preview.structuredContent.settlementPreview as { previewedAt: string; total: number; sessionIds: string[] };
  const settled = await mutate("manage_cashier", { action: "settle_checkout", playerId: profileId, method: "cash", previewedAt: quote.previewedAt, expectedTotal: quote.total, sessionIds: quote.sessionIds });
  expect(settled.playerSettlement).toBeDefined();
  const bills = await callTool(tokens.access_token, "query_checkouts", { playerId: profileId });
  const checkoutId = (bills.structuredContent.records as Array<{ checkoutId: string }>)[0]!.checkoutId;
  await mutate("set_checkout_archived", { checkoutId, archived: true });
  await mutate("manage_player", { action: "set_report_options", playerId: profileId, privacyMode: true });
  await mutate("update_shop_settings", { target: "report", stayCapHours: 12 });
  const unusedId = returnedId(await mutate("manage_resource", { target: "resource", action: "create", name: "Unused", kind: "machine", enabled: true, aliases: [] }), "machine");
  await mutate("manage_resource", { target: "resource", action: "delete", resourceId: unusedId });
  const unusedGroup = returnedId(await mutate("manage_resource", { target: "group", action: "create", name: "Unused group" }), "resourceGroup");
  await mutate("manage_resource", { target: "group", action: "delete", groupId: unusedGroup });
});

test("a lost MCP result cannot cause a second debit", async () => {
  const { tokens } = await writerTokens();
  db.run("INSERT INTO players (shop_id,id,display_name,status,created_at) VALUES ('a','p','Player','active','2026-01-01')");
  db.run("INSERT INTO asset_definitions (shop_id,type,code,name) VALUES ('a','currency','free','Free balance')");
  const body = { action: "adjust_wallet", playerId: "p", amount: 5, reason: "Lost result", operationId: crypto.randomUUID() };
  db.run("CREATE TRIGGER reject_mcp_result BEFORE UPDATE ON player_operations WHEN NEW.kind LIKE 'mcp/%' AND NEW.status='completed' BEGIN SELECT RAISE(ABORT,'test lost result'); END");
  expect((await callTool(tokens.access_token, "adjust_player_balance", body)).isError).toBe(true);
  db.run("DROP TRIGGER reject_mcp_result");
  expect((await callTool(tokens.access_token, "adjust_player_balance", body)).isError).toBe(true);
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
  const created = await mutate("manage_player", { action: "create", displayName: "Remaining operations" });
  const playerId = (created.player as { id: string }).id;
  await mutate("manage_player", { action: "set_status", playerId, status: "disabled" });
  await mutate("manage_player", { action: "set_status", playerId, status: "active" });
  await mutate("manage_player_identity", { action: "bind", playerId, provider: "qq", subject: "12345678" });
  await mutate("manage_player_identity", { action: "unbind", playerId, provider: "qq", subject: "12345678" });
  db.run("INSERT INTO asset_definitions (shop_id,type,code,name) VALUES ('a','currency','free','Free'),('a','currency','paid','Paid'),('a','token','ticket','Ticket')");
  await mutate("adjust_player_balance", { action: "grant_assets", playerId, grants: [{ assetType: "token", assetCode: "ticket", amount: 3 }], reason: "Test tickets" });
  await mutate("adjust_player_balance", { action: "adjust_assets", playerId, adjustments: [{ assetType: "token", assetCode: "ticket", quantityDelta: -1, reason: "Test ticket use" }] });
  expect(db.query("SELECT quantity FROM asset_holdings WHERE player_id=? AND asset_type='token'").get(playerId)).toEqual({ quantity: 2 });
  await mutate("adjust_player_balance", { action: "adjust_wallet", playerId, amount: 20, reason: "Test balance" });
  db.run("INSERT INTO sessions (shop_id,id,player_id,started_at,status) VALUES ('a','override-session',?,?,'active')", [playerId, new Date().toISOString()]);
  const override = await mutate("checkout_player", { mode: "override", playerId, finalTotal: 1.23, reason: "Test override" });
  expect((override.playerSettlement as { total: number }).total).toBe(1.23);
  db.run("INSERT INTO sessions (shop_id,id,player_id,started_at,status) VALUES ('a','recharge-session',?,?,'active')", [playerId, new Date().toISOString()]);
  await mutate("checkout_player", { mode: "recharge", playerId, amount: 2 });
  expect(db.query("SELECT SUM(quantity) AS paid FROM asset_holdings WHERE player_id=? AND asset_type='currency' AND asset_code='paid'").get(playerId)).toEqual({ paid: 200 });
  db.run("INSERT INTO sessions (shop_id,id,player_id,started_at,status) VALUES ('a','bulk-session',?,?,'active')", [playerId, new Date().toISOString()]);
  await mutate("checkout_player", { mode: "all" });
  expect(db.query("SELECT count(*) AS count FROM sessions WHERE status='active'").get()).toEqual({ count: 0 });
});

test("permission catalog maps every single MCP tool cleanly (31 tools total)", async () => {
  const { tokens } = await writerTokens();
  const listed = await request("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokens.access_token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  expect(listed.status).toBe(200);
  const tools = (
    (await listed.json()) as { result: { tools: Array<{ name: string }> } }
  ).result.tools.map((t) => t.name);
  expect(tools.length).toBe(31);
  expect(tools.slice().sort()).toEqual(Object.keys(MCP_TOOL_PERMISSION_MAP).sort());
});

test("upgraded consent UI supports bilingual CSP rendering, granular selection, and viewer fallback", async () => {
  const reg = await request("/oauth/mcp/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Granular Client",
      redirect_uris: ["http://localhost:4321/cb"],
    }),
  });
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = "g".repeat(43);
  const query = new URLSearchParams({
    client_id,
    redirect_uri: "http://localhost:4321/cb",
    response_type: "code",
    code_challenge: await sha256(verifier),
    code_challenge_method: "S256",
    resource: `${origin}/mcp`,
    scope: "prism:read prism:write offline_access",
    state: "s1",
  });

  // Bilingual consent HTML + CSP nonce + no form-action self restriction
  const enPage = await request(`/oauth/mcp/authorize?${query}`, {
    headers: { cookie: "arcadelink_session=session", "accept-language": "en-US,en;q=0.9" },
  });
  expect(enPage.status).toBe(200);
  const csp = enPage.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("script-src 'nonce-");
  expect(csp).not.toContain("form-action");
  const enHtml = await enPage.text();
  expect(enHtml).not.toContain("?checked");
  expect(enHtml).not.toContain("?disabled");
  expect(enHtml).toMatch(/value="read:players"[^>]*\bchecked\b/);
  expect(enHtml).toMatch(/value="write:devices"[^>]*\bchecked\b/);
  expect(enHtml).toContain('name="shop"');
  expect(enHtml).toContain("Authorize “Granular Client”");
  expect(enHtml).toContain("Authorized shops");
  expect(enHtml).toContain("Read permissions");
  expect(enHtml).toContain("Write &amp; control permissions");
  expect(enHtml).toContain('name="shops_submitted" value="1"');
  expect(enHtml).toContain('name="permissions_submitted" value="1"');
  const reqId = enHtml.match(/name="request" value="([^"]+)"/)![1]!;

  // Browser HTML error on invalid client vs JSON error for API clients
  const htmlErr = await request("/oauth/mcp/authorize?client_id=missing", {
    headers: { accept: "text/html" },
  });
  expect(htmlErr.status).toBe(400);
  expect(htmlErr.headers.get("content-type")).toContain("text/html");
  expect(await htmlErr.text()).toContain("invalid_request");

  const jsonErr = await request("/oauth/mcp/authorize?client_id=missing");
  expect(jsonErr.status).toBe(400);
  expect(jsonErr.headers.get("content-type")).toContain("application/json");

  // Empty shop selection and empty permission allow attempts fail cleanly without consuming the grant
  const noShopAllow = new URLSearchParams({
    request: reqId,
    decision: "allow",
    shops_submitted: "1",
    permissions_submitted: "1",
  });
  noShopAllow.append("perm", "read:players");
  expect(
    (
      await request("/oauth/mcp/consent", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: "arcadelink_session=session",
        },
        body: noShopAllow,
      })
    ).status,
  ).toBe(400);

  const emptyAllow = new URLSearchParams({
    request: reqId,
    decision: "allow",
    shops_submitted: "1",
    permissions_submitted: "1",
  });
  emptyAllow.append("shop", "a");
  expect(
    (
      await request("/oauth/mcp/consent", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: "arcadelink_session=session",
        },
        body: emptyAllow,
      })
    ).status,
  ).toBe(400);

  // Submit subset of permissions (read:players + write:players, no offline_access, no write:devices)
  const subset = new URLSearchParams({
    request: reqId,
    decision: "allow",
    shops_submitted: "1",
    permissions_submitted: "1",
  });
  subset.append("shop", "a");
  subset.append("perm", "read:players");
  subset.append("perm", "write:players");
  const consentRes = await request("/oauth/mcp/consent", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: "arcadelink_session=session",
    },
    body: subset,
  });
  expect(consentRes.status).toBe(302);
  const code = new URL(consentRes.headers.get("location")!).searchParams.get("code")!;

  const tokenRes = await request(
    "/oauth/mcp/token",
    form({
      grant_type: "authorization_code",
      client_id,
      code,
      redirect_uri: "http://localhost:4321/cb",
      resource: `${origin}/mcp`,
      code_verifier: verifier,
    }),
  );
  expect(tokenRes.status).toBe(200);
  const issued = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
    scope: string;
  };
  expect(issued.refresh_token).toBeUndefined();
  expect(issued.scope).toBe("prism:read prism:write");

  const toolsRes = await request("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${issued.access_token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const toolNames = (
    (await toolsRes.json()) as { result: { tools: Array<{ name: string }> } }
  ).result.tools.map((t) => t.name);
  expect(toolNames).toContain("list_authorized_shops");
  expect(toolNames).toContain("list_players");
  expect(toolNames).toContain("manage_player");
  expect(toolNames).toContain("get_operation_status");
  expect(toolNames).not.toContain("request_device_action");
  expect(toolNames).not.toContain("get_reports");
  expect(toolNames.length).toBe(10);

  // Calling an unselected tool fails
  const forbiddenTool = await callTool(issued.access_token, "get_reports", {
    view: "summary",
    from: "2026-01-01T00:00:00Z",
    to: "2026-01-02T00:00:00Z",
  });
  expect(forbiddenTool.isError).toBe(true);

  // Viewer role sees write permissions disabled and receives read-only access
  db.run("INSERT INTO users (id) VALUES ('viewer-user')");
  db.run("INSERT INTO shop_members (id,shop_id,user_id,role,permissions_json) VALUES ('m-viewer','a','viewer-user','staff','[\"sessions.read\",\"players.read\",\"orders.read\",\"resources.read\",\"pricing.read\",\"assets.read\",\"reports.read\",\"audit.read\"]')");
  db.run(
    "INSERT INTO staff_users (shop_id,id,username,display_name,password_hash,password_salt,role,status,created_at,updated_at) VALUES ('a','s-viewer','viewer','Viewer','h','s','viewer','active','2026-01-01','2026-01-01')",
  );
  db.run("INSERT INTO shop_staff_accounts (shop_id,user_id,staff_id) VALUES ('a','viewer-user','s-viewer')");
  db.run(
    "INSERT INTO auth_sessions (id,user_id,token_hash,expires_at) VALUES ('viewer-sess','viewer-user',?,'2099-01-01')",
    [await sha256("viewer-sess")],
  );
  const viewerPage = await request(`/oauth/mcp/authorize?${query}`, {
    headers: { cookie: "arcadelink_session=viewer-sess" },
  });
  expect(viewerPage.status).toBe(200);
  const viewerHtml = await viewerPage.text();
  expect(viewerHtml).toContain("只读成员");
  expect(viewerHtml).toContain('value="write:devices"');
  expect(viewerHtml).toMatch(/value="write:devices"[^>]*\bdisabled\b/);
  expect(viewerHtml).not.toMatch(/value="write:devices"[^>]*\bchecked\b/);
  const viewerReq = viewerHtml.match(/name="request" value="([^"]+)"/)![1]!;
  const viewerApprove = new URLSearchParams({
    request: viewerReq,
    decision: "allow",
    shops_submitted: "1",
    permissions_submitted: "1",
    offline_access: "1",
  });
  viewerApprove.append("shop", "a");
  viewerApprove.append("perm", "read:resources");
  viewerApprove.append("perm", "write:players"); // viewer tries submitting write: silently filtered out
  const viewerConsent = await request("/oauth/mcp/consent", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: "arcadelink_session=viewer-sess",
    },
    body: viewerApprove,
  });
  expect(viewerConsent.status).toBe(302);
  const viewerCode = new URL(viewerConsent.headers.get("location")!).searchParams.get("code")!;
  const viewerToken = (await (
    await request(
      "/oauth/mcp/token",
      form({
        grant_type: "authorization_code",
        client_id,
        code: viewerCode,
        redirect_uri: "http://localhost:4321/cb",
        resource: `${origin}/mcp`,
        code_verifier: verifier,
      }),
    )
  ).json()) as { scope: string };
  expect(viewerToken.scope).toBe("prism:read offline_access");
});

test("multi-shop OAuth consent selects subsets and enforces per-shop roles and shopCode requirement", async () => {
  db.run("INSERT INTO shops (id,public_id,name,latitude,longitude,created_by) VALUES ('c','c','Shop c (viewer)',0,0,'owner'),('d','d','Forbidden Shop d',0,0,'stranger-owner')");
  db.run("INSERT INTO shop_members (id,shop_id,user_id,role,permissions_json) VALUES ('member-b','b','owner','owner','[]'),('member-c','c','owner','staff','[\"sessions.read\",\"players.read\",\"orders.read\",\"resources.read\",\"pricing.read\",\"assets.read\",\"reports.read\",\"audit.read\"]')");
  db.run("INSERT INTO staff_users (shop_id,id,username,display_name,password_hash,password_salt,role,status,created_at,updated_at) VALUES ('c','sc-viewer','viewer','Viewer','h','s','viewer','active','2026-01-01','2026-01-01')");
  db.run("INSERT INTO shop_staff_accounts (shop_id,user_id,staff_id) VALUES ('c','owner','sc-viewer')");

  const reg = await request("/oauth/mcp/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Multi-Shop Client", redirect_uris: ["http://localhost:7777/cb"] }),
  });
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = "m".repeat(43);
  const authPage = await request(
    "/oauth/mcp/authorize?" +
      new URLSearchParams({
        client_id,
        redirect_uri: "http://localhost:7777/cb",
        response_type: "code",
        code_challenge: await sha256(verifier),
        code_challenge_method: "S256",
        resource: `${origin}/mcp`,
        scope: "prism:read prism:write offline_access",
        state: "multi",
      }),
    { headers: { cookie: "arcadelink_session=session" } },
  );
  expect(authPage.status).toBe(200);
  const html = await authPage.text();
  expect(html).toContain("Shop a");
  expect(html).toContain("Shop b");
  expect(html).toContain("Shop c (viewer)");
  expect(html).not.toContain("Forbidden Shop d");
  const reqId = html.match(/name="request" value="([^"]+)"/)![1]!;

  // Submitting an inaccessible shop d is rejected cleanly
  const badShop = new URLSearchParams({ request: reqId, decision: "allow", shops_submitted: "1" });
  badShop.append("shop", "d");
  expect(
    (
      await request("/oauth/mcp/consent", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: "arcadelink_session=session" },
        body: badShop,
      })
    ).status,
  ).toBe(403);

  // Select shops a (owner) and c (viewer), leaving b unchecked
  const allowAC = new URLSearchParams({ request: reqId, decision: "allow", shops_submitted: "1" });
  allowAC.append("shop", "a");
  allowAC.append("shop", "c");
  const consentRes = await request("/oauth/mcp/consent", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: "arcadelink_session=session" },
    body: allowAC,
  });
  expect(consentRes.status).toBe(302);
  const code = new URL(consentRes.headers.get("location")!).searchParams.get("code")!;
  const tokens = (await (
    await request(
      "/oauth/mcp/token",
      form({
        grant_type: "authorization_code",
        client_id,
        code,
        redirect_uri: "http://localhost:7777/cb",
        resource: `${origin}/mcp`,
        code_verifier: verifier,
      }),
    )
  ).json()) as Tokens;

  const shopsList = await callTool(tokens.access_token, "list_authorized_shops");
  expect(shopsList.isError).not.toBe(true);
  expect(shopsList.structuredContent.defaultShopCode).toBeNull();
  expect(shopsList.structuredContent.shopCodeRequired).toBe(true);
  const authorized = shopsList.structuredContent.shops as Array<{ shopCode: string; staffRole: string; canWrite: boolean }>;
  expect(authorized.map((s) => `${s.shopCode}:${s.staffRole}:${s.canWrite}`).sort()).toEqual([
    "a:owner:true",
    "c:viewer:false",
  ]);

  // Omitting shopCode with multiple shops fails cleanly
  const missingCode = await callTool(tokens.access_token, "get_shop_info");
  expect(missingCode.isError).toBe(true);
  expect(missingCode.content[0]!.text).toContain("SHOP_CODE_REQUIRED");

  // Unselected shop b is rejected
  const unselectedShop = await callTool(tokens.access_token, "get_shop_info", { shopCode: "b" });
  expect(unselectedShop.isError).toBe(true);
  expect(unselectedShop.content[0]!.text).toContain("SHOP_NOT_AUTHORIZED");

  // Explicit shopCode resolves each authorized shop independently
  expect(((await callTool(tokens.access_token, "get_shop_info", { shopCode: "a" })).structuredContent as { id: string }).id).toBe("a");
  expect(((await callTool(tokens.access_token, "get_shop_info", { shopCode: "c" })).structuredContent as { id: string }).id).toBe("c");

  // Mixed-role write safety: write on owner shop a succeeds, write on viewer shop c is blocked
  const writeA = await callTool(tokens.access_token, "manage_player", {
    shopCode: "a",
    action: "create",
    displayName: "Shop A Player",
    operationId: crypto.randomUUID(),
  });
  expect(writeA.isError).not.toBe(true);
  const writeC = await callTool(tokens.access_token, "manage_player", {
    shopCode: "c",
    action: "create",
    displayName: "Blocked Viewer Write",
    operationId: crypto.randomUUID(),
  });
  expect(writeC.isError).toBe(true);
  expect(db.query("SELECT count(*) AS count FROM players WHERE shop_id='a'").get()).toEqual({ count: 1 });
  expect(db.query("SELECT count(*) AS count FROM players WHERE shop_id='c'").get()).toEqual({ count: 0 });
});

test("user account OAuth session management supports cross-shop listing, live shop/permission edits, and revocation", async () => {
  // Make owner also owner of shop 'b'
  db.run("INSERT INTO shop_members (id,shop_id,user_id,role) VALUES ('member-b','b','owner','owner')");
  db.run("INSERT INTO users (id) VALUES ('stranger')");
  db.run("INSERT INTO auth_sessions (id,user_id,token_hash,expires_at) VALUES ('stranger-sess','stranger',?,'2099-01-01')", [
    await sha256("stranger-sess"),
  ]);

  // Create write+offline session authorized only on shop a, and read-only session authorized only on shop b
  const grantA = await authorize(true, undefined, true, ["a"]);
  const sessionA = {
    grant: grantA,
    tokens: (await (await request("/oauth/mcp/token", form(grantA))).json()) as Tokens,
  };
  const regB = await request("/oauth/mcp/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Shop B Reader", redirect_uris: ["http://localhost:5555/cb"] }),
  });
  const { client_id: clientB } = (await regB.json()) as { client_id: string };
  const verifierB = "b".repeat(43);
  const pageB = await request(
    "/oauth/mcp/authorize?" +
      new URLSearchParams({
        client_id: clientB,
        redirect_uri: "http://localhost:5555/cb",
        response_type: "code",
        code_challenge: await sha256(verifierB),
        code_challenge_method: "S256",
        resource: `${origin}/mcp`,
        scope: "prism:read offline_access",
      }),
    { headers: { cookie: "arcadelink_session=session", "user-agent": "PrismTestAgent/1.0" } },
  );
  const reqB = (await pageB.text()).match(/name="request" value="([^"]+)"/)![1]!;
  const allowB = new URLSearchParams({ request: reqB, decision: "allow", shops_submitted: "1" });
  allowB.append("shop", "b");
  const consentB = await request("/oauth/mcp/consent", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: "arcadelink_session=session" },
    body: allowB,
  });
  const codeB = new URL(consentB.headers.get("location")!).searchParams.get("code")!;
  const tokB = (await (
    await request(
      "/oauth/mcp/token",
      form({
        grant_type: "authorization_code",
        client_id: clientB,
        code: codeB,
        redirect_uri: "http://localhost:5555/cb",
        resource: `${origin}/mcp`,
        code_verifier: verifierB,
      }),
    )
  ).json()) as Tokens;

  // Trigger an MCP call on shop A to record lastUsedAt, and refresh shop B to record lastRefreshedAt
  await callTool(sessionA.tokens.access_token, "get_shop_info");
  await request(
    "/oauth/mcp/token",
    form({ grant_type: "refresh_token", client_id: clientB, refresh_token: tokB.refresh_token }),
  );

  const listRes = await request("/api/v1/account/oauth-authorizations", {
    headers: { cookie: "arcadelink_session=session" },
  });
  expect(listRes.status).toBe(200);
  const listPayload = (await listRes.json()) as {
    data: {
      authorizations: Array<{
        id: string;
        shopIds: string[];
        shops: Array<{ id: string; publicId: string; staffRole: string | null }>;
        status: string;
        permissions: string[];
        lastUsedAt: string | null;
        lastRefreshedAt: string | null;
        userAgent: string | null;
        offlineAccessEnabled: boolean;
        revokedReason: string | null;
      }>;
      permissionsCatalog: unknown[];
      availableShops: Array<{ id: string; publicId: string }>;
    };
  };
  expect(listPayload.data.permissionsCatalog.length).toBe(10);
  expect(listPayload.data.availableShops.map((s) => s.id).sort()).toEqual(["a", "b"]);
  expect(listPayload.data.authorizations.length).toBe(2);
  const authA = listPayload.data.authorizations.find((a) => a.shopIds.includes("a"))!;
  const authB = listPayload.data.authorizations.find((a) => a.shopIds.includes("b"))!;
  expect(authA.lastUsedAt).not.toBeNull();
  expect(authB.lastRefreshedAt).not.toBeNull();
  expect(authB.userAgent).toBe("PrismTestAgent/1.0");

  // Live shop edit via PATCH: expand authA to [a, b], verify shopCode requirement & B access, then narrow back to [a]
  const addShopB = await request(`/api/v1/account/oauth-authorizations/${authA.id}`, {
    method: "PATCH",
    headers: { cookie: "arcadelink_session=session", "content-type": "application/json" },
    body: JSON.stringify({ permissions: authA.permissions, shopIds: ["a", "b"] }),
  });
  expect(addShopB.status).toBe(200);
  expect((await callTool(sessionA.tokens.access_token, "get_shop_info")).isError).toBe(true);
  expect(((await callTool(sessionA.tokens.access_token, "get_shop_info", { shopCode: "b" })).structuredContent as { id: string }).id).toBe("b");
  expect(
    (
      await request(`/api/v1/account/oauth-authorizations/${authA.id}`, {
        method: "PATCH",
        headers: { cookie: "arcadelink_session=session", "content-type": "application/json" },
        body: JSON.stringify({ permissions: authA.permissions, shopIds: [] }),
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await request(`/api/v1/account/oauth-authorizations/${authA.id}`, {
        method: "PATCH",
        headers: { cookie: "arcadelink_session=session", "content-type": "application/json" },
        body: JSON.stringify({ permissions: authA.permissions, shopIds: ["missing-shop"] }),
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await request(`/api/v1/account/oauth-authorizations/${authA.id}`, {
        method: "PATCH",
        headers: { cookie: "arcadelink_session=session", "content-type": "application/json" },
        body: JSON.stringify({ permissions: authA.permissions, shopIds: ["a"] }),
      })
    ).status,
  ).toBe(200);

  // Stranger cannot see or mutate owner's authorizations
  const strangerList = await request("/api/v1/account/oauth-authorizations", {
    headers: { cookie: "arcadelink_session=stranger-sess" },
  });
  expect(((await strangerList.json()) as { data: { authorizations: unknown[] } }).data.authorizations).toEqual([]);
  expect(
    (
      await request(`/api/v1/account/oauth-authorizations/${authA.id}`, {
        method: "PATCH",
        headers: { cookie: "arcadelink_session=stranger-sess", "content-type": "application/json" },
        body: JSON.stringify({ permissions: ["read:players"] }),
      })
    ).status,
  ).toBe(404);

  // Escalating read-only grant B with write permission is rejected
  const escalate = await request(`/api/v1/account/oauth-authorizations/${authB.id}`, {
    method: "PATCH",
    headers: { cookie: "arcadelink_session=session", "content-type": "application/json" },
    body: JSON.stringify({ permissions: ["read:players", "write:players"] }),
  });
  expect(escalate.status).toBe(400);

  // Empty permissions rejected
  expect(
    (
      await request(`/api/v1/account/oauth-authorizations/${authA.id}`, {
        method: "PATCH",
        headers: { cookie: "arcadelink_session=session", "content-type": "application/json" },
        body: JSON.stringify({ permissions: [] }),
      })
    ).status,
  ).toBe(400);

  // Narrow authA to read:players + write:players -> immediate enforcement on existing token!
  const patchWrite = await request(`/api/v1/account/oauth-authorizations/${authA.id}`, {
    method: "PATCH",
    headers: { cookie: "arcadelink_session=session", "content-type": "application/json" },
    body: JSON.stringify({ permissions: ["read:players", "write:players"] }),
  });
  expect(patchWrite.status).toBe(200);
  const toolsAfterPatch = await request("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${sessionA.tokens.access_token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const narrowedNames = (
    (await toolsAfterPatch.json()) as { result: { tools: Array<{ name: string }> } }
  ).result.tools.map((t) => t.name);
  expect(narrowedNames).not.toContain("request_device_action");
  expect(narrowedNames).toContain("manage_player");

  // Downgrade authA to read-only and turn off offlineAccess
  const patchReadOnly = await request(`/api/v1/account/oauth-authorizations/${authA.id}`, {
    method: "PATCH",
    headers: { cookie: "arcadelink_session=session", "content-type": "application/json" },
    body: JSON.stringify({ permissions: ["read:players"], offlineAccess: false }),
  });
  expect(patchReadOnly.status).toBe(200);
  const updatedA = ((await patchReadOnly.json()) as { data: { authorization: { scope: string; offlineAccessEnabled: boolean } } }).data.authorization;
  expect(updatedA.scope).toBe("prism:read");
  expect(updatedA.offlineAccessEnabled).toBe(false);

  // Existing access token still works for read:players, fails on manage_player, and refresh token was deleted
  expect((await callTool(sessionA.tokens.access_token, "list_players", { liveOnly: true })).isError).not.toBe(true);
  expect((await callTool(sessionA.tokens.access_token, "manage_player", { action: "create", displayName: "Blocked", operationId: crypto.randomUUID() })).isError).toBe(true);
  expect(
    (
      await request(
        "/oauth/mcp/token",
        form({ grant_type: "refresh_token", client_id: sessionA.grant.client_id, refresh_token: sessionA.tokens.refresh_token }),
      )
    ).status,
  ).toBe(400);

  // Re-enabling offlineAccess on a session without it is rejected
  expect(
    (
      await request(`/api/v1/account/oauth-authorizations/${authA.id}`, {
        method: "PATCH",
        headers: { cookie: "arcadelink_session=session", "content-type": "application/json" },
        body: JSON.stringify({ permissions: ["read:players"], offlineAccess: true }),
      })
    ).status,
  ).toBe(400);

  // Downgrading staff role to viewer blocks granting write permissions via PATCH
  db.run("UPDATE shop_members SET role='staff', permissions_json='[\"players.read\",\"reports.read\",\"resources.read\",\"pricing.read\",\"assets.read\",\"sessions.read\",\"orders.read\",\"audit.read\"]' WHERE shop_id='a'");
  db.run("UPDATE staff_users SET role='viewer' WHERE shop_id='a'");
  expect(
    (
      await request(`/api/v1/account/oauth-authorizations/${authA.id}`, {
        method: "PATCH",
        headers: { cookie: "arcadelink_session=session", "content-type": "application/json" },
        body: JSON.stringify({ permissions: ["read:players", "write:players"] }),
      })
    ).status,
  ).toBe(403);

  // Revoke authA via account API (even after shop_members removal)
  db.run("DELETE FROM shop_members WHERE shop_id='a'");
  const delA = await request(`/api/v1/account/oauth-authorizations/${authA.id}`, {
    method: "DELETE",
    headers: { cookie: "arcadelink_session=session" },
  });
  expect(delA.status).toBe(200);
  expect(
    (
      await request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${sessionA.tokens.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      })
    ).status,
  ).toBe(401);

  // History clear deletes revoked authA while keeping active authB
  const clearRes = await request("/api/v1/account/oauth-authorizations/history", {
    method: "DELETE",
    headers: { cookie: "arcadelink_session=session" },
  });
  expect(((await clearRes.json()) as { data: { deletedCount: number } }).data.deletedCount).toBe(1);
  const remaining = ((await (await request("/api/v1/account/oauth-authorizations", { headers: { cookie: "arcadelink_session=session" } })).json()) as { data: { authorizations: Array<{ id: string }> } }).data.authorizations;
  expect(remaining.map((a) => a.id)).toEqual([authB.id]);

  // Revoke-all marks remaining active session revoked
  const revokeAll = await request("/api/v1/account/oauth-authorizations/revoke-all", {
    method: "POST",
    headers: { cookie: "arcadelink_session=session", "content-type": "application/json" },
    body: "{}",
  });
  expect(((await revokeAll.json()) as { data: { revokedCount: number } }).data.revokedCount).toBe(1);
});

test("0070 migration, local upgrade backfill, cron cleanup, and long MuNET OAuth next path work cleanly", async () => {
  // 1. D1 0068 + 0070 sequential migration backfills existing tokens with ISO timestamps & shop_ids_json
  const migrated = new Database(":memory:");
  try {
    migrated.run(readFileSync(new URL("../../../migrations/0068_mcp_oauth.sql", import.meta.url), "utf8"));
    migrated.run(
      "INSERT INTO mcp_tokens (token_hash,client_id,user_id,shop_id,resource,expires_at,family_id,scope) VALUES ('t1','c1','u1','s1','r1','2099-01-01T00:00:00.000Z','fam-read','prism:read'),('t2','c2','u1','s1','r1','2099-01-01T00:00:00.000Z','fam-write','prism:read prism:write')",
    );
    for (const sql of splitD1MigrationStatements(
      readFileSync(new URL("../../../migrations/0070_mcp_oauth_sessions.sql", import.meta.url), "utf8"),
    )) {
      migrated.run(sql);
    }
    const readRow = migrated
      .query<{ scope: string; shop_ids_json: string; permissions_json: string; created_at: string }, []>(
        "SELECT scope, shop_ids_json, permissions_json, created_at FROM mcp_authorizations WHERE id='fam-read'",
      )
      .get()!;
    const writeRow = migrated
      .query<{ scope: string; shop_ids_json: string; permissions_json: string }, []>(
        "SELECT scope, shop_ids_json, permissions_json FROM mcp_authorizations WHERE id='fam-write'",
      )
      .get()!;
    expect(readRow.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(JSON.parse(readRow.shop_ids_json)).toEqual(["s1"]);
    expect(JSON.parse(readRow.permissions_json)).not.toContain("write:players");
    expect(JSON.parse(writeRow.permissions_json)).toContain("write:devices");
  } finally {
    migrated.close();
  }

  // 2. initializeLocalDatabase upgrades an 0068-era DB and backfills mcp_authorizations
  const legacy = new Database(":memory:");
  try {
    legacy.run(readFileSync(new URL("../../../migrations/0068_mcp_oauth.sql", import.meta.url), "utf8"));
    legacy.run(
      "INSERT INTO mcp_tokens (token_hash,client_id,user_id,shop_id,resource,expires_at,family_id,scope) VALUES ('legacy-t','c1','u1','s1','r1','2099-01-01T00:00:00.000Z','fam-legacy','prism:read')",
    );
    initializeLocalDatabase(legacy);
    initializeLocalDatabase(legacy);
    expect(
      legacy.query("SELECT id, shop_ids_json FROM mcp_authorizations WHERE id='fam-legacy'").get(),
    ).toEqual({ id: "fam-legacy", shop_ids_json: '["s1"]' });
  } finally {
    legacy.close();
  }

  // 3. Cron cleanup purges expired grants/tokens/refresh tokens & >30d inactive authorizations
  const now = new Date("2026-11-29T00:00:00.000Z");
  db.run(
    "INSERT INTO mcp_grants (id,client_id,user_id,shop_id,shop_ids_json,resource,redirect_uri,state,challenge,expires_at,status) VALUES ('g-old','c','u','','[\"a\"]','r','http://localhost/cb','','ch','2026-11-28T00:00:00.000Z','pending'),('g-new','c','u','','[\"a\"]','r','http://localhost/cb','','ch','2026-11-30T00:00:00.000Z','pending')",
  );
  db.run(
    "INSERT INTO mcp_authorizations (id,client_id,user_id,shop_ids_json,resource,redirect_uri,requested_scope,scope,permissions_json,created_at,updated_at,expires_at,revoked_at) VALUES ('a-old-revoked','c','u','[\"a\"]','r','','prism:read','prism:read','[]','2026-09-01T00:00:00Z','2026-09-01T00:00:00Z','2026-10-01T00:00:00Z','2026-10-01T00:00:00Z'),('a-recent-revoked','c','u','[\"a\"]','r','','prism:read','prism:read','[]','2026-11-20T00:00:00Z','2026-11-20T00:00:00Z','2026-12-20T00:00:00Z','2026-11-25T00:00:00Z'),('a-active','c','u','[\"a\"]','r','','prism:read','prism:read','[]','2026-11-20T00:00:00Z','2026-11-20T00:00:00Z','2026-12-20T00:00:00Z',NULL)",
  );
  await purgeExpiredPlatformState({ DB: createD1DatabaseFromSqlite(db) }, now);
  expect(db.query("SELECT id FROM mcp_grants").all()).toEqual([{ id: "g-new" }]);
  expect(
    db.query("SELECT id FROM mcp_authorizations ORDER BY id").all(),
  ).toEqual([{ id: "a-active" }, { id: "a-recent-revoked" }]);

  // 4. Long /oauth/mcp/authorize?next=... (> 500 chars) is preserved by MuNET OAuth login
  const longNext = `/oauth/mcp/authorize?client_id=c&redirect_uri=${encodeURIComponent("https://example.com/callback")}&state=${"x".repeat(600)}`;
  const munetStart = await app.request(
    `${origin}/api/v1/auth/munet?next=${encodeURIComponent(longNext)}`,
    {},
    {
      DB: createD1DatabaseFromSqlite(db),
      APP_ORIGIN: origin,
      MUNET_CLIENT_ID: "mc",
      MUNET_CLIENT_SECRET: "ms",
    },
  );
  expect(munetStart.status).toBe(302);
  const cookies = munetStart.headers.getSetCookie().join("; ");
  expect(decodeURIComponent(cookies)).toContain("x".repeat(600));
});
