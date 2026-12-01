/**
 * A shop bot as a resource.
 *
 * A bot connects with the credential of its resource, which carries the bot's
 * settings in its `bot` capability. What the bot needs to know about the shop
 * (who is staff, what the currency is called, which tables and door exist) is
 * read from the platform when the bot asks, never configured twice.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import { configEffect, readConfigRow, type ConfigEffect } from "../events/config-events.js";
import { jsonError } from "../http.js";
import { logger } from "../log.js";
import { resourceBilledSql } from "./billed-sql.js";
import { capabilities, type BotConfig } from "./capabilities/catalog.js";
import { platformIdentitySql } from "./platform-identities.js";
import { ACCOUNT_PROFILES_SQL } from "./account-profiles.js";

export type BotResource = { id: string; name: string; enabled: boolean; config: BotConfig };

const log = logger("bot");

const parse = (json: string | null) => capabilities.bot.config.safeParse(capabilities.bot.stored!(JSON.parse(json || "{}")));

/** The bot resource a token belongs to, or null. */
export async function findBotByToken(db: D1DatabaseLike, shopId: string, tokenId: string): Promise<BotResource | null> {
  const row = await db
    .prepare(
      `SELECT m.id, m.name, m.enabled, c.config_json FROM device_capabilities c
       JOIN machines m ON m.shop_id = c.shop_id AND m.id = c.device_id
       WHERE c.shop_id = ? AND c.capability = 'bot' AND json_extract(c.config_json, '$.tokenId') = ?`,
    )
    .bind(shopId, tokenId)
    .first<{ id: string; name: string; enabled: number; config_json: string }>();
  if (!row) return null;
  const config = parse(row.config_json);
  return config.success ? { id: row.id, name: row.name, enabled: row.enabled === 1, config: config.data } : null;
}

/** The effect revoking a bot's credential, or `null` when it is not active. */
export async function botTokenRevocation(db: D1DatabaseLike, shopId: string, tokenId: string, now: string): Promise<ConfigEffect | null> {
  const token = await readConfigRow(db, shopId, "api_token", { id: tokenId });
  return token?.status === "active"
    ? configEffect("api_token", { id: tokenId }, String(token.label), token, { status: "revoked", revoked_at: now })
    : null;
}

/** Revokes a bot's credential, unless a resource other than the one giving it up still holds it. */
export async function botTokenRelease(db: D1DatabaseLike, shopId: string, tokenId: string, resourceId: string, now: string): Promise<ConfigEffect | null> {
  const held = await db.prepare(
    "SELECT 1 FROM device_capabilities WHERE shop_id = ? AND capability = 'bot' AND json_extract(config_json, '$.tokenId') = ? AND device_id != ?",
  ).bind(shopId, tokenId, resourceId).first();
  return held ? null : botTokenRevocation(db, shopId, tokenId, now);
}

/**
 * The bot resource of a connecting credential. A resource exists only because
 * someone added it, so a credential without one is refused.
 */
export async function requireBotResource(db: D1DatabaseLike, shopId: string, tokenId: string): Promise<BotResource> {
  const existing = await findBotByToken(db, shopId, tokenId);
  if (existing) return existing;
  const bound = await db.prepare(
    "SELECT device_id FROM device_capabilities WHERE shop_id = ? AND capability = 'bot' AND json_extract(config_json, '$.tokenId') = ?",
  ).bind(shopId, tokenId).first<{ device_id: string }>();
  if (bound) {
    log.error("a bot's stored settings cannot be read", { event: "bot_config_unreadable", shopId, resourceId: bound.device_id });
    jsonError(503, "这个 Bot 的配置无法读取，请联系管理员", "BOT_CONFIG_UNREADABLE");
  }
  jsonError(403, "这个接入凭据没有对应的 Bot 资源，请在资源页添加 Bot 并使用它签发的凭据", "BOT_RESOURCE_MISSING");
}

/** What the shop calls its money: its paid currency first. */
export async function shopCurrencyName(db: D1DatabaseLike, shopId: string): Promise<string> {
  const row = await db.prepare(
    `SELECT name FROM asset_definitions WHERE shop_id = ? AND type = 'currency' AND status = 'active'
     ORDER BY CASE WHEN code IN ('paid', 'currency.paid') THEN 0 ELSE 1 END, code LIMIT 1`,
  ).bind(shopId).first<{ name: string }>();
  return row?.name ?? "余额";
}

/** Everything a bot is told: its settings plus what the platform knows. */
export async function botConfigView(db: D1DatabaseLike, shopId: string, bot: BotResource) {
  const [staff, currency, tables, doors, own] = await Promise.all([
    // Staff are whoever works at the shop: the platform identities on the
    // profile their web account owns there.
    db.prepare(
      `SELECT DISTINCT i.provider, i.subject
       FROM ${ACCOUNT_PROFILES_SQL} pa
       JOIN player_identities i ON i.shop_id = pa.shop_id AND i.player_id = pa.player_id
       WHERE pa.shop_id = ? AND ${platformIdentitySql("i")} AND (
         pa.user_id IN (SELECT user_id FROM shop_members WHERE shop_id = ?)
         OR pa.user_id IN (
           SELECT a.user_id FROM shop_staff_accounts a
           JOIN staff_users s ON s.shop_id = a.shop_id AND s.id = a.staff_id
           WHERE a.shop_id = ? AND s.status = 'active'))
       ORDER BY i.provider, i.subject`,
    ).bind(shopId, shopId, shopId).all<{ provider: string; subject: string }>(),
    shopCurrencyName(db, shopId),
    db.prepare(
      `SELECT m.id, m.name, m.aliases_json, m.capacity
       FROM device_capabilities c JOIN machines m ON m.shop_id = c.shop_id AND m.id = c.device_id
       WHERE c.shop_id = ? AND c.capability = 'table' AND m.enabled = 1 ORDER BY m.name`,
    ).bind(shopId).all<{ id: string; name: string; aliases_json: string; capacity: number }>(),
    db.prepare(
      `SELECT m.id, m.name FROM device_capabilities c JOIN machines m ON m.shop_id = c.shop_id AND m.id = c.device_id
       WHERE c.shop_id = ? AND c.capability = 'door' AND m.enabled = 1 ORDER BY m.name`,
    ).bind(shopId).all<{ id: string; name: string }>(),
    db.prepare(
      `SELECT ${resourceBilledSql("m")} AS billed FROM machines m WHERE m.shop_id = ? AND m.id = ?`,
    ).bind(shopId, bot.id).first<{ billed: number }>(),
  ]);
  const { tokenId: _token, doorResourceId, ...stored } = bot.config;
  const settings = stored;
  // The chosen door, or the only door the shop has.
  const door = doors.results.find((row) => row.id === doorResourceId) ?? (doors.results.length === 1 ? doors.results[0] : null);
  return {
    bot: { id: bot.id, name: bot.name },
    settings,
    // Whether entering through this bot bills: its own plan, otherwise its
    // resource group's. It keeps the old shop-wide switch's name so released
    // plugins still read it; the shop itself no longer has one.
    billingEnabled: !!own?.billed,
    currencyName: currency,
    staff: staff.results,
    door: door ? { id: door.id, name: door.name } : null,
    tables: tables.results.map((row) => ({
      id: row.id,
      name: row.name,
      aliases: (() => { try { return JSON.parse(row.aliases_json) as string[]; } catch { return []; } })(),
      capacity: Number(row.capacity) || 4,
    })),
  };
}
