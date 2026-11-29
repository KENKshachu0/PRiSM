import { Hono, type Context } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type {
  AppBindings,
  PrismAppDependencies,
  StaffPrincipal,
  TenantShop,
} from "../bindings.js";
import { staffPrincipal } from "../middleware/auth.js";
import {
  loadTenantShop,
  requestOrigin,
  shopServices,
  tenantShop,
} from "../middleware/tenant.js";
import { toPlayerCheckoutPreviewView } from "./shops/views.js";
import { sha256 } from "../crypto.js";
import { mcpIssuer, mcpResource } from "./mcp-oauth.js";
import { bodyLimit } from "hono/body-limit";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { clientIp, jsonError } from "../http.js";
import { registerShopReadTools } from "./mcp-tools.js";
import { registerShopWriteTools } from "./mcp-write-tools.js";
import {
  listAccessibleShopsForUser,
  parseStoredShopIds,
  touchMcpAuthorizationLastUsed,
  type AccessibleMcpShop,
} from "../mcp-authorizations.js";
import {
  ALL_MCP_PERMISSIONS,
  hasWritePermission,
  MCP_WRITE_PERMISSIONS,
  parseStoredPermissions,
  type McpPermission,
} from "../mcp-permissions.js";

export type ResolvedMcpShop = {
  shop: TenantShop;
  deps: PrismAppDependencies;
  staffRole: StaffPrincipal["staffRole"];
  canWrite: boolean;
};

export type McpShopContext = {
  authorizedShops: readonly AccessibleMcpShop[];
  resolveShop: (
    shopCode?: string,
    options?: { write?: boolean },
  ) => Promise<ResolvedMcpShop>;
};

export const shopCodeSchema = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe(
    "Target shop public code (call list_authorized_shops to list authorized shops). Optional when only one shop is authorized; required when multiple shops are authorized.",
  );

/** Request-local servers never retain another caller's tenant or credentials. */
export function createShopMcpServer(
  shopContext: McpShopContext,
  c: Context<AppBindings>,
  familyId: string | null,
  permissionsOrCanWrite: ReadonlySet<McpPermission> | boolean = false,
): McpServer {
  const permissions: ReadonlySet<McpPermission> =
    typeof permissionsOrCanWrite === "boolean"
      ? new Set<McpPermission>(
          permissionsOrCanWrite
            ? ALL_MCP_PERMISSIONS
            : ALL_MCP_PERMISSIONS.filter((p) => !p.startsWith("write:")),
        )
      : permissionsOrCanWrite;

  const server = new McpServer({ name: "prism", version: "0.3.0" });
  const annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  };

  server.registerTool(
    "list_authorized_shops",
    {
      description:
        "List all PRiSM shops authorized for this MCP session, their public shopCode, timezone, and staff role. Always use shopCode from this list when targeting a shop.",
      inputSchema: {},
      annotations,
    },
    async () => {
      const payload = {
        defaultShopCode:
          shopContext.authorizedShops.length === 1
            ? shopContext.authorizedShops[0]!.publicId
            : null,
        shopCodeRequired: shopContext.authorizedShops.length > 1,
        shops: shopContext.authorizedShops.map((item) => ({
          shopCode: item.publicId,
          name: item.name,
          timeZone: item.timeZone,
          staffRole: item.staffRole,
          canWrite: item.canWrite,
        })),
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    },
  );

  if (permissions.has("read:players")) {
    server.registerTool(
      "list_live_players",
      {
        description:
          "List current players and session summaries in the authorized shop. Monetary amounts are CNY yuan. Identity bindings are omitted.",
        inputSchema: {
          shopCode: shopCodeSchema,
          limit: z.number().int().min(1).max(100).default(50),
        },
        annotations,
      },
      async ({ shopCode, limit }) => {
        const { shop, deps } = await shopContext.resolveShop(shopCode);
        const players = await deps.staffOperations.listLivePlayers({
          summary: true,
        });
        const result = {
          shop: { id: shop.public_id, name: shop.name, timeZone: shop.time_zone },
          total: players.length,
          players: players.slice(0, limit).map((player) => ({
            playerId: player.playerId,
            displayName: player.displayName,
            walletTotal: player.walletTotal,
            stayDurationMinutes: player.stayDurationMinutes,
            sessions: player.sessions,
          })),
        };
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      },
    );
    server.registerTool(
      "preview_checkout",
      {
        description:
          "Preview a player's checkout in the authorized shop without settling it. Monetary amounts are CNY yuan. This is an estimate at request time.",
        inputSchema: {
          shopCode: shopCodeSchema,
          playerId: z.string().min(1).max(200),
        },
        annotations,
      },
      async ({ shopCode, playerId }) => {
        const { deps } = await shopContext.resolveShop(shopCode);
        if (
          !(await deps.staffQueries.listPlayers({ playerIds: [playerId] })).length
        ) {
          return {
            isError: true,
            content: [{ type: "text", text: "PLAYER_NOT_FOUND" }],
          };
        }
        const result = toPlayerCheckoutPreviewView(
          await deps.staffCheckoutCommands.previewCheckout({ playerId }),
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      },
    );
  }
  registerShopReadTools(server, shopContext, c, familyId, permissions);
  if (hasWritePermission(permissions)) {
    registerShopWriteTools(server, c, shopContext, permissions);
  }
  return server;
}

export const mcpRouter = new Hono<AppBindings>();
mcpRouter.use("*", bodyLimit({ maxSize: 65536 }));
mcpRouter.use(
  "*",
  rateLimitMiddleware((c) => [
    { key: `mcp:requests:${clientIp(c.req.raw)}`, limit: 60 },
  ]),
);
mcpRouter.use("*", async (c, next) => {
  // Read Bun's network body before asynchronous tenant/auth work and use Hono's cache.
  if (c.req.method === "POST") {
    await c.req.json().catch(() => undefined);
  }
  await next();
});
mcpRouter.all("/", async (c) => {
  c.header("Cache-Control", "no-store");
  const token = c.req
    .header("authorization")
    ?.match(/^Bearer\s+(prism_mcp_\S+)$/i)?.[1];
  const grant = token
    ? await c.env.DB.prepare(
        `SELECT t.user_id, t.shop_id, t.family_id, t.scope,
                a.id AS auth_id, a.shop_ids_json, a.scope AS auth_scope, a.permissions_json, a.revoked_at
         FROM mcp_tokens t
         LEFT JOIN mcp_authorizations a ON a.id = t.family_id
         WHERE t.token_hash=? AND t.resource=? AND t.expires_at>?`,
      )
        .bind(await sha256(token), mcpResource(c), new Date().toISOString())
        .first<{
          user_id: string;
          shop_id: string;
          family_id: string | null;
          scope: string;
          auth_id: string | null;
          shop_ids_json: string | null;
          auth_scope: string | null;
          permissions_json: string | null;
          revoked_at: string | null;
        }>()
    : null;
  const user =
    grant && grant.revoked_at === null
      ? await c.env.DB.prepare("SELECT id,role,banned_at FROM users WHERE id=?")
          .bind(grant.user_id)
          .first<{
            id: string;
            role: "user" | "admin";
            banned_at: string | null;
          }>()
      : null;
  if (!grant || grant.revoked_at !== null || !user || user.banned_at) {
    c.header(
      "WWW-Authenticate",
      `Bearer resource_metadata="${mcpIssuer(c)}/.well-known/oauth-protected-resource/mcp"`,
    );
    return c.json({ error: "invalid_token" }, 401);
  }
  c.set("user", {
    id: user.id,
    role: user.role,
    username: "",
    displayName: "",
    bannedAt: null,
  });

  const authorizedShopIds = parseStoredShopIds(
    grant.shop_ids_json,
    grant.shop_id,
  );
  const authorizedShopIdSet = new Set(authorizedShopIds);
  const accessibleShops = await listAccessibleShopsForUser(c.env.DB, {
    id: user.id,
    role: user.role,
  });
  const authorizedShops = accessibleShops.filter((item) =>
    authorizedShopIdSet.has(item.id),
  );
  if (authorizedShops.length === 0) {
    jsonError(403, "没有店铺账务管理权限", "FORBIDDEN");
  }

  const effectivePermissions = new Set<McpPermission>(
    parseStoredPermissions(
      grant.permissions_json,
      grant.auth_scope ?? grant.scope,
    ),
  );
  if (!authorizedShops.some((item) => item.canWrite)) {
    for (const writePermission of MCP_WRITE_PERMISSIONS) {
      effectivePermissions.delete(writePermission);
    }
  }
  if (grant.auth_id) {
    await touchMcpAuthorizationLastUsed(c.env.DB, grant.auth_id);
  }

  const resolvedCache = new Map<
    string,
    { shop: TenantShop; deps: PrismAppDependencies }
  >();
  const shopContext: McpShopContext = {
    authorizedShops,
    async resolveShop(shopCode, options) {
      const trimmed = shopCode?.trim();
      let target: AccessibleMcpShop | undefined;
      if (!trimmed) {
        if (authorizedShops.length === 1) {
          target = authorizedShops[0];
        } else {
          throw new Error(
            "SHOP_CODE_REQUIRED: Multiple shops are authorized; specify shopCode (call list_authorized_shops to list them).",
          );
        }
      } else {
        target = authorizedShops.find(
          (item) => item.publicId === trimmed || item.id === trimmed,
        );
        if (!target) {
          throw new Error(
            "SHOP_NOT_AUTHORIZED: The requested shopCode is not authorized in this session.",
          );
        }
      }
      let cached = resolvedCache.get(target.id);
      if (!cached) {
        const raw = await loadTenantShop(c, target.id);
        if (!raw) throw new Error("SHOP_NOT_FOUND");
        const shop = tenantShop(raw);
        const deps = shopServices(c, shop, requestOrigin(c, "merchant"));
        cached = { shop, deps };
        resolvedCache.set(target.id, cached);
      }
      const principal = await staffPrincipal(
        c,
        cached.shop,
        !options?.write,
      );
      return {
        shop: cached.shop,
        deps: cached.deps,
        staffRole: principal.staffRole,
        canWrite: principal.staffRole !== "viewer",
      };
    },
  };

  const server = createShopMcpServer(
    shopContext,
    c,
    grant.family_id,
    effectivePermissions,
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    if (c.req.method === "POST") {
      const parsedBody: unknown = await c.req.json().catch(() => undefined);
      if (parsedBody === undefined)
        return c.json(
          {
            jsonrpc: "2.0",
            error: { code: -32700, message: "Invalid JSON" },
            id: null,
          },
          400,
        );
      return await transport.handleRequest(c.req.raw, { parsedBody });
    }
    return await transport.handleRequest(c.req.raw);
  } finally {
    await server.close();
  }
});
