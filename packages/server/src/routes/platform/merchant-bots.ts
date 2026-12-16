/**
 * Standalone Shop Bots API (`/api/v1/merchant/bots` & `/api/v1/merchant/bot-chats`).
 *
 * Manages first-class `shop_bots` instances with canonical `BotConfigV2`,
 * independent Koishi integration tokens and encrypted QQ Official AppSecrets,
 * live status, QQ command panel sync, portable JSON export/import, and
 * bot-scoped chat directories (strictly isolating `qqbot:*` per AppID).
 */
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  createDefaultBotConfigV2,
  exportBotV2Config,
  mergeImportedBotV2Config,
  parseBotConfigV2,
  validateBotConfigV2Input,
  type BotAdapterId,
  type BotConfigV2,
} from "@prism/core";
import type { AppBindings } from "../../bindings.js";
import { encryptSecret, randomToken, sha256Hex } from "../../crypto.js";
import { connectedBots, notifyBotsChangedAfter } from "../../durable-objects/shop-hub-client.js";
import {
  commitConfig,
  configEffect,
  configRemoval,
  readConfigRow,
  type ConfigEffect,
} from "../../events/config-events.js";
import { jsonError } from "../../http.js";
import { logger } from "../../log.js";
import { requireUser } from "../../middleware/auth.js";
import {
  botTokenRelease,
  findBotById,
  listShopBots,
  type BotResource,
} from "../../resources/bot.js";
import { listShopBotChats, writeShopBotChatsSettings } from "../../resources/bot-chats.js";
import {
  loadQqOfficialBotByPublicId,
  QqBotApiError,
  QqBotOpenApiClient,
  readQqBotRuntimeStates,
  syncQqBotPanelsForShop,
} from "../../resources/qq-bot/index.js";
import { assertResourceShop, canConfigureResource } from "./merchant-resources.js";

const log = logger("merchant-bots");

export const merchantBotRouter = new Hono<AppBindings>();
type C = Context<AppBindings>;

const MAX_BOT_CONFIG_IMPORT_BYTES = 2 * 1024 * 1024;

function encryptionKey(c: C): string {
  const key = c.env.URL_ENCRYPTION_KEY;
  if (!key) jsonError(503, "密钥加密服务尚未配置", "ENCRYPTION_NOT_CONFIGURED");
  return key;
}

function webhookOrigin(c: C): string {
  return (c.env.APP_ORIGIN || new URL(c.req.url).origin).replace(/\/+$/, "");
}

async function presentBots(c: C, shopId: string, bots: readonly BotResource[]) {
  if (!bots.length) return [];
  const tokenIds = bots.map((b) => b.tokenId).filter((id): id is string => Boolean(id));
  const [tokenRows, qqRuntime, onlineIds] = await Promise.all([
    tokenIds.length
      ? c.env.DB.prepare(
          `SELECT id, last_used_at FROM api_tokens
           WHERE shop_id = ? AND status = 'active' AND id IN (SELECT value FROM json_each(?))`,
        )
          .bind(shopId, JSON.stringify(tokenIds))
          .all<{ id: string; last_used_at: string | null }>()
          .then((res) => res.results)
      : Promise.resolve([] as Array<{ id: string; last_used_at: string | null }>),
    readQqBotRuntimeStates(
      c.env.DB,
      shopId,
      bots.map((b) => b.id),
      ["qq_status"],
    ),
    connectedBots(c.env, shopId).catch(() => null),
  ]);

  const tokenMap = new Map(tokenRows.map((row) => [row.id, row]));
  const onlineSet = onlineIds ? new Set(onlineIds) : null;
  const origin = webhookOrigin(c);

  return bots.map((bot) => {
    const token = bot.tokenId ? tokenMap.get(bot.tokenId) : undefined;
    const qqStatus = qqRuntime.statusByBotId.get(bot.id);
    const botOnline =
      bot.adapter === "koishi"
        ? bot.enabled && Boolean(token)
          ? onlineSet
            ? onlineSet.has(bot.id)
            : null
          : false
        : null;
    const botLastUsedAt =
      bot.adapter === "qq_official"
        ? (qqStatus?.lastWebhookAt ?? token?.last_used_at ?? null)
        : (token?.last_used_at ?? qqStatus?.lastWebhookAt ?? null);
    return {
      id: bot.id,
      publicId: bot.publicId,
      shopId: bot.shopId,
      name: bot.name,
      enabled: bot.enabled,
      adapter: bot.adapter,
      config: bot.config,
      hasBotToken: Boolean(token),
      botLastUsedAt,
      botOnline,
      hasQqOfficialSecret: bot.hasQqOfficialSecret,
      qqOfficialWebhookUrl: `${origin}/integration/qq-bot/${encodeURIComponent(bot.publicId)}`,
      qqOfficialLastWebhookAt: qqStatus?.lastWebhookAt ?? null,
      createdAt: bot.createdAt,
      updatedAt: bot.updatedAt,
    };
  });
}

function scheduleQqPanelSync(c: C, botPublicId: string) {
  let ctx: { waitUntil(promise: Promise<unknown>): void } | null = null;
  try {
    ctx = c.executionCtx;
  } catch {
    return;
  }
  const appOriginOverride = webhookOrigin(c);
  const work = (async () => {
    try {
      const key = c.env.URL_ENCRYPTION_KEY;
      if (!key) return;
      const loaded = await loadQqOfficialBotByPublicId(c.env.DB, botPublicId, key);
      if (!loaded || !loaded.bot.enabled) return;
      const client = new QqBotOpenApiClient({
        appId: loaded.qqOfficial.appId,
        clientSecret: loaded.clientSecret,
        sandbox: loaded.qqOfficial.sandbox,
      });
      await syncQqBotPanelsForShop(c.env, loaded, client, {
        appOriginOverride,
      });
    } catch (error) {
      log.warn("best-effort QQ panel sync after bot save failed", {
        event: "qq_bot_panel_autosync_failed",
        botPublicId,
        error,
      });
    }
  })();
  ctx.waitUntil(work);
}

const createBotInput = z.object({
  shopId: z.string().min(1),
  name: z.string().trim().min(1, "请填写机器人名称").max(64),
  enabled: z.boolean().optional(),
  adapter: z.enum(["koishi", "qq_official"]).optional(),
  config: z.unknown().optional(),
  issueToken: z.boolean().optional(),
  qqOfficialSecret: z.string().trim().max(256).optional(),
}).strict();

const updateBotInput = z.object({
  name: z.string().trim().min(1, "请填写机器人名称").max(64).optional(),
  enabled: z.boolean().optional(),
  adapter: z.enum(["koishi", "qq_official"]).optional(),
  config: z.unknown().optional(),
  rotateToken: z.boolean().optional(),
  qqOfficialSecret: z.string().trim().max(256).optional(),
  clearQqOfficialSecret: z.boolean().optional(),
}).strict();

// List all bots in a shop
merchantBotRouter.get("/bots", async (c) => {
  const user = requireUser(c);
  const shopId = c.req.query("shopId");
  if (!shopId) jsonError(400, "请选择店铺", "SHOP_REQUIRED");
  await assertResourceShop(c, user, shopId);
  const bots = await listShopBots(c.env.DB, shopId);
  return c.json({ bots: await presentBots(c, shopId, bots) });
});

// Create a new standalone bot
merchantBotRouter.post("/bots", async (c) => {
  const user = requireUser(c);
  const body = createBotInput.parse(await c.req.json());
  const { shopId } = body;
  await assertResourceShop(c, user, shopId);
  if (!(await canConfigureResource(c, user, shopId))) {
    jsonError(403, "只读账号不能新建机器人", "FORBIDDEN");
  }

  const botId = crypto.randomUUID();
  const publicId = randomToken(12);
  const adapter: BotAdapterId = body.adapter ?? "koishi";
  const baseConfig: BotConfigV2 =
    body.config !== undefined ? parseBotConfigV2(body.config) : createDefaultBotConfigV2(adapter);
  const config: BotConfigV2 = {
    ...baseConfig,
    connection: {
      ...baseConfig.connection,
      adapter,
    },
  };
  const configErr = validateBotConfigV2Input(config, body.config);
  if (configErr) jsonError(422, configErr, "BOT_CONFIG_INVALID");

  const effects: Array<ConfigEffect | null> = [];
  let tokenId: string | null = null;
  let issuedToken: string | undefined;

  if (body.issueToken ?? adapter === "koishi") {
    tokenId = crypto.randomUUID();
    issuedToken = `prism_integration_${randomToken(24)}`;
    effects.push(
      configEffect("api_token", { id: tokenId }, body.name, null, {
        label: body.name,
        role: "integration",
        token_prefix: "prism_integration",
        token_hash: await sha256Hex(issuedToken),
        status: "active",
      }),
    );
  }

  const secretObj: Record<string, string> = {};
  if (body.qqOfficialSecret) {
    secretObj.qqOfficialSecret = await encryptSecret(body.qqOfficialSecret, encryptionKey(c));
  }

  effects.push(
    configEffect("shop_bot", { id: botId }, body.name, null, {
      public_id: publicId,
      name: body.name,
      enabled: body.enabled === false ? 0 : 1,
      adapter,
      token_id: tokenId,
      config_json: JSON.stringify(config),
      secret_json: JSON.stringify(secretObj),
    }),
  );

  await commitConfig({
    db: c.env.DB,
    env: c.env,
    shopId,
    editor: user,
    event: "bot.created",
    name: body.name,
    effects,
  });

  notifyBotsChangedAfter(c, shopId);
  if (adapter === "qq_official" && body.qqOfficialSecret && config.connection.qqOfficial?.appId) {
    scheduleQqPanelSync(c, publicId);
  }

  const created = await findBotById(c.env.DB, shopId, botId);
  if (!created) jsonError(500, "机器人创建失败", "BOT_SAVE_FAILED");
  const [presented] = await presentBots(c, shopId, [created]);
  return c.json(
    {
      bot: presented,
      ...(issuedToken ? { botToken: issuedToken } : {}),
    },
    201,
  );
});

// Update an existing standalone bot
merchantBotRouter.patch("/bots/:id", async (c) => {
  const user = requireUser(c);
  const botId = c.req.param("id");
  const existingRow = await c.env.DB.prepare(
    "SELECT shop_id, public_id FROM shop_bots WHERE id = ?",
  )
    .bind(botId)
    .first<{ shop_id: string; public_id: string }>();
  if (!existingRow) jsonError(404, "没有找到这个机器人", "BOT_NOT_FOUND");
  const shopId = existingRow.shop_id;
  await assertResourceShop(c, user, shopId);
  if (!(await canConfigureResource(c, user, shopId))) {
    jsonError(403, "只读账号不能修改机器人", "FORBIDDEN");
  }

  const beforeRow = await readConfigRow(c.env.DB, shopId, "shop_bot", { id: botId });
  const beforeBot = await findBotById(c.env.DB, shopId, botId);
  if (!beforeRow || !beforeBot) jsonError(404, "没有找到这个机器人", "BOT_NOT_FOUND");

  const body = updateBotInput.parse(await c.req.json());
  const nextName = body.name ?? beforeBot.name;
  const nextEnabled = body.enabled ?? beforeBot.enabled;
  const parsedConfig = body.config !== undefined ? parseBotConfigV2(body.config) : beforeBot.config;
  const nextAdapter: BotAdapterId = body.adapter ?? parsedConfig.connection.adapter ?? beforeBot.adapter;
  const nextConfig: BotConfigV2 = {
    ...parsedConfig,
    connection: {
      ...parsedConfig.connection,
      adapter: nextAdapter,
    },
  };
  const configErr = validateBotConfigV2Input(nextConfig, body.config);
  if (configErr) jsonError(422, configErr, "BOT_CONFIG_INVALID");

  const now = new Date().toISOString();
  const effects: Array<ConfigEffect | null> = [];
  let nextTokenId = beforeBot.tokenId;
  let issuedToken: string | undefined;

  const needsToken = body.rotateToken || (nextAdapter === "koishi" && !nextTokenId);
  if (needsToken) {
    const newTokenId = crypto.randomUUID();
    issuedToken = `prism_integration_${randomToken(24)}`;
    effects.push(
      configEffect("api_token", { id: newTokenId }, nextName, null, {
        label: nextName,
        role: "integration",
        token_prefix: "prism_integration",
        token_hash: await sha256Hex(issuedToken),
        status: "active",
      }),
    );
    if (beforeBot.tokenId) {
      effects.push(await botTokenRelease(c.env.DB, shopId, beforeBot.tokenId, botId, now));
    }
    nextTokenId = newTokenId;
  }

  let secretObj: Record<string, string> = {};
  try {
    const parsedSec = JSON.parse(String(beforeRow.secret_json || "{}")) as unknown;
    if (parsedSec && typeof parsedSec === "object" && !Array.isArray(parsedSec)) {
      secretObj = { ...(parsedSec as Record<string, string>) };
    }
  } catch {
    secretObj = {};
  }
  if (body.clearQqOfficialSecret) {
    delete secretObj.qqOfficialSecret;
  } else if (body.qqOfficialSecret) {
    secretObj.qqOfficialSecret = await encryptSecret(body.qqOfficialSecret, encryptionKey(c));
  }

  effects.push(
    configEffect("shop_bot", { id: botId }, nextName, beforeRow, {
      name: nextName,
      enabled: nextEnabled ? 1 : 0,
      adapter: nextAdapter,
      token_id: nextTokenId,
      config_json: JSON.stringify(nextConfig),
      secret_json: JSON.stringify(secretObj),
    }),
  );

  await commitConfig({
    db: c.env.DB,
    env: c.env,
    shopId,
    editor: user,
    event: "bot.updated",
    name: nextName,
    effects,
  });

  notifyBotsChangedAfter(c, shopId);
  if (
    nextEnabled &&
    nextAdapter === "qq_official" &&
    nextConfig.connection.qqOfficial?.appId &&
    Boolean(secretObj.qqOfficialSecret)
  ) {
    scheduleQqPanelSync(c, existingRow.public_id);
  }

  const updated = await findBotById(c.env.DB, shopId, botId);
  if (!updated) jsonError(500, "机器人保存失败", "BOT_SAVE_FAILED");
  const [presented] = await presentBots(c, shopId, [updated]);
  return c.json({
    bot: presented,
    ...(issuedToken ? { botToken: issuedToken } : {}),
  });
});

// Delete a standalone bot
merchantBotRouter.delete("/bots/:id", async (c) => {
  const user = requireUser(c);
  const botId = c.req.param("id");
  const existingRow = await c.env.DB.prepare(
    "SELECT shop_id, name, token_id FROM shop_bots WHERE id = ?",
  )
    .bind(botId)
    .first<{ shop_id: string; name: string; token_id: string | null }>();
  if (!existingRow) jsonError(404, "没有找到这个机器人", "BOT_NOT_FOUND");
  const shopId = existingRow.shop_id;
  await assertResourceShop(c, user, shopId);
  if (!(await canConfigureResource(c, user, shopId))) {
    jsonError(403, "只读账号不能删除机器人", "FORBIDDEN");
  }

  const now = new Date().toISOString();
  await commitConfig({
    db: c.env.DB,
    env: c.env,
    shopId,
    editor: user,
    event: "bot.deleted",
    name: existingRow.name,
    effects: [
      await configRemoval(c.env.DB, shopId, "shop_bot", { id: botId }, existingRow.name),
      existingRow.token_id ? await botTokenRelease(c.env.DB, shopId, existingRow.token_id, botId, now) : null,
    ],
  });

  notifyBotsChangedAfter(c, shopId);
  return c.json({ ok: true });
});

// Test QQ Official Bot OpenAPI credentials / connectivity
merchantBotRouter.post("/bots/:id/qq-bot/test", async (c) => {
  const user = requireUser(c);
  const botId = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT shop_id, public_id FROM shop_bots WHERE id = ?")
    .bind(botId)
    .first<{ shop_id: string; public_id: string }>();
  if (!row) jsonError(404, "没有找到这个机器人", "BOT_NOT_FOUND");
  await assertResourceShop(c, user, row.shop_id);
  if (!(await canConfigureResource(c, user, row.shop_id))) {
    jsonError(403, "需要店铺管理员权限才能测试机器人连接", "FORBIDDEN");
  }

  const loaded = await loadQqOfficialBotByPublicId(c.env.DB, row.public_id, encryptionKey(c));
  if (!loaded) {
    jsonError(400, "请先保存 QQ 官方机器人的 AppID 和 AppSecret，并确保接入方式为 QQ 官方机器人", "QQ_BOT_NOT_CONFIGURED");
  }
  const client = new QqBotOpenApiClient({
    appId: loaded.qqOfficial.appId,
    clientSecret: loaded.clientSecret,
    sandbox: loaded.qqOfficial.sandbox,
  });
  const started = Date.now();
  try {
    await client.getAccessToken({ forceRefresh: true });
    const latencyMs = Math.max(0, Date.now() - started);
    return c.json({
      ok: true,
      appId: loaded.qqOfficial.appId,
      sandbox: Boolean(loaded.qqOfficial.sandbox),
      latencyMs,
    });
  } catch (error) {
    if (error instanceof QqBotApiError) {
      jsonError(502, `QQ 官方机器人连接测试失败：${error.message}`, "QQ_BOT_API_ERROR");
    }
    throw error;
  }
});

// Sync QQ Official Bot `/` command panels
merchantBotRouter.post("/bots/:id/qq-bot/sync-commands", async (c) => {
  const user = requireUser(c);
  const botId = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT shop_id, public_id FROM shop_bots WHERE id = ?")
    .bind(botId)
    .first<{ shop_id: string; public_id: string }>();
  if (!row) jsonError(404, "没有找到这个机器人", "BOT_NOT_FOUND");
  await assertResourceShop(c, user, row.shop_id);
  if (!(await canConfigureResource(c, user, row.shop_id))) {
    jsonError(403, "需要店铺管理员权限才能同步指令面板", "FORBIDDEN");
  }

  const loaded = await loadQqOfficialBotByPublicId(c.env.DB, row.public_id, encryptionKey(c));
  if (!loaded) {
    jsonError(400, "请先保存 QQ 官方机器人的 AppID 和 AppSecret，并确保接入方式为 QQ 官方机器人", "QQ_BOT_NOT_CONFIGURED");
  }
  const client = new QqBotOpenApiClient({
    appId: loaded.qqOfficial.appId,
    clientSecret: loaded.clientSecret,
    sandbox: loaded.qqOfficial.sandbox,
  });
  try {
    const panels = await syncQqBotPanelsForShop(c.env, loaded, client, {
      appOriginOverride: webhookOrigin(c),
    });
    return c.json({ panels });
  } catch (error) {
    if (error instanceof QqBotApiError) {
      jsonError(502, `同步 QQ 指令面板失败：${error.message}`, "QQ_BOT_API_ERROR");
    }
    throw error;
  }
});

// Export portable BotConfigV2 JSON (credentials stripped)
merchantBotRouter.get("/bots/:id/export", async (c) => {
  const user = requireUser(c);
  const botId = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT shop_id FROM shop_bots WHERE id = ?")
    .bind(botId)
    .first<{ shop_id: string }>();
  if (!row) jsonError(404, "没有找到这个机器人", "BOT_NOT_FOUND");
  await assertResourceShop(c, user, row.shop_id);
  const bot = await findBotById(c.env.DB, row.shop_id, botId);
  if (!bot) jsonError(404, "没有找到这个机器人", "BOT_NOT_FOUND");
  const includeChatBindings = c.req.query("includeChats") === "1";
  return c.json(exportBotV2Config(bot.config, { botName: bot.name, includeChatBindings }));
});

// Import Bot config (v2 or legacy v1) into an existing bot without touching credentials
merchantBotRouter.post("/bots/:id/import", async (c) => {
  const user = requireUser(c);
  const botId = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT shop_id, name FROM shop_bots WHERE id = ?")
    .bind(botId)
    .first<{ shop_id: string; name: string }>();
  if (!row) jsonError(404, "没有找到这个机器人", "BOT_NOT_FOUND");
  const shopId = row.shop_id;
  await assertResourceShop(c, user, shopId);
  if (!(await canConfigureResource(c, user, shopId))) {
    jsonError(403, "只读账号不能导入机器人配置", "FORBIDDEN");
  }

  const contentLength = Number(c.req.header("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > MAX_BOT_CONFIG_IMPORT_BYTES) {
    jsonError(413, "配置文件过大（上限 2 MiB）", "BOT_CONFIG_IMPORT_TOO_LARGE");
  }
  const rawText = await c.req.text().catch(() => "");
  if (new TextEncoder().encode(rawText).byteLength > MAX_BOT_CONFIG_IMPORT_BYTES) {
    jsonError(413, "配置文件过大（上限 2 MiB）", "BOT_CONFIG_IMPORT_TOO_LARGE");
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    jsonError(422, "导入内容不是有效的 JSON", "BOT_CONFIG_IMPORT_INVALID");
  }

  const beforeRow = await readConfigRow(c.env.DB, shopId, "shop_bot", { id: botId });
  const beforeBot = await findBotById(c.env.DB, shopId, botId);
  if (!beforeRow || !beforeBot) jsonError(404, "没有找到这个机器人", "BOT_NOT_FOUND");

  let merged: ReturnType<typeof mergeImportedBotV2Config>;
  try {
    merged = mergeImportedBotV2Config(beforeBot.config, parsedJson);
  } catch (err) {
    jsonError(422, err instanceof Error ? err.message : "导入配置无效", "BOT_CONFIG_IMPORT_INVALID");
  }

  const rawImportConfig =
    parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)
      ? "config" in parsedJson
        ? (parsedJson as { config?: unknown }).config
        : "settings" in parsedJson
          ? (parsedJson as { settings?: unknown }).settings
          : parsedJson
      : parsedJson;
  const configErr = validateBotConfigV2Input(merged.config, rawImportConfig);
  if (configErr) {
    jsonError(422, configErr, "BOT_CONFIG_IMPORT_INVALID");
  }

  // Validate doorResourceId against existing shop doors
  const warnings: Array<{ code: string; message: string }> = [...merged.warnings];
  let finalConfig = merged.config;
  if (finalConfig.door.resourceId) {
    const doorExists = await c.env.DB.prepare(
      "SELECT 1 FROM device_capabilities WHERE shop_id = ? AND device_id = ? AND capability = 'door'",
    )
      .bind(shopId, finalConfig.door.resourceId)
      .first();
    if (!doorExists) {
      finalConfig = {
        ...finalConfig,
        door: { ...finalConfig.door, resourceId: null },
      };
      warnings.push({
        code: "door_resource_reset",
        message: "导入配置中的门锁资源在本店不存在，已自动重置为自动选择",
      });
    }
  }

  await commitConfig({
    db: c.env.DB,
    env: c.env,
    shopId,
    editor: user,
    event: "bot.updated",
    name: beforeBot.name,
    effects: [
      configEffect("shop_bot", { id: botId }, beforeBot.name, beforeRow, {
        config_json: JSON.stringify(finalConfig),
      }),
    ],
  });

  notifyBotsChangedAfter(c, shopId);
  if (
    beforeBot.enabled &&
    beforeBot.adapter === "qq_official" &&
    finalConfig.connection.qqOfficial?.appId &&
    beforeBot.hasQqOfficialSecret
  ) {
    scheduleQqPanelSync(c, beforeBot.publicId);
  }
  const updated = await findBotById(c.env.DB, shopId, botId);
  if (!updated) jsonError(500, "机器人保存失败", "BOT_SAVE_FAILED");
  const [presented] = await presentBots(c, shopId, [updated]);
  return c.json({ bot: presented, summary: merged.summary, warnings });
});

// Bot-scoped chat directory (strictly isolates `qqbot:*` per botId!)
merchantBotRouter.get("/bots/:id/chats", async (c) => {
  const user = requireUser(c);
  const botId = c.req.param("id");
  const row = await c.env.DB.prepare("SELECT shop_id FROM shop_bots WHERE id = ?")
    .bind(botId)
    .first<{ shop_id: string }>();
  if (!row) jsonError(404, "没有找到这个机器人", "BOT_NOT_FOUND");
  await assertResourceShop(c, user, row.shop_id);
  return c.json(await listShopBotChats(c.env.DB, row.shop_id, { botId }));
});

const botChatsUpdateInput = z.object({
  shopId: z.string().min(1).optional(),
  botId: z.string().min(1).optional(),
  chats: z
    .array(
      z.object({
        channel: z.string().trim().min(1).max(120),
        name: z.string().trim().max(64).optional(),
      }),
    )
    .max(200),
});

merchantBotRouter.get("/bot-chats", async (c) => {
  const user = requireUser(c);
  const shopId = c.req.query("shopId");
  const botId = c.req.query("botId") || undefined;
  if (!shopId) jsonError(400, "请选择店铺", "SHOP_REQUIRED");
  await assertResourceShop(c, user, shopId);
  return c.json(await listShopBotChats(c.env.DB, shopId, botId ? { botId } : undefined));
});

merchantBotRouter.put("/bot-chats", async (c) => {
  const user = requireUser(c);
  const body = botChatsUpdateInput.parse(await c.req.json());
  const shopId = c.req.query("shopId") ?? body.shopId;
  const botId = c.req.query("botId") ?? body.botId;
  if (!shopId) jsonError(400, "请选择店铺", "SHOP_REQUIRED");
  await assertResourceShop(c, user, shopId);
  if (!(await canConfigureResource(c, user, shopId))) {
    jsonError(403, "只读账号不能配置群聊备注", "FORBIDDEN");
  }
  const directory = await writeShopBotChatsSettings({
    db: c.env.DB,
    env: c.env,
    shopId,
    editor: user,
    settings: { chats: body.chats },
    ...(botId ? { botId } : {}),
  });
  return c.json(directory);
});
