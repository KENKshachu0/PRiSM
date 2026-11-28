import { Hono, type Context } from "hono";
import { html } from "hono/html";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppBindings } from "../bindings.js";
import { randomToken, sha256 } from "../crypto.js";
import { requireUser, staffPrincipal } from "../middleware/auth.js";
import { loadTenantShop, setTenantFromShop } from "../middleware/tenant.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { clientIp } from "../http.js";
import {
  listMcpAuthorizations,
  revokeMcpAuthorization,
} from "../mcp-authorizations.js";

type Grant = {
  id: string;
  client_id: string;
  user_id: string;
  shop_id: string;
  resource: string;
  redirect_uri: string;
  state: string;
  challenge: string;
  code_hash: string;
  expires_at: string;
  status: string;
  scope: string;
};
type Client = { id: string; name: string; redirects: string };
const scope = "prism:read";
const rateLimit = (limit: number) =>
  rateLimitMiddleware((c) => [
    { key: `mcp:${c.req.path}:${clientIp(c.req.raw)}`, limit },
  ]);
export const mcpOAuthRouter = new Hono<AppBindings>();
mcpOAuthRouter.use("/oauth/mcp/*", bodyLimit({ maxSize: 16384 }));
mcpOAuthRouter.use("/oauth/mcp/*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header(
    "Content-Security-Policy",
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  );
  await next();
});

export function mcpIssuer(c: Context<AppBindings>): string {
  return new URL(c.env.APP_ORIGIN || c.req.url).origin;
}
const failure = (error: string) =>
  Response.json(
    { error },
    { status: 400, headers: { "Cache-Control": "no-store" } },
  );
const expiry = (seconds: number) =>
  new Date(Date.now() + seconds * 1000).toISOString();
const redirectSchema = z
  .string()
  .url()
  .max(2000)
  .refine((value) => {
    const url = new URL(value);
    return (
      !url.hash &&
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  });

mcpOAuthRouter.get("/.well-known/oauth-authorization-server", (c) => {
  const issuer = mcpIssuer(c);
  return c.json({
    issuer,
    authorization_endpoint: `${issuer}/oauth/mcp/authorize`,
    token_endpoint: `${issuer}/oauth/mcp/token`,
    registration_endpoint: `${issuer}/oauth/mcp/register`,
    revocation_endpoint: `${issuer}/oauth/mcp/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [scope, "prism:write", "offline_access"],
  });
});
mcpOAuthRouter.get(
  "/.well-known/oauth-protected-resource/mcp/:shopCode",
  async (c) => {
    const shop = await loadTenantShop(c, c.req.param("shopCode"));
    if (!shop) return c.notFound();
    const issuer = mcpIssuer(c);
    return c.json({
      resource: `${issuer}/mcp/${encodeURIComponent(shop.public_id)}`,
      authorization_servers: [issuer],
      scopes_supported: [scope, "prism:write", "offline_access"],
      bearer_methods_supported: ["header"],
    });
  },
);
mcpOAuthRouter.post("/oauth/mcp/register", rateLimit(10), async (c) => {
  const parsed = z
    .object({
      client_name: z.string().min(1).max(100).default("MCP client"),
      redirect_uris: z.array(redirectSchema).min(1).max(10),
      token_endpoint_auth_method: z.literal("none").optional(),
      grant_types: z
        .array(z.enum(["authorization_code", "refresh_token"]))
        .optional(),
      response_types: z.array(z.literal("code")).optional(),
    })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return failure("invalid_client_metadata");
  const client = parsed.data;
  const id = randomToken();
  await c.env.DB.prepare(
    "INSERT INTO mcp_clients (id,name,redirects) VALUES (?,?,?)",
  )
    .bind(id, client.client_name, JSON.stringify(client.redirect_uris))
    .run();
  return c.json(
    {
      client_id: id,
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    201,
  );
});
mcpOAuthRouter.get("/oauth/mcp/authorize", rateLimit(20), async (c) => {
  const parsed = z
    .object({
      client_id: z.string(),
      redirect_uri: redirectSchema,
      response_type: z.literal("code"),
      code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      code_challenge_method: z.literal("S256"),
      resource: z.string().url(),
      scope: z
        .string()
        .default(scope)
        .refine((value) => {
          const scopes = value.split(" ");
          return (
            scopes.includes(scope) &&
            scopes.every((item) =>
              [scope, "prism:write", "offline_access"].includes(item),
            )
          );
        }),
      state: z.string().max(2000).default(""),
    })
    .safeParse(c.req.query());
  if (!parsed.success) return failure("invalid_request");
  const input = parsed.data;
  const client = await c.env.DB.prepare("SELECT * FROM mcp_clients WHERE id=?")
    .bind(input.client_id)
    .first<Client>();
  if (!client || !JSON.parse(client.redirects).includes(input.redirect_uri))
    return failure("invalid_client");
  const resource = new URL(input.resource);
  const match = resource.pathname.match(/^\/mcp\/([^/]+)$/);
  if (
    resource.origin !== mcpIssuer(c) ||
    resource.search ||
    resource.hash ||
    !match
  )
    return failure("invalid_target");
  const shop = await loadTenantShop(c, decodeURIComponent(match[1]));
  if (
    !shop ||
    input.resource !==
      `${mcpIssuer(c)}/mcp/${encodeURIComponent(shop.public_id)}`
  )
    return failure("invalid_target");
  if (!c.get("user"))
    return c.redirect(
      `/login?next=${encodeURIComponent(c.req.path + new URL(c.req.url).search)}`,
    );
  const user = requireUser(c);
  await setTenantFromShop(c, shop);
  await staffPrincipal(
    c,
    shop,
    !input.scope.split(" ").includes("prism:write"),
  );
  const id = randomToken();
  await c.env.DB.prepare(
    "INSERT INTO mcp_grants (id,client_id,user_id,shop_id,resource,redirect_uri,state,challenge,expires_at,status,scope) VALUES (?,?,?,?,?,?,?,?,?,'pending',?)",
  )
    .bind(
      id,
      client.id,
      user.id,
      shop.id,
      input.resource,
      input.redirect_uri,
      input.state,
      input.code_challenge,
      expiry(300),
      input.scope,
    )
    .run();
  return c.html(
    html`<!doctype html>
      <html lang="zh-CN">
        <meta charset="utf-8" /><meta
          name="viewport"
          content="width=device-width"
        /><title>授权 PRiSM</title>
        <body>
          <main>
            <h1>授权 ${client.name}</h1>
            <p>
              允许此应用读取「${shop.name}」的玩家资产、场次、账单、计费、资源与运营记录，并查看和撤销你在本店的
              MCP 授权。
            </p>
            ${input.scope.split(" ").includes("offline_access") ? html`<p>允许应用在后台续期访问，最长 30 天，可随时撤销。</p>` : ""}${input.scope.split(" ").includes("prism:write") ? html`<p>同时允许修改本店玩家、余额与资产，开始及停止场次、结账，管理计费、商品与兑换，以及控制设备。</p>` : ""}
            <p>回调地址 ${input.redirect_uri}</p>
            <form method="post" action="/oauth/mcp/consent">
              <input type="hidden" name="request" value="${id}" /><button
                name="decision"
                value="allow"
              >
                允许授权
              </button>
              <button name="decision" value="deny">拒绝</button>
            </form>
          </main>
        </body>
      </html>`,
  );
});
mcpOAuthRouter.post("/oauth/mcp/consent", rateLimit(20), async (c) => {
  const user = requireUser(c);
  const body = await c.req.parseBody();
  if (
    typeof body.request !== "string" ||
    !["allow", "deny"].includes(String(body.decision))
  )
    return failure("invalid_request");
  const grant = await c.env.DB.prepare(
    "SELECT * FROM mcp_grants WHERE id=? AND user_id=? AND status='pending' AND expires_at>?",
  )
    .bind(body.request, user.id, new Date().toISOString())
    .first<Grant>();
  if (!grant) return failure("invalid_request");
  const shop = await loadTenantShop(c, grant.shop_id);
  if (!shop) return failure("invalid_target");
  await setTenantFromShop(c, shop);
  await staffPrincipal(
    c,
    shop,
    !grant.scope.split(" ").includes("prism:write"),
  );
  const code = randomToken();
  const approved = body.decision === "allow";
  const updated = await c.env.DB.prepare(
    "UPDATE mcp_grants SET status=?,code_hash=?,expires_at=? WHERE id=? AND status='pending' RETURNING id",
  )
    .bind(
      approved ? "authorized" : "denied",
      approved ? await sha256(code) : null,
      expiry(120),
      grant.id,
    )
    .first();
  if (!updated) return failure("invalid_request");
  const redirect = new URL(grant.redirect_uri);
  redirect.searchParams.set(
    approved ? "code" : "error",
    approved ? code : "access_denied",
  );
  if (grant.state) redirect.searchParams.set("state", grant.state);
  return c.redirect(redirect.toString());
});
mcpOAuthRouter.post("/oauth/mcp/token", rateLimit(20), async (c) => {
  const body = await c.req.parseBody();
  if (body.grant_type === "refresh_token") return refreshTokens(c, body);
  const parsed = z
    .object({
      grant_type: z.literal("authorization_code"),
      client_id: z.string(),
      code: z.string().max(200),
      redirect_uri: z.string(),
      resource: z.string(),
      code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
    })
    .safeParse(body);
  if (!parsed.success) return failure("invalid_request");
  const input = parsed.data;
  const grant = await c.env.DB.prepare(
    "UPDATE mcp_grants SET status='consumed' WHERE code_hash=? AND client_id=? AND redirect_uri=? AND resource=? AND challenge=? AND status='authorized' AND expires_at>? RETURNING *",
  )
    .bind(
      await sha256(input.code),
      input.client_id,
      input.redirect_uri,
      input.resource,
      await sha256(input.code_verifier),
      new Date().toISOString(),
    )
    .first<Grant>();
  if (!grant) return failure("invalid_grant");
  const familyId = randomToken();
  const token = `prism_mcp_${randomToken()}`;
  const refresh = grant.scope.split(" ").includes("offline_access")
    ? randomToken()
    : null;
  const statements = [
    c.env.DB.prepare(
      "INSERT INTO mcp_tokens (token_hash,client_id,user_id,shop_id,resource,expires_at,family_id,scope) VALUES (?,?,?,?,?,?,?,?)",
    ).bind(
      await sha256(token),
      grant.client_id,
      grant.user_id,
      grant.shop_id,
      grant.resource,
      expiry(3600),
      familyId,
      grant.scope,
    ),
  ];
  if (refresh)
    statements.push(
      c.env.DB.prepare(
        "INSERT INTO mcp_refresh_tokens (token_hash,family_id,client_id,user_id,shop_id,resource,scope,expires_at) VALUES (?,?,?,?,?,?,?,?)",
      ).bind(
        await sha256(refresh),
        familyId,
        grant.client_id,
        grant.user_id,
        grant.shop_id,
        grant.resource,
        grant.scope,
        expiry(30 * 86400),
      ),
    );
  await c.env.DB.batch(statements);
  return c.json({
    access_token: token,
    token_type: "Bearer",
    expires_in: 3600,
    scope: grant.scope,
    ...(refresh ? { refresh_token: refresh } : {}),
  });
});
mcpOAuthRouter.post("/oauth/mcp/revoke", rateLimit(20), async (c) => {
  const body = await c.req.parseBody();
  if (typeof body.token !== "string" || typeof body.client_id !== "string")
    return failure("invalid_request");
  const hash = await sha256(body.token);
  const family = await c.env.DB.prepare(
    "SELECT family_id FROM mcp_tokens WHERE token_hash=? AND client_id=? UNION SELECT family_id FROM mcp_refresh_tokens WHERE token_hash=? AND client_id=?",
  )
    .bind(hash, body.client_id, hash, body.client_id)
    .first<{ family_id: string | null }>();
  if (family?.family_id) await revokeFamily(c, family.family_id);
  else
    await c.env.DB.prepare(
      "DELETE FROM mcp_tokens WHERE token_hash=? AND client_id=?",
    )
      .bind(hash, body.client_id)
      .run();
  return c.json({});
});

// Session-authenticated management remains available after a client is disconnected.
mcpOAuthRouter.get("/oauth/mcp/authorizations/:shopCode", async (c) => {
  const user = requireUser(c);
  const shop = await loadTenantShop(c, c.req.param("shopCode"));
  if (!shop) return c.notFound();
  return c.json({
    authorizations: await listMcpAuthorizations(c.env.DB, user.id, shop.id),
  });
});
mcpOAuthRouter.delete(
  "/oauth/mcp/authorizations/:shopCode/:authorizationId",
  async (c) => {
    const user = requireUser(c);
    const shop = await loadTenantShop(c, c.req.param("shopCode"));
    if (!shop) return c.notFound();
    await revokeMcpAuthorization(
      c.env.DB,
      user.id,
      shop.id,
      c.req.param("authorizationId"),
    );
    return c.json({ revoked: true });
  },
);

type RefreshToken = {
  token_hash: string;
  family_id: string;
  client_id: string;
  user_id: string;
  shop_id: string;
  resource: string;
  scope: string;
  expires_at: string;
  consumed_by: string | null;
};

async function revokeFamily(
  c: Context<AppBindings>,
  familyId: string,
): Promise<void> {
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM mcp_tokens WHERE family_id=?").bind(familyId),
    c.env.DB.prepare("DELETE FROM mcp_refresh_tokens WHERE family_id=?").bind(
      familyId,
    ),
  ]);
}

async function refreshTokens(
  c: Context<AppBindings>,
  body: unknown,
): Promise<Response> {
  const parsed = z
    .object({
      client_id: z.string(),
      refresh_token: z.string().min(1).max(200),
      resource: z.string().optional(),
      scope: z.string().optional(),
    })
    .safeParse(body);
  if (!parsed.success) return failure("invalid_request");
  const input = parsed.data;
  const previous = await c.env.DB.prepare(
    "SELECT * FROM mcp_refresh_tokens WHERE token_hash=? AND client_id=?",
  )
    .bind(await sha256(input.refresh_token), input.client_id)
    .first<RefreshToken>();
  if (!previous) return failure("invalid_grant");
  if (previous.consumed_by || previous.expires_at <= new Date().toISOString()) {
    await revokeFamily(c, previous.family_id);
    return failure("invalid_grant");
  }
  if (input.resource !== undefined && input.resource !== previous.resource)
    return failure("invalid_target");
  if (
    input.scope !== undefined &&
    input.scope.split(" ").sort().join(" ") !==
      previous.scope.split(" ").sort().join(" ")
  )
    return failure("invalid_scope");
  const shop = await loadTenantShop(c, previous.shop_id);
  const user = await c.env.DB.prepare(
    "SELECT id,role,banned_at FROM users WHERE id=?",
  )
    .bind(previous.user_id)
    .first<{ id: string; role: "user" | "admin"; banned_at: string | null }>();
  if (!shop || !user || user.banned_at) {
    await revokeFamily(c, previous.family_id);
    return failure("invalid_grant");
  }
  c.set("user", {
    id: user.id,
    role: user.role,
    username: "",
    displayName: "",
    bannedAt: null,
  });
  await setTenantFromShop(c, shop);
  await staffPrincipal(
    c,
    shop,
    !previous.scope.split(" ").includes("prism:write"),
  );
  const refresh = randomToken();
  const refreshHash = await sha256(refresh);
  const access = `prism_mcp_${randomToken()}`;
  // A single batch claims the old token and writes its replacement and access token.
  // Only the caller whose random claim matches can insert either new token.
  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE mcp_refresh_tokens SET consumed_by=? WHERE token_hash=? AND consumed_by IS NULL",
    ).bind(refreshHash, previous.token_hash),
    c.env.DB.prepare(
      "INSERT INTO mcp_refresh_tokens (token_hash,family_id,client_id,user_id,shop_id,resource,scope,expires_at) SELECT ?,family_id,client_id,user_id,shop_id,resource,scope,expires_at FROM mcp_refresh_tokens WHERE token_hash=? AND consumed_by=?",
    ).bind(refreshHash, previous.token_hash, refreshHash),
    c.env.DB.prepare(
      "INSERT INTO mcp_tokens (token_hash,client_id,user_id,shop_id,resource,expires_at,family_id,scope) SELECT ?,client_id,user_id,shop_id,resource,?,family_id,scope FROM mcp_refresh_tokens WHERE token_hash=?",
    ).bind(await sha256(access), expiry(3600), refreshHash),
  ]);
  const rotated = await c.env.DB.prepare(
    "SELECT token_hash FROM mcp_refresh_tokens WHERE token_hash=?",
  )
    .bind(refreshHash)
    .first();
  if (!rotated) {
    await revokeFamily(c, previous.family_id);
    return failure("invalid_grant");
  }
  return c.json({
    access_token: access,
    refresh_token: refresh,
    token_type: "Bearer",
    expires_in: 3600,
    scope: previous.scope,
  });
}
