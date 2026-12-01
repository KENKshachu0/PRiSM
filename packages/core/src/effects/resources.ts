import { effect, kept } from "./declare";

export const stock = effect<"stock">()({
  fields: {
    resourceId: { log: "show" },
    changes: {
      log: "show",
      each: { productId: { log: "show" }, productName: { log: "show" }, delta: { log: "show" }, quantity: { log: "show" } },
    },
  },
  /** One record per product. */
  record: ({ resourceId, changes }) => changes.map((change) => ({ resourceId, ...change })),
  write: { custom: "stock", tables: ["resource_shop_stock"] },
}).saying({
  label: "商品库存",
  refs: { resourceId: "resource" },
  describe: (record, names) => {
    const params = { resource: names.resourceName?.(record.resourceId) ?? record.resourceId, product: record.productName };
    if ("delta" in record)
      return { template: "{product} 库存 {delta}", params: { ...params, delta: `${record.delta > 0 ? "+" : ""}${record.delta}` } };
    return record.quantity === null
      ? { template: "{product} 改为不限量", params }
      : { template: "{product} 库存设为 {quantity}", params: { ...params, quantity: String(record.quantity) } };
  },
});

export const receipt_closed = effect<"receipt_closed">()({
  fields: { resourceId: { log: "show", column: "resource_id", key: true }, userId: { log: "omit", column: "user_id", key: true } },
  record: kept,
  write: { table: "resource_shop_receipts", row: "delete" },
}).saying({
  label: "兑换小票",
  refs: { resourceId: "resource" },
  describe: (record, names) => ({
    template: "{resource} 的小票已看过",
    params: { resource: names.resourceName?.(record.resourceId) ?? record.resourceId },
  }),
});

export const kiosk_cart = effect<"kiosk_cart">()({
  fields: {
    resourceId: { log: "show", column: "resource_id", key: true },
    userId: { log: "omit", column: "user_id", key: true },
    receipt: { log: "omit", column: "receipt_json", json: true },
    receiptExpiresAt: { log: "omit", column: "expires_at" },
  },
  record: kept,
  write: { table: "resource_shop_receipts", row: "upsert" },
}).saying({
  label: "小卖铺结算",
  refs: { resourceId: "resource" },
  describe: (record, names) => ({
    template: "{resource} 显示兑换结果",
    params: { resource: names.resourceName?.(record.resourceId) ?? record.resourceId },
  }),
});

export const occupancy = effect<"occupancy">()({
  fields: {
    resourceId: { log: "show" },
    source: { log: "omit" },
    at: { log: "omit" },
    close: { log: "count" },
    refresh: { log: "count" },
    start: {
      log: "show",
      fields: { id: { log: "omit" }, playerId: { log: "omit" }, expiresAt: { log: "omit" }, sessionIds: { log: "omit" } },
    },
  },
  /** One record of what became of the stay, whichever of these the effect carries. */
  record: ({ resourceId, close, refresh, start }): { resourceId: string; action: "started" | "ended" | "refreshed"; replacedCount?: number }[] => (
    start ? [{ resourceId, action: "started", ...(close ? { replacedCount: close } : {}) }]
      : close ? [{ resourceId, action: "ended" }]
        : refresh ? [{ resourceId, action: "refreshed" }]
          : []),
  write: { custom: "occupancy", tables: ["resource_occupancies"] },
}).saying({
  label: "上机占座",
  refs: { resourceId: "resource" },
  describe: (record, names) => {
    const resource = names.resourceName?.(record.resourceId) ?? record.resourceId;
    if (record.action === "started") return { template: "在 {resource} 上机", params: { resource } };
    if (record.action === "ended") return { template: "离开 {resource}", params: { resource } };
    return { template: "刷新 {resource} 占座", params: { resource } };
  },
});
