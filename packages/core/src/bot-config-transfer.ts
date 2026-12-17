import {
  botSceneButtonConfigError,
  type BotButtonActionType,
  type BotButtonPermission,
  type BotButtonStyle,
  type BotCustomButton,
  type BotSceneButtonConfig,
  type BotSceneButtonMode,
} from "./bot-adapter-capabilities.js";
import {
  isShopAnnouncementSource,
  type AnnouncementGroup,
  type AnnouncementSchedule,
} from "./bot-announcements";
import {
  MAX_BOT_CHAT_RULES,
  normalizeBotChatRuleChannel,
  type BotChatAnnouncementConfig,
  type BotChatRule,
} from "./bot-chat-rules.js";
import {
  isBotCommandId,
  isBotQuickActionId,
  type BotCommandAliasMap,
  type BotCommandId,
  type BotQuickActionId,
} from "./bot-command-catalog.js";
import {
  botReplyTemplateError,
  botReplyTemplates,
  type BotReplyGroup,
  type BotReplyGroupRole,
} from "./bot-reply-template.js";
import { isAnnouncementKey } from "./shop-events";

export const BOT_CONFIG_EXPORT_FORMAT = "prism-bot-config" as const;
export const BOT_CONFIG_EXPORT_VERSION = 1 as const;
export const DEFAULT_BOT_READ_ONLY_NOTICE =
  "请扫描店内二维码或碰 NFC，在网页或 App Clip 里入场、结账和操作设备。";

/** Non-credential QQ Official Bot settings (excludes `appId` and `appSecret`). */
export type BotExportedQqOfficialSettings = {
  sandbox: boolean;
  richMessages: boolean;
  welcomeEnabled: boolean;
  nameDisplayMode: "group_card" | "nickname";
  quickActions?: BotQuickActionId[];
  broadcastQuickActions: boolean;
  knownGroups: Array<{
    groupOpenId: string;
    name?: string;
    showAdminCommands: boolean;
  }>;
};

/** Non-credential Bot settings that can be safely exported and imported. */
export type BotExportedSettings = {
  playerCommands: "all" | "readonly";
  readOnlyNotice: string;
  staffCommands: boolean;
  powerOffStaffOnly: boolean;
  doorResourceId: string | null;
  doorPasswordOnEntry: boolean;
  idleReminderMinutes: number;
  replyTemplates: Record<string, string>;
  replyButtons?: Record<string, BotSceneButtonConfig>;
  replyGroups: BotReplyGroup[];
  chatRules?: BotChatRule[];
  commandAliases: BotCommandAliasMap;
  announceGroups: AnnouncementGroup[];
  qqOfficial?: BotExportedQqOfficialSettings;
};

/** Versioned JSON envelope for exporting and importing a Bot's configuration without credentials. */
export type BotConfigExportFile = {
  format: typeof BOT_CONFIG_EXPORT_FORMAT;
  version: typeof BOT_CONFIG_EXPORT_VERSION;
  exportedAt: string;
  settings: BotExportedSettings;
};

export type BotConfigImportWarning =
  | { code: "door_not_found"; doorResourceId: string; message: string }
  | { code: "credentials_ignored"; fields: string[]; message: string }
  | { code: "qq_official_skipped"; message: string };

export type BotConfigImportResult =
  | { ok: true; settings: BotExportedSettings; warnings: BotConfigImportWarning[] }
  | { ok: false; error: string };

const CREDENTIAL_FIELD_NAMES = new Set([
  "tokenId",
  "token",
  "botToken",
  "integrationToken",
  "apiToken",
  "accessToken",
  "refreshToken",
  "secret",
  "secrets",
  "credential",
  "credentials",
  "credentialHash",
  "password",
  "tokenHash",
  "appId",
  "appSecret",
  "clientSecret",
  "qqAppSecret",
  "qqOfficialSecret",
]);

const ANNOUNCEMENT_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m! - 1 && date.getUTCDate() === d;
}

function cloneTemplates(templates?: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!templates) return out;
  for (const [key, value] of Object.entries(templates)) {
    out[key] = value;
  }
  return out;
}

function cloneSchedule(rule: AnnouncementSchedule): AnnouncementSchedule {
  return {
    id: rule.id,
    enabled: rule.enabled,
    time: rule.time,
    ...(rule.additionalTimes ? { additionalTimes: [...rule.additionalTimes] } : {}),
    text: rule.text,
    ...(rule.date !== undefined ? { date: rule.date } : {}),
    ...(rule.weekdays !== undefined ? { weekdays: [...rule.weekdays] } : {}),
  };
}

function cloneSceneButtons(
  buttons?: Readonly<Record<string, BotSceneButtonConfig>>,
): Record<string, BotSceneButtonConfig> | undefined {
  if (!buttons || Object.keys(buttons).length === 0) return undefined;
  const out: Record<string, BotSceneButtonConfig> = {};
  for (const [key, cfg] of Object.entries(buttons)) {
    out[key] = {
      mode: cfg.mode,
      ...(cfg.buttons
        ? {
            buttons: cfg.buttons.map((b) => ({
              id: b.id,
              label: b.label,
              ...(b.visitedLabel !== undefined ? { visitedLabel: b.visitedLabel } : {}),
              actionType: b.actionType,
              data: b.data,
              ...(b.style !== undefined ? { style: b.style } : {}),
              ...(b.permission !== undefined ? { permission: b.permission } : {}),
              ...(b.confirm ? { confirm: { ...b.confirm } } : {}),
              ...(b.row !== undefined ? { row: b.row } : {}),
            })),
          }
        : {}),
    };
  }
  return out;
}

function cloneReplyGroup(group: BotReplyGroup): BotReplyGroup {
  const buttons = cloneSceneButtons(group.buttons);
  return {
    id: group.id,
    name: group.name,
    ...(group.role !== undefined ? { role: group.role } : {}),
    to: [...group.to],
    templates: cloneTemplates(group.templates),
    ...(buttons ? { buttons } : {}),
    ...(group.ignorePrivacyMode !== undefined ? { ignorePrivacyMode: group.ignorePrivacyMode } : {}),
  };
}

function cloneChatAnnouncement(cfg?: BotChatAnnouncementConfig): BotChatAnnouncementConfig | undefined {
  if (!cfg) return undefined;
  const events: Record<string, { on: boolean; sources: string[] }> = {};
  for (const [key, rule] of Object.entries(cfg.events ?? {})) {
    events[key] = { on: !!rule.on, sources: [...(rule.sources ?? [])] };
  }
  const buttons = cloneSceneButtons(cfg.buttons);
  return {
    events,
    templates: cloneTemplates(cfg.templates),
    ...(buttons ? { buttons } : {}),
    ...(cfg.schedules ? { schedules: cfg.schedules.map(cloneSchedule) } : {}),
  };
}

function cloneChatRule(rule: BotChatRule): BotChatRule {
  const buttons = cloneSceneButtons(rule.replyButtons);
  const templates = cloneTemplates(rule.replyTemplates);
  const announcements = cloneChatAnnouncement(rule.announcements);
  return {
    channel: normalizeBotChatRuleChannel(rule.channel) || rule.channel.trim(),
    role: rule.role ?? "player",
    ...(rule.commandMode !== undefined ? { commandMode: rule.commandMode } : {}),
    ...(rule.disabledCommands?.length ? { disabledCommands: [...new Set(rule.disabledCommands)] } : {}),
    ...(rule.ignorePrivacyMode !== undefined ? { ignorePrivacyMode: rule.ignorePrivacyMode } : {}),
    ...(Object.keys(templates).length > 0 ? { replyTemplates: templates } : {}),
    ...(buttons ? { replyButtons: buttons } : {}),
    ...(announcements ? { announcements } : {}),
  };
}

function cloneCommandAliases(aliases?: BotCommandAliasMap): BotCommandAliasMap {
  const out: BotCommandAliasMap = {};
  if (!aliases) return out;
  for (const [key, rule] of Object.entries(aliases)) {
    if (!isBotCommandId(key) || !rule) continue;
    out[key] = {
      ...(rule.label !== undefined ? { label: rule.label } : {}),
      ...(rule.aliases !== undefined ? { aliases: [...rule.aliases] } : {}),
    };
  }
  return out;
}

function cloneAnnounceGroup(group: AnnouncementGroup): AnnouncementGroup {
  const events: Record<string, { on: boolean; sources: string[] }> = {};
  for (const [key, rule] of Object.entries(group.events ?? {})) {
    events[key] = { on: !!rule.on, sources: [...(rule.sources ?? [])] };
  }
  const buttons = cloneSceneButtons(group.buttons);
  return {
    id: group.id,
    name: group.name,
    to: [...group.to],
    events,
    templates: cloneTemplates(group.templates),
    ...(buttons ? { buttons } : {}),
    ...(group.ignorePrivacyMode !== undefined ? { ignorePrivacyMode: group.ignorePrivacyMode } : {}),
    ...(group.schedules ? { schedules: group.schedules.map(cloneSchedule) } : {}),
  };
}

function cloneQqOfficial(raw: unknown): BotExportedQqOfficialSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const knownGroups = Array.isArray(raw.knownGroups)
    ? raw.knownGroups
        .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.groupOpenId === "string" && item.groupOpenId.trim().length > 0)
        .map((item) => ({
          groupOpenId: (item.groupOpenId as string).trim(),
          ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
          showAdminCommands: Boolean(item.showAdminCommands),
        }))
    : [];
  const quickActions = Array.isArray(raw.quickActions)
    ? raw.quickActions.filter((id): id is BotQuickActionId => typeof id === "string" && isBotQuickActionId(id))
    : undefined;
  return {
    sandbox: Boolean(raw.sandbox),
    richMessages: raw.richMessages === undefined ? true : Boolean(raw.richMessages),
    welcomeEnabled: raw.welcomeEnabled === undefined ? true : Boolean(raw.welcomeEnabled),
    nameDisplayMode: raw.nameDisplayMode === "nickname" ? "nickname" : "group_card",
    ...(quickActions !== undefined ? { quickActions: [...quickActions] } : {}),
    broadcastQuickActions: raw.broadcastQuickActions === undefined ? true : Boolean(raw.broadcastQuickActions),
    knownGroups,
  };
}

/**
 * Builds a portable, credential-free JSON export payload from a Bot's settings.
 * Any credential fields (e.g. `tokenId`, `botToken`, `integrationToken`, `qqOfficial.appId`, `appSecret`) are never included.
 */
export function exportBotConfig(
  settings: Partial<Omit<BotExportedSettings, "qqOfficial">> & { qqOfficial?: unknown } & Record<string, unknown>,
  options: { exportedAt?: string } = {},
): BotConfigExportFile {
  const qqOfficial = cloneQqOfficial(settings.qqOfficial);
  const replyButtons = cloneSceneButtons(settings.replyButtons);
  const chatRules = Array.isArray(settings.chatRules) ? settings.chatRules.map(cloneChatRule) : undefined;
  return {
    format: BOT_CONFIG_EXPORT_FORMAT,
    version: BOT_CONFIG_EXPORT_VERSION,
    exportedAt: options.exportedAt ?? new Date().toISOString(),
    settings: {
      playerCommands: settings.playerCommands === "readonly" ? "readonly" : "all",
      readOnlyNotice:
        typeof settings.readOnlyNotice === "string"
          ? settings.readOnlyNotice
          : DEFAULT_BOT_READ_ONLY_NOTICE,
      staffCommands: settings.staffCommands ?? true,
      powerOffStaffOnly: settings.powerOffStaffOnly ?? false,
      doorResourceId: typeof settings.doorResourceId === "string" && settings.doorResourceId
        ? settings.doorResourceId
        : null,
      doorPasswordOnEntry: settings.doorPasswordOnEntry ?? false,
      idleReminderMinutes:
        typeof settings.idleReminderMinutes === "number" && Number.isInteger(settings.idleReminderMinutes)
          ? settings.idleReminderMinutes
          : 5,
      replyTemplates: cloneTemplates(settings.replyTemplates),
      ...(replyButtons ? { replyButtons } : {}),
      replyGroups: (settings.replyGroups ?? []).map(cloneReplyGroup),
      ...(chatRules !== undefined ? { chatRules } : {}),
      commandAliases: cloneCommandAliases(settings.commandAliases),
      announceGroups: (settings.announceGroups ?? []).map(cloneAnnounceGroup),
      ...(qqOfficial ? { qqOfficial } : {}),
    },
  };
}

const VALID_REPLY_BUTTON_SCENES = new Set(
  botReplyTemplates.filter((item) => !item.isSubTemplate).map((item) => item.key),
);

function parseSceneButtons(
  raw: unknown,
  mode: "reply" | "announce",
  label: string,
): { ok: true; value: Record<string, BotSceneButtonConfig> | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isRecord(raw)) return { ok: false, error: `${label}格式无效` };
  const keys = Object.keys(raw);
  if (keys.length > 100) return { ok: false, error: `${label}最多配置 100 条规则` };
  if (keys.length === 0) return { ok: true, value: undefined };
  const out: Record<string, BotSceneButtonConfig> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (mode === "reply" && !VALID_REPLY_BUTTON_SCENES.has(key)) {
      return { ok: false, error: `${label}包含未知的命令场景「${key}」` };
    }
    if (mode === "announce" && !isAnnouncementKey(key)) {
      return { ok: false, error: `${label}包含未知的播报事件「${key}」` };
    }
    if (!isRecord(entry) || typeof entry.mode !== "string") {
      return { ok: false, error: `${label}「${key}」格式无效` };
    }
    let buttons: BotCustomButton[] | undefined;
    if (entry.buttons !== undefined) {
      if (!Array.isArray(entry.buttons)) {
        return { ok: false, error: `${label}「${key}」按钮列表格式无效` };
      }
      buttons = [];
      for (const b of entry.buttons) {
        if (!isRecord(b) || typeof b.id !== "string" || typeof b.label !== "string" || typeof b.actionType !== "string" || typeof b.data !== "string") {
          return { ok: false, error: `${label}「${key}」包含无效的按钮定义` };
        }
        let confirm: BotCustomButton["confirm"];
        if (b.confirm !== undefined) {
          if (!isRecord(b.confirm) || typeof b.confirm.content !== "string") {
            return { ok: false, error: `${label}「${key}」二次确认弹窗格式无效` };
          }
          confirm = {
            content: b.confirm.content.trim(),
            ...(typeof b.confirm.confirmText === "string" && b.confirm.confirmText.trim() ? { confirmText: b.confirm.confirmText.trim() } : {}),
            ...(typeof b.confirm.cancelText === "string" && b.confirm.cancelText.trim() ? { cancelText: b.confirm.cancelText.trim() } : {}),
          };
        }
        buttons.push({
          id: b.id.trim(),
          label: b.label.trim(),
          ...(typeof b.visitedLabel === "string" && b.visitedLabel.trim() ? { visitedLabel: b.visitedLabel.trim() } : {}),
          actionType: b.actionType as BotButtonActionType,
          data: b.data.trim(),
          ...(typeof b.style === "string" ? { style: b.style as BotButtonStyle } : {}),
          ...(typeof b.permission === "string" ? { permission: b.permission as BotButtonPermission } : {}),
          ...(confirm && b.actionType === "callback" ? { confirm } : {}),
          ...(typeof b.row === "number" ? { row: b.row } : {}),
        });
      }
    }
    const cfg: BotSceneButtonConfig = {
      mode: entry.mode as BotSceneButtonMode,
      ...(buttons !== undefined ? { buttons } : {}),
    };
    const err = botSceneButtonConfigError(cfg);
    if (err) return { ok: false, error: `${label}「${key}」无效：${err}` };
    out[key] = cfg;
  }
  return { ok: true, value: out };
}

function parseTemplates(
  raw: unknown,
  mode: "reply" | "announce",
  label: string,
): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: {} };
  if (!isRecord(raw)) return { ok: false, error: `${label}格式无效` };
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") return { ok: false, error: `${label}中的「${key}」必须是文本` };
    if (mode === "reply" && key.startsWith("announce.")) {
      return { ok: false, error: "播报文案只能在播报组里设置" };
    }
    if (mode === "announce" && !key.startsWith("announce.")) {
      return { ok: false, error: "播报组只能保存播报文案" };
    }
    const err = botReplyTemplateError(key, value);
    if (err) return { ok: false, error: `${label}「${key}」无效：${err}` };
    out[key] = value;
  }
  return { ok: true, value: out };
}

function parseDestinations(raw: unknown, label: string): { ok: true; value: string[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, error: `${label}的目标列表格式无效` };
  if (raw.length > 20) return { ok: false, error: `${label}最多设置 20 个目标` };
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false, error: `${label}的目标必须是文本` };
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 120) {
      return { ok: false, error: `${label}的目标不能为空且不超过 120 字` };
    }
    out.push(trimmed);
  }
  return { ok: true, value: out };
}

function parseSchedules(
  raw: unknown,
  label: string,
): { ok: true; value: AnnouncementSchedule[] | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) return { ok: false, error: `${label}的定时播报格式无效` };
  if (raw.length > 20) return { ok: false, error: `${label}最多设置 20 条定时播报` };
  const ids = new Set<string>();
  const out: AnnouncementSchedule[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return { ok: false, error: `${label}包含无效的定时播报项` };
    if (typeof item.id !== "string" || item.id.length < 1 || item.id.length > 40) {
      return { ok: false, error: `${label}的定时播报 ID 无效` };
    }
    if (ids.has(item.id)) return { ok: false, error: `${label}的定时播报 ID 不能重复` };
    ids.add(item.id);
    if (typeof item.enabled !== "boolean") return { ok: false, error: `${label}的定时播报开关格式无效` };
    if (typeof item.time !== "string" || !ANNOUNCEMENT_TIME_RE.test(item.time)) {
      return { ok: false, error: `${label}的定时播报时间格式无效` };
    }
    let additionalTimes: string[] | undefined;
    if (item.additionalTimes !== undefined) {
      if (!Array.isArray(item.additionalTimes) || item.additionalTimes.length > 1439) {
        return { ok: false, error: `${label}的定时播报附加时间格式无效` };
      }
      additionalTimes = [];
      for (const extra of item.additionalTimes) {
        if (typeof extra !== "string" || !ANNOUNCEMENT_TIME_RE.test(extra)) {
          return { ok: false, error: `${label}的定时播报附加时间格式无效` };
        }
        additionalTimes.push(extra);
      }
      const allTimes = [item.time, ...additionalTimes];
      if (new Set(allTimes).size !== allTimes.length) {
        return { ok: false, error: `${label}的定时播报发送时间不能重复` };
      }
    }
    if (typeof item.text !== "string") return { ok: false, error: `${label}的定时播报内容无效` };
    const text = item.text.trim();
    if (!text || text.length > 2000) {
      return { ok: false, error: `${label}的定时播报内容不能为空且不超过 2000 字` };
    }
    let date: string | undefined;
    if (item.date !== undefined) {
      if (typeof item.date !== "string" || !isValidIsoDate(item.date)) {
        return { ok: false, error: `${label}的定时播报日期格式无效` };
      }
      date = item.date;
    }
    let weekdays: number[] | undefined;
    if (item.weekdays !== undefined) {
      if (!Array.isArray(item.weekdays) || item.weekdays.length < 1 || item.weekdays.length > 7) {
        return { ok: false, error: `${label}的定时播报星期设置无效` };
      }
      weekdays = [];
      for (const day of item.weekdays) {
        if (typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6) {
          return { ok: false, error: `${label}的定时播报星期设置无效` };
        }
        weekdays.push(day);
      }
    }
    if (date !== undefined && weekdays !== undefined) {
      return { ok: false, error: `${label}的定时播报单次日期和每周重复不能同时设置` };
    }
    out.push({
      id: item.id,
      enabled: item.enabled,
      time: item.time,
      ...(additionalTimes !== undefined ? { additionalTimes } : {}),
      text,
      ...(date !== undefined ? { date } : {}),
      ...(weekdays !== undefined ? { weekdays } : {}),
    });
  }
  return { ok: true, value: out };
}

function parseReplyGroups(raw: unknown): { ok: true; value: BotReplyGroup[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "回复组列表格式无效" };
  if (raw.length > 10) return { ok: false, error: "回复组最多 10 组" };
  const out: BotReplyGroup[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const label = `回复组 #${i + 1}`;
    if (!isRecord(item)) return { ok: false, error: `${label}格式无效` };
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!id || id.length > 40) return { ok: false, error: `${label}的 ID 无效` };
    if (!name || name.length > 40) return { ok: false, error: `${label}的名称无效` };
    const to = parseDestinations(item.to, label);
    if (!to.ok) return to;
    const templates = parseTemplates(item.templates, "reply", `${label}模板`);
    if (!templates.ok) return templates;
    const buttons = parseSceneButtons(item.buttons, "reply", `${label}按钮`);
    if (!buttons.ok) return buttons;
    if (item.role !== undefined && item.role !== "player" && item.role !== "admin" && item.role !== "disabled") {
      return { ok: false, error: `${label}的群角色无效` };
    }
    if (item.ignorePrivacyMode !== undefined && typeof item.ignorePrivacyMode !== "boolean") {
      return { ok: false, error: `${label}的隐私设置无效` };
    }
    out.push({
      id,
      name,
      ...(item.role !== undefined ? { role: item.role as BotReplyGroupRole } : {}),
      to: to.value,
      templates: templates.value,
      ...(buttons.value ? { buttons: buttons.value } : {}),
      ...(item.ignorePrivacyMode !== undefined ? { ignorePrivacyMode: item.ignorePrivacyMode } : {}),
    });
  }
  return { ok: true, value: out };
}

function parseCommandAliases(raw: unknown): { ok: true; value: BotCommandAliasMap } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: {} };
  if (!isRecord(raw)) return { ok: false, error: "命令别名配置格式无效" };
  const out: BotCommandAliasMap = {};
  for (const [key, rule] of Object.entries(raw)) {
    if (!isBotCommandId(key)) return { ok: false, error: `未知的命令 ID「${key}」` };
    if (!isRecord(rule)) return { ok: false, error: `命令「${key}」的别名配置格式无效` };
    let label: string | undefined;
    if (rule.label !== undefined) {
      if (typeof rule.label !== "string" || !rule.label.trim() || rule.label.trim().length > 12) {
        return { ok: false, error: `命令「${key}」的主名称须为 1 到 12 字` };
      }
      label = rule.label.trim();
    }
    let aliases: string[] | undefined;
    if (rule.aliases !== undefined) {
      if (!Array.isArray(rule.aliases) || rule.aliases.length > 8) {
        return { ok: false, error: `命令「${key}」最多设置 8 个别名` };
      }
      aliases = [];
      for (const alias of rule.aliases) {
        if (typeof alias !== "string" || !alias.trim() || alias.trim().length > 16) {
          return { ok: false, error: `命令「${key}」的别名须为 1 到 16 字` };
        }
        aliases.push(alias.trim());
      }
    }
    out[key as BotCommandId] = {
      ...(label !== undefined ? { label } : {}),
      ...(aliases !== undefined ? { aliases } : {}),
    };
  }
  return { ok: true, value: out };
}

function parseQqOfficial(
  raw: unknown,
): { ok: true; value: BotExportedQqOfficialSettings | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (!isRecord(raw)) return { ok: false, error: "QQ 官方机器人配置格式无效" };
  const sandbox = raw.sandbox ?? false;
  if (typeof sandbox !== "boolean") return { ok: false, error: "QQ 官方机器人沙箱开关格式无效" };
  const richMessages = raw.richMessages ?? true;
  if (typeof richMessages !== "boolean") return { ok: false, error: "QQ 官方机器人富消息开关格式无效" };
  const welcomeEnabled = raw.welcomeEnabled ?? true;
  if (typeof welcomeEnabled !== "boolean") return { ok: false, error: "QQ 官方机器人欢迎卡片开关格式无效" };
  const nameDisplayMode = raw.nameDisplayMode ?? "group_card";
  if (nameDisplayMode !== "group_card" && nameDisplayMode !== "nickname") {
    return { ok: false, error: "QQ 官方机器人名称展示模式无效" };
  }
  const broadcastQuickActions = raw.broadcastQuickActions ?? true;
  if (typeof broadcastQuickActions !== "boolean") {
    return { ok: false, error: "QQ 官方机器人播报快捷按钮开关格式无效" };
  }
  let quickActions: BotQuickActionId[] | undefined;
  if (raw.quickActions !== undefined) {
    if (!Array.isArray(raw.quickActions) || raw.quickActions.length > 10) {
      return { ok: false, error: "QQ 官方机器人快捷操作最多设置 10 项" };
    }
    quickActions = [];
    for (const id of raw.quickActions) {
      if (typeof id !== "string" || !isBotQuickActionId(id)) {
        return { ok: false, error: `未知的快捷操作「${String(id)}」` };
      }
      quickActions.push(id);
    }
  }
  const knownGroups: BotExportedQqOfficialSettings["knownGroups"] = [];
  if (raw.knownGroups !== undefined) {
    if (!Array.isArray(raw.knownGroups) || raw.knownGroups.length > 100) {
      return { ok: false, error: "QQ 官方机器人已知群列表格式无效或超过 100 个" };
    }
    for (const item of raw.knownGroups) {
      if (!isRecord(item) || typeof item.groupOpenId !== "string" || !item.groupOpenId.trim() || item.groupOpenId.trim().length > 128) {
        return { ok: false, error: "QQ 官方机器人已知群包含无效的 groupOpenId" };
      }
      if (item.name !== undefined && (typeof item.name !== "string" || item.name.trim().length > 64)) {
        return { ok: false, error: "QQ 官方机器人已知群备注名称无效" };
      }
      if (item.showAdminCommands !== undefined && typeof item.showAdminCommands !== "boolean") {
        return { ok: false, error: "QQ 官方机器人已知群管理指令面板开关格式无效" };
      }
      knownGroups.push({
        groupOpenId: item.groupOpenId.trim(),
        ...(typeof item.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
        showAdminCommands: item.showAdminCommands ?? false,
      });
    }
  }
  return {
    ok: true,
    value: {
      sandbox,
      richMessages,
      welcomeEnabled,
      nameDisplayMode,
      ...(quickActions !== undefined ? { quickActions } : {}),
      broadcastQuickActions,
      knownGroups,
    },
  };
}

function parseAnnounceEvents(
  rawEvents: unknown,
  label: string,
): { ok: true; value: Record<string, { on: boolean; sources: string[] }> } | { ok: false; error: string } {
  const events: Record<string, { on: boolean; sources: string[] }> = {};
  if (rawEvents === undefined) return { ok: true, value: events };
  if (!isRecord(rawEvents)) return { ok: false, error: `${label}的事件配置格式无效` };
  for (const [eventKey, rule] of Object.entries(rawEvents)) {
    if (!isAnnouncementKey(eventKey)) {
      return { ok: false, error: `${label}包含未知的事件「${eventKey}」` };
    }
    if (!isRecord(rule)) return { ok: false, error: `${label}的事件「${eventKey}」格式无效` };
    if (rule.on !== undefined && typeof rule.on !== "boolean") {
      return { ok: false, error: `${label}的事件「${eventKey}」开关格式无效` };
    }
    const sources: string[] = [];
    if (rule.sources !== undefined) {
      if (!Array.isArray(rule.sources) || rule.sources.length > 10) {
        return { ok: false, error: `${label}的事件「${eventKey}」来源设置无效` };
      }
      for (const source of rule.sources) {
        if (typeof source !== "string" || !isShopAnnouncementSource(source)) {
          return { ok: false, error: `${label}的事件「${eventKey}」包含未知来源「${String(source)}」` };
        }
        sources.push(source);
      }
    }
    events[eventKey] = { on: rule.on ?? true, sources };
  }
  return { ok: true, value: events };
}

function parseAnnounceGroups(raw: unknown): { ok: true; value: AnnouncementGroup[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "播报组列表格式无效" };
  if (raw.length > 10) return { ok: false, error: "播报组最多 10 组" };
  const out: AnnouncementGroup[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const label = `播报组 #${i + 1}`;
    if (!isRecord(item)) return { ok: false, error: `${label}格式无效` };
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!id || id.length > 40) return { ok: false, error: `${label}的 ID 无效` };
    if (!name || name.length > 40) return { ok: false, error: `${label}的名称无效` };
    const to = parseDestinations(item.to, label);
    if (!to.ok) return to;
    const events = parseAnnounceEvents(item.events, label);
    if (!events.ok) return events;
    const templates = parseTemplates(item.templates, "announce", `${label}文案`);
    if (!templates.ok) return templates;
    const buttons = parseSceneButtons(item.buttons, "announce", `${label}按钮`);
    if (!buttons.ok) return buttons;
    const schedules = parseSchedules(item.schedules, label);
    if (!schedules.ok) return schedules;
    if (item.ignorePrivacyMode !== undefined && typeof item.ignorePrivacyMode !== "boolean") {
      return { ok: false, error: `${label}的隐私设置无效` };
    }
    out.push({
      id,
      name,
      to: to.value,
      events: events.value,
      templates: templates.value,
      ...(buttons.value ? { buttons: buttons.value } : {}),
      ...(item.ignorePrivacyMode !== undefined ? { ignorePrivacyMode: item.ignorePrivacyMode } : {}),
      ...(schedules.value !== undefined ? { schedules: schedules.value } : {}),
    });
  }
  return { ok: true, value: out };
}

function parseChatRules(raw: unknown): { ok: true; value: BotChatRule[] | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) return { ok: false, error: "群聊规则列表格式无效" };
  if (raw.length > MAX_BOT_CHAT_RULES) return { ok: false, error: `群聊规则最多配置 ${MAX_BOT_CHAT_RULES} 条` };
  const out: BotChatRule[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const label = `群聊规则 #${i + 1}`;
    if (!isRecord(item) || typeof item.channel !== "string") return { ok: false, error: `${label}格式无效` };
    const channel = normalizeBotChatRuleChannel(item.channel);
    if (!channel || channel.length > 120) return { ok: false, error: `${label}的目标地址无效` };
    if (seen.has(channel)) return { ok: false, error: `${label}与已有规则重复（${channel}）` };
    seen.add(channel);

    const roleRaw = item.role ?? "player";
    if (roleRaw !== "player" && roleRaw !== "admin" && roleRaw !== "disabled") {
      return { ok: false, error: `${label}的角色设置无效` };
    }
    const commandMode = item.commandMode;
    if (commandMode !== undefined && commandMode !== "inherit" && commandMode !== "all" && commandMode !== "readonly") {
      return { ok: false, error: `${label}的命令模式无效` };
    }
    let disabledCommands: BotCommandId[] | undefined;
    if (item.disabledCommands !== undefined) {
      if (!Array.isArray(item.disabledCommands) || item.disabledCommands.length > 50) {
        return { ok: false, error: `${label}的停用命令列表无效` };
      }
      disabledCommands = [];
      for (const cmd of item.disabledCommands) {
        if (typeof cmd !== "string" || !isBotCommandId(cmd)) {
          return { ok: false, error: `${label}包含未知命令 ID「${String(cmd)}」` };
        }
        disabledCommands.push(cmd);
      }
    }
    if (item.ignorePrivacyMode !== undefined && typeof item.ignorePrivacyMode !== "boolean") {
      return { ok: false, error: `${label}的隐私设置无效` };
    }
    const replyTemplates = parseTemplates(item.replyTemplates, "reply", `${label}命令回复文案`);
    if (!replyTemplates.ok) return replyTemplates;
    const replyButtons = parseSceneButtons(item.replyButtons, "reply", `${label}命令回复按钮`);
    if (!replyButtons.ok) return replyButtons;

    let announcements: BotChatAnnouncementConfig | undefined;
    if (item.announcements !== undefined) {
      if (!isRecord(item.announcements)) return { ok: false, error: `${label}的播报配置格式无效` };
      const events = parseAnnounceEvents(item.announcements.events, `${label}播报`);
      if (!events.ok) return events;
      const templates = parseTemplates(item.announcements.templates, "announce", `${label}播报文案`);
      if (!templates.ok) return templates;
      const buttons = parseSceneButtons(item.announcements.buttons, "announce", `${label}播报按钮`);
      if (!buttons.ok) return buttons;
      const schedules = parseSchedules(item.announcements.schedules, `${label}定时播报`);
      if (!schedules.ok) return schedules;
      announcements = {
        events: events.value,
        templates: templates.value,
        ...(buttons.value ? { buttons: buttons.value } : {}),
        ...(schedules.value !== undefined ? { schedules: schedules.value } : {}),
      };
    }

    out.push({
      channel,
      role: roleRaw,
      ...(commandMode !== undefined ? { commandMode } : {}),
      ...(disabledCommands?.length ? { disabledCommands: [...new Set(disabledCommands)] } : {}),
      ...(item.ignorePrivacyMode !== undefined ? { ignorePrivacyMode: item.ignorePrivacyMode } : {}),
      ...(Object.keys(replyTemplates.value).length > 0 ? { replyTemplates: replyTemplates.value } : {}),
      ...(replyButtons.value ? { replyButtons: replyButtons.value } : {}),
      ...(announcements ? { announcements } : {}),
    });
  }
  return { ok: true, value: out };
}

/**
 * Parses and validates an imported Bot configuration JSON string or object.
 * Always ignores any credential fields so importing can never overwrite or inject tokens or AppID/AppSecret.
 */
export function parseBotConfigImport(
  raw: string | unknown,
  options: { validDoorResourceIds?: ReadonlySet<string> } = {},
): BotConfigImportResult {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: "配置文件不是有效的 JSON" };
    }
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: "配置文件格式无效" };
  }
  if (parsed.format !== BOT_CONFIG_EXPORT_FORMAT) {
    return { ok: false, error: "不是有效的 PRiSM Bot 配置文件" };
  }
  if (parsed.version !== BOT_CONFIG_EXPORT_VERSION) {
    return { ok: false, error: `不支持的 Bot 配置文件版本：${String(parsed.version ?? "")}` };
  }
  if (!isRecord(parsed.settings)) {
    return { ok: false, error: "配置文件缺少 settings 配置项" };
  }

  const warnings: BotConfigImportWarning[] = [];
  const qqRecord = isRecord(parsed.settings.qqOfficial) ? parsed.settings.qqOfficial : null;
  const ignoredCredentialFields = [
    ...Object.keys(parsed).filter((key) => CREDENTIAL_FIELD_NAMES.has(key)),
    ...Object.keys(parsed.settings).filter((key) => CREDENTIAL_FIELD_NAMES.has(key)),
    ...(qqRecord ? Object.keys(qqRecord).filter((key) => CREDENTIAL_FIELD_NAMES.has(key)) : []),
  ];
  if (ignoredCredentialFields.length) {
    const uniqueFields = [...new Set(ignoredCredentialFields)];
    warnings.push({
      code: "credentials_ignored",
      fields: uniqueFields,
      message: `已忽略文件中的凭据字段（${uniqueFields.join("、")}），保留当前 Bot 凭据不变`,
    });
  }

  const s = parsed.settings;

  const playerCommands = s.playerCommands ?? "all";
  if (playerCommands !== "all" && playerCommands !== "readonly") {
    return { ok: false, error: "玩家命令模式必须为 all 或 readonly" };
  }

  const readOnlyNotice = s.readOnlyNotice ?? DEFAULT_BOT_READ_ONLY_NOTICE;
  if (typeof readOnlyNotice !== "string" || readOnlyNotice.length > 200) {
    return { ok: false, error: "只读提示必须是文本且不超过 200 字" };
  }

  const staffCommands = s.staffCommands ?? true;
  if (typeof staffCommands !== "boolean") {
    return { ok: false, error: "店员代为操作开关格式无效" };
  }

  const powerOffStaffOnly = s.powerOffStaffOnly ?? false;
  if (typeof powerOffStaffOnly !== "boolean") {
    return { ok: false, error: "仅店员可关机开关格式无效" };
  }

  const doorPasswordOnEntry = s.doorPasswordOnEntry ?? false;
  if (typeof doorPasswordOnEntry !== "boolean") {
    return { ok: false, error: "入场后自动获取门锁密码开关格式无效" };
  }

  let doorResourceId: string | null = null;
  if (s.doorResourceId !== undefined && s.doorResourceId !== null) {
    if (typeof s.doorResourceId !== "string" || !s.doorResourceId.trim()) {
      return { ok: false, error: "默认门锁资源 ID 格式无效" };
    }
    doorResourceId = s.doorResourceId.trim();
    if (options.validDoorResourceIds && !options.validDoorResourceIds.has(doorResourceId)) {
      warnings.push({
        code: "door_not_found",
        doorResourceId,
        message: "配置文件中的默认门锁在当前店铺不存在，已重置为未设置",
      });
      doorResourceId = null;
    }
  }

  const idleReminderMinutes = s.idleReminderMinutes ?? 5;
  if (
    typeof idleReminderMinutes !== "number" ||
    !Number.isInteger(idleReminderMinutes) ||
    idleReminderMinutes < 0 ||
    idleReminderMinutes > 120
  ) {
    return { ok: false, error: "闲置关机提醒提前量须为 0 到 120 之间的整数" };
  }

  const replyTemplates = parseTemplates(s.replyTemplates, "reply", "命令回复模板");
  if (!replyTemplates.ok) return replyTemplates;

  const replyButtons = parseSceneButtons(s.replyButtons, "reply", "命令回复按钮");
  if (!replyButtons.ok) return replyButtons;

  const replyGroups = parseReplyGroups(s.replyGroups);
  if (!replyGroups.ok) return replyGroups;

  const chatRules = parseChatRules(s.chatRules);
  if (!chatRules.ok) return chatRules;

  const commandAliases = parseCommandAliases(s.commandAliases);
  if (!commandAliases.ok) return commandAliases;

  const announceGroups = parseAnnounceGroups(s.announceGroups);
  if (!announceGroups.ok) return announceGroups;

  const qqOfficial = parseQqOfficial(s.qqOfficial);
  if (!qqOfficial.ok) return qqOfficial;

  return {
    ok: true,
    settings: {
      playerCommands,
      readOnlyNotice,
      staffCommands,
      powerOffStaffOnly,
      doorResourceId,
      doorPasswordOnEntry,
      idleReminderMinutes,
      replyTemplates: replyTemplates.value,
      ...(replyButtons.value ? { replyButtons: replyButtons.value } : {}),
      replyGroups: replyGroups.value,
      ...(chatRules.value !== undefined ? { chatRules: chatRules.value } : {}),
      commandAliases: commandAliases.value,
      announceGroups: announceGroups.value,
      ...(qqOfficial.value ? { qqOfficial: qqOfficial.value } : {}),
    },
    warnings,
  };
}
