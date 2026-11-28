import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { readRechargeChannels, rechargeChannelsSchema, RECHARGE_CHANNELS_KEY } from "../src/resources/recharge-channels.js";

test("purchase channels reject executable and malformed URLs while accepting multiple web links", () => {
  for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "not a url"])
    expect(rechargeChannelsSchema.safeParse([{ label: "渠道", url }]).success).toBe(false);
  expect(rechargeChannelsSchema.parse([
    { label: "店家商城", url: "https://example.com/store" },
    { label: "购买兑换码", url: "https://example.org/codes" },
  ])).toHaveLength(2);
});

test("channel reads preserve shop boundaries and tolerate absent or damaged settings", async () => {
  const sqlite = new Database(":memory:");
  sqlite.run("CREATE TABLE app_settings (shop_id TEXT, key TEXT, value_json TEXT)");
  sqlite.run("INSERT INTO app_settings VALUES ('a',?,?),('b',?,'bad json')", [
    RECHARGE_CHANNELS_KEY, JSON.stringify([{ label: "A店", url: "https://example.com" }]), RECHARGE_CHANNELS_KEY,
  ]);
  const db = createD1DatabaseFromSqlite(sqlite);
  expect(await readRechargeChannels(db, "a")).toEqual([{ label: "A店", url: "https://example.com" }]);
  expect(await readRechargeChannels(db, "b")).toEqual([]);
  expect(await readRechargeChannels(db, "other")).toEqual([]);
  sqlite.close();
});
