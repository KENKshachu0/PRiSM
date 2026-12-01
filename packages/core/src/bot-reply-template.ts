import { announcementCatalog, announcementLabel, announcementParamsOf, type AnnouncementParam } from "./shop-events";
import { botMessage, type BotMessage, type BotMessagePlayer } from "./bot-message";

export type BotReplyTemplate = {
  key: string;
  label: string;
  text: string;
  samples: Record<string, string>;
  required: string[];
  /** Human-readable label for each declared parameter key (shown in template editors). */
  paramLabels?: Record<string, string>;
};

const reply = (key: string, label: string, text: string, samples: Record<string, string> = {}, required: string[] = []): BotReplyTemplate =>
  ({ key, label, text, samples, required });
// shortcut: complex replies keep system blocks; expose individual fields when merchants need to edit their contents.
const block = (key: string, label: string, variable: string, sample: string) =>
  reply(key, label, `{${variable}}`, { [variable]: sample }, [variable]);

export const botReplyCommands = [
  ["bind", "绑定"], ["login", "入场"], ["logout", "退场"], ["billing", "账单"],
  ["wallet", "钱包"], ["items", "物品"], ["history", "历史记录"], ["redeem", "兑换"],
  ["add", "增加余额"], ["addx", "增加付费余额"], ["del", "扣除余额"], ["overwrite", "调价结账"],
  ["list", "查人"], ["show", "设备状态"], ["麻将列表", "桌游列表"],
  ["上桌", "上桌"], ["下桌", "下桌"], ["lock", "开门"], ["on", "开机"],
  ["off", "关机"], ["keep", "延迟关机"], ["coin", "投币"], ["scan", "刷卡"],
  ["库存", "小卖铺库存"], ["补货", "小卖铺补货"],
] as const;

export const canonicalBotCommand = (name: string): string =>
  ({ "prism.bind": "bind", "入场": "login", table: "上桌", mahjong: "上桌", "桌游列表": "麻将列表" } as Record<string, string>)[name] ?? name;

export const botReplyTemplates: BotReplyTemplate[] = [
  reply("bind.success", "绑定成功", "绑定成功，请返回网页继续操作"),
  reply("login.success", "入场成功", "✅ 入场成功{stopped}", { stopped: "\n结束方案：旧方案" }, ["stopped"]),
  reply("login.already", "已入场", "您已在{plan}中，无需重复入场", { plan: "「音游区」" }, ["plan"]),
  block("login.behalf", "代玩家入场", "result", "✅ 已为用户 小明（onebot:12345） 入场成功"),
  block("login.behalfAlready", "代玩家重复入场", "result", "用户 小明（onebot:12345） 已在「音游区」中，无需重复入场"),
  reply("login.free", "无需入场", "这里不计费，无需入场"),
  reply("wallet.success", "钱包余额", "💰 --- 钱包余额 ---\n可用: {balance} {currency} (共 {balance})\n  - 付费: {paid}\n  - 免费: {free}", { balance: "100", currency: "猫粮", paid: "80", free: "20" }, ["balance", "currency"]),
  ...["billing", "logout", "overwrite"].map(key => block(`${key}.success`, "账单内容", "receipt", "【结算账单】\n玩家：小明\n计费总价：20猫粮\n扣款后余额：80猫粮")),
  ...[["items", "物品列表", "🎒 --- 您拥有的物品 ---\n- 免费券 (x1)"], ["history", "历史记录", "📜 最近 1 条记录：\n- 2026/11/09 12:00 → 14:00 (20 猫粮)"], ["redeem", "兑换成功", "✅ 兑换成功！您获得了以下物品：\n- 免费券 x1"], ["add", "增加余额", "✅ 已为用户 小明 增加 免费 10 猫粮"], ["addx", "增加付费余额", "✅ 已为用户 小明 增加 付费 10 猫粮"], ["del", "扣除余额", "✅ 已为用户 小明 扣除 10 猫粮"], ["list", "玩家列表", "[总计 1 人]\n音游区：小明"], ["show", "设备状态", "舞萌：🟢 开机"], ["麻将列表", "桌位列表", "🎲 桌游桌列表（1 桌）\n- 桌游 A 桌｜空闲"], ["上桌", "加入桌位", "已加入 桌游 A 桌，当前 1/4 人，满 4 人开始计费。"], ["下桌", "离开桌位", "已离开 桌游 A 桌，桌游计费已停止。\n仍在计费：音游区"]].map(([key, label, sample]) => block(`${key}.success`, label!, "result", sample!)),
  block("库存.success", "库存列表", "result", "📦 小卖铺库存\n【前台小卖铺】\n- 可乐：12\n- 薯片：已售罄"),
  block("库存.empty", "没有小卖铺", "result", "本店还没有小卖铺"),
  block("补货.success", "补货成功", "result", "✅ 前台小卖铺「可乐」补货 +12，现有 15 件"),
  reply("items.empty", "没有物品", "您当前没有任何物品。"),
  reply("history.empty", "没有记录", "暂无历史记录"),
  reply("redeem.empty", "未获得物品", "兑换成功，但没有获得任何物品。"),
  ...[["on", "✅ {device} 启动成功"], ["off", "🛑 {device} 关闭成功"], ["keep", "✅ {device} 已延迟关机"], ["coin", "🪙 {device} 投币成功（{count} 币）"], ["scan", "💳 {device} 刷卡成功"]].map(([key, text]) => reply(`${key}.success`, "操作成功", text!, key === "coin" ? { device: "舞萌", count: "2" } : { device: "舞萌" }, key === "coin" ? ["device", "count"] : ["device"])),
  block("lock.success", "开门结果／临时密码", "result", "🔑 临时门锁密码：123456\n有效期：3 分钟"),
  block("lock.error", "开门失败", "reason", "🔑 开门失败，设备未连接"),
  ...botReplyCommands.flatMap(([key]) => [
    block(`${key}.notice`, "参数／权限提示", "reason", "请指定玩家"),
    ...(key === "lock" ? [] : [block(`${key}.error`, "操作失败", "reason", "操作失败，玩家未入场")]),
  ]),
];

function buildAnnouncementTemplate(
  key: string,
  label: string,
  text: string,
  params: Readonly<Record<string, AnnouncementParam>>,
): BotReplyTemplate {
  const samples: Record<string, string> = {};
  const paramLabels: Record<string, string> = {};
  const required: string[] = [];
  for (const [paramKey, param] of Object.entries(params)) {
    samples[paramKey] = param.sample;
    paramLabels[paramKey] = param.label;
    if (param.required) required.push(paramKey);
  }
  return { key, label, text, samples, required, paramLabels };
}

/**
 * Derive all Bot announcement templates directly from the self-describing
 * event registry (`announcementCatalog`), supporting single-template events
 * and multi-variant notices (`entry.variants`).
 */
export const botAnnouncementTemplates: BotReplyTemplate[] = announcementCatalog.flatMap((entry) => {
  if (entry.variants?.length) {
    return entry.variants.map((variant) =>
      buildAnnouncementTemplate(
        `announce.${entry.key}.${variant.suffix}`,
        variant.label,
        variant.text,
        variant.params ?? entry.params,
      ),
    );
  }
  return [
    buildAnnouncementTemplate(
      `announce.${entry.key}.message`,
      announcementLabel(entry.key),
      entry.text,
      announcementParamsOf(entry.key),
    ),
  ];
});

/** Only named placeholders; no executable expressions or chat element markup. */
export function botReplyTemplateError(key: string, text: string): string | null {
  const definition = botReplyTemplates.find(item => item.key === key) ?? botAnnouncementTemplates.find(item => item.key === key);
  if (!definition) return "未知回复场景";
  if (text.length > 2000) return "回复模板最多 2000 字";
  if (!text.trim()) return null;
  if (/[<>]/.test(text)) return "回复模板仅支持纯文本，不支持消息标签";
  const variables = [...text.matchAll(/\{([^{}]*)\}/g)].map(match => match[1]!);
  if (/[{}]/.test(text.replace(/\{[^{}]*\}/g, ""))) return "变量括号不完整";
  const unknown = variables.find(variable => !Object.hasOwn(definition.samples, variable));
  if (unknown !== undefined) return `未知变量：{${unknown}}`;
  const missing = definition.required.find(variable => !variables.includes(variable));
  return missing ? `需要保留 {${missing}}` : null;
}

export function renderBotReplyTemplate(
  key: string, templates: Record<string, string> | undefined, fallback: BotMessage,
  values: Record<string, string | BotMessagePlayer | BotMessage> = {},
): BotMessage {
  const text = templates?.[key];
  if (!text?.trim() || botReplyTemplateError(key, text)) return fallback;
  const parts: Array<string | BotMessagePlayer | BotMessage> = [];
  let start = 0;
  for (const match of text.matchAll(/\{([^{}]*)\}/g)) {
    const value = values[match[1]!];
    if (value === undefined) return fallback;
    parts.push(text.slice(start, match.index), value);
    start = match.index! + match[0].length;
  }
  return botMessage(...parts, text.slice(start));
}

/** Per-group command reply configuration, mirroring `AnnouncementGroup` destinations. */
export type BotReplyGroup = {
  id: string;
  name: string;
  /** Target groups/chats (`onebot:42`, `onebot:private:10001`). Use `["*"]` to match any chat not matched specifically. */
  to: readonly string[];
  /** Command reply templates for this group, overriding bot-level `replyTemplates`. */
  templates: Readonly<Record<string, string>>;
  /** When true, commands in these chats ignore player privacy mode (e.g. `/list`). */
  ignorePrivacyMode?: boolean;
};

export function normalizeBotReplyChannel(channel: string, provider?: string): string {
  const trimmed = channel.trim();
  if (provider && trimmed.startsWith("private:")) return `${provider}:${trimmed}`;
  return trimmed;
}

export type ResolvedBotReplyTarget = {
  allowed: boolean;
  group: BotReplyGroup | null;
  templates: Record<string, string>;
  ignorePrivacyMode: boolean;
};

/** Resolves whether a chat/channel is allowed for command replies and which templates & privacy override apply. */
export function resolveBotReplyTarget(
  config: { replyTemplates?: Readonly<Record<string, string>>; replyGroups?: readonly BotReplyGroup[] },
  channel: string,
  provider?: string,
): ResolvedBotReplyTarget {
  const groups = config.replyGroups ?? [];
  const baseTemplates = config.replyTemplates ?? {};
  if (!groups.length) {
    return {
      allowed: true,
      group: null,
      templates: { ...baseTemplates },
      ignorePrivacyMode: false,
    };
  }
  const normalized = normalizeBotReplyChannel(channel, provider);
  const candidates = new Set([channel.trim(), normalized].filter(Boolean));
  const exact = groups.find((group) => group.to.some((target) => candidates.has(target.trim())));
  const wildcard = groups.find((group) => group.to.some((target) => target.trim() === "*"));
  const matched = exact ?? wildcard ?? null;
  if (!matched) {
    return {
      allowed: false,
      group: null,
      templates: { ...baseTemplates },
      ignorePrivacyMode: false,
    };
  }
  return {
    allowed: true,
    group: matched,
    templates: { ...baseTemplates, ...matched.templates },
    ignorePrivacyMode: !!matched.ignorePrivacyMode,
  };
}
