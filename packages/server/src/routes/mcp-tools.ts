import type { Context } from "hono";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { yuanOf } from "@prism/core";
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
import {
  toPlayerAssetsView,
  toSessionHistoryView,
  toSessionHistoryDetailView,
  toAssetDefinitionManagementView,
  toPricingEffectManagementView,
  toPricingConfigManagementView,
  toPresentManagementView,
  toBusinessItemManagementView,
  toBusinessItemOrderView,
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
const range = {
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
};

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

function dateRange(input: { from: string; to: string }) {
  const from = new Date(input.from);
  const to = new Date(input.to);
  if (from >= to) throw new Error("INVALID_REPORT_RANGE");
  return { from, to };
}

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

  registerShopTool(
    "read:resources",
    "get_shop_info",
    {
      description:
        "Read the authorized shop's identity, timezone and player entry settings.",
      inputSchema: {},
      annotations,
    },
    async (_input, { shop }) =>
      result({
        id: shop.public_id,
        name: shop.name,
        timeZone: shop.time_zone,
        autoRegister: !!shop.auto_register,
        cashierEnabled: !!shop.cashier_enabled,
        identityBindingRequired: !!shop.identity_binding_required,
      }),
  );

  registerShopTool(
    "read:players",
    "list_players",
    {
      description:
        "Search the shop's players by ID or display name. Balances are CNY yuan. Returns a paginated list without platform identity bindings.",
      inputSchema: {
        ...pagination,
        search: z.string().max(200).optional(),
        status: z.enum(["active", "disabled", "banned"]).optional(),
      },
      annotations,
    },
    async ({ limit, offset, search, status }, { queries }) => {
      const needle = search?.toLocaleLowerCase();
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
        "Read one shop player's status and wallet balance in CNY yuan.",
      inputSchema: { playerId: id },
      annotations,
    },
    async ({ playerId }, { queries }) => result(await readPlayer(queries, playerId)),
  );
  registerShopTool(
    "read:players",
    "get_player_assets",
    {
      description:
        "Read a player's asset holdings and paginated ledger. Currency quantities are CNY yuan.",
      inputSchema: { playerId: id, ...pagination },
      annotations,
    },
    async ({ playerId, limit, offset }, { queries }) => {
      await readPlayer(queries, playerId);
      const assets = await required(queries.getPlayerAssets)(playerId);
      return result({
        ...toPlayerAssetsView({
          ...assets,
          ledgerEntries: assets.ledgerEntries.slice(offset, offset + limit),
        }),
        ledgerPage: {
          total: assets.ledgerEntries.length,
          limit,
          offset,
          hasMore: offset + limit < assets.ledgerEntries.length,
        },
      });
    },
  );
  registerShopTool(
    "read:players",
    "list_player_sessions",
    {
      description:
        "Read a player's paginated session history. Monetary amounts are CNY yuan.",
      inputSchema: { playerId: id, ...pagination },
      annotations,
    },
    async ({ playerId, limit, offset }, { queries }) => {
      await readPlayer(queries, playerId);
      const sessions = await required(queries.getPlayerSessionHistory)(
        playerId,
      );
      return result({
        ...toSessionHistoryView(sessions.slice(offset, offset + limit)),
        page: {
          total: sessions.length,
          limit,
          offset,
          hasMore: offset + limit < sessions.length,
        },
      });
    },
  );
  registerShopTool(
    "read:players",
    "get_player_session",
    {
      description:
        "Read one player's session and its charge details. Amounts are CNY yuan.",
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
    "list_player_redemptions",
    {
      description:
        "Read a player's redemption history. Returns gift and code IDs, without usable redemption codes.",
      inputSchema: { playerId: id, ...pagination },
      annotations,
    },
    async ({ playerId, limit, offset }, { queries }) => {
      await readPlayer(queries, playerId);
      const records = await required(queries.listPlayerRedeemRecords)(playerId);
      return result(
        page(
          records.map((record) => ({
            codeId: record.codeId,
            presentId: record.presentId,
            presentName: record.presentName,
            redeemedAt: record.redeemedAt,
          })),
          limit,
          offset,
        ),
      );
    },
  );
  registerShopTool(
    "read:players",
    "list_active_sessions",
    {
      description:
        "Read paginated active billing sessions in the shop, optionally for one player.",
      inputSchema: { ...pagination, playerId: id.optional() },
      annotations,
    },
    async ({ limit, offset, playerId }, { queries }) => {
      const sessions = (await queries.listActiveSessions()).filter(
        (s) => !playerId || s.playerId === playerId,
      );
      return result(
        page(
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
      );
    },
  );
  registerShopTool(
    "read:players",
    "list_roster",
    {
      description:
        "Read where current players are grouped by resource or billing plan. Platform identity bindings are omitted.",
      inputSchema: {},
      annotations,
    },
    async (_input, { deps }) => {
      const roster = await deps.roster.list();
      return result({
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
    },
  );
  registerShopTool(
    "read:resources",
    "list_resource_occupancy",
    {
      description:
        "Read current resource occupancy and whether each occupant is being billed.",
      inputSchema: pagination,
      annotations,
    },
    async ({ limit, offset }, { deps }) =>
      result(page(await deps.occupancy.current(), limit, offset)),
  );
  registerShopTool(
    "read:resources",
    "list_occupancy_history",
    {
      description:
        "Read a resource's occupancy history before an optional ISO timestamp.",
      inputSchema: {
        resourceId: id,
        limit: pagination.limit,
        before: z.string().datetime({ offset: true }).optional(),
      },
      annotations,
    },
    async ({ resourceId, limit, before }, { deps }) =>
      result({
        history: await deps.occupancy.history(resourceId, {
          limit,
          ...(before ? { before: new Date(before) } : {}),
        }),
      }),
  );
  registerShopTool(
    "read:resources",
    "list_resources",
    {
      description:
        "Read paginated resource identities and billing bindings. Hardware credentials and connection configuration are omitted.",
      inputSchema: pagination,
      annotations,
    },
    async ({ limit, offset }, { shop }) => {
      const rows = await db
        .prepare(
          "SELECT id,public_id AS publicId,name,kind,enabled,resource_group_id AS groupId,pricing_config_override_id AS pricingConfigId,capacity FROM machines WHERE shop_id=? ORDER BY id LIMIT ? OFFSET ?",
        )
        .bind(shop.id, limit + 1, offset)
        .all();
      return result({
        resources: rows.results.slice(0, limit),
        page: { limit, offset, hasMore: rows.results.length > limit },
      });
    },
  );
  registerShopTool(
    "read:resources",
    "list_resource_groups",
    {
      description: "Read resource groups and their default billing plans.",
      inputSchema: pagination,
      annotations,
    },
    async ({ limit, offset }, { shop }) =>
      result(page(await listResourceGroups(db, shop.id), limit, offset)),
  );
  registerShopTool(
    "read:resources",
    "list_device_states",
    {
      description:
        "Read reported power and online states of shop devices. This sends no device commands.",
      inputSchema: pagination,
      annotations,
    },
    async ({ limit, offset }, { queries }) =>
      result(
        page(
          (await required(queries.listDeviceStates)()).map(toDeviceStateView),
          limit,
          offset,
        ),
      ),
  );
  registerShopTool(
    "read:resources",
    "list_machine_connections",
    {
      description: "Read HINATA IO machine connection status and timestamps.",
      inputSchema: pagination,
      annotations,
    },
    async ({ limit, offset }, { queries }) =>
      result(
        page(
          (await required(queries.listMachineConnections)()).map(
            toMachineConnectionView,
          ),
          limit,
          offset,
        ),
      ),
  );
  registerShopTool(
    "read:resources",
    "list_nodes",
    {
      description:
        "Read shop edge node names, kinds and enabled status. Credentials, channels and node configuration are omitted.",
      inputSchema: pagination,
      annotations,
    },
    async ({ limit, offset }, { shop }) =>
      result(
        page(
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
      ),
  );
  registerShopTool(
    "read:billing",
    "list_asset_definitions",
    {
      description:
        "Read asset definitions, activation windows and billing effects using the staff API representation.",
      inputSchema: pagination,
      annotations,
    },
    async ({ limit, offset }, { deps }) =>
      result(
        page(
          (await deps.staffAssetDefinitionCommands.listAssetDefinitions()).map(
            toAssetDefinitionManagementView,
          ),
          limit,
          offset,
        ),
      ),
  );
  registerShopTool(
    "read:billing",
    "list_pricing_effects",
    {
      description:
        "Read asset billing effects using the staff API representation.",
      inputSchema: pagination,
      annotations,
    },
    async ({ limit, offset }, { deps }) =>
      result(
        page(
          (await deps.staffPricingEffectCommands.listPricingEffects()).map(
            toPricingEffectManagementView,
          ),
          limit,
          offset,
        ),
      ),
  );
  registerShopTool(
    "read:billing",
    "list_pricing_configs",
    {
      description:
        "Read billing plans and rules using the pricing API representation. Provider monetary fields retain the pricing API's units.",
      inputSchema: pagination,
      annotations,
    },
    async ({ limit, offset }, { deps }) =>
      result(
        page(
          (await deps.staffPricingCommands.listPricingConfigs()).map(
            toPricingConfigManagementView,
          ),
          limit,
          offset,
        ),
      ),
  );
  registerShopTool(
    "read:billing",
    "list_pricing_changes",
    {
      description:
        "Read applied, pending and failed pricing changes. Uses the pricing history API's timestamp cursor.",
      inputSchema: {
        limit: pagination.limit,
        before: z.string().datetime({ offset: true }).optional(),
      },
      annotations,
    },
    async (input, { shop }) => result(await pricingTimeline(db, shop.id, input)),
  );
  registerShopTool(
    "read:billing",
    "get_pricing_change",
    {
      description:
        "Read a pricing change and its plan snapshot using the pricing API representation.",
      inputSchema: { changeId: id },
      annotations,
    },
    async ({ changeId }, { shop }) => {
      const detail = await pricingChangeDetail(db, shop.id, changeId);
      return result({
        entry: detail.entry,
        snapshot: {
          ...detail.snapshot,
          configs: detail.snapshot.configs.map(toPricingConfigManagementView),
        },
      });
    },
  );
  registerShopTool(
    "read:billing",
    "list_presents",
    {
      description:
        "Read gift definitions and asset grants using the staff API representation. No redemption code secrets are returned.",
      inputSchema: pagination,
      annotations,
    },
    async ({ limit, offset }, { deps }) =>
      result(
        page(
          (await deps.staffRedeemCommands.listPresents()).map(
            toPresentManagementView,
          ),
          limit,
          offset,
        ),
      ),
  );
  registerShopTool(
    "read:billing",
    "list_redemption_codes",
    {
      description:
        "Read paginated redemption code IDs, validity and usage counts. Usable code strings are omitted.",
      inputSchema: {
        ...pagination,
        presentId: id.optional(),
        usage: z.enum(["unused", "partial", "exhausted", "revoked"]).optional(),
        validity: z.enum(["valid", "pending", "expired"]).optional(),
      },
      annotations,
    },
    async (input, { deps }) => {
      const codes = await required(
        deps.staffRedeemQueries?.listRedeemCodesPage,
      )(input);
      return result({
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
    },
  );
  registerShopTool(
    "read:billing",
    "list_business_items",
    {
      description: "Read shop business items. Prices are CNY yuan.",
      inputSchema: pagination,
      annotations,
    },
    async ({ limit, offset }, { deps }) =>
      result(
        page(
          (await deps.staffBusinessItemCommands.listBusinessItems()).map(
            toBusinessItemManagementView,
          ),
          limit,
          offset,
        ),
      ),
  );
  registerShopTool(
    "read:billing",
    "list_business_orders",
    {
      description:
        "Read paginated business orders, optionally for one player. Prices are CNY yuan.",
      inputSchema: { ...pagination, playerId: id.optional() },
      annotations,
    },
    async ({ limit, offset, playerId }, { deps }) => {
      const orders = playerId
        ? await deps.repositories.businessItemOrders.listByPlayerId(playerId)
        : await deps.repositories.businessItemOrders.listAll();
      return result(page(orders.map(toBusinessItemOrderView), limit, offset));
    },
  );
  registerShopTool(
    "read:reports",
    "get_reports_summary",
    {
      description:
        "Read shop revenue and activity totals for an ISO timestamp range. Amounts are CNY yuan.",
      inputSchema: range,
      annotations,
    },
    async (input, { queries }) =>
      result(
        toStaffReportsSummaryView(
          await required(queries.getReportsSummary)(dateRange(input)),
        ),
      ),
  );
  registerShopTool(
    "read:reports",
    "get_reports_analytics",
    {
      description:
        "Read revenue and visit analytics for the last 7, 14 or 30 days, or a custom startDate/endDate of at most 366 days. Dates use the shop timezone. Applies dashboard report exclusions. Amounts are CNY yuan.",
      inputSchema: {
        days: z.union([z.literal(7), z.literal(14), z.literal(30)]).default(7),
        startDate: z.string().date().optional(),
        endDate: z.string().date().optional(),
      },
      annotations,
    },
    async ({ days, startDate, endDate }, { shop, queries }) => {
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
    },
  );
  registerShopTool(
    "read:reports",
    "list_checkouts",
    {
      description:
        "Read paginated checkout bills for an ISO timestamp range. Applies the dashboard's exclusions to active reports. Amounts follow the staff checkout API in CNY yuan.",
      inputSchema: {
        ...range,
        ...pagination,
        archive: z.enum(["active", "archived", "all"]).default("active"),
      },
      annotations,
    },
    async ({ limit, offset, archive, ...dates }, { shop, queries }) => {
      const records = await required(queries.listReportCheckouts)({
        ...dateRange(dates),
        archive,
        limit: limit + 1,
        offset,
        excludedPlayerIds:
          archive === "active" ? await reportExclusions(db, shop.id) : [],
      });
      return result({
        records: records.slice(0, limit),
        page: { limit, offset, hasMore: records.length > limit },
      });
    },
  );
  registerShopTool(
    "read:players",
    "list_player_checkouts",
    {
      description:
        "Read a player's complete paginated checkout history, including archived bills. Amounts are CNY yuan.",
      inputSchema: { playerId: id, ...pagination },
      annotations,
    },
    async ({ playerId, limit, offset }, { queries }) => {
      await readPlayer(queries, playerId);
      const records = await required(queries.listReportCheckouts)({
        playerId,
        archive: "all",
        limit: limit + 1,
        offset,
      });
      return result({
        records: records.slice(0, limit),
        page: { limit, offset, hasMore: records.length > limit },
      });
    },
  );
  registerShopTool(
    "read:reports",
    "get_checkout",
    {
      description:
        "Read a checkout bill and receipt by ID. Amounts follow the staff checkout API in CNY yuan.",
      inputSchema: { checkoutId: id },
      annotations,
    },
    async ({ checkoutId }, { queries }) => {
      const checkout = await required(queries.getReportCheckout)(checkoutId);
      if (!checkout) throw new Error("CHECKOUT_NOT_FOUND");
      return result(checkout);
    },
  );
  registerShopTool(
    "read:reports",
    "list_report_players",
    {
      description:
        "Read paginated per-player revenue reports for an ISO timestamp range. Amounts are CNY yuan.",
      inputSchema: { ...range, ...pagination },
      annotations,
    },
    async ({ limit, offset, ...dates }, { queries }) => {
      const rows = await required(queries.listReportPlayers)({
        ...dateRange(dates),
        limit: limit + 1,
        offset,
      });
      return result({
        players: rows.slice(0, limit).map(toStaffReportPlayerView),
        page: { limit, offset, hasMore: rows.length > limit },
      });
    },
  );
  registerShopTool(
    "read:reports",
    "list_settlements",
    {
      description:
        "Read paginated session settlements for an ISO timestamp range. Amounts are CNY yuan.",
      inputSchema: { ...range, ...pagination },
      annotations,
    },
    async ({ limit, offset, ...dates }, { queries }) => {
      const rows = await required(queries.listReportSettlements)({
        ...dateRange(dates),
        limit: limit + 1,
        offset,
      });
      return result({
        settlements: rows.slice(0, limit).map(toStaffReportSettlementView),
        page: { limit, offset, hasMore: rows.length > limit },
      });
    },
  );
  registerShopTool(
    "read:reports",
    "list_operation_events",
    {
      description:
        "Read paginated shop operation history with actors and resource names. Raw event payloads are omitted.",
      inputSchema: {
        limit: pagination.limit,
        before: id.optional(),
        playerId: id.optional(),
        resourceId: id.optional(),
        category: z
          .enum([
            "all",
            "checkout",
            "session",
            "wallet",
            "redeem",
            "device",
            "shop",
          ])
          .default("all"),
      },
      annotations,
    },
    async (input, { shop }) => {
      const history = await listShopOperationEvents(db, shop.id, input);
      return result({
        ...history,
        events: history.events.map(({ payload, ...event }) => event),
      });
    },
  );
  registerShopTool(
    "read:players",
    "preview_session_change",
    {
      description:
        "Preview which billing plans would start, stop or continue for a player. Does not change the session.",
      inputSchema: { playerId: id, pricingConfigId: id.optional() },
      annotations,
    },
    async (input, { deps, queries }) => {
      await readPlayer(queries, input.playerId);
      const preview = await deps.resourceBilling.preview(input);
      return result({
        pricingConfigId: preview.pricingConfigId,
        planName: preview.planName,
        revision: preview.revision,
        ...toBillingChangeView(preview),
      });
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
              startedAt: z.string().datetime({ offset: true }),
              endedAt: z.string().datetime({ offset: true }),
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
