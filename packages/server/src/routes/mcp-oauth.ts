import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { AppBindings } from "../bindings.js";
import { randomToken, sha256 } from "../crypto.js";
import { jsonError } from "../http.js";
import { requireUser, staffPrincipal } from "../middleware/auth.js";
import { loadTenantShop } from "../middleware/tenant.js";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { clientIp } from "../http.js";
import { requestLocale, type Locale } from "../notices.js";
import {
  listAccessibleShopsForUser,
  listUserMcpAuthorizations,
  parseStoredShopIds,
  revokeMcpAuthorizationById,
  type AccessibleMcpShop,
} from "../mcp-authorizations.js";
import {
  allowedPermissionsForScope,
  deriveEffectiveScope,
  hasWritePermission,
  mcpPermissionAllowedForShop,
  normalizePermissions,
  parseScopes,
  parseStoredPermissions,
} from "../mcp-permissions.js";
import {
  renderMcpConsentPage,
  renderMcpOAuthErrorPage,
} from "./mcp-oauth-page.js";

type Grant = {
  id: string;
  client_id: string;
  user_id: string;
  shop_id: string;
  shop_ids_json: string | null;
  resource: string;
  redirect_uri: string;
  state: string;
  challenge: string;
  code_hash: string;
  expires_at: string;
  status: string;
  scope: string;
  requested_scope: string;
  permissions_json: string | null;
  user_agent: string | null;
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

export function mcpResource(c: Context<AppBindings>): string {
  return `${mcpIssuer(c)}/mcp`;
}

const failure = (error: string, status = 400) =>
  Response.json(
    { error },
    { status, headers: { "Cache-Control": "no-store" } },
  );

function htmlCspHeader(c: Context<AppBindings>, nonce: string) {
  // Omit form-action intentionally so cross-origin 302 OAuth callbacks are allowed after consent POST.
  c.header(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'`,
  );
}

const ERROR_COPY: Record<
  string,
  { title: { zh: string; en: string }; message: { zh: string; en: string } }
> = {
  invalid_request: {
    title: { zh: "授权请求无效", en: "Invalid authorization request" },
    message: {
      zh: "请求缺少必需参数、格式无效，或授权确认页面已过期（5 分钟）。请从 MCP 客户端重新发起连接。",
      en: "The request is missing required parameters, malformed, or expired (5 minutes). Restart the connection from your MCP client.",
    },
  },
  invalid_client: {
    title: { zh: "未知的 MCP 客户端", en: "Unknown MCP client" },
    message: {
      zh: "该客户端尚未注册，或请求的回调地址未在允许列表中。",
      en: "This client is not registered or the requested redirect URI is not allowed.",
    },
  },
  invalid_target: {
    title: { zh: "MCP 资源地址无效", en: "Invalid MCP resource URL" },
    message: {
      zh: "请求的 MCP 资源地址与服务器统一入口 /mcp 不匹配，请检查客户端配置。",
      en: "The requested MCP resource URL does not match the unified /mcp endpoint. Check your client configuration.",
    },
  },
  invalid_scope: {
    title: { zh: "请至少选择一项权限", en: "Select at least one permission" },
    message: {
      zh: "允许授权时至少需要保留一项权限；若不想授予任何权限，请返回并选择「拒绝」。",
      en: "At least one permission must remain selected to approve access. Choose Deny if you do not want to connect.",
    },
  },
  NO_PERMISSIONS_SELECTED: {
    title: { zh: "请至少选择一项权限", en: "Select at least one permission" },
    message: {
      zh: "允许授权时至少需要保留一项权限；若不想授予任何权限，请返回并选择「拒绝」。",
      en: "At least one permission must remain selected to approve access. Choose Deny if you do not want to connect.",
    },
  },
  NO_SHOPS_SELECTED: {
    title: { zh: "请至少选择一个店铺", en: "Select at least one shop" },
    message: {
      zh: "允许授权时至少需要选择一个店铺；若不想授予任何访问权限，请返回并选择「拒绝」。",
      en: "Select at least one shop to authorize access, or choose Deny to cancel.",
    },
  },
  NO_SHOP_ACCESS: {
    title: { zh: "没有店铺授权权限", en: "No shop staff permission" },
    message: {
      zh: "当前账号没有可授权店铺的管理员或已激活员工身份，无法为 MCP 客户端授权。",
      en: "Your account is not an owner or active staff member of the requested shops and cannot authorize MCP access.",
    },
  },
  ACCOUNT_BANNED: {
    title: { zh: "账号暂时无法使用", en: "Account suspended" },
    message: {
      zh: "当前登录账号已被停用，无法完成 OAuth 授权。",
      en: "Your account is currently suspended and cannot authorize OAuth clients.",
    },
  },
};

function oauthError(
  c: Context<AppBindings>,
  status: number,
  errorCode: string,
  detailKey?: string,
) {
  if (c.req.header("accept")?.includes("text/html")) {
    const locale: Locale = requestLocale(c.req.header("accept-language"));
    const nonce = randomToken(16);
    const copy =
      ERROR_COPY[detailKey ?? errorCode] ?? ERROR_COPY.invalid_request!;
    htmlCspHeader(c, nonce);
    return c.html(
      renderMcpOAuthErrorPage({
        locale,
        nonce,
        errorCode,
        title: copy.title[locale],
        message: copy.message[locale],
      }),
      status as 400 | 401 | 403,
    );
  }
  return failure(errorCode, status);
}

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

function protectedResourceMetadata(c: Context<AppBindings>) {
  return {
    resource: mcpResource(c),
    authorization_servers: [mcpIssuer(c)],
    scopes_supported: [scope, "prism:write", "offline_access"],
    bearer_methods_supported: ["header"],
  };
}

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

mcpOAuthRouter.get("/.well-known/oauth-protected-resource/mcp", (c) =>
  c.json(protectedResourceMetadata(c)),
);

mcpOAuthRouter.get("/.well-known/oauth-protected-resource", (c) =>
  c.json(protectedResourceMetadata(c)),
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
  if (!parsed.success) return oauthError(c, 400, "invalid_request");
  const input = parsed.data;
  const client = await c.env.DB.prepare("SELECT * FROM mcp_clients WHERE id=?")
    .bind(input.client_id)
    .first<Client>();
  if (!client || !JSON.parse(client.redirects).includes(input.redirect_uri))
    return oauthError(c, 400, "invalid_client");
  if (input.resource !== mcpResource(c)) {
    return oauthError(c, 400, "invalid_target");
  }
  if (!c.get("user"))
    return c.redirect(
      `/login?next=${encodeURIComponent(c.req.path + new URL(c.req.url).search)}`,
    );
  const user = c.get("user")!;
  if (user.bannedAt) {
    return oauthError(c, 403, "access_denied", "ACCOUNT_BANNED");
  }
  const accessibleShops = await listAccessibleShopsForUser(c.env.DB, user);
  if (accessibleShops.length === 0) {
    return oauthError(c, 403, "access_denied", "NO_SHOP_ACCESS");
  }
  const requestedScopes = parseScopes(input.scope);
  const writeRequested = requestedScopes.has("prism:write");
  const offlineAccessRequested = requestedScopes.has("offline_access");
  const canWriteAny = accessibleShops.some((item) => item.canWrite);
  const initialShopIds = accessibleShops.map((item) => item.id);
  const initialPermissions = allowedPermissionsForScope(
    input.scope,
    canWriteAny,
  );
  const initialEffectiveScope = deriveEffectiveScope(
    input.scope,
    initialPermissions,
    offlineAccessRequested,
  );
  const userAgent = c.req.header("user-agent")?.slice(0, 300) ?? null;

  const id = randomToken();
  await c.env.DB.prepare(
    "INSERT INTO mcp_grants (id,client_id,user_id,shop_id,shop_ids_json,resource,redirect_uri,state,challenge,expires_at,status,scope,requested_scope,permissions_json,user_agent) VALUES (?,?,?,?,?,?,?,?,?,?, 'pending',?,?,?,?)",
  )
    .bind(
      id,
      client.id,
      user.id,
      "",
      JSON.stringify(initialShopIds),
      input.resource,
      input.redirect_uri,
      input.state,
      input.code_challenge,
      expiry(300),
      initialEffectiveScope,
      input.scope,
      JSON.stringify(initialPermissions),
      userAgent,
    )
    .run();

  const nonce = randomToken(16);
  htmlCspHeader(c, nonce);
  return c.html(
    renderMcpConsentPage({
      locale: requestLocale(c.req.header("accept-language")),
      nonce,
      requestId: id,
      clientName: client.name,
      endpointUrl: mcpResource(c),
      shops: accessibleShops,
      userDisplayName: user.displayName,
      userHandle: user.username,
      requestedScope: input.scope,
      redirectUri: input.redirect_uri,
      offlineAccessRequested,
      writeRequested,
    }),
  );
});

mcpOAuthRouter.post("/oauth/mcp/consent", rateLimit(20), async (c) => {
  const user = requireUser(c);
  const body = await c.req.parseBody({ all: true });
  if (
    typeof body.request !== "string" ||
    typeof body.decision !== "string" ||
    !["allow", "deny"].includes(body.decision)
  )
    return oauthError(c, 400, "invalid_request");
  const grant = await c.env.DB.prepare(
    "SELECT * FROM mcp_grants WHERE id=? AND user_id=? AND status='pending' AND expires_at>?",
  )
    .bind(body.request, user.id, new Date().toISOString())
    .first<Grant>();
  if (!grant) return oauthError(c, 400, "invalid_request");
  if (grant.resource !== mcpResource(c)) {
    return oauthError(c, 400, "invalid_target");
  }

  const approved = body.decision === "allow";
  const requestedScope = grant.requested_scope || grant.scope;
  let finalScope = grant.scope;
  let finalPermissionsJson = grant.permissions_json;
  let finalShopIdsJson =
    grant.shop_ids_json ??
    JSON.stringify(parseStoredShopIds(grant.shop_ids_json, grant.shop_id));

  if (approved) {
    const accessibleShops = await listAccessibleShopsForUser(c.env.DB, user);
    if (accessibleShops.length === 0) {
      return oauthError(c, 403, "access_denied", "NO_SHOP_ACCESS");
    }
    const shopLookup = new Map<string, AccessibleMcpShop>();
    for (const item of accessibleShops) {
      shopLookup.set(item.id, item);
      shopLookup.set(item.publicId, item);
    }

    let selectedShops: AccessibleMcpShop[];
    const shopsSubmitted =
      body.shops_submitted === "1" || body.shop !== undefined;
    if (shopsSubmitted) {
      const rawShops = Array.isArray(body.shop)
        ? body.shop.filter((v): v is string => typeof v === "string")
        : typeof body.shop === "string"
          ? [body.shop]
          : [];
      if (rawShops.length === 0) {
        return oauthError(c, 400, "invalid_request", "NO_SHOPS_SELECTED");
      }
      const seen = new Set<string>();
      selectedShops = [];
      for (const rawShop of rawShops) {
        const matched = shopLookup.get(rawShop.trim());
        if (!matched) {
          return oauthError(c, 403, "access_denied", "NO_SHOP_ACCESS");
        }
        if (!seen.has(matched.id)) {
          seen.add(matched.id);
          selectedShops.push(matched);
        }
      }
    } else {
      const defaultIds = parseStoredShopIds(grant.shop_ids_json, grant.shop_id);
      selectedShops = defaultIds
        .map((id) => shopLookup.get(id))
        .filter((item): item is AccessibleMcpShop => Boolean(item));
      if (selectedShops.length === 0) {
        return oauthError(c, 403, "access_denied", "NO_SHOP_ACCESS");
      }
    }

    const canWriteAny = selectedShops.some((item) => item.canWrite);
    const permissionsSubmitted = body.permissions_submitted === "1";
    let selectedPermissions = parseStoredPermissions(
      grant.permissions_json,
      grant.scope,
    );
    let offlineAccess = parseScopes(grant.scope).has("offline_access");

    if (permissionsSubmitted) {
      const rawPerms = Array.isArray(body.perm)
        ? body.perm.filter((v): v is string => typeof v === "string")
        : typeof body.perm === "string"
          ? [body.perm]
          : [];
      selectedPermissions = normalizePermissions(
        rawPerms,
        requestedScope,
        canWriteAny,
      ).filter((perm) => selectedShops.some((item) => mcpPermissionAllowedForShop(perm, item)));
      if (selectedPermissions.length === 0) {
        return oauthError(c, 400, "invalid_scope", "NO_PERMISSIONS_SELECTED");
      }
      offlineAccess =
        parseScopes(requestedScope).has("offline_access") &&
        Boolean(body.offline_access);
    } else {
      selectedPermissions = normalizePermissions(
        selectedPermissions,
        requestedScope,
        canWriteAny,
      ).filter((perm) => selectedShops.some((item) => mcpPermissionAllowedForShop(perm, item)));
    }

    const wantWrite = hasWritePermission(selectedPermissions);
    for (const item of selectedShops) {
      const tenantRow = await loadTenantShop(c, item.id);
      if (!tenantRow) {
        return oauthError(c, 400, "invalid_target");
      }
      await staffPrincipal(c, tenantRow, !wantWrite || !item.canWrite);
    }

    finalScope = deriveEffectiveScope(
      requestedScope,
      selectedPermissions,
      offlineAccess,
    );
    finalPermissionsJson = JSON.stringify(selectedPermissions);
    finalShopIdsJson = JSON.stringify(selectedShops.map((item) => item.id));
  }

  const code = randomToken();
  const updated = await c.env.DB.prepare(
    "UPDATE mcp_grants SET status=?,code_hash=?,expires_at=?,scope=?,permissions_json=?,shop_ids_json=? WHERE id=? AND status='pending' RETURNING id",
  )
    .bind(
      approved ? "authorized" : "denied",
      approved ? await sha256(code) : null,
      expiry(120),
      finalScope,
      finalPermissionsJson,
      finalShopIdsJson,
      grant.id,
    )
    .first();
  if (!updated) return oauthError(c, 400, "invalid_request");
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
  const refresh = parseScopes(grant.scope).has("offline_access")
    ? randomToken()
    : null;
  const nowIso = new Date().toISOString();
  const accessExpiresAt = expiry(3600);
  const refreshExpiresAt = refresh ? expiry(30 * 86400) : null;
  const sessionExpiresAt = refreshExpiresAt ?? accessExpiresAt;
  const requestedScope = grant.requested_scope || grant.scope;
  const permissions = parseStoredPermissions(grant.permissions_json, grant.scope);
  const shopIds = parseStoredShopIds(grant.shop_ids_json, grant.shop_id);
  const userAgent =
    grant.user_agent ?? c.req.header("user-agent")?.slice(0, 300) ?? null;

  const statements = [
    c.env.DB.prepare(
      `INSERT INTO mcp_authorizations (
        id, client_id, user_id, shop_ids_json, resource, redirect_uri, requested_scope, scope,
        permissions_json, user_agent, created_at, updated_at, last_used_at, last_refreshed_at,
        expires_at, revoked_at, revoked_reason
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,NULL,NULL)`,
    ).bind(
      familyId,
      grant.client_id,
      grant.user_id,
      JSON.stringify(shopIds),
      grant.resource,
      grant.redirect_uri,
      requestedScope,
      grant.scope,
      JSON.stringify(permissions),
      userAgent,
      nowIso,
      nowIso,
      sessionExpiresAt,
    ),
    c.env.DB.prepare(
      "INSERT INTO mcp_tokens (token_hash,client_id,user_id,shop_id,resource,expires_at,family_id,scope) VALUES (?,?,?,?,?,?,?,?)",
    ).bind(
      await sha256(token),
      grant.client_id,
      grant.user_id,
      "",
      grant.resource,
      accessExpiresAt,
      familyId,
      grant.scope,
    ),
  ];
  if (refresh && refreshExpiresAt)
    statements.push(
      c.env.DB.prepare(
        "INSERT INTO mcp_refresh_tokens (token_hash,family_id,client_id,user_id,shop_id,resource,scope,expires_at) VALUES (?,?,?,?,?,?,?,?)",
      ).bind(
        await sha256(refresh),
        familyId,
        grant.client_id,
        grant.user_id,
        "",
        grant.resource,
        grant.scope,
        refreshExpiresAt,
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
  if (family?.family_id)
    await revokeFamily(c, family.family_id, "client_revoked");
  else
    await c.env.DB.prepare(
      "DELETE FROM mcp_tokens WHERE token_hash=? AND client_id=?",
    )
      .bind(hash, body.client_id)
      .run();
  return c.json({});
});

// Session-authenticated management remains available after a client is disconnected.
mcpOAuthRouter.get("/oauth/mcp/authorizations", async (c) => {
  const user = requireUser(c);
  return c.json({
    authorizations: await listUserMcpAuthorizations(c.env.DB, user, {
      includeInactive: false,
    }),
  });
});

mcpOAuthRouter.delete("/oauth/mcp/authorizations/:authorizationId", async (c) => {
  const user = requireUser(c);
  await revokeMcpAuthorizationById(
    c.env.DB,
    user.id,
    c.req.param("authorizationId"),
    "user_revoked",
  );
  return c.json({ revoked: true });
});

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
  reason = "revoked",
): Promise<void> {
  const now = new Date().toISOString();
  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE mcp_authorizations SET revoked_at=?, revoked_reason=?, updated_at=? WHERE id=? AND revoked_at IS NULL",
    ).bind(now, reason, now, familyId),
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
  const now = new Date().toISOString();
  if (previous.consumed_by) {
    await revokeFamily(c, previous.family_id, "refresh_replay");
    return failure("invalid_grant");
  }
  if (previous.expires_at <= now) {
    await revokeFamily(c, previous.family_id, "expired");
    return failure("invalid_grant");
  }
  const auth = await c.env.DB.prepare(
    "SELECT scope, shop_ids_json, revoked_at FROM mcp_authorizations WHERE id=?",
  )
    .bind(previous.family_id)
    .first<{ scope: string; shop_ids_json: string; revoked_at: string | null }>();
  if (auth && auth.revoked_at !== null) {
    await revokeFamily(c, previous.family_id, "revoked");
    return failure("invalid_grant");
  }
  const effectiveScope = auth?.scope ?? previous.scope;
  if (input.resource !== undefined && input.resource !== previous.resource)
    return failure("invalid_target");
  if (input.scope !== undefined) {
    const requestedParts = input.scope.trim().split(/\s+/).filter(Boolean);
    const effectiveParts = effectiveScope.trim().split(/\s+/).filter(Boolean);
    if (
      requestedParts.length !== effectiveParts.length ||
      requestedParts.sort().join(" ") !== effectiveParts.sort().join(" ")
    ) {
      return failure("invalid_scope");
    }
  }
  const authorizedShopIds = parseStoredShopIds(
    auth?.shop_ids_json,
    previous.shop_id,
  );
  const existingShops =
    authorizedShopIds.length > 0
      ? await c.env.DB.prepare(
          "SELECT COUNT(*) AS count FROM shops WHERE id IN (SELECT value FROM json_each(?))",
        )
          .bind(JSON.stringify(authorizedShopIds))
          .first<{ count: number }>()
      : { count: 0 };
  const user = await c.env.DB.prepare(
    "SELECT id,role,banned_at FROM users WHERE id=?",
  )
    .bind(previous.user_id)
    .first<{ id: string; role: "user" | "admin"; banned_at: string | null }>();
  if (!existingShops || Number(existingShops.count) === 0 || !user || user.banned_at) {
    await revokeFamily(
      c,
      previous.family_id,
      user?.banned_at ? "user_banned" : "invalid_grant",
    );
    return failure("invalid_grant");
  }
  const accessibleShops = await listAccessibleShopsForUser(c.env.DB, {
    id: user.id,
    role: user.role,
  });
  const allowedShopSet = new Set(authorizedShopIds);
  const validShops = accessibleShops.filter((item) => allowedShopSet.has(item.id));
  if (validShops.length === 0) {
    jsonError(403, "没有店铺账务管理权限", "FORBIDDEN");
  }
  const requiresWrite = parseScopes(effectiveScope).has("prism:write");
  if (requiresWrite && !validShops.some((item) => item.canWrite)) {
    jsonError(403, "只读账号不能执行此操作", "FORBIDDEN");
  }

  const refresh = randomToken();
  const refreshHash = await sha256(refresh);
  const access = `prism_mcp_${randomToken()}`;
  const accessExpiresAt = expiry(3600);
  // A single batch claims the old token and writes its replacement and access token.
  // Only the caller whose random claim matches can insert either new token.
  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE mcp_refresh_tokens SET consumed_by=? WHERE token_hash=? AND consumed_by IS NULL",
    ).bind(refreshHash, previous.token_hash),
    c.env.DB.prepare(
      "INSERT INTO mcp_refresh_tokens (token_hash,family_id,client_id,user_id,shop_id,resource,scope,expires_at) SELECT ?,family_id,client_id,user_id,shop_id,resource,?,expires_at FROM mcp_refresh_tokens WHERE token_hash=? AND consumed_by=?",
    ).bind(refreshHash, effectiveScope, previous.token_hash, refreshHash),
    c.env.DB.prepare(
      "INSERT INTO mcp_tokens (token_hash,client_id,user_id,shop_id,resource,expires_at,family_id,scope) SELECT ?,client_id,user_id,shop_id,resource,?,family_id,? FROM mcp_refresh_tokens WHERE token_hash=?",
    ).bind(await sha256(access), accessExpiresAt, effectiveScope, refreshHash),
    c.env.DB.prepare(
      "UPDATE mcp_authorizations SET last_refreshed_at=?, updated_at=? WHERE id=? AND EXISTS (SELECT 1 FROM mcp_refresh_tokens WHERE token_hash=?)",
    ).bind(now, now, previous.family_id, refreshHash),
    c.env.DB.prepare(
      "DELETE FROM mcp_tokens WHERE family_id=? AND expires_at<=?",
    ).bind(previous.family_id, now),
  ]);
  const rotated = await c.env.DB.prepare(
    "SELECT token_hash FROM mcp_refresh_tokens WHERE token_hash=?",
  )
    .bind(refreshHash)
    .first();
  if (!rotated) {
    await revokeFamily(c, previous.family_id, "refresh_replay");
    return failure("invalid_grant");
  }
  return c.json({
    access_token: access,
    refresh_token: refresh,
    token_type: "Bearer",
    expires_in: 3600,
    scope: effectiveScope,
  });
}
