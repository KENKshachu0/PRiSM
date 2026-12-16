/**
 * Declarative Bot adapter capabilities and customizable inline button contracts.
 *
 * Each adapter declares what rendering and interactive features it supports
 * (`supportsMarkdown`, `buttons.*`). Both the merchant editor UI and the server
 * rendering pipeline read this single source of truth.
 */

export type BotAdapterId = "koishi" | "qq_official";

export type BotButtonActionType = "callback" | "command" | "input" | "link";

/** Visual button style mapped onto adapter-native styles (QQ: 0=gray, 1=blue, 3=danger, 4=primary_solid). */
export type BotButtonStyle = "gray" | "blue" | "danger" | "primary_solid";

/** Who is allowed to click a button (QQ: 2=everyone, 1=admin_only). */
export type BotButtonPermission = "everyone" | "admin_only";

export type BotButtonCapabilities = {
  supported: boolean;
  maxRows: number;
  maxButtonsPerRow: number;
  maxButtonsTotal: number;
  maxLabelLength: number;
  actionTypes: readonly BotButtonActionType[];
  styles: readonly BotButtonStyle[];
  permissions: readonly BotButtonPermission[];
  supportsVisitedLabel: boolean;
  supportsConfirmModal: boolean;
  supportsContextVariables: boolean;
};

export type BotAdapterCapabilities = {
  id: BotAdapterId;
  label: string;
  supportsMarkdown: boolean;
  buttons: BotButtonCapabilities;
};

export const BOT_ADAPTER_CAPABILITIES: Readonly<Record<BotAdapterId, BotAdapterCapabilities>> = {
  koishi: {
    id: "koishi",
    label: "Koishi（WebSocket）",
    supportsMarkdown: false,
    buttons: {
      supported: false,
      maxRows: 0,
      maxButtonsPerRow: 0,
      maxButtonsTotal: 0,
      maxLabelLength: 0,
      actionTypes: [],
      styles: [],
      permissions: [],
      supportsVisitedLabel: false,
      supportsConfirmModal: false,
      supportsContextVariables: false,
    },
  },
  qq_official: {
    id: "qq_official",
    label: "QQ 官方机器人（Webhook）",
    supportsMarkdown: true,
    buttons: {
      supported: true,
      maxRows: 5,
      maxButtonsPerRow: 5,
      maxButtonsTotal: 25,
      maxLabelLength: 10,
      actionTypes: ["callback", "command", "input", "link"],
      styles: ["gray", "blue", "danger", "primary_solid"],
      permissions: ["everyone", "admin_only"],
      supportsVisitedLabel: true,
      supportsConfirmModal: true,
      supportsContextVariables: true,
    },
  },
};

export function getBotAdapterCapabilities(adapterId: BotAdapterId): BotAdapterCapabilities {
  return BOT_ADAPTER_CAPABILITIES[adapterId];
}

/** Determines the active adapter for a Bot config (explicit `adapter`, else QQ Official when configured, otherwise Koishi). */
export function resolveBotAdapterId(
  config?: { adapter?: BotAdapterId | null; qqOfficial?: { appId?: string | null } | null } | null,
): BotAdapterId {
  if (config?.adapter === "koishi" || config?.adapter === "qq_official") {
    return config.adapter;
  }
  return config?.qqOfficial ? "qq_official" : "koishi";
}

/** Whether a Bot config should use Markdown defaults (true when QQ Official is active with richMessages enabled). */
export function botUsesMarkdownDefaults(
  config?: { adapter?: BotAdapterId | null; qqOfficial?: { appId?: string | null; richMessages?: boolean } | null } | null,
): boolean {
  const adapter = getBotAdapterCapabilities(resolveBotAdapterId(config));
  if (!adapter.supportsMarkdown) return false;
  return config?.qqOfficial?.richMessages !== false;
}

/**
 * Returns the effective adapter capabilities for a Bot config.
 * When QQ Official has `richMessages === false`, Markdown defaults and interactive buttons are disabled.
 */
export function getEffectiveBotAdapterCapabilities(
  config?: { adapter?: BotAdapterId | null; qqOfficial?: { appId?: string | null; richMessages?: boolean } | null } | null,
): BotAdapterCapabilities {
  const adapter = getBotAdapterCapabilities(resolveBotAdapterId(config));
  if (adapter.id === "qq_official" && config?.qqOfficial?.richMessages === false) {
    return {
      ...adapter,
      supportsMarkdown: false,
      buttons: BOT_ADAPTER_CAPABILITIES.koishi.buttons,
    };
  }
  return adapter;
}

export type BotCustomButtonConfirm = {
  content: string;
  confirmText?: string;
  cancelText?: string;
};

/** One merchant-configured interactive button attached to a command reply or broadcast. */
export type BotCustomButton = {
  id: string;
  label: string;
  visitedLabel?: string;
  actionType: BotButtonActionType;
  /** Command text (for callback/command/input) or HTTPS URL (for link). Supports `{var}` context placeholders. */
  data: string;
  style?: BotButtonStyle;
  permission?: BotButtonPermission;
  confirm?: BotCustomButtonConfirm;
  /** Optional 0-based row index (0..maxRows-1) for explicit multi-row layout. */
  row?: number;
};

export type BotSceneButtonMode = "default" | "append" | "replace" | "none";

/** Per-command-scene or per-broadcast-event button customization. */
export type BotSceneButtonConfig = {
  mode: BotSceneButtonMode;
  buttons?: BotCustomButton[];
};

const VALID_ACTION_TYPES = new Set<string>(["callback", "command", "input", "link"]);
const VALID_STYLES = new Set<string>(["gray", "blue", "danger", "primary_solid"]);
const VALID_PERMISSIONS = new Set<string>(["everyone", "admin_only"]);
const VALID_MODES = new Set<string>(["default", "append", "replace", "none"]);

/** Substitutes `{key}` context variables into a button text or command string in one pass. */
export function renderBotButtonText(
  template: string,
  values: Readonly<Record<string, string | undefined>> = {},
): string {
  if (!template.includes("{")) return template;
  return template.replace(/\{([^{}]*)\}/g, (match, key: string) => {
    const val = values[key];
    return val !== undefined ? val : match;
  });
}

/** Validates a single custom button definition against adapter capabilities; returns a Chinese error message or null. */
export function botCustomButtonError(
  button: BotCustomButton,
  caps: BotButtonCapabilities = BOT_ADAPTER_CAPABILITIES.qq_official.buttons,
): string | null {
  if (!button.id?.trim() || button.id.length > 40) return "按钮 ID 无效";
  const label = button.label?.trim() ?? "";
  const staticLabelLimit = caps.maxLabelLength || 10;
  const labelLimit = label.includes("{") ? staticLabelLimit * 2 : staticLabelLimit;
  if (!label || label.length > labelLimit) {
    return `按钮文案不能为空且不超过 ${labelLimit} 字`;
  }
  if (button.visitedLabel !== undefined) {
    const visited = button.visitedLabel.trim();
    const visitedLimit = visited.includes("{") ? staticLabelLimit * 2 : staticLabelLimit;
    if (visited.length > visitedLimit) {
      return `点击后文案不超过 ${visitedLimit} 字`;
    }
  }
  if (!VALID_ACTION_TYPES.has(button.actionType)) return "未知的按钮动作类型";
  const data = button.data?.trim() ?? "";
  if (!data || data.length > 200) return "按钮指令或链接不能为空且不超过 200 字";
  if (button.actionType === "link" && !data.startsWith("https://")) {
    return "链接按钮必须使用 https:// 地址";
  }
  if (button.style !== undefined && !VALID_STYLES.has(button.style)) return "未知的按钮样式";
  if (button.permission !== undefined && !VALID_PERMISSIONS.has(button.permission)) return "未知的按钮权限";
  const maxRows = caps.maxRows || 5;
  if (button.row !== undefined && (!Number.isInteger(button.row) || button.row < 0 || button.row >= maxRows)) {
    return `按钮行号须为 0 到 ${maxRows - 1} 之间的整数`;
  }
  if (button.confirm) {
    const content = button.confirm.content?.trim() ?? "";
    const contentLimit = content.includes("{") ? 60 : 40;
    if (!content || content.length > contentLimit) {
      return `二次确认弹窗内容不能为空且不超过 ${contentLimit} 字`;
    }
    if (button.confirm.confirmText !== undefined && button.confirm.confirmText.trim().length > 4) {
      return "确认按钮文字不超过 4 字";
    }
    if (button.confirm.cancelText !== undefined && button.confirm.cancelText.trim().length > 4) {
      return "取消按钮文字不超过 4 字";
    }
  }
  return null;
}

/** Validates a per-scene or per-event button configuration against adapter capabilities; returns a Chinese error message or null. */
export function botSceneButtonConfigError(
  config: BotSceneButtonConfig,
  caps: BotButtonCapabilities = BOT_ADAPTER_CAPABILITIES.qq_official.buttons,
): string | null {
  if (!VALID_MODES.has(config.mode)) return "未知的按钮模式";
  const buttons = config.buttons ?? [];
  const maxTotal = caps.maxButtonsTotal || 25;
  const maxPerRow = caps.maxButtonsPerRow || 5;
  if (buttons.length > maxTotal) return `单条消息最多配置 ${maxTotal} 个按钮`;
  const ids = new Set<string>();
  const rowCounts = new Map<number, number>();
  for (const btn of buttons) {
    if (ids.has(btn.id)) return `按钮 ID 重复：${btn.id}`;
    ids.add(btn.id);
    const err = botCustomButtonError(btn, caps);
    if (err) return err;
    if (btn.row !== undefined) {
      const nextCount = (rowCounts.get(btn.row) ?? 0) + 1;
      if (nextCount > maxPerRow) {
        return `第 ${btn.row + 1} 行最多配置 ${maxPerRow} 个按钮`;
      }
      rowCounts.set(btn.row, nextCount);
    }
  }
  return null;
}
