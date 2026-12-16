/**
 * Canonical Bot v2 domain model (`BotConfigV2`), legacy upgrade converter,
 * runtime policy & broadcast resolvers, presets, and portable config transfer.
 *
 * Four truly orthogonal pillars:
 * 1. `access`      — inbound chat identity (`player`, `admin`, `disabled`),
 *                    unified 3-state command permissions (`all`, `staff`, `disabled` via preset + per-command overrides),
 *                    staff commands global toggle, privacy mode, per-chat entry pricing overrides, and
 *                    `broadcastProfileIds` bindings.
 * 2. `broadcasts`  — reusable Broadcast Profiles with ZERO hardcoded chat IDs, plus `idleReminderMinutes`.
 * 3. `commands`    — command aliases, read-only refusal notice, and Command-Centric replies (default + per-chat overrides).
 * 4. `entryPricing` + `door` + `connection` — billing plan for `/login`, door lock, adapter & display style.
 */
import {
  botSceneButtonConfigError,
  type BotAdapterId,
  type BotSceneButtonConfig,
} from "./bot-adapter-capabilities.js";
import { isShopAnnouncementSource, type AnnouncementGroup, type AnnouncementSchedule } from "./bot-announcements.js";
import { normalizeBotChatRuleChannel, type BotChatRole } from "./bot-chat-rules.js";
import { botReplyTemplateError, botReplyTemplates, normalizeBotReplyChannel } from "./bot-reply-template.js";
import { isAnnouncementKey } from "./shop-events.js";
import {
  BOT_COMMAND_CATALOG,
  BOT_QUICK_ACTION_CATALOG,
  type BotCommandAliasMap,
  type BotCommandAliasRule,
  type BotCommandCatalogEntry,
  type BotCommandId,
  type BotQuickActionId,
} from "./bot-command-catalog.js";

/** Unified 3-state execution permission for a single command. */
export type BotCommandAccess = "all" | "staff" | "disabled";

/** High-level command preset before per-command overrides. */
export type BotCommandPreset = "all" | "readonly";

export type BotCommandPermissionsMap = Record<string, BotCommandAccess>;

const CATALOG_BY_ID = new Map<BotCommandId, BotCommandCatalogEntry>(
  BOT_COMMAND_CATALOG.map((entry) => [entry.id, entry]),
);

/** Baseline permission implied by a preset (`all` vs `readonly`) for a catalog command. */
export function baseCommandAccessForPreset(
  cmdId: BotCommandId,
  preset: BotCommandPreset,
): BotCommandAccess {
  const entry = CATALOG_BY_ID.get(cmdId);
  if (entry?.staffOnly) return "staff";
  if (preset === "readonly" && entry?.requiresEffect) return "staff";
  return "all";
}

/** Clamp `staffOnly` catalog commands so they can never be opened to `"all"` players. */
export function clampCommandAccess(
  cmdId: BotCommandId,
  access: BotCommandAccess,
): BotCommandAccess {
  const entry = CATALOG_BY_ID.get(cmdId);
  if (entry?.staffOnly && access === "all") return "staff";
  return access;
}

export type BotEntryPricingRef = {
  mode: "none" | "resource_group" | "plan";
  /** Resource group ID (null/omitted = shop default group) when `mode === "resource_group"`, or pricing config ID when `mode === "plan"`. */
  targetId?: string | null;
};

export type BotBroadcastEventRule = {
  on: boolean;
  sources: string[];
};

export type BotBroadcastProfile = {
  id: string;
  name: string;
  enabled: boolean;
  events: Record<string, BotBroadcastEventRule>;
  templates: Record<string, string>;
  buttons?: Record<string, BotSceneButtonConfig>;
  schedules?: AnnouncementSchedule[];
};

export type BotChatBindingV2 = {
  /** Override chat identity for this chat; omitted or `"inherit"` follows `access.defaultRole`. */
  role?: BotChatRole | "inherit";
  /** Override command preset for this chat; omitted or `"inherit"` follows `access.defaultCommandPreset`. */
  commandPreset?: BotCommandPreset | "inherit";
  /** Sparse per-command 3-state overrides (`all` / `staff` / `disabled`). */
  commandPermissions?: BotCommandPermissionsMap;
  /** Override privacy setting; omitted follows `access.defaultIgnorePrivacy`. */
  ignorePrivacy?: boolean;
  /** Broadcast Profile IDs subscribed by this chat. */
  broadcastProfileIds?: string[];
  /** Optional per-chat `/login` entry pricing override. */
  entryPricingOverride?: BotEntryPricingRef;
};

export type BotQqOfficialConnectionV2 = {
  appId: string;
  sandbox?: boolean;
  richMessages?: boolean;
  welcomeEnabled?: boolean;
  nameDisplayMode?: "group_card" | "nickname";
  quickActions?: BotQuickActionId[];
  broadcastQuickActions?: boolean;
};

export type BotCommandChatOverrideV2 = {
  templates?: Record<string, string>;
  buttons?: Record<string, BotSceneButtonConfig>;
};

export type BotConfigV2 = {
  version: 2;
  entryPricing: BotEntryPricingRef;
  door: {
    passwordOnEntry: boolean;
    resourceId?: string | null;
  };
  connection: {
    adapter: BotAdapterId;
    qqOfficial?: BotQqOfficialConnectionV2;
  };
  access: {
    defaultRole: BotChatRole;
    defaultCommandPreset: BotCommandPreset;
    defaultCommandPermissions?: BotCommandPermissionsMap;
    staffCommands: boolean;
    defaultIgnorePrivacy: boolean;
    chats: Record<string, BotChatBindingV2>;
  };
  commands: {
    readOnlyNotice?: string;
    aliases?: Record<string, BotCommandAliasRule>;
    defaultTemplates: Record<string, string>;
    defaultButtons?: Record<string, BotSceneButtonConfig>;
    chatOverrides?: Record<string, BotCommandChatOverrideV2>;
  };
  broadcasts: {
    idleReminderMinutes: number;
    profiles: BotBroadcastProfile[];
  };
};

export type BotBroadcastPresetId = "ops_alert" | "power_live" | "entry_billing" | "blank";

export type BotBroadcastPreset = {
  id: BotBroadcastPresetId;
  name: string;
  description: string;
  events: readonly string[];
};

export const BOT_BROADCAST_PRESETS: readonly BotBroadcastPreset[] = [
  {
    id: "ops_alert",
    name: "店员运维与告警",
    description: "入场/结账/充值被拒、开关机失败、门锁异常与低电量、节点/读卡器离线、系统维护",
    events: [
      "entry.refused",
      "checkout.refused",
      "gift.purchase.refused",
      "power.on.failed",
      "power.off.failed",
      "door.alert",
      "door.battery.low",
      "node.offline",
      "reader.disconnected",
      "platform.maintenance",
    ],
  },
  {
    id: "power_live",
    name: "机台开关机实况",
    description: "开机、关机、闲置自动关机、闲置关机提醒、上机动态",
    events: [
      "power.on.sent",
      "power.off.sent",
      "power.off.idle.sent",
      "idle.reminder",
      "occupancy.started",
    ],
  },
  {
    id: "entry_billing",
    name: "入场与账单动态",
    description: "玩家入场、结账、充值购买、小卖铺兑换、桌游上下桌",
    events: [
      "session.started",
      "checkout.settled",
      "gift.purchased",
      "kiosk.exchanged",
      "seat.joined",
      "seat.left",
    ],
  },
  {
    id: "blank",
    name: "自定义方案",
    description: "空白方案，按需自由勾选事件与定时播报",
    events: [],
  },
] as const;

export function createBroadcastProfileFromPreset(
  presetId: BotBroadcastPresetId,
  id: string,
  customName?: string,
): BotBroadcastProfile {
  const preset = BOT_BROADCAST_PRESETS.find((p) => p.id === presetId) ?? BOT_BROADCAST_PRESETS[3]!;
  const events: Record<string, BotBroadcastEventRule> = {};
  for (const key of preset.events) {
    events[key] = { on: true, sources: [] };
  }
  return {
    id,
    name: customName?.trim() || preset.name,
    enabled: true,
    events,
    templates: {},
  };
}

export function createDefaultBotConfigV2(adapter: BotAdapterId = "koishi"): BotConfigV2 {
  return {
    version: 2,
    entryPricing: { mode: "resource_group", targetId: null },
    door: { passwordOnEntry: false, resourceId: null },
    connection: {
      adapter,
      ...(adapter === "qq_official"
        ? {
            qqOfficial: {
              appId: "",
              sandbox: false,
              richMessages: true,
              welcomeEnabled: true,
              nameDisplayMode: "group_card",
              broadcastQuickActions: true,
            },
          }
        : {}),
    },
    access: {
      defaultRole: "player",
      defaultCommandPreset: "all",
      staffCommands: true,
      defaultIgnorePrivacy: false,
      chats: {},
    },
    commands: {
      defaultTemplates: {},
    },
    broadcasts: {
      idleReminderMinutes: 5,
      profiles: [],
    },
  };
}

const VALID_COMMAND_IDS = new Set<string>(BOT_COMMAND_CATALOG.map((item) => item.id));
const VALID_QUICK_ACTION_IDS = new Set<string>(BOT_QUICK_ACTION_CATALOG.map((item) => item.id));
const VALID_CHAT_ROLES = new Set<BotChatRole>(["player", "admin", "disabled"]);
const VALID_COMMAND_PRESETS = new Set<BotCommandPreset>(["all", "readonly"]);
const VALID_COMMAND_ACCESS = new Set<BotCommandAccess>(["all", "staff", "disabled"]);

function cleanCommandPermissions(value: unknown): BotCommandPermissionsMap | undefined {
  if (!isRecord(value)) return undefined;
  const out: BotCommandPermissionsMap = {};
  for (const [k, v] of Object.entries(value)) {
    if (!VALID_COMMAND_IDS.has(k)) continue;
    if (typeof v !== "string" || !VALID_COMMAND_ACCESS.has(v as BotCommandAccess)) continue;
    const cmdId = k as BotCommandId;
    out[cmdId] = clampCommandAccess(cmdId, v as BotCommandAccess);
  }
  return Object.keys(out).length ? out : undefined;
}

function cleanAliasMap(value: unknown): Record<string, BotCommandAliasRule> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, BotCommandAliasRule> = {};
  for (const [k, v] of Object.entries(value)) {
    if (!VALID_COMMAND_IDS.has(k)) continue;
    if (typeof v === "string" && v.trim()) {
      out[k] = { label: v.trim() };
    } else if (isRecord(v)) {
      const label = typeof v.label === "string" && v.label.trim() ? v.label.trim() : undefined;
      const aliases = Array.isArray(v.aliases)
        ? [...new Set(v.aliases.filter((a): a is string => typeof a === "string" && a.trim().length > 0).map((a) => a.trim()))]
        : undefined;
      if (label || aliases?.length) {
        out[k] = {
          ...(label ? { label } : {}),
          ...(aliases?.length ? { aliases } : {}),
        };
      }
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string" && v.trim()) {
      out[k] = v;
    }
  }
  return out;
}

function cleanButtonsRecord(value: unknown): Record<string, BotSceneButtonConfig> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, BotSceneButtonConfig> = {};
  for (const [k, v] of Object.entries(value)) {
    if (isRecord(v) && typeof v.mode === "string") {
      out[k] = v as BotSceneButtonConfig;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function cleanCommandIds(value: unknown): BotCommandId[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<BotCommandId>();
  const out: BotCommandId[] = [];
  for (const item of value) {
    if (typeof item === "string" && VALID_COMMAND_IDS.has(item)) {
      const id = item as BotCommandId;
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

function cleanEntryPricing(value: unknown): BotEntryPricingRef | undefined {
  if (!isRecord(value)) return undefined;
  const mode = value.mode;
  if (mode !== "none" && mode !== "resource_group" && mode !== "plan") return undefined;
  const rawTarget = value.targetId;
  const targetId = typeof rawTarget === "string" && rawTarget.trim() ? rawTarget.trim() : null;
  if (mode === "none") return { mode: "none", targetId: null };
  if (mode === "plan" && !targetId) return { mode: "none", targetId: null };
  return { mode, targetId };
}

function cleanEventsRecord(value: unknown): Record<string, BotBroadcastEventRule> {
  if (!isRecord(value)) return {};
  const out: Record<string, BotBroadcastEventRule> = {};
  for (const [k, v] of Object.entries(value)) {
    if (!isAnnouncementKey(k) || !isRecord(v)) continue;
    const on = Boolean(v.on);
    const sources = Array.isArray(v.sources)
      ? [...new Set(v.sources.filter((s): s is string => typeof s === "string" && s.trim().length > 0))]
      : [];
    if (on || sources.length) {
      out[k] = { on, sources };
    }
  }
  return out;
}

function isKnownOrActiveAnnounceTemplate(key: string, value: string): boolean {
  if (!key.startsWith("announce.")) return true;
  if (botReplyTemplateError(key, value) !== "未知回复场景") return true;
  const rest = key.slice("announce.".length);
  const stripped = rest.replace(/\.(?:message|ahead|done)$/, "");
  return isAnnouncementKey(rest) || isAnnouncementKey(stripped);
}

function cleanProfileTemplates(value: unknown): Record<string, string> {
  const raw = cleanStringRecord(value);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isKnownOrActiveAnnounceTemplate(k, v)) {
      out[k] = v;
    }
  }
  return out;
}

function cleanSchedules(value: unknown): AnnouncementSchedule[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: AnnouncementSchedule[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `sched_${out.length + 1}`;
    const time = typeof item.time === "string" ? item.time.trim() : "";
    const text = typeof item.text === "string" ? item.text : "";
    if (!time) continue;
    const additionalTimes = Array.isArray(item.additionalTimes)
      ? item.additionalTimes.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      : undefined;
    const weekdays = Array.isArray(item.weekdays)
      ? item.weekdays.filter((d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6)
      : undefined;
    const date = typeof item.date === "string" && item.date.trim() ? item.date.trim() : undefined;
    out.push({
      id,
      enabled: item.enabled !== false,
      time,
      ...(additionalTimes?.length ? { additionalTimes } : {}),
      text,
      ...(date ? { date } : {}),
      ...(weekdays?.length ? { weekdays } : {}),
    });
  }
  return out.length ? out : undefined;
}

function cleanQqOfficial(value: unknown): BotQqOfficialConnectionV2 | undefined {
  if (!isRecord(value)) return undefined;
  const appId = typeof value.appId === "string" ? value.appId.trim() : "";
  const sandbox = typeof value.sandbox === "boolean" ? value.sandbox : undefined;
  const richMessages = typeof value.richMessages === "boolean" ? value.richMessages : undefined;
  const welcomeEnabled = typeof value.welcomeEnabled === "boolean" ? value.welcomeEnabled : undefined;
  const nameDisplayMode =
    value.nameDisplayMode === "group_card" || value.nameDisplayMode === "nickname"
      ? value.nameDisplayMode
      : undefined;
  const quickActions = Array.isArray(value.quickActions)
    ? value.quickActions.filter((x): x is BotQuickActionId => typeof x === "string" && VALID_QUICK_ACTION_IDS.has(x))
    : undefined;
  const broadcastQuickActions =
    typeof value.broadcastQuickActions === "boolean" ? value.broadcastQuickActions : undefined;
  return {
    appId,
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(richMessages !== undefined ? { richMessages } : {}),
    ...(welcomeEnabled !== undefined ? { welcomeEnabled } : {}),
    ...(nameDisplayMode ? { nameDisplayMode } : {}),
    ...(quickActions ? { quickActions } : {}),
    ...(broadcastQuickActions !== undefined ? { broadcastQuickActions } : {}),
  };
}

function legacyRoleToChatRole(role: unknown): BotChatRole {
  if (role === "disabled") return "disabled";
  if (role === "admin") return "admin";
  return "player";
}

function legacyCommandModeToPreset(
  commandMode: unknown,
  fallbackPlayerCommands: "all" | "readonly",
): BotCommandPreset {
  if (commandMode === "readonly") return "readonly";
  if (commandMode === "all") return "all";
  return fallbackPlayerCommands;
}

function roleAndPresetFromLegacyMode(
  modeVal: unknown,
): { role?: BotChatRole; commandPreset?: BotCommandPreset } {
  if (modeVal === "disabled") return { role: "disabled" };
  if (modeVal === "admin") return { role: "admin", commandPreset: "all" };
  if (modeVal === "player_readonly") return { role: "player", commandPreset: "readonly" };
  if (modeVal === "player_full") return { role: "player", commandPreset: "all" };
  return {};
}

function cleanV2Config(raw: Record<string, unknown>): BotConfigV2 {
  const base = createDefaultBotConfigV2("koishi");
  const entryPricing = cleanEntryPricing(raw.entryPricing) ?? base.entryPricing;

  const rawDoor = isRecord(raw.door) ? raw.door : {};
  const door = {
    passwordOnEntry: Boolean(rawDoor.passwordOnEntry),
    resourceId: typeof rawDoor.resourceId === "string" && rawDoor.resourceId.trim() ? rawDoor.resourceId.trim() : null,
  };

  const rawConn = isRecord(raw.connection) ? raw.connection : {};
  const qqOfficial = cleanQqOfficial(rawConn.qqOfficial);
  const adapter: BotAdapterId =
    rawConn.adapter === "qq_official" || rawConn.adapter === "koishi"
      ? rawConn.adapter
      : qqOfficial?.appId
        ? "qq_official"
        : "koishi";

  const rawBroadcasts = isRecord(raw.broadcasts) ? raw.broadcasts : {};
  const idleMinutesRaw = Number(rawBroadcasts.idleReminderMinutes);
  const idleReminderMinutes = Number.isFinite(idleMinutesRaw)
    ? Math.max(0, Math.min(120, Math.round(idleMinutesRaw)))
    : 5;
  const profiles: BotBroadcastProfile[] = [];
  const profileIds = new Set<string>();
  if (Array.isArray(rawBroadcasts.profiles)) {
    for (const item of rawBroadcasts.profiles) {
      if (!isRecord(item)) continue;
      const rawId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `profile_${profiles.length + 1}`;
      const id = profileIds.has(rawId) ? `${rawId}_${profiles.length + 1}` : rawId;
      profileIds.add(id);
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 64) : "未命名方案";
      const buttons = cleanButtonsRecord(item.buttons);
      const schedules = cleanSchedules(item.schedules);
      profiles.push({
        id,
        name,
        enabled: item.enabled !== false,
        events: cleanEventsRecord(item.events),
        templates: cleanProfileTemplates(item.templates),
        ...(buttons ? { buttons } : {}),
        ...(schedules ? { schedules } : {}),
      });
    }
  }

  const rawAccess = isRecord(raw.access) ? raw.access : {};
  const rawCommands = isRecord(raw.commands) ? raw.commands : {};
  const legacyDefault = roleAndPresetFromLegacyMode(rawAccess.defaultMode);

  const defaultRole: BotChatRole =
    typeof rawAccess.defaultRole === "string" && VALID_CHAT_ROLES.has(rawAccess.defaultRole as BotChatRole)
      ? (rawAccess.defaultRole as BotChatRole)
      : (legacyDefault.role ?? "player");

  const defaultCommandPreset: BotCommandPreset =
    typeof rawAccess.defaultCommandPreset === "string" &&
    VALID_COMMAND_PRESETS.has(rawAccess.defaultCommandPreset as BotCommandPreset)
      ? (rawAccess.defaultCommandPreset as BotCommandPreset)
      : (legacyDefault.commandPreset ?? "all");

  const staffCommands =
    typeof rawAccess.staffCommands === "boolean"
      ? rawAccess.staffCommands
      : rawCommands.staffCommands !== false;
  const defaultIgnorePrivacy = Boolean(rawAccess.defaultIgnorePrivacy);

  const legacyDefaultDisabled = cleanCommandIds(rawAccess.defaultDisabledCommands);
  let defaultCommandPermissions = cleanCommandPermissions(rawAccess.defaultCommandPermissions);
  if (defaultCommandPermissions === undefined && (legacyDefaultDisabled?.length || rawCommands.powerOffStaffOnly === true)) {
    const migrated: BotCommandPermissionsMap = {};
    for (const cmdId of legacyDefaultDisabled ?? []) {
      migrated[cmdId] = "disabled";
    }
    if (rawCommands.powerOffStaffOnly === true && migrated.off !== "disabled") {
      migrated.off = "staff";
    }
    if (Object.keys(migrated).length) defaultCommandPermissions = migrated;
  }

  const chats: Record<string, BotChatBindingV2> = {};
  if (isRecord(rawAccess.chats)) {
    for (const [rawChannel, rawBinding] of Object.entries(rawAccess.chats)) {
      const channel = normalizeBotReplyChannel(rawChannel);
      if (!channel || channel === "*" || !isRecord(rawBinding)) continue;

      const legacyBinding = roleAndPresetFromLegacyMode(rawBinding.mode);
      const roleVal = rawBinding.role;
      const role: BotChatRole | "inherit" | undefined =
        roleVal === "inherit"
          ? "inherit"
          : typeof roleVal === "string" && VALID_CHAT_ROLES.has(roleVal as BotChatRole)
            ? (roleVal as BotChatRole)
            : rawBinding.mode === "inherit"
              ? "inherit"
              : legacyBinding.role;

      const presetVal = rawBinding.commandPreset;
      const commandPreset: BotCommandPreset | "inherit" | undefined =
        presetVal === "inherit"
          ? "inherit"
          : typeof presetVal === "string" && VALID_COMMAND_PRESETS.has(presetVal as BotCommandPreset)
            ? (presetVal as BotCommandPreset)
            : rawBinding.mode === "inherit"
              ? "inherit"
              : legacyBinding.commandPreset;

      const effectivePreset: BotCommandPreset =
        commandPreset && commandPreset !== "inherit" ? commandPreset : defaultCommandPreset;

      let commandPermissions = cleanCommandPermissions(rawBinding.commandPermissions);
      if (commandPermissions === undefined && rawBinding.disabledCommands !== undefined) {
        const legacyDisabled = cleanCommandIds(rawBinding.disabledCommands) ?? [];
        const legacyDisabledSet = new Set(legacyDisabled);
        const migrated: BotCommandPermissionsMap = {};
        for (const cmdId of legacyDisabled) {
          migrated[cmdId] = "disabled";
        }
        // Preserve per-chat re-enabling when legacy binding overrode `defaultDisabledCommands`
        for (const defDisabledId of legacyDefaultDisabled ?? []) {
          if (!legacyDisabledSet.has(defDisabledId)) {
            migrated[defDisabledId] = baseCommandAccessForPreset(defDisabledId, effectivePreset);
          }
        }
        if (Object.keys(migrated).length) commandPermissions = migrated;
      }

      const ignorePrivacy = typeof rawBinding.ignorePrivacy === "boolean" ? rawBinding.ignorePrivacy : undefined;
      const broadcastProfileIds = Array.isArray(rawBinding.broadcastProfileIds)
        ? [...new Set(rawBinding.broadcastProfileIds.filter((id): id is string => typeof id === "string" && profileIds.has(id)))]
        : undefined;
      const entryPricingOverride = cleanEntryPricing(rawBinding.entryPricingOverride);
      chats[channel] = {
        ...(role && role !== "inherit" ? { role } : {}),
        ...(commandPreset && commandPreset !== "inherit" ? { commandPreset } : {}),
        ...(commandPermissions ? { commandPermissions } : {}),
        ...(ignorePrivacy !== undefined ? { ignorePrivacy } : {}),
        ...(broadcastProfileIds?.length ? { broadcastProfileIds } : {}),
        ...(entryPricingOverride ? { entryPricingOverride } : {}),
      };
    }
  }

  const readOnlyNotice =
    typeof rawCommands.readOnlyNotice === "string" && rawCommands.readOnlyNotice.trim()
      ? rawCommands.readOnlyNotice.trim()
      : undefined;
  const aliases = cleanAliasMap(rawCommands.aliases);
  const defaultTemplates = cleanStringRecord(rawCommands.defaultTemplates);
  const defaultButtons = cleanButtonsRecord(rawCommands.defaultButtons);
  const chatOverrides: Record<string, BotCommandChatOverrideV2> = {};
  if (isRecord(rawCommands.chatOverrides)) {
    for (const [rawChannel, rawOverride] of Object.entries(rawCommands.chatOverrides)) {
      const channel = normalizeBotReplyChannel(rawChannel);
      if (!channel || channel === "*" || !isRecord(rawOverride)) continue;
      const templates = cleanStringRecord(rawOverride.templates);
      const buttons = cleanButtonsRecord(rawOverride.buttons);
      if (Object.keys(templates).length || buttons) {
        chatOverrides[channel] = {
          ...(Object.keys(templates).length ? { templates } : {}),
          ...(buttons ? { buttons } : {}),
        };
      }
    }
  }

  return {
    version: 2,
    entryPricing,
    door,
    connection: {
      adapter,
      ...(qqOfficial ? { qqOfficial } : {}),
    },
    access: {
      defaultRole,
      defaultCommandPreset,
      ...(defaultCommandPermissions ? { defaultCommandPermissions } : {}),
      staffCommands,
      defaultIgnorePrivacy,
      chats,
    },
    commands: {
      ...(readOnlyNotice ? { readOnlyNotice } : {}),
      ...(aliases && Object.keys(aliases).length ? { aliases } : {}),
      defaultTemplates,
      ...(defaultButtons ? { defaultButtons } : {}),
      ...(Object.keys(chatOverrides).length ? { chatOverrides } : {}),
    },
    broadcasts: {
      idleReminderMinutes,
      profiles,
    },
  };
}

/**
 * Normalize either a canonical `BotConfigV2` or any legacy v1 Bot config
 * (including migrated `machines` + `device_capabilities` rows with `_legacyEntryPricing`)
 * into a clean `BotConfigV2`.
 */
export function parseBotConfigV2(raw: unknown): BotConfigV2 {
  if (!isRecord(raw)) return createDefaultBotConfigV2();
  if (
    raw.version === 2 ||
    isRecord(raw.connection) ||
    isRecord(raw.access) ||
    isRecord(raw.commands) ||
    isRecord(raw.broadcasts)
  ) {
    return cleanV2Config(raw);
  }
  return upgradeLegacyBotConfigToV2(raw);
}

export function upgradeLegacyBotConfigToV2(raw: Record<string, unknown>): BotConfigV2 {
  const legacyPlayerCommands: "all" | "readonly" = raw.playerCommands === "readonly" ? "readonly" : "all";
  const qqOfficial = cleanQqOfficial(raw.qqOfficial);
  const adapter: BotAdapterId =
    raw.adapter === "qq_official" || raw.adapter === "koishi"
      ? raw.adapter
      : qqOfficial?.appId
        ? "qq_official"
        : "koishi";

  const entryPricing =
    cleanEntryPricing(raw._legacyEntryPricing) ??
    cleanEntryPricing(raw.entryPricing) ?? { mode: "resource_group", targetId: null };

  const door = {
    passwordOnEntry: Boolean(raw.doorPasswordOnEntry),
    resourceId: typeof raw.doorResourceId === "string" && raw.doorResourceId.trim() ? raw.doorResourceId.trim() : null,
  };

  let defaultRole: BotChatRole = "player";
  let defaultCommandPreset: BotCommandPreset = legacyPlayerCommands;
  let defaultIgnorePrivacy = false;
  let defaultCommandPermissions: BotCommandPermissionsMap | undefined;
  let wildcardDisabledIds: BotCommandId[] = [];
  const chats: Record<string, BotChatBindingV2> = {};
  const chatOverrides: Record<string, BotCommandChatOverrideV2> = {};
  const profiles: BotBroadcastProfile[] = [];
  const usedProfileIds = new Set<string>();

  const ensureChat = (channel: string): BotChatBindingV2 => {
    if (!chats[channel]) chats[channel] = {};
    return chats[channel]!;
  };
  const bindProfileToChat = (channel: string, profileId: string) => {
    const binding = ensureChat(channel);
    const list = binding.broadcastProfileIds ? [...binding.broadcastProfileIds] : [];
    if (!list.includes(profileId)) list.push(profileId);
    binding.broadcastProfileIds = list;
  };
  const addProfile = (profile: BotBroadcastProfile): string => {
    let id = profile.id.trim() || `profile_${profiles.length + 1}`;
    while (usedProfileIds.has(id)) id = `${id}_${profiles.length + 1}`;
    usedProfileIds.add(id);
    profiles.push({ ...profile, id });
    return id;
  };

  // 1. Legacy `chatRules` (if present, takes precedence over `replyGroups` / `announceGroups`)
  if (Array.isArray(raw.chatRules)) {
    const pendingChatDisabled: Array<{ channel: string; disabled?: BotCommandId[]; preset: BotCommandPreset }> = [];
    for (const entry of raw.chatRules) {
      if (!isRecord(entry)) continue;
      const rawCh = typeof entry.channel === "string" ? entry.channel : "";
      const ch = normalizeBotChatRuleChannel(rawCh);
      if (!ch) continue;
      const role = legacyRoleToChatRole(entry.role);
      const commandPreset =
        entry.commandMode === "all" || entry.commandMode === "readonly"
          ? entry.commandMode
          : undefined;
      const disabled = cleanCommandIds(entry.disabledCommands);
      const ignorePrivacy = typeof entry.ignorePrivacyMode === "boolean" ? entry.ignorePrivacyMode : undefined;

      if (ch === "*") {
        defaultRole = role;
        defaultCommandPreset = commandPreset ?? legacyPlayerCommands;
        if (ignorePrivacy !== undefined) defaultIgnorePrivacy = ignorePrivacy;
        if (disabled?.length) {
          wildcardDisabledIds = disabled;
          defaultCommandPermissions = {};
          for (const cmdId of disabled) {
            defaultCommandPermissions[cmdId] = "disabled";
          }
        }
        continue;
      }

      const binding = ensureChat(ch);
      binding.role = role;
      if (commandPreset) binding.commandPreset = commandPreset;
      if (ignorePrivacy !== undefined) binding.ignorePrivacy = ignorePrivacy;
      if (disabled !== undefined) {
        pendingChatDisabled.push({
          channel: ch,
          disabled,
          preset: commandPreset ?? defaultCommandPreset,
        });
      }

      const tpl = cleanStringRecord(entry.replyTemplates);
      const btn = cleanButtonsRecord(entry.replyButtons);
      if (Object.keys(tpl).length || btn) {
        chatOverrides[ch] = {
          ...(Object.keys(tpl).length ? { templates: tpl } : {}),
          ...(btn ? { buttons: btn } : {}),
        };
      }

      if (isRecord(entry.announcements)) {
        const events = cleanEventsRecord(entry.announcements.events);
        const schedules = cleanSchedules(entry.announcements.schedules);
        const templates = cleanProfileTemplates(entry.announcements.templates);
        const buttons = cleanButtonsRecord(entry.announcements.buttons);
        const hasAny =
          Object.values(events).some((e) => e.on) ||
          Boolean(schedules?.length) ||
          Object.keys(templates).length > 0;
        if (hasAny) {
          const profileId = addProfile({
            id: `migrated_${profiles.length + 1}`,
            name: `播报方案 ${profiles.length + 1}`,
            enabled: true,
            events,
            templates,
            ...(buttons ? { buttons } : {}),
            ...(schedules ? { schedules } : {}),
          });
          bindProfileToChat(ch, profileId);
        }
      }
    }

    for (const item of pendingChatDisabled) {
      const disabledSet = new Set(item.disabled ?? []);
      const map: BotCommandPermissionsMap = {};
      for (const cmdId of item.disabled ?? []) {
        map[cmdId] = "disabled";
      }
      for (const defId of wildcardDisabledIds) {
        if (!disabledSet.has(defId)) {
          map[defId] = baseCommandAccessForPreset(defId, item.preset);
        }
      }
      if (Object.keys(map).length) {
        ensureChat(item.channel).commandPermissions = map;
      }
    }
  } else {
    // 2. Legacy `replyGroups`
    if (Array.isArray(raw.replyGroups)) {
      for (const rg of raw.replyGroups) {
        if (!isRecord(rg)) continue;
        const to = Array.isArray(rg.to)
          ? rg.to.map((c) => (typeof c === "string" ? normalizeBotReplyChannel(c) : null)).filter((c): c is string => Boolean(c))
          : [];
        const role = legacyRoleToChatRole(rg.role === "admin" || rg.role === "disabled" ? rg.role : "player");
        const commandPreset = legacyCommandModeToPreset("inherit", legacyPlayerCommands);
        const ignorePrivacy = Boolean(rg.ignorePrivacyMode);
        const tpl = cleanStringRecord(rg.templates);
        const btn = cleanButtonsRecord(rg.buttons);

        for (const ch of to) {
          if (ch === "*") {
            defaultRole = role;
            defaultCommandPreset = commandPreset;
            if (ignorePrivacy) defaultIgnorePrivacy = true;
            continue;
          }
          const binding = ensureChat(ch);
          if (!binding.role) binding.role = role;
          if (!binding.commandPreset) binding.commandPreset = commandPreset;
          if (ignorePrivacy) binding.ignorePrivacy = true;
          if (Object.keys(tpl).length || btn) {
            chatOverrides[ch] = {
              templates: { ...(chatOverrides[ch]?.templates ?? {}), ...tpl },
              ...(btn || chatOverrides[ch]?.buttons
                ? { buttons: { ...(chatOverrides[ch]?.buttons ?? {}), ...(btn ?? {}) } }
                : {}),
            };
          }
        }
      }
    }

    // 3. Legacy `announceGroups` -> decoupled `broadcasts.profiles` + `access.chats[ch].broadcastProfileIds`
    if (Array.isArray(raw.announceGroups)) {
      for (const ag of raw.announceGroups) {
        if (!isRecord(ag)) continue;
        const events = cleanEventsRecord(ag.events);
        const templates = cleanProfileTemplates(ag.templates);
        const buttons = cleanButtonsRecord(ag.buttons);
        const schedules = cleanSchedules(ag.schedules);
        const to = Array.isArray(ag.to)
          ? ag.to.map((c) => (typeof c === "string" ? normalizeBotReplyChannel(c) : null)).filter((c): c is string => Boolean(c) && c !== "*")
          : [];
        const name = typeof ag.name === "string" && ag.name.trim() ? ag.name.trim() : `播报方案 ${profiles.length + 1}`;
        const rawId = typeof ag.id === "string" && ag.id.trim() ? ag.id.trim() : `profile_${profiles.length + 1}`;
        const profileId = addProfile({
          id: rawId,
          name,
          enabled: true,
          events,
          templates,
          ...(buttons ? { buttons } : {}),
          ...(schedules ? { schedules } : {}),
        });
        for (const ch of to) {
          bindProfileToChat(ch, profileId);
          if (ag.ignorePrivacyMode === true) {
            ensureChat(ch).ignorePrivacy = true;
          }
        }
      }
    }
  }

  // 4. Legacy `qqOfficial.knownGroups[].showAdminCommands`
  if (isRecord(raw.qqOfficial) && Array.isArray(raw.qqOfficial.knownGroups)) {
    for (const item of raw.qqOfficial.knownGroups) {
      if (!isRecord(item)) continue;
      const openId = typeof item.groupOpenId === "string" ? item.groupOpenId.trim() : "";
      if (!openId) continue;
      if (item.showAdminCommands === true) {
        const ch = `qqbot:${openId}`;
        const binding = ensureChat(ch);
        if (!binding.role) binding.role = "admin";
      }
    }
  }

  if (raw.powerOffStaffOnly === true && defaultCommandPermissions?.off !== "disabled") {
    defaultCommandPermissions = { ...(defaultCommandPermissions ?? {}), off: "staff" };
  }

  const idleRaw = Number(raw.idleReminderMinutes);
  const idleReminderMinutes = Number.isFinite(idleRaw) ? Math.max(0, Math.min(120, Math.round(idleRaw))) : 5;
  const readOnlyNotice =
    typeof raw.readOnlyNotice === "string" && raw.readOnlyNotice.trim() ? raw.readOnlyNotice.trim() : undefined;
  const aliases = cleanAliasMap(raw.commandAliases);
  const defaultTemplates = cleanStringRecord(raw.replyTemplates);
  const defaultButtons = cleanButtonsRecord(raw.replyButtons);

  return {
    version: 2,
    entryPricing,
    door,
    connection: {
      adapter,
      ...(qqOfficial ? { qqOfficial } : {}),
    },
    access: {
      defaultRole,
      defaultCommandPreset,
      ...(defaultCommandPermissions && Object.keys(defaultCommandPermissions).length
        ? { defaultCommandPermissions }
        : {}),
      staffCommands: raw.staffCommands !== false,
      defaultIgnorePrivacy,
      chats,
    },
    commands: {
      ...(readOnlyNotice ? { readOnlyNotice } : {}),
      ...(aliases && Object.keys(aliases).length ? { aliases } : {}),
      defaultTemplates,
      ...(defaultButtons ? { defaultButtons } : {}),
      ...(Object.keys(chatOverrides).length ? { chatOverrides } : {}),
    },
    broadcasts: {
      idleReminderMinutes,
      profiles,
    },
  };
}

/* ----------------------------- Runtime Resolvers ----------------------------- */

export type ResolvedBotV2ChatPolicy = {
  allowed: boolean;
  role: BotChatRole;
  commandPreset: BotCommandPreset;
  playerCommands: "all" | "readonly";
  commandAccess: Record<BotCommandId, BotCommandAccess>;
  disabledCommands: ReadonlySet<BotCommandId>;
  staffOnlyCommands: ReadonlySet<BotCommandId>;
  ignorePrivacy: boolean;
  entryPricing: BotEntryPricingRef;
  templates: Record<string, string>;
  buttons: Record<string, BotSceneButtonConfig>;
};

export function resolveBotV2ChatPolicy(
  config: BotConfigV2,
  channel: string | undefined,
  provider?: string,
): ResolvedBotV2ChatPolicy {
  const normalized = channel ? normalizeBotReplyChannel(channel, provider) : null;
  const binding = normalized ? config.access.chats[normalized] : undefined;
  const role: BotChatRole =
    binding?.role && binding.role !== "inherit" ? binding.role : config.access.defaultRole;
  const commandPreset: BotCommandPreset =
    binding?.commandPreset && binding.commandPreset !== "inherit"
      ? binding.commandPreset
      : config.access.defaultCommandPreset;

  const commandAccess = {} as Record<BotCommandId, BotCommandAccess>;
  const disabledSet = new Set<BotCommandId>();
  const staffOnlySet = new Set<BotCommandId>();
  for (const entry of BOT_COMMAND_CATALOG) {
    const base = baseCommandAccessForPreset(entry.id, commandPreset);
    const afterDefault = config.access.defaultCommandPermissions?.[entry.id] ?? base;
    const effective = clampCommandAccess(
      entry.id,
      binding?.commandPermissions?.[entry.id] ?? afterDefault,
    );
    commandAccess[entry.id] = effective;
    if (effective === "disabled") disabledSet.add(entry.id);
    else if (effective === "staff") staffOnlySet.add(entry.id);
  }

  const ignorePrivacy =
    binding?.ignorePrivacy !== undefined ? binding.ignorePrivacy : config.access.defaultIgnorePrivacy;
  const entryPricing = binding?.entryPricingOverride ?? config.entryPricing;
  const override = normalized ? config.commands.chatOverrides?.[normalized] : undefined;

  return {
    allowed: role !== "disabled",
    role,
    commandPreset,
    playerCommands: commandPreset,
    commandAccess,
    disabledCommands: disabledSet,
    staffOnlyCommands: staffOnlySet,
    ignorePrivacy,
    entryPricing,
    templates: {
      ...config.commands.defaultTemplates,
      ...(override?.templates ?? {}),
    },
    buttons: {
      ...(config.commands.defaultButtons ?? {}),
      ...(override?.buttons ?? {}),
    },
  };
}

export function botV2UsesMarkdownDefaults(config: BotConfigV2): boolean {
  return config.connection.adapter === "qq_official" && config.connection.qqOfficial?.richMessages !== false;
}

export function listBotV2ProfileSubscribers(config: BotConfigV2, profileId: string): string[] {
  const channels: string[] = [];
  for (const [channel, binding] of Object.entries(config.access.chats)) {
    if (binding.broadcastProfileIds?.includes(profileId)) {
      channels.push(channel);
    }
  }
  return channels;
}

export type ResolvedBotV2AnnouncementDelivery = {
  profileId: string;
  to: string[];
  templates: Readonly<Record<string, string>>;
  buttons?: BotSceneButtonConfig;
  ignorePrivacyMode: boolean;
};

function profileHearsEvent(
  profile: BotBroadcastProfile,
  event: { key: string; via?: string | null },
): boolean {
  if (!profile.enabled) return false;
  const rule = profile.events[event.key];
  if (!rule?.on) return false;
  return !rule.sources.length || (Boolean(event.via) && rule.sources.includes(event.via!));
}

/**
 * Resolve proactive announcement deliveries by joining enabled `broadcasts.profiles`
 * with `access.chats[channel].broadcastProfileIds`.
 *
 * - Each destination receives at most one delivery per event (first matching profile wins).
 * - Chats with `mode === "disabled"` (commands disabled) STILL receive broadcasts they subscribe to.
 * - Destinations are grouped by `(profile, effectiveIgnorePrivacy)` so privacy-ignoring channels
 *   never leak unmasked names into privacy-respecting channels.
 */
export function resolveBotV2AnnouncementDeliveries(
  config: BotConfigV2,
  event: { key: string; via?: string | null },
): ResolvedBotV2AnnouncementDelivery[] {
  const claimed = new Set<string>();
  const deliveries: ResolvedBotV2AnnouncementDelivery[] = [];

  for (const profile of config.broadcasts.profiles) {
    if (!profileHearsEvent(profile, event)) continue;
    const subscribers = listBotV2ProfileSubscribers(config, profile.id).filter((ch) => !claimed.has(ch));
    if (!subscribers.length) continue;

    const normalTargets: string[] = [];
    const ignorePrivacyTargets: string[] = [];
    for (const ch of subscribers) {
      claimed.add(ch);
      const binding = config.access.chats[ch];
      const ignorePrivacy =
        binding?.ignorePrivacy !== undefined ? binding.ignorePrivacy : config.access.defaultIgnorePrivacy;
      if (ignorePrivacy) ignorePrivacyTargets.push(ch);
      else normalTargets.push(ch);
    }

    const button = profile.buttons?.[event.key];
    if (normalTargets.length) {
      deliveries.push({
        profileId: profile.id,
        to: normalTargets,
        templates: profile.templates,
        ...(button ? { buttons: button } : {}),
        ignorePrivacyMode: false,
      });
    }
    if (ignorePrivacyTargets.length) {
      deliveries.push({
        profileId: profile.id,
        to: ignorePrivacyTargets,
        templates: profile.templates,
        ...(button ? { buttons: button } : {}),
        ignorePrivacyMode: true,
      });
    }
  }

  return deliveries;
}

export type ResolvedBotV2ScheduledRule = {
  profileId: string;
  profileName: string;
  schedule: AnnouncementSchedule;
  to: string[];
};

export function resolveBotV2ScheduledRules(config: BotConfigV2): ResolvedBotV2ScheduledRule[] {
  const out: ResolvedBotV2ScheduledRule[] = [];
  for (const profile of config.broadcasts.profiles) {
    if (!profile.enabled || !profile.schedules?.length) continue;
    const to = listBotV2ProfileSubscribers(config, profile.id);
    if (!to.length) continue;
    for (const schedule of profile.schedules) {
      if (!schedule.enabled || !schedule.text.trim()) continue;
      out.push({
        profileId: profile.id,
        profileName: profile.name,
        schedule,
        to,
      });
    }
  }
  return out;
}

/**
 * Materialize legacy `AnnouncementGroup[]` view from `BotConfigV2` so released
 * Koishi plugins reading `GET /integration/bot` continue working seamlessly.
 */
export function materializeBotV2AnnounceGroups(config: BotConfigV2): AnnouncementGroup[] {
  const out: AnnouncementGroup[] = [];
  for (const profile of config.broadcasts.profiles) {
    if (!profile.enabled) continue;
    const to = listBotV2ProfileSubscribers(config, profile.id);
    if (!to.length) continue;
    const normalTargets = to.filter((ch) => {
      const b = config.access.chats[ch];
      return !(b?.ignorePrivacy !== undefined ? b.ignorePrivacy : config.access.defaultIgnorePrivacy);
    });
    const ignoreTargets = to.filter((ch) => {
      const b = config.access.chats[ch];
      return b?.ignorePrivacy !== undefined ? b.ignorePrivacy : config.access.defaultIgnorePrivacy;
    });
    if (normalTargets.length) {
      out.push({
        id: profile.id,
        name: profile.name,
        to: normalTargets,
        events: profile.events,
        templates: profile.templates,
        ...(profile.buttons ? { buttons: profile.buttons } : {}),
        ...(profile.schedules ? { schedules: profile.schedules } : {}),
        ignorePrivacyMode: false,
      });
    }
    if (ignoreTargets.length) {
      out.push({
        id: normalTargets.length ? `${profile.id}__privacy` : profile.id,
        name: profile.name,
        to: ignoreTargets,
        events: profile.events,
        templates: profile.templates,
        ...(profile.buttons ? { buttons: profile.buttons } : {}),
        ...(profile.schedules ? { schedules: profile.schedules } : {}),
        ignorePrivacyMode: true,
      });
    }
  }
  return out;
}

/** Build the backwards-compatible `settings` payload returned by `GET /integration/bot`. */
export function buildBotV2RuntimeSettingsView(config: BotConfigV2) {
  const defaultPolicy = resolveBotV2ChatPolicy(config, undefined);
  return {
    adapter: config.connection.adapter,
    playerCommands: config.access.defaultCommandPreset,
    staffCommands: config.access.staffCommands,
    powerOffStaffOnly: defaultPolicy.commandAccess.off === "staff",
    ...(config.commands.readOnlyNotice ? { readOnlyNotice: config.commands.readOnlyNotice } : {}),
    doorPasswordOnEntry: config.door.passwordOnEntry,
    idleReminderMinutes: config.broadcasts.idleReminderMinutes,
    ...(config.commands.aliases ? { commandAliases: config.commands.aliases } : {}),
    replyTemplates: config.commands.defaultTemplates,
    ...(config.commands.defaultButtons ? { replyButtons: config.commands.defaultButtons } : {}),
    announceGroups: materializeBotV2AnnounceGroups(config),
    ...(config.connection.qqOfficial ? { qqOfficial: config.connection.qqOfficial } : {}),
  };
}

/** List every chat channel explicitly referenced in `access.chats` or `commands.chatOverrides`. */
export function listBotV2ReferencedChannels(config: BotConfigV2): string[] {
  const channels = new Set<string>();
  for (const ch of Object.keys(config.access.chats)) channels.add(ch);
  for (const ch of Object.keys(config.commands.chatOverrides ?? {})) channels.add(ch);
  return [...channels];
}

/** Collect all QQ group OpenIDs known in this Bot's `access.chats` or `commands.chatOverrides`. */
export function listBotV2QqGroupOpenIds(config: BotConfigV2): string[] {
  const ids = new Set<string>();
  for (const ch of listBotV2ReferencedChannels(config)) {
    if (ch.startsWith("qqbot:") && !ch.startsWith("qqbot:private:")) {
      const openId = ch.slice("qqbot:".length).trim();
      if (openId) ids.add(openId);
    }
  }
  return [...ids];
}

/* ----------------------------- Portable Transfer ----------------------------- */

export const BOT_CONFIG_EXPORT_V2_FORMAT = "prism.bot.config.v2";

export type BotConfigTransferV2 = {
  format: typeof BOT_CONFIG_EXPORT_V2_FORMAT;
  exportedAt: string;
  botName?: string;
  config: Omit<BotConfigV2, "connection"> & {
    connection: {
      adapter: BotAdapterId;
      qqOfficial?: Omit<BotQqOfficialConnectionV2, "appId">;
    };
  };
};

/**
 * Export a portable BotConfigV2 JSON document.
 * Credentials (`tokenId`, `secret_json`, `qqOfficial.appId`) are NEVER exported.
 * By default `includeChatBindings` is false so importing across QQ AppIDs or migrating
 * OneBot -> QQ Official brings 100% of Broadcast Profiles, Commands, and Defaults with zero dead IDs.
 */
export function exportBotV2Config(
  config: BotConfigV2,
  options?: { botName?: string; includeChatBindings?: boolean; exportedAt?: Date },
): BotConfigTransferV2 {
  const includeChats = Boolean(options?.includeChatBindings);
  const qqStyle = config.connection.qqOfficial
    ? (() => {
        const { appId: _stripAppId, sandbox: _stripSandbox, ...rest } = config.connection.qqOfficial;
        return rest;
      })()
    : undefined;

  return {
    format: BOT_CONFIG_EXPORT_V2_FORMAT,
    exportedAt: (options?.exportedAt ?? new Date()).toISOString(),
    ...(options?.botName?.trim() ? { botName: options.botName.trim() } : {}),
    config: {
      version: 2,
      entryPricing: config.entryPricing,
      door: config.door,
      connection: {
        adapter: config.connection.adapter,
        ...(qqStyle && Object.keys(qqStyle).length ? { qqOfficial: qqStyle } : {}),
      },
      access: {
        defaultRole: config.access.defaultRole,
        defaultCommandPreset: config.access.defaultCommandPreset,
        ...(config.access.defaultCommandPermissions
          ? { defaultCommandPermissions: config.access.defaultCommandPermissions }
          : {}),
        staffCommands: config.access.staffCommands,
        defaultIgnorePrivacy: config.access.defaultIgnorePrivacy,
        chats: includeChats ? config.access.chats : {},
      },
      commands: {
        ...(config.commands.readOnlyNotice ? { readOnlyNotice: config.commands.readOnlyNotice } : {}),
        ...(config.commands.aliases ? { aliases: config.commands.aliases } : {}),
        defaultTemplates: config.commands.defaultTemplates,
        ...(config.commands.defaultButtons ? { defaultButtons: config.commands.defaultButtons } : {}),
        ...(includeChats && config.commands.chatOverrides ? { chatOverrides: config.commands.chatOverrides } : {}),
      },
      broadcasts: config.broadcasts,
    },
  };
}

/**
 * Parse an imported Bot config (supports both `prism.bot.config.v2` and legacy `prism.bot.config.v1`
 * or raw config objects) and merge it onto `existing` while ALWAYS preserving the target Bot's
 * live connection credentials (`adapter`, `qqOfficial.appId`, `qqOfficial.sandbox`).
 */
export type BotV2ConfigImportWarning = {
  code: string;
  message: string;
};

const VALID_V2_REPLY_BUTTON_SCENES = new Set(
  botReplyTemplates.filter((item) => !item.isSubTemplate && !item.key.startsWith("announce.")).map((item) => item.key),
);

function validateReplyTemplatesMap(templates: Readonly<Record<string, string>>, label: string): string | null {
  for (const [key, value] of Object.entries(templates)) {
    if (key.startsWith("announce.")) return "播报文案只能在播报组里设置";
    if (!value.trim()) continue;
    const err = botReplyTemplateError(key, value);
    if (err) return `${label}「${key}」无效：${err}`;
  }
  return null;
}

function validateReplyButtonsMap(
  buttons: Readonly<Record<string, BotSceneButtonConfig>> | undefined,
  label: string,
): string | null {
  if (!buttons) return null;
  for (const [key, cfg] of Object.entries(buttons)) {
    if (!VALID_V2_REPLY_BUTTON_SCENES.has(key)) {
      return `${label}包含未知的命令场景「${key}」`;
    }
    const err = botSceneButtonConfigError(cfg);
    if (err) return `${label}「${key}」无效：${err}`;
  }
  return null;
}

const TIME_HH_MM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_YYYY_MM_DD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidIsoDate(value: string): boolean {
  const m = DATE_YYYY_MM_DD_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function validateScheduleRule(rawRule: Record<string, unknown>, profileLabel: string): string | null {
  const time = typeof rawRule.time === "string" ? rawRule.time.trim() : "";
  if (!TIME_HH_MM_RE.test(time)) {
    return `${profileLabel}的定时播报发送时间格式无效（需为 HH:MM）`;
  }
  const seenTimes = new Set<string>([time]);
  if (rawRule.additionalTimes !== undefined) {
    if (!Array.isArray(rawRule.additionalTimes)) {
      return `${profileLabel}的定时播报附加时间列表格式无效`;
    }
    if (rawRule.additionalTimes.length > 50) {
      return `${profileLabel}单条定时播报最多 50 个附加时间`;
    }
    for (const extra of rawRule.additionalTimes) {
      const cleaned = typeof extra === "string" ? extra.trim() : "";
      if (!TIME_HH_MM_RE.test(cleaned)) {
        return `${profileLabel}的定时播报附加时间「${String(extra ?? "")}」格式无效（需为 HH:MM）`;
      }
      if (seenTimes.has(cleaned)) {
        return `${profileLabel}的定时播报发送时间「${cleaned}」重复`;
      }
      seenTimes.add(cleaned);
    }
  }
  const date = typeof rawRule.date === "string" ? rawRule.date.trim() : "";
  if (date && !isValidIsoDate(date)) {
    return `${profileLabel}的定时播报日期「${date}」无效（需为 YYYY-MM-DD）`;
  }
  const hasWeekdays = Array.isArray(rawRule.weekdays) && rawRule.weekdays.length > 0;
  if (rawRule.weekdays !== undefined) {
    if (!Array.isArray(rawRule.weekdays) || rawRule.weekdays.some((d) => typeof d !== "number" || !Number.isInteger(d) || d < 0 || d > 6)) {
      return `${profileLabel}的定时播报星期配置无效`;
    }
  }
  if (date && hasWeekdays) {
    return `${profileLabel}的单次日期与每周重复不能同时设置`;
  }
  const text = typeof rawRule.text === "string" ? rawRule.text.trim() : "";
  if (!text) {
    return `${profileLabel}的定时播报内容不能为空`;
  }
  if (text.length > 1000) {
    return `${profileLabel}的定时播报内容最多 1000 个字符`;
  }
  return null;
}

function validateSchedulesList(rawSchedules: unknown, profileLabel: string): string | null {
  if (rawSchedules === undefined) return null;
  if (!Array.isArray(rawSchedules)) {
    return `${profileLabel}的定时播报配置格式无效`;
  }
  if (rawSchedules.length > 30) {
    return `${profileLabel}最多只能配置 30 条定时播报`;
  }
  const ids = new Set<string>();
  for (const item of rawSchedules) {
    if (!isRecord(item)) {
      return `${profileLabel}包含无效的定时播报条目`;
    }
    if (typeof item.id === "string" && item.id.trim()) {
      const id = item.id.trim();
      if (ids.has(id)) {
        return `${profileLabel}存在重复的定时播报 ID「${id}」`;
      }
      ids.add(id);
    }
    const err = validateScheduleRule(item, profileLabel);
    if (err) return err;
  }
  return null;
}

/** Strict write-time validation for templates, event keys, sources, schedules, aliases, and custom buttons on `BotConfigV2`. */
export function validateBotConfigV2Input(config: BotConfigV2, rawInput?: unknown): string | null {
  if ((config.commands.readOnlyNotice?.length ?? 0) > 300) {
    return "只读拒绝提示最多 300 个字符";
  }
  if ((config.connection.qqOfficial?.appId.length ?? 0) > 64) {
    return "QQ Bot AppID 最多 64 个字符";
  }
  if (config.commands.aliases) {
    const entries = Object.entries(config.commands.aliases);
    if (entries.length > 30) {
      return "命令别名配置最多 30 项";
    }
    for (const [cmdId, rule] of entries) {
      if (rule.label && rule.label.length > 24) {
        return `命令「${cmdId}」主名称最多 24 个字符`;
      }
      if (rule.aliases && rule.aliases.length > 10) {
        return `命令「${cmdId}」附加别名最多 10 个`;
      }
      if (rule.aliases?.some((a) => a.length > 24)) {
        return `命令「${cmdId}」附加别名每项最多 24 个字符`;
      }
    }
  }

  if (isRecord(rawInput)) {
    const rawProfiles = isRecord(rawInput.broadcasts) && Array.isArray(rawInput.broadcasts.profiles)
      ? rawInput.broadcasts.profiles
      : Array.isArray(rawInput.announceGroups)
        ? rawInput.announceGroups
        : [];
    for (const rawProfile of rawProfiles) {
      if (!isRecord(rawProfile)) continue;
      const profileName = typeof rawProfile.name === "string" && rawProfile.name.trim() ? rawProfile.name.trim() : "未命名方案";
      const profileLabel = `播报组「${profileName}」`;
      if (isRecord(rawProfile.events)) {
        for (const eventKey of Object.keys(rawProfile.events)) {
          if (!isAnnouncementKey(eventKey)) {
            return `${profileLabel}包含未知的播报事件「${eventKey}」`;
          }
        }
      }
      if (isRecord(rawProfile.templates)) {
        for (const [key, value] of Object.entries(rawProfile.templates)) {
          if (typeof value !== "string" || !value.trim()) continue;
          if (!key.startsWith("announce.")) return "播报组只能保存播报文案";
          const err = botReplyTemplateError(key, value);
          if (err) return `${profileLabel}模板「${key}」无效：${err}`;
        }
      }
      const rawSchedErr = validateSchedulesList(rawProfile.schedules, profileLabel);
      if (rawSchedErr) return rawSchedErr;
    }
  }

  const defaultTplErr = validateReplyTemplatesMap(config.commands.defaultTemplates, "默认命令模板");
  if (defaultTplErr) return defaultTplErr;
  const defaultBtnErr = validateReplyButtonsMap(config.commands.defaultButtons, "默认命令按钮");
  if (defaultBtnErr) return defaultBtnErr;

  for (const [channel, override] of Object.entries(config.commands.chatOverrides ?? {})) {
    const overrideTplErr = validateReplyTemplatesMap(override.templates ?? {}, `群聊规则（${channel}）模板`);
    if (overrideTplErr) return overrideTplErr;
    const overrideBtnErr = validateReplyButtonsMap(override.buttons, `群聊规则（${channel}）按钮`);
    if (overrideBtnErr) return overrideBtnErr;
  }

  for (const profile of config.broadcasts.profiles) {
    const profileLabel = `播报组「${profile.name}」`;
    for (const [eventKey, rule] of Object.entries(profile.events)) {
      if (!isAnnouncementKey(eventKey)) {
        return `${profileLabel}包含未知的播报事件「${eventKey}」`;
      }
      for (const src of rule.sources) {
        if (!isShopAnnouncementSource(src)) {
          return `${profileLabel}包含未知的事件来源「${src}」`;
        }
      }
    }
    for (const [key, value] of Object.entries(profile.templates)) {
      if (!key.startsWith("announce.")) {
        return "播报组只能保存播报文案";
      }
      if (!value.trim()) continue;
      const err = botReplyTemplateError(key, value);
      if (err) return `${profileLabel}模板「${key}」无效：${err}`;
    }
    for (const [eventKey, cfg] of Object.entries(profile.buttons ?? {})) {
      if (!isAnnouncementKey(eventKey)) {
        return `${profileLabel}按钮包含未知的播报事件「${eventKey}」`;
      }
      const err = botSceneButtonConfigError(cfg);
      if (err) return `${profileLabel}按钮「${eventKey}」无效：${err}`;
    }
    const schedErr = validateSchedulesList(profile.schedules, profileLabel);
    if (schedErr) return schedErr;
  }

  return null;
}

const ALLOWED_BOT_IMPORT_FORMATS = new Set([
  BOT_CONFIG_EXPORT_V2_FORMAT,
  "prism.bot.config.v1",
  "prism-bot-config",
]);

const RECOGNIZED_BOT_CONFIG_KEYS = new Set([
  "version",
  "connection",
  "access",
  "commands",
  "broadcasts",
  "entryPricing",
  "door",
  "rules",
  "profiles",
  "replyGroups",
  "replyTemplates",
  "replyButtons",
  "aliases",
  "commandAliases",
  "presets",
  "commandAccess",
  "announceGroups",
  "adapter",
  "qqOfficial",
  "playerCommands",
  "chatRules",
  "readOnlyNotice",
  "staffCommands",
  "powerOffStaffOnly",
  "idleReminderMinutes",
  "doorPasswordOnEntry",
  "doorResourceId",
]);

const CREDENTIAL_FIELD_NAMES = new Set([
  "secret",
  "token",
  "tokenId",
  "apiToken",
  "integrationToken",
  "appSecret",
  "webhookSecret",
  "botToken",
  "qqOfficialSecret",
]);

const SKIP_CREDENTIAL_SCAN_KEYS = new Set(["defaultTemplates", "templates", "aliases"]);

function hasImportedCredentials(value: unknown, depth = 0): boolean {
  if (depth > 8 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasImportedCredentials(item, depth + 1));
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SKIP_CREDENTIAL_SCAN_KEYS.has(key)) continue;
    if (CREDENTIAL_FIELD_NAMES.has(key) || key === "appId") {
      if (typeof val === "string" ? val.trim().length > 0 : val !== null && val !== undefined) {
        return true;
      }
    }
    if (hasImportedCredentials(val, depth + 1)) return true;
  }
  return false;
}

export function mergeImportedBotV2Config(
  existing: BotConfigV2,
  payload: unknown,
  options?: { preserveChatBindings?: boolean },
): {
  config: BotConfigV2;
  summary: { profiles: number; aliases: number; templates: number; chats: number };
  warnings: BotV2ConfigImportWarning[];
} {
  if (!isRecord(payload)) {
    throw new Error("导入内容必须是 JSON 对象");
  }
  let rawConfig: unknown = payload;
  if ("format" in payload && payload.format !== undefined) {
    if (typeof payload.format !== "string" || !ALLOWED_BOT_IMPORT_FORMATS.has(payload.format)) {
      throw new Error("不支持的导入格式，请使用从店铺导出的 Bot 配置文件");
    }
    if (isRecord(payload.config)) {
      rawConfig = payload.config;
    } else if (isRecord(payload.settings)) {
      rawConfig = payload.settings;
    } else {
      throw new Error("导入文件缺少 config 配置对象");
    }
  } else if (isRecord(payload.config)) {
    rawConfig = payload.config;
  } else if (isRecord(payload.settings)) {
    rawConfig = payload.settings;
  }

  if (
    !isRecord(rawConfig) ||
    (rawConfig.version !== 2 && !Object.keys(rawConfig).some((k) => RECOGNIZED_BOT_CONFIG_KEYS.has(k)))
  ) {
    throw new Error("导入内容不是有效的 Bot 配置文件");
  }

  const warnings: BotV2ConfigImportWarning[] = [];
  if (hasImportedCredentials(payload)) {
    warnings.push({
      code: "credentials_ignored",
      message: "导入文件中的密钥和凭证已自动忽略，保留目标 Bot 当前凭证",
    });
  }

  const imported = parseBotConfigV2(rawConfig);
  const preserveChats = options?.preserveChatBindings ?? Object.keys(imported.access.chats).length === 0;
  const nextChats = preserveChats ? existing.access.chats : imported.access.chats;
  const nextChatOverrides = preserveChats ? existing.commands.chatOverrides : imported.commands.chatOverrides;

  // Prune any profile IDs in preserved chats that no longer exist in imported profiles
  const validProfileIds = new Set(imported.broadcasts.profiles.map((p) => p.id));
  const cleanedChats: Record<string, BotChatBindingV2> = {};
  for (const [ch, binding] of Object.entries(nextChats)) {
    const filteredIds = binding.broadcastProfileIds?.filter((id) => validProfileIds.has(id));
    cleanedChats[ch] = {
      ...binding,
      ...(filteredIds?.length ? { broadcastProfileIds: filteredIds } : { broadcastProfileIds: undefined }),
    };
    if (!cleanedChats[ch]!.broadcastProfileIds) delete cleanedChats[ch]!.broadcastProfileIds;
  }

  if (existing.connection.adapter !== "qq_official" && imported.connection.qqOfficial) {
    warnings.push({
      code: "qq_official_skipped",
      message: "目标 Bot 不是 QQ 官方 Bot，已跳过 QQ 官方消息样式配置",
    });
  }

  const mergedQqStyle =
    existing.connection.adapter === "qq_official"
      ? (() => {
          const nextQq: BotQqOfficialConnectionV2 = {
            ...(existing.connection.qqOfficial ?? { appId: "" }),
            ...(imported.connection.qqOfficial ?? {}),
            appId: existing.connection.qqOfficial?.appId ?? "",
          };
          if (existing.connection.qqOfficial?.sandbox !== undefined) {
            nextQq.sandbox = existing.connection.qqOfficial.sandbox;
          } else {
            delete nextQq.sandbox;
          }
          return nextQq;
        })()
      : undefined;

  const merged: BotConfigV2 = {
    version: 2,
    entryPricing: imported.entryPricing,
    door: imported.door,
    connection: {
      adapter: existing.connection.adapter,
      ...(mergedQqStyle ? { qqOfficial: mergedQqStyle } : {}),
    },
    access: {
      defaultRole: imported.access.defaultRole,
      defaultCommandPreset: imported.access.defaultCommandPreset,
      ...(imported.access.defaultCommandPermissions
        ? { defaultCommandPermissions: imported.access.defaultCommandPermissions }
        : {}),
      staffCommands: imported.access.staffCommands,
      defaultIgnorePrivacy: imported.access.defaultIgnorePrivacy,
      chats: cleanedChats,
    },
    commands: {
      ...(imported.commands.readOnlyNotice ? { readOnlyNotice: imported.commands.readOnlyNotice } : {}),
      ...(imported.commands.aliases ? { aliases: imported.commands.aliases } : {}),
      defaultTemplates: imported.commands.defaultTemplates,
      ...(imported.commands.defaultButtons ? { defaultButtons: imported.commands.defaultButtons } : {}),
      ...(nextChatOverrides && Object.keys(nextChatOverrides).length ? { chatOverrides: nextChatOverrides } : {}),
    },
    broadcasts: imported.broadcasts,
  };

  return {
    config: merged,
    summary: {
      profiles: merged.broadcasts.profiles.length,
      aliases: Object.keys(merged.commands.aliases ?? {}).length,
      templates: Object.keys(merged.commands.defaultTemplates).length,
      chats: Object.keys(merged.access.chats).length,
    },
    warnings,
  };
}
