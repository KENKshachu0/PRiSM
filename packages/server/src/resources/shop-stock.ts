/**
 * What a kiosk has left of the products the shop counts. A product the shop
 * does not count has no row and never runs out. Stock moves only as an effect of
 * an event: an exchange takes from it, and staff restocking or counting it is an
 * event of its own (`stock.adjusted`).
 */
import { createD1Executor, type D1DatabaseLike } from "@prism/adapter-d1";
import type { ShopEventStore, StockChange } from "@prism/core";

/** The most a product's stock is counted to. */
export const SHOP_STOCK_LIMIT = 100_000;

/** By product id, the counted ones alone. */
export type ShopStock = Record<string, number>;

export async function readShopStock(db: D1DatabaseLike, shopId: string, resourceId: string): Promise<ShopStock> {
  const rows = await db.prepare("SELECT product_id AS productId,quantity FROM resource_shop_stock WHERE shop_id=? AND resource_id=?")
    .bind(shopId, resourceId).all<{ productId: string; quantity: number }>();
  return Object.fromEntries((rows.results ?? []).map((row) => [row.productId, row.quantity]));
}

/** Every kiosk's counted stock, by resource id. */
export async function readShopStocks(db: D1DatabaseLike, shopId: string): Promise<Map<string, ShopStock>> {
  const rows = await createD1Executor(db, shopId).all<{ resourceId: string; productId: string; quantity: number }>(
    "SELECT resource_id AS resourceId,product_id AS productId,quantity FROM resource_shop_stock WHERE shop_id=?", [shopId]);
  const stocks = new Map<string, ShopStock>();
  for (const row of rows) stocks.set(row.resourceId, { ...stocks.get(row.resourceId), [row.productId]: row.quantity });
  return stocks;
}

export type StockAdjustment =
  /** Restocking, or taking away: what was sold meanwhile stays counted. */
  | { add: number }
  /** What was counted on the shelf; `null` stops counting the product. */
  | { set: number | null };

export const stockChange = (product: { id: string; name: string }, adjustment: StockAdjustment): StockChange =>
  "add" in adjustment
    ? { productId: product.id, productName: product.name, delta: adjustment.add }
    : { productId: product.id, productName: product.name, quantity: adjustment.set };

export function commitStockAdjustment(store: ShopEventStore, input: {
  operationId: string; resourceId: string; resourceName: string; staffId: string;
  product: { id: string; name: string }; adjustment: StockAdjustment;
}) {
  const change = stockChange(input.product, input.adjustment);
  return store.commit({
    // Pressed twice, it happens once.
    id: `stock:${input.operationId}`,
    name: "stock.adjusted",
    playerId: null,
    staffId: input.staffId,
    resourceId: input.resourceId,
    occurredAt: new Date(),
    payload: {
      resourceName: input.resourceName,
      summary: "delta" in change
        ? `${change.productName} ${change.delta > 0 ? "+" : ""}${change.delta}`
        : change.quantity === null ? `${change.productName} 改为不限量` : `${change.productName} 设为 ${change.quantity}`,
    },
  }, [{ kind: "stock", resourceId: input.resourceId, changes: [change] }]);
}
