/**
 * Self-describing shop event & bot announcement registry.
 *
 * Every announcement event declares in one place:
 * - `tags`: ordered classification tags (primary category first; Bot panel groups/filters by tags dynamically)
 * - `kind`: `"attempt"` | `"fact"` | `"notice"`
 * - `label`: human-readable event name (reused by Bot UI and operation history fallback)
 * - `text`: default message template
 * - `params`: declared template variables with Chinese label, preview sample, and payload extractor
 * - `match`: optional custom matcher mapping raw device/shop events to this registry key
 *
 * Refusal/failed reason mapping also lives here so backend extractors and error wordings share one source.
 */
import { yuanOf, type Cents } from "./money";
import type { EffectDescription } from "./effects";

export type AnnouncementKind = "attempt" | "fact" | "notice";
export type AttemptOutcome = "sent" | "refused" | "failed";

/** Input passed to event parameter extractors. */
export type AnnouncementExtractInput = {
  payload: Record<string, unknown>;
  operationId?: string | null;
  via?: string | null;
  effects?: readonly EffectDescription[];
};

/** Input passed to event `match` predicates in `announcementKeyOf`. */
export type AnnouncementMatchInput = {
  type: string;
  via?: string | null;
  payload?: Record<string, unknown>;
};

/** Self-described template variable owned by an announcement entry or variant. */
export type AnnouncementParam = {
  label: string;
  sample: string;
  required?: boolean;
  from?: (input: AnnouncementExtractInput) => string | undefined;
};

/** Multi-stage notice template variant (for instance ahead vs done). */
export type AnnouncementVariant = {
  suffix: string;
  label: string;
  text: string;
  params?: Readonly<Record<string, AnnouncementParam>>;
};

export const attemptOutcomes: ReadonlyArray<{ outcome: AttemptOutcome; label: string }> = [
  { outcome: "sent", label: "已发出" },
  { outcome: "refused", label: "被拒绝" },
  { outcome: "failed", label: "失败" },
];

/** Common variables automatically available to all non-notice announcements. */
export const announcementBaseParams: Readonly<Record<string, AnnouncementParam>> = {
  player: { label: "玩家/操作人", sample: "小明" },
  device: { label: "设备", sample: "舞萌" },
  where: { label: "来源", sample: "在扫码页" },
};

/**
 * One self-describing announcement entry.
 * Keeping metadata, tags, default wording, parameter extractors, and matchers
 * together avoids updating 4–5 files per new event.
 */
export type EventLogCategory = "checkout" | "session" | "wallet" | "redeem" | "device" | "shop";

export type EventDisplayDescription = {
  title: string;
  details: string[];
};

export type EventDisplayInput = {
  kind: string;
  name: string;
  capability: string;
  payload: Record<string, unknown>;
};

export type EventLogDetailsFormatter = (
  input: EventDisplayInput,
  values: Readonly<Record<string, string>>,
) => string[];

/**
 * One self-describing event & announcement entry.
 * Keeping metadata, log category/details, tags, default wording, parameter
 * extractors, and matchers together avoids updating multiple files per event.
 */
export type AnnouncementEntry = {
  key: string;
  /** Ordered tags for UI grouping and cross-cutting filtering; tags[0] is the primary group. */
  tags: readonly string[];
  kind: AnnouncementKind;
  /** What the shop calls it; an attempt's outcome adds its own word. */
  label: string;
  /** Optional admin event-log display label when it differs from the announcement label. */
  logLabel?: string;
  /** Event-log filter category owned by this event (`device` when omitted). */
  logCategory?: EventLogCategory;
  /** Optional compact detail lines for admin event logs, reusing extracted `params`. */
  logDetails?: EventLogDetailsFormatter;
  /** For an attempt: what was asked for, and how it went. */
  action?: string;
  outcome?: AttemptOutcome;
  text: string;
  /** What a fact needs from the shop's hardware to be known at all. */
  needs?: string;
  /** Event-declared template variables beyond `announcementBaseParams`. */
  params: Readonly<Record<string, AnnouncementParam>>;
  /** Optional multi-variant templates (used by system/idle notices). */
  variants?: readonly AnnouncementVariant[];
  /** Custom matcher mapping raw event types/payloads to this key. */
  match?: (event: AnnouncementMatchInput) => boolean;
};

/** Why something was turned away, for the reasons a shop meets; otherwise the platform's own words or code. */
export const REFUSAL_WORDS: Readonly<Record<string, string>> = {
  DEVICE_COMMAND_REQUIRES_ACTIVE_SESSION: "玩家未入场",
  COIN_COMMAND_COOLDOWN_ACTIVE: "投币冷却中",
  COIN_COOLDOWN: "投币冷却中",
  COIN_CABINET_FULL: "达到机台投币上限",
  COIN_VIA_SWIPE: "需要通过刷卡投币",
  DEVICE_POWER_OFF: "设备未开机",
  DEVICE_NOT_FOUND: "没有这个设备",
  DEVICE_DISABLED: "资源已停用",
  DEVICE_ACTION_UNSUPPORTED: "这里不支持此操作",
  SCAN_IDENTITY_NOT_BOUND_TO_PLAYER: "玩家没有绑定的卡片",
  INSUFFICIENT_BALANCE: "余额不足",
  INSUFFICIENT_RECHARGE_BALANCE: "充值后余额仍不足",
  PLAYER_SESSION_OUTSIDE_BILLABLE_TIME: "当前不在营业时段",
  CASHIER_PAYMENT_REQUIRED: "请在前台确认现场收款",
  CASHIER_PROFILE_REQUIRED: "前台卡片档案不能余额结账",
  LOCATION_REQUIRED: "定位被拒：需要定位",
  LOCATION_LOW_ACCURACY: "定位精度不足",
  LOCATION_STILL_INSIDE: "仍在店内范围，不能自助结账",
  LOCATION_OUT_OF_RANGE: "不在店内范围",
};

/** Why an attempt was refused or failed, in the words the player is told, or the platform's own. */
export function attemptReason(payload: Record<string, unknown>): string {
  const code = String(payload.code ?? "");
  const message = typeof payload.message === "string" ? payload.message : "";
  return REFUSAL_WORDS[code] ?? (message || code || "设备没有响应");
}

const CARD_KINDS: Readonly<Record<string, string>> = {
  aime: "Aime",
  felica: "FeliCa",
  banapass: "Banapass",
  amusement_ic: "Amusement IC",
};

const NODE_KIND_LABELS: Readonly<Record<string, string>> = {
  hinata_io: "HINATA IO",
  launcher: "PRiSM Launcher",
  iot: "IoT 控制器",
};

const DOOR_ALERT_RECORD_TYPES = new Set([29, 48]);

const str = (value: unknown) => (typeof value === "string" ? value : "");
const intStr = (value: unknown) => String(typeof value === "number" ? value : 0);
const formatEffectsSummary = (effects?: readonly EffectDescription[]) =>
  effects?.length ? effects.map((effect) => effect.text).join("；") : "";

function formatGrantedItems(payload: Record<string, unknown>, effects?: readonly EffectDescription[]): string {
  if (Array.isArray(payload.granted)) {
    const parts = (payload.granted as Array<{ name?: unknown; quantity?: unknown }>)
      .filter((item) => typeof item.name === "string" && item.name)
      .map((item) => `${String(item.name)} ×${String(item.quantity ?? 1)}`);
    if (parts.length) return parts.join("、");
  }
  const assetEffects = effects?.filter((effect) => effect.kind === "asset") ?? [];
  if (assetEffects.length) return assetEffects.map((effect) => effect.text).join("、");
  return "已发放";
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function downloadSummary(payload: Record<string, unknown>): string {
  const completed = typeof payload.completedFiles === "number" ? payload.completedFiles : 0;
  const skipped = typeof payload.skippedFiles === "number" ? payload.skippedFiles : 0;
  const bytes = typeof payload.downloadedBytes === "number" ? payload.downloadedBytes : 0;
  const parts = [`${completed} 个文件`, formatByteSize(bytes)];
  if (skipped > 0) parts.push(`跳过 ${skipped} 个`);
  return parts.join("，");
}

function archiveSummary(payload: Record<string, unknown>): string {
  const extracted = typeof payload.extractedFiles === "number" ? payload.extractedFiles : 0;
  const skipped = typeof payload.skippedFiles === "number" ? payload.skippedFiles : 0;
  const bytes = typeof payload.extractedBytes === "number" ? payload.extractedBytes : 0;
  const parts = [`${extracted} 个文件`, formatByteSize(bytes)];
  if (skipped > 0) parts.push(`跳过 ${skipped} 个`);
  return parts.join("，");
}

function formatPassageModeText(payload: Record<string, unknown>): string {
  const src =
    payload.enabled !== undefined || payload.isAllDay !== undefined
      ? payload
      : payload.passageMode && typeof payload.passageMode === "object"
        ? (payload.passageMode as Record<string, unknown>)
        : payload;
  if (src.enabled === false) return "关闭常开";
  if (src.isAllDay !== false) return "全天常开";
  if (typeof src.startMinutes === "number" && typeof src.endMinutes === "number") {
    const fmt = (m: number) =>
      `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    return `${fmt(src.startMinutes)}–${fmt(src.endMinutes)}`;
  }
  return "开启常开";
}

const cabinetParams: Readonly<Record<string, AnnouncementParam>> = {
  coins: { label: "投币数", sample: "2", from: ({ payload }) => intStr(payload.coins) },
  credits: { label: "消耗/增加币数", sample: "1", from: ({ payload }) => intStr(payload.credits) },
  credit: { label: "当前剩余币数", sample: "3", from: ({ payload }) => intStr(payload.credit) },
};

const cabinetLogDetails = (payload: Record<string, unknown>, extra: string[] = []): string[] => {
  const details = [...extra];
  const { credit, previousCredit } = payload;
  if (typeof credit === "number") {
    details.push(
      typeof previousCredit === "number"
        ? `本次读数：${previousCredit} → ${credit} 币`
        : `机内剩余 ${credit} 币`,
    );
  }
  return details;
};

type AttemptOutcomeSpec =
  | string
  | {
      text: string;
      tags?: readonly string[];
      reasonSample?: string;
      params?: Readonly<Record<string, AnnouncementParam>>;
      match?: (event: AnnouncementMatchInput) => boolean;
    };

type AttemptOptions = {
  tags?: readonly string[];
  logLabel?: string;
  logCategory?: EventLogCategory;
  logDetails?: EventLogDetailsFormatter;
  params?: Readonly<Record<string, AnnouncementParam>>;
  match?: (event: AnnouncementMatchInput, outcome: AttemptOutcome) => boolean;
};

const refused = (what: string) => `⛔ {player} {where}${what}被拒绝：{reason}`;
const failed = (what: string) => `⚠️ {player} {where}${what}没有成功：{reason}`;

function attempt(
  tags: readonly string[],
  action: string,
  label: string,
  texts: Partial<Record<AttemptOutcome, AttemptOutcomeSpec>>,
  options: AttemptOptions = {},
): AnnouncementEntry[] {
  return attemptOutcomes
    .filter(({ outcome }) => texts[outcome] !== undefined)
    .map(({ outcome }) => {
      const spec = texts[outcome]!;
      const resolved = typeof spec === "string" ? { text: spec } : spec;
      const reasonParam: Readonly<Record<string, AnnouncementParam>> =
        outcome === "refused" || outcome === "failed"
          ? {
              reason: {
                label: "原因",
                sample: resolved.reasonSample ?? (outcome === "refused" ? "玩家未入场" : "设备没有响应"),
                from: ({ payload }) => attemptReason(payload),
              },
            }
          : {};
      const match =
        resolved.match ??
        (options.match ? (event: AnnouncementMatchInput) => options.match!(event, outcome) : undefined);
      return {
        key: `${action}.${outcome}`,
        tags: resolved.tags ?? options.tags ?? tags,
        kind: "attempt" as const,
        label,
        ...(options.logLabel ? { logLabel: options.logLabel } : {}),
        ...(options.logCategory ? { logCategory: options.logCategory } : {}),
        ...(options.logDetails ? { logDetails: options.logDetails } : {}),
        action,
        outcome,
        text: resolved.text,
        params: {
          ...reasonParam,
          ...(options.params ?? {}),
          ...(resolved.params ?? {}),
        },
        ...(match ? { match } : {}),
      };
    });
}

function fact(
  tags: readonly string[],
  key: string,
  label: string,
  text: string,
  config: {
    tags?: readonly string[];
    logLabel?: string;
    logCategory?: EventLogCategory;
    logDetails?: EventLogDetailsFormatter;
    needs?: string;
    params?: Readonly<Record<string, AnnouncementParam>>;
    match?: (event: AnnouncementMatchInput) => boolean;
  } = {},
): AnnouncementEntry {
  return {
    key,
    tags: config.tags ?? tags,
    kind: "fact",
    label,
    ...(config.logLabel ? { logLabel: config.logLabel } : {}),
    ...(config.logCategory ? { logCategory: config.logCategory } : {}),
    ...(config.logDetails ? { logDetails: config.logDetails } : {}),
    text,
    params: config.params ?? {},
    ...(config.needs ? { needs: config.needs } : {}),
    ...(config.match ? { match: config.match } : {}),
  };
}

function notice(
  tags: readonly string[],
  key: string,
  label: string,
  text: string,
  config: {
    tags?: readonly string[];
    params?: Readonly<Record<string, AnnouncementParam>>;
    variants?: readonly AnnouncementVariant[];
  } = {},
): AnnouncementEntry {
  return {
    key,
    tags: config.tags ?? tags,
    kind: "notice",
    label,
    text,
    params: config.params ?? {},
    ...(config.variants ? { variants: config.variants } : {}),
  };
}

export const announcementCatalog: readonly AnnouncementEntry[] = [
  ...attempt(["开关机"], "power.on", "开机", {
    sent: "✅ {player} {where}开启了 {device}",
    refused: refused("开机"),
    failed: failed("开启 {device} "),
  }),
  ...attempt(
    ["开关机"],
    "power.off",
    "关机",
    {
      sent: "🛑 {player} {where}关闭了 {device}",
      refused: refused("关机"),
      failed: failed("关闭 {device} "),
    },
    {
      match: (event, outcome) => {
        if (event.via === "system") return false;
        const expected = outcome === "failed" ? ["power.off.failed", "power.off.unanswered"] : [`power.off.${outcome}`];
        return expected.includes(event.type);
      },
    },
  ),
  ...attempt(["开关机"], "power.keep", "延迟关机", {
    sent: "⏳ {player} {where}延迟了 {device} 的自动关机",
    refused: refused("延迟关机"),
    failed: failed("延迟 {device} 关机"),
  }),
  ...attempt(
    ["开关机"],
    "power.off.idle",
    "闲置自动关机",
    { sent: "💤 {device} 闲置，已自动关机" },
    {
      tags: ["开关机", "闲置"],
      match: (event) => event.type === "power.off.sent" && event.via === "system",
    },
  ),
  fact(["开关机"], "power.changed.on", "设备开机", "✅ {device} 已开机", {
    needs: "Home Assistant 实时连接",
    match: (event) => {
      if (event.type !== "power.changed" && event.type !== "climate.changed") return false;
      const switched = event.payload?.switched as { to?: unknown } | undefined;
      return switched?.to === "on";
    },
  }),
  fact(["开关机"], "power.changed.off", "设备关机", "🛑 {device} 已关机", {
    needs: "Home Assistant 实时连接",
    match: (event) => {
      if (event.type !== "power.changed" && event.type !== "climate.changed") return false;
      const switched = event.payload?.switched as { to?: unknown } | undefined;
      return switched?.to === "off";
    },
  }),
  notice(["开关机"], "idle.reminder", "闲置关机提醒", "{devices} 闲置中，{minutes} 分钟后关机", {
    tags: ["开关机", "闲置"],
    params: {
      devices: { label: "闲置设备", sample: "舞萌、中二", required: true },
      minutes: { label: "剩余分钟", sample: "5", required: true },
    },
    variants: [
      {
        suffix: "shop_empty",
        label: "店内无人",
        text: "店里没人，{minutes} 分钟后全部关机",
        params: { minutes: { label: "剩余分钟", sample: "5", required: true } },
      },
      {
        suffix: "device_idle",
        label: "设备闲置",
        text: "{devices} 闲置中，{minutes} 分钟后关机。已入场的玩家发送 keep 设备名 可以延迟",
        params: {
          devices: { label: "闲置设备", sample: "舞萌、中二", required: true },
          minutes: { label: "剩余分钟", sample: "5", required: true },
        },
      },
    ],
  }),

  ...attempt(["刷卡与上机"], "aime.scan", "虚拟刷卡", {
    sent: "💳 {player} {where}给 {device} 虚拟刷卡",
    refused: { text: refused("虚拟刷卡"), reasonSample: "设备未开机" },
    failed: failed("给 {device} 虚拟刷卡"),
  }, { logLabel: "刷卡" }),
  fact(["刷卡与上机"], "card.consumed", "刷卡", "💳 {player} 在 {device} {verb}", {
    logLabel: "卡片已送入游戏",
    needs: "直连的 HINATA IO",
    params: {
      verb: {
        label: "刷卡方式",
        sample: "刷卡",
        from: ({ payload, operationId }) =>
          (payload.cardFrom ?? (operationId ? "platform" : "reader")) === "platform" ? "虚拟刷卡" : "刷卡",
      },
    },
    logDetails: ({ kind, payload }) =>
      kind === "signal" && payload.card && payload.cardFrom === "platform" ? ["虚拟刷卡"] : [],
  }),
  fact(["刷卡与上机"], "occupancy.started", "上机", "🎮 {player} 在 {device} 上机", {
    logCategory: "session",
  }),
  fact(["刷卡与上机"], "card.bound", "添加卡片", "💳 {player} 添加了一张 {card} 卡", {
    logCategory: "shop",
    params: {
      card: {
        label: "卡片类型",
        sample: "Aime",
        from: ({ payload }) => CARD_KINDS[String(payload.type)] ?? String(payload.type ?? ""),
      },
    },
    logDetails: ({ payload }) => (typeof payload.type === "string" && payload.type ? [payload.type] : []),
  }),

  ...attempt(
    ["投币"],
    "coin",
    "投币",
    {
      sent: "🪙 {player} {where}给 {device} 投币 {coins} 枚",
      refused: { text: refused("投币"), reasonSample: "投币冷却中" },
      failed: failed("给 {device} 投币"),
    },
    {
      logDetails: ({ kind, payload }) => (kind === "request" && payload.cause === "card" ? ["自动投币"] : []),
      params: {
        coins: {
          label: "投币数",
          sample: "1",
          from: ({ payload }) =>
            String(
              typeof payload.coins === "number"
                ? payload.coins
                : typeof payload.count === "number"
                  ? payload.count
                  : 1,
            ),
        },
      },
      match: (event, outcome) => {
        if (event.payload?.cause === "card") return false;
        const expected = outcome === "failed" ? ["coin.failed", "coin.unanswered"] : [`coin.${outcome}`];
        return expected.includes(event.type);
      },
    },
  ),
  ...attempt(
    ["投币"],
    "coin.auto",
    "自动投币",
    { sent: "🪙 {player} 刷卡后，{device} 自动投了一枚币" },
    {
      match: (event) => event.type === "coin.sent" && event.payload?.cause === "card",
    },
  ),
  ...attempt(["投币"], "key.press", "机台按键", {
    sent: "⌨️ {player} {where}按下了 {device} 的 {key}",
    refused: { text: refused("按机台按键"), reasonSample: "权限不足" },
    failed: failed("按下 {device} 按键"),
  }, {
    logLabel: "按键",
    params: {
      key: {
        label: "按键",
        sample: "测试键",
        from: ({ payload }) => str(payload.label) || str(payload.keyName) || str(payload.key) || "按键",
      },
    },
  }),
  fact(["投币"], "cabinet.coin", "机台入币", "🪙 {device} 投币 {coins} 个，当前 {credit} 币", {
    logLabel: "机台投币",
    needs: "直连的 HINATA IO",
    params: cabinetParams,
    logDetails: ({ kind, payload }) =>
      kind === "signal"
        ? cabinetLogDetails(payload, typeof payload.coins === "number" ? [`投入 ${payload.coins} 枚`] : [])
        : [],
  }),
  fact(["投币"], "cabinet.consumed", "开局扣币", "🎮 {device} 开局消耗 {credits} 币，剩余 {credit} 币", {
    logLabel: "机内扣币",
    needs: "直连的 HINATA IO",
    params: cabinetParams,
    logDetails: ({ kind, payload }) =>
      kind === "signal"
        ? cabinetLogDetails(payload, typeof payload.credits === "number" ? [`消耗 ${payload.credits} 币`] : [])
        : [],
  }),
  fact(["投币"], "cabinet.reset", "投币计数清零", "🧾 {device} 投币计数已清零（原累计 {previousTotalCoin} 枚）", {
    needs: "直连的 HINATA IO",
    params: {
      ...cabinetParams,
      previousTotalCoin: {
        label: "清零前累计投币",
        sample: "120",
        from: ({ payload }) => intStr(payload.previousTotalCoin),
      },
      totalCoin: {
        label: "当前累计投币",
        sample: "0",
        from: ({ payload }) => intStr(payload.totalCoin),
      },
    },
    logDetails: ({ kind, payload }) => {
      if (kind !== "signal") return [];
      const extra =
        typeof payload.previousTotalCoin === "number" && typeof payload.totalCoin === "number"
          ? [`累计投币：${payload.previousTotalCoin} → ${payload.totalCoin} 枚`]
          : [];
      return cabinetLogDetails(payload, extra);
    },
  }),

  ...attempt(["账单"], "entry", "入场", {
    refused: { text: refused("入场"), reasonSample: "当前不在营业时段" },
  }, { logCategory: "session" }),
  ...attempt(["账单"], "checkout", "结账", {
    refused: {
      text: "{bill}",
      reasonSample: "余额不足",
      params: {
        bill: {
          label: "账单明细",
          sample: "⛔ 结账失败：余额不足\n玩家：小明\n游玩时长：1小时｜计价：20元\n当前余额：5元\n预计结账后余额：余额不足（还差 15元）",
        },
      },
    },
  }, { logCategory: "checkout" }),
  ...attempt(["账单"], "wallet.adjust", "调整余额", {
    refused: { text: refused("调整余额"), reasonSample: "余额不足" },
  }, { logCategory: "wallet" }),
  ...attempt(["账单"], "redeem", "兑换码兑换被拒绝", {
    refused: { text: refused("用兑换码兑换"), reasonSample: "兑换码已用完" },
  }, { logLabel: "兑换码兑换", logCategory: "redeem" }),
  ...attempt(["账单"], "gift.purchase", "充值购买被拒绝", {
    refused: {
      text: "{bill}",
      reasonSample: "金额不符：识别到合计 ¥5.00，目标 ¥50.00",
      params: {
        bill: {
          label: "购买凭据",
          sample: "⛔ 充值购买被拒绝（未发放）：金额不符：识别到合计 ¥5.00，目标 ¥50.00\n小明\n项目：50 元余额\n金额：50 元\n付款：微信 · 订单号 4200001234567890 · 2026-11-29 14:30:00 · 5 元\n（附转账凭证截图）",
        },
      },
    },
  }, { logLabel: "充值购买", logCategory: "redeem" }),
  fact(["账单"], "session.started", "入场", "🚪 {player} {where}入场（{plan}）", {
    logCategory: "session",
    params: {
      plan: {
        label: "计费方案",
        sample: "畅玩套餐",
        from: ({ payload, effects }) =>
          effects?.find((effect) => effect.kind === "visit")?.params.plan ||
          str(payload.planName) ||
          str(payload.label) ||
          "标准计费",
      },
      effects: {
        label: "变更明细",
        sample: "开始 畅玩套餐",
        from: ({ effects }) => formatEffectsSummary(effects),
      },
    },
  }),
  fact(["账单"], "session.stopped", "停止计费", "⏹ {player} 停止计费（{plan}）", {
    logCategory: "session",
    params: {
      plan: {
        label: "计费方案",
        sample: "畅玩套餐",
        from: ({ payload, effects }) =>
          effects?.find((effect) => effect.kind === "visit")?.params.plan ||
          str(payload.planName) ||
          str(payload.label) ||
          "计费项",
      },
      effects: {
        label: "变更明细",
        sample: "停止 畅玩套餐",
        from: ({ effects }) => formatEffectsSummary(effects),
      },
    },
  }),
  fact(["账单"], "checkout.settled", "结账", "{bill}", {
    logCategory: "checkout",
    params: {
      bill: {
        label: "账单明细",
        sample: "🧾 结算账单\n玩家：小明\n游玩时长：1小时｜计价：20元",
      },
      amount: {
        label: "实付金额",
        sample: "20",
        from: ({ payload }) => String(yuanOf((typeof payload.total === "number" ? payload.total : 0) as Cents)),
      },
      effects: {
        label: "变更明细",
        sample: "充值余额 -20.00",
        from: ({ effects }) => formatEffectsSummary(effects),
      },
    },
    logDetails: ({ payload }) =>
      typeof payload.total === "number" ? [`实付 ¥${yuanOf(payload.total as Cents).toFixed(2)}`] : [],
  }),
  fact(["账单"], "wallet.adjusted", "调整余额", "💰 {player} 余额调整 {amount}（{reason}）", {
    logCategory: "wallet",
    params: {
      amount: {
        label: "变动金额",
        sample: "+20",
        from: ({ payload }) =>
          typeof payload.amount === "number" ? `${payload.amount > 0 ? "+" : ""}${payload.amount}` : "",
      },
      reason: {
        label: "调整原因",
        sample: "活动充值",
        from: ({ payload }) => str(payload.reason) || "后台调整",
      },
      balanceBefore: {
        label: "调整前余额",
        sample: "10",
        from: ({ payload }) => (typeof payload.balanceBefore === "number" ? String(payload.balanceBefore) : ""),
      },
      balanceAfter: {
        label: "调整后余额",
        sample: "30",
        from: ({ payload }) => (typeof payload.balanceAfter === "number" ? String(payload.balanceAfter) : ""),
      },
      effects: {
        label: "变更明细",
        sample: "充值余额 +20.00",
        from: ({ effects }) => formatEffectsSummary(effects),
      },
    },
    logDetails: ({ payload }, v) => {
      const out: string[] = [];
      if (v.amount) out.push(`金额 ${v.amount}`);
      if (typeof payload.reason === "string" && payload.reason) out.push(`原因：${payload.reason}`);
      if (v.balanceBefore && v.balanceAfter) out.push(`余额：${v.balanceBefore} → ${v.balanceAfter}`);
      return out;
    },
  }),
  fact(["账单"], "gift.purchased", "充值购买", "{bill}", {
    logCategory: "redeem",
    params: {
      bill: {
        label: "购买凭据",
        sample: "充值购买（已发放）\n小明\n项目：50 元余额\n金额：50 元\n订单：A1B2C3\n付款：微信 · 订单号 4200001234567890 · 2026-11-29 14:30:00 · 50 元\n（附转账凭证截图）",
      },
      effects: {
        label: "变更明细",
        sample: "充值余额 +50.00",
        from: ({ effects }) => formatEffectsSummary(effects),
      },
    },
  }),
  fact(["账单"], "assets.adjusted", "调整资产", "🎒 {player} 资产变更：{effects}（{reason}）", {
    logCategory: "wallet",
    params: {
      effects: {
        label: "变更明细",
        sample: "兑换券 +3",
        from: ({ effects }) => formatEffectsSummary(effects) || "资产调整",
      },
      reason: {
        label: "调整原因",
        sample: "活动发放",
        from: ({ payload }) => str(payload.reason) || "后台调整",
      },
    },
    logDetails: ({ payload }) =>
      typeof payload.reason === "string" && payload.reason ? [`原因：${payload.reason}`] : [],
  }),
  fact(["账单"], "gift.redeemed", "兑换码兑换", "🎁 {player} 用兑换码兑换了「{item}」（{granted}）", {
    logCategory: "redeem",
    params: {
      item: { label: "兑换内容", sample: "开业礼包", from: ({ payload }) => str(payload.presentName) || "礼物" },
      code: { label: "兑换码", sample: "OPEN-1", from: ({ payload }) => str(payload.code) },
      granted: {
        label: "发放内容",
        sample: "兑换券 ×3",
        from: ({ payload, effects }) => formatGrantedItems(payload, effects),
      },
      effects: {
        label: "变更明细",
        sample: "兑换券 +3；领取 开业礼包（兑换码）",
        from: ({ effects }) => formatEffectsSummary(effects),
      },
    },
    logDetails: ({ payload }, v) => (Array.isArray(payload.granted) && v.granted ? [`发放：${v.granted}`] : []),
  }),
  fact(["账单"], "kiosk.exchanged", "小卖铺兑换", "🛒 {player} 在 {device} 兑换了 {item}（花费 {cost}）", {
    logCategory: "redeem",
    params: {
      item: { label: "兑换的商品", sample: "可乐 ×2", from: ({ payload }) => str(payload.summary) || "商品" },
      cost: { label: "花费", sample: "4 兑换券", from: ({ payload }) => str(payload.costSummary) || "-" },
      effects: {
        label: "变更明细",
        sample: "兑换券 -4",
        from: ({ effects }) => formatEffectsSummary(effects),
      },
    },
  }),

  fact(["账单"], "identity.converted", "转换身份类型", "🔁 {from} 身份已改为 {to}（{count} 个）", {
    params: {
      from: { label: "原类型", sample: "qq", from: ({ payload }) => str(payload.sourceProvider) || "-" },
      to: { label: "新类型", sample: "onebot", from: ({ payload }) => str(payload.targetProvider) || "-" },
      count: { label: "身份数", sample: "12", from: ({ payload }) => String(payload.identityCount ?? "-") },
    },
  }),

  fact(["账单"], "stock.adjusted", "调整库存", "📦 {device} 库存调整：{change}", {
    params: {
      change: { label: "调整内容", sample: "可乐 +12", from: ({ payload }) => str(payload.summary) || "-" },
    },
  }),

  ...attempt(
    ["门禁与环境"],
    "door.open",
    "开门",
    {
      sent: "🔑 {player} {where}打开了 {device}",
      refused: { text: refused("开门"), reasonSample: "请到店再进行操作" },
      failed: { text: failed("打开 {device} "), reasonSample: "门锁连接失败" },
    },
    { tags: ["门锁", "门禁与环境"], logLabel: "获取开门密码" },
  ),
  ...attempt(
    ["门禁与环境"],
    "door.unlock",
    "远程开锁",
    {
      sent: "🔓 {player} {where}远程打开了 {device}",
      refused: refused("远程开锁"),
      failed: { text: failed("远程打开 {device} "), reasonSample: "门锁网关离线" },
    },
    { tags: ["门锁", "门禁与环境"] },
  ),
  ...attempt(
    ["门禁与环境"],
    "door.lock",
    "远程闭锁",
    {
      sent: "🔒 {player} {where}远程关闭了 {device}",
      refused: refused("远程闭锁"),
      failed: { text: failed("远程关闭 {device} "), reasonSample: "门锁网关离线" },
    },
    { tags: ["门锁", "门禁与环境"] },
  ),
  ...attempt(
    ["门禁与环境"],
    "door.passage_mode",
    "配置常开模式",
    {
      sent: "🔓 {player} {where}更新了 {device} 常开模式（{mode}）",
      failed: { text: failed("配置 {device} 常开模式"), reasonSample: "门锁网关离线" },
    },
    {
      tags: ["门锁", "门禁与环境"],
      params: {
        mode: {
          label: "常开状态",
          sample: "全天常开",
          from: ({ payload }) => formatPassageModeText(payload),
        },
      },
      logDetails: ({ payload }, v) => {
        const hasFlag =
          typeof payload.enabled === "boolean" ||
          typeof (payload.passageMode as { enabled?: unknown } | undefined)?.enabled === "boolean";
        return hasFlag && v.mode ? [v.mode] : [];
      },
    },
  ),
  ...attempt(["门禁与环境"], "door.manage", "门锁远程管理", {
    sent: "🚪 {player} {where}向 {device} 下发了{operation}",
    refused: refused("远程管理门锁"),
    failed: failed("远程管理 {device} "),
  }, { params: { operation: { label: "操作", sample: "修改有效期", from: ({ payload }) => str(payload.label) || "远程管理" } } }),
  fact(["门禁与环境"], "door.record", "门锁开锁记录", "🚪 {device}：{method}（{actor}，{result}，电量 {battery}%）", {
    tags: ["门锁", "门禁与环境"],
    needs: "TTLock 网关与回调",
    params: {
      method: {
        label: "开锁方式",
        sample: "密码开锁",
        from: ({ payload }) => str(payload.recordTypeLabel) || "门锁事件",
      },
      actor: {
        label: "操作人",
        sample: "小明",
        from: ({ payload }) => str(payload.username) || "未知",
      },
      result: {
        label: "结果",
        sample: "成功",
        from: ({ payload }) => (payload.success === false ? "失败" : "成功"),
      },
      battery: {
        label: "电量",
        sample: "85",
        from: ({ payload }) => (typeof payload.electricQuantity === "number" ? String(payload.electricQuantity) : "未知"),
      },
    },
    logDetails: ({ payload }, v) => {
      const out: string[] = [];
      if (typeof payload.recordTypeLabel === "string") out.push(v.method!);
      if (typeof payload.username === "string" && payload.username) out.push(payload.username);
      if (typeof payload.success === "boolean") out.push(v.result!);
      if (typeof payload.electricQuantity === "number") out.push(`电量 ${v.battery}%`);
      return out;
    },
    match: (event) =>
      event.type === "door.record" && !DOOR_ALERT_RECORD_TYPES.has(Number(event.payload?.recordType)),
  }),
  fact(["门禁与环境"], "door.alert", "门锁异常告警", "🚨 {device} 门锁告警：{method}（电量 {battery}%）", {
    tags: ["门锁", "告警", "门禁与环境"],
    needs: "TTLock 网关与回调",
    params: {
      method: {
        label: "告警类型",
        sample: "撬锁告警",
        from: ({ payload }) => str(payload.recordTypeLabel) || "异常告警",
      },
      actor: {
        label: "触发对象",
        sample: "未知",
        from: ({ payload }) => str(payload.username) || "未知",
      },
      battery: {
        label: "电量",
        sample: "85",
        from: ({ payload }) => (typeof payload.electricQuantity === "number" ? String(payload.electricQuantity) : "未知"),
      },
    },
    match: (event) =>
      event.type === "door.record" && DOOR_ALERT_RECORD_TYPES.has(Number(event.payload?.recordType)),
  }),
  fact(["门禁与环境"], "door.battery.low", "门锁低电量", "🪫 {device} 门锁电量过低（当前 {battery}%），请及时更换电池", {
    tags: ["门锁", "告警", "门禁与环境"],
    needs: "TTLock 网关或云端同步",
    params: {
      battery: {
        label: "当前电量",
        sample: "15",
        from: ({ payload }) => (typeof payload.electricQuantity === "number" ? String(payload.electricQuantity) : "未知"),
      },
    },
    logDetails: ({ payload }, v) => (typeof payload.electricQuantity === "number" ? [`电量 ${v.battery}%`] : []),
  }),

  ...attempt(
    ["门禁与环境"],
    "climate.on",
    "开启空调",
    {
      sent: "❄️ {player} {where}开启了 {device}",
      refused: refused("开启空调"),
      failed: failed("开启 {device} "),
    },
    { tags: ["门禁与环境"] },
  ),
  ...attempt(
    ["门禁与环境"],
    "climate.off",
    "关闭空调",
    {
      sent: "🛑 {player} {where}关闭了 {device}",
      refused: refused("关闭空调"),
      failed: failed("关闭 {device} "),
    },
    {
      tags: ["门禁与环境"],
      match: (event, outcome) => {
        if (event.via === "system") return false;
        const expected = outcome === "failed" ? ["climate.off.failed", "climate.off.unanswered"] : [`climate.off.${outcome}`];
        return expected.includes(event.type);
      },
    },
  ),
  ...attempt(
    ["门禁与环境"],
    "climate.set_temperature",
    "空调调温",
    {
      sent: "🌡️ {player} {where}将 {device} 温度调至 {temperature}°C",
      refused: refused("调整温度"),
      failed: failed("调整 {device} 温度"),
    },
    {
      tags: ["门禁与环境"],
      params: {
        temperature: {
          label: "目标温度",
          sample: "26",
          from: ({ payload }) => (typeof payload.temperature === "number" ? String(payload.temperature) : ""),
        },
      },
    },
  ),
  ...attempt(
    ["门禁与环境"],
    "climate.off.idle",
    "闲置自动关空调",
    { sent: "💤 {device} 空调已自动关闭" },
    {
      tags: ["门禁与环境", "闲置"],
      match: (event) => event.type === "climate.off.sent" && event.via === "system",
    },
  ),
  fact(["门禁与环境"], "seat.joined", "桌游上桌", "🎲 {player} {where}加入了 {device}", {
    tags: ["桌游", "门禁与环境"],
    params: {
      from: {
        label: "原桌位",
        sample: "1 号桌",
        from: ({ payload, effects }) =>
          effects?.find((effect) => effect.kind === "seat")?.params.from || str(payload.left),
      },
      effects: {
        label: "变更明细",
        sample: "入座 2 号桌",
        from: ({ effects }) => formatEffectsSummary(effects),
      },
    },
    match: (event) =>
      event.type === "seat.changed" && event.payload?.moved === true && event.payload?.joined === true,
  }),
  fact(["门禁与环境"], "seat.left", "桌游下桌", "🎲 {player} {where}离开了 {device}", {
    tags: ["桌游", "门禁与环境"],
    params: {
      effects: {
        label: "变更明细",
        sample: "离座 2 号桌",
        from: ({ effects }) => formatEffectsSummary(effects),
      },
    },
    match: (event) =>
      event.type === "seat.changed" && event.payload?.moved === true && event.payload?.joined === false,
  }),

  ...attempt(
    ["主机与硬件"],
    "host.switch",
    "切换游戏",
    {
      sent: "🕹️ {player} {where}将 {device} 切换至 {program}",
      failed: { text: failed("切换 {device} 游戏"), reasonSample: "Launcher 离线" },
    },
    {
      params: {
        program: {
          label: "目标程序",
          sample: "music",
          from: ({ payload }) => str(payload.program) || "目标程序",
        },
      },
    },
  ),
  ...attempt(["主机与硬件"], "host.reboot", "软重启", {
    sent: "🔁 {player} {where}软重启了 {device} 主机",
    failed: { text: failed("软重启 {device} 主机"), reasonSample: "Launcher 离线" },
  }),
  ...attempt(["主机与硬件"], "host.shutdown", "软关机", {
    sent: "📴 {player} {where}将 {device} 主机软关机",
    failed: { text: failed("软关机 {device} 主机"), reasonSample: "Launcher 离线" },
  }),
  fact(["主机与硬件"], "download.completed", "远程下载完成", "📥 {device} 下载完成：{title}（{summary}）", {
    needs: "PRiSM Launcher",
    params: {
      title: {
        label: "文件名",
        sample: "游戏更新包",
        from: ({ payload }) => str(payload.title) || "远程文件",
      },
      summary: {
        label: "下载摘要",
        sample: "2 个文件，128.5 MB",
        from: ({ payload }) => downloadSummary(payload),
      },
    },
  }),
  fact(["主机与硬件"], "download.failed", "远程下载失败", "⚠️ {device} 下载「{title}」失败：{reason}", {
    tags: ["主机与硬件", "告警"],
    needs: "PRiSM Launcher",
    params: {
      title: {
        label: "文件名",
        sample: "游戏更新包",
        from: ({ payload }) => str(payload.title) || "远程文件",
      },
      reason: {
        label: "失败原因",
        sample: "网络连接超时",
        from: ({ payload }) => str(payload.error) || str(payload.message) || "下载失败",
      },
    },
  }),
  fact(["主机与硬件"], "download.captcha_required", "下载需要滑块验证", "🧩 {device} 下载「{title}」触发滑块验证，请前往商户后台完成验证", {
    tags: ["主机与硬件", "告警"],
    needs: "PRiSM Launcher",
    params: {
      title: {
        label: "文件名",
        sample: "游戏更新包",
        from: ({ payload }) => str(payload.title) || "远程文件",
      },
    },
  }),
  fact(["主机与硬件"], "archive.completed", "文件解包完成", "📦 {device} 解包完成：{title}（{summary}）", {
    needs: "PRiSM Launcher",
    params: {
      title: {
        label: "压缩包",
        sample: "游戏更新包",
        from: ({ payload }) => str(payload.name) || "压缩包",
      },
      summary: {
        label: "解包摘要",
        sample: "2 个文件，128.5 MB",
        from: ({ payload }) => archiveSummary(payload),
      },
    },
  }),
  fact(["主机与硬件"], "archive.failed", "文件解包失败", "⚠️ {device} 解包「{title}」失败：{reason}", {
    tags: ["主机与硬件", "告警"],
    needs: "PRiSM Launcher",
    params: {
      title: {
        label: "压缩包",
        sample: "游戏更新包",
        from: ({ payload }) => str(payload.name) || "压缩包",
      },
      reason: {
        label: "失败原因",
        sample: "压缩包密码错误或文件损坏",
        from: ({ payload }) => str(payload.error) || str(payload.message) || "解包失败",
      },
    },
  }),
  fact(["主机与硬件"], "host.maintenance.entered", "机台进入维护", "🛠 {device} 已进入维护模式，自动启动与崩溃拉起已暂停", {
    needs: "PRiSM Launcher",
    match: (event) => event.type === "host.maintenance.changed" && event.payload?.to === true,
  }),
  fact(["主机与硬件"], "host.maintenance.exited", "机台结束维护", "✅ {device} 已结束维护，游戏自动守护已恢复", {
    needs: "PRiSM Launcher",
    match: (event) => event.type === "host.maintenance.changed" && event.payload?.to === false,
  }),
  fact(["主机与硬件"], "game.restarted", "游戏自动重启", "🔄 {device} 的游戏已退出，Launcher 已自动重新启动 {program}", {
    needs: "PRiSM Launcher",
    params: {
      program: {
        label: "游戏",
        sample: "music",
        from: ({ payload }) => str(payload.program) || "游戏",
      },
    },
    match: (event) => event.type === "game.restarted" && event.payload?.repeat !== true,
  }),
  fact(["主机与硬件"], "reader.connected", "读卡器接入", "🔌 {device} 的读卡器已接入", { needs: "直连的 HINATA IO" }),
  fact(["主机与硬件"], "reader.disconnected", "读卡器断开", "⚠️ {device} 的读卡器已断开", {
    tags: ["主机与硬件", "告警"],
    needs: "直连的 HINATA IO",
  }),
  fact(["主机与硬件"], "node.online", "硬件节点上线", "🟢 {device} 的 {nodeKind} 已上线", {
    needs: "直连的硬件节点",
    params: {
      nodeKind: {
        label: "节点类型",
        sample: "PRiSM Launcher",
        from: ({ payload }) => NODE_KIND_LABELS[String(payload.kind ?? "")] ?? "硬件节点",
      },
    },
  }),
  fact(["主机与硬件"], "node.offline", "硬件节点离线", "🔴 {device} 的 {nodeKind} 已离线", {
    tags: ["主机与硬件", "告警"],
    needs: "直连的硬件节点",
    params: {
      nodeKind: {
        label: "节点类型",
        sample: "PRiSM Launcher",
        from: ({ payload }) => NODE_KIND_LABELS[String(payload.kind ?? "")] ?? "硬件节点",
      },
    },
  }),

  notice(["其他"], "platform.maintenance", "系统维护", "🛠 {minutes} 分钟后开始后端维护，预计 {expected} 分钟内完成，期间暂停服务", {
    params: {
      minutes: { label: "提前分钟", sample: "5", required: true },
      expected: { label: "预计耗时", sample: "3" },
    },
    variants: [
      {
        suffix: "ahead",
        label: "系统维护预告",
        text: "🛠 {minutes} 分钟后开始后端维护，预计 {expected} 分钟内完成，期间暂停服务",
        params: {
          minutes: { label: "提前分钟", sample: "5", required: true },
          expected: { label: "预计耗时", sample: "3" },
        },
      },
      {
        suffix: "done",
        label: "系统维护完成",
        text: "✅ 后端维护完成，服务已恢复",
        params: {},
      },
    ],
  }),
];

/** Ordered distinct tags derived automatically from `announcementCatalog`. */
export const announcementTags: readonly string[] = (() => {
  const ordered: string[] = [];
  const seen = new Set<string>();
  for (const entry of announcementCatalog) {
    for (const tag of entry.tags) {
      if (seen.has(tag)) continue;
      seen.add(tag);
      ordered.push(tag);
    }
  }
  return ordered;
})();

/** Derived fallback label table for OperationHistory and UI consumers. */
export const announcementEventLabels: Readonly<Record<string, string>> = (() => {
  const labels: Record<string, string> = {};
  for (const entry of announcementCatalog) {
    labels[entry.key] = entry.label;
    if (entry.action) labels[entry.action] = entry.label;
  }
  return labels;
})();

/** Admin/ops events that appear in event logs without Bot broadcast templates. */
export type InternalEventEntry = {
  label: string;
  logCategory?: EventLogCategory;
  logDetails?: (input: EventDisplayInput) => string[];
};

const SHOP_CHANGE_LABELS: Readonly<Record<string, string>> = {
  pricing: "计费规则",
  assets: "资产定义",
  effects: "计费效果",
  settings: "店铺设置",
};

const PLAYER_STATUS_LABELS: Readonly<Record<string, string>> = {
  active: "已启用",
  disabled: "已停用",
  banned: "已封禁",
};

const CLIMATE_MODE_LABELS: Readonly<Record<string, string>> = {
  off: "关闭",
  cool: "制冷",
  heat: "制热",
  auto: "自动",
  dry: "除湿",
  fan_only: "送风",
};

export const internalEventCatalog: Readonly<Record<string, InternalEventEntry>> = {
  "climate.set_mode": { label: "切换空调模式" },
  "climate.set_fan_mode": { label: "调整风速" },
  "card.state": { label: "读卡状态变化" },
  "led.set": { label: "灯光" },
  "cabinet.credit": {
    label: "机内加币",
    logDetails: ({ kind, payload }) =>
      kind === "signal"
        ? cabinetLogDetails(payload, typeof payload.credits === "number" ? [`增加 ${payload.credits} 币`] : [])
        : [],
  },
  "cabinet.activity": {
    label: "机台活动",
    logDetails: ({ kind, payload }) => (kind === "signal" ? cabinetLogDetails(payload) : []),
  },
  "host.stop": { label: "停止当前游戏" },
  "host.key": { label: "远程按键" },
  "host.text": { label: "文字输入" },
  "host.tasks.list": { label: "任务中心" },
  "host.tasks.remove": { label: "删除任务记录" },
  "host.tasks.retry": { label: "重试任务" },
  "host.maintenance.set": { label: "维护模式" },
  "host.log.read": { label: "读取启动器日志" },
  "host.update.check": { label: "检查更新" },
  "host.update.apply": { label: "手动更新启动器" },
  "host.screenshot": { label: "截取画面" },
  "host.fs.list": { label: "列出目录" },
  "host.fs.read": { label: "读取文件" },
  "host.fs.write": { label: "写入文件" },
  "host.fs.mkdir": { label: "创建目录" },
  "host.fs.rename": { label: "重命名路径" },
  "host.fs.copy": { label: "复制路径" },
  "host.fs.delete": { label: "删除路径" },
  "host.powershell": { label: "执行 PowerShell" },
  "host.download.inspect": { label: "解析远程下载" },
  "host.download.start": { label: "开始远程下载" },
  "host.download.status": { label: "查询下载状态" },
  "host.download.captcha": { label: "提交下载滑块验证" },
  "host.download.cancel": { label: "取消远程下载" },
  "host.archive.extract": { label: "解包压缩文件" },
  "host.archive.smartApply": { label: "确认放置智能解包" },
  "host.archive.smartDiscard": { label: "放弃智能解包" },
  "host.archive.status": { label: "查询解包状态" },
  "host.archive.cancel": { label: "取消解包" },
  "checkout.archived": {
    label: "归档账单",
    logCategory: "checkout",
    logDetails: ({ payload }) => (typeof payload.checkoutId === "string" ? [`账单：${payload.checkoutId}`] : []),
  },
  "checkout.restored": {
    label: "恢复账单",
    logCategory: "checkout",
    logDetails: ({ payload }) => (typeof payload.checkoutId === "string" ? [`账单：${payload.checkoutId}`] : []),
  },
  "machine.login": {
    label: "机台刷卡登录",
    logCategory: "device",
    logDetails: ({ payload }) => {
      const out: string[] = [];
      if (typeof payload.result === "string") out.push(`结果：${payload.result}`);
      if (typeof payload.responseCode === "number") out.push(`HTTP ${payload.responseCode}`);
      if (typeof payload.errorMessage === "string" && payload.errorMessage) out.push(payload.errorMessage);
      return out;
    },
  },
  "order.voided": {
    label: "订单被否决",
    logCategory: "redeem",
    logDetails: ({ payload }) => (typeof payload.reason === "string" && payload.reason ? [`原因：${payload.reason}`] : []),
  },
  "order.restored": {
    label: "撤销订单否决",
    logCategory: "redeem",
    logDetails: ({ payload }) => (typeof payload.reason === "string" && payload.reason ? [`原因：${payload.reason}`] : []),
  },
  "resource.visited": { label: "访问资源链接", logCategory: "session" },
  "signup.granted": { label: "新玩家赠礼", logCategory: "wallet" },
  // Kept in the record and not announced: nobody did anything the shop would be told of.
  "card.linked": { label: "记住刷过的卡", logCategory: "shop" },
  "player.renamed": { label: "聊天昵称更新", logCategory: "shop" },
  // A table seat's own event tells of sitting down; stays ending are not news.
  "occupancy.held": { label: "入座占用", logCategory: "session" },
  "occupancy.ended": { label: "占用结束", logCategory: "session" },
  "kiosk.receipt.closed": { label: "关闭兑换小票", logCategory: "redeem" },
  "player.changed": {
    label: "玩家档案",
    logCategory: "shop",
    logDetails: ({ payload }) => {
      if (payload.action === "cashier.register") return ["前台建档"];
      if (typeof payload.status === "string") {
        return [`状态：${PLAYER_STATUS_LABELS[payload.status] ?? payload.status}`];
      }
      return [];
    },
  },
  "player.deleted": {
    label: "删除玩家档案",
    logCategory: "shop",
    logDetails: ({ payload }) =>
      typeof payload.displayName === "string" && payload.displayName ? [`档案：${payload.displayName}`] : [],
  },
  // No longer written: what it stood for says itself now. Kept so that those on the log still read.
  "shop.changed": {
    label: "店铺配置",
    logCategory: "shop",
    logDetails: ({ payload }) =>
      typeof payload.what === "string" ? [`变更：${SHOP_CHANGE_LABELS[payload.what] ?? payload.what}`] : [],
  },
  "idle.settings.changed": { label: "闲置关机设置", logCategory: "shop" },
  // Each says what differs in its effects.
  "resource.created": { label: "添加资源", logCategory: "shop" },
  "resource.updated": { label: "修改资源", logCategory: "shop" },
  "resource.deleted": { label: "删除资源", logCategory: "shop" },
  "resource_group.created": { label: "添加资源组", logCategory: "shop" },
  "resource_group.updated": { label: "修改资源组", logCategory: "shop" },
  "resource_group.deleted": { label: "删除资源组", logCategory: "shop" },
  "node.created": { label: "添加硬件节点", logCategory: "shop" },
  "node.updated": { label: "修改硬件节点", logCategory: "shop" },
  "node.deleted": { label: "删除硬件节点", logCategory: "shop" },
  "bot.created": { label: "添加机器人", logCategory: "shop" },
  "bot.updated": { label: "修改机器人", logCategory: "shop" },
  "bot.deleted": { label: "删除机器人", logCategory: "shop" },
  "bot.chats.changed": { label: "修改机器人群聊目录", logCategory: "shop" },
  "ha_connection.updated": { label: "修改 Home Assistant 连接", logCategory: "shop" },
  "pricing_plan.created": { label: "添加计费方案", logCategory: "shop" },
  "pricing_plan.updated": { label: "修改计费方案", logCategory: "shop" },
  "pricing_plan.archived": { label: "归档计费方案", logCategory: "shop" },
  "pricing_plan.restored": { label: "恢复计费方案", logCategory: "shop" },
  "pricing_effect.created": { label: "添加计费效果", logCategory: "shop" },
  "pricing_effect.updated": { label: "修改计费效果", logCategory: "shop" },
  "pricing_effect.archived": { label: "归档计费效果", logCategory: "shop" },
  "pricing_effect.restored": { label: "恢复计费效果", logCategory: "shop" },
  "pricing_change.scheduled": { label: "排定调价", logCategory: "shop" },
  "pricing_change.updated": { label: "修改调价计划", logCategory: "shop" },
  "pricing_change.cancelled": { label: "取消调价计划", logCategory: "shop" },
  "pricing_change.applied": { label: "调价生效", logCategory: "shop" },
  "pricing_change.failed": { label: "调价未能生效", logCategory: "shop" },
  "asset_definition.created": { label: "添加资产定义", logCategory: "shop" },
  "asset_definition.updated": { label: "修改资产定义", logCategory: "shop" },
  "asset_definition.archived": { label: "归档资产定义", logCategory: "shop" },
  "asset_definition.restored": { label: "恢复资产定义", logCategory: "shop" },
  "present.created": { label: "添加礼物", logCategory: "redeem" },
  "present.archived": { label: "归档礼物", logCategory: "redeem" },
  "present.restored": { label: "恢复礼物", logCategory: "redeem" },
  "redeem_code.created": { label: "添加兑换码", logCategory: "redeem" },
  "redeem_code.revoked": { label: "撤销兑换码", logCategory: "redeem" },
  "gift_store.updated": { label: "修改充值商店", logCategory: "redeem" },
  "shop.installed": { label: "安装店铺", logCategory: "shop" },
  "shop.updated": { label: "修改店铺资料", logCategory: "shop" },
  "settings.updated": { label: "修改店铺设置", logCategory: "shop" },
  "model_settings.updated": { label: "修改大模型设置", logCategory: "shop" },
  "report_settings.updated": { label: "修改统计设置", logCategory: "shop" },
  "ha_watchers.updated": { label: "修改 Home Assistant 监听数量", logCategory: "shop" },
  "billing.enabled": { label: "启用计费", logCategory: "shop" },
  "member.added": { label: "添加成员", logCategory: "shop" },
  "member.updated": { label: "修改成员", logCategory: "shop" },
  "member.removed": { label: "移除成员", logCategory: "shop" },
  "member.permissions_updated": { label: "修改成员权限", logCategory: "shop" },
  "member.billing_access_changed": { label: "修改账务权限", logCategory: "shop" },
  "identity_group.created": { label: "添加身份组", logCategory: "shop" },
  "identity_group.updated": { label: "修改身份组", logCategory: "shop" },
  "identity_group.deleted": { label: "删除身份组", logCategory: "shop" },
  "ha_connection.deleted": { label: "删除 Home Assistant 连接", logCategory: "shop" },
  "seat.changed": { label: "上下桌", logCategory: "session" },
};

/** Unified event-log display labels derived from `announcementCatalog` + `internalEventCatalog`. */
export const eventDisplayLabels: Readonly<Record<string, string>> = (() => {
  const labels: Record<string, string> = {};
  for (const entry of announcementCatalog) {
    const label = entry.logLabel ?? entry.label;
    labels[entry.key] = label;
    if (entry.action) labels[entry.action] = label;
  }
  for (const [key, entry] of Object.entries(internalEventCatalog)) {
    labels[key] = entry.label;
  }
  return labels;
})();

/** Event names grouped by admin event-log filter category, derived automatically from the unified catalog. */
export const eventLogCategoryNames: Readonly<Record<Exclude<EventLogCategory, "device">, readonly string[]>> = (() => {
  const buckets: Record<Exclude<EventLogCategory, "device">, Set<string>> = {
    checkout: new Set(),
    session: new Set(),
    wallet: new Set(),
    redeem: new Set(),
    shop: new Set(),
  };
  for (const entry of announcementCatalog) {
    if (!entry.logCategory || entry.logCategory === "device") continue;
    buckets[entry.logCategory].add(entry.key);
  }
  for (const [key, entry] of Object.entries(internalEventCatalog)) {
    if (!entry.logCategory || entry.logCategory === "device") continue;
    buckets[entry.logCategory].add(key);
  }
  return {
    checkout: [...buckets.checkout],
    session: [...buckets.session],
    wallet: [...buckets.wallet],
    redeem: [...buckets.redeem],
    shop: [...buckets.shop],
  };
})();

const announcementLogEntries = new Map<string, AnnouncementEntry>();
for (const entry of announcementCatalog) {
  if (!announcementLogEntries.has(entry.key)) announcementLogEntries.set(entry.key, entry);
  if (entry.action && !announcementLogEntries.has(entry.action)) announcementLogEntries.set(entry.action, entry);
}

const changeEventTitle = (input: EventDisplayInput): string => {
  const to = input.payload.to;
  if (input.capability === "host" && input.name === "maintenance") {
    return to === true ? "机台进入维护" : "机台结束维护";
  }
  if (input.name === "power") return to === "on" ? "电源已开启" : "电源已关闭";
  if (input.name === "link") return to === "online" ? "机台已连接" : "机台已断开";
  if (input.name === "idle") return to === true ? "已闲置" : "恢复使用";
  if (input.name === "climate" && to && typeof to === "object") {
    const setting = to as { mode?: string; temperature?: number | null };
    const mode = CLIMATE_MODE_LABELS[String(setting.mode ?? "")] ?? String(setting.mode ?? "");
    return setting.mode !== "off" && typeof setting.temperature === "number"
      ? `空调：${mode} ${setting.temperature}°`
      : `空调：${mode}`;
  }
  return input.name;
};

/**
 * Self-declared display description for any `shop_events` row, reusing the unified
 * event catalog (`announcementCatalog` + `internalEventCatalog`) and shared `params`.
 */
export function describeEventDisplay(input: EventDisplayInput): EventDisplayDescription {
  const { kind, name, payload } = input;
  const refusedAction = kind === "signal" && name.endsWith(".refused") ? name.slice(0, -".refused".length) : null;

  let title: string;
  if (name === "bot.command") {
    title = `/${[String(payload.command ?? ""), ...(Array.isArray(payload.args) ? payload.args.map(String) : [])].join(" ")}`;
  } else if (refusedAction) {
    const actionLabel = eventDisplayLabels[refusedAction] ?? refusedAction;
    title = `${actionLabel}被拒绝`;
  } else if (kind === "change") {
    title = changeEventTitle(input);
  } else if (name === "card.login") {
    title = payload.result === "ok" ? "游戏登录成功" : "游戏拒绝了卡片";
  } else {
    title = eventDisplayLabels[name] ?? name;
  }

  const details: string[] = [];
  const annEntry = announcementLogEntries.get(name);
  if (annEntry?.logDetails) {
    const values = extractAnnouncementValues(annEntry.key, { payload });
    details.push(...annEntry.logDetails(input, values));
  } else {
    const internal = internalEventCatalog[name];
    if (internal?.logDetails) details.push(...internal.logDetails(input));
  }

  if (typeof payload.presentName === "string" && payload.presentName) details.push(payload.presentName);
  if (typeof payload.summary === "string" && payload.summary) details.push(payload.summary);
  if (typeof payload.price === "number") details.push(`¥${yuanOf(payload.price as Cents).toFixed(2)}`);
  if (typeof payload.orderId === "string" && payload.orderId) details.push(`订单：${payload.orderId}`);

  if (refusedAction) {
    const code = String(payload.code ?? "");
    const message = typeof payload.message === "string" ? payload.message : "";
    const reason = REFUSAL_WORDS[code] ?? (message || code);
    if (reason) details.push(reason);
    const bill = payload.bill as { settlementPreview?: { total?: unknown } } | undefined;
    if (typeof bill?.settlementPreview?.total === "number") {
      details.push(`应付 ¥${bill.settlementPreview.total.toFixed(2)}`);
    }
  }

  return { title, details };
}

const entries = new Map(announcementCatalog.map((entry) => [entry.key, entry]));
const customMatchedEntries = announcementCatalog.filter((entry) => typeof entry.match === "function");

export function announcementEntry(key: string): AnnouncementEntry | undefined {
  return entries.get(key);
}

export function isAnnouncementKey(value: string): boolean {
  return entries.has(value);
}

/** Merged declared params for an entry (`announcementBaseParams` + event-own `params`). */
export function announcementParamsOf(key: string): Readonly<Record<string, AnnouncementParam>> {
  const entry = entries.get(key);
  if (!entry) return {};
  return entry.kind === "notice" ? entry.params : { ...announcementBaseParams, ...entry.params };
}

/** The example values an entry's preview is filled from, derived from its declared `params`. */
export function announcementSamplesOf(key: string): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(announcementParamsOf(key)).map(([paramKey, param]) => [paramKey, param.sample]),
  );
}

/** Extract announcement template variables dynamically from the event's declared `params`. */
export function extractAnnouncementValues(key: string, input: AnnouncementExtractInput): Record<string, string> {
  const entry = entries.get(key);
  if (!entry) return {};
  const result: Record<string, string> = {};
  for (const [paramKey, param] of Object.entries(entry.params)) {
    if (!param.from) continue;
    const value = param.from(input);
    if (value !== undefined) result[paramKey] = value;
  }
  return result;
}

/** What an entry is called on its own: an attempt's outcome after its action. */
export function announcementLabel(key: string): string {
  const entry = entries.get(key);
  if (!entry) return key;
  if (entry.kind !== "attempt") return entry.label;
  const outcomes = announcementCatalog.filter((other) => other.action === entry.action);
  return outcomes.length > 1
    ? `${entry.label} · ${attemptOutcomes.find((o) => o.outcome === entry.outcome)!.label}`
    : entry.label;
}

/** Results of an action, as an attempt's outcome. A request nobody answered failed. */
const OUTCOMES: Record<string, AttemptOutcome> = {
  sent: "sent",
  failed: "failed",
  unanswered: "failed",
  refused: "refused",
};

/** Actions whose routing is owned exclusively by custom entry `match` rules. */
const CUSTOM_MATCHED_PREFIXES = new Set([
  "power.changed",
  "climate.changed",
  "seat.changed",
  "host.maintenance.changed",
  "game.restarted",
  "power.off.",
  "climate.off.",
  "coin.",
  "door.record",
]);

/**
 * The entry an event is told under, if any. `type` is the event's type
 * (`deviceEventType`); a request itself is not news, only how it went.
 */
export function announcementKeyOf(event: AnnouncementMatchInput): string | null {
  const matched = customMatchedEntries.find((entry) => entry.match!(event));
  if (matched) return matched.key;
  for (const prefix of CUSTOM_MATCHED_PREFIXES) {
    if (event.type === prefix || event.type.startsWith(prefix)) return null;
  }
  const dot = event.type.lastIndexOf(".");
  const outcome = dot > 0 ? OUTCOMES[event.type.slice(dot + 1)] : undefined;
  if (outcome) {
    const key = `${event.type.slice(0, dot)}.${outcome}`;
    return entries.has(key) ? key : null;
  }
  return entries.has(event.type) ? event.type : null;
}
