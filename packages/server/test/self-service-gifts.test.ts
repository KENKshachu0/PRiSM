import { expect, test, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createD1Repositories } from "@prism/adapter-d1";
import { createD1DatabaseFromSqlite, initializeLocalDatabase } from "../src/local-server.js";
import { purchaseSelfServiceGift } from "../src/resources/self-service-gifts.js";
import { botMessage, botMessageText, maskBotMessagePlayers } from "@prism/core";

const SHOP = { id: "shop", time_zone: "Asia/Tokyo" };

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
  sqlite.run("INSERT INTO self_service_gift_offers (shop_id,present_id,enabled,price,payment_qr_links_json) VALUES ('shop','gift',1,1000,'[\"https://example.com/pay\"]')");
  const input = { operationId: crypto.randomUUID(), presentId: "gift", proof: "data:image/png;base64,YQ==" };
  await expect(purchaseSelfServiceGift(db, { ...SHOP, id: "other" }, "player", input)).rejects.toThrow();
  await purchaseSelfServiceGift(db, SHOP, "player", input);
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  expect(sqlite.query("SELECT proof FROM self_service_gift_orders").get()).toEqual({ proof: input.proof });
  await expect(purchaseSelfServiceGift(db, SHOP, "player", input)).rejects.toThrow();
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  sqlite.run("CREATE TRIGGER fail_order BEFORE INSERT ON self_service_gift_orders BEGIN SELECT RAISE(ABORT, 'order failed'); END");
  await expect(purchaseSelfServiceGift(db, SHOP, "player", { ...input, operationId: crypto.randomUUID() })).rejects.toThrow("order failed");
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  expect(sqlite.query("SELECT COUNT(*) AS n FROM redeem_records").get()).toEqual({ n: 1 });
  sqlite.run("DROP TRIGGER fail_order");
  sqlite.run("UPDATE self_service_gift_offers SET enabled=0");
  await expect(purchaseSelfServiceGift(db, SHOP, "player", { ...input, operationId: crypto.randomUUID() })).rejects.toThrow();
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
    sqlite.run("INSERT INTO self_service_gift_offers (shop_id,present_id,enabled,price,payment_qr_links_json) VALUES ('shop','gift',1,1000,'[\"https://example.com/pay\"]')");
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','ai.model',?,?)", [JSON.stringify({ endpoint: "https://model.example/v1/chat/completions", model: "vision", apiKey: "secret" }), new Date().toISOString()]);
    const input = () => ({ operationId: crypto.randomUUID(), presentId: "gift", proof: "data:image/png;base64,YQ==" });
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
        paymentTime: `${date}T${clock}`, recipient, tampering: "none",
      }) } }] });
    }, { preconnect: globalThis.fetch.preconnect }));
    // Five hours old. A zone sent along, which would read it as just paid, changes nothing.
    paidAgoMs = 5 * 3_600_000 + 60_000;
    await expect(purchaseSelfServiceGift(db, SHOP, "p1", { ...input(), timeZone: "+04:00" } as ReturnType<typeof input>)).rejects.toThrow("staff");
    expect(await repos.assets.listAssetHoldings("p1")).toEqual([]);
    paidAgoMs = 60_000;
    incomplete = true;
    await expect(purchaseSelfServiceGift(db, SHOP, "p1", input())).rejects.toThrow("重新上传");
    expect(await repos.assets.listAssetHoldings("p1")).toEqual([]);
    incomplete = false;
    recipient = "其他店铺";
    await expect(purchaseSelfServiceGift(db, SHOP, "p1", input())).rejects.toThrow("staff");
    expect(await repos.assets.listAssetHoldings("p1")).toEqual([]);
    recipient = "月见游戏室";
    await purchaseSelfServiceGift(db, SHOP, "p1", input());
    await expect(purchaseSelfServiceGift(db, SHOP, "p2", input())).rejects.toThrow("staff");
    amount = 999;
    await expect(purchaseSelfServiceGift(db, SHOP, "p2", input())).rejects.toThrow("staff");
    fetchMock.mockImplementation(Object.assign(async () => { throw new Error("unavailable"); }, { preconnect: globalThis.fetch.preconnect }));
    await expect(purchaseSelfServiceGift(db, SHOP, "p2", input())).rejects.toThrow("staff");
    expect(await repos.assets.listAssetHoldings("p2")).toEqual([]);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM verified_payment_receipts").get()).toEqual({ n: 1 });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM self_service_gift_orders").get()).toEqual({ n: 1 });
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','store.proof_verification','true',?)", [new Date().toISOString()]);
    sqlite.run("DELETE FROM app_settings WHERE key='ai.model'");
    await expect(purchaseSelfServiceGift(db, SHOP, "p2", input())).rejects.toThrow("staff");
    expect(await repos.assets.listAssetHoldings("p2")).toEqual([]);
  } finally { fetchMock.mockRestore(); sqlite.close(); }
});
