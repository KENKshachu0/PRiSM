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
  PLAYER_DISPLAY_NAME_RULE_KEY,
  appSettingName,
  listBotV2ReferencedChannels,
  mergeShopBotChats,
  normalizePlayerDisplayNameRule,
  normalizeShopBotChatsSettings,
  parseBotChatChannel,
  parseIdentityNames,
  resolvePlayerDefaultName,
  type BotAdapterId,
  type ObservedBotChat,
  type PlayerDisplayNameRule,
  type ShopBotChatConfig,
  type ShopBotChatSummary,
  type ShopBotChatsSettings,
  type ShopBotPrivateCandidate,
} from "@prism/core";
import type { Env } from "../bindings.js";
import { commitConfig, settingEffect, type ConfigEditor } from "../events/config-events.js";
import { logger } from "../log.js";
import { ACCOUNT_PROFILES_SQL } from "./account-profiles.js";
import { listShopBots, readShopBotState, writeShopBotState, type BotResource } from "./bot.js";
import { platformIdentitySql } from "./platform-identities.js";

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
  privateCandidates: ShopBotPrivateCandidate[];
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

const MAX_PRIVATE_CANDIDATES = 300;

function parseC2cRejectedChannels(rawJson: string | null | undefined): string[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson) as { users?: unknown } | unknown[];
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { users?: unknown }).users)
        ? (parsed as { users: unknown[] }).users
        : [];
    const out: string[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const openId = typeof (item as { userOpenId?: unknown }).userOpenId === "string"
        ? (item as { userOpenId: string }).userOpenId.trim()
        : "";
      const rejectProactive = Boolean((item as { rejectProactive?: unknown }).rejectProactive);
      if (openId && rejectProactive) {
        out.push(`qqbot:private:${openId}`);
      }
    }
    return out;
  } catch {
    return [];
  }
}

type PrivateIdentityInfo = {
  playerId: string;
  isStaff: boolean;
  fetchedName?: string;
};

async function loadShopPrivateDirectoryData(
  db: D1DatabaseLike,
  shopId: string,
  targetBot?: BotResource,
): Promise<{
  identityLookup: Map<string, PrivateIdentityInfo>;
  privateCandidates: ShopBotPrivateCandidate[];
}> {
  const [ruleRow, identityRows, staffPlayerRows] = await Promise.all([
    db
      .prepare("SELECT value_json FROM app_settings WHERE shop_id = ? AND key = ? LIMIT 1")
      .bind(shopId, PLAYER_DISPLAY_NAME_RULE_KEY)
      .first<{ value_json: string }>()
      .catch(() => null),
    db
      .prepare(
        `SELECT pi.player_id, pi.provider, pi.subject, pi.names_json
         FROM player_identities pi
         WHERE pi.shop_id = ? AND ${platformIdentitySql("pi")}
         ORDER BY pi.created_at ASC`,
      )
      .bind(shopId)
      .all<{ player_id: string; provider: string; subject: string; names_json: string | null }>()
      .catch(() => ({ results: [] as Array<{ player_id: string; provider: string; subject: string; names_json: string | null }> })),
    db
      .prepare(
        `SELECT DISTINCT pa.player_id
         FROM ${ACCOUNT_PROFILES_SQL} pa
         WHERE pa.shop_id = ? AND pa.user_id IN (
           SELECT user_id FROM shop_members
           WHERE shop_id = ? AND (role = 'owner' OR (permissions_json IS NOT NULL AND permissions_json <> '[]'))
         )`,
      )
      .bind(shopId, shopId)
      .all<{ player_id: string }>()
      .catch(() => ({ results: [] as Array<{ player_id: string }> })),
  ]);

  let rule: PlayerDisplayNameRule;
  try {
    rule = normalizePlayerDisplayNameRule(ruleRow?.value_json ? JSON.parse(ruleRow.value_json) : null);
  } catch {
    rule = normalizePlayerDisplayNameRule(null);
  }

  const staffIds = new Set(staffPlayerRows.results.map((r) => r.player_id));
  const identitiesByPlayer = new Map<
    string,
    Array<{ provider: string; subject: string; names: Record<string, string> }>
  >();

  for (const row of identityRows.results) {
    const provider = row.provider.trim().toLowerCase();
    const subject = row.subject.trim();
    if (!provider || !subject) continue;
    const list = identitiesByPlayer.get(row.player_id) ?? [];
    list.push({ provider, subject, names: parseIdentityNames(row.names_json) });
    identitiesByPlayer.set(row.player_id, list);
  }

  const identityLookup = new Map<string, PrivateIdentityInfo>();
  const candidatesByChannel = new Map<string, ShopBotPrivateCandidate>();

  for (const [playerId, playerIdentities] of identitiesByPlayer) {
    const resolved = resolvePlayerDefaultName({ playerId, identities: playerIdentities }, rule);
    const hasHumanName = resolved.trim().length > 0 && resolved !== playerId;
    const isStaff = staffIds.has(playerId);

    for (const id of playerIdentities) {
      const channel = `${id.provider}:private:${id.subject}`;
      if (!identityLookup.has(channel)) {
        identityLookup.set(channel, {
          playerId,
          isStaff,
          ...(hasHumanName ? { fetchedName: resolved } : {}),
        });
      }
      if (targetBot?.adapter === "qq_official" && id.provider !== "qqbot") continue;
      if (targetBot?.adapter === "koishi" && id.provider === "qqbot") continue;
      if (!candidatesByChannel.has(channel)) {
        candidatesByChannel.set(channel, {
          channel,
          provider: id.provider,
          targetId: id.subject,
          displayName: hasHumanName ? resolved : playerId,
          playerId,
          isStaff,
        });
      }
    }
  }

  const privateCandidates = [...candidatesByChannel.values()]
    .sort((a, b) => {
      if (a.isStaff !== b.isStaff) return a.isStaff ? -1 : 1;
      return a.displayName.localeCompare(b.displayName, "zh-Hans-CN");
    })
    .slice(0, MAX_PRIVATE_CANDIDATES);

  return { identityLookup, privateCandidates };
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

/** Remove an observed group channel from a Bot (`shop_bot_state` `observed_chats`), e.g. on `GROUP_DEL_ROBOT`. */
export async function removeObservedBotChat(
  db: D1DatabaseLike,
  shopId: string,
  botId: string,
  channel: string,
): Promise<void> {
  const parsed = parseBotChatChannel(channel);
  if (!parsed) return;
  try {
    const raw = await readShopBotState(db, shopId, botId, "observed_chats");
    const current = parseObservedList(raw);
    const next = current.filter((entry) => entry.channel !== parsed.channel);
    if (next.length === current.length) return;
    await writeShopBotState(db, shopId, botId, "observed_chats", next);
  } catch (err) {
    log.warn("removeObservedBotChat failed", {
      shopId,
      botId,
      channel: parsed.channel,
      error: err instanceof Error ? err.message : String(err),
    });
  }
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
        "SELECT bot_id, key, value_json FROM shop_bot_state WHERE shop_id = ? AND key IN ('observed_chats', 'qq_groups', 'qq_c2c')",
      )
      .bind(shopId)
      .all<{ bot_id: string; key: string; value_json: string }>()
      .then((res) => res.results)
      .catch(() => [] as Array<{ bot_id: string; key: string; value_json: string }>),
    listShopBots(db, shopId),
  ]);

  const filterBotId = options?.botId?.trim() || undefined;
  const targetBot = filterBotId ? shopBots.find((b) => b.id === filterBotId) : undefined;
  const { identityLookup, privateCandidates } = await loadShopPrivateDirectoryData(
    db,
    shopId,
    targetBot,
  );

  const observed: ObservedBotChat[] = [];
  const rejectedPrivateChannels = new Set<string>();
  for (const row of stateRows) {
    if (row.key === "qq_c2c") {
      if (filterBotId && row.bot_id !== filterBotId) continue;
      for (const ch of parseC2cRejectedChannels(row.value_json)) {
        rejectedPrivateChannels.add(ch);
      }
      continue;
    }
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

  const mergedChats = mergeShopBotChats({
    configured: scopedConfigured,
    observed,
    legacyKnownGroups: [],
    referencedTargets,
  });

  const chats = mergedChats.map((chat) => {
    if (chat.kind !== "private") return chat;
    const lookup = identityLookup.get(chat.channel);
    const rejectProactive = chat.rejectProactive || rejectedPrivateChannels.has(chat.channel);
    const fetchedName = chat.fetchedName || lookup?.fetchedName;
    const displayName = fetchedName || chat.remark || chat.channel;
    return {
      ...chat,
      ...(lookup ? { playerId: lookup.playerId, isStaff: lookup.isStaff } : {}),
      ...(fetchedName ? { fetchedName } : {}),
      displayName,
      rejectProactive,
    };
  });

  return {
    settings,
    chats,
    bots,
    privateCandidates,
  };
}
