import type { D1DatabaseLike } from "@prism/adapter-d1";
import { sha256 } from "../crypto.js";
import type { ShopConfig } from "./capabilities/catalog.js";

export type ShopCartItem = { productId: string; quantity: number };
export type ShopCartView = "catalog" | "cart" | "receipt";
/** What one checkout redeemed, kept so the pickup instructions outlast the next read of the page. */
export type ShopOrder = Array<{ product: ShopConfig["products"][number]; quantity: number }>;
export type ShopScreen = { view: ShopCartView; order?: ShopOrder };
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
export async function readShopScreen(db: D1DatabaseLike, shopId: string, resourceId: string, userId: string): Promise<ShopScreen> {
  const row = await db.prepare("SELECT view,receipt_json AS receipt,receipt_expires_at AS expiresAt FROM resource_shop_cart_views WHERE shop_id=? AND resource_id=? AND user_id=?")
    .bind(shopId, resourceId, userId).first<{ view: ShopCartView; receipt: string | null; expiresAt: string | null }>();
  if (row?.view !== "receipt") return { view: row?.view ?? "catalog" };
  if (!row.receipt || !row.expiresAt || row.expiresAt <= new Date().toISOString()) return { view: "catalog" };
  return { view: "receipt", order: JSON.parse(row.receipt) as ShopOrder };
}
export async function setShopCartView(db: D1DatabaseLike, shopId: string, resourceId: string, userId: string, view: "catalog" | "cart") {
  await db.prepare(`INSERT INTO resource_shop_cart_views(shop_id,resource_id,user_id,view) VALUES (?,?,?,?)
    ON CONFLICT(shop_id,resource_id,user_id) DO UPDATE SET view=excluded.view,receipt_json=NULL,receipt_expires_at=NULL`)
    .bind(shopId, resourceId, userId, view).run();
}
/** Runs in the same batch as the debit, so a paid order always has its receipt. */
export function shopReceiptStatement(shopId: string, resourceId: string, userId: string, order: ShopOrder, now: Date) {
  return {
    sql: `INSERT INTO resource_shop_cart_views(shop_id,resource_id,user_id,view,receipt_json,receipt_expires_at) VALUES (?,?,?,'receipt',?,?)
      ON CONFLICT(shop_id,resource_id,user_id) DO UPDATE SET view='receipt',receipt_json=excluded.receipt_json,receipt_expires_at=excluded.receipt_expires_at`,
    params: [shopId, resourceId, userId, JSON.stringify(order), new Date(now.getTime() + SHOP_RECEIPT_MINUTES * 60_000).toISOString()],
  };
}
export async function readShopCart(db: D1DatabaseLike, shopId: string, resourceId: string, userId: string): Promise<ShopCartItem[]> {
  const rows = await db.prepare("SELECT product_id AS productId,quantity FROM resource_shop_cart_items WHERE shop_id=? AND resource_id=? AND user_id=? ORDER BY product_id")
    .bind(shopId, resourceId, userId).all<ShopCartItem>();
  return rows.results ?? [];
}
/** Names the prices and deliveries the player was shown. Redeeming with another quote is refused. */
export const shopCartQuote = (config: ShopConfig) => sha256(JSON.stringify(config.products));
/** Keeps the cart a page sent, so a later read of the cart screen lists what is in it. */
export async function saveShopCart(db: D1DatabaseLike, shopId: string, resourceId: string, userId: string, cart: ShopCartItem[]) {
  await db.batch([
    db.prepare("DELETE FROM resource_shop_cart_items WHERE shop_id=? AND resource_id=? AND user_id=?").bind(shopId, resourceId, userId),
    ...cart.map((item) => db.prepare("INSERT INTO resource_shop_cart_items(shop_id,resource_id,user_id,product_id,quantity) VALUES (?,?,?,?,?)")
      .bind(shopId, resourceId, userId, item.productId, item.quantity)),
  ]);
}
