import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "../src/d1-migrations";

const MIGRATION = "20261130064102_present_claims.sql";

test("claims of presents keep, the codes made up for purchases go, and events say the same", () => {
  const dir = resolve(import.meta.dir, "../../../migrations");
  const db = new Database(":memory:");
  const apply = (name: string) => {
    for (const statement of splitD1MigrationStatements(readFileSync(resolve(dir, name), "utf8"))) db.run(statement);
  };
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".sql") && file < MIGRATION).sort()) apply(name);

  db.run("PRAGMA foreign_keys = OFF");
  db.run("INSERT INTO players(shop_id,id,display_name,status,created_at) VALUES ('s','p','P','active','2026-01-01')");
  // A purchase's made-up code, a real one, and a staff code whose id merely starts the same way.
  for (const [id, code] of [["self:op:gift:1", "self:op:gift:1"], ["real", "SUMMER"], ["self:staff", "STAFF-MADE"]])
    db.run("INSERT INTO redeem_codes(shop_id,id,code,present_id,max_use_count) VALUES ('s',?,?,'gift',1)", [id!, code!]);
  for (const [id, code] of [["bought", "self:op:gift:1"], ["redeemed", "real"]])
    db.run("INSERT INTO redeem_records(shop_id,id,player_id,code_id,present_id,redeemed_at) VALUES ('s',?,'p',?,'gift','2026-01-02')", [id!, code!]);
  const asset = { kind: "asset", assetType: "currency", assetCode: "paid", delta: 100, reason: "gift.redeem" };
  const event = (id: string, name: string, effects: object[]) => db.run(
    `INSERT INTO device_events(shop_id,id,capability,kind,name,origin,player_id,payload_json,occurred_at,effects_json)
     VALUES ('s',?,'shop','signal',?,'platform','p','{}','2026-01-02',?)`, [id, name, JSON.stringify(effects)]);
  event("purchase", "gift.purchased", [{ kind: "payment", platform: "wechat", orderNumber: "1" }, asset,
    { kind: "redemption", codeId: "self:op:gift:1", presentId: "gift" }]);
  event("redemption", "gift.redeemed", [asset, { kind: "redemption", codeId: "real", presentId: "gift" }]);
  db.run("PRAGMA foreign_keys = ON");

  apply(MIGRATION);

  expect(db.query("SELECT id, code_id AS code, claimed_at AS at FROM present_claims ORDER BY id").all()).toEqual([
    { id: "bought", code: null, at: "2026-01-02" },
    { id: "redeemed", code: "real", at: "2026-01-02" },
  ]);
  expect(db.query("SELECT id FROM redeem_codes ORDER BY id").all()).toEqual([{ id: "real" }, { id: "self:staff" }]);
  const effects = Object.fromEntries((db.query("SELECT id, effects_json AS effects FROM device_events").all() as { id: string; effects: string }[])
    .map((row) => [row.id, JSON.parse(row.effects)]));
  expect(effects.purchase).toEqual([
    { kind: "payment", platform: "wechat", orderNumber: "1" },
    { ...asset, reason: "gift.purchase" },
    { kind: "claim", presentId: "gift", codeId: null },
  ]);
  expect(effects.redemption).toEqual([asset, { kind: "claim", presentId: "gift", codeId: "real" }]);
  expect(db.query("PRAGMA foreign_key_check(present_claims)").all()).toEqual([]);
  // The rebuilt table is locked with the rest while the shop is exported, and marks a waiting import stale.
  expect(db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND tbl_name='present_claims'").get()).toEqual({ n: 6 });
  expect(db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='redeem_records'").get()).toEqual({ n: 0 });
});
