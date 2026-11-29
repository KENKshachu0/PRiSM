import { readShopCart, shopCartQuote, shopReceiptStatement } from "./shop-cart.js";
import { createD1Executor, type D1DatabaseLike } from "@prism/adapter-d1";
import { createSqlRepositories, type SqlStatement } from "@prism/storage-sql";
import { createAvailableAssetReader, withOperationLease, PLAYER_BILLING_LOCK_SCOPE } from "@prism/application";
import { assetQuantityOf, assetQuantityToNatural, diffAssetHoldings, evaluateAssetHoldingAvailability, grantAssets, PrismDomainError, type AssetLedgerEntry } from "@prism/core";
import type { ShopConfig } from "./capabilities/catalog.js";

/** Debit and delivery share one atomic asset transaction, including physical pickup receipts. */
export function exchangeShopProduct(db: D1DatabaseLike, shopId: string, playerId: string,
  operationId: string, resourceId: string, product: ShopConfig["products"][number]) {
  return exchange(db, shopId, playerId, operationId, resourceId, { product });
}
export function exchangeShopCart(db: D1DatabaseLike, shopId: string, playerId: string,
  operationId: string, resourceId: string, config: ShopConfig, userId: string, quote: string) {
  return exchange(db, shopId, playerId, operationId, resourceId, { config, userId, quote });
}
async function exchange(db: D1DatabaseLike, shopId: string, playerId: string, operationId: string, resourceId: string,
  input: { product: ShopConfig["products"][number] } | { config: ShopConfig; userId: string; quote: string }) {
  const repos = createSqlRepositories({ executor: createD1Executor(db, shopId), id: () => crypto.randomUUID(), now: () => new Date() });
  return withOperationLease({ repository: repos.operationLocks, scope: PLAYER_BILLING_LOCK_SCOPE, resourceId: playerId,
    id: () => crypto.randomUUID(), now: () => new Date() }, async () => {
    const now = new Date();
    const cart = "config" in input ? await readShopCart(db, shopId, resourceId, input.userId) : [{ productId: input.product.id, quantity: 1 }];
    if (!cart.length) throw new PrismDomainError("购物车为空", "INVALID_ASSET_QUANTITY");
    if ("config" in input && await shopCartQuote(input.config, cart) !== input.quote)
      throw new PrismDomainError("商品或购物车已变化，请重新确认", "OPERATION_CONFLICT");
    const products = cart.map(item => {
      const product = "config" in input ? input.config.products.find(p => p.id === item.productId) : input.product;
      if (!product) throw new PrismDomainError("购物车中有已下架商品，请先移除", "NOT_FOUND");
      return { product, quantity: item.quantity };
    });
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
    const statements: SqlStatement[] = [];
    const executor = createD1Executor(db, shopId);
    const staged = createSqlRepositories({ executor: { ...executor,
      run: async (sql, params) => { statements.push({ sql, params }); },
      batch: async (batch) => { statements.push(...batch); } }, id: () => crypto.randomUUID(), now: () => now });
    await staged.assets.commitAssetTransaction({ transaction: { id: `shop:${operationId}`, playerId, kind: "shop.exchange", refId: operationId,
      createdAt: now, metadata: { resourceId, products } }, holdingChanges: diffAssetHoldings(before, holdings), assetLedgerEntries: entries });
    if ("config" in input) statements.push({ sql: "DELETE FROM resource_shop_cart_items WHERE shop_id=? AND resource_id=? AND user_id=?", params: [shopId, resourceId, input.userId] });
    if ("config" in input) statements.push(shopReceiptStatement(shopId, resourceId, input.userId, products, now));
    await executor.batch(statements);
    return products;
  });
}
