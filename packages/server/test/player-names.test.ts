import type { Env } from "../src/bindings.js";
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createD1Executor } from "@prism/adapter-d1";
import {
  PLAYER_DISPLAY_NAME_RULE_KEY,
  buildBotV2RuntimeSettingsView,
  createDefaultBotConfigV2,
  defaultName,
  parseIdentityNames,
  resolveIdentityName,
} from "@prism/core";
import { createSqlReadModels, splitD1MigrationStatements } from "@prism/storage-sql";
import { sha256 } from "../src/crypto.js";
import { createD1DatabaseFromSqlite, initializeLocalDatabase } from "../src/local-server.js";
import { getOrCreateShopDependencies } from "../src/middleware/tenant.js";
import { runBotCommand } from "../src/resources/bot-commands.js";
import { capabilities } from "../src/resources/capabilities/catalog.js";
import { extractCommandChatNames, recordCommandChatNames } from "../src/resources/bot-commands.js";
import { chatNames, listShopIdentityNameSources, recordChatNames, resolveShopPlayerDisplayNames } from "../src/resources/player-names.js";
import { listAccountPlatformIdentities } from "../src/resources/platform-identities.js";
import { withPrismAccountIdentities } from "../src/routes/shops/shop-player-identities.js";
import { validateRows } from "../src/routes/shops/data/shop-data-v2-format.js";
import { parseBotFrame } from "../src/durable-objects/shop-hub-bot.js";
import { eventPlayer } from "../src/resources/shop-events.js";

/** The bindings keeping names needs of a Worker's. */
const nameEnv = (DB: unknown) => ({ DB }) as unknown as Env;

const SHOP = "shop";

function fixture() {
  const sqlite = new Database(":memory:");
  initializeLocalDatabase(sqlite);
  sqlite.run("PRAGMA foreign_keys=OFF");
  const player = (id: string, _name: string, identities: Array<[string, string, string?]>) => {
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES (?,?,'active','2026-01-01')", [SHOP, id]);
    identities.forEach(([provider, subject], index) => sqlite.run(
      "INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES (?,?,?,?,?)",
      [SHOP, id, provider, subject, `2026-01-0${index + 1}`],
    ));
  };
  const identityNames = (provider: string, subject: string) => {
    const raw = (sqlite.query("SELECT names_json FROM player_identities WHERE provider = ? AND subject = ?").get(provider, subject) as { names_json: string | null }).names_json;
    return parseIdentityNames(raw);
  };
  const identityName = (provider: string, subject: string) =>
    resolveIdentityName(identityNames(provider, subject), { preferScope: false }) ?? null;
  return { sqlite, db: createD1DatabaseFromSqlite(sqlite), player, identityName, identityNames };
}

describe("what chat platforms call a shop's players", () => {
  it("keeps each platform's name exclusively on its own identity without a static players.display_name column", async () => {
    const { db, player, identityName } = fixture();
    player("imported", "Player 75", [["onebot", "75"]]);
    player("named", "店里叫他阿明", [["onebot", "1"], ["discord", "d1"]]);
    player("idOnly", "onebot:9", [["onebot", "9"]]);
    await recordChatNames(nameEnv(db), SHOP, [
      { provider: "onebot", subject: "75", name: "雾雪" },
      { provider: "onebot", subject: "1", name: "QQ 小明" },
      { provider: "discord", subject: "d1", name: "Ming" },
      { provider: "onebot", subject: "9", name: "九号" },
      // Someone the shop does not know is not kept.
      { provider: "onebot", subject: "404", name: "路人" },
    ]);
    expect(identityName("onebot", "75")).toBe("雾雪");
    expect(identityName("onebot", "1")).toBe("QQ 小明");
    expect(identityName("discord", "d1")).toBe("Ming");
    expect(identityName("onebot", "9")).toBe("九号");
    await recordChatNames(nameEnv(db), SHOP, [{ provider: "onebot", subject: "1", name: "QQ 新名字" }]);
    expect(identityName("onebot", "1")).toBe("QQ 新名字");
    expect(identityName("discord", "d1")).toBe("Ming");
    await recordChatNames(nameEnv(db), SHOP, [{ provider: "onebot", subject: "75", name: "雾雪改名" }]);
    expect(identityName("onebot", "75")).toBe("雾雪改名");
    // Each change is an event of its player's, and a report that changes nothing writes none.
    const renames = () => (db as unknown as { prepare(sql: string): { bind(): { first<T>(): Promise<T> } } })
      .prepare("SELECT COUNT(*) AS n FROM shop_events WHERE name='player.renamed'").bind().first<{ n: number }>();
    const written = (await renames()).n;
    expect(written).toBeGreaterThan(0);
    await recordChatNames(nameEnv(db), SHOP, [{ provider: "onebot", subject: "75", name: "雾雪改名" }]);
    expect((await renames()).n).toBe(written);
  });

  it("gives a bot each identity's name with the player it speaks of", async () => {
    const { db, player } = fixture();
    player("p", "Player 75", [["onebot", "75"], ["discord", "d"]]);
    await recordChatNames(nameEnv(db), SHOP, [{ provider: "onebot", subject: "75", name: "雾雪" }]);
    expect((await eventPlayer(db, SHOP, "p"))!.identities).toEqual([
      { provider: "onebot", subject: "75", name: "雾雪", names: { default: "雾雪" } },
      { provider: "discord", subject: "d" },
    ]);
  });

  it("reads a bot's report of names, keeping only well-formed ones, each identity once", () => {
    expect(chatNames([
      { provider: "OneBot", subject: " 1 ", name: "  一号  " },
      { provider: "onebot", subject: "1", name: "一号改" },
      { provider: "onebot", subject: "", name: "空" },
      { provider: "bad provider", subject: "2", name: "x" },
      { provider: "onebot", subject: "3", name: "   " },
      "nonsense",
    ])).toEqual([{ provider: "onebot", subject: "1", name: "一号改" }]);
    expect(parseBotFrame(JSON.stringify({ type: "names", names: [{ provider: "onebot", subject: "1", name: "一号" }] })))
      .toEqual({ type: "names", names: [{ provider: "onebot", subject: "1", name: "一号" }] });
  });

  it("saves the sender's chat name on /bind and exposes it from staffQueries.listPlayers", async () => {
    const { sqlite, db, player, identityName } = fixture();
    const now = "2026-01-01T00:00:00.000Z";
    const future = "2099-01-01T00:00:00.000Z";
    const code = "23456789";
    sqlite.run("INSERT INTO users(id, role, created_at, updated_at) VALUES ('u1', 'user', ?, ?)", [now, now]);
    player("p1", "Player 1", []);
    sqlite.run("INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES (?, 'u1', 'p1', ?, 'web-account')", [SHOP, now]);
    sqlite.run("INSERT INTO platform_binding_codes(shop_id, id, user_id, code_hash, expires_at, created_at) VALUES (?, 'c1', 'u1', ?, ?, ?)", [
      SHOP,
      await sha256(code),
      future,
      now,
    ]);

    const shop = {
      id: SHOP,
      public_id: SHOP,
      name: "Test Shop",
      latitude: 31.23,
      longitude: 121.47,
      radius_meters: 100,
      cashier_enabled: 0,
      auto_register: 1,
      identity_binding_required: 1,
      checkin_geo: 0,
      checkout_geo: 0,
      machine_geo: 0,
      bot_contact: "",
      time_zone: "Asia/Shanghai",
      hero_url: null,
    };
    const botConfig = createDefaultBotConfigV2("koishi");
    const settings = buildBotV2RuntimeSettingsView(botConfig);

    await runBotCommand({
      env: { DB: db, APP_ORIGIN: "https://prism.test" } as never,
      waitUntil: () => {},
      shop,
      deps: getOrCreateShopDependencies(db, shop),
      bot: {
        id: "bot1",
        publicId: "bot1-pub",
        shopId: SHOP,
        name: "Shop Bot",
        enabled: true,
        adapter: "koishi",
        tokenId: "tok1",
        config: botConfig,
        hasQqOfficialSecret: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      view: {
        bot: { id: "bot1", name: "Shop Bot" },
        settings,
        billingEnabled: true,
        currencyName: "点券",
        staff: [],
        door: null,
        tables: [],
      },
      from: { provider: "onebot", subject: "1015929452", name: "雾雪" },
      channel: "private:1015929452",
      name: "bind",
      args: [code],
    });

    expect(identityName("onebot", "1015929452")).toBe("雾雪");

    const queries = createSqlReadModels({ executor: createD1Executor(db, SHOP), now: () => new Date() });
    const players = await queries.staffQueries.listPlayers({ playerIds: ["p1"] });
    // The account link is the profile's `web-account` identity; the chat identity keeps its name.
    expect(players[0]?.identities?.map((i) => ({ provider: i.provider, subject: i.subject, displayName: i.displayName }))).toEqual([
      { provider: "web-account", subject: "u1", displayName: undefined },
      { provider: "onebot", subject: "1015929452", displayName: "雾雪" },
    ]);
    sqlite.close();
  });

  it("stores flat scoped names (default, group, guild, etc.) in names_json and upgrades legacy backups", async () => {
    const { sqlite, db, player, identityNames } = fixture();
    const now = "2026-01-01T00:00:00.000Z";
    sqlite.run("INSERT INTO users(id, role, created_at, updated_at) VALUES ('u2', 'user', ?, ?)", [now, now]);
    player("p2", "Player 2", [["qqbot", "OPENID_2"]]);
    sqlite.run(
      "INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES (?, 'u2', 'p2', ?, 'web-account')",
      [SHOP, now],
    );

    // Record default name + multiple arbitrary scopes in one flat map.
    const changed1 = await recordChatNames(nameEnv(db), SHOP, [
      { provider: "qqbot", subject: "OPENID_2", names: { default: "全局昵称", "group:GRP_A": "群A名片" } },
      { provider: "qqbot", subject: "OPENID_2", names: { "group:GRP_B": "群B名片", "guild:SRV_1": "服名片" } },
    ]);
    expect(changed1).toBe(1);
    expect(identityNames("qqbot", "OPENID_2")).toEqual({
      default: "全局昵称",
      "group:GRP_A": "群A名片",
      "group:GRP_B": "群B名片",
      "guild:SRV_1": "服名片",
    });

    // Reporting identical scoped names again writes no extra event.
    const changed2 = await recordChatNames(nameEnv(db), SHOP, [
      { provider: "qqbot", subject: "OPENID_2", names: { "group:GRP_A": "群A名片" } },
    ]);
    expect(changed2).toBe(0);

    // eventPlayer, staffQueries.listPlayers, and listAccountPlatformIdentities all surface flat `names` + derived plain-text name.
    const expectedFlat = {
      default: "全局昵称",
      "group:GRP_A": "群A名片",
      "group:GRP_B": "群B名片",
      "guild:SRV_1": "服名片",
    };
    expect((await eventPlayer(db, SHOP, "p2"))?.identities).toEqual([
      {
        provider: "qqbot",
        subject: "OPENID_2",
        name: "全局昵称",
        names: expectedFlat,
      },
    ]);

    const queries = createSqlReadModels({ executor: createD1Executor(db, SHOP), now: () => new Date() });
    const listed = await queries.staffQueries.listPlayers({ playerIds: ["p2"] });
    const qqIdentity = listed[0]?.identities?.find((i) => i.provider === "qqbot");
    expect(qqIdentity).toMatchObject({
      provider: "qqbot",
      subject: "OPENID_2",
      displayName: "全局昵称",
      names: expectedFlat,
    });

    const accountIdentities = await listAccountPlatformIdentities(db, SHOP, "u2");
    expect(accountIdentities).toMatchObject([
      { playerId: "p2", provider: "qqbot", subject: "OPENID_2", displayName: "全局昵称", names: expectedFlat },
    ]);

    // Legacy backup rows with `display_name` seamlessly upgrade into flat `names_json`.
    const legacyRows = [
      { player_id: "p2", provider: "onebot", subject: "999", created_at: now, display_name: "老昵称" },
      { player_id: "p2", provider: "discord", subject: "888", created_at: now, display_name: null },
    ] as Array<Record<string, string | number | null>>;
    expect(validateRows("player_identities", legacyRows)).toEqual([]);
    expect(legacyRows[0]).toEqual({
      player_id: "p2",
      provider: "onebot",
      subject: "999",
      created_at: now,
      names_json: JSON.stringify({ default: "老昵称" }),
    });
    expect(legacyRows[1]).toEqual({
      player_id: "p2",
      provider: "discord",
      subject: "888",
      created_at: now,
      names_json: null,
    });
    sqlite.close();
  });

  it("parses multi-scope chatNames payloads and resolves dynamic defaultName by live reference", async () => {
    // chatNames supports both legacy `name` and flat multi-scope `names` (for Koishi / future bots).
    expect(chatNames([
      { provider: "OneBot", subject: "100", name: "全局昵称", names: { "group:G1": "一群名片" } },
      { provider: "onebot", subject: "100", names: { "group:G2": "二群名片" } },
    ])).toEqual([
      {
        provider: "onebot",
        subject: "100",
        name: "全局昵称",
        names: { "group:G1": "一群名片", "group:G2": "二群名片" },
      },
    ]);

    const { sqlite, db, player } = fixture();
    const now = "2026-01-01T00:00:00.000Z";
    player("p-a", "p-a", [["qqbot", "QQ_A"], ["onebot", "OB_A"]]);
    player("p-b", "p-b", [["qqbot", "QQ_B"]]);
    player("p-c", "Player 99", [["qqbot", "QQ_C"]]);
    await recordChatNames(nameEnv(db), SHOP, [
      { provider: "qqbot", subject: "QQ_A", names: { default: "QQ昵称A", "group:GRP_MAIN": "主群名片A" } },
      { provider: "onebot", subject: "OB_A", names: { default: "OneBot昵称A" } },
      { provider: "qqbot", subject: "QQ_B", names: { default: "QQ昵称B", "group:GRP_OTHER": "副群名片B" } },
    ]);

    // Configure shop `player.display_name_rule`: prefer qqbot main group card -> any platform default nickname -> PRiSM ID.
    const rule = {
      sources: [
        { provider: "qqbot", scope: "group:GRP_MAIN" },
        { provider: "*", scope: "default" },
      ],
    };
    sqlite.run(
      "INSERT INTO app_settings(shop_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
      [SHOP, PLAYER_DISPLAY_NAME_RULE_KEY, JSON.stringify(rule), now],
    );
    // Add a standalone QQ Official Bot and shared chat remark to verify auto-discovery labels.
    sqlite.run(
      "INSERT INTO shop_bots(shop_id, id, public_id, name, enabled, adapter, config_json, secret_json, created_at, updated_at) VALUES (?, 'bot-1', 'bot-1-pub', 'QQ Bot', 1, 'qq_official', ?, '{}', ?, ?)",
      [SHOP, JSON.stringify({ version: 2, entryPricing: { mode: "none", targetId: null }, door: { passwordOnEntry: false, resourceId: null }, connection: { adapter: "qq_official", qqOfficial: { appId: "111" } }, access: { defaultRole: "player", defaultCommandPreset: "all", staffCommands: true, defaultIgnorePrivacy: false, chats: { "qqbot:GRP_MAIN": {} } }, commands: { defaultTemplates: {} }, broadcasts: { idleReminderMinutes: 5, profiles: [] } }), now, now],
    );
    sqlite.run(
      "INSERT INTO app_settings(shop_id, key, value_json, updated_at) VALUES (?, 'bot.chats', ?, ?)",
      [SHOP, JSON.stringify({ chats: [{ channel: "qqbot:GRP_MAIN", name: "一号店大群" }] }), now],
    );

    const sources = await listShopIdentityNameSources(db, SHOP);
    expect(sources).toContainEqual({ provider: "qqbot", scope: "group:GRP_MAIN", label: "一号店大群" });
    expect(sources).toContainEqual({ provider: "qqbot", scope: "default" });
    expect(sources).toContainEqual({ provider: "onebot", scope: "default" });
    expect(sources).toContainEqual({ provider: "*", scope: "default" });
    expect(sources).toContainEqual({ provider: "*", scope: "*" });

    const queries = createSqlReadModels({ executor: createD1Executor(db, SHOP), now: () => new Date() });
    const enriched1 = (await withPrismAccountIdentities(db, SHOP, {
      players: await queries.staffQueries.listPlayers(),
    })) as { players: Array<{ id: string; displayName: string; defaultName?: string }> };

    const byId1 = new Map(enriched1.players.map((p) => [p.id, p]));
    // p-a matches qqbot group:GRP_MAIN card directly.
    expect(byId1.get("p-a")?.defaultName).toBe("主群名片A");
    expect(byId1.get("p-a")?.displayName).toBe("主群名片A");
    // p-b is not in GRP_MAIN -> falls back to qqbot default nickname.
    expect(byId1.get("p-b")?.defaultName).toBe("QQ昵称B");
    // p-c has no identity names and a stand-in stored name -> falls back to PRiSM ID (`p-c`).
    expect(byId1.get("p-c")?.defaultName).toBe("p-c");

    // Live reference: changing the player's group card immediately updates defaultName without rewriting players.display_name!
    await recordChatNames(nameEnv(db), SHOP, [
      { provider: "qqbot", subject: "QQ_A", names: { "group:GRP_MAIN": "主群新名片A" } },
    ]);
    const enriched2 = (await withPrismAccountIdentities(db, SHOP, {
      players: await queries.staffQueries.listPlayers({ playerIds: ["p-a"] }),
    })) as { players: Array<{ id: string; displayName: string; defaultName?: string }> };
    expect(enriched2.players[0]?.defaultName).toBe("主群新名片A");

    // Pure `defaultName` helper: default rule live-references identity nicknames,
    // while a narrower `sources` list drops straight to PRiSM ID when unmatched.
    expect(
      defaultName({
        playerId: "p-b",
        identities: [{ provider: "qqbot", names: { default: "QQ昵称B" } }],
      }),
    ).toBe("QQ昵称B");
    expect(
      defaultName(
        {
          playerId: "p-b",
          identities: [{ provider: "qqbot", names: { default: "QQ昵称B" } }],
        },
        { sources: [{ provider: "qqbot", scope: "group:GRP_MAIN" }] },
      ),
    ).toBe("p-b");
    expect(
      defaultName({ playerId: "p-empty", identities: [] }),
    ).toBe("p-empty");
    sqlite.close();
  });

  it("extracts and persists sender & target nickname/groupCard uniformly from incoming bot commands", async () => {
    const { db, sqlite, player } = fixture();
    player("p-staff", "p-staff", [["onebot", "100"]]);
    player("p-target", "p-target", [["onebot", "200"]]);

    // Protocol frame preserves structured nickname + groupCard on both `from` and `target`.
    const parsed = parseBotFrame(JSON.stringify({
      type: "command",
      id: "cmd-1",
      name: "wallet",
      args: [],
      channel: "onebot:999",
      from: { provider: "onebot", subject: "100", nickname: "店员小王", groupCard: "店长-小王" },
      target: { provider: "onebot", subject: "200", nickname: "玩家小李", groupCard: "音游小李" },
    }));
    expect(parsed?.type).toBe("command");
    if (parsed?.type !== "command") throw new Error("expected command frame");

    await recordCommandChatNames(nameEnv(db), SHOP, parsed.channel, parsed.from, parsed.target);

    const staffRow = sqlite.query("SELECT names_json FROM player_identities WHERE shop_id = ? AND provider = 'onebot' AND subject = '100'").get(SHOP) as { names_json: string };
    const targetRow = sqlite.query("SELECT names_json FROM player_identities WHERE shop_id = ? AND provider = 'onebot' AND subject = '200'").get(SHOP) as { names_json: string };
    expect(JSON.parse(staffRow.names_json)).toEqual({ default: "店员小王", "group:999": "店长-小王" });
    expect(JSON.parse(targetRow.names_json)).toEqual({ default: "玩家小李", "group:999": "音游小李" });

    // Private channels keep `default` nickname only (never attach a group card) and ignore legacy `name === subject`.
    expect(
      extractCommandChatNames(
        "onebot:private:100",
        { provider: "onebot", subject: "100", nickname: "店员小王", groupCard: "不应写入" },
        { provider: "onebot", subject: "200", name: "200" },
      ),
    ).toEqual([
      { provider: "onebot", subject: "100", names: { default: "店员小王" } },
    ]);
    sqlite.close();
  });

  it("migration 20261203074112 losslessly backfills legacy players.display_name before dropping the column", async () => {
    const sqlite = new Database(":memory:");
    sqlite.run("PRAGMA foreign_keys=OFF");
    const migrationsDir = resolve(import.meta.dir, "../../../migrations");
    const allFiles = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort();
    const targetFile = "20261203074112_identity_names_json_and_bot_dedup.sql";
    const targetIdx = allFiles.indexOf(targetFile);
    expect(targetIdx).toBeGreaterThan(0);

    // Apply all migrations prior to 20261203074112.
    for (const file of allFiles.slice(0, targetIdx)) {
      for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrationsDir, file), "utf8"))) {
        sqlite.run(sql);
      }
    }

    const now = "2026-01-01T00:00:00.000Z";
    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('u1','user',?,?)", [now, now]);
    sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Test',0,0,80,'u1')");
    // 1. Cashier profile player -> backfills legacy players.display_name onto synthetic `cashier` identity
    sqlite.run("INSERT INTO players(shop_id,id,display_name,status,created_at) VALUES ('shop','p-cashier','前台顾客','active',?)", [now]);
    sqlite.run("INSERT INTO cashier_profiles(shop_id,player_id,card_kind,card_uid,created_at) VALUES ('shop','p-cashier','felica','0123456789ABCDEF',?)", [now]);
    // 2. Pre-0057 chat + web player (both identities have NULL display_name) -> backfills onto chat identity only
    sqlite.run("INSERT INTO players(shop_id,id,display_name,status,created_at) VALUES ('shop','p-legacy-chat','老群友','active',?)", [now]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at,display_name) VALUES ('shop','p-legacy-chat','web-account','u-chat',?,NULL)", [now]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at,display_name) VALUES ('shop','p-legacy-chat','onebot','12345',?,NULL)", [now]);
    // 3. Player who already had player_identities.display_name -> keeps identity name untouched
    sqlite.run("INSERT INTO players(shop_id,id,display_name,status,created_at) VALUES ('shop','p-modern','旧玩家名','active',?)", [now]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at,display_name) VALUES ('shop','p-modern','web-account','u-mod',?,NULL)", [now]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at,display_name) VALUES ('shop','p-modern','onebot','54321',?,'新群昵称')", [now]);
    // 4. Player whose legacy players.display_name equals their ID -> no fake nickname written
    sqlite.run("INSERT INTO players(shop_id,id,display_name,status,created_at) VALUES ('shop','p-rawid','p-rawid','active',?)", [now]);
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at,display_name) VALUES ('shop','p-rawid','onebot','99999',?,NULL)", [now]);

    // Apply 20261203074112 and any later migrations.
    for (const file of allFiles.slice(targetIdx)) {
      for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrationsDir, file), "utf8"))) {
        sqlite.run(sql);
      }
    }

    const db = createD1DatabaseFromSqlite(sqlite);
    const resolved = await resolveShopPlayerDisplayNames(db, "shop", ["p-cashier", "p-legacy-chat", "p-modern", "p-rawid"]);
    expect(resolved.get("p-cashier")).toBe("前台顾客");
    expect(resolved.get("p-legacy-chat")).toBe("老群友");
    expect(resolved.get("p-modern")).toBe("新群昵称");
    expect(resolved.get("p-rawid")).toBe("p-rawid");

    // Verify p-legacy-chat backfilled onto `onebot` (leaving `web-account` NULL), and p-rawid kept names_json NULL.
    const chatIdRow = sqlite.query("SELECT names_json FROM player_identities WHERE shop_id = 'shop' AND player_id = 'p-legacy-chat' AND provider = 'onebot'").get() as { names_json: string | null };
    const chatWebRow = sqlite.query("SELECT names_json FROM player_identities WHERE shop_id = 'shop' AND player_id = 'p-legacy-chat' AND provider = 'web-account'").get() as { names_json: string | null };
    const rawIdRow = sqlite.query("SELECT names_json FROM player_identities WHERE shop_id = 'shop' AND player_id = 'p-rawid'").get() as { names_json: string | null };
    expect(JSON.parse(chatIdRow.names_json!)).toEqual({ default: "老群友" });
    expect(chatWebRow.names_json).toBeNull();
    expect(rawIdRow.names_json).toBeNull();
    sqlite.close();
  });

  it("parses explicit `isDirect` flags and skips groupCard extraction on direct-message commands", async () => {
    expect(
      parseBotFrame(
        JSON.stringify({
          type: "command",
          id: "dm-1",
          name: "wallet",
          args: [],
          from: { provider: "discord", subject: "u-dm", groupCard: "不应作为群名片", nickname: "私聊昵称" },
          channel: "discord:999888777",
          isDirect: true,
        }),
      ),
    ).toMatchObject({
      type: "command",
      id: "dm-1",
      channel: "discord:999888777",
      isDirect: true,
    });

    const directNames = extractCommandChatNames(
      "discord:999888777",
      { provider: "discord", subject: "u-dm", groupCard: "不应作为群名片", nickname: "私聊昵称" },
      undefined,
      true,
    );
    expect(directNames).toEqual([
      { provider: "discord", subject: "u-dm", names: { default: "私聊昵称" } },
    ]);

    const groupNames = extractCommandChatNames(
      "discord:999888777",
      { provider: "discord", subject: "u-grp", groupCard: "工会群名片", nickname: "全局昵称" },
      undefined,
      false,
    );
    expect(groupNames).toEqual([
      { provider: "discord", subject: "u-grp", names: { default: "全局昵称", "group:999888777": "工会群名片" } },
    ]);

    const { db, player, identityNames, sqlite } = fixture();
    try {
      player("p-dm", "私聊玩家", [["discord", "u-dm"]]);
      await recordCommandChatNames(
        nameEnv(db),
        SHOP,
        "discord:999888777",
        { provider: "discord", subject: "u-dm", groupCard: "误传群名片", nickname: "私聊昵称" },
        undefined,
        undefined,
        true,
      );
      expect(identityNames("discord", "u-dm")).toEqual({ default: "私聊昵称" });
    } finally {
      sqlite.close();
    }
  });
});
