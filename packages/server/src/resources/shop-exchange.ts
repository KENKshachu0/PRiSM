import { shopCartQuote, shopReceiptExpiry, type ShopCartItem } from "./shop-cart.js";
import type { Env } from "../bindings.js";
import { createAvailableAssetReader, withOperationLease, PLAYER_BILLING_LOCK_SCOPE } from "@prism/application";
import { assetEffect, assetQuantityOf, assetQuantityToNatural, diffAssetHoldings, evaluateAssetHoldingAvailability, grantAssets, PrismDomainError, type AssetLedgerEntry, type EventEffect } from "@prism/core";
import type { ShopConfig } from "./capabilities/catalog.js";
import { readShopStock } from "./shop-stock.js";
import { shopRepositories } from "../events/shop-repositories.js";

/** Debit and delivery share one atomic asset transaction, including physical pickup receipts. */
export function exchangeShopProduct(env: Env, shopId: string, playerId: string,
  operationId: string, resourceId: string, product: ShopConfig["products"][number]) {
  return exchange(env, shopId, playerId, operationId, resourceId, { product });
}
export function exchangeShopCart(env: Env, shopId: string, playerId: string,
  operationId: string, resourceId: string, config: ShopConfig, userId: string, cart: ShopCartItem[], quote: string) {
  return exchange(env, shopId, playerId, operationId, resourceId, { config, userId, cart, quote });
}
async function exchange(env: Env, shopId: string, playerId: string, operationId: string, resourceId: string,
  input: { product: ShopConfig["products"][number] } | { config: ShopConfig; userId: string; cart: ShopCartItem[]; quote: string }) {
  const db = env.DB;
  const repos = shopRepositories({ db, env, shopId });
  return withOperationLease({ repository: repos.operationLocks, scope: PLAYER_BILLING_LOCK_SCOPE, resourceId: playerId,
    id: () => crypto.randomUUID(), now: () => new Date() }, async () => {
    const now = new Date();
    const cart = "config" in input ? input.cart : [{ productId: input.product.id, quantity: 1 }];
    if (!cart.length) throw new PrismDomainError("购物车为空", "INVALID_ASSET_QUANTITY");
    if ("config" in input && await shopCartQuote(input.config) !== input.quote)
      throw new PrismDomainError("商品或价格已变化，请重新确认", "OPERATION_CONFLICT");
    const products = cart.map(item => {
      const product = "config" in input ? input.config.products.find(p => p.id === item.productId) : input.product;
      if (!product) throw new PrismDomainError("购物车中有已下架商品", "NOT_FOUND");
      return { product, quantity: item.quantity };
    });
    // Refused here with what is left to say; the stock table's constraint refuses whoever gets there second.
    const stock = await readShopStock(db, shopId, resourceId);
    for (const { product, quantity } of products) {
      const left = stock[product.id];
      if (left !== undefined && quantity > left)
        throw new PrismDomainError(left ? `「${product.name}」只剩 ${left} 件` : `「${product.name}」已售罄`, "SHOP_OUT_OF_STOCK");
    }
    const counted = products.filter(({ product }) => stock[product.id] !== undefined)
      .map(({ product, quantity }) => ({ productId: product.id, productName: product.name, delta: -quantity }));
    const taken: EventEffect[] = counted.length ? [{ kind: "stock", resourceId, changes: counted }] : [];
    const before = await repos.assets.listAssetHoldings(playerId);
    const after = before.map(h => ({ ...h }));
    const available = await createAvailableAssetReader({ assets: repos.assets, assetDefinitions: repos.assetDefinitions, now: () => now })
      .resolveAvailableHoldings(after, { at: now, includeHidden: true });
    const allowed = new Set(available.map(a => a.holding.id));
    const entries: AssetLedgerEntry[] = [];
    for (const { product, quantity } of products) for (const cost of product.costs) {
      let remaining = assetQuantityOf(cost.assetType, cost.quantity) * quantity;
      if (!Number.isSafeInteger(remaining) || remaining <= 0) throw new PrismDomainError("无效商品数量", "INVALID_ASSET_QUANTITY");
      for (const holding of after) {
        if (!allowed.has(holding.id) || holding.assetType !== cost.assetType || holding.assetCode !== cost.assetCode) continue;
        const amount = Math.min(remaining, holding.quantity);
        holding.quantity -= amount;
        remaining -= amount;
      }
      if (remaining > 0) throw new PrismDomainError("背包资产不足", "INSUFFICIENT_ASSET_QUANTITY");
      entries.push({ assetType: cost.assetType, assetCode: cost.assetCode, delta: -assetQuantityOf(cost.assetType, cost.quantity) * quantity, reason: "shop.exchange", refId: operationId });
    }
    let holdings = after.filter(h => h.quantity > 0);
    for (const { product, quantity } of products) if (product.delivery.kind === "virtual") {
      for (const asset of product.delivery.assets) {
        const definition = await repos.assetDefinitions.findByCode(asset.assetType, asset.assetCode);
        if (!evaluateAssetHoldingAvailability({ holding: { ...asset, quantity: 1 }, definition, at: now, includeHidden: true }).available)
          throw new PrismDomainError("商品资产不可发放", "ASSET_DEFINITION_NOT_ACTIVE");
      }
      const result = grantAssets({ playerId, existingHoldings: holdings, now, idFactory: () => crypto.randomUUID(),
        grants: product.delivery.assets.map(a => ({ ...a, amount: assetQuantityToNatural(a.assetType, assetQuantityOf(a.assetType, a.quantity) * quantity), mergeStrategy: "stack" as const, activeAt: null, expiresAt: null, reason: "shop.exchange", refId: operationId })) });
      holdings = result.holdings;
      entries.push(...result.assetLedgerEntries);
    }
    // Exchanged from the kiosk's screen: the screen shows the receipt.
    const kiosk: EventEffect[] = "config" in input
      ? [{ kind: "kiosk_cart", resourceId, userId: input.userId, receipt: products, receiptExpiresAt: shopReceiptExpiry(now) }]
      : [];
    const spent = new Map<string, { assetType: string; assetCode: string; quantity: number }>();
    for (const { product, quantity } of products) for (const cost of product.costs) {
      const key = `${cost.assetType}\u0000${cost.assetCode}`;
      spent.set(key, { assetType: cost.assetType, assetCode: cost.assetCode, quantity: (spent.get(key)?.quantity ?? 0) + cost.quantity * quantity });
    }
    const costSummary = (await Promise.all([...spent.values()].map(async ({ assetType, assetCode, quantity }) =>
      `${quantity} ${(await repos.assetDefinitions.findByCode(assetType, assetCode))?.name ?? assetCode}`))).join("、");
    const resource = await db.prepare("SELECT name FROM machines WHERE shop_id=? AND id=?").bind(shopId, resourceId).first<{ name: string }>();
    await repos.events.commit({
      id: `shop:${operationId}`, name: "kiosk.exchanged", playerId, resourceId, occurredAt: now,
      payload: {
        orderId: operationId,
        // Kept in the event, which outlives the kiosk it happened at.
        resourceName: resource?.name ?? "",
        summary: products.map(({ product, quantity }) => quantity > 1 ? `${product.name} ×${quantity}` : product.name).join("、"),
        costSummary,
        items: products.map(({ product, quantity }) => ({ productId: product.id, name: product.name, quantity, costs: product.costs, delivery: product.delivery.kind })),
      },
    }, [assetEffect(diffAssetHoldings(before, holdings), entries), ...taken, ...kiosk]);
    return products;
  });
}
