import { Hono, type Context } from "hono";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { centsOfInteger, yuanOf } from "@prism/core";
import type { AppBindings, TenantShop } from "../bindings.js";
import { errorResponse } from "../http-errors.js";
import { jsonError } from "../http.js";
import {
  hasWritePermission,
  MCP_WRITE_PERMISSIONS,
  type McpPermission,
  type McpWritePermission,
} from "../mcp-permissions.js";
import { shopCodeSchema, type McpShopContext } from "./mcp.js";
import { shopRouter } from "./shops/index.js";
import { merchantResourceActionRouter } from "./platform/resource-session.js";
import { runPlayerOperation } from "./shops/player-operation.js";
import { actionSchema } from "./platform/resource-actions.js";
import { merchantResourceRouter } from "./platform/merchant-resources.js";
import { merchantResourceGroupRouter } from "./platform/merchant-resource-groups.js";

const id = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value !== "." && value !== "..", "Invalid path ID");
const name = z.string().trim().min(1).max(200);
const date = z.string().datetime({ offset: true }).nullable().optional();
const metadata = z.record(z.unknown()).optional();
const grant = z.object({
  assetType: id,
  assetCode: id,
  amount: z.number().finite().positive(),
  mergeStrategy: z.enum(["stack", "extend-time", "replace"]).default("stack"),
  activeAt: date,
  expiresAt: date,
  durationMs: z.number().int().positive().optional(),
});
const relations = z
  .object({ requires: z.array(id).max(50), conflicts: z.array(id).max(50) })
  .optional();
const pricing = {
  name,
  enabled: z.boolean(),
  provider: z.record(z.unknown()),
  relations,
};
const segment = encodeURIComponent;

type WriteRequest = {
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
  resourceId?: string;
};

type WriteShopContext = {
  shop: TenantShop;
  base: string;
};

/** Call fixed normal API entrypoints with the authenticated MCP user, never caller-supplied credentials. */
export function registerShopWriteTools(
  server: McpServer,
  c: Context<AppBindings>,
  shopContext: McpShopContext,
  permissions: ReadonlySet<McpPermission> = new Set<McpPermission>(
    MCP_WRITE_PERMISSIONS,
  ),
) {
  if (!hasWritePermission(permissions)) return;
  const api = new Hono<AppBindings>();
  api.onError((error, inner) => errorResponse(inner, error, "mcp"));
  api.use("*", async (inner, next) => {
    inner.set("user", c.get("user"));
    inner.set("sessionId", null);
    await next();
  });
  api.route("/api/v1/shops/:shopCode", shopRouter);
  api.route("/api/v1/merchant", merchantResourceActionRouter);
  api.route("/api/v1/merchant", merchantResourceRouter);
  api.route("/api/v1/merchant", merchantResourceGroupRouter);

  function register<Shape extends z.ZodRawShape>(
    permission: McpWritePermission,
    toolName: string,
    description: string,
    fields: Shape,
    build: (
      input: z.output<z.ZodObject<Shape>>,
      ctx: WriteShopContext,
    ) => WriteRequest,
  ) {
    if (!permissions.has(permission)) return;
    const inputSchema: z.ZodRawShape = {
      ...fields,
      shopCode: shopCodeSchema,
      operationId: z.string().uuid(),
    };
    server.registerTool(
      toolName,
      {
        description: `${description} Requires prism:write and a writable staff role. Supply a UUID operationId and reuse it for an identical retry. Use get_operation_status if the outcome is uncertain.`,
        inputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: toolName === "request_device_action",
        },
      },
      async (args) => {
        const shopCode = shopCodeSchema.parse(
          (args as { shopCode?: unknown }).shopCode,
        );
        const { shop } = await shopContext.resolveShop(shopCode, {
          write: true,
        });
        const operationId = z.string().uuid().parse(args.operationId);
        const input = z.object(fields).parse(args);
        const base = `/api/v1/shops/${segment(shop.public_id)}`;
        const target = build(input, { shop, base });
        const response = await runPlayerOperation(
          c,
          shop.id,
          `mcp/${toolName}`,
          { ...input, operationId },
          async () => {
            if (target.resourceId) {
              const resource = await c.env.DB.prepare(
                "SELECT shop_id FROM machines WHERE id=?",
              )
                .bind(target.resourceId)
                .first<{ shop_id: string }>();
              if (!resource || resource.shop_id !== shop.id)
                jsonError(
                  404,
                  "Resource not found in the authorized shop",
                  "DEVICE_NOT_FOUND",
                );
            }
            // API entrypoints with their own idempotency guard receive a distinct inner ID.
            // The outer guard records the complete request and reply for every MCP mutation.
            const nestedGuard = [
              "adjust_wallet",
              "grant_player_assets",
              "checkout_player",
              "override_player_checkout",
              "recharge_and_checkout_player",
              "checkout_all_players",
              "request_device_action",
            ].includes(toolName);
            const body = {
              ...target.body,
              ...(nestedGuard ? { operationId: crypto.randomUUID() } : {}),
            };
            const request = new Request(
              `https://prism.internal${target.path}`,
              {
                method: target.method,
                headers: {
                  "content-type": "application/json",
                  "x-prism-client-id": "mcp",
                },
                body: JSON.stringify(body),
              },
            );
            const reply = await api.fetch(
              request,
              c.env,
              (() => {
                try {
                  return c.executionCtx;
                } catch {
                  return undefined;
                }
              })(),
            );
            if (toolName === "adjust_wallet" && reply.ok) {
              const result = (await reply.json()) as {
                balanceBefore: number;
                balanceAfter: number;
                holdings: Array<
                  Record<string, unknown> & {
                    assetType: string;
                    quantity: number;
                  }
                >;
                assetLedgerEntries: Array<
                  Record<string, unknown> & { assetType: string; delta: number }
                >;
              };
              return Response.json(
                {
                  ...result,
                  holdings: result.holdings.map((holding) => ({
                    ...holding,
                    quantity:
                      holding.assetType === "currency"
                        ? yuanOf(centsOfInteger(holding.quantity))
                        : holding.quantity,
                  })),
                  assetLedgerEntries: result.assetLedgerEntries.map(
                    (entry) => ({
                      ...entry,
                      delta:
                        entry.assetType === "currency"
                          ? yuanOf(centsOfInteger(entry.delta))
                          : entry.delta,
                    }),
                  ),
                  balanceBefore: yuanOf(
                    centsOfInteger(Number(result.balanceBefore)),
                  ),
                  balanceAfter: yuanOf(
                    centsOfInteger(Number(result.balanceAfter)),
                  ),
                },
                { status: reply.status },
              );
            }
            return reply;
          },
        );
        const result = {
          operationId,
          status: response.status,
          replayed:
            response.headers.get("x-prism-operation-replayed") === "true",
          data: await response.json(),
        };
        return {
          isError: !response.ok,
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      },
    );
  }

  register(
    "write:players",
    "create_player",
    "Create a player using normal registration defaults.",
    { displayName: name },
    (input, { base }) => ({
      method: "POST",
      path: `${base}/staff/players`,
      body: input,
    }),
  );
  register(
    "write:players",
    "set_player_status",
    "Activate or disable a shop player.",
    { playerId: id, status: z.enum(["active", "disabled"]) },
    ({ playerId, ...body }, { base }) => ({
      method: "PATCH",
      path: `${base}/staff/players/${segment(playerId)}/status`,
      body,
    }),
  );
  register(
    "write:players",
    "bind_player_identity",
    "Bind a platform identity to a player.",
    { playerId: id, provider: name, subject: name },
    ({ playerId, ...body }, { base }) => ({
      method: "POST",
      path: `${base}/staff/players/${segment(playerId)}/identities`,
      body,
    }),
  );
  register(
    "write:players",
    "unbind_player_identity",
    "Remove a player's exact platform identity binding.",
    { playerId: id, provider: name, subject: name },
    ({ playerId, ...body }, { base }) => ({
      method: "DELETE",
      path: `${base}/staff/players/${segment(playerId)}/identities`,
      body,
    }),
  );
  register(
    "write:players",
    "adjust_wallet",
    "Add or deduct wallet balance. amount is signed CNY yuan, positive additions follow the staff API's free balance default. A reason is required.",
    {
      playerId: id,
      amount: z
        .number()
        .finite()
        .refine((value) => value !== 0),
      reason: name,
    },
    ({ playerId, ...body }, { base }) => ({
      method: "POST",
      path: `${base}/staff/players/${segment(playerId)}/wallet/adjustment`,
      body,
    }),
  );
  register(
    "write:players",
    "grant_player_assets",
    "Grant assets to a player. Currency grant amounts are CNY yuan.",
    { playerId: id, grants: z.array(grant).min(1).max(100), reason: name },
    ({ playerId, ...body }, { base }) => ({
      method: "POST",
      path: `${base}/staff/players/${segment(playerId)}/assets/grants`,
      body,
    }),
  );
  register(
    "write:players",
    "adjust_player_assets",
    "Adjust asset holdings with signed natural quantities, using CNY yuan for currency.",
    {
      playerId: id,
      adjustments: z
        .array(
          z.object({
            holdingId: id.optional(),
            assetType: id,
            assetCode: id,
            quantityDelta: z.number().finite(),
            reason: name,
            activeAt: date,
            expiresAt: date,
          }),
        )
        .min(1)
        .max(100),
    },
    ({ playerId, ...body }, { base }) => ({
      method: "POST",
      path: `${base}/staff/players/${segment(playerId)}/assets/adjustments`,
      body,
    }),
  );
  register(
    "write:sessions",
    "start_player_session",
    "Activate a billing plan. Use preview_session_change first to obtain expectedRevision.",
    { playerId: id, pricingConfigId: id, expectedRevision: z.string() },
    ({ playerId, ...body }, { base }) => ({
      method: "POST",
      path: `${base}/staff/players/${segment(playerId)}/session/start`,
      body,
    }),
  );
  register(
    "write:sessions",
    "stop_player_session",
    "Stop one player's billing session.",
    { playerId: id, sessionId: id },
    ({ playerId, sessionId }, { base }) => ({
      method: "POST",
      path: `${base}/staff/players/${segment(playerId)}/sessions/${segment(sessionId)}/stop`,
    }),
  );
  register(
    "write:sessions",
    "checkout_player",
    "Settle a player's outstanding sessions using the normal checkout rules and wallet balance.",
    { playerId: id },
    ({ playerId }, { base }) => ({
      method: "POST",
      path: `${base}/staff/players/${segment(playerId)}/checkout/confirm`,
    }),
  );
  register(
    "write:sessions",
    "override_player_checkout",
    "Settle a player at an explicitly overridden final CNY yuan amount with a reason.",
    {
      playerId: id,
      finalTotal: z.number().finite().nonnegative(),
      reason: name,
    },
    ({ playerId, ...body }, { base }) => ({
      method: "POST",
      path: `${base}/staff/players/${segment(playerId)}/checkout/override`,
      body,
    }),
  );
  register(
    "write:sessions",
    "recharge_and_checkout_player",
    "Add paid balance and settle the player in one normal atomic checkout transaction. amount is CNY yuan.",
    { playerId: id, amount: z.number().finite().positive() },
    ({ playerId, ...body }, { base }) => ({
      method: "POST",
      path: `${base}/staff/players/${segment(playerId)}/checkout/recharge`,
      body,
    }),
  );
  register(
    "write:sessions",
    "set_checkout_archived",
    "Archive or restore a checkout in reports.",
    { checkoutId: id, archived: z.boolean() },
    ({ checkoutId, ...body }, { base }) => ({
      method: "POST",
      path: `${base}/staff/reports/checkouts/${segment(checkoutId)}/archive`,
      body,
    }),
  );
  register(
    "write:players",
    "set_player_report_options",
    "Change a player's report exclusion and privacy options.",
    {
      playerId: id,
      excludeFromReports: z.boolean().optional(),
      privacyMode: z.boolean().optional(),
    },
    ({ playerId, ...body }, { base }) => ({
      method: "PUT",
      path: `${base}/staff/players/${segment(playerId)}/options`,
      body,
    }),
  );
  register(
    "write:resources",
    "set_report_settings",
    "Set the effective stay cap in hours using the report API. Owner permission is required.",
    { stayCapHours: z.number().int().positive() },
    (body, { base }) => ({
      method: "PUT",
      path: `${base}/staff/reports/settings`,
      body,
    }),
  );
  register(
    "write:sessions",
    "checkout_all_players",
    "Settle all active players using normal per-player checkout rules. This operation can partially complete, so inspect its operation status and bills if the outcome is uncertain.",
    {},
    (_input, { base }) => ({
      method: "POST",
      path: `${base}/staff/sessions/active/checkout`,
    }),
  );
  register(
    "write:resources",
    "update_shop_settings",
    "Update shop entry, privacy and cashier settings. Owner permission is required.",
    {
      autoRegister: z.boolean(),
      botContact: z.string().max(500),
      identityBindingRequired: z.boolean().optional(),
      cashierEnabled: z.boolean().optional(),
      cashierResourceId: id.nullable().optional(),
      privacyModeEnabled: z.boolean().optional(),
      locationEnabled: z.boolean().optional(),
      checkinGeo: z.boolean().optional(),
      checkoutGeo: z.boolean().optional(),
      machineGeo: z.boolean().optional(),
    },
    (body, { base }) => ({ method: "PUT", path: `${base}/settings`, body }),
  );
  const resourceFields = {
    name,
    kind: z.enum(["machine", "door"]),
    enabled: z.boolean(),
    aliases: z.array(name).max(32),
    resourceGroupId: id.nullable().optional(),
    pricingConfigOverrideId: id.nullable().optional(),
    capacity: z.number().int().min(0).max(16).optional(),
  };
  register(
    "write:resources",
    "create_resource",
    "Create a resource identity, capacity and billing binding. Hardware connections can be configured through the merchant UI.",
    resourceFields,
    (body, { shop }) => ({
      method: "POST",
      path: "/api/v1/merchant/machines",
      body: { ...body, shopId: shop.id },
    }),
  );
  register(
    "write:resources",
    "update_resource",
    "Update a resource's name, kind, enabled flag, aliases, capacity and billing binding. Supply the intended full name/kind/enabled/aliases values.",
    { resourceId: id, ...resourceFields },
    ({ resourceId, ...body }, { shop }) => ({
      method: "PATCH",
      path: `/api/v1/merchant/machines/${segment(resourceId)}`,
      body: { ...body, shopId: shop.id },
      resourceId,
    }),
  );
  register(
    "write:resources",
    "delete_resource",
    "Delete an unused resource. The normal API rejects resources with usage history.",
    { resourceId: id },
    ({ resourceId }) => ({
      method: "DELETE",
      path: `/api/v1/merchant/machines/${segment(resourceId)}`,
      resourceId,
    }),
  );
  register(
    "write:resources",
    "create_resource_group",
    "Create a resource group and its default billing plan.",
    {
      name,
      enabled: z.boolean().default(true),
      defaultPricingConfigId: id.nullable().default(null),
    },
    (body, { shop }) => ({
      method: "POST",
      path: "/api/v1/merchant/resource-groups",
      body: { ...body, shopId: shop.id },
    }),
  );
  register(
    "write:resources",
    "update_resource_group",
    "Update a resource group and its default billing plan.",
    {
      groupId: id,
      name: name.optional(),
      enabled: z.boolean().optional(),
      defaultPricingConfigId: id.nullable().optional(),
    },
    ({ groupId, ...body }, { shop }) => ({
      method: "PATCH",
      path: `/api/v1/merchant/resource-groups/${segment(groupId)}`,
      body: { ...body, shopId: shop.id },
    }),
  );
  register(
    "write:resources",
    "delete_resource_group",
    "Delete an unused non-default resource group.",
    { groupId: id },
    ({ groupId }, { shop }) => ({
      method: "DELETE",
      path: `/api/v1/merchant/resource-groups/${segment(groupId)}?shopId=${segment(shop.id)}`,
    }),
  );
  register(
    "write:sessions",
    "register_cashier_profile",
    "Register a cashier card profile using its card kind and UID.",
    {
      displayName: name,
      card: z.object({ kind: z.enum(["type-a", "felica"]), uid: name }),
    },
    (body, { base }) => ({
      method: "POST",
      path: `${base}/cashier/register`,
      body,
    }),
  );
  register(
    "write:sessions",
    "start_cashier_visit",
    "Start the cashier-associated player's visit using the configured cashier resource.",
    { playerId: id },
    ({ playerId }, { base }) => ({
      method: "POST",
      path: `${base}/cashier/profiles/${segment(playerId)}/entry`,
    }),
  );
  register(
    "write:sessions",
    "settle_cashier_checkout",
    "Record an external payment and settle a cashier visit against its preview. expectedTotal is CNY yuan.",
    {
      playerId: id,
      method: z.enum(["wechat", "alipay", "cash", "other"]),
      previewedAt: z.string().datetime({ offset: true }),
      expectedTotal: z.number().finite().nonnegative(),
      sessionIds: z.array(id).min(1).max(100),
    },
    ({ playerId, ...body }, { base }) => ({
      method: "POST",
      path: `${base}/cashier/profiles/${segment(playerId)}/checkout/confirm`,
      body,
    }),
  );

  register(
    "write:billing",
    "save_asset_definition",
    "Create or update an asset definition.",
    {
      assetType: id,
      assetCode: id,
      name,
      stackable: z.boolean().default(true),
      pricingEffectId: id.nullable().optional(),
      activeAt: date,
      expiresAt: date,
      metadata,
    },
    ({ assetType, assetCode, ...body }, { base }) => ({
      method: "PUT",
      path: `${base}/staff/asset-definitions/${segment(assetType)}/${segment(assetCode)}`,
      body,
    }),
  );
  register(
    "write:billing",
    "save_pricing_effect",
    "Create or update an asset pricing effect using the staff API representation.",
    {
      effectId: id,
      name,
      type: z.enum(["free", "discount", "percentage-discount", "surcharge"]),
      scope: z.enum(["session", "unified"]),
      value: z.number().finite().nullable().optional(),
      consumable: z.boolean(),
      limitPerDay: z.number().int().positive().nullable().optional(),
      activeAt: date,
      expiresAt: date,
      config: z.record(z.unknown()).optional(),
    },
    ({ effectId, ...body }, { base }) => ({
      method: "PUT",
      path: `${base}/staff/pricing-effects/${segment(effectId)}`,
      body,
    }),
  );
  register(
    "write:billing",
    "create_pricing_config",
    "Create a billing plan. Provider fields use the same units and schema as the pricing API.",
    { kind: z.enum(["time.priority", "time.cap", "charge.fixed"]), ...pricing },
    (body, { base }) => ({ method: "POST", path: `${base}/pricing`, body }),
  );
  register(
    "write:billing",
    "update_pricing_config",
    "Update a billing plan and synchronize its pricing history.",
    { pricingConfigId: id, ...pricing },
    ({ pricingConfigId, ...body }, { base }) => ({
      method: "PATCH",
      path: `${base}/pricing/${segment(pricingConfigId)}`,
      body,
    }),
  );
  register(
    "write:billing",
    "save_pricing_change",
    "Create or update a scheduled pricing change. Null effectiveAt applies a new change immediately. Plan provider fields follow the pricing API.",
    {
      changeId: id.optional(),
      effectiveAt: date,
      plans: z
        .array(
          z.object({
            id,
            kind: z.enum(["time.priority", "time.cap", "charge.fixed"]),
            ...pricing,
            status: z.enum(["active", "archived"]).optional(),
          }),
        )
        .max(200),
      bindings: z
        .object({
          groups: z.record(id.nullable()).optional(),
          resources: z.record(id.nullable()).optional(),
          tables: z.record(id.nullable()).optional(),
        })
        .default({}),
      note: z.string().max(200).nullable().optional(),
    },
    ({ changeId, effectiveAt, ...body }, { base }) => ({
      method: changeId ? "PATCH" : "POST",
      path: `${base}/pricing/changes${changeId ? `/${segment(changeId)}` : ""}`,
      body: { ...body, effectiveAt: effectiveAt ?? null },
    }),
  );
  register(
    "write:billing",
    "create_present",
    "Create a gift definition and its asset grants.",
    {
      name,
      oncePerPlayer: z.boolean().default(false),
      grants: z.array(grant).min(1).max(100),
      activeAt: date,
      expiresAt: date,
    },
    (body, { base }) => ({
      method: "POST",
      path: `${base}/redeem/presents`,
      body,
    }),
  );
  register(
    "write:billing",
    "create_redemption_code",
    "Create a redemption code for an existing gift. The result contains the usable code.",
    {
      code: name,
      presentId: id,
      maxUseCount: z.number().int().positive(),
      activeAt: date,
      expiresAt: date,
    },
    (body, { base }) => ({
      method: "POST",
      path: `${base}/redeem/codes`,
      body,
    }),
  );
  register(
    "write:billing",
    "create_redemption_code_batch",
    "Create a batch of gift redemption codes. The result contains the usable codes.",
    {
      prefix: z.string().max(100),
      presentId: id,
      maxUseCount: z.number().int().positive(),
      count: z.number().int().min(1).max(100),
      activeAt: date,
      expiresAt: date,
    },
    (body, { base }) => ({
      method: "POST",
      path: `${base}/redeem/codes/batch`,
      body,
    }),
  );
  register(
    "write:billing",
    "revoke_redemption_code",
    "Revoke a gift redemption code.",
    { codeId: id },
    ({ codeId }, { base }) => ({
      method: "POST",
      path: `${base}/redeem/codes/${segment(codeId)}/revoke`,
    }),
  );
  register(
    "write:billing",
    "create_business_item",
    "Create a business item using the normal catalogue API. price is CNY yuan.",
    {
      kind: name,
      name,
      price: z.number().finite().nonnegative(),
      assetType: id.nullable().optional(),
      assetCode: id.nullable().optional(),
      activeAt: date,
      expiresAt: date,
      metadata,
    },
    (body, { base }) => ({
      method: "POST",
      path: `${base}/staff/business-items`,
      body,
    }),
  );
  register(
    "write:billing",
    "fulfill_business_order",
    "Mark a business order fulfilled.",
    { orderId: id },
    ({ orderId }, { base }) => ({
      method: "POST",
      path: `${base}/staff/business-item-orders/${segment(orderId)}/fulfill`,
    }),
  );
  register(
    "write:billing",
    "cancel_business_order",
    "Cancel a business order using its normal refund rules.",
    { orderId: id },
    ({ orderId }, { base }) => ({
      method: "POST",
      path: `${base}/staff/business-item-orders/${segment(orderId)}/cancel`,
    }),
  );
  for (const action of ["archive", "restore"] as const) {
    register(
      "write:billing",
      `${action}_asset_definition`,
      `${action} an asset definition.`,
      { assetType: id, assetCode: id },
      ({ assetType, assetCode }, { base }) => ({
        method: "POST",
        path: `${base}/staff/asset-definitions/${segment(assetType)}/${segment(assetCode)}/${action}`,
      }),
    );
    register(
      "write:billing",
      `${action}_pricing_effect`,
      `${action} an asset pricing effect.`,
      { effectId: id },
      ({ effectId }, { base }) => ({
        method: "POST",
        path: `${base}/staff/pricing-effects/${segment(effectId)}/${action}`,
      }),
    );
    register(
      "write:billing",
      `${action}_pricing_config`,
      `${action} a billing plan. Existing usage constraints still apply.`,
      { pricingConfigId: id },
      ({ pricingConfigId }, { base }) => ({
        method: "POST",
        path: `${base}/pricing/${segment(pricingConfigId)}/${action}`,
      }),
    );
    register(
      "write:billing",
      `${action}_present`,
      `${action} a gift definition.`,
      { presentId: id },
      ({ presentId }, { base }) => ({
        method: "POST",
        path: `${base}/redeem/presents/${segment(presentId)}/${action}`,
      }),
    );
    register(
      "write:billing",
      `${action}_business_item`,
      `${action} a business item.`,
      { businessItemId: id },
      ({ businessItemId }, { base }) => ({
        method: "POST",
        path: `${base}/staff/business-items/${segment(businessItemId)}/${action}`,
      }),
    );
  }
  register(
    "write:billing",
    "cancel_pricing_change",
    "Cancel a pending pricing change.",
    { changeId: id },
    ({ changeId }, { base }) => ({
      method: "POST",
      path: `${base}/pricing/changes/${segment(changeId)}/cancel`,
    }),
  );
  register(
    "write:billing",
    "apply_pricing_change",
    "Apply a pending pricing change immediately.",
    { changeId: id },
    ({ changeId }, { base }) => ({
      method: "POST",
      path: `${base}/pricing/changes/${segment(changeId)}/apply-now`,
    }),
  );
  register(
    "write:devices",
    "request_device_action",
    "Operate one resource: power, door, coin, card scan, named key, climate or table seating. Physical execution may be pending; inspect operation records before retrying.",
    {
      resourceId: id,
      ...actionSchema.omit({ ticket: true, operationId: true, location: true })
        .shape,
    },
    ({ resourceId, ...body }) => ({
      method: "POST",
      path: `/api/v1/merchant/machines/${segment(resourceId)}/actions`,
      body,
      resourceId,
    }),
  );

  const statusInputSchema: z.ZodRawShape = {
    shopCode: shopCodeSchema,
    operationId: z.string().uuid(),
  };
  server.registerTool(
    "get_operation_status",
    {
      description:
        "Read the status and saved result of your MCP operation in this shop. An unknown or pending outcome must be investigated using operation records before submitting a new operation ID.",
      inputSchema: statusInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const shopCode = shopCodeSchema.parse(
        (args as { shopCode?: unknown }).shopCode,
      );
      const operationId = z.string().uuid().parse(args.operationId);
      const { shop } = await shopContext.resolveShop(shopCode);
      const operation = await c.env.DB.prepare(
        "SELECT kind,status,result_json,created_at FROM player_operations WHERE shop_id=? AND user_id=? AND id=? AND kind LIKE 'mcp/%'",
      )
        .bind(shop.id, c.get("user")!.id, operationId)
        .first<{
          kind: string;
          status: string;
          result_json: string | null;
          created_at: string;
        }>();
      if (!operation) throw new Error("OPERATION_NOT_FOUND");
      const result = {
        operationId,
        kind: operation.kind,
        status: operation.status,
        createdAt: operation.created_at,
        result: operation.result_json
          ? JSON.parse(operation.result_json)
          : null,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    },
  );
}
