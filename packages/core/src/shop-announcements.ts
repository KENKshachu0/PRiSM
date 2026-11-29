/**
 * What a shop's bots may say, named by the events themselves.
 *
 * The platform keeps two kinds of event apart, and so does this catalog:
 *
 * - an **attempt**: someone (or the platform's own rule) asked for something,
 *   and how that went: sent (the hardware took it), refused (the shop's rules
 *   said no) or failed (the hardware did not answer, or said no);
 * - a **fact**: something that happened, as the shop's hardware or its books
 *   say: a machine came on, a game took a card, a bill was settled.
 *
 * They are never tied together: a machine can come on with nobody asking, and
 * a request can be taken without the machine coming on. A shop that wants
 * "the machine came on" listens for the fact; one that wants "this player
 * switched it on" listens for the attempt. Each key is the event's own type
 * (`power.on.sent`, `card.consumed`), or a named slice of one where the shop
 * thinks of it as its own thing (`power.off.idle.sent`, `climate.off.idle.sent`,
 * `coin.auto.sent`).
 *
 * Notices are neither: the platform's own warnings (an idle power-off ahead,
 * a deployment).
 */

export type AnnouncementTopic = "power" | "card" | "coin" | "billing" | "facility" | "host" | "system";
export type AnnouncementKind = "attempt" | "fact" | "notice";
export type AttemptOutcome = "sent" | "refused" | "failed";

/** The topics a shop finds its announcements under, in order. */
export const announcementTopics: ReadonlyArray<{ topic: AnnouncementTopic; label: string }> = [
  { topic: "power", label: "开关机" },
  { topic: "card", label: "刷卡与上机" },
  { topic: "coin", label: "投币" },
  { topic: "billing", label: "账单" },
  { topic: "facility", label: "门禁与环境" },
  { topic: "host", label: "主机与硬件" },
  { topic: "system", label: "其他" },
];

export const attemptOutcomes: ReadonlyArray<{ outcome: AttemptOutcome; label: string }> = [
  { outcome: "sent", label: "已发出" },
  { outcome: "refused", label: "被拒绝" },
  { outcome: "failed", label: "失败" },
];

/**
 * One thing a shop may listen for. `text` is what is said unless the shop
 * wrote its own; `{…}` are filled in from the event (`announcementSamples`
 * lists them). An attempt's outcomes are separate entries sharing `action`.
 */
export type AnnouncementEntry = {
  key: string;
  topic: AnnouncementTopic;
  kind: AnnouncementKind;
  /** What the shop calls it; an attempt's outcome adds its own word. */
  label: string;
  /** For an attempt: what was asked for, and how it went. */
  action?: string;
  outcome?: AttemptOutcome;
  text: string;
  /** What a fact needs from the shop's hardware to be known at all. */
  needs?: string;
};

const attempt = (topic: AnnouncementTopic, action: string, label: string, texts: Partial<Record<AttemptOutcome, string>>): AnnouncementEntry[] =>
  attemptOutcomes.filter(({ outcome }) => texts[outcome]).map(({ outcome }) => ({
    key: `${action}.${outcome}`, topic, kind: "attempt", label, action, outcome, text: texts[outcome]!,
  }));
const fact = (topic: AnnouncementTopic, key: string, label: string, text: string, needs?: string): AnnouncementEntry =>
  ({ key, topic, kind: "fact", label, text, ...(needs ? { needs } : {}) });
const notice = (topic: AnnouncementTopic, key: string, label: string, text: string): AnnouncementEntry =>
  ({ key, topic, kind: "notice", label, text });

/** Refused and failed read alike for every attempt: who, what, and why. */
const refused = (what: string) => `⛔ {player} {where}${what}被拒绝：{reason}`;
const failed = (what: string) => `⚠️ {player} {where}${what}没有成功：{reason}`;

export const announcementCatalog: readonly AnnouncementEntry[] = [
  ...attempt("power", "power.on", "开机", {
    sent: "✅ {player} {where}开启了 {device}", refused: refused("开机"), failed: failed("开启 {device} "),
  }),
  ...attempt("power", "power.off", "关机", {
    sent: "🛑 {player} {where}关闭了 {device}", refused: refused("关机"), failed: failed("关闭 {device} "),
  }),
  ...attempt("power", "power.keep", "延迟关机", {
    sent: "⏳ {player} {where}延迟了 {device} 的自动关机", refused: refused("延迟关机"), failed: failed("延迟 {device} 关机"),
  }),
  ...attempt("power", "power.off.idle", "闲置自动关机", { sent: "💤 {device} 闲置，已自动关机" }),
  fact("power", "power.changed.on", "设备开机", "✅ {device} 已开机", "Home Assistant 实时连接"),
  fact("power", "power.changed.off", "设备关机", "🛑 {device} 已关机", "Home Assistant 实时连接"),
  notice("power", "idle.reminder", "闲置关机提醒", "{devices} 闲置中，{minutes} 分钟后关机"),

  ...attempt("card", "aime.scan", "虚拟刷卡", {
    sent: "💳 {player} {where}给 {device} 虚拟刷卡", refused: refused("虚拟刷卡"), failed: failed("给 {device} 虚拟刷卡"),
  }),
  fact("card", "card.consumed", "刷卡", "💳 {player} 在 {device} {verb}", "直连的 HINATA IO"),
  fact("card", "occupancy.started", "上机", "🎮 {player} 在 {device} 上机"),
  fact("card", "card.bound", "添加卡片", "💳 {player} 添加了一张 {card} 卡"),

  ...attempt("coin", "coin", "投币", {
    sent: "🪙 {player} {where}给 {device} 投币", refused: refused("投币"), failed: failed("给 {device} 投币"),
  }),
  ...attempt("coin", "coin.auto", "自动投币", { sent: "🪙 {player} 刷卡后，{device} 自动投了一枚币" }),
  ...attempt("coin", "key.press", "机台按键", {
    sent: "⌨️ {player} {where}按下了 {device} 的按键", refused: refused("按机台按键"), failed: failed("按下 {device} 按键"),
  }),
  fact("coin", "cabinet.coin", "机台入币", "🪙 {device} 投币 {coins} 个，当前 {credit} 币", "直连的 HINATA IO"),
  fact("coin", "cabinet.consumed", "开局扣币", "🎮 {device} 开局消耗 {credits} 币，剩余 {credit} 币", "直连的 HINATA IO"),
  fact("coin", "cabinet.reset", "投币计数清零", "🧾 {device} 投币计数已清零", "直连的 HINATA IO"),

  ...attempt("billing", "entry", "入场", { refused: refused("入场") }),
  ...attempt("billing", "checkout", "结账", { refused: "{bill}" }),
  ...attempt("billing", "wallet.adjust", "调整余额", { refused: refused("调整余额") }),
  ...attempt("billing", "redeem", "兑换", { refused: refused("兑换") }),
  fact("billing", "session.started", "入场", "🚪 {player} {where}入场"),
  fact("billing", "session.stopped", "停止计费", "⏹ {player} 停止了一项计费"),
  fact("billing", "checkout.settled", "结账", "{bill}"),
  fact("billing", "wallet.adjusted", "调整余额", "💰 {player} 余额调整 {amount}"),
  fact("billing", "gift.purchased", "自助礼物待核账", "{bill}"),
  fact("billing", "assets.adjusted", "调整资产", "🎒 {player} 的资产有调整"),
  fact("billing", "gift.redeemed", "兑换礼物", "🎁 {player} 兑换了礼物"),
  fact("billing", "order.created", "商品下单", "🛒 {player} {where}购买了 {item}"),
  fact("billing", "order.fulfilled", "订单交付", "✅ {player} 的订单「{item}」已交付"),
  fact("billing", "order.cancelled", "订单取消", "❌ {player} 的订单「{item}」已取消"),

  ...attempt("facility", "door.open", "开门", {
    sent: "🔑 {player} {where}打开了 {device}", refused: refused("开门"), failed: failed("打开 {device} "),
  }),
  ...attempt("facility", "climate.on", "开启空调", {
    sent: "❄️ {player} {where}开启了 {device}", refused: refused("开启空调"), failed: failed("开启 {device} "),
  }),
  ...attempt("facility", "climate.off", "关闭空调", {
    sent: "🛑 {player} {where}关闭了 {device}", refused: refused("关闭空调"), failed: failed("关闭 {device} "),
  }),
  ...attempt("facility", "climate.set_temperature", "空调调温", {
    sent: "🌡️ {player} {where}调整了 {device} 温度", refused: refused("调整温度"), failed: failed("调整 {device} 温度"),
  }),
  ...attempt("facility", "climate.off.idle", "闲置自动关空调", { sent: "💤 {device} 空调已自动关闭" }),
  fact("facility", "seat.joined", "桌游上桌", "🎲 {player} {where}加入了 {device}"),
  fact("facility", "seat.left", "桌游下桌", "🎲 {player} {where}离开了 {device}"),

  ...attempt("host", "host.switch", "切换游戏", {
    sent: "🕹️ {player} {where}将 {device} 切换至 {program}", failed: failed("切换 {device} 游戏"),
  }),
  ...attempt("host", "host.reboot", "软重启", {
    sent: "🔁 {player} {where}软重启了 {device} 主机", failed: failed("软重启 {device} 主机"),
  }),
  ...attempt("host", "host.shutdown", "软关机", {
    sent: "📴 {player} {where}将 {device} 主机软关机", failed: failed("软关机 {device} 主机"),
  }),
  fact("host", "download.completed", "远程下载完成", "📥 {device} 下载完成：{title}（{summary}）", "PRiSM Launcher"),
  fact("host", "download.failed", "远程下载失败", "⚠️ {device} 下载「{title}」失败：{reason}", "PRiSM Launcher"),
  fact("host", "download.captcha_required", "下载需要滑块验证", "🧩 {device} 下载「{title}」触发滑块验证，请前往商户后台完成验证", "PRiSM Launcher"),
  fact("host", "archive.completed", "文件解包完成", "📦 {device} 解包完成：{title}（{summary}）", "PRiSM Launcher"),
  fact("host", "archive.failed", "文件解包失败", "⚠️ {device} 解包「{title}」失败：{reason}", "PRiSM Launcher"),
  fact("host", "host.maintenance.entered", "机台进入维护", "🛠 {device} 已进入维护模式，自动启动与崩溃拉起已暂停", "PRiSM Launcher"),
  fact("host", "host.maintenance.exited", "机台结束维护", "✅ {device} 已结束维护，游戏自动守护已恢复", "PRiSM Launcher"),
  fact("host", "game.restarted", "游戏自动重启", "🔄 {device} 的游戏已退出，Launcher 已自动重新启动 {program}", "PRiSM Launcher"),
  fact("host", "reader.connected", "读卡器接入", "🔌 {device} 的读卡器已接入", "直连的 HINATA IO"),
  fact("host", "reader.disconnected", "读卡器断开", "⚠️ {device} 的读卡器已断开", "直连的 HINATA IO"),
  fact("host", "node.online", "硬件节点上线", "🟢 {device} 的 {nodeKind} 已上线", "直连的硬件节点"),
  fact("host", "node.offline", "硬件节点离线", "🔴 {device} 的 {nodeKind} 已离线", "直连的硬件节点"),

  notice("system", "platform.maintenance", "系统维护", "🛠 {minutes} 分钟后开始后端维护，预计 {expected} 分钟内完成，期间暂停服务"),
];

/** Example values for every `{…}` an announcement may use, for previews and checks. */
export const announcementSamples: Readonly<Record<string, string>> = {
  player: "小明", device: "舞萌", where: "在扫码页", reason: "玩家未入场", amount: "+20", coins: "2", credits: "1", credit: "3",
  card: "Aime", verb: "刷卡", devices: "舞萌、中二", minutes: "5", expected: "3",
  item: "冰美式", title: "游戏更新包", summary: "2 个文件，128.5 MB", program: "music", nodeKind: "PRiSM Launcher",
  bill: "🧾 结算账单\n玩家：小明\n游玩时长：1小时｜计价：20元",
};

/**
 * Where one entry's example reads differently from the rest: each refusal or
 * failure with a reason it really meets, and a refused checkout with the bill
 * it was short of rather than a settled one.
 */
const sampleOverrides: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "power.on.failed": { reason: "设备没有响应" },
  "power.off.failed": { reason: "设备没有响应" },
  "power.keep.failed": { reason: "设备没有响应" },
  "aime.scan.refused": { reason: "设备未开机" },
  "aime.scan.failed": { reason: "设备没有响应" },
  "coin.refused": { reason: "投币冷却中" },
  "coin.failed": { reason: "设备没有响应" },
  "key.press.refused": { reason: "权限不足" },
  "key.press.failed": { reason: "设备没有响应" },
  "door.open.refused": { reason: "请到店再进行操作" },
  "door.open.failed": { reason: "门锁连接失败" },
  "climate.on.failed": { reason: "设备没有响应" },
  "climate.off.failed": { reason: "设备没有响应" },
  "climate.set_temperature.failed": { reason: "设备没有响应" },
  "host.switch.failed": { reason: "Launcher 离线" },
  "host.reboot.failed": { reason: "Launcher 离线" },
  "host.shutdown.failed": { reason: "Launcher 离线" },
  "download.failed": { reason: "网络连接超时" },
  "archive.failed": { reason: "压缩包密码错误或文件损坏" },
  "entry.refused": { reason: "当前不在营业时段" },
  // The real one ends with the receipt picture itself.
  "gift.purchased": { bill: "自助购买（已发放，待店家核账）\n小明\n礼物：新手礼包\n金额：50 元\n订单：A1B2C3\n（附转账凭证截图）" },
  "checkout.refused": {
    reason: "余额不足",
    bill: "⛔ 结账失败：余额不足\n玩家：小明\n游玩时长：1小时｜计价：20元\n当前余额：5元\n预计结账后余额：余额不足（还差 15元）",
  },
  "wallet.adjust.refused": { reason: "余额不足" },
  "redeem.refused": { reason: "余额不足" },
};

/** The example values an entry's preview is filled from. */
export function announcementSamplesOf(key: string): Readonly<Record<string, string>> {
  const own = sampleOverrides[key];
  return own ? { ...announcementSamples, ...own } : announcementSamples;
}

const entries = new Map(announcementCatalog.map((entry) => [entry.key, entry]));

export function announcementEntry(key: string): AnnouncementEntry | undefined {
  return entries.get(key);
}

export function isAnnouncementKey(value: string): boolean {
  return entries.has(value);
}

/** What an entry is called on its own: an attempt's outcome after its action. */
export function announcementLabel(key: string): string {
  const entry = entries.get(key);
  if (!entry) return key;
  if (entry.kind !== "attempt") return entry.label;
  const outcomes = announcementCatalog.filter((other) => other.action === entry.action);
  return outcomes.length > 1 ? `${entry.label} · ${attemptOutcomes.find((o) => o.outcome === entry.outcome)!.label}` : entry.label;
}

/** Results of an action, as an attempt's outcome. A request nobody answered failed. */
const OUTCOMES: Record<string, AttemptOutcome> = { sent: "sent", failed: "failed", unanswered: "failed", refused: "refused" };

/**
 * The entry an event is told under, if any. `type` is the event's type
 * (`deviceEventType`); a request itself is not news, only how it went.
 */
export function announcementKeyOf(event: { type: string; via?: string | null; payload?: Record<string, unknown> }): string | null {
  const { type } = event;
  const payload = event.payload ?? {};
  if (type === "host.maintenance.changed") {
    return payload.to === true ? "host.maintenance.entered" : payload.to === false ? "host.maintenance.exited" : null;
  }
  // A machine's power or an air conditioner switching, as a current watcher saw it happen.
  if (type === "power.changed" || type === "climate.changed") {
    const switched = payload.switched as { to?: unknown } | undefined;
    return switched?.to === "on" ? "power.changed.on" : switched?.to === "off" ? "power.changed.off" : null;
  }
  if (type === "seat.changed") {
    // The others at the table are told of a move too, and it is not their news.
    if (payload.moved !== true) return null;
    return payload.joined === true ? "seat.joined" : payload.joined === false ? "seat.left" : null;
  }
  if (type === "order.changed") {
    if (payload.action === "created") return "order.created";
    if (payload.action === "fulfilled") return "order.fulfilled";
    if (payload.action === "cancelled") return "order.cancelled";
    return null;
  }
  // One more restart in the same run of trouble (`MachineRelay` marks it).
  if (type === "game.restarted" && payload.repeat === true) return null;
  const dot = type.lastIndexOf(".");
  const outcome = OUTCOMES[type.slice(dot + 1)];
  if (outcome) {
    const action = type.slice(0, dot);
    // The platform's own: its idle rule switching off, its coin after a card.
    if ((action === "power.off" || action === "climate.off") && event.via === "system") return outcome === "sent" ? `${action}.idle.sent` : null;
    if (action === "coin" && payload.cause === "card") return outcome === "sent" ? "coin.auto.sent" : null;
    const key = `${action}.${outcome}`;
    return entries.has(key) ? key : null;
  }
  return entries.has(type) ? type : null;
}

/** How where something came from reads before its verb: 小明 在扫码页开启了 舞萌. */
export function announcementWhere(via: string | null | undefined): string {
  switch (via) {
    case "page": return "在扫码页";
    case "merchant": return "在后台";
    case "bot": return "通过 Bot ";
    case "api": return "通过接口";
    default: return "";
  }
}

/**
 * Where what an announcement tells came into the platform, as a shop names it.
 * The same channels a device event records (`DeviceEventChannel`).
 */
export const shopAnnouncementSources = [
  { channel: "page", label: "扫码页" },
  { channel: "merchant", label: "后台" },
  { channel: "bot", label: "Bot" },
  { channel: "api", label: "接口" },
  { channel: "relay", label: "机台" },
  { channel: "ha", label: "Home Assistant" },
  { channel: "system", label: "自动" },
] as const;

export type ShopAnnouncementSource = (typeof shopAnnouncementSources)[number]["channel"];

const sources = new Set<string>(shopAnnouncementSources.map((entry) => entry.channel));

export function isShopAnnouncementSource(value: string): value is ShopAnnouncementSource {
  return sources.has(value);
}

/**
 * One way a shop's bot announces: a whole table of what it says and where.
 * A shop may have several, each its own audience: the staff group hearing
 * every bill in full, a players' group hearing that a machine came on.
 *
 * - `to`: wherever the bot can say something, written as the bot addresses
 *   it; a group (`onebot:42`) and a person (`onebot:private:10001`) are the
 *   same kind of thing; a staff member's private chat is written like any
 *   other person's.
 * - `events`: by catalog key, whether it is said (`on`) and only when it came
 *   from one of `sources` (anywhere, when empty). A key that is not here is
 *   off.
 * - `templates`: this group's own words, keyed as the catalog's templates
 *   (`announce.<key>.message`, and the notices' own); anything not here is
 *   said in the catalog's words.
 */
export type AnnouncementSchedule = {
  id: string;
  enabled: boolean;
  time: string;
  additionalTimes?: string[];
  text: string;
  date?: string;
  weekdays?: number[];
};

export type AnnouncementGroup = {
  schedules?: AnnouncementSchedule[];
  id: string;
  name: string;
  to: readonly string[];
  events: Readonly<Record<string, { on: boolean; sources: readonly string[] }>>;
  templates: Readonly<Record<string, string>>;
  /** When true, announcements to this group do not hide players with privacy mode enabled. */
  ignorePrivacyMode?: boolean;
};

/** Whether a group says an announcement from where it came. */
export function groupHears(group: AnnouncementGroup, event: { key: string; via?: string | null }): boolean {
  const setting = group.events[event.key];
  if (!setting?.on) return false;
  return !setting.sources.length || (!!event.via && setting.sources.includes(event.via));
}

/**
 * How a bot says an announcement: once per group that hears it, in that
 * group's words, at that group's destinations. A destination two groups name
 * hears it once, in the words of the group listed first. Empty when no group
 * hears it.
 */
export function announcementDeliveries(
  groups: readonly AnnouncementGroup[],
  event: { key: string; via?: string | null },
): Array<{ to: string[]; templates: Readonly<Record<string, string>>; ignorePrivacyMode: boolean }> {
  const said = new Set<string>();
  const deliveries: Array<{ to: string[]; templates: Readonly<Record<string, string>>; ignorePrivacyMode: boolean }> = [];
  for (const group of groups) {
    if (!groupHears(group, event)) continue;
    const to = group.to.filter((one) => !said.has(one));
    for (const one of to) said.add(one);
    if (to.length) {
      deliveries.push({
        to: [...new Set(to)],
        templates: group.templates,
        ignorePrivacyMode: !!group.ignorePrivacyMode,
      });
    }
  }
  return deliveries;
}
