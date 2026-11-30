import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { assetHistoryEventStatements, splitD1MigrationStatements } from "../src";

const MIGRATION = "20261130041402_asset_changes_into_events.sql";
const directory = resolve(import.meta.dir, "../../../migrations");
const read = (file: string) => readFileSync(resolve(directory, file), "utf8");
const apply = (db: Database, file: string) => { for (const statement of splitD1MigrationStatements(read(file))) db.run(statement); };
const oneLine = (sql: string) => sql.replace(/\s+/g, " ").trim().replace(/;$/, "");

test("the asset tables become events that say what changed, and the copies of purchases and redemptions go", () => {
  const db = new Database(":memory:");
  for (const file of readdirSync(directory).filter((name) => name.endsWith(".sql") && name < MIGRATION).sort()) apply(db, file);
  db.run("PRAGMA foreign_keys = OFF");
  db.run(`INSERT INTO asset_transactions(shop_id,id,player_id,kind,ref_id,created_at,metadata_json) VALUES
    ('a','asset-tx:session.settlement:s1','p1','session.settlement','s1','2026-11-01T10:00:00.000Z','{"total":1500,"walletBalanceAfter":500}'),
    ('a','asset-tx:nothing','p1','session.settlement','s2','2026-11-02T10:00:00.000Z',NULL),
    ('b','asset-tx:session.settlement:s1','p9','gift.redeem','c1','2026-11-03T10:00:00.000Z',NULL)`);
  db.run(`INSERT INTO asset_ledger_entries(shop_id,id,player_id,transaction_id,asset_type,asset_code,delta,reason,ref_id,created_at) VALUES
    ('a','l1','p1','asset-tx:session.settlement:s1','coupon','half',-1,'session.settlement.coupon','s1','2026-11-01T10:00:00.000Z'),
    ('a','l2','p1','asset-tx:session.settlement:s1','currency','paid',-1500,'session.settlement','s1','2026-11-01T10:00:00.000Z'),
    ('a','l3','p1',NULL,'currency','paid',3000,'legacy.ADD_WALLET','old-1','2026-01-01T00:00:00.000Z'),
    ('b','l1','p9','asset-tx:session.settlement:s1','currency','free',200,'gift.redeem','c1','2026-11-03T10:00:00.000Z')`);
  db.run(`INSERT INTO device_events(shop_id,id,capability,kind,name,origin,payload_json,occurred_at) VALUES
    ('a','copy','shop','signal','gift.granted','platform','{}','2026-11-01T10:00:00.000Z'),
    ('a','fact','shop','signal','checkout.settled','platform','{}','2026-11-01T10:00:00.000Z')`);

  apply(db, MIGRATION);

  const events = (db.query("SELECT shop_id, id, name, player_id, payload_json, effects_json FROM device_events ORDER BY shop_id, id").all() as
    Array<{ shop_id: string; id: string; name: string; player_id: string | null; payload_json: string; effects_json: string | null }>)
    .map((row) => ({ shop: row.shop_id, id: row.id, name: row.name, player: row.player_id, payload: JSON.parse(row.payload_json), effects: row.effects_json && JSON.parse(row.effects_json) }));
  expect(events).toEqual([
    { shop: "a", id: "asset-tx:nothing", name: "assets.recorded", player: "p1", payload: { kind: "session.settlement", refId: "s2" }, effects: null },
    // Under the transaction's id, which is what keeps the checkout from being settled twice; its balance is still read by receipts.
    { shop: "a", id: "asset-tx:session.settlement:s1", name: "assets.recorded", player: "p1",
      payload: { total: 1500, walletBalanceAfter: 500, kind: "session.settlement", refId: "s1" },
      effects: [
        { kind: "asset", assetType: "coupon", assetCode: "half", delta: -1, reason: "session.settlement.coupon" },
        { kind: "asset", assetType: "currency", assetCode: "paid", delta: -1500, reason: "session.settlement" },
      ] },
    { shop: "a", id: "fact", name: "checkout.settled", player: null, payload: {}, effects: null },
    { shop: "a", id: "ledger:l3", name: "assets.recorded", player: "p1", payload: { kind: "legacy.ADD_WALLET", refId: "old-1" },
      effects: [{ kind: "asset", assetType: "currency", assetCode: "paid", delta: 3000, reason: "legacy.ADD_WALLET" }] },
    { shop: "b", id: "asset-tx:session.settlement:s1", name: "assets.recorded", player: "p9", payload: { kind: "gift.redeem", refId: "c1" },
      effects: [{ kind: "asset", assetType: "currency", assetCode: "free", delta: 200, reason: "gift.redeem" }] },
  ]);
  expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('asset_transactions','asset_ledger_entries')").all()).toEqual([]);
  db.close();
});

test("the migration and a backup import convert history with the same statements", () => {
  const migration = splitD1MigrationStatements(read(MIGRATION)).map(oneLine);
  for (const statement of assetHistoryEventStatements("asset_transactions", "asset_ledger_entries", "device_events")) {
    expect(migration.some((applied) => applied.endsWith(oneLine(statement)))).toBe(true);
  }
});
