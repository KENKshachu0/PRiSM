import { yuanOf, type Cents } from "../money";
import type { PaymentReceipt } from "../shop-event-effects";
import { effect, kept } from "./declare";

const formatSignedDelta = (assetType: string, delta: number): string => {
  const sign = delta > 0 ? "+" : "";
  return assetType === "currency" ? `${sign}${yuanOf(delta as Cents).toFixed(2)}` : `${sign}${delta}`;
};

export const asset = effect<"asset">()({
  fields: {
    // How the stored rows end up; the log keeps what moved.
    holdings: { log: "omit" },
    changes: {
      log: "show",
      each: { assetType: { log: "show" }, assetCode: { log: "show" }, delta: { log: "show" }, reason: { log: "show" }, refId: { log: "omit" } },
    },
  },
  /** One record per change. `delta` is in stored units; `reason` tells the changes of one event apart. */
  record: ({ changes }) => changes,
  write: { custom: "asset", tables: ["asset_holdings"] },
}).saying({
  label: "资产变动",
  refs: { assetCode: "asset" },
  describe: (record, names) => ({
    template: "{asset} {delta}",
    params: {
      asset: names.assetName?.(record.assetType, record.assetCode) ?? record.assetCode,
      delta: formatSignedDelta(record.assetType, record.delta),
      assetType: record.assetType,
      assetCode: record.assetCode,
      reason: record.reason,
    },
  }),
});

export const claim = effect<"claim">()({
  fields: {
    claim: {
      log: "show",
      fields: {
        playerId: { log: "omit", column: "player_id" },
        presentId: { log: "show", column: "present_id" },
        codeId: { log: "show", column: "code_id" },
        claimedAt: { log: "omit", column: "claimed_at" },
      },
    },
  },
  record: ({ claim }) => claim,
  write: { table: "present_claims", row: "insert", of: "claim", event: { id: "newId" } },
}).saying({
  label: "领取礼物",
  refs: { presentId: "present" },
  describe: (record, names) => ({
    template: record.codeId ? "领取 {present}（兑换码）" : "领取 {present}",
    params: {
      present: names.presentName?.(record.presentId) ?? record.presentId,
      ...(record.codeId ? { codeId: record.codeId } : {}),
    },
  }),
});

const PAYMENT_PLATFORM_TEXT: Record<PaymentReceipt["platform"], string> = { wechat: "微信", alipay: "支付宝" };

export const payment = effect<"payment">()({
  fields: {
    receipt: {
      log: "show",
      fields: {
        platform: { log: "show", column: "platform" },
        orderNumber: { log: "show", column: "order_number" },
        amountCents: { log: "omit", column: "amount_cents" },
        paymentTime: { log: "omit", column: "payment_time" },
        timeZone: { log: "omit", column: "time_zone" },
      },
    },
  },
  record: ({ receipt }) => receipt,
  // The table's primary key is the transfer: a second use of it fails the whole commit.
  write: { table: "verified_payment_receipts", row: "insert", of: "receipt", event: { purchase_id: "eventId", created_at: "occurredAt" } },
}).saying({
  label: "付款凭证",
  describe: (record) => ({
    template: "{platform}单号 {orderNumber}",
    params: { platform: PAYMENT_PLATFORM_TEXT[record.platform] ?? record.platform, orderNumber: record.orderNumber },
  }),
});

export const proofs = effect<"proofs">()({
  fields: { orderId: { log: "show" }, proofs: { log: "count" } },
  record: ({ orderId, proofs }) => ({ orderId, count: proofs }),
  write: { custom: "proofs", tables: ["self_service_gift_order_proofs"] },
}).saying({
  label: "转账凭证",
  describe: (record) => ({ template: "保存 {count} 张凭证", params: { orderId: record.orderId, count: String(record.count) } }),
});

export const redeem_codes = effect<"redeem_codes">()({
  fields: {
    presentName: { log: "show" },
    codes: {
      log: "show",
      each: {
        id: { log: "show" },
        presentId: { log: "show" },
        // Whoever has a code can redeem it.
        code: { log: "omit" },
        activeAt: { log: "omit" },
        expiresAt: { log: "omit" },
        maxUseCount: { log: "omit" },
        usageCount: { log: "omit" },
      },
    },
  },
  record: ({ presentName, codes }) => (codes.length
    ? [{ presentId: codes[0]!.presentId, presentName, codeIds: codes.map((code) => code.id) }]
    : []),
  write: { custom: "redeem_codes", tables: ["redeem_codes"] },
}).saying({
  label: "兑换码",
  describe: (record) => ({
    template: "新增 {count} 个「{present}」的兑换码",
    params: { count: String(record.codeIds.length), present: record.presentName },
  }),
});
