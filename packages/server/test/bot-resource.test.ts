import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { groupsOf } from "./announce-groups.js";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { clearShopDependenciesCache } from "../src/middleware/tenant.js";
import { sha256, sha256Hex } from "../src/crypto.js";
import { mintResourceTicket } from "../src/routes/platform/resource-ticket.js";
import type { Env } from "../src/bindings.js";

const NOW = new Date().toISOString();
const OWNER = "owner-token";

function plan(sqlite: Database, id: string, relations?: { requires?: string[] }) {
  sqlite.run(
    `INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at)
     VALUES ('shop',?,'time.priority',?,1,'active',?,?,?)`,
    [id, id, JSON.stringify({
      id, timeZone: "UTC",
      rules: [{ id: `${id}-rule`, label: "全天", priority: 0, timeRange: { start: "00:00", end: "00:00" },
        pricing: { unitMinutes: 60, unitPrice: 100, roundGraceMinutes: 0, priceCap: 100000 } }],
      ...(relations ? { relations: { requires: relations.requires ?? [], conflicts: [] } } : {}),
    }), NOW, NOW],
  );
}

async function fixture() {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys=OFF");
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);
  sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('owner-user','user',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ('auth','owner-user',?,?)",
    [await sha256(OWNER), new Date(Date.now() + 86_400_000).toISOString()]);
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Arcade',0,0,80,'owner-user')");
  sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role) VALUES ('m1','shop','owner-user','owner')");
  // The owner plays here too and bound their QQ identity, as staff do.
  sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','owner-player','active',?)", [NOW]);
  sqlite.run("INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES ('shop','owner-user','owner-player',?, 'web-account')", [NOW]);
  sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop','owner-player','onebot','10001',?)", [NOW]);
  sqlite.run(`INSERT INTO shop_billing_settings(shop_id,billing_enabled,auto_register,identity_binding_required)
    VALUES ('shop',1,1,0)`);
  // Every resource without a group of its own bills through the default group.
  sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,created_at,updated_at) VALUES ('shop','default','默认资源组',1,'base',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','paid','猫粮',1,'active')");
  plan(sqlite, "base");
  plan(sqlite, "table", { requires: ["base"] });
  sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted,aliases_json,capacity) VALUES ('table','table-pub','shop','A 桌','','[\"a\"]',2)");
  sqlite.run(`INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
    VALUES ('shop','table','table',?,'{}',?,?)`, [JSON.stringify({ pricingConfigIds: ["table"] }), NOW, NOW]);
  sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('door','door-pub','shop','大门','')");
  sqlite.run(`INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
    VALUES ('shop','door','door','{"lockId":7}','{}',?,?)`, [NOW, NOW]);

  const env = { DB: createD1DatabaseFromSqlite(sqlite), SESSION_SECRET: "session-secret", URL_ENCRYPTION_KEY: "unit-test-key" } as unknown as Env;
  const app = createApp();
  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const response = await app.fetch(new Request(`https://prism.test${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    const json = await response.json() as any;
    return { status: response.status, body: json?.data ?? json };
  };
  const bot = (token: string) => ({
    get: (path: string) => call("GET", `/api/v1/shops/shop-code/integration/${path}`, token),
    post: (path: string, body: unknown) => call("POST", `/api/v1/shops/shop-code/integration/${path}`, token, body),
  });
  const createBot = async (settings: Record<string, unknown> = {}) => {
    const created = await call("POST", "/api/v1/merchant/machines", OWNER, { shopId: "shop", name: "店铺 Bot", bot: settings });
    return { id: created.body.machine.id as string, token: created.body.botToken as string, machine: created.body.machine };
  };
  return { sqlite, env, call, bot, createBot };
}

describe("a bot is a resource", () => {
  beforeEach(() => clearShopDependenciesCache());
  afterEach(() => clearShopDependenciesCache());

  it("validates and persists per-bot replies, and can restore defaults", async () => {
    const { bot, createBot, call } = await fixture();
    const templates = { "wallet.success": "可用：{balance} {currency}", "billing.success": "谢谢惠顾\n{receipt}" };
    const first = await createBot({ replyTemplates: templates });
    const other = await createBot();
    expect((await bot(first.token).get("bot")).body.settings.replyTemplates).toEqual(templates);
    expect((await bot(other.token).get("bot")).body.settings.replyTemplates).toEqual({});
    for (const replyTemplates of [
      { "wallet.success": "{balnce}" }, { "billing.success": "已结账" },
      // What the bot announces is said in each group's words, not here.
      { "unknown.success": "hello" }, { "announce.card.consumed.message": "{player} 正在 {device} 刷卡" }, { "bind.success": "<at id='all'/>" },
    ]) {
      const result = await call("PATCH", `/api/v1/merchant/machines/${first.id}`, OWNER, { bot: { replyTemplates } });
      expect(result.status).toBe(422);
    }
    expect((await bot(first.token).get("bot")).body.settings.replyTemplates).toEqual(templates);
    await call("PATCH", `/api/v1/merchant/machines/${first.id}`, OWNER, { bot: { playerCommands: "readonly" } });
    expect((await bot(first.token).get("bot")).body.settings.replyTemplates).toEqual(templates);
    await call("PATCH", `/api/v1/merchant/machines/${first.id}`, OWNER, { bot: { replyTemplates: {} } });
    expect((await bot(first.token).get("bot")).body.settings.replyTemplates).toEqual({});
  });

  it("announces by groups, each a whole table in its own words, and refuses what nobody knows", async () => {
    const { bot, createBot, call } = await fixture();
    const created = await createBot();
    // A bot with no groups announces nothing.
    expect((await bot(created.token).get("bot")).body.settings.announceGroups).toEqual([]);
    // A group and a person are the same kind of destination; the idle warning is an event like any other.
    const groups = groupsOf([
      { events: ["checkout.settled"], sources: ["page"], to: ["onebot:9"], templates: { "announce.checkout.settled.message": "{player} 结账了" } },
      { events: ["card.consumed", "idle.reminder"], sources: [], to: ["onebot:42", "onebot:private:10001"] },
    ]);
    expect((await call("PATCH", `/api/v1/merchant/machines/${created.id}`, OWNER, { bot: { announceGroups: groups } })).status).toBe(200);
    expect((await bot(created.token).get("bot")).body.settings.announceGroups).toEqual(groups);
    // Other settings leave the groups alone.
    await call("PATCH", `/api/v1/merchant/machines/${created.id}`, OWNER, { bot: { playerCommands: "readonly" } });
    expect((await bot(created.token).get("bot")).body.settings.announceGroups).toEqual(groups);
    for (const announceGroups of [
      groupsOf([{ events: ["card.consumed"], sources: ["phone"] }]),
      groupsOf([{ events: ["nope"], to: ["onebot:1"] }]),
      groupsOf([{ events: ["card.consumed"], templates: { "announce.card.consumed.message": "{unknown}" } }]),
      groupsOf([{ events: ["card.consumed"], templates: { "wallet.success": "{balance}" } }]),
    ]) {
      expect((await call("PATCH", `/api/v1/merchant/machines/${created.id}`, OWNER, { bot: { announceGroups } })).status).toBe(422);
    }
    // What a bot had before groups is no setting any more.
    for (const old of [{ announceChannelIds: ["onebot:1"] }, { announceEvents: ["card"] }, { announceCards: true }, { announceRules: [] }, { receiptsToStaff: true }]) {
      expect((await call("PATCH", `/api/v1/merchant/machines/${created.id}`, OWNER, { bot: old })).status).toBe(422);
    }
    expect((await bot(created.token).get("bot")).body.settings.announceGroups).toEqual(groups);
    expect((await bot(created.token).get("bot")).body.settings).not.toHaveProperty("announceChannelIds");
    expect((await bot(created.token).get("bot")).body.settings).not.toHaveProperty("receiptsToStaff");
  });

  it("issues its token once and tells it its settings and what the shop knows", async () => {
    const { bot, createBot, call } = await fixture();
    const created = await createBot({ playerCommands: "readonly", idleReminderMinutes: 10 });
    expect(created.token).toMatch(/^prism_integration_/);
    expect(created.machine.bot).toMatchObject({ playerCommands: "readonly" });
    expect(created.machine.bot).not.toHaveProperty("tokenId");
    const listed = await call("GET", "/api/v1/merchant/machines?shopId=shop", OWNER);
    expect(JSON.stringify(listed.body)).not.toContain(created.token);

    const config = await bot(created.token).get("bot");
    expect(config.status).toBe(200);
    expect(config.body).toMatchObject({
      bot: { id: created.id, name: "店铺 Bot" },
      settings: { playerCommands: "readonly", idleReminderMinutes: 10, announceGroups: groupsOf([]), staffCommands: true },
      currencyName: "猫粮",
      staff: [{ provider: "onebot", subject: "10001" }],
      // The only door, found without being chosen.
      door: { id: "door", name: "大门" },
      tables: [{ id: "table", name: "A 桌", aliases: ["a"], capacity: 2 }],
    });
  });

  it("persists replyGroups filtering, per-group ignorePrivacyMode flags, and rejects invalid reply group templates", async () => {
    const { bot, createBot, call } = await fixture();
    const created = await createBot();
    const replyGroups = [
      {
        id: "staff-room",
        name: "店员群",
        to: ["onebot:100", "onebot:private:10001"],
        ignorePrivacyMode: true,
        templates: { "wallet.success": "余额 {balance} {currency}" },
      },
    ];
    const announceGroups = [
      {
        id: "broadcast-1",
        name: "播报组 1",
        to: ["onebot:42"],
        ignorePrivacyMode: true,
        events: { "card.consumed": { on: true, sources: [] } },
        templates: {},
      },
    ];
    expect(
      (await call("PATCH", `/api/v1/merchant/machines/${created.id}`, OWNER, { bot: { replyGroups, announceGroups } })).status,
    ).toBe(200);
    const fetched = await bot(created.token).get("bot");
    expect(fetched.body.settings.replyGroups).toEqual(replyGroups);
    expect(fetched.body.settings.announceGroups).toEqual(announceGroups);

    const invalidReplyGroup = await call("PATCH", `/api/v1/merchant/machines/${created.id}`, OWNER, {
      bot: {
        replyGroups: [
          {
            id: "bad-room",
            name: "错误组",
            to: ["onebot:200"],
            ignorePrivacyMode: false,
            templates: { "wallet.success": "{unknownVar}" },
          },
        ],
      },
    });
    expect(invalidReplyGroup.status).toBe(422);
  });

  it("refreshes connected bots when a bound account becomes a shop owner or leaves", async () => {
    const { sqlite, env, bot, createBot } = await fixture();
    const client = bot((await createBot()).token);
    sqlite.run("INSERT INTO users(id,role) VALUES ('new-owner','user')");
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','new-player','active',?)", [NOW]);
    sqlite.run("INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES ('shop','new-owner','new-player',?, 'web-account')", [NOW]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop','new-player','onebot','20002',?)", [NOW]);
    const staff = async () => (await client.get("bot")).body.staff;
    expect(await staff()).not.toContainEqual({ provider: "onebot", subject: "20002" });
    let refreshes = 0;
    env.SHOP_HUB = { getByName: (id: string) => {
      expect(id).toBe("shop");
      return { botsChanged: async () => { refreshes++; } };
    } } as unknown as Env["SHOP_HUB"];
    const pending: Promise<unknown>[] = [];
    const app = createApp();
    const change = async (method: string, path: string, body?: unknown) => {
      const response = await app.fetch(new Request(`https://prism.test/api/v1/merchant/${path}`, {
        method, headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }), env, { waitUntil: (task) => { pending.push(task); }, passThroughOnException() {}, props: {} });
      await Promise.all(pending.splice(0));
      return response;
    };
    expect((await change("POST", "shop-members", { shopId: "shop", user: "new-owner", role: "owner" })).status).toBe(200);
    expect(refreshes).toBe(1);
    expect(await staff()).toContainEqual({ provider: "onebot", subject: "20002" });
    const member = sqlite.query("SELECT id FROM shop_members WHERE shop_id='shop' AND user_id='new-owner'").get() as { id: string };
    expect((await change("DELETE", `shop-members/${member.id}`)).status).toBe(200);
    expect(refreshes).toBe(2);
    expect(await staff()).not.toContainEqual({ provider: "onebot", subject: "20002" });
    expect((await change("DELETE", "shop-members/m1")).status).toBe(409);
    expect(refreshes).toBe(2);
  });

  it("reports the current credential's first use for the setup guide, and resets it on rotation or revocation", async () => {
    const { sqlite, bot, call, createBot } = await fixture();
    const created = await createBot();
    expect(created.machine).toMatchObject({ hasBotToken: true, botLastUsedAt: null });
    const listed = async () => (await call("GET", "/api/v1/merchant/machines?shopId=shop", OWNER)).body.machines
      .find((machine: { id: string }) => machine.id === created.id);
    expect((await bot(created.token).get("bot")).status).toBe(200);
    const firstUse = (await listed()).botLastUsedAt;
    expect(Number.isFinite(Date.parse(firstUse))).toBe(true);
    expect((await bot(created.token).get("bot")).status).toBe(200);
    expect((await listed()).botLastUsedAt).toBe(firstUse);
    const rotated = await call("PATCH", `/api/v1/merchant/machines/${created.id}`, OWNER, { rotateBotToken: true });
    expect(rotated.body.machine).toMatchObject({ hasBotToken: true, botLastUsedAt: null });
    expect((await bot(created.token).get("bot")).status).toBe(403);
    expect((await listed()).botLastUsedAt).toBeNull();
    await bot(rotated.body.botToken).get("bot");
    sqlite.run("UPDATE api_tokens SET status='revoked' WHERE shop_id='shop' AND status='active'");
    expect(await listed()).toMatchObject({ hasBotToken: false, botLastUsedAt: null });
  });

  it("reports each bot's live connection independently, and keeps unavailable status unknown", async () => {
    const { env, call, createBot } = await fixture();
    const first = await createBot();
    const second = await createBot();
    let online = [first.id];
    env.SHOP_HUB = { getByName: (id: string) => {
      expect(id).toBe("shop");
      return { connectedBots: async () => online };
    } } as unknown as Env["SHOP_HUB"];
    const list = async () => (await call("GET", "/api/v1/merchant/machines?shopId=shop", OWNER)).body.machines as { id: string; botOnline: boolean | null }[];
    let machines = await list();
    expect(machines.find((m) => m.id === first.id)?.botOnline).toBe(true);
    expect(machines.find((m) => m.id === second.id)?.botOnline).toBe(false);
    online = [];
    expect((await list()).find((m) => m.id === first.id)?.botOnline).toBe(false);
    delete env.SHOP_HUB;
    machines = await list();
    expect(machines.filter((m) => [first.id, second.id].includes(m.id)).every((m) => m.botOnline === null)).toBe(true);
  });

  it("revokes the token when the bot is removed or its token rotated", async () => {
    const { bot, createBot, call } = await fixture();
    const created = await createBot();
    const rotated = await call("PATCH", `/api/v1/merchant/machines/${created.id}`, OWNER, { rotateBotToken: true });
    expect(rotated.body.botToken).toMatch(/^prism_integration_/);
    expect((await bot(created.token).get("bot")).status).toBe(403);
    expect((await bot(rotated.body.botToken).get("bot")).status).toBe(200);

    await call("PATCH", `/api/v1/merchant/machines/${created.id}`, OWNER, { bot: null });
    expect((await bot(rotated.body.botToken).get("bot")).status).toBe(403);
  });

  it("is not something players scan", async () => {
    const { env, call, createBot } = await fixture();
    const created = await createBot();
    const { ticket } = await mintResourceTicket(env.SESSION_SECRET, "shop-code", created.machine.publicId);
    const scanned = await call("GET", `/api/v1/devices/session/bootstrap?ticket=${encodeURIComponent(ticket)}`, OWNER);
    expect(scanned.status).toBe(404);
  });
});

describe("the bot seats players through the platform", () => {
  beforeEach(() => clearShopDependenciesCache());
  afterEach(() => clearShopDependenciesCache());

  it("seats and unseats by table name or alias, opening the table when it fills", async () => {
    const { bot, createBot } = await fixture();
    const client = bot((await createBot()).token);
    const p1 = { identity: { provider: "onebot", subject: "1" }, autoRegister: true, displayName: "一号" };
    const p2 = { identity: { provider: "onebot", subject: "2" }, autoRegister: true, displayName: "二号" };

    // Waiting at a table that is not full yet, a player can still leave.
    expect((await client.post("players/by-identity/table", { ...p1, table: "a", action: "join" })).status).toBe(200);
    expect((await client.post("players/by-identity/table", { ...p1, table: "a", action: "leave" })).status).toBe(200);
    expect((await client.post("players/by-identity/table", { ...p1, table: "a", action: "join" })).status).toBe(200);
    const joined = await client.post("players/by-identity/table", { ...p2, table: "A 桌", action: "join" });
    expect(joined.body.table.seats.map((seat: { name: string; playing: boolean }) => [seat.name, seat.playing]))
      .toEqual([["一号", true], ["二号", true]]);

    const sessions = (await client.get("sessions/active")).body.sessions as { playerDisplayName: string; pricingConfigId: string; planName: string }[];
    expect(sessions.filter((s) => s.playerDisplayName === "一号").map((s) => s.planName).sort()).toEqual(["base", "table"]);

    await client.post("players/by-identity/table", { ...p1, table: "a", action: "leave" });
    const tables = (await client.get("tables")).body.tables;
    expect(tables).toEqual([{ id: "table", name: "A 桌", aliases: ["a"], capacity: 2, seats: [{ playerId: expect.any(String), name: "二号", playing: true }] }]);
    expect((await client.post("players/by-identity/table", { ...p1, table: "nope", action: "join" })).status).toBe(404);
    const notSeated = await client.post("players/by-identity/table", { ...p1, table: "a", action: "leave" });
    expect(notSeated.status).toBe(409);
    expect(notSeated.body.error.code).toBe("TABLE_NOT_SEATED");
  });

  it("says whether a player was already in that plan, and which plan it is", async () => {
    const { bot, createBot } = await fixture();
    const client = bot((await createBot()).token);
    const player = { identity: { provider: "onebot", subject: "1" }, autoRegister: true, entry: true };
    expect((await client.post("players/by-identity/session/start", player)).body).toMatchObject({ created: true, planName: "base" });
    expect((await client.post("players/by-identity/session/start", player)).body).toMatchObject({ created: false, planName: "base" });
  });

  it("rejects obsolete named-plan starts without changing billing", async () => {
    const { bot, createBot } = await fixture();
    const client = bot((await createBot()).token);
    const player = { identity: { provider: "onebot", subject: "1" }, autoRegister: true };
    await client.post("players/by-identity/session/start", player);
    const table = await client.post("players/by-identity/session/start", { ...player, pricingConfigIds: ["table"], label: "A 桌" });
    expect(table.status).toBe(400);
    expect(table.body.error.code).toBe("VALIDATION_FAILED");
    expect((await client.get("sessions/active")).body.sessions.map((s: any) => s.planName)).toEqual(["base"]);
  });

  it("exports and imports bot config without credentials while preserving target bot token", async () => {
    const { bot, createBot, call } = await fixture();
    const replyGroups = [
      {
        id: "staff-room",
        name: "店员群",
        to: ["onebot:100"],
        ignorePrivacyMode: true,
        templates: { "wallet.success": "余额 {balance} {currency}" },
      },
    ];
    const announceGroups = [
      {
        id: "grp-1",
        name: "播报群",
        to: ["onebot:42"],
        ignorePrivacyMode: false,
        events: { "card.consumed": { on: true, sources: ["relay"] } },
        templates: { "announce.card.consumed.message": "{player} 刷卡了" },
        schedules: [
          { id: "s1", enabled: true, time: "09:30", text: "开店提醒", weekdays: [1, 2, 3, 4, 5] },
        ],
      },
    ];
    const source = await createBot({
      playerCommands: "readonly",
      readOnlyNotice: "请扫码使用",
      staffCommands: false,
      powerOffStaffOnly: true,
      doorResourceId: "door",
      doorPasswordOnEntry: true,
      idleReminderMinutes: 20,
      replyTemplates: { "wallet.success": "可用：{balance} {currency}" },
      replyGroups,
      announceGroups,
    });
    const target = await createBot();

    const exported = await call("GET", `/api/v1/merchant/machines/${source.id}/bot-config/export`, OWNER);
    expect(exported.status).toBe(200);
    expect(exported.body.format).toBe("prism-bot-config");
    expect(exported.body.version).toBe(1);
    const exportedJson = JSON.stringify(exported.body);
    expect(exportedJson).not.toContain("tokenId");
    expect(exportedJson).not.toContain(source.token);

    // Importing into target (even with injected credential fields) preserves target's token and applies settings.
    const imported = await call("POST", `/api/v1/merchant/machines/${target.id}/bot-config/import`, OWNER, {
      ...exported.body,
      botToken: "prism_integration_fake",
      settings: { ...exported.body.settings, tokenId: "hijack-token-id" },
    });
    expect(imported.status).toBe(200);
    expect(imported.body.warnings.map((w: any) => w.code)).toEqual(["credentials_ignored"]);

    // Target's original credential still works and sees all imported settings.
    const targetConfig = await bot(target.token).get("bot");
    expect(targetConfig.status).toBe(200);
    expect(targetConfig.body.settings).toMatchObject({
      playerCommands: "readonly",
      readOnlyNotice: "请扫码使用",
      staffCommands: false,
      powerOffStaffOnly: true,
      doorPasswordOnEntry: true,
      idleReminderMinutes: 20,
      replyTemplates: { "wallet.success": "可用：{balance} {currency}" },
      replyGroups,
      announceGroups,
    });
    expect(targetConfig.body.door).toEqual({ id: "door", name: "大门" });

    // Cross-shop missing doorResourceId is reset to null with warning instead of failing.
    const crossShop = await call("POST", `/api/v1/merchant/machines/${target.id}/bot-config/import`, OWNER, {
      ...exported.body,
      settings: { ...exported.body.settings, doorResourceId: "missing-door-id" },
    });
    expect(crossShop.status).toBe(200);
    expect(crossShop.body.machine.bot.doorResourceId).toBeNull();
    expect(crossShop.body.warnings.map((w: any) => w.code)).toEqual(["door_not_found"]);

    // Invalid payload is rejected with 422, and non-bot resource returns 404.
    const bad = await call("POST", `/api/v1/merchant/machines/${target.id}/bot-config/import`, OWNER, { format: "bad" });
    expect(bad.status).toBe(422);
    const nonBot = await call("GET", "/api/v1/merchant/machines/door/bot-config/export", OWNER);
    expect(nonBot.status).toBe(404);
  });

  it("preserves QQ Official Bot credentials on import, skips when unconfigured, and rejects oversized payloads", async () => {
    const { sqlite, call, createBot } = await fixture();
    const qqSourceRes = await call("POST", "/api/v1/merchant/machines", OWNER, {
      shopId: "shop",
      name: "QQ Bot 源",
      bot: {
        qqOfficial: {
          appId: "102030405",
          sandbox: true,
          richMessages: false,
          welcomeEnabled: false,
          nameDisplayMode: "nickname",
          quickActions: ["wallet"],
          broadcastQuickActions: false,
          knownGroups: [{ groupOpenId: "grp-open-1", name: "玩家群", showAdminCommands: true }],
        },
      },
      qqOfficialSecret: "source-qq-secret",
    });
    expect(qqSourceRes.status).toBe(201);
    const qqSourceId = qqSourceRes.body.machine.id as string;

    const qqTargetRes = await call("POST", "/api/v1/merchant/machines", OWNER, {
      shopId: "shop",
      name: "QQ Bot 目标",
      bot: {
        qqOfficial: {
          appId: "908070605",
          sandbox: false,
          richMessages: true,
          welcomeEnabled: true,
          nameDisplayMode: "group_card",
          broadcastQuickActions: true,
          knownGroups: [],
        },
      },
      qqOfficialSecret: "target-qq-secret",
    });
    expect(qqTargetRes.status).toBe(201);
    const qqTargetId = qqTargetRes.body.machine.id as string;
    const beforeSecretRow = sqlite.query(
      "SELECT secret_json FROM device_capabilities WHERE shop_id='shop' AND device_id=? AND capability='bot'",
    ).get(qqTargetId) as { secret_json: string };

    const exported = await call("GET", `/api/v1/merchant/machines/${qqSourceId}/bot-config/export`, OWNER);
    expect(exported.status).toBe(200);
    const exportedJson = JSON.stringify(exported.body);
    expect(exportedJson).not.toContain("102030405");
    expect(exportedJson).not.toContain("source-qq-secret");
    expect(exportedJson).not.toContain("appId");
    expect(exportedJson).not.toContain("appSecret");

    // Importing into a configured QQ Official Bot preserves its appId and encrypted qqOfficialSecret.
    const importedQq = await call("POST", `/api/v1/merchant/machines/${qqTargetId}/bot-config/import`, OWNER, {
      ...exported.body,
      settings: {
        ...exported.body.settings,
        qqOfficial: {
          ...exported.body.settings.qqOfficial,
          appId: "hijack-app-id",
          appSecret: "hijack-secret",
        },
      },
    });
    expect(importedQq.status).toBe(200);
    expect(importedQq.body.warnings.map((w: any) => w.code)).toEqual(["credentials_ignored"]);
    expect(importedQq.body.machine.hasQqOfficialSecret).toBe(true);
    expect(importedQq.body.machine.bot.qqOfficial).toMatchObject({
      appId: "908070605",
      sandbox: true,
      richMessages: false,
      welcomeEnabled: false,
      nameDisplayMode: "nickname",
      quickActions: ["wallet"],
      broadcastQuickActions: false,
    });
    expect(importedQq.body.machine.bot.qqOfficial.knownGroups).toMatchObject([
      { groupOpenId: "grp-open-1", name: "玩家群", showAdminCommands: true },
    ]);
    const afterSecretRow = sqlite.query(
      "SELECT secret_json FROM device_capabilities WHERE shop_id='shop' AND device_id=? AND capability='bot'",
    ).get(qqTargetId) as { secret_json: string };
    expect(afterSecretRow.secret_json).toBe(beforeSecretRow.secret_json);

    // Importing QQ Official settings into a Bot without QQ Official AppID skips them with a warning.
    const plainTarget = await createBot();
    const skipped = await call("POST", `/api/v1/merchant/machines/${plainTarget.id}/bot-config/import`, OWNER, exported.body);
    expect(skipped.status).toBe(200);
    expect(skipped.body.warnings.map((w: any) => w.code)).toEqual(["qq_official_skipped"]);
    expect(skipped.body.machine.bot.qqOfficial ?? null).toBeNull();

    // Oversized payloads (> 2 MiB) are rejected with 413.
    const oversized = await call("POST", `/api/v1/merchant/machines/${plainTarget.id}/bot-config/import`, OWNER, {
      ...exported.body,
      padding: "x".repeat(2 * 1024 * 1024 + 64),
    });
    expect(oversized.status).toBe(413);
    expect(oversized.body.error.code).toBe("BOT_CONFIG_IMPORT_TOO_LARGE");
  });
});
