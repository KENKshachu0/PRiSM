/**
 * A shop's orders are its events in which a player got something: a purchase in
 * the self-service store, a redeemed code, a kiosk exchange. Nothing else keeps
 * a list of them. Staff can void one, which takes nothing back and only says it
 * does not count (statistics are to leave it out); that and undoing it are
 * events of their own, and the order's event is never changed.
 */
import { createD1Executor, type D1DatabaseLike } from "@prism/adapter-d1";
import type { ShopEventStore } from "@prism/core";
import { createDeviceEventRepository, ORDER_MARK_EVENTS } from "@prism/storage-sql";
import { clampEventLimit, presentOperationEvents } from "../events/operation-history.js";
import { jsonError } from "../http.js";

export const ORDER_EVENTS = { purchase: "gift.purchased", redeem: "gift.redeemed", kiosk: "kiosk.exchanged" } as const;
export type OrderType = keyof typeof ORDER_EVENTS;
export type OrderStatus = "valid" | "voided";

const typeOf = (name: string) => (Object.keys(ORDER_EVENTS) as OrderType[]).find((type) => ORDER_EVENTS[type] === name)!;

export type ShopOrdersQuery = { type?: string; status?: string; playerId?: string; limit?: string | number; before?: string };

export async function listShopOrders(db: D1DatabaseLike, shopId: string, query: ShopOrdersQuery) {
  const type = query.type?.trim() || "all";
  if (type !== "all" && !Object.hasOwn(ORDER_EVENTS, type)) jsonError(400, "无效的订单类型筛选", "INVALID_FILTER");
  const status = query.status?.trim() || "all";
  if (!["all", "valid", "voided"].includes(status)) jsonError(400, "无效的订单状态筛选", "INVALID_FILTER");
  const before = query.before?.trim() || undefined;
  if (before && before.length > 200) jsonError(400, "无效的记录游标", "INVALID_CURSOR");
  const limit = clampEventLimit(query.limit);
  const events = createDeviceEventRepository(createD1Executor(db, shopId));
  const orders = await events.listShopEvents!({
    names: type === "all" ? Object.values(ORDER_EVENTS) : [ORDER_EVENTS[type as OrderType]],
    ...(status === "all" ? {} : { orderStatus: status as OrderStatus }),
    ...(query.playerId?.trim() ? { playerId: query.playerId.trim() } : {}),
    limit: limit + 1,
    ...(before ? { before } : {}),
  });
  const page = await presentOperationEvents(db, shopId, orders, limit);
  const marks = page.events.length ? await events.listShopEvents!({
    names: Object.values(ORDER_MARK_EVENTS), marksOf: page.events.map((order) => order.id), limit: 1000,
  }) : [];
  // Newest first: the first mark of an order is how it stands.
  const latest = new Map<string, (typeof marks)[number]>();
  for (const mark of marks) {
    const orderId = String(mark.payload.orderEventId);
    if (!latest.has(orderId)) latest.set(orderId, mark);
  }
  const voidings = [...latest.values()].filter((mark) => mark.name === ORDER_MARK_EVENTS.voided);
  const presented = new Map((await presentOperationEvents(db, shopId, voidings, voidings.length)).events.map((mark) => [String(mark.payload.orderEventId), mark]));
  return {
    nextCursor: page.nextCursor,
    orders: page.events.map((order) => {
      const mark = presented.get(order.id);
      return {
        ...order,
        type: typeOf(order.name),
        voided: mark ? { at: mark.at, staff: mark.staff, reason: typeof mark.payload.reason === "string" ? mark.payload.reason : null } : null,
      };
    }),
  };
}

/** Voids an order, or takes the voiding back. What the player got stays theirs either way. */
export async function markShopOrder(db: D1DatabaseLike, shopId: string, store: ShopEventStore,
  input: { orderId: string; voided: boolean; staffId: string; reason?: string }) {
  const order = await db.prepare(`SELECT player_id FROM device_events WHERE shop_id=? AND id=? AND capability='shop'
    AND name IN (SELECT value FROM json_each(?))`).bind(shopId, input.orderId, JSON.stringify(Object.values(ORDER_EVENTS)))
    .first<{ player_id: string }>();
  if (!order) jsonError(404, "没有找到这个订单", "ORDER_NOT_FOUND");
  const [mark] = await createDeviceEventRepository(createD1Executor(db, shopId)).listShopEvents!({
    names: Object.values(ORDER_MARK_EVENTS), marksOf: [input.orderId], limit: 1,
  });
  if ((mark?.name === ORDER_MARK_EVENTS.voided) === input.voided) {
    jsonError(409, input.voided ? "订单已经被否决" : "订单没有被否决", "ORDER_STATE_CHANGED");
  }
  await store.commit({
    id: crypto.randomUUID(),
    name: input.voided ? ORDER_MARK_EVENTS.voided : ORDER_MARK_EVENTS.restored,
    playerId: order.player_id,
    staffId: input.staffId,
    occurredAt: new Date(),
    payload: { orderEventId: input.orderId, ...(input.reason ? { reason: input.reason } : {}) },
  }, []);
}
