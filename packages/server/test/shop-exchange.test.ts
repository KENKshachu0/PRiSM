import type { Env } from "../src/bindings.js";
import { assetEffect } from "@prism/core";
import { readShopReceipt, shopCartFrom, shopCartQuote } from "../src/resources/shop-cart.js";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createD1Repositories } from "@prism/adapter-d1";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { exchangeShopProduct, exchangeShopCart } from "../src/resources/shop-exchange.js";
import { seedAssetDefinition } from "@prism/storage-sql/testing";

/** The bindings these need of a Worker's: its database. */
const envOf = (DB: unknown) => ({ DB }) as unknown as Env;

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
  for (const code of ["ticket", "gift"]) await seedAssetDefinition(repos, { type: "item", code, name: code, stackable: true, status: "active", metadata: {} });
  await repos.events.commit({ id: "seed", name: "test", playerId: "p", occurredAt: new Date(), payload: {} },
      [assetEffect({ upserts: [{ id: "h", assetType: "item", assetCode: "ticket", quantity: 5 }], deleteIds: [] }, [])]);
  const product = { id: "gift", name: "礼物", costs: [{ assetType: "item", assetCode: "ticket", quantity: 2 }], delivery: { kind: "virtual" as const, assets: [{ assetType: "item", assetCode: "gift", quantity: 1 }] } };
  await exchangeShopProduct(envOf(db), "shop", "p", "op", "resource", product);
  const balances = async () => Object.fromEntries((await repos.assets.listAssetHoldings("p")).map(h => [h.assetCode, h.quantity]));
  expect(await balances()).toEqual({ ticket: 3, gift: 1 });
  await expect(exchangeShopProduct(envOf(db), "shop", "p", "op", "resource", product)).rejects.toThrow();
  expect(await balances()).toEqual({ ticket: 3, gift: 1 });
  await expect(exchangeShopProduct(envOf(db), "shop", "p", "new", "resource", { ...product, costs: [{ assetType: "item", assetCode: "ticket", quantity: 4 }] })).rejects.toThrow();
  expect(await balances()).toEqual({ ticket: 3, gift: 1 });
  const physical = { ...product, delivery: { kind: "physical" as const, instructions: "自行取货" } };
  await exchangeShopProduct(envOf(db), "shop", "p", "physical", "resource", physical);
  expect(await balances()).toEqual({ ticket: 1, gift: 1 });
  await seedAssetDefinition(repos, { type: "item", code: "gift", name: "礼物", stackable: true, status: "archived", metadata: {} });
  await expect(exchangeShopProduct(envOf(db), "shop", "p", "archived", "resource", { ...product, costs: [{ assetType: "item", assetCode: "ticket", quantity: 1 }] })).rejects.toThrow();
  expect(await balances()).toEqual({ ticket: 1, gift: 1 });
  sqlite.close();
});

test("cart checks out mixed goods atomically with its receipt, keeps inventory on failure, and rejects a stale quote", async () => {
  const { sqlite, db, repos } = fixture();
  for (const code of ["ticket", "gift"]) await seedAssetDefinition(repos, { type: "item", code, name: code, stackable: true, status: "active", metadata: {} });
  await repos.events.commit({ id: "seed", name: "test", playerId: "p", occurredAt: new Date(), payload: {} },
      [assetEffect({ upserts: [{ id: "h", assetType: "item", assetCode: "ticket", quantity: 10 }], deleteIds: [] }, [])]);
  const config = { products: [
    { id: "water", name: "水", costs: [{ assetType: "item", assetCode: "ticket", quantity: 2 }], delivery: { kind: "physical" as const, instructions: "冰箱" } },
    { id: "gift", name: "券", costs: [{ assetType: "item", assetCode: "ticket", quantity: 3 }], delivery: { kind: "virtual" as const, assets: [{ assetType: "item", assetCode: "gift", quantity: 1 }] } },
  ] };
  const sent = shopCartFrom({ "qty:water": 2, "qty:gift": 1, "qty:none": 0, "qty:many": 100, quote: "q" });
  expect(sent).toEqual([{ productId: "water", quantity: 2 }, { productId: "gift", quantity: 1 }]);
  const cart = sent;
  const quote = await shopCartQuote(config);
  const changed = { products: config.products.map(p => ({ ...p, costs: [{ assetType: "item", assetCode: "ticket", quantity: 99 }] })) };
  await expect(exchangeShopCart(envOf(db), "shop", "p", "stale", "resource", changed, "u", cart, quote)).rejects.toThrow();
  sqlite.run("CREATE TRIGGER reject_receipt BEFORE INSERT ON resource_shop_receipts BEGIN SELECT RAISE(ABORT, 'receipt failed'); END");
  await expect(exchangeShopCart(envOf(db), "shop", "p", "failed", "resource", config, "u", cart, quote)).rejects.toThrow("receipt failed");
  expect((await repos.assets.listAssetHoldings("p"))[0]?.quantity).toBe(10);
  expect(await readShopReceipt(db, "shop", "resource", "u")).toBeUndefined();
  sqlite.run("DROP TRIGGER reject_receipt");
  await exchangeShopCart(envOf(db), "shop", "p", "done", "resource", config, "u", cart, quote);
  expect(Object.fromEntries((await repos.assets.listAssetHoldings("p")).map(h => [h.assetCode,h.quantity]))).toEqual({ ticket: 3, gift: 1 });
  expect((await readShopReceipt(db, "shop", "resource", "u"))?.map((line) => [line.product.id, line.quantity])).toEqual([["water", 2], ["gift", 1]]);
  expect(await readShopReceipt(db, "other", "resource", "u")).toBeUndefined();
  expect(await readShopReceipt(db, "shop", "resource", "other")).toBeUndefined();
  await expect(exchangeShopCart(envOf(db), "shop", "p", "done", "resource", config, "u", cart, quote)).rejects.toThrow();
  sqlite.close();
});

test("counted stock goes down with an exchange and is never oversold; what is not counted never runs out", async () => {
  const { sqlite, db, repos } = fixture();
  await seedAssetDefinition(repos, { type: "item", code: "ticket", name: "ticket", stackable: true, status: "active", metadata: {} });
  await repos.events.commit({ id: "seed", name: "test", playerId: "p", occurredAt: new Date(), payload: {} },
    [assetEffect({ upserts: [{ id: "h", assetType: "item", assetCode: "ticket", quantity: 10 }], deleteIds: [] }, [])]);
  const goods = (id: string) => ({ id, name: id, costs: [{ assetType: "item", assetCode: "ticket", quantity: 1 }], delivery: { kind: "physical" as const, instructions: "" } });
  const config = { products: [goods("cola"), goods("gum")] };
  const quote = await shopCartQuote(config);
  const buy = (operationId: string, cola: number, gum = 0) => exchangeShopCart(envOf(db), "shop", "p", operationId, "k1", config, "u",
    shopCartFrom({ "qty:cola": cola, "qty:gum": gum }), quote);
  sqlite.run("INSERT INTO resource_shop_stock(shop_id,resource_id,product_id,quantity) VALUES ('shop','k1','cola',2)");
  const left = () => sqlite.query("SELECT product_id AS id, quantity FROM resource_shop_stock").all();
  const tickets = async () => (await repos.assets.listAssetHoldings("p"))[0]?.quantity;

  await expect(buy("too-many", 3)).rejects.toMatchObject({ code: "SHOP_OUT_OF_STOCK", message: "「cola」只剩 2 件" });
  expect(await tickets()).toBe(10);
  await buy("two", 2, 3);
  expect(left()).toEqual([{ id: "cola", quantity: 0 }]);
  expect(await tickets()).toBe(5);
  // The event says what left the shelf, of the counted product alone.
  const effects = JSON.parse((sqlite.query("SELECT effects_json AS effects FROM shop_events WHERE id='shop:two'").get() as { effects: string }).effects);
  expect(effects.filter((effect: { kind: string }) => effect.kind === "stock")).toEqual([{ kind: "stock", resourceId: "k1", productId: "cola", productName: "cola", delta: -2 }]);
  await expect(buy("none", 1)).rejects.toMatchObject({ code: "SHOP_OUT_OF_STOCK", message: "「cola」已售罄" });

  // Two players can both read the last one as there: the table refuses the second, and all of its exchange.
  const store = createD1Repositories({ db, shopId: "shop", now: () => new Date(), id: () => crypto.randomUUID() }).events;
  await expect(store.commit({ id: "late", name: "kiosk.exchanged", playerId: "p", resourceId: "k1", occurredAt: new Date(), payload: {} }, [
    assetEffect({ upserts: [{ id: "h", assetType: "item", assetCode: "ticket", quantity: 4 }], deleteIds: [] }, []),
    { kind: "stock", resourceId: "k1", changes: [{ productId: "cola", productName: "cola", delta: -1 }] },
  ])).rejects.toMatchObject({ code: "SHOP_OUT_OF_STOCK" });
  expect(await tickets()).toBe(5);
  expect(sqlite.query("SELECT 1 FROM shop_events WHERE id='late'").all()).toEqual([]);
  sqlite.close();
});
