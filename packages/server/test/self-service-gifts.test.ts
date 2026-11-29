import { expect, test, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createD1Repositories } from "@prism/adapter-d1";
import { createD1DatabaseFromSqlite, initializeLocalDatabase } from "../src/local-server.js";
import {
  changeGiftCart, readGiftOrderProofs, giftCartLines, giftCartQuote, listSelfServiceGiftOffers, purchaseGiftCart, readGiftCart,
} from "../src/resources/self-service-gifts.js";
import { botMessage, botMessageText, maskBotMessagePlayers } from "@prism/core";

const SHOP = { id: "shop", time_zone: "Asia/Tokyo" };

/** Puts one `gift` in the cart of `player` and answers the purchase the checkout page would send. */
async function order(db: ReturnType<typeof createD1DatabaseFromSqlite>, player: string, proofs = ["data:image/png;base64,YQ=="]) {
  await db.prepare("INSERT OR IGNORE INTO self_service_gift_cart_items(shop_id,player_id,present_id,quantity) VALUES ('shop',?,'gift',1)").bind(player).run();
  const quote = await giftCartQuote(giftCartLines(await listSelfServiceGiftOffers(db, "shop", player), await readGiftCart(db, "shop", player)));
  return { operationId: crypto.randomUUID(), quote, proofs };
}

function sell(sqlite: Database, price = 1000) {
  sqlite.run("INSERT INTO self_service_gift_offers (shop_id,present_id,enabled,price) VALUES ('shop','gift',1,?)", [price]);
  sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','store.payment_qr_links','[\"https://example.com/pay\"]','2026-01-01')");
}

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

test("purchase commits receipt, redemption and assets together; duplicate order cannot grant twice", async () => {
  const { sqlite, db, repos } = fixture();
  await repos.assetDefinitions.save({ type: "currency", code: "balance", name: "余额", stackable: true, status: "active", metadata: {} });
  await repos.redeems.savePresent({ id: "gift", name: "充值", oncePerPlayer: false, status: "active",
    grants: [{ assetType: "currency", assetCode: "balance", amount: 10, mergeStrategy: "stack", activeAt: null, expiresAt: null }] });
  sell(sqlite);
  const input = await order(db, "player");
  await expect(purchaseGiftCart(db, { ...SHOP, id: "other" }, "player", input)).rejects.toThrow();
  await purchaseGiftCart(db, SHOP, "player", input);
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  expect(await readGiftOrderProofs(db, "shop", input.operationId)).toEqual(input.proofs);
  expect(await readGiftCart(db, "shop", "player")).toEqual([]);
  // Putting the same thing back and replaying the operation still grants nothing twice.
  await order(db, "player");
  await expect(purchaseGiftCart(db, SHOP, "player", input)).rejects.toThrow();
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  sqlite.run("CREATE TRIGGER fail_order BEFORE INSERT ON self_service_gift_orders BEGIN SELECT RAISE(ABORT, 'order failed'); END");
  await expect(purchaseGiftCart(db, SHOP, "player", await order(db, "player"))).rejects.toThrow("order failed");
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  expect(sqlite.query("SELECT COUNT(*) AS n FROM redeem_records").get()).toEqual({ n: 1 });
  expect(await readGiftCart(db, "shop", "player")).toHaveLength(1);
  sqlite.run("DROP TRIGGER fail_order");
  const next = await order(db, "player");
  sqlite.run("UPDATE self_service_gift_offers SET enabled=0");
  await expect(purchaseGiftCart(db, SHOP, "player", next)).rejects.toThrow();
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  // A legacy redemption has its own issuance ledger and must be visible after migration.
  sqlite.run("UPDATE asset_transactions SET kind='gift.redeem'");
  const migration = readFileSync(resolve(import.meta.dir, "../../../migrations/0069_self_service_gifts.sql"), "utf8");
  for (let run = 0; run < 2; run++)
    for (const sql of splitD1MigrationStatements(migration)) sqlite.run(sql);
  expect(sqlite.query("SELECT name FROM device_events ORDER BY name").all()).toEqual([
    { name: "gift.granted" }, { name: "gift.redeemed" },
  ]);
  sqlite.close();
});

test("receipt image survives template message composition and player privacy masking", () => {
  const image = { image: "data:image/png;base64,YQ==" };
  const message = botMessage("凭证", [{ player: { playerId: "p", displayName: "玩家", identities: [] } }, image]);
  const masked = maskBotMessagePlayers(message, () => true);
  expect(masked).toContainEqual(image);
  expect(botMessageText(masked)).toBe("凭证匿名玩家[图片]");
});

test("local initialization upgrades legacy operation records and supports idempotent purchase fields", () => {
  const sqlite = new Database(":memory:");
  sqlite.run("CREATE TABLE player_operations(id TEXT PRIMARY KEY,shop_id TEXT NOT NULL,user_id TEXT NOT NULL,type TEXT NOT NULL,created_at TEXT NOT NULL)");
  sqlite.run("INSERT INTO player_operations VALUES ('old','default','u','gift.purchase','2026-01-01')");
  initializeLocalDatabase(sqlite);
  initializeLocalDatabase(sqlite);
  expect(sqlite.query("SELECT id,kind,status,request_hash FROM player_operations").get()).toEqual({
    id: "old", kind: "gift.purchase", status: "unknown", request_hash: "",
  });
  sqlite.run("INSERT INTO player_operations(shop_id,user_id,id,kind,status,request_hash,created_at) VALUES ('default','u','new','gift.purchase','pending','hash','2026-01-02')");
  expect(sqlite.query("SELECT COUNT(*) AS n FROM player_operations").get()).toEqual({ n: 2 });
  sqlite.close();
});

test("verified purchases read payment times in the shop's zone and reject duplicate or invalid receipts without issuing assets", async () => {
  const { sqlite, db, repos } = fixture();
  const fetchMock = spyOn(globalThis, "fetch");
  try {
    await repos.assetDefinitions.save({ type: "currency", code: "balance", name: "余额", stackable: true, status: "active", metadata: {} });
    await repos.redeems.savePresent({ id: "gift", name: "充值", oncePerPlayer: false, status: "active", grants: [{ assetType: "currency", assetCode: "balance", amount: 10, mergeStrategy: "stack", activeAt: null, expiresAt: null }] });
    sell(sqlite);
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','ai.model',?,?)", [JSON.stringify({ endpoint: "https://model.example/v1/chat/completions", model: "vision", apiKey: "secret" }), new Date().toISOString()]);
    // How long before now the screenshot says the payment was made, on the shop's clock.
    let paidAgoMs = 60_000;
    let amount = 1000;
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','store.proof_recipients',?,?)", [JSON.stringify({ keywords: ["月见"] }), new Date().toISOString()]);
    let recipient = "月见游戏室";
    let incomplete = false;
    fetchMock.mockImplementation(Object.assign(async () => {
      const paid = new Date(Date.now() - paidAgoMs);
      const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(paid);
      const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(paid);
      return Response.json({ choices: [{ message: { content: JSON.stringify(incomplete ? { status: "incomplete" } : {
        status: "ok", amountCents: amount, platform: "wechat", orderNumber: "12345678901234567890",
        paymentTime: `${date}T${clock}`, recipient, tampering: "none", orderNumberTime: "match",
      }) } }] });
    }, { preconnect: globalThis.fetch.preconnect }));
    // Five hours old. A zone sent along, which would read it as just paid, changes nothing.
    paidAgoMs = 5 * 3_600_000 + 60_000;
    await expect(purchaseGiftCart(db, SHOP, "p1", { ...await order(db, "p1"), timeZone: "+04:00" } as Awaited<ReturnType<typeof order>>)).rejects.toThrow("staff");
    expect(await repos.assets.listAssetHoldings("p1")).toEqual([]);
    paidAgoMs = 60_000;
    incomplete = true;
    await expect(purchaseGiftCart(db, SHOP, "p1", await order(db, "p1"))).rejects.toThrow("重新上传");
    expect(await repos.assets.listAssetHoldings("p1")).toEqual([]);
    incomplete = false;
    recipient = "其他店铺";
    await expect(purchaseGiftCart(db, SHOP, "p1", await order(db, "p1"))).rejects.toThrow("staff");
    expect(await repos.assets.listAssetHoldings("p1")).toEqual([]);
    recipient = "月见游戏室";
    await purchaseGiftCart(db, SHOP, "p1", await order(db, "p1"));
    await expect(purchaseGiftCart(db, SHOP, "p2", await order(db, "p2"))).rejects.toThrow("staff");
    amount = 999;
    await expect(purchaseGiftCart(db, SHOP, "p2", await order(db, "p2"))).rejects.toThrow("staff");
    fetchMock.mockImplementation(Object.assign(async () => { throw new Error("unavailable"); }, { preconnect: globalThis.fetch.preconnect }));
    await expect(purchaseGiftCart(db, SHOP, "p2", await order(db, "p2"))).rejects.toThrow("staff");
    expect(await repos.assets.listAssetHoldings("p2")).toEqual([]);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM verified_payment_receipts").get()).toEqual({ n: 1 });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM self_service_gift_orders").get()).toEqual({ n: 1 });
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','store.proof_verification','true',?)", [new Date().toISOString()]);
    sqlite.run("DELETE FROM app_settings WHERE key='ai.model'");
    await expect(purchaseGiftCart(db, SHOP, "p2", await order(db, "p2"))).rejects.toThrow("staff");
    expect(await repos.assets.listAssetHoldings("p2")).toEqual([]);
  } finally { fetchMock.mockRestore(); sqlite.close(); }
});

test("the cart counts units, keeps once-only items to one and buys several items in one order", async () => {
  const { sqlite, db, repos } = fixture();
  await repos.assetDefinitions.save({ type: "currency", code: "balance", name: "余额", stackable: true, status: "active", metadata: {} });
  const grants = [{ assetType: "currency" as const, assetCode: "balance", amount: 10, mergeStrategy: "stack" as const, activeAt: null, expiresAt: null }];
  await repos.redeems.savePresent({ id: "gift", name: "充值", oncePerPlayer: false, status: "active", grants });
  await repos.redeems.savePresent({ id: "once", name: "新手礼包", oncePerPlayer: true, status: "active", grants });
  sell(sqlite);
  sqlite.run("INSERT INTO self_service_gift_offers (shop_id,present_id,enabled,price,sort_order) VALUES ('shop','once',1,500,1)");
  await changeGiftCart(db, "shop", "p1", "gift", 1);
  await changeGiftCart(db, "shop", "p1", "gift", 1);
  await changeGiftCart(db, "shop", "p1", "gift", 1);
  await changeGiftCart(db, "shop", "p1", "gift", -1);
  await changeGiftCart(db, "shop", "p1", "once", 1);
  await expect(changeGiftCart(db, "shop", "p1", "once", 1)).rejects.toThrow("最多购买 1 份");
  const bought = await purchaseGiftCart(db, SHOP, "p1", await order(db, "p1"));
  expect(bought).toMatchObject({ price: 2500, presentName: "充值 ×2、新手礼包",
    items: [{ presentId: "gift", quantity: 2, price: 1000 }, { presentId: "once", quantity: 1, price: 500 }] });
  expect((await repos.assets.listAssetHoldings("p1")).reduce((sum, holding) => sum + holding.quantity, 0)).toBe(3000);
  expect(sqlite.query("SELECT COUNT(*) AS n FROM redeem_records").get()).toEqual({ n: 3 });
  expect(sqlite.query("SELECT COUNT(*) AS n FROM self_service_gift_orders").get()).toEqual({ n: 1 });
  expect((await listSelfServiceGiftOffers(db, "shop", "p1")).map((offer) => offer.limit)).toEqual([99, 0]);
  await expect(changeGiftCart(db, "shop", "p1", "once", 1)).rejects.toThrow("不可购买");
  sqlite.close();
});

test("several transfers pay one cart only when each passes and together they match the total", async () => {
  const { sqlite, db, repos } = fixture();
  const fetchMock = spyOn(globalThis, "fetch");
  try {
    await repos.assetDefinitions.save({ type: "currency", code: "balance", name: "余额", stackable: true, status: "active", metadata: {} });
    await repos.redeems.savePresent({ id: "gift", name: "充值", oncePerPlayer: false, status: "active", grants: [{ assetType: "currency", assetCode: "balance", amount: 10, mergeStrategy: "stack", activeAt: null, expiresAt: null }] });
    sell(sqlite);
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','ai.model',?,?)", [JSON.stringify({ endpoint: "https://model.example/v1/chat/completions", model: "vision", apiKey: "secret" }), new Date().toISOString()]);
    // Each picture's data says which transfer it shows.
    const transfers: Record<string, { amountCents: number; orderNumber: string }> = {
      "data:image/png;base64,YQ==": { amountCents: 600, orderNumber: "11111111111111111111" },
      "data:image/png;base64,Yg==": { amountCents: 400, orderNumber: "22222222222222222222" },
      // Another screenshot of the first transfer.
      "data:image/png;base64,Yw==": { amountCents: 600, orderNumber: "11111111111111111111" },
    };
    const [first, second, again] = Object.keys(transfers) as [string, string, string];
    fetchMock.mockImplementation(Object.assign(async (_url: unknown, init?: RequestInit) => {
      const proof = Object.keys(transfers).find((key) => String(init?.body).includes(key))!;
      const parts = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo", dateStyle: "short", timeStyle: "medium" }).format(new Date(Date.now() - 60_000));
      return Response.json({ choices: [{ message: { content: JSON.stringify({ status: "ok", platform: "wechat", tampering: "none", orderNumberTime: "match", paymentTime: parts.replace(" ", "T"), ...transfers[proof] }) } }] });
    }, { preconnect: globalThis.fetch.preconnect }));
    const buy = async (proofs: string[]) => purchaseGiftCart(db, SHOP, "p1", await order(db, "p1", proofs));
    await expect(buy([first])).rejects.toMatchObject({ code: "PAYMENT_PROOF_AMOUNT_MISMATCH" });
    await expect(buy([first, again])).rejects.toMatchObject({ code: "PAYMENT_PROOF_AMOUNT_MISMATCH" });
    expect(await repos.assets.listAssetHoldings("p1")).toEqual([]);
    await buy([first, second]);
    expect((await repos.assets.listAssetHoldings("p1"))[0]?.quantity).toBe(1000);
    expect(sqlite.query("SELECT order_number, amount_cents FROM verified_payment_receipts ORDER BY order_number").all())
      .toEqual([{ order_number: "11111111111111111111", amount_cents: 600 }, { order_number: "22222222222222222222", amount_cents: 400 }]);
    // A transfer that has paid for something never pays again.
    await expect(buy([again, second])).rejects.toMatchObject({ code: "INVALID_PAYMENT_PROOF" });
  } finally { fetchMock.mockRestore(); sqlite.close(); }
});

test("receipts larger than a database row come back whole and in order", async () => {
  const { sqlite, db, repos } = fixture();
  await repos.assetDefinitions.save({ type: "currency", code: "balance", name: "余额", stackable: true, status: "active", metadata: {} });
  await repos.redeems.savePresent({ id: "gift", name: "充值", oncePerPlayer: false, status: "active", grants: [{ assetType: "currency", assetCode: "balance", amount: 10, mergeStrategy: "stack", activeAt: null, expiresAt: null }] });
  sell(sqlite);
  const large = (letter: string) => `data:image/png;base64,${letter.repeat(2_796_204)}`;
  const input = await order(db, "p1", [large("A"), "data:image/png;base64,YQ==", large("B")]);
  await purchaseGiftCart(db, SHOP, "p1", input);
  expect(await readGiftOrderProofs(db, "shop", input.operationId)).toEqual(input.proofs);
  expect((sqlite.query("SELECT MAX(LENGTH(data)) AS n FROM self_service_gift_order_proofs").get() as { n: number }).n).toBeLessThan(1_000_000);
  sqlite.close();
});
