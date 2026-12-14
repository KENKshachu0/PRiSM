/**
 * Chat-first Bot configuration & runtime resolution (`bot.chatRules`).
 *
 * Each chat/channel (`qqbot:G1`, `onebot:12345`, `qqbot:private:U1`, or `"*"` default fallback)
 * owns its role (`player` / `admin` / `disabled`), per-chat command permissions (`commandMode`,
 * `disabledCommands`), unified privacy mode override (`ignorePrivacyMode`), optional proactive
 * broadcasts/schedules (`announcements`), and optional per-chat reply wording/button overrides.
 *
 * When `chatRules` is omitted (`undefined`), helpers seamlessly fall back to legacy
 * `replyGroups`, `announceGroups`, and `qqOfficial.knownGroups`, and `synthesizeBotChatRulesFromLegacy`
 * converts legacy configurations deterministically into canonical `BotChatRule[]`.
 */
import type { BotSceneButtonConfig } from "./bot-adapter-capabilities.js";
import { announcementDeliveries, type AnnouncementGroup, type AnnouncementSchedule } from "./bot-announcements";
import type { BotCommandId } from "./bot-command-catalog.js";
import {
  normalizeBotReplyChannel,
  resolveBotReplyTarget,
  type BotReplyGroup,
  type BotReplyGroupRole,
} from "./bot-reply-template.js";

export type BotChatRole = BotReplyGroupRole;
export type BotChatCommandMode = "inherit" | "all" | "readonly";

export const MAX_BOT_CHAT_RULES = 50;

export type BotChatAnnouncementConfig = {
  events: Readonly<Record<string, { on: boolean; sources: readonly string[] }>>;
  templates: Readonly<Record<string, string>>;
  buttons?: Readonly<Record<string, BotSceneButtonConfig>>;
  schedules?: AnnouncementSchedule[];
};

export type BotChatRule = {
  channel: string;
  role: BotChatRole;
  commandMode?: BotChatCommandMode;
  disabledCommands?: BotCommandId[];
  ignorePrivacyMode?: boolean;
  replyTemplates?: Readonly<Record<string, string>>;
  replyButtons?: Readonly<Record<string, BotSceneButtonConfig>>;
  announcements?: BotChatAnnouncementConfig;
};

export type BotChatRulesSource = {
  chatRules?: readonly BotChatRule[];
  playerCommands?: "all" | "readonly";
  replyTemplates?: Readonly<Record<string, string>>;
  replyButtons?: Readonly<Record<string, BotSceneButtonConfig>>;
  replyGroups?: readonly BotReplyGroup[];
  announceGroups?: readonly AnnouncementGroup[];
  qqOfficial?: {
    knownGroups?: readonly { groupOpenId: string; showAdminCommands?: boolean }[];
  } | null;
};

export type ResolvedBotChatPolicy = {
  allowed: boolean;
  role: BotChatRole;
  playerCommands: "all" | "readonly";
  disabledCommands: ReadonlySet<BotCommandId>;
  ignorePrivacyMode: boolean;
  templates: Record<string, string>;
  buttons?: Record<string, BotSceneButtonConfig>;
  rule: BotChatRule | null;
};

export type ResolvedBotAnnouncementDelivery = {
  to: string[];
  templates: Readonly<Record<string, string>>;
  buttons?: BotSceneButtonConfig;
  ignorePrivacyMode: boolean;
};

export type ResolvedBotScheduledRule = AnnouncementSchedule & {
  groupId: string;
  to: string[];
};

/** Normalize a chat-rule target channel, preserving `"*"` wildcard as-is. */
export function normalizeBotChatRuleChannel(raw: string, provider?: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "*") return "*";
  return normalizeBotReplyChannel(trimmed, provider);
}

/** Number of enabled announcement events configured on a single chat rule. */
export function countBotChatActiveEvents(rule: Pick<BotChatRule, "announcements">): number {
  const events = rule.announcements?.events;
  if (!events) return 0;
  let count = 0;
  for (const entry of Object.values(events)) {
    if (entry?.on) count += 1;
  }
  return count;
}

/** Number of scheduled broadcast messages configured on a single chat rule. */
export function countBotChatSchedules(rule: Pick<BotChatRule, "announcements">): number {
  return rule.announcements?.schedules?.length ?? 0;
}

/** Number of channels/groups actively receiving broadcasts or schedules. */
export function countActiveBotBroadcastChannels(config: BotChatRulesSource): number {
  const rules = config.chatRules;
  if (rules !== undefined) {
    let count = 0;
    for (const rule of rules) {
      if (normalizeBotChatRuleChannel(rule.channel) === "*") continue;
      const hasEvents = countBotChatActiveEvents(rule) > 0;
      const hasEnabledSchedule = (rule.announcements?.schedules ?? []).some((s) => s.enabled);
      if (hasEvents || hasEnabledSchedule) count += 1;
    }
    return count;
  }
  return config.announceGroups?.length ?? 0;
}

function cloneChatAnnouncementConfig(cfg?: BotChatAnnouncementConfig): BotChatAnnouncementConfig | undefined {
  if (!cfg) return undefined;
  const events: Record<string, { on: boolean; sources: string[] }> = {};
  for (const [k, v] of Object.entries(cfg.events ?? {})) {
    events[k] = { on: !!v.on, sources: [...(v.sources ?? [])] };
  }
  const templates: Record<string, string> = {};
  for (const [k, v] of Object.entries(cfg.templates ?? {})) {
    if (typeof v === "string") templates[k] = v;
  }
  const schedules = cfg.schedules?.map((s) => ({
    ...s,
    ...(s.additionalTimes ? { additionalTimes: [...s.additionalTimes] } : {}),
    ...(s.weekdays ? { weekdays: [...s.weekdays] } : {}),
  }));
  const hasButtons = cfg.buttons && Object.keys(cfg.buttons).length > 0;
  return {
    events,
    templates,
    ...(hasButtons ? { buttons: structuredClone(cfg.buttons) } : {}),
    ...(schedules ? { schedules } : {}),
  };
}

function cloneChatRule(rule: BotChatRule): BotChatRule {
  const channel = normalizeBotChatRuleChannel(rule.channel) || rule.channel.trim();
  const hasReplyTemplates = rule.replyTemplates && Object.keys(rule.replyTemplates).length > 0;
  const hasReplyButtons = rule.replyButtons && Object.keys(rule.replyButtons).length > 0;
  const announcements = cloneChatAnnouncementConfig(rule.announcements);
  return {
    channel,
    role: rule.role ?? "player",
    ...(rule.commandMode && rule.commandMode !== "inherit" ? { commandMode: rule.commandMode } : {}),
    ...(rule.disabledCommands && rule.disabledCommands.length > 0
      ? { disabledCommands: [...new Set(rule.disabledCommands)] }
      : {}),
    ...(rule.ignorePrivacyMode ? { ignorePrivacyMode: true } : {}),
    ...(hasReplyTemplates ? { replyTemplates: { ...rule.replyTemplates } } : {}),
    ...(hasReplyButtons ? { replyButtons: structuredClone(rule.replyButtons) } : {}),
    ...(announcements ? { announcements } : {}),
  };
}

/**
 * Convert legacy `replyGroups` + `announceGroups` + `qqOfficial.knownGroups[].showAdminCommands`
 * into canonical per-chat rules (`BotChatRule[]`). Returns cloned `chatRules` unchanged when already set.
 */
export function synthesizeBotChatRulesFromLegacy(config: BotChatRulesSource): BotChatRule[] {
  const existingRules = config.chatRules;
  if (existingRules !== undefined) {
    const out: BotChatRule[] = [];
    const seen = new Set<string>();
    for (const rawRule of existingRules) {
      const cloned = cloneChatRule(rawRule);
      if (!cloned.channel || seen.has(cloned.channel)) continue;
      seen.add(cloned.channel);
      out.push(cloned);
    }
    return out;
  }

  const replyGroups = config.replyGroups ?? [];
  const announceGroups = config.announceGroups ?? [];
  const knownGroups = config.qqOfficial?.knownGroups ?? [];

  const replyGroupMatch = (ch: string) =>
    replyGroups.find((g) => g.to.some((t) => normalizeBotChatRuleChannel(t) === ch));
  const wildcardReplyGroup = replyGroups.find((g) => g.to.some((t) => t.trim() === "*"));

  const out: BotChatRule[] = [];

  // Preserve wildcard or legacy allowlist default ("*" = disabled when replyGroups existed without "*")
  if (wildcardReplyGroup) {
    out.push(
      cloneChatRule({
        channel: "*",
        role: wildcardReplyGroup.role ?? "player",
        ...(wildcardReplyGroup.ignorePrivacyMode ? { ignorePrivacyMode: true } : {}),
        ...(Object.keys(wildcardReplyGroup.templates ?? {}).length > 0
          ? { replyTemplates: wildcardReplyGroup.templates }
          : {}),
        ...(wildcardReplyGroup.buttons && Object.keys(wildcardReplyGroup.buttons).length > 0
          ? { replyButtons: wildcardReplyGroup.buttons }
          : {}),
      }),
    );
  } else if (replyGroups.length > 0) {
    out.push({ channel: "*", role: "disabled" });
  }

  const defaultRole: BotChatRole = wildcardReplyGroup
    ? (wildcardReplyGroup.role ?? "player")
    : replyGroups.length > 0
      ? "disabled"
      : "player";

  const specificChannels = new Set<string>();
  for (const g of replyGroups) {
    for (const rawTarget of g.to) {
      const ch = normalizeBotChatRuleChannel(rawTarget);
      if (ch && ch !== "*") specificChannels.add(ch);
    }
  }
  for (const g of announceGroups) {
    for (const rawTarget of g.to) {
      const ch = normalizeBotChatRuleChannel(rawTarget);
      if (ch && ch !== "*") specificChannels.add(ch);
    }
  }
  const legacyAdminQqIds = new Set<string>();
  for (const kg of knownGroups) {
    const id = kg.groupOpenId?.trim();
    if (!id || !kg.showAdminCommands) continue;
    legacyAdminQqIds.add(id);
    specificChannels.add(`qqbot:${id}`);
  }

  for (const channel of specificChannels) {
    const rg = replyGroupMatch(channel);
    const matchingAnnounce = announceGroups.filter((ag) =>
      ag.to.some((rawTarget) => normalizeBotChatRuleChannel(rawTarget) === channel),
    );
    const qqOpenId = channel.startsWith("qqbot:") && !channel.startsWith("qqbot:private:")
      ? channel.slice("qqbot:".length)
      : "";
    const role: BotChatRole = rg
      ? (rg.role ?? "player")
      : qqOpenId && legacyAdminQqIds.has(qqOpenId)
        ? "admin"
        : defaultRole;

    const ignorePrivacyMode = Boolean(
      rg?.ignorePrivacyMode || matchingAnnounce.some((ag) => ag.ignorePrivacyMode),
    );

    let announcements: BotChatAnnouncementConfig | undefined;
    if (matchingAnnounce.length > 0) {
      const events: Record<string, { on: boolean; sources: string[] }> = {};
      const templates: Record<string, string> = {};
      const buttons: Record<string, BotSceneButtonConfig> = {};
      const schedules: AnnouncementSchedule[] = [];
      for (const ag of matchingAnnounce) {
        for (const [k, ev] of Object.entries(ag.events ?? {})) {
          if (!ev?.on || events[k]) continue;
          events[k] = { on: true, sources: [...(ev.sources ?? [])] };
        }
        for (const [k, tpl] of Object.entries(ag.templates ?? {})) {
          if (typeof tpl === "string" && !(k in templates)) templates[k] = tpl;
        }
        for (const [k, btn] of Object.entries(ag.buttons ?? {})) {
          if (!(k in buttons)) buttons[k] = btn;
        }
        for (const sched of ag.schedules ?? []) {
          schedules.push({
            ...sched,
            ...(sched.additionalTimes ? { additionalTimes: [...sched.additionalTimes] } : {}),
            ...(sched.weekdays ? { weekdays: [...sched.weekdays] } : {}),
          });
        }
      }
      announcements = {
        events,
        templates,
        ...(Object.keys(buttons).length > 0 ? { buttons } : {}),
        ...(schedules.length > 0 ? { schedules } : {}),
      };
    }

    out.push(
      cloneChatRule({
        channel,
        role,
        ...(ignorePrivacyMode ? { ignorePrivacyMode: true } : {}),
        ...(rg && Object.keys(rg.templates ?? {}).length > 0 ? { replyTemplates: rg.templates } : {}),
        ...(rg?.buttons && Object.keys(rg.buttons).length > 0 ? { replyButtons: rg.buttons } : {}),
        ...(announcements ? { announcements } : {}),
      }),
    );
  }

  return out;
}

/**
 * Resolve effective inbound command policy for a channel/chat.
 * Prefers canonical `chatRules` when defined, otherwise preserves legacy `replyGroups` resolution.
 */
export function resolveBotChatPolicy(
  config: BotChatRulesSource,
  channel: string,
  provider?: string,
): ResolvedBotChatPolicy {
  const globalPlayerCommands: "all" | "readonly" = config.playerCommands ?? "all";
  const rules = config.chatRules;
  if (rules === undefined) {
    const legacy = resolveBotReplyTarget(
      {
        replyTemplates: config.replyTemplates,
        replyButtons: config.replyButtons,
        replyGroups: config.replyGroups,
      },
      channel,
      provider,
    );
    return {
      allowed: legacy.allowed,
      role: legacy.role,
      playerCommands: globalPlayerCommands,
      disabledCommands: new Set(),
      ignorePrivacyMode: legacy.ignorePrivacyMode,
      templates: legacy.templates,
      ...(legacy.buttons ? { buttons: legacy.buttons } : {}),
      rule: null,
    };
  }

  const baseTemplates = config.replyTemplates ?? {};
  const baseButtons = config.replyButtons ?? {};
  const normalized = normalizeBotChatRuleChannel(channel, provider);
  const candidates = new Set([channel.trim(), normalized].filter(Boolean));
  const exact = rules.find((r) => {
    const ch = normalizeBotChatRuleChannel(r.channel, provider);
    return ch !== "*" && (candidates.has(ch) || candidates.has(r.channel.trim()));
  });
  const wildcard = rules.find((r) => r.channel.trim() === "*");
  const matched = exact ?? wildcard ?? null;
  if (!matched) {
    return {
      allowed: true,
      role: "player",
      playerCommands: globalPlayerCommands,
      disabledCommands: new Set(),
      ignorePrivacyMode: false,
      templates: { ...baseTemplates },
      ...(Object.keys(baseButtons).length > 0 ? { buttons: { ...baseButtons } } : {}),
      rule: null,
    };
  }

  const role: BotChatRole = matched.role ?? "player";
  if (role === "disabled") {
    return {
      allowed: false,
      role: "disabled",
      playerCommands: globalPlayerCommands,
      disabledCommands: new Set(matched.disabledCommands ?? []),
      ignorePrivacyMode: !!matched.ignorePrivacyMode,
      templates: { ...baseTemplates },
      ...(Object.keys(baseButtons).length > 0 ? { buttons: { ...baseButtons } } : {}),
      rule: matched,
    };
  }

  const mergedButtons = { ...baseButtons, ...(matched.replyButtons ?? {}) };
  const playerCommands =
    matched.commandMode === "all" || matched.commandMode === "readonly"
      ? matched.commandMode
      : globalPlayerCommands;

  return {
    allowed: true,
    role,
    playerCommands,
    disabledCommands: new Set(matched.disabledCommands ?? []),
    ignorePrivacyMode: !!matched.ignorePrivacyMode,
    templates: { ...baseTemplates, ...(matched.replyTemplates ?? {}) },
    ...(Object.keys(mergedButtons).length > 0 ? { buttons: mergedButtons } : {}),
    rule: matched,
  };
}

/**
 * Resolve proactive announcement deliveries for an event.
 * Prefers canonical `chatRules` when defined, otherwise delegates to legacy `announceGroups`.
 */
export function resolveBotAnnouncementDeliveries(
  config: BotChatRulesSource,
  event: { key: string; via?: string | null },
): ResolvedBotAnnouncementDelivery[] {
  const rules = config.chatRules;
  if (rules === undefined) {
    return announcementDeliveries(config.announceGroups ?? [], event);
  }
  const seenChannels = new Set<string>();
  const deliveries: ResolvedBotAnnouncementDelivery[] = [];
  for (const rule of rules) {
    const channel = normalizeBotChatRuleChannel(rule.channel);
    if (!channel || channel === "*" || seenChannels.has(channel)) continue;
    const ann = rule.announcements;
    if (!ann) continue;
    const setting = ann.events?.[event.key];
    if (!setting?.on) continue;
    if (setting.sources.length > 0 && (!event.via || !setting.sources.includes(event.via))) continue;
    seenChannels.add(channel);
    const buttonConfig = ann.buttons?.[event.key];
    deliveries.push({
      to: [channel],
      templates: ann.templates ?? {},
      ...(buttonConfig ? { buttons: buttonConfig } : {}),
      ignorePrivacyMode: !!rule.ignorePrivacyMode,
    });
  }
  return deliveries;
}

/**
 * Extract enabled scheduled broadcast rules formatted for `ShopHub` Koishi schedule sync.
 */
export function resolveBotScheduledRules(config: BotChatRulesSource): ResolvedBotScheduledRule[] {
  const chatRules = config.chatRules;
  if (chatRules === undefined) {
    return (config.announceGroups ?? []).flatMap((group) =>
      (group.schedules ?? [])
        .filter((rule) => rule.enabled && group.to.length > 0)
        .map((rule) => ({
          ...rule,
          groupId: group.id,
          id: JSON.stringify([group.id, rule.id]),
          to: [...new Set(group.to)],
        })),
    );
  }
  const rules: ResolvedBotScheduledRule[] = [];
  for (const chat of chatRules) {
    const channel = normalizeBotChatRuleChannel(chat.channel);
    if (!channel || channel === "*") continue;
    const groupId = `chat:${channel}`;
    for (const sched of chat.announcements?.schedules ?? []) {
      if (!sched.enabled) continue;
      rules.push({
        ...sched,
        groupId,
        id: JSON.stringify([groupId, sched.id]),
        to: [channel],
      });
    }
  }
  return rules;
}
