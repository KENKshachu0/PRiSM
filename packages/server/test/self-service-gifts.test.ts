import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createD1Repositories } from "@prism/adapter-d1";
import { createD1DatabaseFromSqlite, initializeLocalDatabase } from "../src/local-server.js";
import { purchaseSelfServiceGift } from "../src/resources/self-service-gifts.js";
import { botMessage, botMessageText, maskBotMessagePlayers } from "@prism/core";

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
  sqlite.run("INSERT INTO self_service_gift_offers (shop_id,present_id,enabled,price,instructions) VALUES ('shop','gift',1,1000,'转账')");
  const input = { operationId: crypto.randomUUID(), presentId: "gift", proof: "data:image/png;base64,YQ==" };
  await expect(purchaseSelfServiceGift(db, "other", "player", input)).rejects.toThrow();
  await purchaseSelfServiceGift(db, "shop", "player", input);
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  expect(sqlite.query("SELECT proof FROM self_service_gift_orders").get()).toEqual({ proof: input.proof });
  await expect(purchaseSelfServiceGift(db, "shop", "player", input)).rejects.toThrow();
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  sqlite.run("CREATE TRIGGER fail_order BEFORE INSERT ON self_service_gift_orders BEGIN SELECT RAISE(ABORT, 'order failed'); END");
  await expect(purchaseSelfServiceGift(db, "shop", "player", { ...input, operationId: crypto.randomUUID() })).rejects.toThrow("order failed");
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  expect(sqlite.query("SELECT COUNT(*) AS n FROM redeem_records").get()).toEqual({ n: 1 });
  sqlite.run("DROP TRIGGER fail_order");
  sqlite.run("UPDATE self_service_gift_offers SET enabled=0");
  await expect(purchaseSelfServiceGift(db, "shop", "player", { ...input, operationId: crypto.randomUUID() })).rejects.toThrow();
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
