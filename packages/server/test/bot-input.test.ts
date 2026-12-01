import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { clearShopDependenciesCache } from "../src/middleware/tenant.js";
import { sha256Hex } from "../src/crypto.js";
import type { Env } from "../src/bindings.js";

function database() {
  clearShopDependenciesCache();
  const sqlite = new Database(":memory:");
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);
  sqlite.run("PRAGMA foreign_keys=ON");
  sqlite.run("INSERT INTO users(id,role) VALUES ('owner','user')");
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Arcade',0,0,80,'owner')");
  return { sqlite, db: createD1DatabaseFromSqlite(sqlite) };
}

describe("what a bot sends", () => {
  it("is refused as invalid when an asset adjustment says nothing to adjust", async () => {
    const { sqlite, db } = database();
    sqlite.run("INSERT INTO api_tokens(shop_id,id,label,role,token_prefix,token_hash,status,created_at) VALUES ('shop','t','Bot','integration','prism_integration',?,'active',?)",
      [await sha256Hex("bot-token"), new Date().toISOString()]);
    const app = createApp();
    const send = async (body: object) => {
      const response = await app.fetch(new Request("https://prism.test/api/v1/shops/shop-code/integration/players/by-identity/assets/adjustments", {
        method: "POST", headers: { authorization: "Bearer bot-token", "content-type": "application/json" }, body: JSON.stringify(body),
      }), { DB: db, SESSION_SECRET: "s", URL_ENCRYPTION_KEY: "k" } as unknown as Env);
      return [response.status, ((await response.json()) as { error?: { code?: string } }).error?.code];
    };
    const identity = { provider: "onebot", subject: "1" };
    for (const adjustments of [undefined, [], [{ assetType: "currency", assetCode: "paid" }]])
      expect(await send({ ...identity, adjustments })).toEqual([422, "VALIDATION_FAILED"]);
    sqlite.close();
  });
});
