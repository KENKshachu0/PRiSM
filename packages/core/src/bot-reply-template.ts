import { announcementCatalog, announcementLabel, announcementParamsOf, type AnnouncementParam } from "./shop-events";
import { BOT_COMMAND_CATALOG, resolveBotCommand } from "./bot-command-catalog.js";
import type { BotSceneButtonConfig } from "./bot-adapter-capabilities.js";
import { botMessage, type BotMessage, type BotMessagePlayer } from "./bot-message";

export type BotReplyTemplate = {
  key: string;
  label: string;
  /** Default plain-text template (used when the adapter does not declare Markdown support). */
  text: string;
  /** Default Markdown template (used when the adapter declares `supportsMarkdown: true`). */
  markdownText?: string;
  /** Plain-text list frame used when only a repeating sub-template (e.g. `.item`) is customized under a plain-text adapter. */
  plainListText?: string;
  samples: Record<string, string>;
  required: string[];
  /** When non-empty, at least one of these variables must appear in a customized template. */
  requiredAnyOf?: string[];
  /** Human-readable label for each declared parameter key (shown in template editors). */
  paramLabels?: Record<string, string>;
  /** True for repeating row sub-templates (e.g. `billing.item`, `show.item`) that compose `{items}`. */
  isSubTemplate?: boolean;
};

/** Returns the default template string for the active adapter capability (`supportsMarkdown`). */
export function defaultBotTemplateText(definition: BotReplyTemplate, supportsMarkdown: boolean): string {
  return supportsMarkdown && definition.markdownText ? definition.markdownText : definition.text;
}

type ReplyOptions = {
  markdownText?: string;
  plainListText?: string;
  samples?: Record<string, string>;
  required?: string[];
  requiredAnyOf?: string[];
  paramLabels?: Record<string, string>;
  isSubTemplate?: boolean;
};

const reply = (
  key: string,
  label: string,
  text: string,
  samples: Record<string, string> = {},
  required: string[] = [],
  extra: Omit<ReplyOptions, "samples" | "required"> = {},
): BotReplyTemplate => ({
  key,
  label,
  text,
  ...(extra.markdownText ? { markdownText: extra.markdownText } : {}),
  ...(extra.plainListText ? { plainListText: extra.plainListText } : {}),
  samples,
  required,
  ...(extra.requiredAnyOf ? { requiredAnyOf: extra.requiredAnyOf } : {}),
  ...(extra.paramLabels ? { paramLabels: extra.paramLabels } : {}),
  ...(extra.isSubTemplate ? { isSubTemplate: true } : {}),
});

const block = (
  key: string,
  label: string,
  variable: string,
  sample: string,
  extra: Omit<ReplyOptions, "samples" | "required"> & { extraSamples?: Record<string, string> } = {},
): BotReplyTemplate => {
  const { extraSamples, ...rest } = extra;
  return reply(
    key,
    label,
    `{${variable}}`,
    { [variable]: sample, ...(extraSamples ?? {}) },
    rest.requiredAnyOf ? [] : [variable],
    rest,
  );
};

/**
 * Derived directly from `BOT_COMMAND_CATALOG` so the reply template editor and
 * command catalog share one single source of truth.
 */
export const botReplyCommands: ReadonlyArray<readonly [string, string]> = BOT_COMMAND_CATALOG.map(
  (entry) => [entry.runtimeKey, entry.shortDesc] as const,
);

export const canonicalBotCommand = (name: string): string =>
  resolveBotCommand(name)?.runtimeKey ?? name;

const receiptTemplates = (cmd: "billing" | "logout" | "overwrite"): BotReplyTemplate[] => {
  const defaultTitle = cmd === "billing" ? "【结算账单】" : cmd === "logout" ? "✅ 退场成功 · 结算账单" : "✅ 覆盖结账成功 · 结算账单";
  const mdHeading = cmd === "billing" ? "### 🧾 当前账单" : cmd === "logout" ? "### ✅ 退场结账完成" : "### ✅ 调价结账完成";
  return [
    reply(
      `${cmd}.success`,
      "账单内容",
      "{receipt}",
      {
        receipt: `${defaultTitle}\n玩家：小明\n计费总价：20 猫粮\n扣款后余额：80 猫粮`,
        title: defaultTitle,
        shop: "星光游艺",
        player: "小明",
        playerId: "p_1001",
        total: "20",
        currency: "猫粮",
        balanceBefore: "100",
        balanceAfter: "80",
        ...(cmd !== "billing" ? { paidDelta: "20", freeDelta: "0" } : {}),
        duration: "120 分钟",
        startedAt: "12:00",
        endedAt: "14:00",
        items: "- 普通游玩（120 分钟）：20 猫粮",
        caps: "- 每日封顶：减免 5 猫粮",
      },
      [],
      {
        requiredAnyOf: ["receipt", "total", "items"],
        markdownText: `${mdHeading}\n玩家：**{player}**\n\n{items}\n\n计费总价：**\`{total} {currency}\`**\n余额：{balanceBefore} → **\`{balanceAfter} {currency}\`**`,
        plainListText: `${defaultTitle}\n玩家：{player}\n{items}\n计费总价：{total} {currency}\n扣款后余额：{balanceAfter} {currency}`,
        paramLabels: {
          receipt: "完整系统账单块（快捷引用）",
          title: "账单标题",
          shop: "店铺名称",
          player: "玩家昵称",
          playerId: "玩家 ID",
          total: "计费总价",
          currency: "货币名称",
          balanceBefore: "扣款前余额",
          balanceAfter: "扣款后余额",
          ...(cmd !== "billing" ? { paidDelta: "实付变动", freeDelta: "赠送变动" } : {}),
          duration: "总时长",
          startedAt: "入场时间",
          endedAt: "结账时间",
          items: "计费明细列表（由明细行模板生成）",
          caps: "封顶优惠列表（由封顶行模板生成）",
        },
      },
    ),
    reply(
      `${cmd}.item`,
      "计费明细行",
      "- {plan}（{duration}）：{amount} {currency}",
      {
        plan: "普通游玩",
        period: "全天",
        duration: "120 分钟",
        amount: "20",
        currency: "猫粮",
      },
      [],
      {
        isSubTemplate: true,
        markdownText: "**{plan}**（{duration}）· **{amount} {currency}**",
        paramLabels: {
          plan: "计费方案名",
          period: "时段名称",
          duration: "计费时长",
          amount: "小计金额",
          currency: "货币名称",
        },
      },
    ),
    reply(
      `${cmd}.cap`,
      "封顶优惠行",
      "- {rule}：减免 {saved} {currency}（封顶 {cap} {currency}）",
      {
        rule: "每日封顶",
        saved: "5",
        cap: "50",
        currency: "猫粮",
      },
      [],
      {
        isSubTemplate: true,
        markdownText: "🏷️ **{rule}**：减免 **{saved} {currency}**（封顶 {cap} {currency}）",
        paramLabels: {
          rule: "封顶规则名",
          saved: "减免金额",
          cap: "封顶上限",
          currency: "货币名称",
        },
      },
    ),
  ];
};

export const botReplyTemplates: BotReplyTemplate[] = [
  reply("bind.success", "绑定成功", "绑定成功，请返回网页继续操作", {}, [], {
    markdownText: "### ✅ 绑定成功\n身份已关联，请返回网页继续操作。",
  }),
  reply(
    "login.success",
    "入场成功",
    "✅ 入场成功{stopped}",
    { stopped: "\n结束方案：旧方案", plan: "「音游区」", shop: "星光游艺", player: "小明" },
    ["stopped"],
    {
      markdownText: "### 🟢 入场成功\n已开始计时{stopped}",
      paramLabels: { stopped: "被结束的旧方案提示", plan: "当前入场方案", shop: "店铺名称", player: "玩家昵称" },
    },
  ),
  reply(
    "login.already",
    "已入场",
    "您已在{plan}中，无需重复入场",
    { plan: "「音游区」", shop: "星光游艺", player: "小明" },
    ["plan"],
    {
      markdownText: "### ℹ️ 已在场内\n您已在 {plan} 中，无需重复入场。",
      paramLabels: { plan: "当前方案", shop: "店铺名称", player: "玩家昵称" },
    },
  ),
  block("login.behalf", "代玩家入场", "result", "✅ 已为用户 小明（onebot:12345） 入场成功", {
    markdownText: "### ✅ 代入场成功\n{result}",
  }),
  block("login.behalfAlready", "代玩家重复入场", "result", "用户 小明（onebot:12345） 已在「音游区」中，无需重复入场", {
    markdownText: "### ℹ️ 玩家已在场内\n{result}",
  }),
  reply("login.free", "无需入场", "这里不计费，无需入场", {}, [], {
    markdownText: "### ℹ️ 无需入场\n这里不计费，直接开始游玩即可。",
  }),
  reply(
    "wallet.success",
    "钱包余额",
    "💰 --- 钱包余额 ---\n可用: {balance} {currency} (共 {balance})\n  - 付费: {paid}\n  - 免费: {free}",
    { balance: "100", currency: "猫粮", paid: "80", free: "20", shop: "星光游艺", player: "小明" },
    ["balance", "currency"],
    {
      markdownText: "### 💰 钱包余额\n可用总额：**`{balance} {currency}`**\n付费 **{paid} {currency}** · 赠送 **{free} {currency}**",
      paramLabels: { balance: "可用总额", currency: "货币名称", paid: "付费余额", free: "免费余额", shop: "店铺名称", player: "玩家昵称" },
    },
  ),
  ...receiptTemplates("billing"),
  ...receiptTemplates("logout"),
  ...receiptTemplates("overwrite"),

  // Multi-line list commands: main template + repeating `.item` sub-template
  reply(
    "items.success",
    "物品列表",
    "{result}",
    { result: "🎒 --- 您拥有的物品 ---\n- 免费券 (x1)", shop: "星光游艺", count: "1", items: "- 免费券 (x1)" },
    [],
    {
      requiredAnyOf: ["result", "items"],
      markdownText: "### 🎒 拥有物品\n共 **{count}** 项\n\n{items}",
      plainListText: "🎒 --- 您拥有的物品 ---\n{items}",
      paramLabels: { result: "完整系统列表（快捷引用）", shop: "店铺名称", count: "物品种类数", items: "物品明细列表（由明细行模板生成）" },
    },
  ),
  reply("items.item", "物品明细行", "- {name} (x{quantity}){expiresAt}", { name: "免费券", quantity: "1", expiresAt: "" }, [], {
    isSubTemplate: true,
    markdownText: "- **{name}** ×{quantity}{expiresAt}",
    paramLabels: { name: "物品名称", quantity: "持有数量", expiresAt: "过期时间提示（无则为空）" },
  }),
  reply("items.empty", "没有物品", "您当前没有任何物品。", {}, [], {
    markdownText: "### 🎒 拥有物品\n当前没有任何物品。",
  }),

  reply(
    "history.success",
    "历史记录",
    "{result}",
    { result: "📜 最近 1 条记录：\n- 2026/11/09 12:00 → 14:00 (20 猫粮)", shop: "星光游艺", count: "1", currency: "猫粮", items: "- 2026/11/09 12:00 → 14:00 (20 猫粮)" },
    [],
    {
      requiredAnyOf: ["result", "items"],
      markdownText: "### 📜 游玩记录\n最近 **{count}** 条\n\n{items}",
      plainListText: "📜 最近 {count} 条记录：\n{items}",
      paramLabels: { result: "完整系统列表（快捷引用）", shop: "店铺名称", count: "记录条数", currency: "货币名称", items: "历史明细列表（由明细行模板生成）" },
    },
  ),
  reply("history.item", "历史记录行", "- {startedAt} → {endedAt} ({total} {currency})", { startedAt: "2026/11/09 12:00", endedAt: "14:00", duration: "120 分钟", total: "20", currency: "猫粮" }, [], {
    isSubTemplate: true,
    markdownText: "- `{startedAt}` → `{endedAt}` · **{total} {currency}**",
    paramLabels: { startedAt: "开始时间", endedAt: "结束时间", duration: "时长", total: "消费金额", currency: "货币名称" },
  }),
  reply("history.empty", "没有记录", "暂无历史记录", {}, [], {
    markdownText: "### 📜 游玩记录\n暂无历史记录。",
  }),

  reply(
    "redeem.success",
    "兑换成功",
    "{result}",
    { result: "✅ 兑换成功！您获得了以下物品：\n- 免费券 x1", shop: "星光游艺", count: "1", items: "- 免费券 x1" },
    [],
    {
      requiredAnyOf: ["result", "items"],
      markdownText: "### 🎁 兑换成功\n{items}",
      plainListText: "✅ 兑换成功！您获得了以下物品：\n{items}",
      paramLabels: { result: "完整系统结果（快捷引用）", shop: "店铺名称", count: "获得项数", items: "获得物品列表（由明细行模板生成）" },
    },
  ),
  reply("redeem.item", "兑换物品行", "- {name} x{amount}", { name: "免费券", amount: "1" }, [], {
    isSubTemplate: true,
    markdownText: "- **{name}** ×{amount}",
    paramLabels: { name: "物品/货币名称", amount: "获得数量" },
  }),
  reply("redeem.empty", "未获得物品", "兑换成功，但没有获得任何物品。", {}, [], {
    markdownText: "### 🎁 兑换完成\n兑换成功，但没有获得任何物品。",
  }),

  block("add.success", "增加余额", "result", "✅ 已为用户 小明 增加 免费 10 猫粮", {
    markdownText: "### 💰 余额调整成功\n{result}",
  }),
  block("addx.success", "增加付费余额", "result", "✅ 已为用户 小明 增加 付费 10 猫粮", {
    markdownText: "### 💰 余额调整成功\n{result}",
  }),
  block("del.success", "扣除余额", "result", "✅ 已为用户 小明 扣除 10 猫粮", {
    markdownText: "### 💰 余额调整成功\n{result}",
  }),

  reply(
    "list.success",
    "玩家列表",
    "{result}",
    { result: "[总计 1 人]\n音游区：小明", shop: "星光游艺", count: "1", items: "音游区：小明" },
    [],
    {
      requiredAnyOf: ["result", "items"],
      markdownText: "### 👥 在店名单（共 **{count}** 人）\n{items}",
      plainListText: "[总计 {count} 人]\n{items}",
      paramLabels: { result: "完整系统名单（快捷引用）", shop: "店铺名称", count: "在店总人数", items: "分组名单（由分组行模板生成）" },
    },
  ),
  reply("list.item", "在店分组行", "{group}：{players}", { group: "音游区", players: "小明", count: "1" }, [], {
    isSubTemplate: true,
    markdownText: "- **{group}**（{count} 人）：{players}",
    paramLabels: { group: "资源/方案名", players: "玩家列表", count: "该组人数" },
  }),

  reply(
    "show.success",
    "设备状态",
    "{result}",
    { result: "舞萌：🟢 开机", shop: "星光游艺", count: "1", items: "舞萌：🟢 开机" },
    [],
    {
      requiredAnyOf: ["result", "items"],
      markdownText: "### 🖥️ 设备状态（共 {count} 台）\n{items}",
      plainListText: "{items}",
      paramLabels: { result: "完整系统状态（快捷引用）", shop: "店铺名称", count: "设备总数", items: "设备状态列表（由设备行模板生成）" },
    },
  ),
  reply("show.item", "设备状态行", "{device}：{status}{detail}", { device: "舞萌", status: "🟢 开机", detail: "" }, [], {
    isSubTemplate: true,
    markdownText: "{device} · {status}{detail}",
    paramLabels: { device: "设备名称", status: "状态标签", detail: "附加信息（如空调温度）" },
  }),

  reply(
    "麻将列表.success",
    "桌位列表",
    "{result}",
    { result: "🎲 桌游桌列表（1 桌）\n- 桌游 A 桌｜空闲", shop: "星光游艺", count: "1", items: "- 桌游 A 桌｜空闲" },
    [],
    {
      requiredAnyOf: ["result", "items"],
      markdownText: "### 🀄 桌游桌位（共 {count} 桌）\n{items}",
      plainListText: "🎲 桌游桌列表（{count} 桌）\n{items}",
      paramLabels: { result: "完整系统桌位表（快捷引用）", shop: "店铺名称", count: "桌游桌数量", items: "桌位明细列表（由桌位行模板生成）" },
    },
  ),
  reply("麻将列表.item", "桌位明细行", "- {table}｜{status}（{seated}/{capacity}）{players}", { table: "桌游 A 桌", status: "空闲", seated: "0", capacity: "4", players: "" }, [], {
    isSubTemplate: true,
    markdownText: "{table}（{seated}/{capacity}）· {status}{players}",
    paramLabels: { table: "桌游桌名称", status: "当前状态", seated: "已入座人数", capacity: "满桌人数", players: "入座玩家" },
  }),

  block("上桌.success", "加入桌位", "result", "已加入 桌游 A 桌，当前 1/4 人，满 4 人开始计费。", {
    markdownText: "### 🀄 入座成功\n{result}",
  }),
  block("下桌.success", "离开桌位", "result", "已离开 桌游 A 桌，桌游计费已停止。\n仍在计费：音游区", {
    markdownText: "### 🀄 已下桌\n{result}",
  }),

  reply(
    "events.success",
    "近期动态",
    "{result}",
    { result: "📋 店铺 · 近期动态（最近 1 条）\n14:22 入场 · 小明", shop: "星光游艺", count: "1", items: "14:22 入场 · 小明" },
    [],
    {
      requiredAnyOf: ["result", "items"],
      markdownText: "### 📋 近期动态（最近 {count} 条）\n{items}",
      plainListText: "📋 {shop} · 近期动态（最近 {count} 条）\n{items}",
      paramLabels: { result: "完整系统动态（快捷引用）", shop: "店铺名称", count: "动态条数", items: "动态明细列表（由动态行模板生成）" },
    },
  ),
  reply("events.item", "动态明细行", "{time} {title} · {summary}", { time: "14:22", title: "入场", summary: "小明" }, [], {
    isSubTemplate: true,
    markdownText: "- `{time}` **{title}** · {summary}",
    paramLabels: { time: "发生时间", title: "事件标题", summary: "事件摘要" },
  }),

  block("group.name.success", "群备注设置", "result", "已将当前群备注设为「玩家群」", {
    markdownText: "### ✅ 群备注已更新\n{result}",
  }),

  reply(
    "库存.success",
    "库存列表",
    "{result}",
    { result: "📦 小卖铺库存\n【前台小卖铺】\n- 可乐：12\n- 薯片：已售罄", shop: "星光游艺", count: "2", items: "- 前台小卖铺 · 可乐：12" },
    [],
    {
      requiredAnyOf: ["result", "items"],
      markdownText: "### 📦 小卖铺库存\n{items}",
      plainListText: "📦 小卖铺库存\n{items}",
      paramLabels: { result: "完整系统库存（快捷引用）", shop: "店铺名称", count: "商品数量", items: "库存明细列表（由商品行模板生成）" },
    },
  ),
  reply("库存.item", "库存商品行", "- {kiosk} · {product}：{stock}", { kiosk: "前台小卖铺", product: "可乐", stock: "12" }, [], {
    isSubTemplate: true,
    markdownText: "- **{product}**（{kiosk}）：**{stock}**",
    paramLabels: { kiosk: "小卖铺名称", product: "商品名称", stock: "当前库存" },
  }),
  block("库存.empty", "没有小卖铺", "result", "本店还没有小卖铺", {
    markdownText: "### 📦 小卖铺库存\n{result}",
  }),
  block("补货.success", "补货成功", "result", "✅ 前台小卖铺「可乐」补货 +12，现有 15 件", {
    markdownText: "### ✅ 补货成功\n{result}",
  }),

  ...[
    ["on", "✅ {device} 启动成功", "### 🟢 设备已开启\n**{device}** 电源启动成功"],
    ["off", "🛑 {device} 关闭成功", "### 🛑 设备已关闭\n**{device}** 电源已关闭"],
    ["keep", "✅ {device} 已延迟关机", "### ⏱️ 已延迟关机\n**{device}** 已延长运行时间"],
    ["coin", "🪙 {device} 投币成功（{count} 币）", "### 🪙 投币成功\n**{device}** 已投币 **{count}** 枚"],
    ["scan", "💳 {device} 刷卡成功", "### 💳 刷卡成功\n**{device}** 虚拟刷卡已完成"],
  ].map(([key, text, md]) =>
    reply(
      `${key}.success`,
      "操作成功",
      text!,
      key === "coin" ? { device: "舞萌", count: "2" } : { device: "舞萌" },
      key === "coin" ? ["device", "count"] : ["device"],
      { markdownText: md! },
    ),
  ),
  block("lock.success", "开门结果／临时密码", "result", "🔑 临时门锁密码：123456\n有效期：3 分钟", {
    markdownText: "### 🔑 临时开门密码\n{result}",
  }),
  block("lock.error", "开门失败", "reason", "🔑 开门失败，设备未连接", {
    markdownText: "### ⚠️ 开门失败\n{reason}",
  }),
  ...botReplyCommands.flatMap(([key]) => [
    block(`${key}.notice`, "参数／权限提示", "reason", "请指定玩家", {
      markdownText: "### ℹ️ 提示\n{reason}",
    }),
    ...(key === "lock"
      ? []
      : [
          block(`${key}.error`, "操作失败", "reason", "操作失败，玩家未入场", {
            markdownText: "### ⚠️ 操作未完成\n{reason}",
          }),
        ]),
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
  const markdownText = `### 📢 ${label}\n${text}`;
  return { key, label, text, markdownText, samples, required, paramLabels };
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

/**
 * Rejects HTML/Koishi chat element tags (e.g. `<at id='all'/>`, `<img ...>`), while
 * allowing Markdown syntax (`#`, `**`, `> ` blockquotes) and safe QQ inline command tags
 * (`<qqbot-cmd-input ... />` and `<qqbot-cmd-enter ... />`).
 */
const DISALLOWED_TAG_RE = /<(?!\/?qqbot-cmd-(?:input|enter)\b)[/!?A-Za-z][^>]*>/;

/** Only named placeholders; no executable expressions or disallowed chat element markup. */
export function botReplyTemplateError(key: string, text: string): string | null {
  const definition = botReplyTemplates.find(item => item.key === key) ?? botAnnouncementTemplates.find(item => item.key === key);
  if (!definition) return "未知回复场景";
  if (text.length > 2000) return "回复模板最多 2000 字";
  if (!text.trim()) return null;
  if (DISALLOWED_TAG_RE.test(text)) return "回复模板不支持消息标签";
  const variables = [...text.matchAll(/\{([^{}]*)\}/g)].map(match => match[1]!);
  if (/[{}]/.test(text.replace(/\{[^{}]*\}/g, ""))) return "变量括号不完整";
  const unknown = variables.find(variable => !Object.hasOwn(definition.samples, variable));
  if (unknown !== undefined) return `未知变量：{${unknown}}`;
  const missing = definition.required.find(variable => !variables.includes(variable));
  if (missing) return `需要保留 {${missing}}`;
  if (definition.requiredAnyOf?.length && !definition.requiredAnyOf.some(variable => variables.includes(variable))) {
    return `至少需要保留 ${definition.requiredAnyOf.map((v) => `{${v}}`).join(" / ")} 之一`;
  }
  return null;
}

export function renderBotReplyTemplate(
  key: string, templates: Record<string, string> | undefined, fallback: BotMessage,
  values: Record<string, string | BotMessagePlayer | BotMessage> = {},
): BotMessage {
  const text = templates?.[key];
  if (!text?.trim() || botReplyTemplateError(key, text)) return fallback;
  return substituteBotTemplateText(text, values, fallback);
}

/** Substitutes `{var}` placeholders into a template string, preserving `BotMessage` / `BotMessagePlayer` segments. */
export function substituteBotTemplateText(
  text: string,
  values: Record<string, string | BotMessagePlayer | BotMessage> = {},
  fallback?: BotMessage,
): BotMessage {
  const parts: Array<string | BotMessagePlayer | BotMessage> = [];
  let start = 0;
  for (const match of text.matchAll(/\{([^{}]*)\}/g)) {
    const value = values[match[1]!];
    if (value === undefined) return fallback ?? botMessage(text);
    parts.push(text.slice(start, match.index), value);
    start = match.index! + match[0].length;
  }
  return botMessage(...parts, text.slice(start));
}

/** Role of a Bot reply group: determines both command handling and QQ command panel tier. */
export type BotReplyGroupRole = "player" | "admin" | "disabled";

/** Per-group command reply configuration, mirroring `AnnouncementGroup` destinations. */
export type BotReplyGroup = {
  id: string;
  name: string;
  /** Group role: `player` (standard menu), `admin` (full staff+player menu), `disabled` (mute bot commands in this chat). */
  role?: BotReplyGroupRole;
  /** Target groups/chats (`onebot:42`, `onebot:private:10001`). Use `["*"]` to match any chat not matched specifically. */
  to: readonly string[];
  /** Command reply templates for this group, overriding bot-level `replyTemplates`. */
  templates: Readonly<Record<string, string>>;
  /** Optional per-scene custom button configs for this group, overriding bot-level `replyButtons`. */
  buttons?: Readonly<Record<string, BotSceneButtonConfig>>;
  /** When true, commands in these chats ignore player privacy mode (e.g. `/list`). */
  ignorePrivacyMode?: boolean;
};

export function normalizeBotReplyChannel(channel: string, provider?: string): string {
  const trimmed = channel.trim();
  if (provider && trimmed.startsWith("private:")) return `${provider}:${trimmed}`;
  if (trimmed.startsWith("qqbot:group:")) return `qqbot:${trimmed.slice("qqbot:group:".length).trim()}`;
  return trimmed;
}

export type ResolvedBotReplyTarget = {
  allowed: boolean;
  group: BotReplyGroup | null;
  role: BotReplyGroupRole;
  templates: Record<string, string>;
  buttons?: Record<string, BotSceneButtonConfig>;
  ignorePrivacyMode: boolean;
};

/** Resolves whether a chat/channel is allowed for command replies and which role, templates, buttons & privacy override apply. */
export function resolveBotReplyTarget(
  config: {
    replyTemplates?: Readonly<Record<string, string>>;
    replyButtons?: Readonly<Record<string, BotSceneButtonConfig>>;
    replyGroups?: readonly BotReplyGroup[];
  },
  channel: string,
  provider?: string,
): ResolvedBotReplyTarget {
  const groups = config.replyGroups ?? [];
  const baseTemplates = config.replyTemplates ?? {};
  const baseButtons = config.replyButtons ?? {};
  const withButtons = (merged: Record<string, BotSceneButtonConfig>) =>
    Object.keys(merged).length > 0 ? { buttons: merged } : {};
  if (!groups.length) {
    return {
      allowed: true,
      group: null,
      role: "player",
      templates: { ...baseTemplates },
      ...withButtons({ ...baseButtons }),
      ignorePrivacyMode: false,
    };
  }
  const normalized = normalizeBotReplyChannel(channel, provider);
  const candidates = new Set([channel.trim(), normalized].filter(Boolean));
  const exact = groups.find((group) =>
    group.to.some((target) => candidates.has(normalizeBotReplyChannel(target, provider)) || candidates.has(target.trim())),
  );
  const wildcard = groups.find((group) => group.to.some((target) => target.trim() === "*"));
  const matched = exact ?? wildcard ?? null;
  if (!matched) {
    return {
      allowed: false,
      group: null,
      role: "disabled",
      templates: { ...baseTemplates },
      ...withButtons({ ...baseButtons }),
      ignorePrivacyMode: false,
    };
  }
  const role: BotReplyGroupRole = matched.role ?? "player";
  if (role === "disabled") {
    return {
      allowed: false,
      group: matched,
      role: "disabled",
      templates: { ...baseTemplates },
      ...withButtons({ ...baseButtons }),
      ignorePrivacyMode: false,
    };
  }
  return {
    allowed: true,
    group: matched,
    role,
    templates: { ...baseTemplates, ...matched.templates },
    ...withButtons({ ...baseButtons, ...(matched.buttons ?? {}) }),
    ignorePrivacyMode: !!matched.ignorePrivacyMode,
  };
}
