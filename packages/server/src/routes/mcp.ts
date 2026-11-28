import { Hono, type Context } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type {
  AppBindings,
  PrismAppDependencies,
  TenantShop,
} from "../bindings.js";
import { staffPrincipal } from "../middleware/auth.js";
import {
  getShop,
  getShopDeps,
  tenantMiddleware,
} from "../middleware/tenant.js";
import { toPlayerCheckoutPreviewView } from "./shops/views.js";
import { sha256 } from "../crypto.js";
import { mcpIssuer } from "./mcp-oauth.js";
import { bodyLimit } from "hono/body-limit";
import { rateLimitMiddleware } from "../middleware/rate-limit.js";
import { clientIp } from "../http.js";
import { registerShopReadTools } from "./mcp-tools.js";
import { registerShopWriteTools } from "./mcp-write-tools.js";

/** Request-local servers never retain another caller's tenant or credentials. */
export function createShopMcpServer(
  shop: TenantShop,
  deps: PrismAppDependencies,
  c: Context<AppBindings>,
  familyId: string | null,
  canWrite = false,
): McpServer {
  const server = new McpServer({ name: "prism", version: "0.3.0" });
  const annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  };
  server.registerTool(
    "list_live_players",
    {
      description:
        "List current players and session summaries in the authorized shop. Monetary amounts are CNY yuan. Identity bindings are omitted.",
      inputSchema: { limit: z.number().int().min(1).max(100).default(50) },
      annotations,
    },
    async ({ limit }) => {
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
      inputSchema: { playerId: z.string().min(1).max(200) },
      annotations,
    },
    async ({ playerId }) => {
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
  registerShopReadTools(server, shop, deps, c, familyId);
  if (canWrite) registerShopWriteTools(server, c, shop);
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
mcpRouter.use("*", tenantMiddleware);
mcpRouter.all("/", async (c) => {
  c.header("Cache-Control", "no-store");
  const shop = getShop(c);
  const token = c.req
    .header("authorization")
    ?.match(/^Bearer\s+(prism_mcp_\S+)$/i)?.[1];
  const grant = token
    ? await c.env.DB.prepare(
        "SELECT user_id,family_id,scope FROM mcp_tokens WHERE token_hash=? AND shop_id=? AND resource=? AND expires_at>?",
      )
        .bind(
          await sha256(token),
          shop.id,
          `${mcpIssuer(c)}/mcp/${encodeURIComponent(shop.public_id)}`,
          new Date().toISOString(),
        )
        .first<{ user_id: string; family_id: string | null; scope: string }>()
    : null;
  const user = grant
    ? await c.env.DB.prepare("SELECT id,role,banned_at FROM users WHERE id=?")
        .bind(grant.user_id)
        .first<{
          id: string;
          role: "user" | "admin";
          banned_at: string | null;
        }>()
    : null;
  if (!user || user.banned_at) {
    c.header(
      "WWW-Authenticate",
      `Bearer resource_metadata="${mcpIssuer(c)}/.well-known/oauth-protected-resource/mcp/${encodeURIComponent(shop.public_id)}"`,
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
  const principal = await staffPrincipal(c, getShop(c), true);
  const canWrite =
    grant!.scope.split(" ").includes("prism:write") &&
    principal.staffRole !== "viewer";
  const server = createShopMcpServer(
    getShop(c),
    getShopDeps(c),
    c,
    grant!.family_id,
    canWrite,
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
