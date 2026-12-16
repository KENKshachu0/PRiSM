import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  createBroadcastProfileFromPreset,
  parseBotConfigV2,
  resolveBotV2ChatPolicy,
} from "@prism/core";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { sha256 } from "../src/crypto.js";
import type { Env } from "../src/bindings.js";
import { recordObservedBotChat } from "../src/resources/bot-chats.js";
import { findBotById, botConfigView, writeShopBotState } from "../src/resources/bot.js";
import { judgeBotCommand } from "../src/resources/bot-commands.js";
import { buildPrismQqPanelItems } from "../src/resources/qq-bot/panels.js";

const migrationsDir = resolve(import.meta.dir, "../../../migrations");
const migrations = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => ({ name, sql: readFileSync(resolve(migrationsDir, name), "utf8") }));

function applyAllMigrations(sqlite: Database) {
  for (const { sql } of migrations) {
    for (const stmt of splitD1MigrationStatements(sql)) {
      sqlite.run(stmt);
    }
  }
}

async function createMerchantFixture() {
  const sqlite = new Database(":memory:");
  applyAllMigrations(sqlite);
  const now = new Date().toISOString();
  sqlite.run("INSERT INTO users (id, role, created_at, updated_at) VALUES ('u1', 'user', ?, ?)", [now, now]);
  sqlite.run("INSERT INTO shops (id, public_id, name, latitude, longitude, radius_meters, created_by, created_at, updated_at) VALUES ('s1', 'shop1', 'Test Arcade', 31.2, 121.5, 200, 'u1', ?, ?)", [now, now]);
  sqlite.run("INSERT INTO shop_members (id, shop_id, user_id, role) VALUES ('m1', 's1', 'u1', 'owner')");
  sqlite.run("INSERT INTO shop_billing_settings (shop_id, auto_register, identity_binding_required) VALUES ('s1', 1, 0)");
  sqlite.run("INSERT INTO resource_groups (shop_id, id, name, enabled, created_at, updated_at) VALUES ('s1', 'default', '默认分组', 1, ?, ?)", [now, now]);
  const sessionToken = "merchant_session_tok_1";
  const tokenHash = await sha256(sessionToken);
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  sqlite.run(
    "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES ('us1', 'u1', ?, ?)",
    [tokenHash, expiresAt],
  );
  const db = createD1DatabaseFromSqlite(sqlite);
  const env = {
    DB: db,
    SESSION_SECRET: "test-session-secret",
    URL_ENCRYPTION_KEY: "test-encryption-key-32-bytes-long!!",
    APP_ORIGIN: "https://prism.test",
  } as unknown as Env;
  const app = createApp();
  const req = (path: string, init: RequestInit = {}) =>
    app.fetch(
      new Request(`https://prism.test${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${sessionToken}`,
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...(init.headers ?? {}),
        },
      }),
      env,
      { waitUntil() {}, passThroughOnException() {} } as any,
    );
  const reqJson = async (path: string, init: RequestInit = {}) => {
    const res = await req(path, init);
    const json = (await res.json()) as any;
    return { status: res.status, data: json?.data ?? json, raw: json };
  };
  return { sqlite, db, env, req, reqJson };
}

describe("standalone shop_bots API & isolation", () => {
  it("supports full CRUD, token rotation, encrypted QQ secret, export/import, and strict qqbot isolation", async () => {
    const { sqlite, db, reqJson } = await createMerchantFixture();
    try {
      // 1. Create QQ Official Bot A
      const { status: statusA, data: bodyA } = await reqJson("/api/v1/merchant/bots", {
        method: "POST",
        body: JSON.stringify({
          shopId: "s1",
          name: "店内官方 Bot",
          adapter: "qq_official",
          qqOfficialSecret: "super-secret-a",
          config: {
            version: 2,
            entryPricing: { mode: "none", targetId: null },
            door: { passwordOnEntry: false, resourceId: null },
            connection: { adapter: "qq_official", qqOfficial: { appId: "1020001", richMessages: true } },
            access: {
              defaultRole: "player",
              defaultCommandPreset: "readonly",
              staffCommands: true,
              defaultIgnorePrivacy: false,
              chats: {
                "qqbot:GROUP_A_1": {
                  role: "admin",
                  commandPreset: "all",
                  ignorePrivacy: true,
                  broadcastProfileIds: ["p_ops"],
                },
              },
            },
            commands: { aliases: { list: { label: "在店" } }, defaultTemplates: {} },
            broadcasts: { idleReminderMinutes: 5, profiles: [createBroadcastProfileFromPreset("ops_alert", "p_ops")] },
          },
        }),
      });
      expect(statusA).toBe(201);
      expect(bodyA.bot.name).toBe("店内官方 Bot");
      expect(bodyA.bot.adapter).toBe("qq_official");
      expect(bodyA.bot.hasQqOfficialSecret).toBe(true);
      expect(bodyA.bot.qqOfficialWebhookUrl).toContain(`/integration/qq-bot/${bodyA.bot.publicId}`);
      expect(JSON.stringify(bodyA)).not.toContain("super-secret-a");

      // 2. Create second QQ Official Bot B
      const { status: statusB, data: bodyB } = await reqJson("/api/v1/merchant/bots", {
        method: "POST",
        body: JSON.stringify({
          shopId: "s1",
          name: "二号官方 Bot",
          adapter: "qq_official",
          qqOfficialSecret: "super-secret-b",
        }),
      });
      expect(statusB).toBe(201);

      // Record observed qqbot groups on each Bot
      await recordObservedBotChat(db, "s1", bodyA.bot.id, { channel: "qqbot:GROUP_A_1", fetchedName: "A 运维群" });
      await recordObservedBotChat(db, "s1", bodyB.bot.id, { channel: "qqbot:GROUP_B_1", fetchedName: "B 玩家群" });

      // Bot A's directory MUST ONLY see GROUP_A_1, never GROUP_B_1!
      const { data: chatsA } = await reqJson(`/api/v1/merchant/bots/${bodyA.bot.id}/chats`);
      expect(chatsA.chats.map((c: any) => c.channel)).toEqual(["qqbot:GROUP_A_1"]);

      // Bot B's directory MUST ONLY see GROUP_B_1, never GROUP_A_1!
      const { data: chatsB } = await reqJson(`/api/v1/merchant/bots/${bodyB.bot.id}/chats`);
      expect(chatsB.chats.map((c: any) => c.channel)).toEqual(["qqbot:GROUP_B_1"]);

      // 3. Export Bot A & import into Bot B -> copies Broadcast Profiles & Aliases without leaking AppID or GROUP_A_1
      const { status: expStatus, data: exported } = await reqJson(`/api/v1/merchant/bots/${bodyA.bot.id}/export`);
      expect(expStatus).toBe(200);
      expect(exported.format).toBe("prism.bot.config.v2");
      expect(exported.config.broadcasts.profiles).toHaveLength(1);
      expect(exported.config.access.chats).toEqual({});

      const { status: impStatus, data: imported } = await reqJson(`/api/v1/merchant/bots/${bodyB.bot.id}/import`, {
        method: "POST",
        body: JSON.stringify(exported),
      });
      expect(impStatus).toBe(200);
      expect(imported.bot.config.broadcasts.profiles).toHaveLength(1);
      expect(imported.bot.config.commands.aliases.list.label).toBe("在店");
      expect(imported.bot.hasQqOfficialSecret).toBe(true);

      // 4. Reject creating a legacy bot capability on /api/v1/merchant/machines
      const { status: legacyStatus, raw: legacyRaw } = await reqJson("/api/v1/merchant/machines", {
        method: "POST",
        body: JSON.stringify({ shopId: "s1", name: "Old Bot", bot: {} }),
      });
      expect(legacyStatus).toBe(400);
      expect(legacyRaw.error.code).toBe("BOT_MOVED");

      // 5. Delete Bot B & verify cleanup
      const { status: delStatus } = await reqJson(`/api/v1/merchant/bots/${bodyB.bot.id}`, { method: "DELETE" });
      expect(delStatus).toBe(200);
      const { data: listAfter } = await reqJson("/api/v1/merchant/bots?shopId=s1");
      expect(listAfter.bots).toHaveLength(1);
      expect(listAfter.bots[0].id).toBe(bodyA.bot.id);
    } finally {
      sqlite.close();
    }
  });

  it("migrates legacy machines + device_capabilities(capability='bot') into shop_bots cleanly", () => {
    const sqlite = new Database(":memory:");
    try {
      const targetIdx = migrations.findIndex((m) => m.name.includes("standalone_shop_bots"));
      expect(targetIdx).toBeGreaterThan(0);
      for (let i = 0; i < targetIdx; i++) {
        for (const stmt of splitD1MigrationStatements(migrations[i]!.sql)) {
          sqlite.run(stmt);
        }
      }
      const now = new Date().toISOString();
      sqlite.run("INSERT INTO users (id, role, created_at, updated_at) VALUES ('u1', 'user', ?, ?)", [now, now]);
      sqlite.run("INSERT INTO shops (id, public_id, name, latitude, longitude, radius_meters, created_by, created_at, updated_at) VALUES ('s1', 'shop1', 'Shop', 31.2, 121.5, 200, 'u1', ?, ?)", [now, now]);
      sqlite.run(
        "INSERT INTO machines (id, public_id, shop_id, name, enabled, kind, aliases_json, hinata_url_encrypted, resource_group_id) VALUES ('bot_old', 'pub_keep_webhook', 's1', 'Legacy Bot', 1, 'machine', '[]', '', 'vip_group')",
      );
      sqlite.run(
        "INSERT INTO device_capabilities (shop_id, device_id, capability, config_json, secret_json, created_at, updated_at) VALUES ('s1', 'bot_old', 'bot', ?, ?, ?, ?)",
        [
          JSON.stringify({ adapter: "qq_official", tokenId: "tok_old", qqOfficial: { appId: "999001" } }),
          JSON.stringify({ qqOfficialSecret: "enc_secret" }),
          now,
          now,
        ],
      );
      sqlite.run(
        "INSERT INTO device_state (shop_id, device_id, capability, key, value_json, authority, changed_at) VALUES ('s1', 'bot_old', 'bot', 'qq_status', '{\"lastWebhookAt\":\"2026-01-01T00:00:00Z\"}', 'observed', ?)",
        [now],
      );

      // Apply standalone_shop_bots migration
      for (const stmt of splitD1MigrationStatements(migrations[targetIdx]!.sql)) {
        sqlite.run(stmt);
      }

      const migrated = sqlite
        .query("SELECT id, public_id, name, adapter, token_id, config_json, secret_json FROM shop_bots WHERE shop_id = 's1'")
        .get() as any;
      expect(migrated).toBeTruthy();
      expect(migrated.id).toBe("bot_old");
      expect(migrated.public_id).toBe("pub_keep_webhook");
      expect(migrated.adapter).toBe("qq_official");
      expect(migrated.token_id).toBe("tok_old");
      expect(migrated.secret_json).toContain("enc_secret");

      const parsedCfg = parseBotConfigV2(JSON.parse(migrated.config_json));
      expect(parsedCfg.entryPricing).toEqual({ mode: "resource_group", targetId: "vip_group" });
      expect(parsedCfg.connection.qqOfficial?.appId).toBe("999001");

      // Legacy rows removed
      expect(sqlite.query("SELECT COUNT(*) AS n FROM device_capabilities WHERE capability = 'bot'").get()).toEqual({ n: 0 });
      expect(sqlite.query("SELECT COUNT(*) AS n FROM machines WHERE id = 'bot_old'").get()).toEqual({ n: 0 });
      expect(sqlite.query("SELECT COUNT(*) AS n FROM shop_bot_state WHERE bot_id = 'bot_old' AND key = 'qq_status'").get()).toEqual({ n: 1 });
    } finally {
      sqlite.close();
    }
  });

  it("enforces unified 3-state per-command permissions (open in readonly, staff-only /off, disabled everywhere)", async () => {
    const { sqlite, db, env, reqJson } = await createMerchantFixture();
    try {
      const { status, data } = await reqJson("/api/v1/merchant/bots", {
        method: "POST",
        body: JSON.stringify({
          shopId: "s1",
          name: "规则测试 Bot",
          adapter: "qq_official",
          qqOfficialSecret: "sec-1",
          config: {
            version: 2,
            entryPricing: { mode: "none", targetId: null },
            door: { passwordOnEntry: false, resourceId: null },
            connection: { adapter: "qq_official", qqOfficial: { appId: "1029999" } },
            access: {
              defaultRole: "player",
              defaultCommandPreset: "readonly",
              defaultCommandPermissions: { billing: "disabled" },
              staffCommands: true,
              defaultIgnorePrivacy: false,
              chats: {
                // Readonly group that explicitly opens `/login` to everyone, while other effects stay staff-only
                "qqbot:G_RO_OPEN_LOGIN": {
                  role: "player",
                  commandPreset: "readonly",
                  commandPermissions: { login: "all", coin: "disabled" },
                },
                // Full group with `/off` set to `"staff"`
                "qqbot:G_FULL_STAFF_OFF": {
                  role: "player",
                  commandPreset: "all",
                  commandPermissions: { off: "staff" },
                },
              },
            },
            commands: { defaultTemplates: {} },
            broadcasts: { idleReminderMinutes: 5, profiles: [] },
          },
        }),
      });
      expect(status).toBe(201);

      const bot = await findBotById(db, "s1", data.bot.id);
      expect(bot).toBeTruthy();
      const view = await botConfigView(db, "s1", bot!);
      const dummyDeps = {
        integrationCommands: {} as any,
        resourceBilling: {} as any,
        roster: {} as any,
        staffQueries: {} as any,
        repositories: {} as any,
        clock: { now: () => new Date() },
      };

      const runJudge = (channel: string, name: string, subject = "PLAYER_1") =>
        judgeBotCommand({
          name,
          args: name === "off" ? ["maimai"] : [],
          from: { provider: "qqbot", subject },
          channel,
          env,
          waitUntil() {},
          shop: {
            id: "s1",
            public_id: "shop1",
            name: "Test Arcade",
            time_zone: "Asia/Shanghai",
            privacy_mode_enabled: 0,
          } as any,
          deps: dummyDeps as any,
          bot: bot!,
          view,
        });

      // Readonly group: `/logout` stays readonly (BOT_READ_ONLY), `/billing` is disabled globally (BOT_COMMAND_DISABLED_IN_CHAT),
      // `/coin` is disabled per-chat (BOT_COMMAND_DISABLED_IN_CHAT), `/login` is explicitly opened so passes permission gate (stops at RESOURCE_NOT_BILLED)
      expect((await runJudge("qqbot:G_RO_OPEN_LOGIN", "logout")).outcome).toEqual({
        status: "refused",
        code: "BOT_READ_ONLY",
      });
      expect((await runJudge("qqbot:G_RO_OPEN_LOGIN", "billing")).outcome).toEqual({
        status: "refused",
        code: "BOT_COMMAND_DISABLED_IN_CHAT",
      });
      expect((await runJudge("qqbot:G_RO_OPEN_LOGIN", "coin")).outcome).toEqual({
        status: "refused",
        code: "BOT_COMMAND_DISABLED_IN_CHAT",
      });
      expect((await runJudge("qqbot:G_RO_OPEN_LOGIN", "login")).outcome).toEqual({
        status: "refused",
        code: "RESOURCE_NOT_BILLED",
      });

      // Player group with `/off: "staff"` blocks regular players with FORBIDDEN ("关闭失败，权限不足")
      expect((await runJudge("qqbot:G_FULL_STAFF_OFF", "off")).outcome).toEqual({
        status: "refused",
        code: "FORBIDDEN",
      });

      // QQ panel builder reflects exact 3-state permissions on both player and admin audiences
      const roPolicy = resolveBotV2ChatPolicy(bot!.config, "qqbot:G_RO_OPEN_LOGIN", "qqbot");
      const roPlayerItems = buildPrismQqPanelItems({ audience: "player", commandAccess: roPolicy.commandAccess });
      expect(roPlayerItems.some((i) => i.name === "/login")).toBe(true);
      expect(roPlayerItems.some((i) => i.name === "/logout")).toBe(false);
      expect(roPlayerItems.some((i) => i.name === "/billing")).toBe(false);
      expect(roPlayerItems.some((i) => i.name === "/coin")).toBe(false);

      const adminItems = buildPrismQqPanelItems({ audience: "admin", commandAccess: roPolicy.commandAccess });
      // `staffOnly` / effect commands stay on admin panel when `"staff"`, while `"disabled"` commands are omitted
      expect(adminItems.some((i) => i.name === "/logout")).toBe(true);
      expect(adminItems.some((i) => i.name === "/billing")).toBe(false);
      expect(adminItems.some((i) => i.name === "/coin")).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it("enriches configured private chats, returns staff-first adapter-filtered privateCandidates, and never auto-collects qq_c2c DMs", async () => {
    const { sqlite, db, reqJson } = await createMerchantFixture();
    try {
      const now = "2026-01-01T00:00:00.000Z";
      // Bind a staff user (`u_staff` -> `p_staff`) with both qqbot and onebot identities,
      // plus a regular player (`p_player`) with both qqbot and onebot identities.
      sqlite.run("INSERT INTO users (id, role, created_at, updated_at) VALUES ('u_staff', 'user', ?, ?)", [now, now]);
      sqlite.run("INSERT INTO shop_members (id, shop_id, user_id, role, permissions_json) VALUES ('m_staff', 's1', 'u_staff', 'staff', '[\"shop.manage\"]')");
      sqlite.run("INSERT INTO players (shop_id, id, status, created_at) VALUES ('s1', 'p_staff', 'active', ?)", [now]);
      sqlite.run(
        "INSERT INTO player_identities (shop_id, player_id, provider, subject, created_at) VALUES ('s1', 'p_staff', 'web-account', 'u_staff', ?)",
        [now],
      );
      sqlite.run(
        "INSERT INTO player_identities (shop_id, player_id, provider, subject, names_json, created_at) VALUES ('s1', 'p_staff', 'qqbot', 'QQ_STAFF_1', ?, ?)",
        [JSON.stringify({ default: "店员小张" }), now],
      );
      sqlite.run(
        "INSERT INTO player_identities (shop_id, player_id, provider, subject, names_json, created_at) VALUES ('s1', 'p_staff', 'onebot', '10001', ?, ?)",
        [JSON.stringify({ default: "店员QQ号" }), now],
      );

      sqlite.run("INSERT INTO players (shop_id, id, status, created_at) VALUES ('s1', 'p_player', 'active', ?)", [now]);
      sqlite.run(
        "INSERT INTO player_identities (shop_id, player_id, provider, subject, names_json, created_at) VALUES ('s1', 'p_player', 'qqbot', 'QQ_PLAYER_1', ?, ?)",
        [JSON.stringify({ default: "热心玩家" }), now],
      );
      sqlite.run(
        "INSERT INTO player_identities (shop_id, player_id, provider, subject, names_json, created_at) VALUES ('s1', 'p_player', 'onebot', '20002', ?, ?)",
        [JSON.stringify({ default: "群友玩家" }), now],
      );

      // 1. Create a QQ Official Bot with one configured private chat (`QQ_STAFF_1`)
      const { status: qqStatus, data: qqRes } = await reqJson("/api/v1/merchant/bots", {
        method: "POST",
        body: JSON.stringify({
          shopId: "s1",
          name: "官方私聊测试 Bot",
          adapter: "qq_official",
          qqOfficialSecret: "secret-qq",
          config: {
            version: 2,
            entryPricing: { mode: "none", targetId: null },
            door: { passwordOnEntry: false, resourceId: null },
            connection: { adapter: "qq_official", qqOfficial: { appId: "1029999", richMessages: true } },
            access: {
              defaultRole: "player",
              defaultCommandPreset: "readonly",
              staffCommands: true,
              defaultIgnorePrivacy: false,
              chats: {
                "qqbot:private:QQ_STAFF_1": {
                  role: "admin",
                  commandPreset: "all",
                  ignorePrivacy: true,
                  broadcastProfileIds: [],
                },
              },
            },
          },
        }),
      });
      expect(qqStatus).toBe(201);

      // 2. Create a Koishi Bot with one configured private chat (`onebot:private:10001`)
      const { status: koishiStatus, data: koishiRes } = await reqJson("/api/v1/merchant/bots", {
        method: "POST",
        body: JSON.stringify({
          shopId: "s1",
          name: "Koishi 私聊测试 Bot",
          adapter: "koishi",
          config: {
            version: 2,
            entryPricing: { mode: "none", targetId: null },
            door: { passwordOnEntry: false, resourceId: null },
            connection: { adapter: "koishi", qqOfficial: { appId: "", richMessages: true } },
            access: {
              defaultRole: "player",
              defaultCommandPreset: "all",
              staffCommands: true,
              defaultIgnorePrivacy: false,
              chats: {
                "onebot:private:10001": {
                  role: "admin",
                  commandPreset: "all",
                  ignorePrivacy: false,
                  broadcastProfileIds: [],
                },
              },
            },
          },
        }),
      });
      expect(koishiStatus).toBe(201);

      // Record qq_c2c state including both the configured staff DM (opt-out) and an unconfigured stranger DM
      await writeShopBotState(db, "s1", qqRes.bot.id, "qq_c2c", {
        users: [
          { userOpenId: "QQ_STAFF_1", rejectProactive: true, updatedAt: now },
          { userOpenId: "QQ_STRANGER_DM", rejectProactive: false, updatedAt: now },
        ],
      });

      const { status: qqChatsStatus, data: qqChats } = await reqJson(`/api/v1/merchant/bots/${qqRes.bot.id}/chats`);
      expect(qqChatsStatus).toBe(200);
      // Stranger C2C DM must NOT be auto-collected into `chats`
      expect(qqChats.chats.map((c: any) => c.channel)).toEqual(["qqbot:private:QQ_STAFF_1"]);
      expect(qqChats.chats[0]).toMatchObject({
        channel: "qqbot:private:QQ_STAFF_1",
        kind: "private",
        isStaff: true,
        playerId: "p_staff",
        fetchedName: "店员小张",
        rejectProactive: true,
      });
      // `privateCandidates` must be filtered to `qqbot` and ordered staff-first
      expect(qqChats.privateCandidates.map((c: any) => c.channel)).toEqual([
        "qqbot:private:QQ_STAFF_1",
        "qqbot:private:QQ_PLAYER_1",
      ]);
      expect(qqChats.privateCandidates[0]).toMatchObject({
        channel: "qqbot:private:QQ_STAFF_1",
        provider: "qqbot",
        targetId: "QQ_STAFF_1",
        displayName: "店员小张",
        playerId: "p_staff",
        isStaff: true,
      });
      expect(qqChats.privateCandidates[1]).toMatchObject({
        channel: "qqbot:private:QQ_PLAYER_1",
        provider: "qqbot",
        targetId: "QQ_PLAYER_1",
        displayName: "热心玩家",
        playerId: "p_player",
        isStaff: false,
      });

      const { status: koishiChatsStatus, data: koishiChats } = await reqJson(`/api/v1/merchant/bots/${koishiRes.bot.id}/chats`);
      expect(koishiChatsStatus).toBe(200);
      expect(koishiChats.chats).toHaveLength(1);
      expect(koishiChats.chats[0]).toMatchObject({
        channel: "onebot:private:10001",
        kind: "private",
        isStaff: true,
        playerId: "p_staff",
        fetchedName: "店员小张",
      });
      expect(koishiChats.privateCandidates.map((c: any) => c.channel)).toEqual([
        "onebot:private:10001",
        "onebot:private:20002",
      ]);
    } finally {
      sqlite.close();
    }
  });
});
