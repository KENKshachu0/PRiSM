import { commitStockAdjustment, readShopStock, SHOP_STOCK_LIMIT, type StockAdjustment } from "../../resources/shop-stock.js";
import { loadResource } from "../../resources/resource.js";
import type { ShopConfig } from "../../resources/capabilities/catalog.js";
import { readProofRecipients, proofRecipientsSchema, PROOF_RECIPIENTS_KEY, proofVerificationEnabled, PROOF_VERIFICATION_KEY, reviewPaymentProofs } from "../../resources/proof-verification.js";
import { PROOF_MAX_BYTES } from "../../resources/page-blocks/recharge.js";
import { enforceRateLimits } from "../../middleware/rate-limit.js";
import {
  DEFAULT_SHOP_MODEL_CONTEXT_WINDOW,
  DEFAULT_SHOP_MODEL_MAX_TOKENS,
  listShopModels,
  modelEndpointSchema,
  readShopModel,
  resolveShopModelContextWindow,
  resolveShopModelMaxTokens,
  SHOP_MODEL_KEY,
  ShopModelError,
  shopModelBaseSchema,
  shopModelContextWindowSchema,
  shopModelMaxTokensSchema,
  shopModelSchema,
  testShopModel,
} from "../../resources/shop-model.js";
import { commitConfig, configRemoval, readConfigRow, settingEffect, type ConfigEffect } from "../../events/config-events.js";
import { appSettingName } from "@prism/core";
import { Hono } from "hono";
import { z } from "zod";
import { PLAYER_BILLING_LOCK_SCOPE, withOperationLease } from "@prism/application";
import {
  addLocalDays,
  formatLocalDate,
  MAX_STAY_CAP_HOURS,
  MIN_STAY_CAP_HOURS,
  normalizeStayCapHours,
  parseLocalDateTime,
  ZERO_CENTS,
} from "@prism/core";
import type { AppBindings } from "../../bindings.js";
import { jsonError } from "../../http.js";
import {
  requireShopAnyPermission,
  requireShopMember,
  requireShopOwner,
  requireShopPermission,
} from "../../middleware/auth.js";
import { staffMeView } from "./staff-me-view.js";
import { confirmPlatformBinding } from "./binding.js";
import { getShop, getShopDeps } from "../../middleware/tenant.js";
import { runPlayerOperation } from "./player-operation.js";
import { listShopOperationEvents } from "../../events/operation-history.js";
import { listShopOrders, markShopOrder } from "../../resources/orders.js";
import { listShopIdentityNameSources, resolveShopPlayerDisplayNames } from "../../resources/player-names.js";
import { withPrismAccountIdentities } from "./shop-player-identities.js";
import {
  toGrantAssetsView,
  toPlayerAssetsView,
  toPlayerCheckoutPreviewView,
  toPlayerCheckoutResultView,
  toPlayerIdentityView,
  toPlayerManagementView,
  toStaffPlayerListView,
  toPlayerRedeemRecordsView,
  toSessionHistoryDetailView,
  toSessionHistoryView,
  toSessionView,
  toBillingChangeView,
  toRosterView,
  toStaffActiveSessionView,
  toStaffReportPlayerView,
  toStaffReportSettlementView,
  toStaffReportsAnalyticsView,
  toStaffReportsSummaryView,
  toStoppedSessionView,
} from "./views.js";
import { ACCOUNT_PROFILES_SQL, WEB_ACCOUNT_PROVIDER } from "../../resources/account-profiles.js";
import { notifyBotsChangedAfter, notifyUserPages } from "../../durable-objects/shop-hub-client.js";
import { QQ_BOT_PROVIDER, scheduleShopQqPanelSync } from "../../resources/qq-bot/index.js";

export const staffRouter = new Hono<AppBindings>();

// Shop-wide model connection, shared by all model-backed features.
staffRouter.get("/model", async (c) => {
  const shop = getShop(c);
  await requireShopOwner(c, shop, "只有店铺负责人可以管理大模型设置");
  const model = await readShopModel(c.env.DB, shop.id);
  return c.json({
    model: model
      ? {
          endpoint: model.endpoint,
          model: model.model,
          apiKey: "",
          maxTokens: resolveShopModelMaxTokens(model.maxTokens, resolveShopModelContextWindow(model.contextWindow)),
          contextWindow: resolveShopModelContextWindow(model.contextWindow),
        }
      : null,
  });
});
staffRouter.put("/model", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopOwner(c, shop, "只有店铺负责人可以管理大模型设置", { ensureStaffRow: true });
  const body = z.object({ model: shopModelBaseSchema.extend({ apiKey: z.string().trim().max(4000) }).nullable() }).parse(await c.req.json());
  const stored = await readConfigRow(c.env.DB, shop.id, "shop_setting", { key: SHOP_MODEL_KEY });
  const effects: Array<ConfigEffect | null> = [];
  if (!body.model) {
    // A shop that never said whether it checks receipts did so by having a model: removing it keeps that on record.
    if (stored && !await readConfigRow(c.env.DB, shop.id, "shop_setting", { key: PROOF_VERIFICATION_KEY }))
      effects.push(await settingEffect(c.env.DB, shop.id, PROOF_VERIFICATION_KEY, true));
    effects.push(await configRemoval(c.env.DB, shop.id, "shop_setting", { key: SHOP_MODEL_KEY }, appSettingName(SHOP_MODEL_KEY)));
  } else {
    const existing = await readShopModel(c.env.DB, shop.id);
    const model = shopModelSchema.parse({
      ...body.model,
      apiKey: body.model.apiKey || existing?.apiKey,
      maxTokens: body.model.maxTokens ?? existing?.maxTokens ?? DEFAULT_SHOP_MODEL_MAX_TOKENS,
      contextWindow: body.model.contextWindow ?? existing?.contextWindow ?? DEFAULT_SHOP_MODEL_CONTEXT_WINDOW,
    });
    effects.push(await settingEffect(c.env.DB, shop.id, SHOP_MODEL_KEY, model));
  }
  await commitConfig({
    db: c.env.DB, env: c.env, shopId: shop.id, editor: { staffId: principal.staffId },
    event: "model_settings.updated", name: appSettingName(SHOP_MODEL_KEY), effects,
  });
  return c.json({ ok: true });
});

function resolveStaffModelApiKey(
  endpoint: string,
  providedKey: string | undefined,
  existing: { endpoint: string; apiKey: string } | null,
): string {
  const trimmed = providedKey?.trim() ?? "";
  if (trimmed) return trimmed;
  if (!existing) jsonError(400, "请先填写 API Key", "API_KEY_REQUIRED");
  if (new URL(endpoint).origin !== new URL(existing.endpoint).origin) {
    jsonError(400, "更换接口地址后请重新填写 API Key", "API_KEY_REQUIRED");
  }
  return existing.apiKey;
}

staffRouter.post("/model/models", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopOwner(c, shop, "只有店铺负责人可以管理大模型设置");
  await enforceRateLimits(c, [{ key: `model-list:${shop.id}:${principal.staffId}`, limit: 15 }]);
  const body = z.object({
    endpoint: modelEndpointSchema,
    apiKey: z.string().trim().max(4000).optional(),
  }).parse(await c.req.json());
  const existing = await readShopModel(c.env.DB, shop.id);
  const apiKey = resolveStaffModelApiKey(body.endpoint, body.apiKey, existing);
  try {
    const result = await listShopModels({ endpoint: body.endpoint, apiKey });
    return c.json(result);
  } catch (error) {
    const message = error instanceof ShopModelError ? error.message : "获取模型列表失败";
    jsonError(502, message, "MODEL_LIST_FAILED");
  }
});

staffRouter.post("/model/test", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopOwner(c, shop, "只有店铺负责人可以测试大模型连接");
  await enforceRateLimits(c, [{ key: `model-test:${shop.id}:${principal.staffId}`, limit: 10 }]);
  const body = z.object({
    endpoint: modelEndpointSchema.optional(),
    model: z.string().trim().min(1, "请填写或选择模型名称").max(200).optional(),
    apiKey: z.string().trim().max(4000).optional(),
    maxTokens: shopModelMaxTokensSchema.optional(),
    contextWindow: shopModelContextWindowSchema.optional(),
  }).parse(await c.req.json());
  const existing = await readShopModel(c.env.DB, shop.id);
  const endpoint = body.endpoint ?? existing?.endpoint;
  const model = body.model ?? existing?.model;
  if (!endpoint) jsonError(400, "请先填写接口地址", "MODEL_NOT_CONFIGURED");
  if (!model) jsonError(400, "请先填写或选择模型名称", "MODEL_NOT_CONFIGURED");
  const apiKey = resolveStaffModelApiKey(endpoint, body.apiKey, existing);
  const resolvedConfig = shopModelSchema.parse({
    endpoint,
    model,
    apiKey,
    maxTokens: body.maxTokens ?? existing?.maxTokens,
    contextWindow: body.contextWindow ?? existing?.contextWindow,
  });
  const result = await testShopModel(resolvedConfig);
  return c.json({ result });
});

staffRouter.get("/model/receipt-settings", async c => {
  const shop = getShop(c);
  await requireShopOwner(c, shop, "只有店铺负责人可以管理大模型设置");
  const modelConfigured = Boolean(await readShopModel(c.env.DB, shop.id));
  return c.json({ recipients: await readProofRecipients(c.env.DB, shop.id), modelConfigured,
    enabled: await proofVerificationEnabled(c.env.DB, shop.id, modelConfigured) });
});
staffRouter.put("/model/receipt-settings", async c => {
  const shop = getShop(c);
  const principal = await requireShopOwner(c, shop, "只有店铺负责人可以管理大模型设置", { ensureStaffRow: true });
  const { enabled, ...recipients } = proofRecipientsSchema.extend({ enabled: z.boolean().optional() }).parse(await c.req.json());
  const modelConfigured = Boolean(await readShopModel(c.env.DB, shop.id));
  if (enabled && !modelConfigured) jsonError(400, "请先在店铺设置中配置大模型", "MODEL_NOT_CONFIGURED");
  await commitConfig({
    db: c.env.DB, env: c.env, shopId: shop.id, editor: { staffId: principal.staffId },
    event: "model_settings.updated", name: "付款凭证设置",
    effects: [
      await settingEffect(c.env.DB, shop.id, PROOF_RECIPIENTS_KEY, recipients, { keywords: [] }),
      // A shop with a model that never said checks receipts. Without one, whatever is said is kept for when it has one.
      enabled === undefined ? null : await settingEffect(c.env.DB, shop.id, PROOF_VERIFICATION_KEY, enabled, modelConfigured || undefined),
    ],
  });
  return c.json({ ok: true });
});
staffRouter.post("/model/test-receipt", async c => {
  const shop = getShop(c);
  const principal = await requireShopOwner(c, shop, "只有店铺负责人可以测试凭证");
  await enforceRateLimits(c, [{ key: `proof-test:${shop.id}:${principal.staffId}`, limit: 5 }]);
  const body = z.object({
    proof: z.string().max(Math.ceil(PROOF_MAX_BYTES / 3) * 4 + 32).regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/),
    expectedAmountCents: z.number().int().positive().max(100000000),
  }).parse(await c.req.json());
  const config = await readShopModel(c.env.DB, shop.id);
  if (!config) jsonError(400, "请先在店铺设置中配置大模型", "MODEL_NOT_CONFIGURED");
  const reviewed = await reviewPaymentProofs(c.env.DB, shop.id, config, [body.proof], body.expectedAmountCents, shop.time_zone);
  const errorDetail = "errorDetail" in reviewed ? reviewed.errorDetail : undefined;
  const reasons = errorDetail ? [...reviewed.reasons, `模型返回详情：${errorDetail}`] : reviewed.reasons;
  const { extracted, ...rest } = reviewed;
  const result = { ...rest, reasons, extracted: extracted[0] ?? null };
  return c.json({ result: { ...result, checkedAt: new Date().toISOString(), timeZone: shop.time_zone } });
});

function reportExcludedPlayers(raw: string | undefined): string[] {
  if (!raw) return [];
  let value: unknown;
  try { value = JSON.parse(raw); } catch { jsonError(400, "无效的玩家筛选", "INVALID_REPORT_FILTER"); }
  const parsed = z.array(z.string().min(1).max(200)).max(2000).safeParse(value);
  if (!parsed.success) jsonError(400, "无效的玩家筛选", "INVALID_REPORT_FILTER");
  return [...new Set(parsed.data!)];
}

async function reportPlayerFlags(db: import("@prism/adapter-d1").D1DatabaseLike, shopId: string, playerId?: string) {
  const result = await db.prepare(`SELECT p.id, p.report_excluded AS excluded,
    p.privacy_mode AS privacyMode,
    EXISTS (SELECT 1 FROM ${ACCOUNT_PROFILES_SQL} a
      WHERE a.shop_id=p.shop_id AND a.player_id=p.id AND (
        EXISTS (SELECT 1 FROM shop_members m WHERE m.shop_id=a.shop_id AND m.user_id=a.user_id)
        OR EXISTS (SELECT 1 FROM shops sh WHERE sh.id=a.shop_id AND sh.created_by=a.user_id)
        OR EXISTS (SELECT 1 FROM shop_staff_accounts sa JOIN staff_users su ON su.shop_id=sa.shop_id AND su.id=sa.staff_id
          WHERE sa.shop_id=a.shop_id AND sa.user_id=a.user_id AND su.status='active')
      )) AS isStaff
    FROM players p WHERE p.shop_id=? ${playerId ? "AND p.id=?" : ""} ORDER BY p.id`)
    .bind(shopId, ...(playerId ? [playerId] : [])).all<{ id: string; isStaff: number; excluded: number; privacyMode: number }>();
  const names = await resolveShopPlayerDisplayNames(db, shopId, result.results.map((p) => p.id));
  return result.results.map(p => ({ ...p, displayName: names.get(p.id) ?? p.id, isStaff: Boolean(p.isStaff), excluded: Boolean(p.excluded), privacyMode: Boolean(p.privacyMode) }));
}
export async function reportExclusions(db: import("@prism/adapter-d1").D1DatabaseLike, shopId: string) {
  return (await reportPlayerFlags(db, shopId)).filter(p => p.isStaff || p.excluded).map(p => p.id);
}
staffRouter.get("/reports/player-options", async c => {
  const shop = getShop(c);
  await requireShopAnyPermission(c, shop, ["reports.read", "players.read"]);
  return c.json({ players: await reportPlayerFlags(c.env.DB, shop.id) });
});
staffRouter.get("/reports/exclusions", async c => {
  const shop = getShop(c);
  await requireShopAnyPermission(c, shop, ["reports.read", "players.read"]);
  return c.json({ excludedPlayerIds: await reportExclusions(c.env.DB, shop.id) });
});
staffRouter.get("/players/:playerId/report-settings", async c => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "players.read", "没有查看玩家的权限");
  const [settings] = await reportPlayerFlags(c.env.DB, shop.id, c.req.param("playerId"));
  if (!settings) jsonError(404, "玩家不存在", "PLAYER_NOT_FOUND");
  return c.json({ excluded: settings.excluded || settings.isStaff, isStaff: settings.isStaff });
});
staffRouter.put("/players/:playerId/report-settings", async c => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "players.manage", "没有管理玩家的权限");
  const body = z.object({ excluded: z.boolean() }).parse(await c.req.json());
  const [settings] = await reportPlayerFlags(c.env.DB, shop.id, c.req.param("playerId"));
  if (!settings) jsonError(404, "玩家不存在", "PLAYER_NOT_FOUND");
  if (!settings.isStaff && settings.excluded !== body.excluded) {
    await getShopDeps(c).repositories.events.commit({
      id: crypto.randomUUID(),
      name: "player.changed",
      playerId: settings.id,
      staffId: staff.staffId,
      occurredAt: new Date(),
      via: { channel: "merchant", resourceId: null },
      payload: { reportExcluded: body.excluded },
    }, [{ kind: "player_update", reportExcluded: body.excluded }]);
  }
  return c.json({ excluded: settings.isStaff || body.excluded, isStaff: settings.isStaff });
});

function staffPlayerOptionsView(
  settings: { excluded: boolean; isStaff: boolean; privacyMode: boolean },
  privacyModeEnabled: boolean,
) {
  return {
    options: {
      excludeFromReports: settings.excluded || settings.isStaff,
      privacyMode: settings.privacyMode,
    },
    meta: {
      isStaff: settings.isStaff,
      privacyModeEnabled,
    },
  };
}

staffRouter.get("/players/:playerId/options", async c => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "players.read", "没有查看玩家的权限");
  const [settings] = await reportPlayerFlags(c.env.DB, shop.id, c.req.param("playerId"));
  if (!settings) jsonError(404, "玩家不存在", "PLAYER_NOT_FOUND");
  return c.json(staffPlayerOptionsView(settings, !!shop.privacy_mode_enabled));
});

staffRouter.put("/players/:playerId/options", async c => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "players.manage", "没有管理玩家的权限");
  const body = z.object({
    excludeFromReports: z.boolean().optional(),
    privacyMode: z.boolean().optional(),
  }).strict().parse(await c.req.json());
  const [settings] = await reportPlayerFlags(c.env.DB, shop.id, c.req.param("playerId"));
  if (!settings) jsonError(404, "玩家不存在", "PLAYER_NOT_FOUND");
  const nextExcluded = body.excludeFromReports === undefined
    ? settings.excluded
    : settings.isStaff ? true : body.excludeFromReports;
  const nextPrivacyMode = body.privacyMode === undefined ? settings.privacyMode : body.privacyMode;
  const update: { reportExcluded?: boolean; privacyMode?: boolean } = {};
  if (body.excludeFromReports !== undefined && !settings.isStaff && settings.excluded !== nextExcluded) {
    update.reportExcluded = nextExcluded;
  }
  if (body.privacyMode !== undefined && settings.privacyMode !== nextPrivacyMode) {
    update.privacyMode = nextPrivacyMode;
  }
  if (update.reportExcluded !== undefined || update.privacyMode !== undefined) {
    await getShopDeps(c).repositories.events.commit({
      id: crypto.randomUUID(),
      name: "player.changed",
      playerId: settings.id,
      staffId: staff.staffId,
      occurredAt: new Date(),
      via: { channel: "merchant", resourceId: null },
      payload: update,
    }, [{ kind: "player_update", ...update }]);
  }
  return c.json(staffPlayerOptionsView(
    { ...settings, excluded: nextExcluded, privacyMode: nextPrivacyMode },
    !!shop.privacy_mode_enabled,
  ));
});

// Only serialize the historic staff API view, not the authentication principal.
staffRouter.get("/me", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopMember(c, shop);
  return c.json({ staff: await staffMeView(c, shop, principal) });
});

// List Players
staffRouter.get("/players", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "players.read", "没有查看玩家的权限");
  const deps = getShopDeps(c);
  const players = await deps.staffQueries.listPlayers();
  const data = await withPrismAccountIdentities(c.env.DB, shop.id, {
    players: players.map(toStaffPlayerListView),
  }) as { players: unknown[] };
  return c.json(data);
});

// Standalone and tenant-scoped staff browser billing preview inputs.
staffRouter.get("/players/:playerId/billing-inputs", async (c) => {
  const shop = getShop(c);
  await requireShopAnyPermission(c, shop, ["players.read", "sessions.read"], "没有查看玩家账单的权限");
  const playerId = c.req.param("playerId");
  const deps = getShopDeps(c);
  const found = await deps.staffQueries.listPlayers({ playerIds: [playerId] });
  if (!found.length) jsonError(404, "Player not found.", "PLAYER_NOT_FOUND");
  if (!deps.staffLiveBillingSnapshot) jsonError(503, "Client billing is unavailable for this runtime.", "CLIENT_BILLING_UNAVAILABLE");
  return c.json({ playerId, billingSnapshot: await deps.staffLiveBillingSnapshot([playerId]) });
});

// Create Player
staffRouter.post("/players", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "players.manage", "没有管理玩家的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<{ displayName: string; externalIdentity?: any }>();
  if (!body.displayName?.trim()) {
    jsonError(400, "玩家昵称不能为空", "PLAYER_NAME_REQUIRED");
  }
  const player = await deps.staffPlayerCommands.createPlayer(body);
  return c.json({ player: toPlayerManagementView(player) }, 201);
});

// Update Player Status
staffRouter.patch("/players/:playerId/status", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "players.manage", "没有管理玩家的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<{ status: "active" | "disabled" }>();
  const player = await deps.staffPlayerCommands.updatePlayerStatus({
    staffId: staff.staffId,
    playerId: c.req.param("playerId"),
    status: body.status,
  });
  return c.json({ player: toPlayerManagementView(player) });
});

// Delete Player
staffRouter.delete("/players/:playerId", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "players.manage", "没有管理玩家的权限");
  const body = z.object({ clearAssets: z.boolean().optional() }).parse(await c.req.json().catch(() => ({})));
  if (body.clearAssets) {
    await requireShopPermission(c, shop, "players.balance", "清空玩家余额与资产需要余额调整权限");
  }
  const deps = getShopDeps(c);
  const playerId = c.req.param("playerId");
  const deleted = await withOperationLease(
    { repository: deps.repositories.operationLocks, scope: "platform.identities", resourceId: shop.id, now: () => new Date() },
    () =>
      withOperationLease(
        { repository: deps.repositories.operationLocks, scope: PLAYER_BILLING_LOCK_SCOPE, resourceId: playerId, now: () => new Date() },
        () =>
          deps.staffPlayerCommands.deletePlayer({
            staffId: staff.staffId,
            playerId,
            clearAssets: Boolean(body.clearAssets),
          }),
      ),
  );
  notifyBotsChangedAfter(c, shop.id);
  if (deleted.deletedIdentities.some((i) => i.provider === QQ_BOT_PROVIDER)) {
    scheduleShopQqPanelSync(c, shop.id, { scopes: ["c2c"] });
  }
  for (const identity of deleted.deletedIdentities) {
    if (identity.provider !== WEB_ACCOUNT_PROVIDER) continue;
    try {
      notifyUserPages(c.env, shop.id, identity.subject, { type: "refresh", reason: "binding" }, c.executionCtx);
    } catch {
      // Local server and tests: no execution context to keep the call alive.
    }
  }
  return c.json({ ok: true, deleted });
});

// Player Assets
staffRouter.get("/players/:playerId/assets", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "players.read", "没有查看玩家资产的权限");
  const deps = getShopDeps(c);
  const assets = deps.staffQueries.getPlayerAssets
    ? await deps.staffQueries.getPlayerAssets(c.req.param("playerId"))
    : deps.playerQueries.listPlayerAssets
      ? await deps.playerQueries.listPlayerAssets(c.req.param("playerId"))
      : { holdings: [], ledgerEntries: [] };
  return c.json(toPlayerAssetsView(assets));
});

// Grant Assets
staffRouter.post("/players/:playerId/assets/grants", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "players.balance", "没有发放玩家资产的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<{ grants: any[]; reason?: string }>();
  return runPlayerOperation(c, shop.id, `staff/players/${c.req.param("playerId")}/assets/grants`, body, async () => {
    const result = await deps.staffAssetCommands.grantAssets({
      staffId: staff.staffId,
      playerId: c.req.param("playerId"),
      grants: (body.grants ?? []).map((g) => ({
        ...g,
        activeAt: g.activeAt ? new Date(g.activeAt) : undefined,
        expiresAt: g.expiresAt ? new Date(g.expiresAt) : undefined,
      })),
    });
    return c.json(toGrantAssetsView(result));
  });
});

// Adjust Assets
staffRouter.post("/players/:playerId/assets/adjustments", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "players.balance", "没有调整玩家资产的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<{ adjustments: any[] }>();
  const result = await deps.staffAssetCommands.adjustAssets({
    staffId: staff.staffId,
    playerId: c.req.param("playerId"),
    adjustments: (body.adjustments ?? []).map((a) => ({
      ...a,
      activeAt: a.activeAt ? new Date(a.activeAt) : undefined,
      expiresAt: a.expiresAt ? new Date(a.expiresAt) : undefined,
    })),
  });
  return c.json(toGrantAssetsView(result));
});

// Adjust Wallet
staffRouter.post("/players/:playerId/wallet/adjustment", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "players.balance", "没有调整玩家余额的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<{ amount: number; reason?: string }>();
  if (!deps.staffAssetCommands.adjustWallet) {
    jsonError(503, "Staff asset commands are not configured.", "STAFF_ASSET_COMMANDS_NOT_CONFIGURED");
  }
  return runPlayerOperation(c, shop.id, `staff/players/${c.req.param("playerId")}/wallet/adjustment`, body, async () => {
    const result = await deps.staffAssetCommands.adjustWallet({
      staffId: staff.staffId,
      playerId: c.req.param("playerId"),
      amount: body.amount,
      reason: body.reason ?? "wallet adjustment",
    });
    return c.json(result);
  });
});

// Add Player Identity
staffRouter.post("/players/:playerId/identities", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "players.manage", "没有管理玩家身份的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<{ provider: string; subject: string }>();
  const identity = await deps.staffPlayerCommands.bindPlayerIdentity({
    staffId: staff.staffId,
    playerId: c.req.param("playerId"),
    provider: body.provider,
    subject: body.subject,
  });
  if (identity.provider === QQ_BOT_PROVIDER) {
    scheduleShopQqPanelSync(c, shop.id, { scopes: ["c2c"] });
  }
  return c.json({ identity: toPlayerIdentityView(identity) }, 201);
});

// The UI sends the stored key verbatim, including legacy spelling and URL dot segments.
staffRouter.delete("/players/:playerId/identities", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "players.manage", "没有管理玩家身份的权限");
  const key = z.object({ provider: z.string(), subject: z.string() }).parse(await c.req.json());
  await getShopDeps(c).staffPlayerCommands.deletePlayerIdentity({ ...key, staffId: staff.staffId, playerId: c.req.param("playerId"), exact: true });
  if (key.provider.trim().toLowerCase() === QQ_BOT_PROVIDER) {
    scheduleShopQqPanelSync(c, shop.id, { scopes: ["c2c"] });
  }
  return c.json({ ok: true });
});

// Remove Player Identity
staffRouter.delete("/players/:playerId/identities/:provider/:subject", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "players.manage", "没有管理玩家身份的权限");
  const deps = getShopDeps(c);
  const provider = c.req.param("provider");
  await deps.staffPlayerCommands.deletePlayerIdentity({
    staffId: staff.staffId,
    playerId: c.req.param("playerId"),
    provider,
    subject: c.req.param("subject"),
  });
  if (provider.trim().toLowerCase() === QQ_BOT_PROVIDER) {
    scheduleShopQqPanelSync(c, shop.id, { scopes: ["c2c"] });
  }
  return c.json({ ok: true });
});

type PlanStartBody = { pricingConfigId?: unknown; pricingConfigIds?: unknown; expectedRevision?: unknown };

/** The plan a staff start names, or undefined for the shop's default plan. */
function namedPlan(body: PlanStartBody): string | undefined {
  const named = typeof body.pricingConfigId === "string" && body.pricingConfigId
    ? [body.pricingConfigId]
    : Array.isArray(body.pricingConfigIds) ? body.pricingConfigIds.filter((id): id is string => typeof id === "string") : [];
  if (named.length > 1) jsonError(400, "一次只能开始一个计费方案", "PRICING_CONFIG_SINGLE_PLAN_REQUIRED");
  return named[0];
}

// Preview a plan start: what would start, stop and keep.
staffRouter.post("/players/:playerId/session/preview", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "sessions.operate", "没有操作场次的权限");
  const body = (await c.req.json<PlanStartBody>().catch(() => ({}))) as PlanStartBody;
  const pricingConfigId = namedPlan(body);
  const preview = await getShopDeps(c).resourceBilling.preview({
    playerId: c.req.param("playerId"),
    ...(pricingConfigId ? { pricingConfigId } : {}),
  });
  return c.json({
    pricingConfigId: preview.pricingConfigId,
    planName: preview.planName,
    revision: preview.revision,
    ...toBillingChangeView(preview),
  });
});

// Start Session: the plan staff named; there is no default plan to fall back on.
staffRouter.post("/players/:playerId/session/start", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "sessions.operate", "没有操作场次的权限");
  const body = (await c.req.json<PlanStartBody>().catch(() => ({}))) as PlanStartBody;
  const pricingConfigId = namedPlan(body);
  if (body.expectedRevision !== undefined && typeof body.expectedRevision !== "string") {
    jsonError(400, "计费确认无效", "VALIDATION_FAILED");
  }
  const result = await getShopDeps(c).resourceBilling.activate({
    playerId: c.req.param("playerId"),
    ...(pricingConfigId ? { pricingConfigId } : {}),
    ...(typeof body.expectedRevision === "string" ? { expectedRevision: body.expectedRevision } : {}),
    metadata: { createdBy: "staff", staffId: staff.staffId },
  });
  return c.json({ session: toSessionView(result.session), billing: toBillingChangeView(result) });
});

// Stop Session
staffRouter.post("/players/:playerId/sessions/:sessionId/stop", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "sessions.operate", "没有操作场次的权限");
  const deps = getShopDeps(c);
  const session = await deps.staffCheckoutCommands.stopSession({
    playerId: c.req.param("playerId"),
    sessionId: c.req.param("sessionId"),
    staffId: staff.staffId,
  });
  return c.json(toStoppedSessionView(session));
});

// Preview Checkout
staffRouter.post("/players/:playerId/checkout/preview", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "sessions.operate", "没有执行结账的权限");
  const deps = getShopDeps(c);
  const result = await deps.staffCheckoutCommands.previewCheckout({
    playerId: c.req.param("playerId"),
  });
  return c.json(toPlayerCheckoutPreviewView(result));
});

// Confirm Checkout
staffRouter.post("/players/:playerId/checkout/confirm", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "sessions.operate", "没有执行结账的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  return runPlayerOperation(c, shop.id, `staff/players/${c.req.param("playerId")}/checkout/confirm`, body, async () => {
    const result = await deps.staffCheckoutCommands.checkout({
      playerId: c.req.param("playerId"),
      staffId: staff.staffId,
    });
    return c.json(toPlayerCheckoutResultView(result));
  });
});

// Override Checkout
staffRouter.post("/players/:playerId/checkout/override", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "sessions.override", "没有手动改价结账的权限");
  const deps = getShopDeps(c);
  const body = z.object({
    sessionId: z.string().optional(),
    finalTotal: z.number().finite().nonnegative(),
    reason: z.string().trim().min(1),
    previewedAt: z.string().optional(),
    expectedSubtotal: z.number().finite().optional(),
    expectedTotal: z.number().finite().optional(),
    operationId: z.string().optional(),
  }).parse(await c.req.json());
  return runPlayerOperation(c, shop.id, `staff/players/${c.req.param("playerId")}/checkout/override`, body, async () => {
    const result = await deps.staffCheckoutCommands.checkoutWithOverride({
      staffId: staff.staffId,
      playerId: c.req.param("playerId"),
      total: body.finalTotal,
      reason: body.reason,
    });
    return c.json(toPlayerCheckoutResultView(result));
  });
});

// Recharge the paid wallet and settle in one atomic checkout transaction.
staffRouter.post("/players/:playerId/checkout/recharge", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "sessions.override", "没有结账快捷充值的权限");
  const deps = getShopDeps(c);
  const body = z.object({
    amount: z.number().finite().positive(),
    operationId: z.string().uuid(),
  }).parse(await c.req.json());
  return runPlayerOperation(c, shop.id, `staff/players/${c.req.param("playerId")}/checkout/recharge`, body, async () => {
    const result = await deps.staffCheckoutCommands.checkoutWithRecharge({
      staffId: staff.staffId,
      playerId: c.req.param("playerId"),
      amount: body.amount,
    });
    return c.json(toPlayerCheckoutResultView(result));
  });
});

// Player Session History
staffRouter.get("/players/:playerId/sessions/history", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "players.read", "没有查看玩家记录的权限");
  const deps = getShopDeps(c);
  if (!deps.playerQueries.listPlayerSessionHistory) {
    jsonError(503, "Player session history queries are not configured.", "PLAYER_SESSION_HISTORY_QUERIES_NOT_CONFIGURED");
  }
  const sessions = await deps.playerQueries.listPlayerSessionHistory(c.req.param("playerId"));
  return c.json(toSessionHistoryView(sessions));
});

// Player Checkouts: every bill the player has settled, archived ones included, newest first.
staffRouter.get("/players/:playerId/checkouts", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "players.read", "没有查看玩家账单的权限");
  const deps = getShopDeps(c);
  if (!deps.staffQueries.listReportCheckouts) {
    jsonError(503, "Report queries are not configured.", "STAFF_REPORT_QUERIES_NOT_CONFIGURED");
  }
  const rawOffset = Number(c.req.query("offset") ?? 0);
  const rawLimit = Number(c.req.query("limit") ?? 50);
  const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  const limit = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50;
  const records = await deps.staffQueries.listReportCheckouts({
    playerId: c.req.param("playerId"), archive: "all", offset, limit: limit + 1,
  });
  return c.json({
    records: records.slice(0, limit),
    page: { limit, offset, hasMore: records.length > limit },
  });
});

// Player Session History Detail
staffRouter.get("/players/:playerId/sessions/:sessionId/history", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "players.read", "没有查看玩家记录的权限");
  const deps = getShopDeps(c);
  if (!deps.playerQueries.getPlayerSessionHistoryDetail) {
    jsonError(503, "Player session history queries are not configured.", "PLAYER_SESSION_HISTORY_QUERIES_NOT_CONFIGURED");
  }
  const detail = await deps.playerQueries.getPlayerSessionHistoryDetail(
    c.req.param("playerId"),
    c.req.param("sessionId"),
  );
  if (!detail) {
    jsonError(404, "Session not found.", "SESSION_NOT_FOUND");
  }
  return c.json(toSessionHistoryDetailView(detail));
});

// Player Redeem Records
staffRouter.get("/players/:playerId/redeem-records", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "players.read", "没有查看玩家兑换记录的权限");
  const deps = getShopDeps(c);
  const records = deps.staffQueries.listPlayerRedeemRecords
    ? await deps.staffQueries.listPlayerRedeemRecords(c.req.param("playerId"))
    : [];
  return c.json(toPlayerRedeemRecordsView(records));
});

// Live Players
staffRouter.get("/live-players", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "sessions.read", "没有查看在店玩家的权限");
  const deps = getShopDeps(c);
  // The browser expects grouped LivePlayerView objects (including sessions[]),
  // not the flat StaffActiveSessionListItem rows returned by listLiveSessions().
  // Flat rows caused a render-time TypeError and an entirely white /live page.
  const players = await deps.staffOperations.listLivePlayers({ summary: true });
  const billingSnapshot = players.length && deps.staffLiveBillingSnapshot
    ? await deps.staffLiveBillingSnapshot(players.map((player) => player.playerId))
    : undefined;
  // Where each person is listed: the resource they occupy or their most specific plan.
  const roster = toRosterView(await deps.roster.list());
  const data = await withPrismAccountIdentities(c.env.DB, shop.id, {
    players, roster, ...(billingSnapshot ? { billingSnapshot } : {}),
  });
  return c.json(data);
});

// Who is in the shop, each listed once; with `?name=`, one resource or one plan only.
staffRouter.get("/roster", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "sessions.read", "没有查看在店名单的权限");
  const deps = getShopDeps(c);
  const name = c.req.query("name")?.trim();
  if (!name) return c.json(toRosterView(await deps.roster.list()));
  const roster = await deps.roster.only(name);
  if (!roster) jsonError(404, `找不到「${name}」`, "ROSTER_TARGET_NOT_FOUND");
  return c.json(toRosterView(roster));
});

// Active Sessions
staffRouter.get("/sessions/active", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "sessions.read", "没有查看在店场次的权限");
  const deps = getShopDeps(c);
  const sessions = await deps.staffQueries.listActiveSessions();
  return c.json({ sessions: sessions.map(toStaffActiveSessionView) });
});

// Reports Summary
staffRouter.get("/reports/summary", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "reports.read", "没有查看经营报表的权限");
  const deps = getShopDeps(c);
  const from = c.req.query("from") ? new Date(c.req.query("from")!) : new Date(Date.now() - 30 * 86400000);
  const to = c.req.query("to") ? new Date(c.req.query("to")!) : new Date();
  if (!deps.staffQueries.getReportsSummary) {
    return c.json(toStaffReportsSummaryView({
      from,
      to,
      revenueTotal: 0 as any,
      sessionCount: 0,
      assetGrantTotal: 0,
      coinCommandCount: 0,
    }));
  }
  const summary = await deps.staffQueries.getReportsSummary({ from, to });
  return c.json(toStaffReportsSummaryView(summary));
});

function isValidLocalDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const utc = new Date(Date.UTC(year!, month! - 1, day!));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month! - 1 &&
    utc.getUTCDate() === day
  );
}

function diffLocalDays(startDate: string, endDate: string): number {
  const [sy, sm, sd] = startDate.split("-").map(Number);
  const [ey, em, ed] = endDate.split("-").map(Number);
  return Math.round(
    (Date.UTC(ey!, em! - 1, ed!) - Date.UTC(sy!, sm! - 1, sd!)) / 86_400_000,
  );
}

// Report settings: how long a stay counts as effective before the rest is a forgotten checkout.
const REPORT_SETTINGS_KEY = "reports.settings";

async function readReportSettings(db: AppBindings["Bindings"]["DB"], shopId: string) {
  const row = await db.prepare("SELECT value_json FROM app_settings WHERE shop_id = ? AND key = ?")
    .bind(shopId, REPORT_SETTINGS_KEY).first<{ value_json: string }>();
  let stored: { stayCapHours?: unknown } = {};
  try {
    stored = row ? JSON.parse(row.value_json) : {};
  } catch {
    // A malformed row reads as the defaults.
  }
  return { stayCapHours: normalizeStayCapHours(stored.stayCapHours) };
}

staffRouter.get("/reports/settings", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "reports.read", "没有查看统计设置的权限");
  return c.json({ settings: await readReportSettings(c.env.DB, shop.id) });
});

staffRouter.put("/reports/settings", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopPermission(c, shop, "reports.manage", "没有修改统计设置的权限");
  const body = z.object({
    stayCapHours: z.number().int().min(MIN_STAY_CAP_HOURS).max(MAX_STAY_CAP_HOURS),
  }).parse(await c.req.json());
  const settings = { stayCapHours: body.stayCapHours };
  await commitConfig({
    db: c.env.DB, env: c.env, shopId: shop.id, editor: { staffId: principal.staffId },
    event: "report_settings.updated", name: appSettingName(REPORT_SETTINGS_KEY),
    effects: [await settingEffect(c.env.DB, shop.id, REPORT_SETTINGS_KEY, settings, { stayCapHours: normalizeStayCapHours(undefined) })],
  });
  return c.json({ settings });
});

// Reports Analytics (Dashboard & History)
staffRouter.get("/reports/analytics", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "reports.read", "没有查看经营报表的权限");
  const deps = getShopDeps(c);
  const rawStartDate = c.req.query("startDate")?.trim();
  const rawEndDate = c.req.query("endDate")?.trim();
  const timeZone = shop.time_zone || "Asia/Shanghai";

  let days: number;
  let startDate: string;
  let endDate: string;
  let queryInput: { days?: number; startDate?: string; endDate?: string; timeZone: string };

  if (rawStartDate !== undefined || rawEndDate !== undefined) {
    if (!rawStartDate || !rawEndDate || !isValidLocalDate(rawStartDate) || !isValidLocalDate(rawEndDate)) {
      jsonError(400, "请选择有效日期范围（最多 366 天）", "INVALID_REPORT_RANGE");
    }
    const span = diffLocalDays(rawStartDate!, rawEndDate!) + 1;
    if (span < 1 || span > 366) {
      jsonError(400, "请选择有效日期范围（最多 366 天）", "INVALID_REPORT_RANGE");
    }
    days = span;
    startDate = rawStartDate!;
    endDate = rawEndDate!;
    queryInput = { days, startDate, endDate, timeZone };
  } else {
    const rawDays = c.req.query("days");
    days = rawDays === undefined ? 7 : Number(rawDays);
    if (days !== 7 && days !== 14 && days !== 30) {
      jsonError(400, "请选择有效天数", "INVALID_REPORT_RANGE");
    }
    endDate = formatLocalDate(new Date(), timeZone);
    startDate = addLocalDays(endDate, -(days - 1));
    queryInput = { days, timeZone };
  }

  if (c.req.query("source") === "1") {
    if (!deps.staffQueries.getReportsAnalyticsSource) {
      jsonError(503, "统计数据暂不可用", "REPORT_SOURCE_UNAVAILABLE");
    }
    return c.json({ source: await deps.staffQueries.getReportsAnalyticsSource!({ ...queryInput, excludedPlayerIds: [...new Set([...(await reportExclusions(c.env.DB, shop.id)), ...reportExcludedPlayers(c.req.query("excludePlayers"))])].sort() }) });
  }

  if (!deps.staffQueries.getReportsAnalytics) {
    return c.json(toStaffReportsAnalyticsView({
      range: {
        days,
        timeZone,
        from: parseLocalDateTime(startDate, "00:00", timeZone),
        to: parseLocalDateTime(addLocalDays(endDate, 1), "00:00", timeZone),
        startDate,
        endDate,
      },
      today: {
        revenueTotal: ZERO_CENTS,
        yesterdayRevenueTotal: ZERO_CENTS,
        checkoutCount: 0,
        yesterdayCheckoutCount: 0,
        visitCount: 0,
        yesterdayVisitCount: 0,
        newPlayerCount: 0,
        coinCount: 0,
        avgDurationMinutes: 0,
        medianDurationMinutes: 0,
      },
      period: {
        revenueTotal: ZERO_CENTS,
        previousRevenueTotal: ZERO_CENTS,
        checkoutCount: 0,
        previousCheckoutCount: 0,
        visitCount: 0,
        uniquePlayerCount: 0,
        newPlayerCount: 0,
        avgTicket: ZERO_CENTS,
        medianTicket: ZERO_CENTS,
        avgDurationMinutes: 0,
        medianDurationMinutes: 0,
        totalEffectiveDurationMinutes: 0,
        totalInactiveDurationMinutes: 0,
        inactiveCheckoutCount: 0,
        coinCount: 0,
        assetGrantCount: 0,
      },
      daily: Array.from({ length: days }, (_, index) => ({
        date: addLocalDays(startDate, index),
        revenue: ZERO_CENTS,
        checkouts: 0,
        visits: 0,
        coins: 0,
      })),
      hourlyVisits: Array.from({ length: 24 }, () => 0),
      paymentMethods: [],
      topDevices: [],
      topDevicesByHeat: [],
    }));
  }
  const analytics = await deps.staffQueries.getReportsAnalytics({ ...queryInput, excludedPlayerIds: await reportExclusions(c.env.DB, shop.id) });
  return c.json(toStaffReportsAnalyticsView(analytics));
});

// Settlement Reports
staffRouter.get("/reports/settlements", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "reports.read", "没有查看经营报表的权限");
  const deps = getShopDeps(c);
  const from = c.req.query("from") ? new Date(c.req.query("from")!) : new Date(0);
  const to = c.req.query("to") ? new Date(c.req.query("to")!) : new Date();
  const offset = Number(c.req.query("offset") ?? 0);
  const limit = Number(c.req.query("limit") ?? 50);
  const settlements = deps.staffQueries.listReportSettlements
    ? await deps.staffQueries.listReportSettlements({ from, to, offset, limit })
    : [];
  return c.json({ settlements: settlements.map(toStaffReportSettlementView) });
});

// Player Reports
staffRouter.get("/reports/players", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "reports.read", "没有查看经营报表的权限");
  const deps = getShopDeps(c);
  const from = c.req.query("from") ? new Date(c.req.query("from")!) : new Date(0);
  const to = c.req.query("to") ? new Date(c.req.query("to")!) : new Date();
  const offset = Number(c.req.query("offset") ?? 0);
  const limit = Number(c.req.query("limit") ?? 50);
  const players = deps.staffQueries.listReportPlayers
    ? await deps.staffQueries.listReportPlayers({ from, to, offset, limit })
    : [];
  return c.json({ players: players.map(toStaffReportPlayerView) });
});

// Checkout Reports: retain the paginated, archivable contract of server-hono.
staffRouter.get("/reports/checkouts", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "reports.read", "没有查看历史账单的权限");
  const deps = getShopDeps(c);
  const from = c.req.query("from") ? new Date(c.req.query("from")!) : null;
  const to = c.req.query("to") ? new Date(c.req.query("to")!) : null;
  if (!from || !to || !Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to) {
    jsonError(400, "请选择有效日期", "INVALID_REPORT_RANGE");
  }
  const archive = c.req.query("archive") ?? "active";
  if (archive !== "active" && archive !== "archived" && archive !== "all") {
    jsonError(400, "无效的归档筛选", "INVALID_REPORT_FILTER");
  }
  if (!deps.staffQueries.listReportCheckouts) {
    jsonError(503, "Report queries are not configured.", "STAFF_REPORT_QUERIES_NOT_CONFIGURED");
  }
  const rawOffset = Number(c.req.query("offset") ?? 0);
  const rawLimit = Number(c.req.query("limit") ?? 50);
  const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  const limit = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50;
  const records = await deps.staffQueries.listReportCheckouts({ from, to, archive, offset, limit: limit + 1, excludedPlayerIds: archive === "active" ? [...new Set([...(await reportExclusions(c.env.DB, shop.id)), ...reportExcludedPlayers(c.req.query("excludePlayers"))])] : [] });
  return c.json({
    records: records.slice(0, limit),
    page: { limit, offset, hasMore: records.length > limit },
  });
});

staffRouter.post("/reports/checkouts/:checkoutId/archive", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopPermission(c, shop, "reports.manage", "没有归档账单的权限");
  const deps = getShopDeps(c);
  if (!deps.staffReportCommands) {
    jsonError(503, "Report commands are not configured.", "STAFF_REPORT_COMMANDS_NOT_CONFIGURED");
  }
  const body = (await c.req.json<{ archived?: unknown }>().catch(() => ({}))) as { archived?: unknown };
  if (typeof body.archived !== "boolean") {
    jsonError(400, "无效的归档状态", "INVALID_REQUEST");
  }
  await deps.staffReportCommands.setArchived({
    checkoutId: c.req.param("checkoutId"),
    archived: body.archived,
    staffId: principal.staffId,
  });
  return c.json({ archived: body.archived });
});

// Checkout Report Detail
staffRouter.get("/reports/checkouts/:checkoutId", async (c) => {
  const shop = getShop(c);
  await requireShopAnyPermission(c, shop, ["reports.read", "players.read"], "没有查看账单详情的权限");
  const deps = getShopDeps(c);
  const detail = deps.staffQueries.getReportCheckout
    ? await deps.staffQueries.getReportCheckout(c.req.param("checkoutId"))
    : null;
  if (!detail) {
    jsonError(404, "Checkout report not found.", "CHECKOUT_REPORT_NOT_FOUND");
  }
  return c.json(detail);
});

// Platform Binding Confirm
staffRouter.post("/platform-binding/confirm", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "players.manage", "没有玩家管理权限");
  return confirmPlatformBinding(c, shop, "staff");
});

// Shop-wide operation & event history (resource and non-resource operations)
staffRouter.get("/events", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "audit.read", "没有查看操作日志的权限");
  return c.json(await listShopOperationEvents(c.env.DB, shop.id, {
    scope: c.req.query("scope"),
    resourceId: c.req.query("resourceId") ?? c.req.query("deviceId"),
    category: c.req.query("category"),
    capability: c.req.query("capability"),
    playerId: c.req.query("playerId"),
    onlyEffects: c.req.query("onlyEffects"),
    limit: c.req.query("limit"),
    before: c.req.query("before"),
  }));
});

staffRouter.get("/orders", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "orders.read", "没有查看订单的权限");
  return c.json(await listShopOrders(c.env.DB, shop.id, {
    type: c.req.query("type"),
    status: c.req.query("status"),
    playerId: c.req.query("playerId"),
    limit: c.req.query("limit"),
    before: c.req.query("before"),
  }));
});

for (const [action, voided] of [["void", true], ["restore", false]] as const) {
  staffRouter.post(`/orders/:orderId/${action}`, async (c) => {
    const shop = getShop(c);
    const principal = await requireShopPermission(c, shop, "orders.manage", "没有审核或管理订单的权限");
    const { reason } = z.object({ reason: z.string().trim().max(500).optional() }).parse(await c.req.json().catch(() => ({})));
    await markShopOrder(c.env.DB, shop.id, getShopDeps(c).repositories.events,
      { orderId: c.req.param("orderId"), voided, staffId: principal.staffId, ...(reason ? { reason } : {}) });
    return c.json({ ok: true });
  });
}

/** Restocking or counting a kiosk's product: requires orders.manage or resources.manage. */
staffRouter.post("/resources/:resourceId/stock", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopAnyPermission(c, shop, ["orders.manage", "resources.manage"], "没有调整商品库存的权限");
  const body = z.object({
    operationId: z.string().uuid(), productId: z.string().min(1).max(80),
    add: z.number().int().min(-SHOP_STOCK_LIMIT).max(SHOP_STOCK_LIMIT).refine((n) => n !== 0).optional(),
    set: z.number().int().min(0).max(SHOP_STOCK_LIMIT).nullable().optional(),
  }).strict().refine((value) => (value.add === undefined) !== (value.set === undefined), "add 和 set 只能给一个").parse(await c.req.json());
  const adjustment: StockAdjustment = body.add !== undefined ? { add: body.add } : { set: body.set ?? null };
  const resourceId = c.req.param("resourceId");
  const resource = await loadResource(c.env.DB, shop.id, resourceId);
  const config = resource?.capabilities.get("shop")?.config as ShopConfig | undefined;
  const product = config?.products.find((item) => item.id === body.productId);
  if (!resource || !product) jsonError(404, "没有找到这件商品", "NOT_FOUND");
  // Sent again after its answer was lost, it has already happened.
  const done = await c.env.DB.prepare("SELECT 1 FROM shop_events WHERE shop_id=? AND id=?").bind(shop.id, `stock:${body.operationId}`).first();
  const stock = done ? null : await readShopStock(c.env.DB, shop.id, resourceId);
  // A count that finds what is already recorded changes nothing.
  if (stock && !("set" in adjustment && (stock[product.id] ?? null) === adjustment.set)) {
    if ("add" in adjustment) {
      const left = stock[product.id];
      if (left === undefined) jsonError(409, "这件商品不限量，请先设置库存数量", "SHOP_STOCK_UNCOUNTED");
      if (left + adjustment.add < 0) jsonError(409, `库存只有 ${left} 件`, "SHOP_OUT_OF_STOCK");
      if (left + adjustment.add > SHOP_STOCK_LIMIT) jsonError(409, `库存最多记到 ${SHOP_STOCK_LIMIT} 件`, "SHOP_STOCK_TOO_LARGE");
    }
    await commitStockAdjustment(getShopDeps(c).repositories.events, {
      operationId: body.operationId, resourceId, resourceName: resource.name, staffId: principal.staffId, product, adjustment,
    });
  }
  return c.json({ stock: await readShopStock(c.env.DB, shop.id, resourceId) });
});

staffRouter.get("/settings", async (c) => {
  // This settings DTO contains HA / TTLock access tokens and Hinata passwords.
  const shop = getShop(c);
  await requireShopOwner(c, shop, "Owner principal required.");
  const [settings, identityNameSources] = await Promise.all([
    getShopDeps(c).staffSettingsCommands.getSettings(),
    listShopIdentityNameSources(c.env.DB, shop.id),
  ]);
  return c.json({ settings, identityNameSources });
});
staffRouter.put("/settings", async (c) => {
  const principal = await requireShopOwner(c, getShop(c), "Owner principal required.", { ensureStaffRow: true });
  const body = await c.req.json();
  const settings = await getShopDeps(c).staffSettingsCommands.updateSettings(body, { staffId: principal.staffId });
  return c.json({ settings });
});

// Device-scoped global settings (coin cooldown & TTLock connection) for resources.manage staff.
staffRouter.get("/device-settings", async (c) => {
  await requireShopPermission(c, getShop(c), "resources.manage", "没有配置设备的权限");
  const all = await getShopDeps(c).staffSettingsCommands.getSettings();
  return c.json({
    settings: {
      operations: all.operations,
      ttLockConnection: all.ttLockConnection,
    },
  });
});
staffRouter.put("/device-settings", async (c) => {
  const principal = await requireShopPermission(c, getShop(c), "resources.manage", "没有配置设备的权限");
  const body = await c.req.json<{ operations?: unknown; ttLockConnection?: unknown }>();
  const current = await getShopDeps(c).staffSettingsCommands.getSettings();
  const updated = await getShopDeps(c).staffSettingsCommands.updateSettings(
    {
      ...current,
      ...(body.operations !== undefined ? { operations: body.operations as typeof current.operations } : {}),
      ...(body.ttLockConnection !== undefined ? { ttLockConnection: body.ttLockConnection as typeof current.ttLockConnection } : {}),
    },
    { staffId: principal.staffId },
  );
  return c.json({
    settings: {
      operations: updated.operations,
      ttLockConnection: updated.ttLockConnection,
    },
  });
});

/** Bulk checkout used by the MCP staff tool. */
staffRouter.post("/sessions/active/checkout", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "sessions.operate", "没有执行结账的权限");
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({}));
  return runPlayerOperation(c, shop.id, "staff/sessions/active/checkout", body, async () => {
    const settled = await getShopDeps(c).staffOperations.checkoutAllActivePlayers();
    return c.json({ settlements: settled.map(toPlayerCheckoutResultView) });
  });
});
