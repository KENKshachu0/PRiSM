/**
 * QQ Official Bot persistence helpers (`shop_bots` + `shop_bot_state` + `bot_webhook_dedup`).
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import { parseBotConfigV2, type BotQqOfficialConnectionV2 } from "@prism/core";
import { decryptSecret } from "../../crypto.js";
import { logger } from "../../log.js";
import { readShopBotState, writeShopBotState, type BotResource } from "../bot.js";

const log = logger("qq-bot");

/** Event deduplication window for webhook retries (5 minutes). */
const EVENT_DEDUP_TTL_MS = 5 * 60_000;
const EVENT_DEDUP_MAX_ENTRIES = 1000;

export type LoadedQqOfficialBot = {
  shopId: string;
  bot: BotResource;
  qqOfficial: BotQqOfficialConnectionV2;
  clientSecret: string;
};

/** Runtime-observed QQ group membership state kept in `shop_bot_state` (`qq_groups`). */
export type QqObservedGroup = {
  groupOpenId: string;
  fetchedName?: string;
  joinedAt: string;
  rejectProactive: boolean;
};

/** Runtime webhook activity state kept in `shop_bot_state` (`qq_status`). */
export type QqBotWebhookStatus = {
  lastWebhookAt: string;
};

/** Runtime-observed C2C proactive opt-out state kept in `shop_bot_state` (`qq_c2c`). */
export type QqObservedC2cUser = {
  userOpenId: string;
  rejectProactive: boolean;
  updatedAt: string;
};

type ShopBotDbRow = {
  shop_id: string;
  id: string;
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

/* --------------------------- DB bot lookup --------------------------- */

/** Load a QQ Official Bot by its `public_id` (used by the webhook URL). */
export async function loadQqOfficialBotByPublicId(
  db: D1DatabaseLike,
  publicId: string,
  encryptionSecret: string | undefined,
): Promise<LoadedQqOfficialBot | null> {
  if (!encryptionSecret) return null;
  const row = await db
    .prepare(
      `SELECT shop_id, id, public_id, name, enabled, adapter, token_id, config_json, secret_json, created_at, updated_at
       FROM shop_bots
       WHERE public_id = ?`,
    )
    .bind(publicId)
    .first<ShopBotDbRow>();
  if (!row) return null;
  return decodeQqBotRow(row, encryptionSecret);
}

/** Load all enabled QQ Official Bots for a shop (used for proactive announcements). */
export async function listShopQqOfficialBots(
  db: D1DatabaseLike,
  shopId: string,
  encryptionSecret: string | undefined,
): Promise<LoadedQqOfficialBot[]> {
  if (!encryptionSecret) return [];
  const rows = (
    await db
      .prepare(
        `SELECT shop_id, id, public_id, name, enabled, adapter, token_id, config_json, secret_json, created_at, updated_at
         FROM shop_bots
         WHERE shop_id = ? AND enabled = 1 AND adapter = 'qq_official'`,
      )
      .bind(shopId)
      .all<ShopBotDbRow>()
  ).results;

  const bots: LoadedQqOfficialBot[] = [];
  for (const row of rows) {
    const decoded = await decodeQqBotRow(row, encryptionSecret);
    if (decoded) bots.push(decoded);
  }
  return bots;
}

async function decodeQqBotRow(
  row: ShopBotDbRow,
  encryptionSecret: string,
): Promise<LoadedQqOfficialBot | null> {
  let rawConfig: Record<string, unknown>;
  let rawSecrets: Record<string, unknown>;
  try {
    rawConfig = JSON.parse(row.config_json || "{}") as Record<string, unknown>;
    rawSecrets = JSON.parse(row.secret_json || "{}") as Record<string, unknown>;
  } catch {
    return null;
  }
  const config = parseBotConfigV2(rawConfig);
  const adapter = row.adapter === "qq_official" || row.adapter === "koishi" ? row.adapter : config.connection.adapter;
  if (adapter !== "qq_official") return null;
  const qqOfficial = config.connection.qqOfficial;
  if (!qqOfficial?.appId) return null;
  const encryptedSecret = typeof rawSecrets.qqOfficialSecret === "string" ? rawSecrets.qqOfficialSecret : "";
  if (!encryptedSecret) return null;
  let clientSecret: string;
  try {
    clientSecret = await decryptSecret(encryptedSecret, encryptionSecret);
  } catch {
    log.error("failed to decrypt qqOfficialSecret", {
      event: "qq_bot_secret_decrypt_failed",
      shopId: row.shop_id,
      botId: row.id,
    });
    return null;
  }
  const normalizedConfig =
    config.connection.adapter === "qq_official"
      ? config
      : { ...config, connection: { ...config.connection, adapter: "qq_official" as const } };
  return {
    shopId: row.shop_id,
    bot: {
      id: row.id,
      publicId: row.public_id,
      shopId: row.shop_id,
      name: row.name,
      enabled: row.enabled === 1,
      adapter: "qq_official",
      tokenId: row.token_id?.trim() || null,
      config: normalizedConfig,
      hasQqOfficialSecret: true,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
    qqOfficial,
    clientSecret,
  };
}

/* ------------------------ shop_bot_state runtime store ---------------------- */

function parseObservedGroups(valueJson: string | null | undefined): QqObservedGroup[] {
  if (!valueJson) return [];
  try {
    const parsed = JSON.parse(valueJson) as { groups?: unknown };
    if (!Array.isArray(parsed?.groups)) return [];
    return parsed.groups
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item) => ({
        groupOpenId: typeof item.groupOpenId === "string" ? item.groupOpenId.trim() : "",
        ...(typeof item.fetchedName === "string" && item.fetchedName.trim()
          ? { fetchedName: item.fetchedName.trim().slice(0, 64) }
          : {}),
        joinedAt: typeof item.joinedAt === "string" && item.joinedAt ? item.joinedAt : new Date().toISOString(),
        rejectProactive: Boolean(item.rejectProactive),
      }))
      .filter((g) => g.groupOpenId.length > 0)
      .slice(0, 100);
  } catch {
    return [];
  }
}

function parseWebhookStatus(valueJson: string | null | undefined): QqBotWebhookStatus | null {
  if (!valueJson) return null;
  try {
    const parsed = JSON.parse(valueJson) as { lastWebhookAt?: unknown };
    return typeof parsed?.lastWebhookAt === "string" && parsed.lastWebhookAt
      ? { lastWebhookAt: parsed.lastWebhookAt }
      : null;
  } catch {
    return null;
  }
}

const C2C_STATE_MAX_ENTRIES = 500;

function parseObservedC2cUsers(valueJson: string | null | undefined): QqObservedC2cUser[] {
  if (!valueJson) return [];
  try {
    const parsed = JSON.parse(valueJson) as { users?: unknown };
    if (!Array.isArray(parsed?.users)) return [];
    return parsed.users
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .map((item) => ({
        userOpenId: typeof item.userOpenId === "string" ? item.userOpenId.trim() : "",
        rejectProactive: Boolean(item.rejectProactive),
        updatedAt: typeof item.updatedAt === "string" && item.updatedAt ? item.updatedAt : new Date().toISOString(),
      }))
      .filter((u) => u.userOpenId.length > 0)
      .slice(0, C2C_STATE_MAX_ENTRIES);
  } catch {
    return [];
  }
}

/** Read one QQ Official Bot's observed groups from `shop_bot_state` (`qq_groups`). */
export async function readQqBotGroupsState(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
): Promise<QqObservedGroup[]> {
  const raw = await readShopBotState(db, shopId, botId, "qq_groups");
  return parseObservedGroups(raw);
}

/** Batch-read `qq_groups` and `qq_status` from `shop_bot_state` for merchant bot listing. */
export async function readQqBotRuntimeStates(
  db: D1DatabaseLike,
  shopId: string,
  botIds: readonly string[],
): Promise<{
  groupsByBotId: Map<string, QqObservedGroup[]>;
  statusByBotId: Map<string, QqBotWebhookStatus>;
}> {
  const groupsByBotId = new Map<string, QqObservedGroup[]>();
  const statusByBotId = new Map<string, QqBotWebhookStatus>();
  if (!botIds.length) return { groupsByBotId, statusByBotId };
  try {
    const rows = (
      await db
        .prepare(
          `SELECT bot_id, key, value_json FROM shop_bot_state
           WHERE shop_id = ? AND key IN ('qq_groups', 'qq_status')
             AND bot_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(shopId, JSON.stringify(botIds))
        .all<{ bot_id: string; key: string; value_json: string }>()
    ).results;
    for (const row of rows) {
      if (row.key === "qq_groups") {
        groupsByBotId.set(row.bot_id, parseObservedGroups(row.value_json));
      } else if (row.key === "qq_status") {
        const status = parseWebhookStatus(row.value_json);
        if (status) statusByBotId.set(row.bot_id, status);
      }
    }
  } catch {
    // Allow minimal unit-test schemas without `shop_bot_state`.
  }
  return { groupsByBotId, statusByBotId };
}

/** Update a QQ Official Bot's webhook-observed groups in `shop_bot_state` (`qq_groups`). */
export async function updateQqBotGroupsState(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
  mutate: (groups: QqObservedGroup[]) => QqObservedGroup[],
): Promise<QqObservedGroup[]> {
  const existing = await readQqBotGroupsState(db, shopId, botId);
  const next = mutate(existing).slice(0, 100);
  await writeShopBotState(db, shopId, botId, "qq_groups", { groups: next });
  return next;
}

/** Read C2C proactive opt-out entries from `shop_bot_state` (`qq_c2c`). */
export async function readQqBotC2cState(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
): Promise<QqObservedC2cUser[]> {
  const raw = await readShopBotState(db, shopId, botId, "qq_c2c");
  return parseObservedC2cUsers(raw);
}

/** Update C2C proactive opt-out entries in `shop_bot_state` (`qq_c2c`). */
export async function updateQqBotC2cState(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
  mutate: (users: QqObservedC2cUser[]) => QqObservedC2cUser[],
): Promise<QqObservedC2cUser[]> {
  const existing = await readQqBotC2cState(db, shopId, botId);
  const next = mutate(existing).slice(0, C2C_STATE_MAX_ENTRIES);
  await writeShopBotState(db, shopId, botId, "qq_c2c", { users: next });
  return next;
}

/** Record the latest verified webhook timestamp in `shop_bot_state` (`qq_status`). */
export async function recordQqBotWebhookActivity(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
  at = new Date(),
): Promise<void> {
  await writeShopBotState(db, shopId, botId, "qq_status", { lastWebhookAt: at.toISOString() }, at);
}

/* ----------------------- cross-isolate deduplication ---------------------- */

const seenEventIds = new Map<string, number>();

export function clearQqSeenEvents(): void {
  seenEventIds.clear();
}

function claimInIsolate(key: string, now: number): boolean {
  const existing = seenEventIds.get(key);
  if (existing !== undefined && now - existing < EVENT_DEDUP_TTL_MS) {
    return false;
  }
  if (seenEventIds.size >= EVENT_DEDUP_MAX_ENTRIES) {
    for (const [k, ts] of seenEventIds) {
      if (now - ts >= EVENT_DEDUP_TTL_MS) seenEventIds.delete(k);
    }
    if (seenEventIds.size >= EVENT_DEDUP_MAX_ENTRIES) {
      const oldest = seenEventIds.keys().next().value;
      if (oldest !== undefined) seenEventIds.delete(oldest);
    }
  }
  seenEventIds.set(key, now);
  return true;
}

/**
 * Claim a QQ webhook event key once across all Cloudflare Worker isolates using D1
 * (`bot_webhook_dedup`), falling back to in-isolate memory if the table is absent.
 */
export async function claimQqWebhookEvent(
  db: D1DatabaseLike,
  botId: string,
  eventKey: string,
  now = Date.now(),
): Promise<boolean> {
  const memKey = `${botId}:${eventKey}`;
  if (!claimInIsolate(memKey, now)) return false;

  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + EVENT_DEDUP_TTL_MS).toISOString();
  try {
    await db
      .prepare("DELETE FROM bot_webhook_dedup WHERE bot_id = ? AND expires_at <= ?")
      .bind(botId, nowIso)
      .run();
    const res = (await db
      .prepare("INSERT OR IGNORE INTO bot_webhook_dedup (bot_id, event_key, expires_at) VALUES (?, ?, ?)")
      .bind(botId, eventKey, expiresIso)
      .run()) as { meta?: { changes?: number } } | undefined;
    return (res?.meta?.changes ?? 1) > 0;
  } catch {
    return true;
  }
}
