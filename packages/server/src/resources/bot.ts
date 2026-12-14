/**
 * Standalone shop bots (`shop_bots` + `shop_bot_state`).
 *
 * Bots are first-class shop entities decoupled from physical venue resources
 * (`machines` / `device_capabilities`). A Koishi Bot connects with its
 * `api_tokens` credential (`shop_bots.token_id`), while a QQ Official Bot
 * receives webhooks at `/integration/qq-bot/:botPublicId` (`shop_bots.public_id`).
 *
 * What the bot needs to know about the shop (who is staff, what the currency is
 * called, which tables and door exist, and which plan `/login` bills) is read
 * from the platform when asked, never configured twice.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import {
  PrismDomainError,
  buildBotV2RuntimeSettingsView,
  parseBotConfigV2,
  type BotAdapterId,
  type BotConfigV2,
  type BotEntryPricingRef,
} from "@prism/core";
import { configEffect, readConfigRow, type ConfigEffect } from "../events/config-events.js";
import { jsonError } from "../http.js";
import { logger } from "../log.js";
import { ACCOUNT_PROFILES_SQL } from "./account-profiles.js";
import { platformIdentitySql } from "./platform-identities.js";

export type BotResource = {
  id: string;
  publicId: string;
  shopId: string;
  name: string;
  enabled: boolean;
  adapter: BotAdapterId;
  tokenId: string | null;
  config: BotConfigV2;
  hasQqOfficialSecret: boolean;
  createdAt: string;
  updatedAt: string;
};

type ShopBotRow = {
  id: string;
  shop_id: string;
  public_id: string;
  name: string;
  enabled: number;
  adapter: string;
  token_id: string | null;
  config_json: string;
  secret_json: string;
  created_at: string;
  updated_at: string;
};

const log = logger("bot");

function decodeBotRow(row: ShopBotRow): BotResource | null {
  let rawConfig: unknown = {};
  let rawSecrets: Record<string, unknown> = {};
  try {
    rawConfig = JSON.parse(row.config_json || "{}");
  } catch {
    return null;
  }
  try {
    const parsedSec = JSON.parse(row.secret_json || "{}") as unknown;
    if (parsedSec && typeof parsedSec === "object" && !Array.isArray(parsedSec)) {
      rawSecrets = parsedSec as Record<string, unknown>;
    }
  } catch {
    rawSecrets = {};
  }
  const config = parseBotConfigV2(rawConfig);
  const adapter: BotAdapterId =
    row.adapter === "qq_official" || row.adapter === "koishi"
      ? row.adapter
      : config.connection.adapter;
  const normalizedConfig: BotConfigV2 =
    config.connection.adapter === adapter
      ? config
      : { ...config, connection: { ...config.connection, adapter } };
  const hasQqOfficialSecret =
    typeof rawSecrets.qqOfficialSecret === "string" && rawSecrets.qqOfficialSecret.trim().length > 0;
  return {
    id: row.id,
    publicId: row.public_id,
    shopId: row.shop_id,
    name: row.name,
    enabled: row.enabled === 1,
    adapter,
    tokenId: row.token_id?.trim() || null,
    config: normalizedConfig,
    hasQqOfficialSecret,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Find a shop bot by its internal id. */
export async function findBotById(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
): Promise<BotResource | null> {
  const row = await db
    .prepare(
      `SELECT id, shop_id, public_id, name, enabled, adapter, token_id, config_json, secret_json, created_at, updated_at
       FROM shop_bots
       WHERE shop_id = ? AND id = ?`,
    )
    .bind(shopId, botId)
    .first<ShopBotRow>();
  return row ? decodeBotRow(row) : null;
}

/** Find a shop bot by its globally unique `public_id` (used for webhook routes). */
export async function findBotByPublicId(
  db: D1DatabaseLike,
  publicId: string,
): Promise<BotResource | null> {
  const row = await db
    .prepare(
      `SELECT id, shop_id, public_id, name, enabled, adapter, token_id, config_json, secret_json, created_at, updated_at
       FROM shop_bots
       WHERE public_id = ?`,
    )
    .bind(publicId)
    .first<ShopBotRow>();
  return row ? decodeBotRow(row) : null;
}

/** List all bots in a shop, ordered by name then id. */
export async function listShopBots(
  db: D1DatabaseLike,
  shopId: string,
): Promise<BotResource[]> {
  const rows = (
    await db
      .prepare(
        `SELECT id, shop_id, public_id, name, enabled, adapter, token_id, config_json, secret_json, created_at, updated_at
         FROM shop_bots
         WHERE shop_id = ?
         ORDER BY name ASC, id ASC`,
      )
      .bind(shopId)
      .all<ShopBotRow>()
  ).results;
  const bots: BotResource[] = [];
  for (const row of rows) {
    const decoded = decodeBotRow(row);
    if (decoded) bots.push(decoded);
  }
  return bots;
}

/** The bot a Koishi integration token belongs to, or null. */
export async function findBotByToken(
  db: D1DatabaseLike,
  shopId: string,
  tokenId: string,
): Promise<BotResource | null> {
  const row = await db
    .prepare(
      `SELECT id, shop_id, public_id, name, enabled, adapter, token_id, config_json, secret_json, created_at, updated_at
       FROM shop_bots
       WHERE shop_id = ? AND token_id = ?`,
    )
    .bind(shopId, tokenId)
    .first<ShopBotRow>();
  return row ? decodeBotRow(row) : null;
}

/** The effect revoking a bot's credential, or `null` when it is not active. */
export async function botTokenRevocation(
  db: D1DatabaseLike,
  shopId: string,
  tokenId: string,
  now: string,
): Promise<ConfigEffect | null> {
  const token = await readConfigRow(db, shopId, "api_token", { id: tokenId });
  return token?.status === "active"
    ? configEffect("api_token", { id: tokenId }, String(token.label), token, { status: "revoked", revoked_at: now })
    : null;
}

/** Revokes a bot's credential, unless another bot in the shop still holds it. */
export async function botTokenRelease(
  db: D1DatabaseLike,
  shopId: string,
  tokenId: string,
  botId: string,
  now: string,
): Promise<ConfigEffect | null> {
  const held = await db
    .prepare("SELECT 1 FROM shop_bots WHERE shop_id = ? AND token_id = ? AND id != ?")
    .bind(shopId, tokenId, botId)
    .first();
  return held ? null : botTokenRevocation(db, shopId, tokenId, now);
}

/**
 * The bot of a connecting Koishi credential. Refuses credentials without an active bot row.
 */
export async function requireBotResource(
  db: D1DatabaseLike,
  shopId: string,
  tokenId: string,
): Promise<BotResource> {
  const existing = await findBotByToken(db, shopId, tokenId);
  if (existing) return existing;
  const bound = await db
    .prepare("SELECT id FROM shop_bots WHERE shop_id = ? AND token_id = ?")
    .bind(shopId, tokenId)
    .first<{ id: string }>();
  if (bound) {
    log.error("a bot's stored settings cannot be read", {
      event: "bot_config_unreadable",
      shopId,
      botId: bound.id,
    });
    jsonError(503, "这个机器人的配置无法读取，请联系管理员", "BOT_CONFIG_UNREADABLE");
  }
  jsonError(403, "这个接入凭据没有对应的机器人，请在「机器人」页新建机器人并使用它签发的凭据", "BOT_RESOURCE_MISSING");
}

/** Read a per-bot runtime state JSON entry from `shop_bot_state`. */
export async function readShopBotState(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
  key: string,
): Promise<string | null> {
  try {
    const row = await db
      .prepare("SELECT value_json FROM shop_bot_state WHERE shop_id = ? AND bot_id = ? AND key = ?")
      .bind(shopId, botId, key)
      .first<{ value_json: string }>();
    return row?.value_json ?? null;
  } catch {
    return null;
  }
}

/** Write a per-bot runtime state JSON entry into `shop_bot_state`. */
export async function writeShopBotState(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
  key: string,
  value: unknown,
  at = new Date(),
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO shop_bot_state (shop_id, bot_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(shop_id, bot_id, key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    )
    .bind(shopId, botId, key, JSON.stringify(value), at.toISOString())
    .run();
}

/**
 * Resolve which pricing plan `/login` should activate for a given `BotEntryPricingRef`.
 * Returns `null` when entry is free / not billed.
 */
export async function resolveBotEntryPlanId(
  db: D1DatabaseLike,
  shopId: string,
  ref: BotEntryPricingRef,
  options?: { throwOnDisabledGroup?: boolean },
): Promise<string | null> {
  if (ref.mode === "none") return null;
  if (ref.mode === "plan") {
    const targetId = ref.targetId?.trim();
    if (!targetId) return null;
    const plan = await db
      .prepare(
        `SELECT id FROM pricing_configs
         WHERE shop_id = ? AND id = ? AND enabled = 1 AND status = 'active'`,
      )
      .bind(shopId, targetId)
      .first<{ id: string }>();
    return plan?.id ?? null;
  }
  // mode === "resource_group"
  const groupId = ref.targetId?.trim() || "default";
  const group = await db
    .prepare(
      `SELECT enabled, default_pricing_config_id AS planId
       FROM resource_groups
       WHERE shop_id = ? AND id = ?`,
    )
    .bind(shopId, groupId)
    .first<{ enabled: number; planId: string | null }>();
  if (!group) return null;
  if (!group.enabled) {
    if (options?.throwOnDisabledGroup) {
      throw new PrismDomainError("该区域暂停使用，请联系店员", "RESOURCE_GROUP_DISABLED");
    }
    return null;
  }
  if (!group.planId) return null;
  const plan = await db
    .prepare(
      `SELECT id FROM pricing_configs
       WHERE shop_id = ? AND id = ? AND enabled = 1 AND status = 'active'`,
    )
    .bind(shopId, group.planId)
    .first<{ id: string }>();
  return plan?.id ?? null;
}

/** What the shop calls its money: its paid currency first. */
export async function shopCurrencyName(db: D1DatabaseLike, shopId: string): Promise<string> {
  const row = await db
    .prepare(
      `SELECT name FROM asset_definitions WHERE shop_id = ? AND type = 'currency' AND status = 'active'
       ORDER BY CASE WHEN code IN ('paid', 'currency.paid') THEN 0 ELSE 1 END, code LIMIT 1`,
    )
    .bind(shopId)
    .first<{ name: string }>();
  return row?.name ?? "余额";
}

/** Everything a bot is told: its runtime settings view plus live shop metadata. */
export async function botConfigView(db: D1DatabaseLike, shopId: string, bot: BotResource) {
  const [staff, currency, tables, doors, defaultPlanId] = await Promise.all([
    // Staff are whoever holds owner status or at least one granted shop permission.
    db
      .prepare(
        `SELECT DISTINCT i.provider, i.subject
         FROM ${ACCOUNT_PROFILES_SQL} pa
         JOIN player_identities i ON i.shop_id = pa.shop_id AND i.player_id = pa.player_id
         WHERE pa.shop_id = ? AND ${platformIdentitySql("i")} AND (
           pa.user_id IN (
             SELECT user_id FROM shop_members
             WHERE shop_id = ? AND (role = 'owner' OR (permissions_json IS NOT NULL AND permissions_json <> '[]'))
           ))
         ORDER BY i.provider, i.subject`,
      )
      .bind(shopId, shopId)
      .all<{ provider: string; subject: string }>(),
    shopCurrencyName(db, shopId),
    db
      .prepare(
        `SELECT m.id, m.name, m.aliases_json, m.capacity
         FROM device_capabilities c JOIN machines m ON m.shop_id = c.shop_id AND m.id = c.device_id
         WHERE c.shop_id = ? AND c.capability = 'table' AND m.enabled = 1 ORDER BY m.name`,
      )
      .bind(shopId)
      .all<{ id: string; name: string; aliases_json: string; capacity: number }>(),
    db
      .prepare(
        `SELECT m.id, m.name FROM device_capabilities c JOIN machines m ON m.shop_id = c.shop_id AND m.id = c.device_id
         WHERE c.shop_id = ? AND c.capability = 'door' AND m.enabled = 1 ORDER BY m.name`,
      )
      .bind(shopId)
      .all<{ id: string; name: string }>(),
    resolveBotEntryPlanId(db, shopId, bot.config.entryPricing),
  ]);

  const settings = buildBotV2RuntimeSettingsView(bot.config);
  const doorResourceId = bot.config.door.resourceId ?? null;
  // The chosen door, or the only door the shop has.
  const door =
    doors.results.find((row) => row.id === doorResourceId) ??
    (doors.results.length === 1 ? doors.results[0] : null);
  return {
    bot: { id: bot.id, name: bot.name },
    settings,
    billingEnabled: Boolean(defaultPlanId),
    currencyName: currency,
    staff: staff.results,
    door: door ? { id: door.id, name: door.name } : null,
    tables: tables.results.map((row) => ({
      id: row.id,
      name: row.name,
      aliases: (() => {
        try {
          return JSON.parse(row.aliases_json) as string[];
        } catch {
          return [];
        }
      })(),
      capacity: Number(row.capacity) || 4,
    })),
  };
}
