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
const pricingPlanSchema = z.object({
  id,
  kind: z.enum(["time.priority", "time.cap", "charge.fixed"]),
  name,
  enabled: z.boolean(),
  provider: z.record(z.unknown()),
  relations,
  status: z.enum(["active", "archived"]).optional(),
});
const segment = encodeURIComponent;

function reqField<T>(value: T | undefined, fieldName: string): T {
  if (value === undefined) {
    throw new Error(`MISSING_REQUIRED_FIELD: ${fieldName}`);
  }
  return value;
}

type WriteRequest = {
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
  resourceId?: string;
  nestedGuard?: boolean;
  convertWalletResponse?: boolean;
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
            const body = {
              ...target.body,
              ...(target.nestedGuard ? { operationId: crypto.randomUUID() } : {}),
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
            if (target.convertWalletResponse && reply.ok) {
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

  // --- write:players ---
  register(
    "write:players",
    "manage_player",
    "Create a player (action='create', displayName), activate/disable a player (action='set_status', playerId, status), or update report/privacy options (action='set_report_options', playerId, excludeFromReports?, privacyMode?).",
    {
      action: z.enum(["create", "set_status", "set_report_options"]),
      playerId: id.optional(),
      displayName: name.optional(),
      status: z.enum(["active", "disabled"]).optional(),
      excludeFromReports: z.boolean().optional(),
      privacyMode: z.boolean().optional(),
    },
    (input, { base }) => {
      if (input.action === "create") {
        return {
          method: "POST",
          path: `${base}/staff/players`,
          body: { displayName: reqField(input.displayName, "displayName") },
        };
      }
      const playerId = reqField(input.playerId, "playerId");
      if (input.action === "set_status") {
        return {
          method: "PATCH",
          path: `${base}/staff/players/${segment(playerId)}/status`,
          body: { status: reqField(input.status, "status") },
        };
      }
      return {
        method: "PUT",
        path: `${base}/staff/players/${segment(playerId)}/options`,
        body: {
          ...(input.excludeFromReports !== undefined
            ? { excludeFromReports: input.excludeFromReports }
            : {}),
          ...(input.privacyMode !== undefined
            ? { privacyMode: input.privacyMode }
            : {}),
        },
      };
    },
  );

  register(
    "write:players",
    "manage_player_identity",
    "Bind or unbind a platform identity for a player.",
    {
      action: z.enum(["bind", "unbind"]),
      playerId: id,
      provider: name,
      subject: name,
    },
    ({ action, playerId, provider, subject }, { base }) => ({
      method: action === "bind" ? "POST" : "DELETE",
      path: `${base}/staff/players/${segment(playerId)}/identities`,
      body: { provider, subject },
    }),
  );

  register(
    "write:players",
    "adjust_player_balance",
    "Modify a player's wallet or asset holdings (currency amounts are CNY yuan): action='adjust_wallet' (signed non-zero amount + reason), action='grant_assets' (grants[] + reason), or action='adjust_assets' (adjustments[]).",
    {
      action: z.enum(["adjust_wallet", "grant_assets", "adjust_assets"]),
      playerId: id,
      amount: z
        .number()
        .finite()
        .refine((value) => value !== 0)
        .optional(),
      reason: name.optional(),
      grants: z.array(grant).min(1).max(100).optional(),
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
        .max(100)
        .optional(),
    },
    (input, { base }) => {
      const playerId = segment(input.playerId);
      if (input.action === "adjust_wallet") {
        return {
          method: "POST",
          path: `${base}/staff/players/${playerId}/wallet/adjustment`,
          body: {
            amount: reqField(input.amount, "amount"),
            reason: reqField(input.reason, "reason"),
          },
          nestedGuard: true,
          convertWalletResponse: true,
        };
      }
      if (input.action === "grant_assets") {
        return {
          method: "POST",
          path: `${base}/staff/players/${playerId}/assets/grants`,
          body: {
            grants: reqField(input.grants, "grants"),
            reason: reqField(input.reason, "reason"),
          },
          nestedGuard: true,
        };
      }
      return {
        method: "POST",
        path: `${base}/staff/players/${playerId}/assets/adjustments`,
        body: { adjustments: reqField(input.adjustments, "adjustments") },
      };
    },
  );

  // --- write:sessions ---
  register(
    "write:sessions",
    "manage_player_session",
    "Start a billing plan session (action='start', pricingConfigId, expectedRevision from preview_player_action) or stop an active session (action='stop', sessionId).",
    {
      action: z.enum(["start", "stop"]),
      playerId: id,
      pricingConfigId: id.optional(),
      expectedRevision: z.string().optional(),
      sessionId: id.optional(),
    },
    (input, { base }) => {
      const playerId = segment(input.playerId);
      if (input.action === "start") {
        return {
          method: "POST",
          path: `${base}/staff/players/${playerId}/session/start`,
          body: {
            pricingConfigId: reqField(input.pricingConfigId, "pricingConfigId"),
            expectedRevision: reqField(
              input.expectedRevision,
              "expectedRevision",
            ),
          },
        };
      }
      const sessionId = reqField(input.sessionId, "sessionId");
      return {
        method: "POST",
        path: `${base}/staff/players/${playerId}/sessions/${segment(sessionId)}/stop`,
      };
    },
  );

  register(
    "write:sessions",
    "checkout_player",
    "Settle outstanding sessions in CNY yuan: mode='normal' (playerId), mode='override' (playerId, finalTotal, reason), mode='recharge' (playerId, paid amount), or mode='all' (settle all active players; may partially complete).",
    {
      mode: z.enum(["normal", "override", "recharge", "all"]).default("normal"),
      playerId: id.optional(),
      finalTotal: z.number().finite().nonnegative().optional(),
      amount: z.number().finite().positive().optional(),
      reason: name.optional(),
    },
    (input, { base }) => {
      if (input.mode === "all") {
        return {
          method: "POST",
          path: `${base}/staff/sessions/active/checkout`,
          nestedGuard: true,
        };
      }
      const playerId = segment(reqField(input.playerId, "playerId"));
      if (input.mode === "normal") {
        return {
          method: "POST",
          path: `${base}/staff/players/${playerId}/checkout/confirm`,
          nestedGuard: true,
        };
      }
      if (input.mode === "override") {
        return {
          method: "POST",
          path: `${base}/staff/players/${playerId}/checkout/override`,
          body: {
            finalTotal: reqField(input.finalTotal, "finalTotal"),
            reason: reqField(input.reason, "reason"),
          },
          nestedGuard: true,
        };
      }
      return {
        method: "POST",
        path: `${base}/staff/players/${playerId}/checkout/recharge`,
        body: { amount: reqField(input.amount, "amount") },
        nestedGuard: true,
      };
    },
  );

  register(
    "write:sessions",
    "set_checkout_archived",
    "Archive or restore a checkout in reports.",
    { checkoutId: id, archived: z.boolean() },
    ({ checkoutId, archived }, { base }) => ({
      method: "POST",
      path: `${base}/staff/reports/checkouts/${segment(checkoutId)}/archive`,
      body: { archived },
    }),
  );

  register(
    "write:sessions",
    "manage_cashier",
    "Cashier operations: action='register' (displayName, card), action='start_visit' (playerId), or action='settle_checkout' (playerId, method, previewedAt, expectedTotal in CNY yuan, sessionIds).",
    {
      action: z.enum(["register", "start_visit", "settle_checkout"]),
      playerId: id.optional(),
      displayName: name.optional(),
      card: z
        .object({ kind: z.enum(["type-a", "felica"]), uid: name })
        .optional(),
      method: z.enum(["wechat", "alipay", "cash", "other"]).optional(),
      previewedAt: z.string().datetime({ offset: true }).optional(),
      expectedTotal: z.number().finite().nonnegative().optional(),
      sessionIds: z.array(id).min(1).max(100).optional(),
    },
    (input, { base }) => {
      if (input.action === "register") {
        return {
          method: "POST",
          path: `${base}/cashier/register`,
          body: {
            displayName: reqField(input.displayName, "displayName"),
            card: reqField(input.card, "card"),
          },
        };
      }
      const playerId = segment(reqField(input.playerId, "playerId"));
      if (input.action === "start_visit") {
        return {
          method: "POST",
          path: `${base}/cashier/profiles/${playerId}/entry`,
        };
      }
      return {
        method: "POST",
        path: `${base}/cashier/profiles/${playerId}/checkout/confirm`,
        body: {
          method: reqField(input.method, "method"),
          previewedAt: reqField(input.previewedAt, "previewedAt"),
          expectedTotal: reqField(input.expectedTotal, "expectedTotal"),
          sessionIds: reqField(input.sessionIds, "sessionIds"),
        },
      };
    },
  );

  // --- write:billing ---
  register(
    "write:billing",
    "manage_asset_definition",
    "Create/update (action='save'), archive, or restore an asset definition.",
    {
      action: z.enum(["save", "archive", "restore"]),
      assetType: id,
      assetCode: id,
      name: name.optional(),
      stackable: z.boolean().default(true),
      pricingEffectId: id.nullable().optional(),
      activeAt: date,
      expiresAt: date,
      metadata,
    },
    ({ action, assetType, assetCode, ...body }, { base }) => {
      const targetPath = `${base}/staff/asset-definitions/${segment(assetType)}/${segment(assetCode)}`;
      if (action === "save") {
        return {
          method: "PUT",
          path: targetPath,
          body: {
            ...body,
            name: reqField(body.name, "name"),
          },
        };
      }
      return {
        method: "POST",
        path: `${targetPath}/${action}`,
      };
    },
  );

  register(
    "write:billing",
    "manage_pricing_effect",
    "Create/update (action='save'), archive, or restore an asset pricing effect.",
    {
      action: z.enum(["save", "archive", "restore"]),
      effectId: id,
      name: name.optional(),
      type: z
        .enum(["free", "discount", "percentage-discount", "surcharge"])
        .optional(),
      scope: z.enum(["session", "unified"]).optional(),
      value: z.number().finite().nullable().optional(),
      consumable: z.boolean().optional(),
      limitPerDay: z.number().int().positive().nullable().optional(),
      activeAt: date,
      expiresAt: date,
      config: z.record(z.unknown()).optional(),
    },
    ({ action, effectId, ...body }, { base }) => {
      const targetPath = `${base}/staff/pricing-effects/${segment(effectId)}`;
      if (action === "save") {
        return {
          method: "PUT",
          path: targetPath,
          body: {
            ...body,
            name: reqField(body.name, "name"),
            type: reqField(body.type, "type"),
            scope: reqField(body.scope, "scope"),
            consumable: reqField(body.consumable, "consumable"),
          },
        };
      }
      return {
        method: "POST",
        path: `${targetPath}/${action}`,
      };
    },
  );

  register(
    "write:billing",
    "manage_pricing",
    "Manage billing plans and scheduled pricing changes: create_config, update_config, archive_config, restore_config, save_change (omit changeId to create; null effectiveAt applies immediately), cancel_change, or apply_change.",
    {
      action: z.enum([
        "create_config",
        "update_config",
        "archive_config",
        "restore_config",
        "save_change",
        "cancel_change",
        "apply_change",
      ]),
      pricingConfigId: id.optional(),
      kind: z.enum(["time.priority", "time.cap", "charge.fixed"]).optional(),
      name: name.optional(),
      enabled: z.boolean().optional(),
      provider: z.record(z.unknown()).optional(),
      relations,
      changeId: id.optional(),
      effectiveAt: date,
      plans: z.array(pricingPlanSchema).max(200).optional(),
      bindings: z
        .object({
          groups: z.record(id.nullable()).optional(),
          resources: z.record(id.nullable()).optional(),
          tables: z.record(id.nullable()).optional(),
          groupIdentityPricingRules: z.record(z.array(z.object({
            identityGroupIds: z.array(id).min(1).max(50),
            pricingConfigId: id.nullable(),
          }).strict()).max(50)).optional(),
        })
        .optional(),
      note: z.string().max(200).nullable().optional(),
    },
    (input, { base }) => {
      switch (input.action) {
        case "create_config":
          return {
            method: "POST",
            path: `${base}/pricing`,
            body: {
              kind: reqField(input.kind, "kind"),
              name: reqField(input.name, "name"),
              enabled: reqField(input.enabled, "enabled"),
              provider: reqField(input.provider, "provider"),
              ...(input.relations ? { relations: input.relations } : {}),
            },
          };
        case "update_config": {
          const pricingConfigId = reqField(
            input.pricingConfigId,
            "pricingConfigId",
          );
          return {
            method: "PATCH",
            path: `${base}/pricing/${segment(pricingConfigId)}`,
            body: {
              name: reqField(input.name, "name"),
              enabled: reqField(input.enabled, "enabled"),
              provider: reqField(input.provider, "provider"),
              ...(input.relations ? { relations: input.relations } : {}),
            },
          };
        }
        case "archive_config":
        case "restore_config": {
          const pricingConfigId = reqField(
            input.pricingConfigId,
            "pricingConfigId",
          );
          const suffix =
            input.action === "archive_config" ? "archive" : "restore";
          return {
            method: "POST",
            path: `${base}/pricing/${segment(pricingConfigId)}/${suffix}`,
          };
        }
        case "save_change":
          return {
            method: input.changeId ? "PATCH" : "POST",
            path: `${base}/pricing/changes${input.changeId ? `/${segment(input.changeId)}` : ""}`,
            body: {
              effectiveAt: input.effectiveAt ?? null,
              plans: reqField(input.plans, "plans"),
              bindings: input.bindings ?? {},
              ...(input.note !== undefined ? { note: input.note } : {}),
            },
          };
        case "cancel_change": {
          const changeId = reqField(input.changeId, "changeId");
          return {
            method: "POST",
            path: `${base}/pricing/changes/${segment(changeId)}/cancel`,
          };
        }
        case "apply_change": {
          const changeId = reqField(input.changeId, "changeId");
          return {
            method: "POST",
            path: `${base}/pricing/changes/${segment(changeId)}/apply-now`,
          };
        }
      }
    },
  );

  register(
    "write:billing",
    "manage_presents",
    "Manage gift definitions and redemption codes: create_present, archive_present, restore_present, create_code (returns usable code), create_code_batch (returns usable codes), or revoke_code.",
    {
      action: z.enum([
        "create_present",
        "archive_present",
        "restore_present",
        "create_code",
        "create_code_batch",
        "revoke_code",
      ]),
      presentId: id.optional(),
      name: name.optional(),
      oncePerPlayer: z.boolean().default(false),
      grants: z.array(grant).min(1).max(100).optional(),
      code: name.optional(),
      prefix: z.string().max(100).optional(),
      maxUseCount: z.number().int().positive().optional(),
      count: z.number().int().min(1).max(100).optional(),
      codeId: id.optional(),
      activeAt: date,
      expiresAt: date,
    },
    (input, { base }) => {
      switch (input.action) {
        case "create_present":
          return {
            method: "POST",
            path: `${base}/redeem/presents`,
            body: {
              name: reqField(input.name, "name"),
              oncePerPlayer: input.oncePerPlayer,
              grants: reqField(input.grants, "grants"),
              activeAt: input.activeAt,
              expiresAt: input.expiresAt,
            },
          };
        case "archive_present":
        case "restore_present": {
          const presentId = reqField(input.presentId, "presentId");
          const suffix =
            input.action === "archive_present" ? "archive" : "restore";
          return {
            method: "POST",
            path: `${base}/redeem/presents/${segment(presentId)}/${suffix}`,
          };
        }
        case "create_code":
          return {
            method: "POST",
            path: `${base}/redeem/codes`,
            body: {
              code: reqField(input.code, "code"),
              presentId: reqField(input.presentId, "presentId"),
              maxUseCount: reqField(input.maxUseCount, "maxUseCount"),
              activeAt: input.activeAt,
              expiresAt: input.expiresAt,
            },
          };
        case "create_code_batch":
          return {
            method: "POST",
            path: `${base}/redeem/codes/batch`,
            body: {
              prefix: reqField(input.prefix, "prefix"),
              presentId: reqField(input.presentId, "presentId"),
              maxUseCount: reqField(input.maxUseCount, "maxUseCount"),
              count: reqField(input.count, "count"),
              activeAt: input.activeAt,
              expiresAt: input.expiresAt,
            },
          };
        case "revoke_code": {
          const codeId = reqField(input.codeId, "codeId");
          return {
            method: "POST",
            path: `${base}/redeem/codes/${segment(codeId)}/revoke`,
          };
        }
      }
    },
  );

  // --- write:resources ---
  register(
    "write:resources",
    "update_shop_settings",
    "Update shop settings (target='shop': entry, privacy, cashier, geo) or report settings (target='report': stayCapHours). Owner permission is required.",
    {
      target: z.enum(["shop", "report"]).default("shop"),
      autoRegister: z.boolean().optional(),
      botContact: z.string().max(500).optional(),
      identityBindingRequired: z.boolean().optional(),
      requiredBindingProviders: z.array(z.string().trim().toLowerCase()).max(20).optional(),
      requiredBindingMode: z.enum(["any", "all"]).optional(),
      cashierEnabled: z.boolean().optional(),
      cashierResourceId: id.nullable().optional(),
      privacyModeEnabled: z.boolean().optional(),
      locationEnabled: z.boolean().optional(),
      checkinGeo: z.boolean().optional(),
      checkoutGeo: z.boolean().optional(),
      machineGeo: z.boolean().optional(),
      stayCapHours: z.number().int().positive().optional(),
    },
    (input, { base }) => {
      if (input.target === "report") {
        return {
          method: "PUT",
          path: `${base}/staff/reports/settings`,
          body: { stayCapHours: reqField(input.stayCapHours, "stayCapHours") },
        };
      }
      const { target: _target, stayCapHours: _stayCapHours, ...shopBody } = input;
      return {
        method: "PUT",
        path: `${base}/settings`,
        body: {
          ...shopBody,
          autoRegister: reqField(input.autoRegister, "autoRegister"),
          botContact: reqField(input.botContact, "botContact"),
        },
      };
    },
  );

  register(
    "write:resources",
    "manage_resource",
    "Create, update, or delete a shop resource (target='resource', resourceId) or resource group (target='group', groupId). Unused resources/groups only for delete.",
    {
      target: z.enum(["resource", "group"]),
      action: z.enum(["create", "update", "delete"]),
      resourceId: id.optional(),
      groupId: id.optional(),
      name: name.optional(),
      kind: z.enum(["machine", "door"]).optional(),
      enabled: z.boolean().optional(),
      aliases: z.array(name).max(32).optional(),
      resourceGroupId: id.nullable().optional(),
      pricingConfigOverrideId: id.nullable().optional(),
      capacity: z.number().int().min(0).max(16).optional(),
      defaultPricingConfigId: id.nullable().optional(),
      identityPricingRules: z.array(z.object({
        identityGroupIds: z.array(id).min(1).max(50),
        pricingConfigId: id.nullable(),
      }).strict()).max(50).optional(),
    },
    (input, { shop }) => {
      if (input.target === "resource") {
        if (input.action === "delete") {
          const resourceId = reqField(input.resourceId, "resourceId");
          return {
            method: "DELETE",
            path: `/api/v1/merchant/machines/${segment(resourceId)}`,
            resourceId,
          };
        }
        const body = {
          shopId: shop.id,
          name: reqField(input.name, "name"),
          kind: reqField(input.kind, "kind"),
          enabled: reqField(input.enabled, "enabled"),
          aliases: reqField(input.aliases, "aliases"),
          ...(input.resourceGroupId !== undefined
            ? { resourceGroupId: input.resourceGroupId }
            : {}),
          ...(input.pricingConfigOverrideId !== undefined
            ? { pricingConfigOverrideId: input.pricingConfigOverrideId }
            : {}),
          ...(input.capacity !== undefined ? { capacity: input.capacity } : {}),
        };
        if (input.action === "create") {
          return { method: "POST", path: "/api/v1/merchant/machines", body };
        }
        const resourceId = reqField(input.resourceId, "resourceId");
        return {
          method: "PATCH",
          path: `/api/v1/merchant/machines/${segment(resourceId)}`,
          body,
          resourceId,
        };
      }
      if (input.action === "delete") {
        const groupId = reqField(input.groupId, "groupId");
        return {
          method: "DELETE",
          path: `/api/v1/merchant/resource-groups/${segment(groupId)}?shopId=${segment(shop.id)}`,
        };
      }
      if (input.action === "create") {
        return {
          method: "POST",
          path: "/api/v1/merchant/resource-groups",
          body: {
            shopId: shop.id,
            name: reqField(input.name, "name"),
            enabled: input.enabled ?? true,
            defaultPricingConfigId: input.defaultPricingConfigId ?? null,
            ...(input.identityPricingRules !== undefined ? { identityPricingRules: input.identityPricingRules } : {}),
          },
        };
      }
      const groupId = reqField(input.groupId, "groupId");
      return {
        method: "PATCH",
        path: `/api/v1/merchant/resource-groups/${segment(groupId)}`,
        body: {
          shopId: shop.id,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.defaultPricingConfigId !== undefined
            ? { defaultPricingConfigId: input.defaultPricingConfigId }
            : {}),
          ...(input.identityPricingRules !== undefined ? { identityPricingRules: input.identityPricingRules } : {}),
        },
      };
    },
  );

  // --- write:devices ---
  register(
    "write:devices",
    "request_device_action",
    "Operate one resource: power, door, coin, card scan, named key, climate or table seating. Physical execution may be pending; inspect list_events or get_operation_status before retrying.",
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
      nestedGuard: true,
    }),
  );

  // --- write:any ---
  const statusInputSchema: z.ZodRawShape = {
    shopCode: shopCodeSchema,
    operationId: z.string().uuid(),
  };
  server.registerTool(
    "get_operation_status",
    {
      description:
        "Read the status and saved result of your MCP operation in this shop. An unknown or pending outcome must be investigated using list_events before submitting a new operation ID.",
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
