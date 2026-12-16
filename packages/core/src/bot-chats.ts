/**
 * Shop-wide Bot chat directory types, channel normalization, and metadata merging.
 *
 * All Bot instances in a shop share one unified chat directory stored under
 * `app_settings` (`bot.chats`) combined with runtime-observed chats stored in
 * `device_state` (`bot/observed_chats` and `bot/qq_groups`).
 */

export type BotChatKind = "group" | "private";

export type ParsedBotChatChannel = {
  channel: string;
  provider: string;
  kind: BotChatKind;
  targetId: string;
};

export type ShopBotChatConfig = {
  channel: string;
  name?: string;
};

export type ShopBotChatsSettings = {
  chats: ShopBotChatConfig[];
};

export type ObservedBotChat = {
  channel: string;
  provider: string;
  kind: BotChatKind;
  targetId: string;
  fetchedName?: string;
  lastSeenAt?: string;
  rejectProactive?: boolean;
  botId?: string;
};

export type LegacyQqKnownGroupLike = {
  groupOpenId: string;
  name?: string;
  fetchedName?: string;
  lastSeenAt?: string;
  rejectProactive?: boolean;
  botId?: string;
};

export type ShopBotChatSummary = {
  channel: string;
  provider: string;
  kind: BotChatKind;
  targetId: string;
  fetchedName?: string;
  remark?: string;
  displayName: string;
  botIds: string[];
  lastSeenAt?: string;
  rejectProactive: boolean;
  manual: boolean;
  isStaff?: boolean;
  playerId?: string;
};

/** Candidate private-chat target derived from bound shop staff/player platform identities. */
export type ShopBotPrivateCandidate = {
  channel: string;
  provider: string;
  targetId: string;
  displayName: string;
  playerId: string;
  isStaff: boolean;
};

const PROVIDER_RE = /^[a-z][a-z0-9_.-]{0,31}$/;
const MAX_SHOP_BOT_CHATS = 200;

/**
 * Normalizes a chat destination string (`qqbot:<group>`, `qqbot:group:<group>`,
 * `onebot:<group>`, `onebot:private:<user>`) into a canonical channel descriptor.
 * Returns `null` for wildcards (`*`) or malformed addresses without a provider.
 */
export function parseBotChatChannel(raw: string): ParsedBotChatChannel | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "*") return null;
  const idx = trimmed.indexOf(":");
  if (idx <= 0) return null;
  const provider = trimmed.slice(0, idx).trim().toLowerCase();
  const rest = trimmed.slice(idx + 1).trim();
  if (!provider || provider === "private" || !rest || !PROVIDER_RE.test(provider)) return null;

  if (rest.startsWith("private:")) {
    const targetId = rest.slice("private:".length).trim();
    if (!targetId) return null;
    return {
      channel: `${provider}:private:${targetId}`,
      provider,
      kind: "private",
      targetId,
    };
  }

  if (provider === "qqbot" && rest.startsWith("group:")) {
    const targetId = rest.slice("group:".length).trim();
    if (!targetId) return null;
    return {
      channel: `qqbot:${targetId}`,
      provider: "qqbot",
      kind: "group",
      targetId,
    };
  }

  return {
    channel: `${provider}:${rest}`,
    provider,
    kind: "group",
    targetId: rest,
  };
}

/** Validates and deduplicates persisted `bot.chats` settings in `app_settings`. */
export function normalizeShopBotChatsSettings(input: unknown): ShopBotChatsSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { chats: [] };
  }
  const rawChats = (input as { chats?: unknown }).chats;
  if (!Array.isArray(rawChats)) return { chats: [] };

  const byChannel = new Map<string, ShopBotChatConfig>();
  for (const item of rawChats) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rawChannel = typeof (item as { channel?: unknown }).channel === "string"
      ? (item as { channel: string }).channel
      : "";
    const parsed = parseBotChatChannel(rawChannel);
    if (!parsed) continue;
    const rawName = typeof (item as { name?: unknown }).name === "string"
      ? (item as { name: string }).name.trim().slice(0, 64)
      : "";
    byChannel.set(parsed.channel, {
      channel: parsed.channel,
      ...(rawName ? { name: rawName } : {}),
    });
    if (byChannel.size >= MAX_SHOP_BOT_CHATS) break;
  }

  return { chats: [...byChannel.values()] };
}

type MutableChatEntry = {
  parsed: ParsedBotChatChannel;
  fetchedName?: string;
  remark?: string;
  hasConfiguredRemark: boolean;
  configuredExplicitly: boolean;
  hasObserved: boolean;
  legacyName?: string;
  botIds: Set<string>;
  lastSeenAt?: string;
  rejectProactive: boolean;
};

function maxIsoTimestamp(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/**
 * Merges shop-configured remarks (`bot.chats`), runtime-observed chats across all bots,
 * legacy `qqOfficial.knownGroups`, and any destination addresses referenced in bot configs.
 */
export function mergeShopBotChats(input: {
  configured?: ShopBotChatsSettings | null;
  observed?: readonly ObservedBotChat[];
  legacyKnownGroups?: readonly LegacyQqKnownGroupLike[];
  referencedTargets?: readonly { channel: string; botId?: string }[];
}): ShopBotChatSummary[] {
  const map = new Map<string, MutableChatEntry>();

  const ensure = (rawChannel: string): MutableChatEntry | null => {
    const parsed = parseBotChatChannel(rawChannel);
    if (!parsed) return null;
    let entry = map.get(parsed.channel);
    if (!entry) {
      entry = {
        parsed,
        hasConfiguredRemark: false,
        configuredExplicitly: false,
        hasObserved: false,
        botIds: new Set<string>(),
        rejectProactive: false,
      };
      map.set(parsed.channel, entry);
    }
    return entry;
  };

  for (const cfg of input.configured?.chats ?? []) {
    const entry = ensure(cfg.channel);
    if (!entry) continue;
    entry.configuredExplicitly = true;
    const clean = cfg.name?.trim().slice(0, 64);
    if (clean) {
      entry.remark = clean;
      entry.hasConfiguredRemark = true;
    }
  }

  for (const obs of input.observed ?? []) {
    const entry = ensure(obs.channel);
    if (!entry) continue;
    entry.hasObserved = true;
    if (obs.botId) entry.botIds.add(obs.botId);
    const fetched = obs.fetchedName?.trim().slice(0, 64);
    if (fetched) entry.fetchedName = fetched;
    if (obs.rejectProactive) entry.rejectProactive = true;
    if (obs.lastSeenAt) entry.lastSeenAt = maxIsoTimestamp(entry.lastSeenAt, obs.lastSeenAt);
  }

  for (const legacy of input.legacyKnownGroups ?? []) {
    const entry = ensure(`qqbot:${legacy.groupOpenId}`);
    if (!entry) continue;
    if (legacy.botId) entry.botIds.add(legacy.botId);
    const fetched = legacy.fetchedName?.trim().slice(0, 64);
    if (fetched && !entry.fetchedName) entry.fetchedName = fetched;
    const name = legacy.name?.trim().slice(0, 64);
    if (name && !entry.legacyName) entry.legacyName = name;
    if (legacy.rejectProactive) entry.rejectProactive = true;
    if (legacy.lastSeenAt) entry.lastSeenAt = maxIsoTimestamp(entry.lastSeenAt, legacy.lastSeenAt);
  }

  for (const ref of input.referencedTargets ?? []) {
    const entry = ensure(ref.channel);
    if (!entry) continue;
    if (ref.botId) entry.botIds.add(ref.botId);
  }

  const summaries: ShopBotChatSummary[] = [];
  for (const entry of map.values()) {
    const remark = entry.configuredExplicitly
      ? entry.remark
      : (entry.remark ?? entry.legacyName);
    const fetchedName = entry.fetchedName;
    const displayName = fetchedName || remark || entry.parsed.channel;
    summaries.push({
      channel: entry.parsed.channel,
      provider: entry.parsed.provider,
      kind: entry.parsed.kind,
      targetId: entry.parsed.targetId,
      ...(fetchedName ? { fetchedName } : {}),
      ...(remark ? { remark } : {}),
      displayName,
      botIds: [...entry.botIds].sort(),
      ...(entry.lastSeenAt ? { lastSeenAt: entry.lastSeenAt } : {}),
      rejectProactive: entry.rejectProactive,
      manual: entry.configuredExplicitly && !entry.hasObserved,
    });
  }

  summaries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "group" ? -1 : 1;
    const tsA = a.lastSeenAt ? Date.parse(a.lastSeenAt) : 0;
    const tsB = b.lastSeenAt ? Date.parse(b.lastSeenAt) : 0;
    if (tsA !== tsB) return tsB - tsA;
    return a.displayName.localeCompare(b.displayName, "zh-Hans-CN");
  });

  return summaries;
}
