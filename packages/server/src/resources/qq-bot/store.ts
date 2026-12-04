/**
 * QQ Official Bot persistence helpers:
 * - Read bot resources & secrets from D1.
 * - Store webhook-observed runtime state (`qq_groups`, `qq_status`) in `device_state` via DeviceBus
 *   so `device_capabilities.config_json` remains exclusively owned by `config-writes.ts`.
 * - Atomic cross-isolate webhook event deduplication backed by `bot_webhook_dedup`.
 */
import { createD1Executor, type D1DatabaseLike } from "@prism/adapter-d1";
import { createDeviceEventRepository } from "@prism/storage-sql";
import { decryptSecret } from "../../crypto.js";
import { logger } from "../../log.js";
import type { BotResource } from "../bot.js";
import { createDeviceBus } from "../capabilities/bus.js";
import { capabilities, type QqKnownGroup, type QqOfficialBotConfig } from "../capabilities/catalog.js";

const log = logger("qq-bot");

/** Event deduplication window for webhook retries (5 minutes). */
const EVENT_DEDUP_TTL_MS = 5 * 60_000;
const EVENT_DEDUP_MAX_ENTRIES = 1000;

export type LoadedQqOfficialBot = {
  shopId: string;
  bot: BotResource;
  qqOfficial: QqOfficialBotConfig;
  clientSecret: string;
};

/** Runtime-observed QQ group membership state kept in `device_state` (`bot/qq_groups`). */
export type QqObservedGroup = {
  groupOpenId: string;
  fetchedName?: string;
  joinedAt: string;
  rejectProactive: boolean;
};

/** Merged view exposed to merchant UI and panel sync: runtime observation + merchant config. */
export type QqMergedKnownGroup = {
  groupOpenId: string;
  name?: string;
  joinedAt: string;
  rejectProactive: boolean;
  showAdminCommands: boolean;
};

/** Runtime webhook activity state kept in `device_state` (`bot/qq_status`). */
export type QqBotWebhookStatus = {
  lastWebhookAt: string;
};

/* --------------------------- DB resource lookup --------------------------- */

/** Load a QQ Official Bot resource by its machine `public_id` (used by the webhook URL). */
export async function loadQqOfficialBotByPublicId(
  db: D1DatabaseLike,
  publicId: string,
  encryptionSecret: string | undefined,
): Promise<LoadedQqOfficialBot | null> {
  if (!encryptionSecret) return null;
  const row = await db
    .prepare(
      `SELECT m.shop_id, m.id, m.name, m.enabled, c.config_json, c.secret_json
       FROM machines m
       JOIN device_capabilities c ON c.shop_id = m.shop_id AND c.device_id = m.id
       WHERE m.public_id = ? AND c.capability = 'bot'`,
    )
    .bind(publicId)
    .first<{
      shop_id: string;
      id: string;
      name: string;
      enabled: number;
      config_json: string;
      secret_json: string;
    }>();
  if (!row) return null;
  return decodeQqBotRow(row, encryptionSecret);
}

/** Load all enabled QQ Official Bot resources for a shop (used for proactive announcements). */
export async function listShopQqOfficialBots(
  db: D1DatabaseLike,
  shopId: string,
  encryptionSecret: string | undefined,
): Promise<LoadedQqOfficialBot[]> {
  if (!encryptionSecret) return [];
  const rows = (
    await db
      .prepare(
        `SELECT m.shop_id, m.id, m.name, m.enabled, c.config_json, c.secret_json
         FROM machines m
         JOIN device_capabilities c ON c.shop_id = m.shop_id AND c.device_id = m.id
         WHERE m.shop_id = ? AND m.enabled = 1 AND c.capability = 'bot'
           AND json_extract(c.config_json, '$.qqOfficial.appId') IS NOT NULL`,
      )
      .bind(shopId)
      .all<{
        shop_id: string;
        id: string;
        name: string;
        enabled: number;
        config_json: string;
        secret_json: string;
      }>()
  ).results;

  const bots: LoadedQqOfficialBot[] = [];
  for (const row of rows) {
    const decoded = await decodeQqBotRow(row, encryptionSecret);
    if (decoded) bots.push(decoded);
  }
  return bots;
}

async function decodeQqBotRow(
  row: {
    shop_id: string;
    id: string;
    name: string;
    enabled: number;
    config_json: string;
    secret_json: string;
  },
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
  const parsed = capabilities.bot.config.safeParse(capabilities.bot.stored!(rawConfig));
  if (!parsed.success || !parsed.data.qqOfficial?.appId) return null;
  const encryptedSecret = typeof rawSecrets.qqOfficialSecret === "string" ? rawSecrets.qqOfficialSecret : "";
  if (!encryptedSecret) return null;
  let clientSecret: string;
  try {
    clientSecret = await decryptSecret(encryptedSecret, encryptionSecret);
  } catch {
    log.error("failed to decrypt qqOfficialSecret", { event: "qq_bot_secret_decrypt_failed", shopId: row.shop_id, botId: row.id });
    return null;
  }
  return {
    shopId: row.shop_id,
    bot: { id: row.id, name: row.name, enabled: row.enabled === 1, config: parsed.data },
    qqOfficial: parsed.data.qqOfficial,
    clientSecret,
  };
}

/* ------------------------ device_state runtime store ---------------------- */

function parseObservedGroups(valueJson: string | null | undefined): QqObservedGroup[] {
  if (!valueJson) return [];
  try {
    const parsed = JSON.parse(valueJson) as { groups?: unknown };
    if (!Array.isArray(parsed?.groups)) return [];
    return parsed.groups
      .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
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

/** Read one QQ Official Bot's observed groups from `device_state` (`bot/qq_groups`). */
export async function readQqBotGroupsState(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
): Promise<QqObservedGroup[]> {
  try {
    const row = await db
      .prepare(
        "SELECT value_json FROM device_state WHERE shop_id = ? AND device_id = ? AND capability = 'bot' AND key = 'qq_groups'",
      )
      .bind(shopId, botId)
      .first<{ value_json: string }>();
    return parseObservedGroups(row?.value_json);
  } catch {
    return [];
  }
}

/** Batch-read `bot/qq_groups` and `bot/qq_status` from `device_state` for merchant resource listing. */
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
          `SELECT device_id, key, value_json FROM device_state
           WHERE shop_id = ? AND capability = 'bot' AND key IN ('qq_groups', 'qq_status')
             AND device_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(shopId, JSON.stringify(botIds))
        .all<{ device_id: string; key: string; value_json: string }>()
    ).results;
    for (const row of rows) {
      if (row.key === "qq_groups") {
        groupsByBotId.set(row.device_id, parseObservedGroups(row.value_json));
      } else if (row.key === "qq_status") {
        const status = parseWebhookStatus(row.value_json);
        if (status) statusByBotId.set(row.device_id, status);
      }
    }
  } catch {
    // Allow minimal unit-test schemas without `device_state`.
  }
  return { groupsByBotId, statusByBotId };
}

function quietStateBus(db: D1DatabaseLike, shopId: string) {
  return createDeviceBus({
    events: createDeviceEventRepository(createD1Executor(db, shopId)),
    now: () => new Date(),
    id: () => crypto.randomUUID(),
    runners: {},
    readers: {},
  });
}

/** Quietly update a QQ Official Bot's webhook-observed groups in `device_state` (`bot/qq_groups`). */
export async function updateQqBotGroupsState(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
  mutate: (groups: QqObservedGroup[]) => QqObservedGroup[],
): Promise<QqObservedGroup[]> {
  const existing = await readQqBotGroupsState(db, shopId, botId);
  const next = mutate(existing).slice(0, 100);
  await quietStateBus(db, shopId).reportMany([
    {
      device: { id: botId },
      capability: "bot",
      key: "qq_groups",
      value: { groups: next },
      at: new Date(),
      quiet: true,
    },
  ]);
  return next;
}

/** Record the latest verified webhook timestamp in `device_state` (`bot/qq_status`). */
export async function recordQqBotWebhookActivity(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
  at = new Date(),
): Promise<void> {
  await quietStateBus(db, shopId).reportMany([
    {
      device: { id: botId },
      capability: "bot",
      key: "qq_status",
      value: { lastWebhookAt: at.toISOString() },
      at,
      quiet: true,
    },
  ]);
}

/** Merge merchant-configured group metadata with webhook-observed runtime state. */
export function mergeQqKnownGroups(
  configGroups: readonly QqKnownGroup[] | undefined,
  observedGroups: readonly QqObservedGroup[] | undefined,
): QqMergedKnownGroup[] {
  const configById = new Map((configGroups ?? []).map((g) => [g.groupOpenId, g]));
  const result: QqMergedKnownGroup[] = [];
  const seen = new Set<string>();

  for (const obs of observedGroups ?? []) {
    seen.add(obs.groupOpenId);
    const cfg = configById.get(obs.groupOpenId);
    const name = cfg?.name?.trim() || obs.fetchedName?.trim() || undefined;
    result.push({
      groupOpenId: obs.groupOpenId,
      ...(name ? { name } : {}),
      joinedAt: obs.joinedAt,
      rejectProactive: obs.rejectProactive,
      showAdminCommands: Boolean(cfg?.showAdminCommands),
    });
  }

  for (const cfg of configGroups ?? []) {
    if (seen.has(cfg.groupOpenId)) continue;
    const name = cfg.name?.trim() || undefined;
    result.push({
      groupOpenId: cfg.groupOpenId,
      ...(name ? { name } : {}),
      joinedAt: new Date(0).toISOString(),
      rejectProactive: false,
      showAdminCommands: Boolean(cfg.showAdminCommands),
    });
  }

  return result;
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
 * Returns `true` if this caller owns the event, `false` if it is a duplicate retry.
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
    // Purge expired rows for this bot before claiming so an expired key can be reused if ever needed.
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
    // Minimal unit-test schemas without `bot_webhook_dedup` still get in-isolate dedup above.
    return true;
  }
}
