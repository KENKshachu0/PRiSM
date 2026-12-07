import type { Context } from "hono";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  announcementCatalog,
  internalEventCatalog,
  yuanOf,
  type EventLogCategory,
} from "@prism/core";
import { simulateBilling } from "@prism/application";
import type {
  AppBindings,
  PrismAppDependencies,
  TenantShop,
} from "../bindings.js";
import { listResourceGroups } from "../resources/repository.js";
import { listNodes } from "../resources/nodes.js";
import { pricingTimeline, pricingChangeDetail } from "../pricing-changes.js";
import { listShopOperationEvents } from "../events/operation-history.js";
import {
  listUserMcpAuthorizations,
  revokeMcpAuthorizationById,
} from "../mcp-authorizations.js";
import {
  MCP_READ_PERMISSIONS,
  type McpPermission,
  type McpReadPermission,
} from "../mcp-permissions.js";
import { shopCodeSchema, type McpShopContext } from "./mcp.js";
import { reportExclusions } from "./shops/staff.js";
import { shopBindingPolicy } from "../resources/platform-identities.js";
import {
  toPlayerAssetsView,
  toPlayerCheckoutPreviewView,
  toSessionHistoryView,
  toSessionHistoryDetailView,
  toAssetDefinitionManagementView,
  toPricingEffectManagementView,
  toPricingConfigManagementView,
  toPresentManagementView,
  toStaffReportsSummaryView,
  toStaffReportsAnalyticsView,
  toStaffReportPlayerView,
  toStaffReportSettlementView,
  toDeviceStateView,
  toMachineConnectionView,
  toBillingChangeView,
} from "./shops/views.js";

const id = z.string().min(1).max(200);
const pagination = {
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
};
const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};
const isoDateTime = z.string().datetime({ offset: true });
const eventCategorySchema = z.enum([
  "all",
  "checkout",
  "session",
  "wallet",
  "redeem",
  "device",
  "shop",
]);

type ShopToolContext = {
  shop: TenantShop;
  deps: PrismAppDependencies;
  queries: PrismAppDependencies["staffQueries"];
};

function result(value: Record<string, unknown>) {
  const text = JSON.stringify(value);
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: JSON.parse(text) as Record<string, unknown>,
  };
}

function page<T>(items: readonly T[], limit: number, offset: number) {
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    limit,
    offset,
    hasMore: offset + limit < items.length,
  };
}

function required<T>(query: T | undefined): T {
  if (!query) throw new Error("QUERY_UNAVAILABLE");
  return query;
}

function dateRange(input: { from?: string; to?: string }) {
  if (!input.from || !input.to) throw new Error("INVALID_REPORT_RANGE");
  const from = new Date(input.from);
  const to = new Date(input.to);
  if (from >= to) throw new Error("INVALID_REPORT_RANGE");
  return { from, to };
}

type EventTypeCatalogItem = {
  name: string;
  label: string;
  category: EventLogCategory;
  kind: "attempt" | "fact" | "internal";
};

const EVENT_TYPE_CATALOG: readonly EventTypeCatalogItem[] = (() => {
  const seen = new Set<string>();
  const items: EventTypeCatalogItem[] = [];
  for (const entry of announcementCatalog) {
    if (entry.kind === "notice") continue;
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    items.push({
      name: entry.key,
      label: entry.logLabel ?? entry.label,
      category: entry.logCategory ?? "device",
      kind: entry.kind,
    });
  }
  for (const [name, entry] of Object.entries(internalEventCatalog)) {
    if (seen.has(name)) continue;
    seen.add(name);
    items.push({
      name,
      label: entry.label,
      category: entry.logCategory ?? "device",
      kind: "internal",
    });
  }
  return items;
})();

export function registerShopReadTools(
  server: McpServer,
  shopContext: McpShopContext,
  c: Context<AppBindings>,
  currentFamilyId: string | null,
  permissions: ReadonlySet<McpPermission> = new Set<McpPermission>(
    MCP_READ_PERMISSIONS,
  ),
) {
  const db = c.env.DB;
  const authUser = c.get("user")!;
  const userId = authUser.id;

  const registerShopTool = <Shape extends z.ZodRawShape>(
    permission: McpReadPermission,
    toolName: string,
    config: {
      description: string;
      inputSchema: Shape;
      annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint?: boolean;
        openWorldHint: boolean;
      };
    },
    handler: (
      input: z.output<z.ZodObject<Shape>>,
      ctx: ShopToolContext,
    ) => Promise<ReturnType<typeof result>>,
  ) => {
    if (!permissions.has(permission)) return;
    const inputSchema: z.ZodRawShape = {
      ...config.inputSchema,
      shopCode: shopCodeSchema,
    };
    server.registerTool(
      toolName,
      { ...config, inputSchema },
      async (args) => {
        const shopCode = shopCodeSchema.parse(
          (args as { shopCode?: unknown }).shopCode,
        );
        const { shop, deps } = await shopContext.resolveShop(shopCode);
        const parsed = z.object(config.inputSchema).parse(args);
        return handler(parsed, { shop, deps, queries: deps.staffQueries });
      },
    );
  };

  const registerUserTool = <Shape extends z.ZodRawShape>(
    permission: McpReadPermission,
    toolName: string,
    config: {
      description: string;
      inputSchema: Shape;
      annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint?: boolean;
        openWorldHint: boolean;
      };
    },
    handler: (
      input: z.output<z.ZodObject<Shape>>,
    ) => Promise<ReturnType<typeof result>>,
  ) => {
    if (!permissions.has(permission)) return;
    const inputSchema: z.ZodRawShape = config.inputSchema;
    server.registerTool(
      toolName,
      { ...config, inputSchema },
      async (args) => handler(args as z.output<z.ZodObject<Shape>>),
    );
  };

  async function readPlayer(
    queries: PrismAppDependencies["staffQueries"],
    playerId: string,
  ) {
    const [found] = await queries.listPlayers({ playerIds: [playerId] });
    if (!found) throw new Error("PLAYER_NOT_FOUND");
    return {
      id: found.id,
      displayName: found.displayName,
      status: found.status,
      walletTotal: yuanOf(found.walletTotal),
      activeSessionId: found.activeSessionId,
      hasUnpaidSession: found.hasUnpaidSession ?? false,
      paymentMode: found.paymentMode,
    };
  }

  // --- read:resources ---
  registerShopTool(
    "read:resources",
    "get_shop_info",
    {
      description:
        "Read the authorized shop's identity, timezone and player entry settings.",
      inputSchema: {},
      annotations,
    },
    async (_input, { shop }) => {
      const bindingPolicy = shopBindingPolicy(shop);
      return result({
        id: shop.public_id,
        name: shop.name,
        timeZone: shop.time_zone,
        autoRegister: !!shop.auto_register,
        cashierEnabled: !!shop.cashier_enabled,
        identityBindingRequired: !!shop.identity_binding_required,
        requiredBindingProviders: bindingPolicy.providers,
        requiredBindingMode: bindingPolicy.mode,
      });
    },
  );

  registerShopTool(
    "read:resources",
    "list_resources",
    {
      description:
        "Read shop resources, resource groups, current occupancy, device states, HINATA IO connections, or edge nodes via the `view` selector. Credentials and hardware configs are omitted. For historical occupancy or device logs, use list_events.",
      inputSchema: {
        view: z
          .enum([
            "resources",
            "groups",
            "occupancy",
            "states",
            "connections",
            "nodes",
          ])
          .default("resources"),
        ...pagination,
      },
      annotations,
    },
    async ({ view, limit, offset }, { shop, deps, queries }) => {
      switch (view) {
        case "resources": {
          const rows = await db
            .prepare(
              "SELECT id,public_id AS publicId,name,kind,enabled,resource_group_id AS groupId,pricing_config_override_id AS pricingConfigId,capacity FROM machines WHERE shop_id=? ORDER BY id LIMIT ? OFFSET ?",
            )
            .bind(shop.id, limit + 1, offset)
            .all();
          return result({
            view,
            resources: rows.results.slice(0, limit),
            page: { limit, offset, hasMore: rows.results.length > limit },
          });
        }
        case "groups":
          return result({
            view,
            ...page(await listResourceGroups(db, shop.id), limit, offset),
          });
        case "occupancy":
          return result({
            view,
            ...page(await deps.occupancy.current(), limit, offset),
          });
        case "states":
          return result({
            view,
            ...page(
              (await required(queries.listDeviceStates)()).map(toDeviceStateView),
              limit,
              offset,
            ),
          });
        case "connections":
          return result({
            view,
            ...page(
              (await required(queries.listMachineConnections)()).map(
                toMachineConnectionView,
              ),
              limit,
              offset,
            ),
          });
        case "nodes":
          return result({
            view,
            ...page(
              (await listNodes(db, shop.id)).map((node) => ({
                id: node.id,
                name: node.name,
                kind: node.kind,
                enabled: node.enabled,
                createdAt: node.createdAt,
                updatedAt: node.updatedAt,
              })),
              limit,
              offset,
            ),
          });
      }
    },
  );

  // --- read:players ---
  registerShopTool(
    "read:players",
    "list_players",
    {
      description:
        "List shop players. Set liveOnly=true to list currently active in-shop players with stay duration and session summaries; otherwise searches all registered players by ID, displayName, or status. Balances are CNY yuan; platform identity bindings are omitted.",
      inputSchema: {
        liveOnly: z.boolean().default(false),
        search: z.string().max(200).optional(),
        status: z.enum(["active", "disabled", "banned"]).optional(),
        ...pagination,
      },
      annotations,
    },
    async ({ liveOnly, search, status, limit, offset }, { shop, deps, queries }) => {
      const needle = search?.toLocaleLowerCase();
      if (liveOnly) {
        const players = (
          await deps.staffOperations.listLivePlayers({ summary: true })
        ).filter(
          (p) =>
            !needle ||
            p.playerId.toLocaleLowerCase().includes(needle) ||
            (p.displayName ?? "").toLocaleLowerCase().includes(needle),
        );
        return result({
          shop: { id: shop.public_id, name: shop.name, timeZone: shop.time_zone },
          total: players.length,
          limit,
          offset,
          hasMore: offset + limit < players.length,
          players: players.slice(offset, offset + limit).map((player) => ({
            playerId: player.playerId,
            displayName: player.displayName,
            walletTotal: player.walletTotal,
            stayDurationMinutes: player.stayDurationMinutes,
            sessions: player.sessions,
          })),
        });
      }
      const players = (await queries.listPlayers())
        .filter(
          (p) =>
            (!status || p.status === status) &&
            (!needle ||
              p.id.toLocaleLowerCase().includes(needle) ||
              p.displayName.toLocaleLowerCase().includes(needle)),
        )
        .sort((a, b) => a.id.localeCompare(b.id));
      return result(
        page(
          players.map((p) => ({
            id: p.id,
            displayName: p.displayName,
            status: p.status,
            walletTotal: yuanOf(p.walletTotal),
            activeSessionId: p.activeSessionId,
            hasUnpaidSession: p.hasUnpaidSession ?? false,
          })),
          limit,
          offset,
        ),
      );
    },
  );

  registerShopTool(
    "read:players",
    "get_player",
    {
      description:
        "Read one player's profile, wallet balance (CNY yuan), and current asset holdings (when includeAssets=true, default). Optionally include paginated session history (includeRecentSessions=true). For asset ledger, redemptions, or visit audit trail, use list_events(playerId=...).",
      inputSchema: {
        playerId: id,
        includeAssets: z.boolean().default(true),
        includeRecentSessions: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      },
      annotations,
    },
    async (
      { playerId, includeAssets, includeRecentSessions, limit, offset },
      { queries },
    ) => {
      const player = await readPlayer(queries, playerId);
      const out: Record<string, unknown> = { ...player };
      if (includeAssets) {
        const assets = await required(queries.getPlayerAssets)(playerId);
        const view = toPlayerAssetsView({ ...assets, ledgerEntries: [] });
        out.holdings = view.holdings;
      }
      if (includeRecentSessions) {
        const sessions = await required(queries.getPlayerSessionHistory)(
          playerId,
        );
        out.sessions = toSessionHistoryView(
          sessions.slice(offset, offset + limit),
        ).sessions;
        out.sessionsPage = {
          total: sessions.length,
          limit,
          offset,
          hasMore: offset + limit < sessions.length,
        };
      }
      return result(out);
    },
  );

  registerShopTool(
    "read:players",
    "get_player_session",
    {
      description:
        "Read one player's session and its detailed billing/charge breakdown. Monetary amounts are CNY yuan.",
      inputSchema: { playerId: id, sessionId: id },
      annotations,
    },
    async ({ playerId, sessionId }, { queries }) => {
      await readPlayer(queries, playerId);
      const session = await required(queries.getPlayerSessionHistoryDetail)(
        playerId,
        sessionId,
      );
      if (!session) throw new Error("SESSION_NOT_FOUND");
      return result(toSessionHistoryDetailView(session));
    },
  );

  registerShopTool(
    "read:players",
    "get_live_status",
    {
      description:
        "Read current in-shop player status: view='roster' groups current players by resource or billing plan; view='sessions' lists paginated active billing sessions (optionally filtered by playerId).",
      inputSchema: {
        view: z.enum(["roster", "sessions"]).default("roster"),
        playerId: id.optional(),
        ...pagination,
      },
      annotations,
    },
    async ({ view, playerId, limit, offset }, { deps, queries }) => {
      if (view === "roster") {
        const roster = await deps.roster.list();
        return result({
          view,
          total: roster.total,
          groups: roster.groups.map((group) => ({
            ...group,
            members: group.members.map((member) => ({
              playerId: member.playerId,
              displayName: member.displayName,
              since: member.since,
            })),
          })),
        });
      }
      const sessions = (await queries.listActiveSessions()).filter(
        (s) => !playerId || s.playerId === playerId,
      );
      return result({
        view,
        ...page(
          sessions.map((s) => ({
            id: s.id,
            playerId: s.playerId,
            playerDisplayName: s.playerDisplayName,
            startedAt: s.startedAt,
            endedAt: s.endedAt ?? null,
            elapsedMinutes: s.elapsedMinutes,
            label: s.label,
            pricingConfigId: s.pricingConfigId ?? null,
          })),
          limit,
          offset,
        ),
      });
    },
  );

  registerShopTool(
    "read:players",
    "preview_player_action",
    {
      description:
        "Preview a player action without mutating state: action='checkout' estimates checkout total and receipt (CNY yuan); action='session_change' previews which billing plans would start, stop, or continue and returns expectedRevision.",
      inputSchema: {
        action: z.enum(["checkout", "session_change"]),
        playerId: id,
        pricingConfigId: id.optional(),
      },
      annotations,
    },
    async ({ action, playerId, pricingConfigId }, { deps, queries }) => {
      await readPlayer(queries, playerId);
      if (action === "checkout") {
        return result(
          toPlayerCheckoutPreviewView(
            await deps.staffCheckoutCommands.previewCheckout({ playerId }),
          ),
        );
      }
      const preview = await deps.resourceBilling.preview({
        playerId,
        ...(pricingConfigId ? { pricingConfigId } : {}),
      });
      return result({
        pricingConfigId: preview.pricingConfigId,
        planName: preview.planName,
        revision: preview.revision,
        ...toBillingChangeView(preview),
      });
    },
  );

  // --- read:billing ---
  registerShopTool(
    "read:billing",
    "list_billing_catalog",
    {
      description:
        "Read shop billing definitions and gift catalogs via `kind`: asset_definitions, pricing_effects, pricing_configs, pricing_changes (pass changeId for a single change snapshot, or before cursor for timeline), presents, or redemption_codes (usable code strings are omitted).",
      inputSchema: {
        kind: z.enum([
          "asset_definitions",
          "pricing_effects",
          "pricing_configs",
          "pricing_changes",
          "presents",
          "redemption_codes",
        ]),
        changeId: id.optional(),
        before: isoDateTime.optional(),
        presentId: id.optional(),
        usage: z.enum(["unused", "partial", "exhausted", "revoked"]).optional(),
        validity: z.enum(["valid", "pending", "expired"]).optional(),
        ...pagination,
      },
      annotations,
    },
    async (
      { kind, changeId, before, presentId, usage, validity, limit, offset },
      { shop, deps },
    ) => {
      switch (kind) {
        case "asset_definitions":
          return result({
            kind,
            ...page(
              (await deps.staffAssetDefinitionCommands.listAssetDefinitions()).map(
                toAssetDefinitionManagementView,
              ),
              limit,
              offset,
            ),
          });
        case "pricing_effects":
          return result({
            kind,
            ...page(
              (await deps.staffPricingEffectCommands.listPricingEffects()).map(
                toPricingEffectManagementView,
              ),
              limit,
              offset,
            ),
          });
        case "pricing_configs":
          return result({
            kind,
            ...page(
              (await deps.staffPricingCommands.listPricingConfigs()).map(
                toPricingConfigManagementView,
              ),
              limit,
              offset,
            ),
          });
        case "pricing_changes": {
          if (changeId) {
            const detail = await pricingChangeDetail(db, shop.id, changeId);
            return result({
              kind,
              entry: detail.entry,
              snapshot: {
                ...detail.snapshot,
                configs: detail.snapshot.configs.map(
                  toPricingConfigManagementView,
                ),
              },
            });
          }
          return result({
            kind,
            ...(await pricingTimeline(db, shop.id, { limit, before })),
          });
        }
        case "presents":
          return result({
            kind,
            ...page(
              (await deps.staffRedeemCommands.listPresents()).map(
                toPresentManagementView,
              ),
              limit,
              offset,
            ),
          });
        case "redemption_codes": {
          const codes = await required(
            deps.staffRedeemQueries?.listRedeemCodesPage,
          )({ limit, offset, presentId, usage, validity });
          return result({
            kind,
            total: codes.total,
            hasMore: codes.hasMore,
            codes: codes.codes.map((code) => ({
              id: code.id,
              presentId: code.presentId,
              activeAt: code.activeAt,
              expiresAt: code.expiresAt,
              maxUseCount: code.maxUseCount,
              usageCount: code.usageCount ?? 0,
            })),
          });
        }
      }
    },
  );

  registerShopTool(
    "read:billing",
    "simulate_billing",
    {
      description:
        "Estimate arbitrary sessions using the shop's current billing plans. Excludes player assets and historical payments. Amounts are CNY yuan. Does not create or settle sessions.",
      inputSchema: {
        sessions: z
          .array(
            z.object({
              startedAt: isoDateTime,
              endedAt: isoDateTime,
              pricingConfigId: id,
            }),
          )
          .min(1)
          .max(30),
      },
      annotations,
    },
    async ({ sessions }, { shop, deps }) =>
      result(
        await simulateBilling({
          sessions,
          pricingConfigs: await deps.staffPricingCommands.listPricingConfigs(),
          timeZone: shop.time_zone,
        }),
      ),
  );

  // --- read:reports (including unified event search) ---
  registerShopTool(
    "read:reports",
    "list_events",
    {
      description:
        "Unified audit and event search across all shop events (checkouts, sessions, wallet/asset adjustments, redemptions/purchases, occupancy, device commands, and shop/player changes). Returns human-readable display details and self-declared structured effects without raw payloads. Call list_event_types to discover exact event names.",
      inputSchema: {
        category: eventCategorySchema.default("all"),
        scope: z.enum(["all", "non_resource", "resource"]).default("all"),
        names: z.array(id).max(50).optional(),
        capability: id.optional(),
        playerId: id.optional(),
        resourceId: id.optional(),
        onlyEffects: z.boolean().optional(),
        from: isoDateTime.optional(),
        to: isoDateTime.optional(),
        limit: pagination.limit,
        before: id.optional(),
      },
      annotations,
    },
    async (input, { shop }) => {
      const history = await listShopOperationEvents(db, shop.id, input);
      return result({
        ...history,
        events: history.events.map(({ payload: _payload, ...event }) => event),
      });
    },
  );

  registerUserTool(
    "read:reports",
    "list_event_types",
    {
      description:
        "List known shop event names, labels, and log categories for filtering list_events.",
      inputSchema: {
        category: eventCategorySchema.default("all"),
      },
      annotations,
    },
    async ({ category }) => {
      const filtered =
        category === "all"
          ? EVENT_TYPE_CATALOG
          : EVENT_TYPE_CATALOG.filter((item) => item.category === category);
      return result({
        categories: ["checkout", "session", "wallet", "redeem", "device", "shop"],
        total: filtered.length,
        events: filtered,
      });
    },
  );

  registerShopTool(
    "read:reports",
    "get_reports",
    {
      description:
        "Read shop revenue and activity reports via `view`: 'analytics' (last 7/14/30 days or startDate/endDate up to 366 days, applies dashboard exclusions), 'summary' (ISO from/to totals), 'players' (paginated per-player revenue for ISO from/to), or 'settlements' (paginated session settlements for ISO from/to). Amounts are CNY yuan.",
      inputSchema: {
        view: z
          .enum(["analytics", "summary", "players", "settlements"])
          .default("analytics"),
        days: z.union([z.literal(7), z.literal(14), z.literal(30)]).default(7),
        startDate: z.string().date().optional(),
        endDate: z.string().date().optional(),
        from: isoDateTime.optional(),
        to: isoDateTime.optional(),
        ...pagination,
      },
      annotations,
    },
    async (
      { view, days, startDate, endDate, from, to, limit, offset },
      { shop, queries },
    ) => {
      if (view === "analytics") {
        if (startDate || endDate) {
          if (!startDate || !endDate) throw new Error("INVALID_REPORT_RANGE");
          const span =
            (Date.parse(endDate) - Date.parse(startDate)) / 86400000 + 1;
          if (span < 1 || span > 366) throw new Error("INVALID_REPORT_RANGE");
        }
        return result(
          toStaffReportsAnalyticsView(
            await required(queries.getReportsAnalytics)({
              days,
              ...(startDate ? { startDate, endDate } : {}),
              timeZone: shop.time_zone,
              excludedPlayerIds: await reportExclusions(db, shop.id),
            }),
          ),
        );
      }
      const window = dateRange({ from, to });
      if (view === "summary") {
        return result(
          toStaffReportsSummaryView(
            await required(queries.getReportsSummary)(window),
          ),
        );
      }
      if (view === "players") {
        const rows = await required(queries.listReportPlayers)({
          ...window,
          limit: limit + 1,
          offset,
        });
        return result({
          view,
          players: rows.slice(0, limit).map(toStaffReportPlayerView),
          page: { limit, offset, hasMore: rows.length > limit },
        });
      }
      const rows = await required(queries.listReportSettlements)({
        ...window,
        limit: limit + 1,
        offset,
      });
      return result({
        view,
        settlements: rows.slice(0, limit).map(toStaffReportSettlementView),
        page: { limit, offset, hasMore: rows.length > limit },
      });
    },
  );

  registerShopTool(
    "read:reports",
    "query_checkouts",
    {
      description:
        "Read settled checkout bills in CNY yuan. Pass checkoutId for one bill & receipt, playerId for a player's paginated checkout history (defaults to archive='all'), or ISO from/to for a shop-wide date range (defaults to archive='active' with dashboard exclusions).",
      inputSchema: {
        checkoutId: id.optional(),
        playerId: id.optional(),
        from: isoDateTime.optional(),
        to: isoDateTime.optional(),
        archive: z.enum(["active", "archived", "all"]).optional(),
        ...pagination,
      },
      annotations,
    },
    async (
      { checkoutId, playerId, from, to, archive, limit, offset },
      { shop, queries },
    ) => {
      if (checkoutId) {
        const checkout = await required(queries.getReportCheckout)(checkoutId);
        if (!checkout) throw new Error("CHECKOUT_NOT_FOUND");
        return result(checkout);
      }
      if (playerId) {
        await readPlayer(queries, playerId);
        const effectiveArchive = archive ?? "all";
        const rangeParams = from || to ? dateRange({ from, to }) : {};
        const records = await required(queries.listReportCheckouts)({
          playerId,
          ...rangeParams,
          archive: effectiveArchive,
          limit: limit + 1,
          offset,
        });
        return result({
          records: records.slice(0, limit),
          page: { limit, offset, hasMore: records.length > limit },
        });
      }
      const effectiveArchive = archive ?? "active";
      const records = await required(queries.listReportCheckouts)({
        ...dateRange({ from, to }),
        archive: effectiveArchive,
        limit: limit + 1,
        offset,
        excludedPlayerIds:
          effectiveArchive === "active"
            ? await reportExclusions(db, shop.id)
            : [],
      });
      return result({
        records: records.slice(0, limit),
        page: { limit, offset, hasMore: records.length > limit },
      });
    },
  );

  // --- manage:authorizations ---
  registerUserTool(
    "manage:authorizations",
    "list_mcp_authorizations",
    {
      description:
        "List your active MCP authorizations across your shops and their access/refresh expiration status. No token material or hashes are returned.",
      inputSchema: {},
      annotations,
    },
    async () =>
      result({
        authorizations: (
          await listUserMcpAuthorizations(db, authUser, {
            includeInactive: false,
          })
        ).map((item) => ({ ...item, current: item.id === currentFamilyId })),
      }),
  );

  registerUserTool(
    "manage:authorizations",
    "revoke_mcp_authorization",
    {
      description:
        "Revoke one of your MCP authorizations, including its access and refresh tokens. Revoking the current authorization disconnects this client. Use only when the user asks to disconnect an authorization.",
      inputSchema: { authorizationId: id },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ authorizationId }) => {
      await revokeMcpAuthorizationById(
        db,
        userId,
        authorizationId,
        "user_revoked",
      );
      return result({
        revoked: true,
        authorizationId,
        current: authorizationId === currentFamilyId,
      });
    },
  );
}
