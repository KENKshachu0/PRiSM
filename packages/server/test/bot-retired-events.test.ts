import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import type { Env } from "../src/bindings.js";
import { sha256 } from "../src/crypto.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { findBotById, findBotByToken, requireBotResource } from "../src/resources/bot.js";

const NOW = "2026-11-20T06:00:00.000Z";

/** A bot's settings as saved while the catalog still had the business order announcements. */
const SAVED_BEFORE = {
  tokenId: "token-1",
  playerCommands: "readonly",
  announceGroups: [{ id: "g1", name: "店员群", to: ["onebot:42"],
    events: { "order.created": { on: true, sources: [] }, "checkout.settled": { on: true, sources: [] } },
    templates: { "announce.order.created.message": "{player} 下单了", "announce.session.started.message": "{player} 来了" } }],
};

async function fixture() {
  const sqlite = new Database(":memory:");
  const dir = resolve(import.meta.dir, "../../../migrations");
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(dir, file), "utf8"))) sqlite.run(sql);
  sqlite.run("PRAGMA foreign_keys=OFF");
  const db = createD1DatabaseFromSqlite(sqlite);
  const env = { DB: db, SESSION_SECRET: "test-session-secret", URL_ENCRYPTION_KEY: "test-encryption-key", APP_ORIGIN: "https://prism.test" } as unknown as Env;
  sqlite.run("INSERT INTO users(id, role, created_at, updated_at) VALUES ('owner','user',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO auth_sessions(id, user_id, token_hash, expires_at, created_at) VALUES ('as1','owner',?,?,?)",
    [await sha256("token"), new Date(Date.now() + 3600_000).toISOString(), NOW]);
  sqlite.run("INSERT INTO shops(id, public_id, name, latitude, longitude, radius_meters, created_by, created_at, updated_at) VALUES ('shop','shop-pub','店',0,0,80,'owner',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO shop_members(id, shop_id, user_id, role, created_at) VALUES ('m1','shop','owner','owner',?)", [NOW]);
  sqlite.run("INSERT INTO api_tokens(shop_id,id,label,role,token_prefix,token_hash,status,created_at) VALUES ('shop','token-1','Bot','integration','prism_integration','hash','active',?)", [NOW]);
  const bind = (id: string, config: unknown, rawConfigJson?: string) => {
    const tokenId =
      config && typeof config === "object" && !Array.isArray(config) && typeof (config as any).tokenId === "string"
        ? (config as any).tokenId
        : "token-1";
    sqlite.run(
      "INSERT INTO shop_bots(shop_id,id,public_id,name,enabled,adapter,token_id,config_json,secret_json,created_at,updated_at) VALUES ('shop',?,?,'Bot',1,'koishi',?,?,'{}',?,?)",
      [id, `${id}-pub`, tokenId, rawConfigJson ?? JSON.stringify(config), NOW, NOW],
    );
  };
  const bots = () => sqlite.query("SELECT id FROM shop_bots ORDER BY id").all();
  const tokenStatus = () => (sqlite.query("SELECT status FROM api_tokens WHERE id='token-1'").get() as { status: string }).status;
  const request = (method: string, path: string, body?: unknown) => createApp().fetch(new Request(`https://prism.test/api/v1/merchant/${path}`, {
    method, headers: { cookie: "arcadelink_session=token", origin: "https://prism.test", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
  return { sqlite, db, bind, bots, tokenStatus, request };
}

test("a bot keeps its settings when events it listened to leave the catalog", async () => {
  const { db, bind, bots, request } = await fixture();
  bind("original", SAVED_BEFORE);

  const loaded = await findBotById(db, "shop", "original");
  expect(loaded?.config.access.defaultCommandPreset).toBe("readonly");
  expect(loaded?.config.broadcasts.profiles[0]?.templates).toMatchObject({
    "announce.session.started.message": "{player} 来了",
  });
  expect(Object.keys(loaded!.config.broadcasts.profiles[0]!.events)).toEqual(["checkout.settled"]);
  expect(await findBotByToken(db, "shop", "token-1")).toMatchObject({
    id: "original",
    config: { access: { defaultCommandPreset: "readonly" } },
  });
  // The bot reconnecting finds its own resource.
  expect(await requireBotResource(db, "shop", "token-1")).toMatchObject({ id: "original" });
  expect(bots()).toEqual([{ id: "original" }]);

  // Saving it from the board works, and writes it as the catalog now stands.
  const saved = await request("PATCH", "bots/original", {
    name: "Bot",
    config: {
      ...loaded!.config,
      access: { ...loaded!.config.access, staffCommands: false },
    },
  });
  expect(saved.status).toBe(200);
  expect((await findBotByToken(db, "shop", "token-1"))!.config).toMatchObject({
    access: { defaultCommandPreset: "readonly", staffCommands: false },
  });

  // What is sent to be saved is still held to the catalog.
  const refused = await request("PATCH", "bots/original", {
    name: "Bot",
    config: {
      ...loaded!.config,
      broadcasts: {
        ...loaded!.config.broadcasts,
        profiles: [
          {
            id: "g1",
            name: "群",
            enabled: true,
            events: { "order.created": { on: true, sources: [] } },
            templates: {},
          },
        ],
      },
    },
  });
  expect(refused.status).toBeGreaterThanOrEqual(400);
});

test("settings that cannot be read at all stop the bot with an error", async () => {
  const { db, bind, bots, tokenStatus } = await fixture();
  bind("original", null, "{not-valid-json");
  await expect(requireBotResource(db, "shop", "token-1")).rejects.toMatchObject({ status: 503 });
  expect(bots()).toEqual([{ id: "original" }]);
  expect(tokenStatus()).toBe("active");
});

test("removing one of two resources that hold a bot's credential leaves the other working", async () => {
  const { db, bind, tokenStatus, request } = await fixture();
  bind("original", SAVED_BEFORE);
  bind("copy", { tokenId: "token-1" });

  expect((await request("DELETE", "bots/original")).status).toBe(200);
  expect(tokenStatus()).toBe("active");
  expect(await findBotByToken(db, "shop", "token-1")).toMatchObject({ id: "copy" });
  // The last one to go takes the credential with it.
  expect((await request("DELETE", "bots/copy")).status).toBe(200);
  expect(tokenStatus()).toBe("revoked");
});
