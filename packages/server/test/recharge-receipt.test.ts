import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { buildRechargeReceipt } from "../src/resources/recharge-receipt.js";

test("a receipt merges what was granted, totals what is held and leaves hidden assets off", async () => {
  const sqlite = new Database(":memory:");
  sqlite.run("CREATE TABLE asset_definitions (shop_id TEXT, type TEXT, code TEXT, name TEXT, metadata_json TEXT)");
  sqlite.run(`INSERT INTO asset_definitions VALUES
    ('shop','currency','paid','充值余额',NULL),
    ('shop','pass','night','夜场月卡','{}'),
    ('shop','ticket','internal','内部记录','{"hiddenFromPlayer":true}'),
    ('other','coupon','free','别家的券',NULL)`);
  const receipt = await buildRechargeReceipt(createD1DatabaseFromSqlite(sqlite), "shop", {
    source: "redeem",
    presentName: "礼包",
    grants: [
      { assetType: "currency", assetCode: "paid", quantity: 0.1 },
      { assetType: "currency", assetCode: "paid", quantity: 0.2 },
      { assetType: "pass", assetCode: "night", quantity: 1 },
      { assetType: "ticket", assetCode: "internal", quantity: 1 },
      { assetType: "coupon", assetCode: "free", quantity: 1 },
    ],
  }, [
    { assetType: "currency", assetCode: "paid", quantity: 100.1 },
    { assetType: "currency", assetCode: "paid", quantity: 0.2 },
    { assetType: "ticket", assetCode: "internal", quantity: 9 },
  ]);
  expect(receipt).toEqual({
    source: "redeem",
    presentName: "礼包",
    items: [
      { assetType: "currency", assetCode: "paid", name: "充值余额", quantity: 0.3, owned: 100.3 },
      // Granted but not among the wallet's holdings: not usable yet.
      { assetType: "pass", assetCode: "night", name: "夜场月卡", quantity: 1, owned: null },
    ],
  });
  sqlite.close();
});
