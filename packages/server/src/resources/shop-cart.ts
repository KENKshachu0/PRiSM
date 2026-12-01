import type { D1DatabaseLike } from "@prism/adapter-d1";
import type { ShopEventStore } from "@prism/core";
import { sha256 } from "../crypto.js";
import type { ShopConfig } from "./capabilities/catalog.js";

export type ShopCartItem = { productId: string; quantity: number };
/** What one checkout redeemed, kept so the pickup instructions outlast the next read of the page. */
export type ShopOrder = Array<{ product: ShopConfig["products"][number]; quantity: number }>;
/** The name a page sends a quantity under, before the product's id. */
export const SHOP_QUANTITY_PREFIX = "qty:";
/** What a page sends for its quantities, the ones holding none left out. */
export function shopCartFrom(values: Record<string, unknown>): ShopCartItem[] {
  return Object.entries(values).flatMap(([key, quantity]) =>
    key.startsWith(SHOP_QUANTITY_PREFIX) && typeof quantity === "number" && Number.isInteger(quantity)
      && quantity > 0 && quantity <= SHOP_CART_LIMIT
      ? [{ productId: key.slice(SHOP_QUANTITY_PREFIX.length), quantity }] : []);
}
/** The most of one product a cart holds. */
export const SHOP_CART_LIMIT = 99;
/** A receipt left open goes away by itself, so an old one is not taken for a fresh purchase. */
export const SHOP_RECEIPT_MINUTES = 10;
/** Until when a kiosk's screen shows the receipt of what was just exchanged there. */
export const shopReceiptExpiry = (now: Date) => new Date(now.getTime() + SHOP_RECEIPT_MINUTES * 60_000);
export async function readShopReceipt(db: D1DatabaseLike, shopId: string, resourceId: string, userId: string): Promise<ShopOrder | undefined> {
  const row = await db.prepare("SELECT receipt_json AS receipt FROM resource_shop_receipts WHERE shop_id=? AND resource_id=? AND user_id=? AND expires_at>?")
    .bind(shopId, resourceId, userId, new Date().toISOString()).first<{ receipt: string }>();
  return row ? JSON.parse(row.receipt) as ShopOrder : undefined;
}
export async function dismissShopReceipt(db: D1DatabaseLike, store: ShopEventStore, shopId: string, resourceId: string, playerId: string, userId: string) {
  // Nothing on screen, or gone by itself: nothing happens.
  if (!await readShopReceipt(db, shopId, resourceId, userId)) return;
  await store.commit({ id: crypto.randomUUID(), name: "kiosk.receipt.closed", playerId, resourceId, occurredAt: new Date(), payload: {} },
    [{ kind: "receipt_closed", resourceId, userId }]);
}
/** Names the prices and deliveries the player was shown. Redeeming with another quote is refused. */
export const shopCartQuote = (config: ShopConfig) => sha256(JSON.stringify(config.products));
