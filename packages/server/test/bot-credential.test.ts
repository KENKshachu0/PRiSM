import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { clearShopDependenciesCache } from "../src/middleware/tenant.js";
import { sha256, sha256Hex } from "../src/crypto.js";
import type { Env } from "../src/bindings.js";

const NOW = new Date().toISOString();
const OWNER = "owner-token";

/**
 * A bot credential names its shop: Koishi is configured with an address and a
 * token, never a shop code. Rotating a credential keeps the resource it belongs
 * to. A credential no resource holds is refused: connecting never adds one.
 */
async function fixture() {
  const sqlite = new Database(":memory:");
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);
  sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('owner-user','user',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ('auth','owner-user',?,?)",
    [await sha256(OWNER), new Date(Date.now() + 86_400_000).toISOString()]);
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Arcade',0,0,80,'owner-user')");
  sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role) VALUES ('m1','shop','owner-user','owner')");
  const env = { DB: createD1DatabaseFromSqlite(sqlite), SESSION_SECRET: "session-secret", URL_ENCRYPTION_KEY: "unit-test-key" } as unknown as Env;
  const app = createApp();
  const call = async (method: string, path: string, body?: unknown, token = OWNER) => {
    const response = await app.fetch(new Request(`https://prism.test${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    return { status: response.status, body: (await response.json() as any)?.data };
  };
  const bots = () => (sqlite.query("SELECT id, name FROM shop_bots WHERE shop_id='shop'").all() as { id: string; name: string }[]);
  /**
   * What a bot reads over its connection. The connection is the entry point:
   * the credential alone names the shop, and the hub then runs the read through
   * the shop's own routes with that credential (here against the same app).
   */
  const readBot = async (token: string) => {
    const bot = await call("GET", "/api/v1/shops/shop-code/integration/bot", undefined, token);
    return { status: bot.status, body: bot.body };
  };
  return { sqlite, call, bots, readBot };
}

describe("a bot credential names its shop", () => {
  beforeEach(() => clearShopDependenciesCache());
  afterEach(() => clearShopDependenciesCache());

  it("reads the shop and the bot's settings by credential alone", async () => {
    const { call, readBot } = await fixture();
    const created = await call("POST", "/api/v1/merchant/bots", { shopId: "shop", name: "店铺 Bot" });
    expect(created.status).toBe(201);
    const boot = await readBot(created.body.botToken);
    expect(boot.status).toBe(200);
    expect(boot.body.shop).toEqual({ code: "shop-code", name: "Arcade" });
    expect(boot.body.bot.id).toBe(created.body.bot.id);
    expect((await readBot("not-a-token")).status).toBe(403);
  });

  it("keeps one resource when its credential is rotated, and retires the old one", async () => {
    const { call, bots, readBot } = await fixture();
    const created = await call("POST", "/api/v1/merchant/bots", { shopId: "shop", name: "店铺 Bot" });
    expect(created.status).toBe(201);
    const id = created.body.bot.id;
    expect(bots()).toHaveLength(1);
    // Rotate credential without replacing the bot row.
    const rotated = await call("PATCH", `/api/v1/merchant/bots/${id}`, { name: "店铺 Bot", rotateToken: true });
    expect(rotated.status).toBe(200);
    expect(rotated.body.bot.id).toBe(id);
    expect(rotated.body.botToken).toMatch(/^prism_integration_/);
    // The announcement and door settings round-trip like the rest.
    const prevConfig = rotated.body.bot.config;
    const announcing = await call("PATCH", `/api/v1/merchant/bots/${id}`, {
      name: "店铺 Bot",
      config: {
        ...prevConfig,
        door: { ...prevConfig.door, passwordOnEntry: true },
        broadcasts: {
          ...prevConfig.broadcasts,
          profiles: [
            {
              id: "g1",
              name: "默认播报",
              enabled: true,
              events: { "occupancy.started": { on: true, sources: [] } },
              templates: {},
            },
          ],
        },
      },
    });
    expect(announcing.status).toBe(200);
    expect(announcing.body.bot.config.door.passwordOnEntry).toBe(true);
    expect(announcing.body.bot.config.broadcasts.profiles[0]?.events).toEqual({ "occupancy.started": { on: true, sources: [] } });
    // The bot is told to hand out a door code on entry, and only when the shop says so.
    expect((await readBot(rotated.body.botToken)).body.settings.doorPasswordOnEntry).toBe(true);
    expect(bots()).toHaveLength(1);
    expect((await readBot(rotated.body.botToken)).body.bot.id).toBe(id);
    expect((await readBot(created.body.botToken)).status).toBe(403);
  });

  it("refuses a credential no bot resource holds, and adds none", async () => {
    const { sqlite, call, bots, readBot } = await fixture();
    sqlite.run("INSERT INTO api_tokens(shop_id,id,label,role,token_prefix,token_hash,status,created_at) VALUES ('shop','unheld','Bot','integration','prism_integration',?, 'active',?)",
      [await sha256Hex("unheld-token"), NOW]);
    expect((await readBot("unheld-token")).status).toBe(403);
    const seated = await call("POST", "/api/v1/shops/shop-code/integration/players/by-identity/session/start",
      { identity: { provider: "onebot", subject: "1" } }, "unheld-token");
    expect(seated.status).toBe(403);
    expect(bots()).toHaveLength(0);
    // The credential is left as it was.
    expect(sqlite.query("SELECT status FROM api_tokens WHERE id='unheld'").get()).toEqual({ status: "active" });
  });

  it("carries every live integration credential into a bot resource when the migration runs", async () => {
    const { sqlite, bots, readBot } = await fixture();
    sqlite.run("INSERT INTO api_tokens(shop_id,id,label,role,token_prefix,token_hash,status,created_at) VALUES ('shop','live','店铺 Bot','integration','prism_integration',?,'active',?)", [await sha256Hex("live-token"), NOW]);
    sqlite.run("INSERT INTO api_tokens(shop_id,id,label,role,token_prefix,token_hash,status,created_at) VALUES ('shop','gone','旧凭据','integration','prism_integration',?,'revoked',?)", [await sha256Hex("gone-token"), NOW]);
    const mig0043 = resolve(import.meta.dir, "../../../migrations/0043_legacy_bot_resources.sql");
    const migStandalone = resolve(import.meta.dir, "../../../migrations/20261207174418_standalone_shop_bots.sql");
    for (const file of [mig0043, migStandalone]) {
      for (const sql of splitD1MigrationStatements(readFileSync(file, "utf8"))) sqlite.run(sql);
    }
    expect(bots()).toHaveLength(1);
    const bot = bots()[0]!;
    expect(bot.name).toBe("店铺 Bot");
    const boot = await readBot("live-token");
    expect(boot.body.bot.id).toBe(bot.id);
    // Running it again adds nothing.
    for (const file of [mig0043, migStandalone]) {
      for (const sql of splitD1MigrationStatements(readFileSync(file, "utf8"))) sqlite.run(sql);
    }
    expect(bots()).toHaveLength(1);
  });
});
