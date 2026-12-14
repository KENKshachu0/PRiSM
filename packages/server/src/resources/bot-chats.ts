/**
 * Shop Bot chat directory service (`shop_bot_state` + shop-shared remarks in `app_settings` `bot.chats`).
 *
 * Isolation guarantee:
 * - QQ Official OpenIDs (`qqbot:*`) are encrypted per AppID. When `botId` is passed,
 *   `qqbot:*` entries are STRICTLY scoped to that Bot (observations & config references
 *   from other Bots' QQ OpenIDs are NEVER leaked into this Bot's directory).
 * - Shared chat remarks in `app_settings` (`bot.chats`) act as a display-name lookup
 *   table across Bots.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import {
  appSettingName,
  listBotV2ReferencedChannels,
  mergeShopBotChats,
  normalizeShopBotChatsSettings,
  parseBotChatChannel,
  type BotAdapterId,
  type ObservedBotChat,
  type ShopBotChatConfig,
  type ShopBotChatSummary,
  type ShopBotChatsSettings,
} from "@prism/core";
import type { Env } from "../bindings.js";
import { commitConfig, settingEffect, type ConfigEditor } from "../events/config-events.js";
import { logger } from "../log.js";
import { listShopBots, readShopBotState, writeShopBotState } from "./bot.js";

const log = logger("bot-chats");

export const SHOP_BOT_CHATS_KEY = "bot.chats";
const OBSERVED_TOUCH_THROTTLE_MS = 60 * 60 * 1000;
const MAX_OBSERVED_CHATS_PER_BOT = 200;

export type ShopBotDirectoryBotInfo = {
  id: string;
  publicId: string;
  name: string;
  adapter: BotAdapterId;
  enabled: boolean;
};

export type ShopBotChatDirectory = {
  settings: ShopBotChatsSettings;
  chats: ShopBotChatSummary[];
  bots: ShopBotDirectoryBotInfo[];
};

function parseObservedList(rawJson: string | null | undefined, botId?: string): ObservedBotChat[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const items: ObservedBotChat[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const channelRaw = typeof (entry as { channel?: unknown }).channel === "string"
        ? (entry as { channel: string }).channel
        : "";
      const normalized = parseBotChatChannel(channelRaw);
      if (!normalized) continue;
      const fetchedName = typeof (entry as { fetchedName?: unknown }).fetchedName === "string"
        ? (entry as { fetchedName: string }).fetchedName.trim().slice(0, 64)
        : undefined;
      const lastSeenAt = typeof (entry as { lastSeenAt?: unknown }).lastSeenAt === "string"
        ? (entry as { lastSeenAt: string }).lastSeenAt
        : undefined;
      const rejectProactive = Boolean((entry as { rejectProactive?: unknown }).rejectProactive);
      items.push({
        channel: normalized.channel,
        provider: normalized.provider,
        kind: normalized.kind,
        targetId: normalized.targetId,
        ...(fetchedName ? { fetchedName } : {}),
        ...(lastSeenAt ? { lastSeenAt } : {}),
        ...(rejectProactive ? { rejectProactive: true } : {}),
        ...(botId ? { botId } : {}),
      });
    }
    return items;
  } catch {
    return [];
  }
}

function parseLegacyQqGroupsState(rawJson: string | null | undefined, botId: string): ObservedBotChat[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson) as { groups?: unknown } | unknown[];
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { groups?: unknown }).groups)
        ? (parsed as { groups: unknown[] }).groups
        : [];
    const items: ObservedBotChat[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const groupOpenId = typeof (entry as { groupOpenId?: unknown }).groupOpenId === "string"
        ? (entry as { groupOpenId: string }).groupOpenId.trim()
        : "";
      if (!groupOpenId) continue;
      const fetchedName = typeof (entry as { fetchedName?: unknown }).fetchedName === "string"
        ? (entry as { fetchedName: string }).fetchedName.trim().slice(0, 64)
        : undefined;
      const lastSeenAt = typeof (entry as { joinedAt?: unknown; lastSeenAt?: unknown }).lastSeenAt === "string"
        ? (entry as { lastSeenAt: string }).lastSeenAt
        : typeof (entry as { joinedAt?: unknown }).joinedAt === "string"
          ? (entry as { joinedAt: string }).joinedAt
          : undefined;
      const rejectProactive = Boolean((entry as { rejectProactive?: unknown }).rejectProactive);
      items.push({
        channel: `qqbot:${groupOpenId}`,
        provider: "qqbot",
        kind: "group",
        targetId: groupOpenId,
        ...(fetchedName ? { fetchedName } : {}),
        ...(lastSeenAt ? { lastSeenAt } : {}),
        ...(rejectProactive ? { rejectProactive: true } : {}),
        botId,
      });
    }
    return items;
  } catch {
    return [];
  }
}

/** Read shop-level `bot.chats` remark lookup config from `app_settings`. */
export async function readShopBotChatsConfig(
  db: D1DatabaseLike,
  shopId: string,
): Promise<ShopBotChatsSettings> {
  const row = await db
    .prepare("SELECT value_json FROM app_settings WHERE shop_id = ? AND key = ?")
    .bind(shopId, SHOP_BOT_CHATS_KEY)
    .first<{ value_json: string }>();
  if (!row) return { chats: [] };
  try {
    return normalizeShopBotChatsSettings(JSON.parse(row.value_json));
  } catch {
    return { chats: [] };
  }
}

/** Record an observed non-private group channel on a Bot (`shop_bot_state` `observed_chats`). */
export async function recordObservedBotChat(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
  input: {
    channel: string;
    fetchedName?: string | null;
    rejectProactive?: boolean;
    seenAt?: Date;
  },
): Promise<void> {
  const parsed = parseBotChatChannel(input.channel);
  if (!parsed || parsed.kind !== "group") return;

  try {
    const now = input.seenAt ?? new Date();
    const nowIso = now.toISOString();
    const cleanFetchedName = input.fetchedName?.trim().slice(0, 64) || undefined;

    const raw = await readShopBotState(db, shopId, botId, "observed_chats");
    const current = parseObservedList(raw);
    const existing = current.find((entry) => entry.channel === parsed.channel);
    const fetchedUnchanged = !cleanFetchedName || existing?.fetchedName === cleanFetchedName;
    const rejectUnchanged =
      input.rejectProactive === undefined ||
      (existing?.rejectProactive ?? false) === input.rejectProactive;
    const lastSeenMs = existing?.lastSeenAt ? Date.parse(existing.lastSeenAt) : 0;
    const withinThrottle =
      Boolean(existing) && lastSeenMs > 0 && now.getTime() - lastSeenMs < OBSERVED_TOUCH_THROTTLE_MS;

    if (existing && fetchedUnchanged && rejectUnchanged && withinThrottle) {
      return;
    }

    const updated: ObservedBotChat = {
      channel: parsed.channel,
      provider: parsed.provider,
      kind: parsed.kind,
      targetId: parsed.targetId,
      ...(cleanFetchedName
        ? { fetchedName: cleanFetchedName }
        : existing?.fetchedName
          ? { fetchedName: existing.fetchedName }
          : {}),
      lastSeenAt: nowIso,
      ...((input.rejectProactive ?? existing?.rejectProactive) ? { rejectProactive: true } : {}),
    };

    const next = [updated, ...current.filter((entry) => entry.channel !== parsed.channel)].slice(
      0,
      MAX_OBSERVED_CHATS_PER_BOT,
    );

    await writeShopBotState(db, shopId, botId, "observed_chats", next, now);
  } catch (err) {
    log.warn("recordObservedBotChat failed", {
      shopId,
      botId,
      channel: parsed.channel,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Update or insert a single chat remark in shop-wide `bot.chats` via audited `commitConfig`. */
export async function upsertShopBotChatRemark(input: {
  db: D1DatabaseLike;
  env: Env;
  shopId: string;
  editor: ConfigEditor | { staffId: string };
  channel: string;
  name: string;
}): Promise<ShopBotChatsSettings> {
  const parsed = parseBotChatChannel(input.channel);
  if (!parsed) {
    throw new Error(`Invalid chat channel: ${input.channel}`);
  }
  const cleanName = input.name.trim().slice(0, 64);
  const current = await readShopBotChatsConfig(input.db, input.shopId);
  const nextChats: ShopBotChatConfig[] = [];
  let updated = false;
  for (const item of current.chats) {
    if (item.channel === parsed.channel) {
      updated = true;
      nextChats.push({
        channel: parsed.channel,
        ...(cleanName ? { name: cleanName } : {}),
      });
    } else {
      nextChats.push(item);
    }
  }
  if (!updated) {
    nextChats.push({
      channel: parsed.channel,
      ...(cleanName ? { name: cleanName } : {}),
    });
  }
  const next = normalizeShopBotChatsSettings({ chats: nextChats });
  await commitConfig({
    db: input.db,
    env: input.env,
    shopId: input.shopId,
    editor: input.editor,
    event: "bot.chats.changed",
    name: appSettingName(SHOP_BOT_CHATS_KEY),
    effects: [
      await settingEffect(
        input.db,
        input.shopId,
        SHOP_BOT_CHATS_KEY,
        next,
        normalizeShopBotChatsSettings(null),
      ),
    ],
  });
  return next;
}

/** Persist full `bot.chats` remarks via audited `commitConfig` and return the updated directory. */
export async function writeShopBotChatsSettings(input: {
  db: D1DatabaseLike;
  env: Env;
  shopId: string;
  editor: ConfigEditor;
  settings: unknown;
  botId?: string;
}): Promise<ShopBotChatDirectory> {
  const next = normalizeShopBotChatsSettings(input.settings);
  await commitConfig({
    db: input.db,
    env: input.env,
    shopId: input.shopId,
    editor: input.editor,
    event: "bot.chats.changed",
    name: appSettingName(SHOP_BOT_CHATS_KEY),
    effects: [
      await settingEffect(
        input.db,
        input.shopId,
        SHOP_BOT_CHATS_KEY,
        next,
        normalizeShopBotChatsSettings(null),
      ),
    ],
  });
  return listShopBotChats(input.db, input.shopId, input.botId ? { botId: input.botId } : undefined);
}

/**
 * Build the Bot chat directory.
 * When `options.botId` is specified, `qqbot:*` chats are STRICTLY isolated to that Bot
 * (because QQ Open Platform OpenIDs are encrypted per AppID and never valid across Bots).
 */
export async function listShopBotChats(
  db: D1DatabaseLike,
  shopId: string,
  options?: { botId?: string },
): Promise<ShopBotChatDirectory> {
  const [settings, stateRows, shopBots] = await Promise.all([
    readShopBotChatsConfig(db, shopId),
    db
      .prepare(
        "SELECT bot_id, key, value_json FROM shop_bot_state WHERE shop_id = ? AND key IN ('observed_chats', 'qq_groups')",
      )
      .bind(shopId)
      .all<{ bot_id: string; key: string; value_json: string }>()
      .then((res) => res.results)
      .catch(() => [] as Array<{ bot_id: string; key: string; value_json: string }>),
    listShopBots(db, shopId),
  ]);

  const filterBotId = options?.botId?.trim() || undefined;
  const targetBot = filterBotId ? shopBots.find((b) => b.id === filterBotId) : undefined;

  const observed: ObservedBotChat[] = [];
  for (const row of stateRows) {
    const parsedItems =
      row.key === "observed_chats"
        ? parseObservedList(row.value_json, row.bot_id)
        : parseLegacyQqGroupsState(row.value_json, row.bot_id);
    for (const item of parsedItems) {
      if (filterBotId && item.provider === "qqbot" && row.bot_id !== filterBotId) {
        continue;
      }
      if (filterBotId && targetBot?.adapter === "qq_official" && item.provider !== "qqbot" && row.bot_id !== filterBotId) {
        continue;
      }
      observed.push(item);
    }
  }

  const referencedTargets: Array<{ channel: string; botId?: string }> = [];
  const bots: ShopBotDirectoryBotInfo[] = [];

  for (const bot of shopBots) {
    bots.push({
      id: bot.id,
      publicId: bot.publicId,
      name: bot.name,
      adapter: bot.adapter,
      enabled: bot.enabled,
    });
    for (const ch of listBotV2ReferencedChannels(bot.config)) {
      const parsed = parseBotChatChannel(ch);
      if (filterBotId && parsed?.provider === "qqbot" && bot.id !== filterBotId) {
        continue;
      }
      if (filterBotId && targetBot && bot.id !== filterBotId && targetBot.adapter === "qq_official") {
        continue;
      }
      referencedTargets.push({ channel: ch, botId: bot.id });
    }
  }

  // If filtering for a specific Bot, keep `bot.chats` remarks only for channels owned/compatible
  // with this Bot (never showing another Bot's `qqbot:*` OpenIDs in the table!).
  const allowedQqChannels = filterBotId
    ? new Set([
        ...observed.filter((o) => o.provider === "qqbot").map((o) => o.channel),
        ...referencedTargets.filter((r) => r.channel.startsWith("qqbot:")).map((r) => r.channel),
      ])
    : null;

  const scopedConfigured: ShopBotChatsSettings = filterBotId
    ? {
        chats: settings.chats.filter((entry) => {
          const parsed = parseBotChatChannel(entry.channel);
          if (!parsed) return false;
          if (parsed.provider === "qqbot") {
            return allowedQqChannels!.has(parsed.channel);
          }
          // When viewing a QQ Official bot, don't clutter its table with unrelated OneBot channels
          // unless this bot explicitly observed or referenced them.
          if (targetBot?.adapter === "qq_official") {
            return (
              observed.some((o) => o.channel === parsed.channel) ||
              referencedTargets.some((r) => r.channel === parsed.channel)
            );
          }
          return true;
        }),
      }
    : settings;

  return {
    settings,
    chats: mergeShopBotChats({
      configured: scopedConfigured,
      observed,
      legacyKnownGroups: [],
      referencedTargets,
    }),
    bots,
  };
}
