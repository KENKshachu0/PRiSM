import type { AssetDefinition, AssetHoldingChanges, AssetLedgerEntry, PricingEffect } from "./assets";
import { describeConfigChange, type ConfigAction, type ConfigEntity, type ConfigFieldChange, type ConfigRow } from "./config-changes";
import type { DeviceEvent, DeviceEventVia } from "./device-events";
import { yuanOf, type Cents } from "./money";
import type { PricingConfig } from "./pricing-config";
import type { Present, PresentClaim, RedeemCode } from "./redeem";
import type { DeclaredEffectRecord } from "./effect-declarations";
import type { Session } from "./session";
import type { PlayerCheckout, SettlementRecord } from "./settlement";
import type { Player, PlayerStatus, PricingCapHistoryEntry, PricingHistoryEntry } from "./storage-ports";

/**
 * Something that happened at a shop and changes what it keeps. The event is the
 * reason and its effects are the changes: committing them together is the only
 * way those things change, so every change can be read back off the event log
 * with why it happened.
 *
 * A new kind of change is a member of `EventEffect`, what the event keeps saying
 * of it (`EventEffectRecord`), and its writer in the storage adapter. Neither
 * the commit nor the event log changes.
 */
export type ShopEvent = {
  /** The same for the same happening wherever it may happen only once: committing it again fails. */
  id: string;
  name: string;
  /** Whom it happened to; `null` for what happens to the shop alone, such as restocking. */
  playerId: string | null;
  staffId?: string | null;
  /** The resource it happened at, when there is one. */
  resourceId?: string | null;
  /** Capability namespace for the event; defaults to `"shop"`. */
  capability?: string;
  /** Event origin; defaults to `"platform"`. */
  origin?: DeviceEvent["origin"];
  operationId?: string | null;
  parentOperationId?: string | null;
  /** Why, in full: what was bought, redeemed or settled, and what staff said. */
  payload: Record<string, unknown>;
  occurredAt: Date;
  via?: DeviceEventVia | null;
};

export type EventEffect =
  /** The player's holdings move. `changes` is what moved, `holdings` how the stored rows end up. */
  | { kind: "asset"; holdings: AssetHoldingChanges; changes: readonly AssetLedgerEntry[] }
  /** A present was had: what use limits of codes and per-player limits count. */
  | { kind: "claim"; claim: PresentClaim }
  /**
   * A physical card becomes the event's player's at this shop, or stops being theirs. The shop
   * keeps a keyed hash of it and the card encrypted, never the number.
   */
  | { kind: "player_card"; action: "bind"; cardId: string; cardHash: string; cardEncrypted: string; cardType: string; source: "scan" | "reader" }
  | { kind: "player_card"; action: "unbind"; cardId: string; cardType: string }
  /** The counter's card that finds this player's cashier profile. */
  | { kind: "cashier_card"; cardKind: string; cardUid: string }
  /** The player the event is about was created. */
  | { kind: "player"; player: Player }
  /** The player's profile or shop-level options changed. */
  | { kind: "player_update"; status?: PlayerStatus; displayName?: string; reportExcluded?: boolean; privacyMode?: boolean }
  /** An external identity was bound to or removed from the player. */
  | { kind: "player_identity"; action: "bind" | "unbind"; provider: string; subject: string; createdAt?: Date }
  /** What an identity's platform now calls the player. */
  | { kind: "player_identity"; action: "rename"; provider: string; subject: string; displayName: string }
  /** A platform account's code was used to bind an identity, and binds nothing again. */
  | { kind: "binding_code"; userId: string; codeHash: string }
  /** Every identity of one provider becomes the other's, keeping whose it is and what the chat calls them. */
  | { kind: "identity_conversion"; sourceProvider: string; targetProvider: string }
  /** A transfer paid for this and can pay for nothing else. */
  | { kind: "payment"; receipt: PaymentReceipt }
  /**
   * The player's visits change. `close` stops what is still running and ends the
   * table seat on it, `open` starts new ones, `pay` marks what a bill settled.
   * One switch is one effect with both a close and an open.
   */
  | { kind: "visit"; close?: readonly Session[]; open?: readonly Session[]; pay?: readonly Session[] }
  /** Where the player sits now: `null` for no longer seated. `leftResourceId` is the table they got up from. */
  | { kind: "seat"; seat: TableSeat | null; leftResourceId?: string | null }
  /** A bill is written, with what it counts towards caps and once-per-period rules. */
  | {
    kind: "bill";
    checkout: PlayerCheckout;
    settlements: readonly SettlementRecord[];
    pricingHistory: readonly PricingHistoryEntry[];
    pricingCapHistory: readonly PricingCapHistoryEntry[];
  }
  /** A purchase's transfer screenshots are kept under `orderId`, outside the event: they are too big for it. */
  | { kind: "proofs"; orderId: string; proofs: readonly string[] }
  /** What a kiosk has left of the products it counts moves: by what left it, or to what staff counted. */
  | { kind: "stock"; resourceId: string; changes: readonly StockChange[] }
  /** A pricing plan is added (`before` is `null`) or edited. Plans are archived, never removed. */
  | { kind: "pricing_plan"; before: PricingConfig | null; after: PricingConfig }
  | { kind: "pricing_effect"; before: PricingEffect | null; after: PricingEffect }
  /** An asset definition or a present is added (`before` is `null`) or edited. Both are archived, never removed. */
  | { kind: "asset_definition"; before: AssetDefinition | null; after: AssetDefinition }
  | { kind: "present"; before: Present | null; after: Present }
  /** New redeem codes for a present. Codes are only ever added, and revoked by editing them. */
  | { kind: "redeem_codes"; presentName: string; codes: readonly RedeemCode[] }
  /** A redeem code is edited, as when it is revoked. */
  | { kind: "redeem_code"; before: RedeemCode; after: RedeemCode }
  /** One of the settings a shop keeps under a key is written. `before` is left out when it had never been set. */
  | { kind: "app_setting"; key: string; before?: unknown; after: unknown }
  /** A scheduled price change moves on: see `PricingScheduleStep`. `name` is what the log calls it. */
  | { kind: "pricing_schedule"; changeId: string; name: string; step: PricingScheduleStep }
  /**
   * One row of the shop's setup is added (`before` is `null`), edited or removed (`after` is `null`). `key` names the row,
   * `name` is what the log calls the thing. A row that does not differ changes nothing and leaves no record.
   */
  | { kind: "config"; entity: ConfigEntity; key: Readonly<Record<string, string>>; name: string; before: ConfigRow | null; after: ConfigRow | null }
  /** The account is done with the receipt a kiosk's screen showed it. */
  | { kind: "receipt_closed"; resourceId: string; userId: string }
  /** A kiosk exchange leaves the account the receipt that kiosk's screen shows. */
  | { kind: "kiosk_cart"; resourceId: string; userId: string; receipt: unknown; receiptExpiresAt: Date }
  /** A resource occupancy stay started, refreshed, or ended atomically with its event. */
  | {
    kind: "occupancy";
    resourceId: string;
    source: string;
    at: Date;
    close?: readonly { id: string; reason: "timeout" | "replaced" | "left" | "billing_ended" }[];
    refresh?: readonly { id: string; expiresAt: Date }[];
    start?: { id: string; playerId: string; expiresAt: Date | null; sessionIds?: readonly string[] } | null;
  };

/** A scheduled price change that is new, as it is first written. */
export type PricingScheduleOrigin = {
  source: "edit" | "schedule" | "restore";
  restoredFrom: string | null;
  note: string | null;
  actorId: string | null;
  actorName: string | null;
};

/**
 * What happens to a scheduled price change. `target` is the price list it will put in place, as stored. A change applied or
 * refused the moment it is made was never scheduled: `created` writes it as it ends up.
 */
export type PricingScheduleStep =
  | ({ action: "scheduled"; effectiveAt: string; target: string } & PricingScheduleOrigin)
  | { action: "edited"; effectiveAt: string; target: string; note: string | null }
  /** An edit made before it takes effect is taken into what it will put in place. */
  | { action: "carried"; target: string }
  | { action: "cancelled" }
  | { action: "applied"; effectiveAt: string; bindings: string; notes: string | null; created?: PricingScheduleOrigin }
  | { action: "failed"; effectiveAt: string; code: string; notes: string; created?: PricingScheduleOrigin & { target: string } };

/** One product's stock: moved by `delta`, or counted as `quantity` (`null` stops counting it). */
export type StockChange =
  | { productId: string; productName: string; delta: number }
  | { productId: string; productName: string; quantity: number | null };

/** A player's place at a table. `sessionId` is the game's visit, or a placeholder while waiting. */
export type TableSeat = {
  resourceId: string;
  sessionId: string;
  entrySessionId: string | null;
  /** Whether sitting down started the waiting visit, so getting up may stop it. */
  entryOwned: boolean;
  joinedAt: string;
};

/** A transfer as read off its screenshot. `paymentTime` is the local time it shows, in `timeZone`. */
export type PaymentReceipt = {
  platform: "wechat" | "alipay";
  orderNumber: string;
  amountCents: number;
  paymentTime: string;
  timeZone: string;
};

/** What an event keeps saying one of its effects did. One asset effect leaves a record per change. */
export type EventEffectRecord =
  /** The effects declared in `effect-declarations.ts`; theirs are made from the declaration. */
  | DeclaredEffectRecord
  /** `delta` is in stored units; `reason` tells the changes of one event apart, such as a coupon from the payment. */
  | { kind: "asset"; assetType: string; assetCode: string; delta: number; reason: string }
  | { kind: "player" }
  | { kind: "player_update"; status?: PlayerStatus; displayName?: string; reportExcluded?: boolean; privacyMode?: boolean }
  | { kind: "player_identity"; action: "bind" | "unbind"; provider: string; subject: string }
  | { kind: "player_identity"; action: "rename"; provider: string; subject: string; displayName: string }
  /** Never the number, its hash or its encryption. */
  | { kind: "player_card"; action: "bind" | "unbind"; cardId: string; cardType: string }
  | { kind: "cashier_card"; cardKind: string }
  /** Never the code, nor what it hashes to. */
  | { kind: "binding_code" }
  | { kind: "identity_conversion"; sourceProvider: string; targetProvider: string }
  | { kind: "payment"; platform: PaymentReceipt["platform"]; orderNumber: string }
  /** One visit effect leaves a record per change. */
  | { kind: "visit"; change: "closed" | "opened" | "paid"; sessionId: string; planId: string | null }
  | { kind: "seat"; resourceId: string | null; leftResourceId: string | null }
  | { kind: "bill"; checkoutId: string }
  | { kind: "proofs"; orderId: string; count: number }
  /** Which fields differ; never a secret's value. `id` is the row's key, its parts joined by `/`. */
  | { kind: "config"; entity: ConfigEntity; id: string; name: string; action: ConfigAction; changes: readonly ConfigFieldChange[] }
  | { kind: "pricing_schedule"; changeId: string; name: string; action: PricingScheduleStep["action"] }
  /** Never the codes themselves: whoever has one can redeem it. */
  | { kind: "redeem_codes"; presentId: string; presentName: string; codeIds: readonly string[] }
  | { kind: "receipt_closed"; resourceId: string }
  | { kind: "kiosk_cart"; resourceId: string }
  | { kind: "occupancy"; resourceId: string; action: "started" | "ended" | "refreshed"; replacedCount?: number };

export type ShopEventStore = {
  /** Writes the event and applies its effects, all or none. Answers the event as it was written. */
  commit(event: ShopEvent, effects: readonly EventEffect[]): Promise<DeviceEvent>;
};

/** The effect of a player's holdings moving. */
export const assetEffect = (holdings: AssetHoldingChanges, changes: readonly AssetLedgerEntry[]): EventEffect =>
  ({ kind: "asset", holdings, changes });

/** Optional entity name resolvers supplied by the server when rendering effects for display. */
export type EffectLabelContext = {
  assetName?: (assetType: string, assetCode: string) => string | undefined;
  presentName?: (presentId: string) => string | undefined;
  planName?: (planId: string) => string | undefined;
  resourceName?: (resourceId: string) => string | undefined;
};

/** Self-declared human-readable description of one recorded event effect. */
export type EffectDescription = {
  kind: EventEffectRecord["kind"];
  /** Category label owned by this effect kind (e.g. "资产变动", "玩家资料"). */
  label: string;
  /** Template string with `{param}` placeholders, self-declared by this effect. */
  template: string;
  /** Resolved parameter values for the template. */
  params: Record<string, string>;
  /** Final rendered text from `template` + `params`. */
  text: string;
};

type EffectDescriptor<Kind extends EventEffectRecord["kind"]> = {
  label: string;
  describe(
    record: Extract<EventEffectRecord, { kind: Kind }>,
    context: EffectLabelContext,
  ): { template: string; params: Record<string, string> };
};

const renderTemplate = (template: string, params: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (_, key: string) => params[key] ?? "");

const formatSignedDelta = (assetType: string, delta: number): string => {
  const sign = delta > 0 ? "+" : "";
  if (assetType === "currency") {
    return `${sign}${yuanOf(delta as Cents).toFixed(2)}`;
  }
  return `${sign}${delta}`;
};

const PLAYER_STATUS_TEXT: Record<PlayerStatus, string> = {
  active: "已启用",
  disabled: "已停用",
  banned: "已封禁",
};

const VISIT_CHANGE_TEXT: Record<"closed" | "opened" | "paid", string> = {
  opened: "开始",
  closed: "停止",
  paid: "结清",
};

const PRICING_SCHEDULE_TEXT: Record<PricingScheduleStep["action"], string> = {
  scheduled: "排定",
  edited: "修改",
  carried: "同步改动到",
  cancelled: "取消",
  applied: "生效",
  failed: "未能生效",
};

const PAYMENT_PLATFORM_TEXT: Record<PaymentReceipt["platform"], string> = {
  wechat: "微信",
  alipay: "支付宝",
};

/**
 * Exhaustive self-describing registry for every `EventEffectRecord`.
 * Each effect owns its own label, template wording, and parameter extraction so
 * UI and API consumers never hardcode per-effect formatting branches.
 */
export const effectDescriptors: { [Kind in EventEffectRecord["kind"]]: EffectDescriptor<Kind> } = {
  asset: {
    label: "资产变动",
    describe: (record, ctx) => ({
      template: "{asset} {delta}",
      params: {
        asset: ctx.assetName?.(record.assetType, record.assetCode) ?? record.assetCode,
        delta: formatSignedDelta(record.assetType, record.delta),
        assetType: record.assetType,
        assetCode: record.assetCode,
        reason: record.reason,
      },
    }),
  },
  claim: {
    label: "领取礼物",
    describe: (record, ctx) => ({
      template: record.codeId ? "领取 {present}（兑换码）" : "领取 {present}",
      params: {
        present: ctx.presentName?.(record.presentId) ?? record.presentId,
        ...(record.codeId ? { codeId: record.codeId } : {}),
      },
    }),
  },
  player: {
    label: "新建玩家",
    describe: () => ({
      template: "创建玩家档案",
      params: {},
    }),
  },
  player_update: {
    label: "玩家资料",
    describe: (record) => {
      const parts: string[] = [];
      const params: Record<string, string> = {};
      if (record.status !== undefined) {
        const text = PLAYER_STATUS_TEXT[record.status] ?? record.status;
        parts.push(`状态：${text}`);
        params.status = text;
      }
      if (record.displayName !== undefined) {
        parts.push(`昵称：${record.displayName}`);
        params.displayName = record.displayName;
      }
      if (record.reportExcluded !== undefined) {
        const text = record.reportExcluded ? "排除" : "计入";
        parts.push(`报表：${text}`);
        params.reportExcluded = text;
      }
      if (record.privacyMode !== undefined) {
        const text = record.privacyMode ? "开启" : "关闭";
        parts.push(`隐私模式：${text}`);
        params.privacyMode = text;
      }
      params.changes = parts.join("，") || "更新资料";
      return { template: "{changes}", params };
    },
  },
  player_identity: {
    label: "外部身份",
    describe: (record): { template: string; params: Record<string, string> } => {
      const params = { provider: record.provider, subject: record.subject, action: record.action === "bind" ? "绑定" : record.action === "unbind" ? "解绑" : "改名" };
      if (record.action === "rename") return { template: "{provider}:{subject} 昵称改为 {name}", params: { ...params, name: record.displayName } };
      // A web account is known by an id nobody reads.
      if (record.provider === "web-account") return { template: record.action === "bind" ? "关联网页账号" : "解除网页账号关联", params };
      return { template: record.action === "bind" ? "绑定 {provider}:{subject}" : "解绑 {provider}:{subject}", params };
    },
  },
  player_card: {
    label: "实体卡",
    describe: (record) => ({
      template: record.action === "bind" ? "绑定一张 {card} 卡" : "移除一张 {card} 卡",
      params: { card: record.cardType, cardId: record.cardId },
    }),
  },
  cashier_card: {
    label: "前台档案卡",
    describe: (record) => ({ template: "用 {kind} 卡建立前台档案", params: { kind: record.cardKind } }),
  },
  binding_code: {
    label: "绑定验证码",
    describe: () => ({ template: "验证码已使用", params: {} }),
  },
  identity_conversion: {
    label: "身份类型转换",
    describe: (record) => ({
      template: "{from} 身份改为 {to}",
      params: { from: record.sourceProvider, to: record.targetProvider },
    }),
  },
  payment: {
    label: "付款凭证",
    describe: (record) => ({
      template: "{platform}单号 {orderNumber}",
      params: {
        platform: PAYMENT_PLATFORM_TEXT[record.platform] ?? record.platform,
        orderNumber: record.orderNumber,
      },
    }),
  },
  visit: {
    label: "计费场次",
    describe: (record, ctx) => ({
      template: "{action} {plan}",
      params: {
        action: VISIT_CHANGE_TEXT[record.change],
        plan: (record.planId ? ctx.planName?.(record.planId) : undefined) ?? record.planId ?? "场次",
        sessionId: record.sessionId,
      },
    }),
  },
  seat: {
    label: "桌位变更",
    describe: (record, ctx): { template: string; params: Record<string, string> } => {
      const to = record.resourceId ? (ctx.resourceName?.(record.resourceId) ?? record.resourceId) : null;
      const from = record.leftResourceId ? (ctx.resourceName?.(record.leftResourceId) ?? record.leftResourceId) : null;
      if (from && to) return { template: "换桌 {from} → {to}", params: { from, to } };
      if (to) return { template: "入座 {to}", params: { to } };
      if (from) return { template: "离座 {from}", params: { from } };
      return { template: "清除座位", params: {} };
    },
  },
  bill: {
    label: "生成账单",
    describe: (record) => ({
      template: "账单 {checkoutId}",
      params: { checkoutId: record.checkoutId },
    }),
  },
  proofs: {
    label: "转账凭证",
    describe: (record) => ({
      template: "保存 {count} 张凭证",
      params: { orderId: record.orderId, count: String(record.count) },
    }),
  },
  stock: {
    label: "商品库存",
    describe: (record, ctx) => {
      const params = {
        resource: ctx.resourceName?.(record.resourceId) ?? record.resourceId,
        product: record.productName,
      };
      if ("delta" in record)
        return { template: "{product} 库存 {delta}", params: { ...params, delta: `${record.delta > 0 ? "+" : ""}${record.delta}` } };
      return record.quantity === null
        ? { template: "{product} 改为不限量", params }
        : { template: "{product} 库存设为 {quantity}", params: { ...params, quantity: String(record.quantity) } };
    },
  },
  config: {
    label: "配置修改",
    describe: describeConfigChange,
  },
  redeem_codes: {
    label: "兑换码",
    describe: (record) => ({
      template: "新增 {count} 个「{present}」的兑换码",
      params: { count: String(record.codeIds.length), present: record.presentName },
    }),
  },
  pricing_schedule: {
    label: "调价计划",
    describe: (record) => ({
      template: "{action}「{name}」",
      params: { action: PRICING_SCHEDULE_TEXT[record.action], name: record.name },
    }),
  },
  receipt_closed: {
    label: "兑换小票",
    describe: (record, ctx) => ({
      template: "{resource} 的小票已看过",
      params: { resource: ctx.resourceName?.(record.resourceId) ?? record.resourceId },
    }),
  },
  kiosk_cart: {
    label: "小卖铺结算",
    describe: (record, ctx) => ({
      template: "{resource} 显示兑换结果",
      params: { resource: ctx.resourceName?.(record.resourceId) ?? record.resourceId },
    }),
  },
  occupancy: {
    label: "上机占座",
    describe: (record, ctx) => {
      const resource = ctx.resourceName?.(record.resourceId) ?? record.resourceId;
      if (record.action === "started") {
        return { template: "在 {resource} 上机", params: { resource } };
      }
      if (record.action === "ended") {
        return { template: "离开 {resource}", params: { resource } };
      }
      return { template: "刷新 {resource} 占座", params: { resource } };
    },
  },
};

export function describeEventEffect(
  record: EventEffectRecord,
  context: EffectLabelContext = {},
): EffectDescription {
  const descriptor = effectDescriptors[record.kind] as EffectDescriptor<EventEffectRecord["kind"]>;
  const { template, params } = descriptor.describe(record, context);
  return {
    kind: record.kind,
    label: descriptor.label,
    template,
    params,
    text: renderTemplate(template, params),
  };
}

export function describeEventEffects(
  records: readonly EventEffectRecord[] | undefined,
  context: EffectLabelContext = {},
): EffectDescription[] {
  return records?.length ? records.map((record) => describeEventEffect(record, context)) : [];
}
