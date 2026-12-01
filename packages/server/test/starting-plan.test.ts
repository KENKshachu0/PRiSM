import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { billingSetupStatements } from "../src/routes/platform/shops.js";

const SETUP = { paidName: "余额", freeName: "赠送余额", hourlyPrice: 12, graceMinutes: 5, dailyCap: 60, botContact: "bind {code}", autoRegister: true };

describe("a shop's starting plan", () => {
  it("starts its day, and with it the daily cap, at four on the shop's own clock", async () => {
    for (const [zone, start] of [["Asia/Shanghai", "20:00"], ["Asia/Tokyo", "19:00"], ["UTC", "04:00"]] as const) {
      const sqlite = new Database(":memory:");
      const migrations = resolve(import.meta.dir, "../../../migrations");
      for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort())
        for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);
      sqlite.run("INSERT INTO users(id,role) VALUES ('owner','user')");
      sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','code','Arcade',0,0,80,'owner')");
      const db = createD1DatabaseFromSqlite(sqlite);
      await db.batch(billingSetupStatements(db, "shop", SETUP, zone).statements);
      const { provider_json } = sqlite.query("SELECT provider_json FROM pricing_configs").get() as { provider_json: string };
      const provider = JSON.parse(provider_json);
      expect([provider.timeZone, provider.rules[0].timeRange]).toEqual(["UTC", { start, end: start }]);
      sqlite.close();
    }
  });
});
