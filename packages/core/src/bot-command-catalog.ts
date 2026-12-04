/**
 * Unified PRiSM bot command catalog (single source of truth for command metadata,
 * aliases, reply template keys, and configurable quick actions).
 *
 * - `id`: Immutable canonical English command name (`bind`, `login`, `logout`, `billing`, ...).
 * - `runtimeKey`: Key in `botCommands` runtime map & reply template keys (preserves legacy keys & audit logs).
 * - `defaultLabel`: Default alias (matches canonical `id` or legacy Chinese command name); shops can override it
 *   individually or batch-switch all commands to `zhDefaultAlias` via `bot.commandAliases`.
 * - `shortDesc`: Immutable concise description shown in command lists (independent of alias).
 * - `fullDesc`: Complete command description shown in the command detail panel.
 * - `args`: Localized argument syntax (`zh` / `en`), rendered after `/${activeDefaultAlias}`.
 */

export type BotCommandId =
  | "login"
  | "logout"
  | "billing"
  | "wallet"
  | "items"
  | "history"
  | "list"
  | "show"
  | "bind"
  | "redeem"
  | "lock"
  | "on"
  | "off"
  | "keep"
  | "coin"
  | "scan"
  | "table.join"
  | "table.leave"
  | "table.list"
  | "shop.stock"
  | "shop.restock"
  | "add"
  | "addx"
  | "del"
  | "overwrite"
  | "events"
  | "group.name";

export type BotCommandAliasRule = {
  /** Custom default alias (e.g. "绑定", "上机"), displayed everywhere including command menus. */
  label?: string;
  /** Additional aliases that resolve to this command. */
  aliases?: string[];
};

export type BotCommandAliasMap = Partial<Record<BotCommandId, BotCommandAliasRule>>;

export type BotCommandArgsSpec = {
  zh: string;
  en: string;
};

export type BotCommandCatalogEntry = {
  /** Immutable canonical command name. */
  id: BotCommandId;
  /** Key in `botCommands` runtime map (preserves legacy template keys & audit logs). */
  runtimeKey: string;
  /** Default alias when not customized by the shop. */
  defaultLabel: string;
  /** Default Chinese alias used by the one-click batch-switch-to-Chinese action. */
  zhDefaultAlias: string;
  /** Immutable short description for command lists (independent of alias). */
  shortDesc: string;
  /** Complete description shown when inspecting the command in the merchant panel. */
  fullDesc: string;
  /** Whether the command supports `@player` target (required for staff-only adjustments, optional for staff acting on behalf of a player). */
  target?: "required" | "optional";
  /** Localized argument syntax displayed after `/${activeDefaultAlias}` (excluding `@player`, which is formatted from `target`). */
  args?: BotCommandArgsSpec;
  /** Built-in aliases (legacy Chinese names, common synonyms; always accepted). */
  builtinAliases: readonly string[];
  /** Whether to expose as a standard player command in command menus. */
  playerMenu: boolean;
  /** Restricted to shop staff regardless of `playerCommands`. */
  staffOnly?: boolean;
  /** Restricted to staff when `playerCommands === "readonly"`. */
  requiresEffect?: boolean;
  /** Restricted to staff when `powerOffStaffOnly === true`. */
  powerOff?: boolean;
  /** Requires user-supplied argument(s) (e.g. code or device name). */
  requiresArg?: boolean;
};

export const BOT_COMMAND_CATALOG: readonly BotCommandCatalogEntry[] = [
  {
    id: "bind",
    runtimeKey: "bind",
    defaultLabel: "bind",
    zhDefaultAlias: "绑定",
    shortDesc: "绑定网页账号",
    fullDesc: "将玩家的聊天平台账号与 PRiSM 网页账号绑定。玩家在网页端生成绑定码后发送此命令即可完成绑定，之后可在群聊或私聊中使用入场、查账、控机等全部功能。",
    args: { zh: "<绑定码>", en: "<bind_code>" },
    builtinAliases: ["prism.bind", "绑定"],
    playerMenu: true,
    requiresArg: true,
  },
  {
    id: "login",
    runtimeKey: "login",
    defaultLabel: "login",
    zhDefaultAlias: "入场",
    shortDesc: "开始入场计费",
    fullDesc: "为当前玩家开启一次在店计费会话。若开启了「入场后自动获取门锁密码」并已绑定门锁，入场成功后会顺带发送临时开门密码。",
    target: "optional",
    builtinAliases: ["入场", "签到", "上机", "进店"],
    playerMenu: true,
    requiresEffect: true,
  },
  {
    id: "logout",
    runtimeKey: "logout",
    defaultLabel: "logout",
    zhDefaultAlias: "退场",
    shortDesc: "退场并结算账单",
    fullDesc: "结束当前玩家的在店计费会话并立即从钱包扣款结算，同时发送包含起止时间、分段计费与余额变动的结账账单。",
    target: "optional",
    builtinAliases: ["退场", "结账", "离场", "下机"],
    playerMenu: true,
    requiresEffect: true,
  },
  {
    id: "billing",
    runtimeKey: "billing",
    defaultLabel: "billing",
    zhDefaultAlias: "账单",
    shortDesc: "预览当前账单",
    fullDesc: "按当前时间试算玩家此刻退场需要支付的费用明细、封顶优惠与预计剩余余额，不会真正结束在店会话或扣款；店员查询已离店玩家时自动展示玩家概览与近期结账信息。",
    target: "optional",
    builtinAliases: ["账单", "查账", "费用"],
    playerMenu: true,
  },
  {
    id: "wallet",
    runtimeKey: "wallet",
    defaultLabel: "wallet",
    zhDefaultAlias: "钱包",
    shortDesc: "查看钱包余额",
    fullDesc: "查询当前玩家在本店的充值余额、赠送余额及其他可用货币持仓，同时提供快捷兑换与查账入口。",
    target: "optional",
    builtinAliases: ["钱包", "余额"],
    playerMenu: true,
  },
  {
    id: "items",
    runtimeKey: "items",
    defaultLabel: "items",
    zhDefaultAlias: "物品",
    shortDesc: "查看物品与卡券",
    fullDesc: "列出当前玩家持有的全部计费卡券、道具、权益物品及其剩余次数或有效期。",
    target: "optional",
    builtinAliases: ["物品", "背包", "卡券"],
    playerMenu: true,
  },
  {
    id: "history",
    runtimeKey: "history",
    defaultLabel: "history",
    zhDefaultAlias: "记录",
    shortDesc: "游玩历史记录",
    fullDesc: "查看当前玩家最近几次在本店的入场、退场与结算账单记录。",
    target: "optional",
    builtinAliases: ["记录", "历史"],
    playerMenu: true,
  },
  {
    id: "redeem",
    runtimeKey: "redeem",
    defaultLabel: "redeem",
    zhDefaultAlias: "兑换",
    shortDesc: "兑换礼物码",
    fullDesc: "使用店铺发放的兑换码领取对应的余额、卡券或物品奖励，兑换成功后立即入账。",
    args: { zh: "<兑换码>", en: "<redeem_code>" },
    builtinAliases: ["兑换", "礼物码"],
    playerMenu: true,
    requiresArg: true,
  },
  {
    id: "list",
    runtimeKey: "list",
    defaultLabel: "list",
    zhDefaultAlias: "在店",
    shortDesc: "在店玩家名单",
    fullDesc: "列出当前所有正在店内的玩家名单与已游玩时长（自动遵守店铺及玩家的隐私模式设置）；可附带资源或区域名筛选。",
    args: { zh: "[资源/区域名]", en: "[resource_or_area]" },
    builtinAliases: ["在店", "名单", "在店名单", "人数"],
    playerMenu: true,
  },
  {
    id: "show",
    runtimeKey: "show",
    defaultLabel: "show",
    zhDefaultAlias: "设备",
    shortDesc: "查看设备状态",
    fullDesc: "查看店铺内所有可控制机台与设备的当前开关机状态及占用情况；可附带设备名只查看单个设备。",
    args: { zh: "[设备名]", en: "[device_name]" },
    builtinAliases: ["设备", "机台", "设备状态"],
    playerMenu: true,
  },
  {
    id: "lock",
    runtimeKey: "lock",
    defaultLabel: "lock",
    zhDefaultAlias: "开门",
    shortDesc: "获取门锁密码",
    fullDesc: "为在店玩家生成一个临时门锁密码用于开启本 Bot 绑定的默认门锁。",
    builtinAliases: ["开门", "门锁", "密码"],
    playerMenu: true,
    requiresEffect: true,
  },
  {
    id: "on",
    runtimeKey: "on",
    defaultLabel: "on",
    zhDefaultAlias: "开机",
    shortDesc: "开启设备电源",
    fullDesc: "远程开启指定机台或设备的电源，支持按设备名称模糊匹配。",
    args: { zh: "<设备名>", en: "<device_name>" },
    builtinAliases: ["开机", "开"],
    playerMenu: true,
    requiresEffect: true,
    requiresArg: true,
  },
  {
    id: "off",
    runtimeKey: "off",
    defaultLabel: "off",
    zhDefaultAlias: "关机",
    shortDesc: "关闭设备电源",
    fullDesc: "远程关闭指定机台或设备的电源；若开启了「仅店员可关机」，则只有店员可以执行。",
    args: { zh: "<设备名>", en: "<device_name>" },
    builtinAliases: ["关机", "关"],
    playerMenu: true,
    requiresEffect: true,
    powerOff: true,
    requiresArg: true,
  },
  {
    id: "keep",
    runtimeKey: "keep",
    defaultLabel: "keep",
    zhDefaultAlias: "续时",
    shortDesc: "延迟闲置关机",
    fullDesc: "为开启了闲置自动关机的设备延长保活时间，避免正在游玩或短暂离开时被自动断电。",
    args: { zh: "<设备名>", en: "<device_name>" },
    builtinAliases: ["续时", "延时"],
    playerMenu: true,
    requiresArg: true,
  },
  {
    id: "coin",
    runtimeKey: "coin",
    defaultLabel: "coin",
    zhDefaultAlias: "投币",
    shortDesc: "向设备投币",
    fullDesc: "向已接入投币控制的指定机台远程发送投币脉冲信号。",
    args: { zh: "<设备名> [币数]", en: "<device_name> [count]" },
    builtinAliases: ["投币"],
    playerMenu: true,
    requiresEffect: true,
    requiresArg: true,
  },
  {
    id: "scan",
    runtimeKey: "scan",
    defaultLabel: "scan",
    zhDefaultAlias: "刷卡",
    shortDesc: "刷卡登录机台",
    fullDesc: "使用玩家绑定的虚拟卡向指定机台发送刷卡信号，免去现场掏卡操作。",
    args: { zh: "<设备名>", en: "<device_name>" },
    builtinAliases: ["刷卡"],
    playerMenu: true,
    requiresEffect: true,
    requiresArg: true,
  },
  {
    id: "table.list",
    runtimeKey: "麻将列表",
    defaultLabel: "table.list",
    zhDefaultAlias: "桌游",
    shortDesc: "查看桌游桌位",
    fullDesc: "查看店铺内所有桌游桌/麻将桌的当前入座人数、空位情况与已入座玩家。",
    builtinAliases: ["桌游", "桌游列表", "麻将列表", "桌位"],
    playerMenu: true,
  },
  {
    id: "table.join",
    runtimeKey: "上桌",
    defaultLabel: "table.join",
    zhDefaultAlias: "上桌",
    shortDesc: "加入桌游桌",
    fullDesc: "让当前玩家加入指定桌游桌/麻将桌的空位并开始按桌位规则计费。",
    target: "optional",
    args: { zh: "<桌名>", en: "<table_name>" },
    builtinAliases: ["上桌", "table", "mahjong", "坐下"],
    playerMenu: true,
    requiresEffect: true,
    requiresArg: true,
  },
  {
    id: "table.leave",
    runtimeKey: "下桌",
    defaultLabel: "table.leave",
    zhDefaultAlias: "下桌",
    shortDesc: "离开当前桌游桌",
    fullDesc: "让当前玩家离开正在参与的桌游桌/麻将桌，结束该桌位占用；可指定桌名，留空则退出当前所在桌位。",
    target: "optional",
    args: { zh: "[桌名]", en: "[table_name]" },
    builtinAliases: ["下桌", "离桌"],
    playerMenu: true,
    requiresEffect: true,
  },
  {
    id: "shop.stock",
    runtimeKey: "库存",
    defaultLabel: "shop.stock",
    zhDefaultAlias: "库存",
    shortDesc: "查看小卖铺库存",
    fullDesc: "查看店铺内各小卖铺每件商品的当前剩余数量、不限量或已售罄状态；可附带小卖铺名称筛选。",
    args: { zh: "[小卖铺]", en: "[kiosk_name]" },
    builtinAliases: ["库存", "小卖铺库存"],
    playerMenu: false,
  },
  {
    id: "shop.restock",
    runtimeKey: "补货",
    defaultLabel: "shop.restock",
    zhDefaultAlias: "补货",
    shortDesc: "店员小卖铺补货",
    fullDesc: "仅限有写权限的店员使用。为指定小卖铺计数商品增加库存数量，操作会记入店铺审计日志。",
    args: { zh: "[小卖铺] <商品> <数量>", en: "[kiosk] <product> <qty>" },
    builtinAliases: ["补货", "小卖铺补货"],
    playerMenu: false,
    staffOnly: true,
    requiresArg: true,
  },
  {
    id: "add",
    runtimeKey: "add",
    defaultLabel: "add",
    zhDefaultAlias: "加余额",
    shortDesc: "店员增加赠送余额",
    fullDesc: "仅限店员使用。为指定玩家增加赠送余额，可选在第二个金额参数中同时增加付费余额，操作会记入店铺审计日志。",
    target: "required",
    args: { zh: "<赠送金额> [付费金额]", en: "<free_amount> [paid_amount]" },
    builtinAliases: ["加余额"],
    playerMenu: false,
    staffOnly: true,
    requiresArg: true,
  },
  {
    id: "addx",
    runtimeKey: "addx",
    defaultLabel: "addx",
    zhDefaultAlias: "加付费余额",
    shortDesc: "店员增加付费余额",
    fullDesc: "仅限店员使用。为指定玩家增加充值/付费余额，操作会记入店铺审计日志。",
    target: "required",
    args: { zh: "<付费金额>", en: "<paid_amount>" },
    builtinAliases: ["加付费余额"],
    playerMenu: false,
    staffOnly: true,
    requiresArg: true,
  },
  {
    id: "del",
    runtimeKey: "del",
    defaultLabel: "del",
    zhDefaultAlias: "扣余额",
    shortDesc: "店员扣除玩家余额",
    fullDesc: "仅限店员使用。从指定玩家钱包中扣除余额，操作会记入店铺审计日志。",
    target: "required",
    args: { zh: "<金额>", en: "<amount>" },
    builtinAliases: ["扣余额"],
    playerMenu: false,
    staffOnly: true,
    requiresArg: true,
  },
  {
    id: "overwrite",
    runtimeKey: "overwrite",
    defaultLabel: "overwrite",
    zhDefaultAlias: "调价结账",
    shortDesc: "店员调价强制结账",
    fullDesc: "仅限店员使用。忽略自动计费结果，按指定金额直接为玩家完成结账并结束在店会话，可附带调价原因。",
    target: "required",
    args: { zh: "<金额> [原因]", en: "<amount> [reason]" },
    builtinAliases: ["调价结账"],
    playerMenu: false,
    staffOnly: true,
    requiresArg: true,
  },
  {
    id: "events",
    runtimeKey: "events",
    defaultLabel: "events",
    zhDefaultAlias: "动态",
    shortDesc: "查看店铺近期动态",
    fullDesc: "仅限店员使用。列出店铺最近发生的入场、离店结账、入离场被拒/异常、余额变动与账号/卡片关联动态，支持按分类筛选（离店/异常/入场/账务）并附带快捷操作入口。",
    args: { zh: "[筛选/条数]", en: "[filter/limit]" },
    builtinAliases: ["动态", "近期动态", "最近动态", "事件"],
    playerMenu: false,
    staffOnly: true,
  },
  {
    id: "group.name",
    runtimeKey: "group.name",
    defaultLabel: "group.name",
    zhDefaultAlias: "群名",
    shortDesc: "设置当前群备注名",
    fullDesc: "仅限店员在群聊内使用。为当前群设置备注名称，设置后自动刷新本群指令面板并将群名写入播报来源；留空参数时查看当前群备注与群地址。",
    args: { zh: "[群备注名]", en: "[group_name]" },
    builtinAliases: ["群名", "设置群名", "群备注"],
    playerMenu: false,
    staffOnly: true,
  },
] as const;

const CATALOG_BY_ID = new Map<BotCommandId, BotCommandCatalogEntry>(
  BOT_COMMAND_CATALOG.map((entry) => [entry.id, entry]),
);

const CATALOG_BY_RUNTIME_KEY = new Map<string, BotCommandCatalogEntry>(
  BOT_COMMAND_CATALOG.map((entry) => [entry.runtimeKey.toLowerCase(), entry]),
);

const DEFAULT_TOKEN_INDEX = new Map<string, BotCommandCatalogEntry>();
for (const entry of BOT_COMMAND_CATALOG) {
  for (const token of [
    entry.defaultLabel,
    entry.zhDefaultAlias,
    entry.id,
    entry.runtimeKey,
    ...entry.builtinAliases,
  ]) {
    const key = token.trim().toLowerCase();
    if (key && !DEFAULT_TOKEN_INDEX.has(key)) {
      DEFAULT_TOKEN_INDEX.set(key, entry);
    }
  }
}

export function isBotCommandId(value: string): value is BotCommandId {
  return CATALOG_BY_ID.has(value as BotCommandId);
}

export function getBotCommandCatalogEntry(id: BotCommandId): BotCommandCatalogEntry {
  return CATALOG_BY_ID.get(id)!;
}

export function botCommandCatalogEntryByRuntimeKey(runtimeKey: string): BotCommandCatalogEntry | undefined {
  return CATALOG_BY_RUNTIME_KEY.get(runtimeKey.trim().toLowerCase());
}

/** Normalize a command label or alias (strip leading `/` and surrounding whitespace). */
export function normalizeBotCommandToken(raw: string): string {
  return raw.trim().replace(/^\/+/, "").trim();
}

/** Resolve the shop's configured default alias for a command (without leading `/`). */
export function botCommandDisplayLabel(id: BotCommandId, aliases?: BotCommandAliasMap | null): string {
  const custom = aliases?.[id]?.label ? normalizeBotCommandToken(aliases[id]!.label!) : "";
  if (custom) return custom;
  return CATALOG_BY_ID.get(id)?.defaultLabel ?? id;
}

/** Build a batch alias map setting every catalog command's default alias to its Chinese default, preserving extra aliases. */
export function applyChineseDefaultAliases(existing?: BotCommandAliasMap | null): BotCommandAliasMap {
  const next: BotCommandAliasMap = { ...(existing ?? {}) };
  for (const entry of BOT_COMMAND_CATALOG) {
    const prev = next[entry.id];
    next[entry.id] = {
      ...(prev?.aliases && prev.aliases.length > 0 ? { aliases: prev.aliases } : {}),
      label: entry.zhDefaultAlias,
    };
  }
  return next;
}

/** Clear custom default aliases back to canonical defaults while preserving extra aliases. */
export function resetDefaultAliasesToEnglish(existing?: BotCommandAliasMap | null): BotCommandAliasMap {
  const next: BotCommandAliasMap = {};
  if (!existing) return next;
  for (const entry of BOT_COMMAND_CATALOG) {
    const prev = existing[entry.id];
    if (prev?.aliases && prev.aliases.length > 0) {
      next[entry.id] = { aliases: prev.aliases };
    }
  }
  return next;
}

/**
 * Resolve any user-typed command token (custom shop default alias, custom extra alias,
 * canonical English ID, Chinese default alias, or built-in alias) to its catalog entry.
 * Shop-configured labels and aliases take precedence over built-in defaults.
 */
export function resolveBotCommand(
  rawToken: string,
  aliases?: BotCommandAliasMap | null,
): BotCommandCatalogEntry | null {
  const normalized = normalizeBotCommandToken(rawToken).toLowerCase();
  if (!normalized) return null;

  if (aliases) {
    for (const entry of BOT_COMMAND_CATALOG) {
      const rule = aliases[entry.id];
      if (!rule) continue;
      if (rule.label && normalizeBotCommandToken(rule.label).toLowerCase() === normalized) {
        return entry;
      }
      if (rule.aliases?.some((a) => normalizeBotCommandToken(a).toLowerCase() === normalized)) {
        return entry;
      }
    }
  }

  return DEFAULT_TOKEN_INDEX.get(normalized) ?? null;
}

/**
 * Platform-agnostic entity-specific contextual action attached to a bot reply (`Say.actions`),
 * e.g. power on/off for listed devices, table join/leave, quick player actions, or web deep-link CTAs.
 */
export type BotReplyAction = {
  id: string;
  label: string;
  /** Canonical command invocation, e.g. `"/on 舞萌DX"` or `"/上桌 A桌"`. */
  command?: string;
  /** External HTTPS URL for direct jump buttons (e.g. player self-service or merchant dashboard). */
  url?: string;
  /** Visual emphasis: `primary`, `secondary`, `danger`. */
  style?: "primary" | "secondary" | "danger";
  /** Restrict click to admins when `true`. */
  adminOnly?: boolean;
  /** Confirmation prompt before firing (e.g. power off or checkout). */
  confirm?: {
    content: string;
    confirmText?: string;
    cancelText?: string;
  };
};

/** Configurable quick-action button IDs shared between bot settings UI and interactive bot adapters. */
export type BotQuickActionId =
  | "list"
  | "show"
  | "table.list"
  | "login"
  | "logout"
  | "billing"
  | "wallet"
  | "items"
  | "history"
  | "lock"
  | "shop.stock"
  | "events";

export type BotQuickActionSpec = {
  id: BotQuickActionId;
  label: string;
  commandId: BotCommandId;
  style?: "default" | "primary" | "danger";
  requiresEffect?: boolean;
  staffOnly?: boolean;
  confirm?: { content: string; confirmText?: string; cancelText?: string };
};

export const BOT_QUICK_ACTION_CATALOG: readonly BotQuickActionSpec[] = [
  { id: "list", label: "在店名单", commandId: "list", style: "primary" },
  { id: "show", label: "设备状态", commandId: "show" },
  { id: "table.list", label: "桌游桌位", commandId: "table.list" },
  { id: "login", label: "入场打卡", commandId: "login", style: "primary", requiresEffect: true },
  {
    id: "logout",
    label: "退场结账",
    commandId: "logout",
    style: "danger",
    requiresEffect: true,
    confirm: { content: "确认要退场并结账吗？", confirmText: "确认", cancelText: "取消" },
  },
  { id: "billing", label: "预览账单", commandId: "billing", style: "primary" },
  { id: "wallet", label: "钱包余额", commandId: "wallet" },
  { id: "items", label: "拥有物品", commandId: "items" },
  { id: "history", label: "游玩记录", commandId: "history" },
  { id: "lock", label: "门锁密码", commandId: "lock", requiresEffect: true },
  { id: "shop.stock", label: "小卖铺库存", commandId: "shop.stock" },
  { id: "events", label: "近期动态", commandId: "events", staffOnly: true },
];

export const DEFAULT_BOT_QUICK_ACTIONS: readonly BotQuickActionId[] = [
  "list",
  "show",
  "table.list",
  "login",
  "logout",
  "billing",
  "events",
];

const BOT_QUICK_ACTION_ID_SET = new Set<string>(BOT_QUICK_ACTION_CATALOG.map((item) => item.id));

export function isBotQuickActionId(value: string): value is BotQuickActionId {
  return BOT_QUICK_ACTION_ID_SET.has(value);
}
