import { readShopCart, saveShopCart, shopCartFrom, shopCartQuote } from "../src/resources/shop-cart.js";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createD1Repositories } from "@prism/adapter-d1";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { exchangeShopProduct, exchangeShopCart } from "../src/resources/shop-exchange.js";

function fixture() {
  const sqlite = new Database(":memory:");
  const dir = resolve(import.meta.dir, "../../../migrations");
  for (const file of readdirSync(dir).filter(f => f.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(dir, file), "utf8"))) sqlite.run(sql);
  sqlite.run("PRAGMA foreign_keys=OFF");
  const db = createD1DatabaseFromSqlite(sqlite);
  const repos = createD1Repositories({ db, shopId: "shop", now: () => new Date(), id: () => crypto.randomUUID() });
  return { sqlite, db, repos };
}

test("exchange atomically spends selected assets, grants delivery, and rejects duplicate and insufficient purchases", async () => {
  const { sqlite, db, repos } = fixture();
  for (const code of ["ticket", "gift"]) await repos.assetDefinitions.save({ type: "item", code, name: code, stackable: true, status: "active", metadata: {} });
  await repos.assets.commitAssetTransaction({ transaction: { id: "seed", playerId: "p", kind: "test", refId: "seed", createdAt: new Date(), metadata: null }, holdingChanges: { upserts: [{ id: "h", assetType: "item", assetCode: "ticket", quantity: 5 }], deleteIds: [] }, assetLedgerEntries: [] });
  const product = { id: "gift", name: "礼物", costs: [{ assetType: "item", assetCode: "ticket", quantity: 2 }], delivery: { kind: "virtual" as const, assets: [{ assetType: "item", assetCode: "gift", quantity: 1 }] } };
  await exchangeShopProduct(db, "shop", "p", "op", "resource", product);
  const balances = async () => Object.fromEntries((await repos.assets.listAssetHoldings("p")).map(h => [h.assetCode, h.quantity]));
  expect(await balances()).toEqual({ ticket: 3, gift: 1 });
  await expect(exchangeShopProduct(db, "shop", "p", "op", "resource", product)).rejects.toThrow();
  expect(await balances()).toEqual({ ticket: 3, gift: 1 });
  await expect(exchangeShopProduct(db, "shop", "p", "new", "resource", { ...product, costs: [{ assetType: "item", assetCode: "ticket", quantity: 4 }] })).rejects.toThrow();
  expect(await balances()).toEqual({ ticket: 3, gift: 1 });
  const physical = { ...product, delivery: { kind: "physical" as const, instructions: "自行取货" } };
  await exchangeShopProduct(db, "shop", "p", "physical", "resource", physical);
  expect(await balances()).toEqual({ ticket: 1, gift: 1 });
  await repos.assetDefinitions.save({ type: "item", code: "gift", name: "礼物", stackable: true, status: "archived", metadata: {} });
  await expect(exchangeShopProduct(db, "shop", "p", "archived", "resource", { ...product, costs: [{ assetType: "item", assetCode: "ticket", quantity: 1 }] })).rejects.toThrow();
  expect(await balances()).toEqual({ ticket: 1, gift: 1 });
  sqlite.close();
});

test("cart checks out mixed goods atomically, keeps inventory and cart on failure, and rejects a stale quote", async () => {
  const { sqlite, db, repos } = fixture();
  for (const code of ["ticket", "gift"]) await repos.assetDefinitions.save({ type: "item", code, name: code, stackable: true, status: "active", metadata: {} });
  await repos.assets.commitAssetTransaction({ transaction: { id: "seed", playerId: "p", kind: "test", refId: "seed", createdAt: new Date(), metadata: null }, holdingChanges: { upserts: [{ id: "h", assetType: "item", assetCode: "ticket", quantity: 10 }], deleteIds: [] }, assetLedgerEntries: [] });
  const config = { products: [
    { id: "water", name: "水", costs: [{ assetType: "item", assetCode: "ticket", quantity: 2 }], delivery: { kind: "physical" as const, instructions: "冰箱" } },
    { id: "gift", name: "券", costs: [{ assetType: "item", assetCode: "ticket", quantity: 3 }], delivery: { kind: "virtual" as const, assets: [{ assetType: "item", assetCode: "gift", quantity: 1 }] } },
  ] };
  const sent = shopCartFrom({ "qty:water": 2, "qty:gift": 1, "qty:none": 0, "qty:many": 100, quote: "q" });
  expect(sent).toEqual([{ productId: "water", quantity: 2 }, { productId: "gift", quantity: 1 }]);
  await saveShopCart(db, "shop", "resource", "u", [{ productId: "stale", quantity: 5 }]);
  await saveShopCart(db, "shop", "resource", "u", sent);
  const cart = await readShopCart(db, "shop", "resource", "u");
  expect(await readShopCart(db, "other", "resource", "u")).toEqual([]);
  expect(await readShopCart(db, "shop", "resource", "other")).toEqual([]);
  expect(cart).toEqual([{ productId: "gift", quantity: 1 }, { productId: "water", quantity: 2 }]);
  const quote = await shopCartQuote(config);
  const changed = { products: config.products.map(p => ({ ...p, costs: [{ assetType: "item", assetCode: "ticket", quantity: 99 }] })) };
  await expect(exchangeShopCart(db, "shop", "p", "stale", "resource", changed, "u", cart, quote)).rejects.toThrow();
  sqlite.run("CREATE TRIGGER reject_clear BEFORE DELETE ON resource_shop_cart_items BEGIN SELECT RAISE(ABORT, 'clear failed'); END");
  await expect(exchangeShopCart(db, "shop", "p", "failed", "resource", config, "u", cart, quote)).rejects.toThrow("clear failed");
  expect((await repos.assets.listAssetHoldings("p"))[0]?.quantity).toBe(10);
  expect(await readShopCart(db, "shop", "resource", "u")).toEqual(cart);
  sqlite.run("DROP TRIGGER reject_clear");
  await exchangeShopCart(db, "shop", "p", "done", "resource", config, "u", cart, quote);
  expect(Object.fromEntries((await repos.assets.listAssetHoldings("p")).map(h => [h.assetCode,h.quantity]))).toEqual({ ticket: 3, gift: 1 });
  expect(await readShopCart(db, "shop", "resource", "u")).toEqual([]);
  await expect(exchangeShopCart(db, "shop", "p", "done", "resource", config, "u", cart, quote)).rejects.toThrow();
  sqlite.close();
});
