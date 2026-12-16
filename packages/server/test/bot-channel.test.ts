import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { parseIdentityNames } from "@prism/core";
import type { Env } from "../src/bindings.js";
import { createD1DatabaseFromSqlite, initializeLocalDatabase } from "../src/local-server.js";
import type { BotResource } from "../src/resources/bot.js";
import { capabilities } from "../src/resources/capabilities/catalog.js";
import { createDefaultBotConfigV2 } from "@prism/core";
import { dispatchBotCommand, type BotChannelReply } from "../src/resources/bot-channel.js";

const SHOP = "shop-tg";

function createTestShop() {
  const sqlite = new Database(":memory:");
  initializeLocalDatabase(sqlite);
  sqlite.run("PRAGMA foreign_keys=OFF");
  const now = "2026-04-20T00:00:00.000Z";
  sqlite.run(
    `INSERT INTO shops(id, name, latitude, longitude, radius_meters, created_by, created_at, updated_at, public_id)
     VALUES (?, 'TG Arcade', 35.68, 139.76, 200, 'u1', ?, ?, 'tg-arcade')`,
    [SHOP, now, now],
  );
  sqlite.run(
    `INSERT INTO players(shop_id, id, status, created_at)
     VALUES (?, 'p-1', 'active', ?)`,
    [SHOP, now],
  );
  sqlite.run(
    `INSERT INTO player_identities(shop_id, player_id, provider, subject, created_at)
     VALUES (?, 'p-1', 'telegram', 'tg_42', ?)`,
    [SHOP, now],
  );

  const db = createD1DatabaseFromSqlite(sqlite);
  const env = { DB: db, APP_ORIGIN: "https://prism.example" } as unknown as Env;
  const bot: BotResource = {
    id: "bot-tg-1",
    publicId: "bot-tg-1-pub",
    shopId: SHOP,
    name: "Telegram Bot",
    enabled: true,
    adapter: "koishi",
    tokenId: null,
    config: createDefaultBotConfigV2("koishi"),
    hasQqOfficialSecret: false,
    createdAt: now,
    updatedAt: now,
  };
  return { sqlite, db, env, bot };
}

describe("unified bot channel (dispatchBotCommand)", () => {
  it("runs a minimal third-party adapter (e.g. Telegram), syncs names, delivers replies, and records bot.command", async () => {
    const { sqlite, env, bot } = createTestShop();
    const delivered: BotChannelReply[] = [];

    const result = await dispatchBotCommand(
      { env, shopId: SHOP, bot },
      {
        command: "list",
        args: [],
        from: {
          provider: "telegram",
          subject: "tg_42",
          nickname: "Alice",
          groupCard: "Alice @ Arcade",
        },
        channel: "telegram:-100123456",
        channelName: "Arcade TG Group",
      },
      {
        deliver: (reply) => {
          delivered.push(reply);
        },
      },
    );

    expect(result.kind).toBe("dispatched");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.outcome.status).toBe("answered");
    expect(delivered[0]!.says.length).toBeGreaterThan(0);

    // Sender nickname + current group card were automatically persisted to player_identities.names_json.
    const row = sqlite
      .query("SELECT names_json FROM player_identities WHERE shop_id = ? AND provider = 'telegram' AND subject = 'tg_42'")
      .get(SHOP) as { names_json: string | null };
    expect(parseIdentityNames(row.names_json)).toEqual({
      default: "Alice",
      "group:-100123456": "Alice @ Arcade",
    });

    // Audit event `bot.command` was recorded uniformly.
    const audit = sqlite
      .query("SELECT name, payload_json FROM shop_events WHERE shop_id = ? AND name = 'bot.command'")
      .get(SHOP) as { name: string; payload_json: string } | null;
    expect(audit?.name).toBe("bot.command");
    expect(JSON.parse(audit!.payload_json)).toMatchObject({
      command: "list",
      channel: "telegram:-100123456",
      groupName: "Arcade TG Group",
      outcome: "answered",
    });

    sqlite.close();
  });

  it("refuses uniformly when the bot is disabled without invoking command handlers", async () => {
    const { sqlite, env, bot } = createTestShop();
    const disabledBot: BotResource = { ...bot, enabled: false };
    const delivered: BotChannelReply[] = [];

    const result = await dispatchBotCommand(
      { env, shopId: SHOP, bot: disabledBot },
      {
        command: "list",
        args: [],
        from: { provider: "telegram", subject: "tg_42", nickname: "Alice" },
        channel: "telegram:-100123456",
      },
      { deliver: (reply) => { delivered.push(reply); } },
    );

    expect(result.kind).toBe("dispatched");
    if (result.kind !== "dispatched") throw new Error("expected dispatched");
    expect(result.outcome).toEqual({ status: "refused", code: "BOT_DISABLED" });
    expect(delivered).toHaveLength(1);
    sqlite.close();
  });

  it("masks secret arguments when /bind or /redeem is invoked via a custom alias", async () => {
    const { sqlite, env, bot } = createTestShop();
    const aliasedBot: BotResource = {
      ...bot,
      config: {
        ...bot.config,
        commands: {
          ...bot.config.commands,
          aliases: {
            bind: { label: "绑定", aliases: [] },
            redeem: { label: "核销", aliases: [] },
          },
        },
      },
    };
    await dispatchBotCommand(
      { env, shopId: SHOP, bot: aliasedBot },
      {
        command: "核销",
        args: ["GIFT_SECRET_XYZ"],
        from: { provider: "telegram", subject: "tg_42", nickname: "Alice" },
        channel: "telegram:-100123456",
      },
      { deliver: () => {} },
    );

    const audit = sqlite
      .query("SELECT payload_json FROM shop_events WHERE shop_id = ? AND name = 'bot.command' ORDER BY rowid DESC LIMIT 1")
      .get(SHOP) as { payload_json: string } | null;
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit!.payload_json)).toMatchObject({
      command: "核销",
      args: ["***"],
    });
    sqlite.close();
  });
});
