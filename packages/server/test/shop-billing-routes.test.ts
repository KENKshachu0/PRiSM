import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { sqliteSchema } from "@prism/storage-sql";
import type { D1BoundStatementLike, D1DatabaseLike, SqlValue } from "@prism/adapter-d1";
import type { AppBindings, Env } from "../src/bindings.js";
import { attachUser } from "../src/middleware/auth.js";
import { clearShopDependenciesCache } from "../src/middleware/tenant.js";
import { clearRateLimitMemory } from "../src/middleware/rate-limit.js";
import { shopRouter } from "../src/routes/shops/index.js";
import { createApp } from "../src/app.js";
import { billingSetupStatements } from "../src/routes/platform/shops.js";
import { sha256, sha256Hex } from "../src/crypto.js";
import { mintResourceTicket } from "../src/routes/platform/resource-ticket.js";
import { LiveBilling } from "../src/durable-objects/live-billing.js";
import { activityBill } from "../src/durable-objects/live-activity-billing.js";

class InMemoryD1Database implements D1DatabaseLike {
  constructor(private readonly db: Database) {}

  prepare(sql: string) {
    const db = this.db;
    return {
      bind(...values: SqlValue[]) {
        return {
          async first<T = unknown>() {
            return (db.query(sql).get(...values) as T | null) ?? null;
          },
          async all<T = unknown>() {
            return {
              results: db.query(sql).all(...values) as T[],
            };
          },
          async run() {
            db.run(sql, values);
            return { success: true };
          },
        };
      },
    };
  }

  async batch(statements: readonly D1BoundStatementLike[]) {
    for (const statement of statements) {
      await statement.run();
    }
    return [];
  }
}

function createTestContext(): { db: D1DatabaseLike; sqlite: Database; env: Env } {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys = OFF;");
  for (const statement of sqliteSchema) {
    sqlite.run(statement);
  }

  // These platform tables live in D1 migrations rather than the embedded SQL
  // repository schema; command contract fixtures need both.
  sqlite.run(`CREATE TABLE IF NOT EXISTS player_operations (
    shop_id TEXT NOT NULL, user_id TEXT NOT NULL, id TEXT NOT NULL,
    kind TEXT NOT NULL, status TEXT NOT NULL, request_hash TEXT NOT NULL,
    result_json TEXT, created_at TEXT NOT NULL,
    PRIMARY KEY(shop_id,user_id,id))`);

  sqlite.run(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL DEFAULT 'user',
      banned_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS auth_identities (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      provider_subject TEXT NOT NULL,
      username TEXT,
      display_name TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_login_at TEXT,
      UNIQUE(provider, provider_subject),
      UNIQUE(user_id, provider)
    );
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS shops (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      radius_meters INTEGER NOT NULL DEFAULT 80,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      public_id TEXT,
      hero_data TEXT,
      hero_hash TEXT
    );
    CREATE TABLE IF NOT EXISTS shop_billing_settings (
      shop_id TEXT PRIMARY KEY REFERENCES shops(id),
      billing_enabled INTEGER NOT NULL DEFAULT 0,
      auto_register INTEGER NOT NULL DEFAULT 0,
      identity_binding_required INTEGER NOT NULL DEFAULT 1,
      checkin_geo INTEGER NOT NULL DEFAULT 0,
      checkout_geo INTEGER NOT NULL DEFAULT 0,
      machine_geo INTEGER NOT NULL DEFAULT 0,
      entry_pricing_ids_json TEXT NOT NULL DEFAULT '[]',
      bot_contact TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS shop_members (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL REFERENCES shops(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      role TEXT NOT NULL DEFAULT 'owner',
      permissions_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(shop_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS shop_staff_accounts (
      shop_id TEXT NOT NULL REFERENCES shops(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      staff_id TEXT NOT NULL,
      PRIMARY KEY(shop_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS platform_binding_codes (
      shop_id TEXT NOT NULL REFERENCES shops(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      code_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(shop_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS machines (
      shop_id TEXT NOT NULL,
      id TEXT NOT NULL,
      public_id TEXT NOT NULL,
      name TEXT NOT NULL,
      hinata_url TEXT NOT NULL DEFAULT '',
      hinata_password TEXT,
      ha_binding_json TEXT,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      kind TEXT NOT NULL DEFAULT 'machine' CHECK(kind IN ('machine','door')),
      ttlock_lock_id INTEGER,
      coin_key INTEGER NOT NULL DEFAULT 1,
      coin_after_swipe INTEGER NOT NULL DEFAULT 0 CHECK(coin_after_swipe IN (0,1)),
      mahjong_config_json TEXT,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      resource_group_id TEXT,
      pricing_config_override_id TEXT,
      capacity INTEGER NOT NULL DEFAULT 0,
      occupancy_minutes INTEGER NOT NULL DEFAULT 15,
      PRIMARY KEY(shop_id,id),
      UNIQUE(shop_id,public_id)
    );
    CREATE TABLE IF NOT EXISTS table_seats (
      shop_id TEXT NOT NULL, player_id TEXT NOT NULL, machine_id TEXT NOT NULL, session_id TEXT NOT NULL,
      entry_session_id TEXT, entry_owned INTEGER NOT NULL DEFAULT 0, joined_at TEXT NOT NULL,
      PRIMARY KEY (shop_id, player_id)
    );
    CREATE TABLE IF NOT EXISTS resource_groups (
      shop_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      default_pricing_config_id TEXT,
      created_at TEXT,
      updated_at TEXT,
      PRIMARY KEY (shop_id, id)
    );
    CREATE TABLE IF NOT EXISTS shop_bots (
      shop_id TEXT NOT NULL,
      id TEXT NOT NULL,
      public_id TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      adapter TEXT NOT NULL DEFAULT 'koishi',
      token_id TEXT,
      config_json TEXT NOT NULL DEFAULT '{}',
      secret_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (shop_id, id),
      UNIQUE (public_id)
    );
    CREATE TABLE IF NOT EXISTS shop_bot_state (
      shop_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (shop_id, bot_id, key)
    );
    CREATE TABLE IF NOT EXISTS bot_webhook_dedup (
      bot_id TEXT NOT NULL,
      event_key TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      PRIMARY KEY (bot_id, event_key)
    );
  `);

  const db = new InMemoryD1Database(sqlite);
  const env: Env = {
    DB: db,
    APP_ORIGIN: "https://prism.test",
    EXTRA_ALLOWED_ORIGINS: "https://admin.prism.test,https://player.prism.test",
    SESSION_SECRET: "secret-key",
  };

  return { db, sqlite, env };
}

describe("Direct Multi-Tenant Shop Billing Routes Suite", () => {
  beforeEach(() => {
    clearShopDependenciesCache();
    clearRateLimitMemory();
  });

  async function setupShopFixture(db: D1DatabaseLike, sqlite: Database) {
    const shopId = "shop_uuid_shanghai";
    const publicId = "shanghai-hub";
    const staffUserId = "user_staff_1";
    const staffSessionToken = "staff-session-token-xyz";
    const botToken = "bot_token_secret_123";

    // 1. Insert shop and staff user
    sqlite.run(
      "INSERT INTO users (id, role, created_at, updated_at) VALUES (?, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
      [staffUserId],
    );
    sqlite.run(
      "INSERT INTO auth_identities (id, user_id, provider, provider_subject, display_name) VALUES ('ident_1', ?, 'local', 'staff1', 'Staff Alice')",
      [staffUserId],
    );
    const tokenHash = await sha256(staffSessionToken);
    sqlite.run(
      "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES ('sess_1', ?, ?, datetime('now', '+7 days'))",
      [staffUserId, tokenHash],
    );

    sqlite.run(
      "INSERT INTO shops (id, public_id, name, latitude, longitude, radius_meters, created_by) VALUES (?, ?, ?, 31.23, 121.47, 100, ?)",
      [shopId, publicId, "Shanghai Hub", staffUserId],
    );
    sqlite.run(
      "INSERT INTO shop_members (id, shop_id, user_id, role) VALUES ('sm_1', ?, ?, 'owner')",
      [shopId, staffUserId],
    );

    // 2. Setup standard billing definitions & pricing
    const { statements } = billingSetupStatements(db, shopId, {
      paidName: "充值余额",
      freeName: "赠送余额",
      hourlyPrice: 3000,
      graceMinutes: 5,
      dailyCap: 18000,
      botContact: "bot-contact",
      autoRegister: true,
    }, "UTC");
    await db.batch(statements);

    // 3. Enable cashier and bypass identity binding for tests
    sqlite.run(
      "UPDATE shop_billing_settings SET identity_binding_required = 0, checkin_geo = 0, checkout_geo = 0, machine_geo = 0 WHERE shop_id = ?",
      [shopId],
    );
    // The front desk is a resource in the default group: its check-ins bill the setup's plan.
    sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,kind,enabled) VALUES (?,'front-desk','front-desk','前台','machine',1)", [shopId]);
    sqlite.run(
      "INSERT INTO app_settings (shop_id, key, value_json, updated_at) VALUES (?, 'cashier.settings', '{\"enabled\":true,\"resourceId\":\"front-desk\"}', CURRENT_TIMESTAMP)",
      [shopId],
    );

    // 4. Register bot integration token
    const botTokenHash = await sha256Hex(botToken);
    sqlite.run(
      "INSERT INTO api_tokens (shop_id, id, label, role, token_prefix, token_hash, status, created_at) VALUES (?, 'tok_1', 'bot', 'integration', 'integration', ?, 'active', CURRENT_TIMESTAMP)",
      [shopId, botTokenHash],
    );

    return {
      shopId,
      publicId,
      staffUserId,
      staffSessionToken,
      botToken,
    };
  }

  function createTestApp() {
    const app = new Hono<AppBindings>();
    app.use("*", attachUser);
    app.route("/api/v1/shops/:shopCode", shopRouter);
    return app;
  }

  it("refreshes registered bills after shared asset changes and ignores read-only previews", async () => {
    const { db, sqlite, env } = createTestContext();
    const { shopId, publicId, staffUserId, staffSessionToken } = await setupShopFixture(db, sqlite);
    sqlite.exec(await Bun.file(new URL("../../../migrations/0025_live_activity_push_tokens.sql", import.meta.url)).text()); sqlite.exec(await Bun.file(new URL("../../../migrations/0055_live_activity_token_client.sql", import.meta.url)).text());
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES (?,'player','active',CURRENT_TIMESTAMP)", [shopId]);
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,status,payment_status,pricing_config_ids_json) VALUES (?,'visit','player',?,'active','unpaid','[]')", [shopId, new Date().toISOString()]);
    sqlite.run("INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES (?,?,'player',CURRENT_TIMESTAMP, 'web-account')", [shopId, staffUserId]);
    sqlite.run(`INSERT INTO live_activity_tokens(id,shop_id,user_id,activity_id,token,environment,bundle_id,session_id,attributes_json,created_at,updated_at)
      VALUES ('activity',?,?,'clip','token','production','moe.neri.hinatago.prism','visit','{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, [shopId, staffUserId]);
    const refreshed: string[] = [];
    const priorities: boolean[] = [];
    Object.assign(env, {
      APNS_KEY_ID: "key", APNS_TEAM_ID: "team", APNS_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----test",
      LIVE_BILLING: { getByName(name: string) { return { async refresh(_shop: string, _player: string, _terminal: boolean, urgent: boolean) { refreshed.push(name); priorities.push(urgent); } }; } },
    });
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil(task: Promise<unknown>) { tasks.push(task); } } as ExecutionContext;
    const app = createApp();
    const url = `https://prism.test/api/v1/shops/${publicId}`;
    const headers = { authorization: `Bearer ${staffSessionToken}`, "content-type": "application/json" };
    try {
      // Through either path an edit refreshes the bill; saving what is already there is nothing happening.
      for (const [path, name] of [
        ["assets/currency/paid", "Updated balance"], ["staff/asset-definitions/currency/paid", "Balance"],
        ["staff/asset-definitions/currency/paid", "Balance"],
      ]) {
        const response = await app.fetch(new Request(`${url}/${path}`, {
          method: "PUT", headers, body: JSON.stringify({ name, stackable: true }),
        }), env, ctx);
        expect(response.status).toBe(200);
        await Promise.all(tasks.splice(0));
      }
      expect(refreshed).toEqual([JSON.stringify([shopId, "player"]), JSON.stringify([shopId, "player"])]);
      expect(priorities).toEqual([true, true]);
      const preview = await app.fetch(new Request(`${url}/staff/players/player/checkout/preview`, {
        method: "POST", headers, body: "{}",
      }), env, ctx);
      expect(preview.status).toBe(200);
      await Promise.all(tasks.splice(0));
      expect(refreshed).toHaveLength(2);
      const denied = await app.fetch(new Request(`${url}/assets/currency/paid`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Denied" }),
      }), env, ctx);
      expect(denied.status).toBe(401);
      await Promise.all(tasks.splice(0));
      expect(refreshed).toHaveLength(2);
    } finally {
      sqlite.close();
    }
  });

  it("preloads exactly the next two-minute bill without settling or changing balances", async () => {
    const { db, sqlite, env } = createTestContext();
    const { shopId } = await setupShopFixture(db, sqlite);
    const start = new Date("2026-10-15T06:00:00.000Z");
    sqlite.run(`UPDATE pricing_configs SET provider_json=json_set(provider_json,
      '$.rules[0].pricing.unitMinutes',2,'$.rules[0].pricing.unitPrice',200,
      '$.rules[0].pricing.roundGraceMinutes',2) WHERE shop_id=? AND kind='time.priority'`, [shopId]);
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES (?,'forecast','active',?)", [shopId, start.toISOString()]);
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,status,payment_status,pricing_config_ids_json) VALUES (?,'forecast-visit','forecast',?,'active','unpaid','[]')", [shopId, start.toISOString()]);
    sqlite.run("INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES (?,'balance','forecast','currency','paid',100000)", [shopId]);
    try {
      const initial = await activityBill(env, shopId, "forecast", start);
      expect(initial?.bill.amountCents).toBe(0);
      expect(initial?.nextCheckAt).toBe(+start + 120_000);
      expect(initial?.nextBill).toMatchObject({
        amountCents: 200, asOfUnix: (+start + 120_000) / 1000,
        nextEvent: { atUnix: (+start + 240_000) / 1000 },
      });
      const atBoundary = await activityBill(env, shopId, "forecast", new Date(+start + 120_000));
      expect(initial?.nextBill).toEqual(atBoundary?.bill);
      expect(atBoundary?.nextBill?.amountCents).toBe(400);
      let shopReads = 0;
      const failingForecast = { DB: {
        prepare(sql: string) {
          if (sql.includes("FROM shops s") && ++shopReads === 2) throw new Error("Forecast database unavailable");
          return db.prepare(sql);
        },
        batch: db.batch.bind(db),
      } } as Pick<Env, "DB">;
      const fallback = await activityBill(failingForecast, shopId, "forecast", start);
      expect(fallback?.bill).toEqual(initial?.bill);
      expect(fallback?.nextBill).toBeUndefined();
      expect(sqlite.query("SELECT quantity FROM asset_holdings WHERE id='balance'").get()).toEqual({ quantity: 100000 });
      expect(sqlite.query("SELECT status,payment_status,ended_at FROM sessions WHERE id='forecast-visit'").get()).toEqual({ status: "active", payment_status: "unpaid", ended_at: null });
      expect(sqlite.query("SELECT COUNT(*) AS n FROM settlements").get()).toEqual({ n: 0 });
      sqlite.run("UPDATE sessions SET status='closed',ended_at=? WHERE id='forecast-visit'", [new Date(+start + 120_000).toISOString()]);
      expect((await activityBill(env, shopId, "forecast", new Date(+start + 180_000)))?.nextBill).toBeUndefined();
      sqlite.run("UPDATE sessions SET payment_status='paid' WHERE id='forecast-visit'");
      expect(await activityBill(env, shopId, "forecast", new Date(+start + 180_000))).toBeNull();
    } finally { sqlite.close(); }
  });

  it("names the live activity's events as the bill names them", async () => {
    const { db, sqlite, env } = createTestContext();
    const { shopId } = await setupShopFixture(db, sqlite);
    const start = new Date("2026-10-15T06:00:00.000Z");
    const at = (minutes: number) => +start + minutes * 60_000;
    // Two-minute units of 2.00 with a two-minute grace, the period capped at 4.00.
    sqlite.run(`UPDATE pricing_configs SET provider_json=json_set(provider_json,
      '$.rules[0].pricing.unitMinutes',2,'$.rules[0].pricing.unitPrice',200,
      '$.rules[0].pricing.roundGraceMinutes',2,'$.rules[0].pricing.priceCap',400) WHERE shop_id=? AND kind='time.priority'`, [shopId]);
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES (?,'events','active',?)", [shopId, start.toISOString()]);
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,status,payment_status,pricing_config_ids_json) VALUES (?,'events-visit','events',?,'active','unpaid','[]')", [shopId, start.toISOString()]);
    try {
      const entered = await activityBill(env, shopId, "events", start);
      expect(entered?.bill.previousEvent).toEqual({ atUnix: at(0) / 1000, label: "开始计费" });
      expect(entered?.bill.nextEvent).toEqual({ atUnix: at(2) / 1000, label: "下次计费" });

      // The second unit, charged at 4 minutes, fills the cap; the third would have been charged at 6.
      const filling = await activityBill(env, shopId, "events", new Date(at(5)));
      expect(filling?.bill.amountCents).toBe(400);
      expect(filling?.bill.previousEvent).toEqual({ atUnix: at(4) / 1000, label: "计费" });
      expect(filling?.bill.nextEvent).toEqual({ atUnix: at(6) / 1000, label: "已封顶" });
      expect(filling?.nextBill?.amountCents).toBe(400);

      // The bill dates the fill at the unit it stopped; the plan is capped until its period ends.
      const capped = await activityBill(env, shopId, "events", new Date(at(7)));
      expect(capped?.bill.previousEvent).toEqual({ atUnix: at(4) / 1000, label: "已封顶" });
      expect(capped?.bill.nextEvent).toEqual({ atUnix: Date.parse("2026-10-16T04:00:00.000Z") / 1000, label: "封顶结束" });
      expect(Number(capped?.bill.remainingToCapCents)).toBe(0);
    } finally { sqlite.close(); }
  });

  for (const checkout of ["player", "staff", "override", "recharge", "bulk", "cashier"] as const) {
    it(`pushes the final App Clip bill promptly after ${checkout} checkout`, async () => {
      const { db, sqlite, env } = createTestContext();
      const { shopId, publicId, staffUserId, staffSessionToken } = await setupShopFixture(db, sqlite);
      sqlite.exec(await Bun.file(new URL("../../../migrations/0025_live_activity_push_tokens.sql", import.meta.url)).text()); sqlite.exec(await Bun.file(new URL("../../../migrations/0055_live_activity_token_client.sql", import.meta.url)).text());
      sqlite.exec(await Bun.file(new URL("../../../migrations/0026_live_activity_start_tokens.sql", import.meta.url)).text());
      sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES (?,'clip-player','active',CURRENT_TIMESTAMP)", [shopId]);
      sqlite.run("INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES (?,?,'clip-player',CURRENT_TIMESTAMP, 'web-account')", [shopId, staffUserId]);
      if (checkout !== "cashier") sqlite.run("INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES (?,'balance','clip-player','currency','paid',1000000000)", [shopId]);
      const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const encoded = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("pkcs8", key.privateKey))));
      Object.assign(env, {
        APNS_KEY_ID: "key", APNS_TEAM_ID: "team",
        APNS_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${encoded}\n-----END PRIVATE KEY-----`,
      });
      const state = new Map<string, unknown>();
      let alarm: number | null = null;
      const storage = {
        async get<T>(key: string) { return state.get(key) as T | undefined; },
        async put(key: string, value: unknown) { state.set(key, value); },
        async delete(key: string) { return state.delete(key); },
        async getAlarm() { return alarm; },
        async setAlarm(at: number) { alarm = at; },
        async deleteAlarm() { alarm = null; },
        async deleteAll() { state.clear(); },
      };
      const liveBilling = new LiveBilling({ storage } as any, env);
      env.LIVE_BILLING = { getByName: () => liveBilling } as any;
      const tasks: Promise<unknown>[] = [];
      const execution = { waitUntil(task: Promise<unknown>) { tasks.push(task); }, passThroughOnException() {} } as ExecutionContext;
      const app = createApp();
      const base = `https://prism.test/api/v1/shops/${publicId}`;
      const headers = { authorization: `Bearer ${staffSessionToken}`, "content-type": "application/json" };
      const post = async (path: string, body: Record<string, unknown>) => {
        const response = await app.fetch(new Request(`${base}/${path}`, {
          method: "POST", headers, body: JSON.stringify(body),
        }), env, execution);
        await Promise.all(tasks.splice(0));
        expect({ status: response.status, error: response.ok ? null : await response.clone().json() }).toEqual({ status: 200, error: null });
        return (await response.json() as { data: Record<string, any> }).data;
      };
      // Start through the QR-confirmed native API, then register its per-activity token.
      sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,kind,enabled) VALUES (?,'entry','entry','Entry','machine',1)", [shopId]);
      const { ticket } = await mintResourceTicket(env.SESSION_SECRET, publicId, "entry");
      const started = await post("player/session/start", { ticket, consent: true, operationId: crypto.randomUUID() });
      const sessionId = started.session.id as string;
      sqlite.run("UPDATE sessions SET started_at=? WHERE shop_id=? AND id=?", [new Date(Date.now() - 90 * 60_000).toISOString(), shopId, sessionId]);
      await post("player/live-activity/register", {
        activityId: "clip-activity", token: "a".repeat(64), sessionId,
        environment: "production", bundleId: "moe.neri.hinatago.prism",
      });
      const recovery = await app.fetch(new Request(`${base}/player/live-activity/bill`, { headers }), env, execution);
      expect(recovery.status).toBe(200);
      const recovered = (await recovery.json() as { data: Record<string, any> }).data;
      expect(recovered.nextBill.asOfUnix).toBe(recovered.bill.nextEvent.atUnix);
      await Promise.all(tasks.splice(0));
      const pushes: Array<{ aps: Record<string, any> }> = [];
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
        expect(String(url)).toContain("api.push.apple.com/3/device/");
        expect(new Headers(init?.headers).get("apns-topic")).toBe("moe.neri.hinatago.prism.push-type.liveactivity");
        pushes.push(JSON.parse(String(init?.body)));
        return new Response("", { status: 200 });
      }) as typeof fetch);
      try {
        await liveBilling.alarm();
        expect(pushes[0]?.aps.event).toBe("update");
        expect(pushes[0]?.aps["content-state"].nextBill?.asOfUnix).toBe(
          pushes[0]?.aps["content-state"].bill.nextEvent.atUnix);
        expect(pushes[0]?.aps["stale-date"]).toBeGreaterThanOrEqual(
          pushes[0]?.aps["content-state"].bill.nextEvent.atUnix);
        // Simulate exhausted billing quota and a recent checkout of an earlier visit.
        state.set("alarm-budget", {
          tokens: 0, updatedAt: Date.now(), lastRunAt: Date.now(), lastTerminalBypassAt: Date.now(),
        });
        await liveBilling.refresh(shopId, "clip-player", true);
        await liveBilling.alarm();
        expect(pushes).toHaveLength(1); // An unpaid activity cannot use the final-delivery lane.
        const operationId = crypto.randomUUID();
        const path = checkout === "player" ? "player/checkout/confirm"
          : checkout === "bulk" ? "staff/sessions/active/checkout"
          : checkout === "cashier" ? "cashier/profiles/clip-player/checkout/confirm"
          : `staff/players/clip-player/checkout/${checkout === "staff" ? "confirm" : checkout}`;
        let body: Record<string, unknown> = { operationId };
        if (checkout === "override") body = { ...body, finalTotal: 12.34, reason: "Test override" };
        if (checkout === "recharge") body = { ...body, amount: 10 };
        if (checkout === "cashier") {
          sqlite.run("INSERT INTO cashier_profiles(shop_id,player_id,card_kind,card_uid,created_at) VALUES (?,'clip-player','type-a','12345678',CURRENT_TIMESTAMP)", [shopId]);
          const preview = await post("cashier/profiles/clip-player/checkout/preview", {});
          body = { method: "cash", previewedAt: preview.settlementPreview.previewedAt, expectedTotal: preview.settlementPreview.total, sessionIds: [sessionId] };
        }
        const receipt = await post(path, body);
        expect(alarm).not.toBeNull();
        expect(alarm!).toBeLessThanOrEqual(Date.now() + 1500);
        await liveBilling.alarm();
        expect(pushes).toHaveLength(2);
        expect(pushes[1]?.aps.event).toBe("end");
        expect(pushes[1]?.aps["content-state"].nextBill).toBeUndefined();
        const settled = checkout === "bulk" ? receipt.settlements[0] : receipt;
        const session = sqlite.query("SELECT ended_at FROM sessions WHERE shop_id=? AND id=?").get(shopId, sessionId) as { ended_at: string };
        expect(pushes[1]?.aps["content-state"]).toMatchObject({
          phase: "ended", endedAtUnix: Date.parse(session.ended_at) / 1000,
          bill: { amountCents: Math.round(settled.playerSettlement.total * 100) },
        });
        expect(sqlite.query("SELECT id FROM live_activity_tokens").get()).toBeNull();
        if (checkout !== "cashier") {
          const revision = state.get("visit");
          await post(path, body);
          expect(state.get("visit")).toEqual(revision);
          expect(pushes).toHaveLength(2);
        }
      } finally {
        fetchSpy.mockRestore();
        sqlite.close();
      }
    });
  }

  it("does not disclose standalone device secrets or issue API tokens to a viewer", async () => {
    const { db, sqlite, env } = createTestContext();
    const { shopId, publicId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const viewerToken = "viewer-settings-session";
    sqlite.run("INSERT INTO users(id,role) VALUES ('view-user','user')");
    sqlite.run(
      "INSERT INTO shop_members(id,shop_id,user_id,role) VALUES ('view-member',?,?,'staff')",
      [shopId, "view-user"],
    );
    sqlite.run(
      "INSERT INTO staff_users(shop_id,id,username,display_name,password_hash,password_salt,role,status,created_at,updated_at) VALUES (?,'view-staff','view-staff','Viewer','','','viewer','active',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
      [shopId],
    );
    sqlite.run(
      "INSERT INTO shop_staff_accounts(shop_id,user_id,staff_id) VALUES (?,'view-user','view-staff')",
      [shopId],
    );
    sqlite.run(
      "INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ('view-session','view-user',?,datetime('now','+7 days'))",
      [await sha256(viewerToken)],
    );
    const app = createTestApp();
    const prefix = `https://prism.test/api/v1/shops/${publicId}/staff`;
    const headers = { authorization: `Bearer ${viewerToken}`, "content-type": "application/json" };
    expect((await app.fetch(new Request(prefix + "/settings", { headers }), env)).status).toBe(403);
    expect((await app.fetch(new Request(prefix + "/settings", {
      method: "PUT", headers, body: JSON.stringify({}),
    }), env)).status).toBe(403);
    expect((await app.fetch(new Request(prefix + "/api-tokens", {
      method: "POST", headers, body: JSON.stringify({ label: "test", role: "integration" }),
    }), env)).status).toBe(404);
    expect((await app.fetch(new Request(prefix + "/settings", {
      headers: { authorization: `Bearer ${staffSessionToken}` },
    }), env)).status).toBe(200);
  });

  it("preserves staff/me role and canWrite for owner, manager, viewer and unauthenticated callers", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffUserId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createApp();
    const uri = `https://prism.test/api/v1/shops/${publicId}/staff/me`;
    const access = async (token?: string) => {
      const response = await app.fetch(new Request(uri, {
        ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
      }), env);
      return { status: response.status, body: await response.json() as any };
    };

    const owner = await access(staffSessionToken);
    expect(owner.status).toBe(200);
    expect(owner.body.data.staff).toMatchObject({
      id: `account:${staffUserId}`,
      displayName: "Staff Alice",
      role: "owner",
      isOwner: true,
      canWrite: true,
    });
    expect(owner.body.data.staff.permissions.length).toBeGreaterThan(0);

    // A non-owner member derives role, canWrite, and permissions from shop_members.permissions_json.
    sqlite.run(
      "UPDATE shop_members SET role='staff', permissions_json='[\"players.read\",\"players.manage\"]' WHERE shop_id=? AND user_id=?",
      [shopId, staffUserId],
    );
    sqlite.run(
      "INSERT INTO staff_users(shop_id,id,username,display_name,password_hash,password_salt,role,status,created_at,updated_at) VALUES (?, 'managed', 'managed', 'Managed', 'hash', 'salt', 'manager', 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
      [shopId],
    );
    sqlite.run(
      "INSERT INTO shop_staff_accounts(shop_id,user_id,staff_id) VALUES (?, ?, 'managed')",
      [shopId, staffUserId],
    );
    const manager = await access(staffSessionToken);
    expect(manager.body.data.staff).toEqual({
      id: "managed",
      displayName: "Managed",
      role: "manager",
      isOwner: false,
      canWrite: true,
      permissions: ["players.read", "players.manage"],
    });

    sqlite.run(
      "UPDATE shop_members SET permissions_json='[\"players.read\"]' WHERE shop_id=? AND user_id=?",
      [shopId, staffUserId],
    );
    sqlite.run("UPDATE staff_users SET role='viewer' WHERE shop_id=? AND id='managed'", [shopId]);
    const viewer = await access(staffSessionToken);
    expect(viewer.status).toBe(200);
    expect(viewer.body.data.staff).toEqual({
      id: "managed",
      displayName: "Managed",
      role: "viewer",
      isOwner: false,
      canWrite: false,
      permissions: ["players.read"],
    });

    const anonymous = await access();
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe("AUTHENTICATION_REQUIRED");
    sqlite.close();
  });

  it("preserves createdAt in player management create and status update responses", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createApp();
    const headers = {
      authorization: `Bearer ${staffSessionToken}`,
      "content-type": "application/json",
    };
    const url = `https://prism.test/api/v1/shops/${publicId}/staff/players`;
    const created = await app.fetch(new Request(url, {
      method: "POST", headers, body: JSON.stringify({ displayName: "API 契约测试" }),
    }), env);
    expect(created.status).toBe(201);
    const payload = await created.json() as {
      data: { player: { id: string; displayName: string; status: string; createdAt: string } };
    };
    expect(Object.keys(payload.data.player).sort()).toEqual(
      ["id", "displayName", "status", "createdAt"].sort(),
    );
    expect(payload.data.player.displayName).toBe("API 契约测试");
    expect(Number.isNaN(Date.parse(payload.data.player.createdAt))).toBe(false);

    const updated = await app.fetch(new Request(
      `${url}/${payload.data.player.id}/status`, {
        method: "PATCH", headers, body: JSON.stringify({ status: "disabled" }),
      },
    ), env);
    expect(updated.status).toBe(200);
    const result = await updated.json() as { data: { player: typeof payload.data.player } };
    expect(result.data.player).toEqual({
      ...payload.data.player, displayName: payload.data.player.id, status: "disabled",
    });
    sqlite.close();
  });

  it("preserves real wallet balances, identities and session flags in the production player list response", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createApp();

    sqlite.run(
      "INSERT INTO players (shop_id, id, status, created_at) VALUES (?, 'funded', 'active', CURRENT_TIMESTAMP), (?, 'empty', 'active', CURRENT_TIMESTAMP)",
      [shopId, shopId],
    );
    sqlite.run(
      "INSERT INTO asset_holdings (shop_id, id, player_id, asset_type, asset_code, quantity) VALUES (?, 'paid-1', 'funded', 'currency', 'paid', 12345), (?, 'free-1', 'funded', 'currency', 'free', 250)",
      [shopId, shopId],
    );
    sqlite.run(
      "INSERT INTO player_identities (shop_id, player_id, provider, subject, created_at) VALUES (?, 'funded', 'aime', 'card-1', '2026-10-01T00:00:00Z')",
      [shopId],
    );
    sqlite.run(
      "INSERT INTO sessions (shop_id, id, player_id, started_at, status, payment_status, pricing_config_ids_json) VALUES (?, 'active-funded', 'funded', '2026-10-02T02:08:00Z', 'active', 'unpaid', '[]')",
      [shopId],
    );

    const response = await app.fetch(new Request(
      `https://prism.test/api/v1/shops/${publicId}/staff/players`,
      { headers: { authorization: `Bearer ${staffSessionToken}` } },
    ), env);
    expect(response.status).toBe(200);
    const body = await response.json() as {
      data: { players: Array<{
        id: string; walletTotal: number; activeSessionId: string | null;
        hasUnpaidSession: boolean; identities: Array<{ provider: string; subject: string; createdAt: string }>;
      }> };
    };
    const byId = new Map(body.data.players.map((player) => [player.id, player]));
    expect(byId.get("funded")).toMatchObject({
      walletTotal: 125.95,
      activeSessionId: "active-funded",
      hasUnpaidSession: true,
      identities: [{ provider: "aime", subject: "card-1", createdAt: expect.any(String) }],
    });
    expect(byId.get("empty")).toMatchObject({
      walletTotal: 0,
      activeSessionId: null,
      hasUnpaidSession: false,
      identities: [],
    });
    sqlite.close();
  });

  it("registers and retires an ActivityKit token on the real tenant endpoint", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, staffSessionToken, shopId } = await setupShopFixture(db, sqlite);
    // The lightweight SQL fixture predates the platform's APNs migrations.
    sqlite.run(`CREATE TABLE IF NOT EXISTS live_activity_tokens (
      id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, user_id TEXT NOT NULL,
      activity_id TEXT NOT NULL, token TEXT NOT NULL, environment TEXT NOT NULL,
      bundle_id TEXT NOT NULL, session_id TEXT, attributes_json TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, client_id TEXT,
      UNIQUE (shop_id, user_id, activity_id))`);
    const app = createApp();
    const url = `https://prism.test/api/v1/shops/${publicId}/player/live-activity`;
    const headers = { authorization: `Bearer ${staffSessionToken}`, "content-type": "application/json" };
    const registered = await app.fetch(new Request(url + "/register", {
      method: "POST", headers, body: JSON.stringify({
        activityId: "test-live-activity", token: "A".repeat(64),
        environment: "sandbox", bundleId: "moe.neri.hinatago",
      }),
    }), env);
    expect(registered.status).toBe(200);
    const token = sqlite.query("SELECT token, bundle_id FROM live_activity_tokens WHERE shop_id=?")
      .get(shopId) as { token: string; bundle_id: string } | null;
    expect(token).toEqual({ token: "a".repeat(64), bundle_id: "moe.neri.hinatago" });

    const retired = await app.fetch(new Request(url + "/unregister", {
      method: "POST", headers, body: JSON.stringify({ activityId: "test-live-activity" }),
    }), env);
    expect(retired.status).toBe(200);
    const remain = sqlite.query("SELECT COUNT(*) AS count FROM live_activity_tokens WHERE shop_id=?")
      .get(shopId) as { count: number };
    expect(remain.count).toBe(0);
    const denied = await app.fetch(new Request(url + "/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ activityId: "no-user", token: "a".repeat(64), environment: "sandbox", bundleId: "moe.neri.hinatago" }),
    }), env);
    expect(denied.status).toBe(401);
    sqlite.close();
  });

  it("caps Live Activity registration at four distinct activities per account", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, staffSessionToken, shopId } = await setupShopFixture(db, sqlite);
    sqlite.run(`CREATE TABLE IF NOT EXISTS live_activity_tokens (
      id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, user_id TEXT NOT NULL,
      activity_id TEXT NOT NULL, token TEXT NOT NULL, environment TEXT NOT NULL,
      bundle_id TEXT NOT NULL, session_id TEXT, attributes_json TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, client_id TEXT,
      UNIQUE(shop_id, user_id, activity_id))`);
    const app = createApp();
    const url = `https://prism.test/api/v1/shops/${publicId}/player/live-activity/register`;
    const headers = { authorization: `Bearer ${staffSessionToken}`, "content-type": "application/json" };
    const register = (id: number) => app.fetch(new Request(url, {
      method: "POST", headers, body: JSON.stringify({
        activityId: `activity-${id}`, token: String(id).repeat(64),
        environment: "sandbox", bundleId: "moe.neri.hinatago",
      }),
    }), env);
    for (let index = 1; index <= 4; index++) {
      expect((await register(index)).status).toBe(200);
    }
    expect((await register(5)).status).toBe(429);
    expect((sqlite.query("SELECT COUNT(*) AS count FROM live_activity_tokens WHERE shop_id=?")
      .get(shopId) as { count: number }).count).toBe(4);
    sqlite.close();
  });

  it("keeps current tenant routes and requires a QR ticket to start a player visit", async () => {
    const app = createApp();
    const registered = new Set(app.routes.map((route) => `${route.method} ${route.path}`));
    const scoped = "/api/v1/shops/:shopCode";
    for (const route of [
      "GET /player/live-activity/bill",
      "POST /player/live-activity/register",
      "POST /player/live-activity/unregister",
      "GET /staff/settings",
      "PUT /staff/settings",
    ]) {
      const [method, endpoint] = route.split(" ");
      expect(registered.has(`${method} ${scoped}${endpoint}`)).toBe(true);
    }
    expect(registered.has("ALL /api/*")).toBe(false);

    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const uri = `https://prism.test/api/v1/shops/${publicId}/player/session/start`;
    const start = await app.fetch(new Request(uri, {
      method: "POST",
      headers: { authorization: `Bearer ${staffSessionToken}`, "content-type": "application/json" },
      body: JSON.stringify({ consent: true }),
    }), env);
    expect(start.status).toBe(410);
    const result = await start.json() as { error: { code: string } };
    expect(result.error.code).toBe("TICKET_EXPIRED");
    const createdSessions = sqlite.query("SELECT COUNT(*) AS count FROM sessions WHERE shop_id=?").get(shopId) as { count: number };
    expect(createdSessions.count).toBe(0);

    const alias = await app.fetch(new Request("https://prism.test/api/me", {
      headers: { authorization: `Bearer ${staffSessionToken}` },
    }), env);
    expect(alias.status).toBe(404);
    sqlite.close();
  });

  it("returns a grouped on-site player and real billing inputs for the browser; unauthenticated users are denied", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    sqlite.run(
      "INSERT INTO players(shop_id,id,status,created_at) VALUES (?, 'on-site-player', 'active', CURRENT_TIMESTAMP)",
      [shopId],
    );
    sqlite.run(
      "INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at,names_json) VALUES (?, 'on-site-player', 'onebot', '90001', '2026-10-02T02:00:00Z', ?)",
      [shopId, JSON.stringify({ default: "在店玩家示例" })],
    );
    sqlite.run(
      "INSERT INTO sessions(shop_id,id,player_id,started_at,status,payment_status,pricing_config_ids_json) VALUES (?, 'active-visit', 'on-site-player', '2026-10-02T02:08:00Z', 'active', 'unpaid', '[]')",
      [shopId],
    );
    const url = `https://prism.test/api/v1/shops/${publicId}/staff/live-players`;
    const anonymous = await app.fetch(new Request(url), env);
    expect([401, 403]).toContain(anonymous.status);
    const response = await app.fetch(new Request(url, {
      headers: { authorization: `Bearer ${staffSessionToken}` },
    }), env);
    expect(response.status).toBe(200);
    const body = await response.json() as {
      players: Array<{
        playerId: string; displayName: string; sessions: Array<{
          id: string; status: string; pricingCharges: unknown[]; pricingSegments: unknown[];
        }>; estimatedTotal: number | null;
      }>;
      billingSnapshot: { version: number; players: Array<{ playerId: string }> };
    };
    expect(body.players).toHaveLength(1);
    expect(body.players[0]).toMatchObject({
      playerId: "on-site-player", displayName: "在店玩家示例",
      estimatedTotal: null,
    });
    expect(body.players[0]?.sessions).toEqual([expect.objectContaining({
      id: "active-visit", status: "active", pricingCharges: [], pricingSegments: [],
    })]);
    expect(body.billingSnapshot.version).toBe(1);
    expect(body.billingSnapshot.players.map((player) => player.playerId)).toContain("on-site-player");
    sqlite.close();
  });

  it("keeps pre-fork shop data transfer owner-only and fails closed without rate limiting", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const exportUrl=`https://prism.test/api/v1/shops/${publicId}/data/export`;
    const importUrl=`https://prism.test/api/v1/shops/${publicId}/data/imports`;

    const anonymous=await app.fetch(new Request(exportUrl),env);
    expect(anonymous.status).toBe(401);
    const anonymousImport=await app.fetch(new Request(importUrl,{
      method:"POST",headers:{"content-type":"application/json"},body:"{}",
    }),env);
    expect(anonymousImport.status).toBe(401);

    const strangerToken="stranger-transfer-session";
    const strangerId="user_data_stranger";
    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES (?, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",[strangerId]);
    sqlite.run("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ('stranger-session',?,?,?)",[
      strangerId,await sha256(strangerToken),new Date(Date.now()+86_400_000).toISOString(),
    ]);
    const stranger=await app.fetch(new Request(exportUrl,{
      headers:{authorization:`Bearer ${strangerToken}`},
    }),env);
    expect(stranger.status).toBe(403);

    // A legitimate owner is still blocked if Cloudflare's distributed limiter is absent.
    // The endpoint must not silently fall back to unbounded import/export operations.
    const owner=await app.fetch(new Request(exportUrl,{
      headers:{authorization:`Bearer ${staffSessionToken}`},
    }),env);
    expect(owner.status).toBe(503);
    expect((await owner.json() as {error:{code:string}}).error.code).toBe("RATE_LIMIT_UNAVAILABLE");
    expect(sqlite.query("SELECT id FROM shops WHERE id=?").get(shopId)).not.toBeNull();
  });

  it("handles player session start, checkout preview, checkout confirm, and history", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId } = await setupShopFixture(db, sqlite);
    const app = createTestApp();

    // Create an active player
    const playerId = "player_alice";
    sqlite.run(
      "INSERT INTO players (shop_id, id, status, created_at) VALUES (?, ?, 'active', CURRENT_TIMESTAMP)",
      [shopId, playerId],
    );
    // Grant balance to Alice so checkout succeeds
    sqlite.run(
      "INSERT INTO asset_holdings (shop_id, id, player_id, asset_type, asset_code, quantity) VALUES (?, 'hold_1', ?, 'currency', 'paid', 100000)",
      [shopId, playerId],
    );

    // Create Alice's user account and session
    const aliceUserId = "user_alice";
    const aliceToken = "session_token_alice";
    const aliceTokenHash = await sha256(aliceToken);
    const futureExpiry = new Date(Date.now() + 86400000 * 7).toISOString();
    sqlite.run(
      "INSERT INTO users (id, role, created_at, updated_at) VALUES (?, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
      [aliceUserId],
    );
    sqlite.run(
      "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('sess_alice', ?, ?, ?, CURRENT_TIMESTAMP)",
      [aliceUserId, aliceTokenHash, futureExpiry],
    );
    sqlite.run(
      "INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES (?, ?, ?, CURRENT_TIMESTAMP, 'web-account')",
      [shopId, aliceUserId, playerId],
    );

    const aliceHeaders = {
      Authorization: `Bearer ${aliceToken}`,
      "Content-Type": "application/json",
    };

    // The real player entry requires a QR-derived, shop-scoped machine ticket
    // and affirmative acknowledgement of the billing terms.
    sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,kind,enabled) VALUES (?, 'entry-machine', 'entry-machine', 'Entry Machine', 'machine', 1)", [shopId]);
    const ticket = (await mintResourceTicket(env.SESSION_SECRET, publicId, "entry-machine")).ticket;
    // 1. Player session start
    const startRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/player/session/start`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ ticket, consent: true, operationId: crypto.randomUUID() }),
      }),
      env,
    );
    if (!startRes.ok) console.error("QR-confirmed start failed", startRes.status, await startRes.clone().text());
    expect(startRes.status).toBe(200);
    const startData = (await startRes.json()) as any;
    expect(startData.session).toBeDefined();
    expect(startData.session.playerId).toBe(playerId);
    expect(startData.session.status).toBe("active");
    const sessionId = startData.session.id;

    // 2. Player summary / active session verification via GET /player/me
    const meRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/player/me`, {
        headers: aliceHeaders,
      }),
      env,
    );
    expect(meRes.status).toBe(200);
    const meData = (await meRes.json()) as any;
    expect(meData.activeSession).toBeDefined();
    expect(meData.activeSession.id).toBe(sessionId);

    // 3. Checkout Preview
    const previewRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/player/checkout/preview`, {
        method: "POST",
        headers: aliceHeaders,
      }),
      env,
    );
    expect(previewRes.status).toBe(200);
    const previewData = (await previewRes.json()) as any;
    expect(previewData.settlementPreview).toBeDefined();
    expect(previewData.sessionPreviews).toBeDefined();
    expect(previewData.sessionPreviews.length).toBeGreaterThanOrEqual(1);

    // 4. Checkout Confirm
    const confirmRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/player/checkout/confirm`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify({ operationId: crypto.randomUUID() }),
      }),
      env,
    );
    expect(confirmRes.status).toBe(200);
    const confirmData = (await confirmRes.json()) as any;
    expect(confirmData.playerSettlement).toBeDefined();
    expect(confirmData.settlements).toBeDefined();
    expect(confirmData.settlements.length).toBeGreaterThanOrEqual(1);

    // 5. Checkout history
    const historyRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/player/checkouts/history`, {
        headers: aliceHeaders,
      }),
      env,
    );
    expect(historyRes.status).toBe(200);
    const historyData = (await historyRes.json()) as any;
    expect(historyData.records).toBeDefined();
    expect(historyData.records.length).toBeGreaterThanOrEqual(1);
  });

  it("enforces authentication and prevents unprivileged X-PRiSM-Player-Id impersonation", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();

    const victimPlayerId = "player_victim";
    sqlite.run(
      "INSERT INTO players (shop_id, id, status, created_at) VALUES (?, ?, 'active', CURRENT_TIMESTAMP)",
      [shopId, victimPlayerId],
    );

    // 1. Unauthenticated request with X-PRiSM-Player-Id must be rejected with 401
    const unauthRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/player/me`, {
        headers: { "X-PRiSM-Player-Id": victimPlayerId },
      }),
      env,
    );
    expect(unauthRes.status).toBe(401);

    // 2. Regular non-staff user cannot spoof X-PRiSM-Player-Id (must be rejected with 403)
    const malloryUserId = "user_mallory";
    const malloryToken = "token_mallory";
    const malloryTokenHash = await sha256(malloryToken);
    const futureExpiry = new Date(Date.now() + 86400000 * 7).toISOString();
    sqlite.run(
      "INSERT INTO users (id, role, created_at, updated_at) VALUES (?, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
      [malloryUserId],
    );
    sqlite.run(
      "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('sess_mallory', ?, ?, ?, CURRENT_TIMESTAMP)",
      [malloryUserId, malloryTokenHash, futureExpiry],
    );

    const spoofRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/player/me`, {
        headers: {
          Authorization: `Bearer ${malloryToken}`,
          "X-PRiSM-Player-Id": victimPlayerId,
        },
      }),
      env,
    );
    expect(spoofRes.status).toBe(403);

    // 3. Authorized staff member CAN act on behalf of player with X-PRiSM-Player-Id
    const staffRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/player/me`, {
        headers: {
          Authorization: `Bearer ${staffSessionToken}`,
          "X-PRiSM-Player-Id": victimPlayerId,
        },
      }),
      env,
    );
    expect(staffRes.status).toBe(200);
    const staffData = (await staffRes.json()) as any;
    expect(staffData.player.id).toBe(victimPlayerId);
  });

  it("handles cashier card registration, lookup, entry session, preview, and external settlement", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();

    const authHeaders = {
      Authorization: `Bearer ${staffSessionToken}`,
      "Content-Type": "application/json",
    };

    // 1. Register Cashier Card
    const regRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/cashier/register`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          card: {
            kind: "type-a",
            uid: "11223344",
          },
          displayName: "Cashier Player Bob",
        }),
      }),
      env,
    );
    expect(regRes.status).toBe(201);
    const regData = (await regRes.json()) as any;
    expect(regData.profile).toBeDefined();
    expect(regData.profile.displayName).toBe("Cashier Player Bob");
    expect(regData.profile.uid).toBe("11223344");
    const cashierPlayerId = regData.profile.id;

    // Cashier registration binds a special `cashier` identity (never exposing raw card UID)
    // so `defaultName` automatically resolves to the front-desk name via the unified identity rule.
    const cashierPlayersRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players`, { headers: authHeaders }),
      env,
    );
    expect(cashierPlayersRes.status).toBe(200);
    const cashierPlayersBody = (await cashierPlayersRes.json()) as {
      players: Array<{ id: string; defaultName?: string; displayName: string; identities?: Array<{ provider: string; subject: string; names?: Record<string, string> }> }>;
    };
    const listedCashier = cashierPlayersBody.players.find((p) => p.id === cashierPlayerId);
    expect(listedCashier?.defaultName).toBe("Cashier Player Bob");
    expect(listedCashier?.identities).toContainEqual(
      expect.objectContaining({
        provider: "cashier",
        subject: cashierPlayerId,
        names: { default: "Cashier Player Bob" },
      }),
    );

    // 2. Lookup Cashier Card via POST /lookup
    const lookupRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/cashier/lookup`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          kind: "type-a",
          uid: "11223344",
        }),
      }),
      env,
    );
    expect(lookupRes.status).toBe(200);
    const lookupData = (await lookupRes.json()) as any;
    expect(lookupData.profile).toBeDefined();
    expect(lookupData.profile.id).toBe(cashierPlayerId);

    // 3. Start Entry Session via Cashier
    const entryRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/cashier/profiles/${cashierPlayerId}/entry`, {
        method: "POST",
        headers: authHeaders,
      }),
      env,
    );
    expect(entryRes.status).toBe(200);
    const entryData = (await entryRes.json()) as any;
    expect(entryData.session).toBeDefined();
    expect(entryData.session.playerId).toBe(cashierPlayerId);
    const cashierSessionId = entryData.session.id;

    // 4. Cashier Checkout Preview
    const previewRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/cashier/profiles/${cashierPlayerId}/checkout/preview`, {
        method: "POST",
        headers: authHeaders,
      }),
      env,
    );
    expect(previewRes.status).toBe(200);
    const previewData = (await previewRes.json()) as any;
    expect(previewData.settlementPreview).toBeDefined();
    expect(previewData.sessionPreviews).toBeDefined();

    // 5. Cashier Checkout Confirm with external payment (wechat)
    const settleRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/cashier/profiles/${cashierPlayerId}/checkout/confirm`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          method: "wechat",
          previewedAt: previewData.settlementPreview.previewedAt,
          expectedTotal: 0,
          sessionIds: [cashierSessionId],
        }),
      }),
      env,
    );
    expect(settleRes.status).toBe(200);
    const settleData = (await settleRes.json()) as any;
    expect(settleData.playerSettlement).toBeDefined();
    expect(settleData.payment).toBeDefined();
    expect(settleData.payment.method).toBe("wechat");
    expect(settleData.payment.collected).toBe(true);
  });

  it("handles staff queries: players list, player assets, wallet adjustment, and reports summary", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();

    const authHeaders = {
      Authorization: `Bearer ${staffSessionToken}`,
    };

    // Create players
    sqlite.run(
      "INSERT INTO players (shop_id, id, status, created_at) VALUES (?, 'p_staff_test', 'active', CURRENT_TIMESTAMP)",
      [shopId],
    );

    // 1. Staff players list
    const playersRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players`, {
        headers: authHeaders,
      }),
      env,
    );
    expect(playersRes.status).toBe(200);
    const playersData = (await playersRes.json()) as any;
    expect(playersData.players).toBeDefined();
    expect(playersData.players.length).toBeGreaterThanOrEqual(1);
    expect(playersData.players.some((p: any) => p.id === "p_staff_test")).toBe(true);

    // 2. Staff player assets
    const assetsRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players/p_staff_test/assets`, {
        headers: authHeaders,
      }),
      env,
    );
    expect(assetsRes.status).toBe(200);
    const assetsData = (await assetsRes.json()) as any;
    expect(assetsData.holdings).toBeDefined();
    expect(assetsData.ledgerEntries).toBeDefined();

    // 3. Staff wallet adjustment; a replay must return the persisted result
    // without applying the financial mutation twice.
    const walletOperationId = crypto.randomUUID();
    const adjustRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players/p_staff_test/wallet/adjustment`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount: 5000,
          reason: "staff bonus",
          operationId: walletOperationId,
        }),
      }),
      env,
    );
    expect(adjustRes.status).toBe(200);
    const totalSql = "SELECT COALESCE(SUM(quantity),0) AS total FROM asset_holdings WHERE shop_id=? AND player_id='p_staff_test' AND asset_type='currency'";
    const walletBeforeReplay = sqlite.query(totalSql).get(shopId) as { total: number };
    const repeatRes = await app.fetch(new Request(
      `https://prism.test/api/v1/shops/${publicId}/staff/players/p_staff_test/wallet/adjustment`,
      { method: "POST", headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: 5000, reason: "staff bonus", operationId: walletOperationId }) },
    ), env);
    expect(repeatRes.status).toBe(200);
    expect(await repeatRes.json()).toEqual(await adjustRes.json());
    const walletAfterReplay = sqlite.query(totalSql).get(shopId) as { total: number };
    expect(walletAfterReplay.total).toBe(walletBeforeReplay.total);

    // 4. Staff reports summary
    const reportsRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/summary`, {
        headers: authHeaders,
      }),
      env,
    );
    expect(reportsRes.status).toBe(200);
    const reportsData = (await reportsRes.json()) as any;
    expect(reportsData.summary).toBeDefined();
    expect(reportsData.summary.from).toBeDefined();
    expect(reportsData.summary.to).toBeDefined();
  });

  it("handles pricing and asset definition listings", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();

    const authHeaders = {
      Authorization: `Bearer ${staffSessionToken}`,
    };

    // 1. Pricing configs
    const pricingRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/pricing`, {
        headers: authHeaders,
      }),
      env,
    );
    expect(pricingRes.status).toBe(200);
    const pricingData = (await pricingRes.json()) as any;
    expect(pricingData.pricingConfigs).toBeDefined();
    expect(pricingData.pricingConfigs.length).toBeGreaterThanOrEqual(1);

    // 2. Asset definitions
    const assetsRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/assets`, {
        headers: authHeaders,
      }),
      env,
    );
    expect(assetsRes.status).toBe(200);
    const assetsData = (await assetsRes.json()) as any;
    expect(assetsData.assetDefinitions).toBeDefined();
    expect(assetsData.assetDefinitions.length).toBeGreaterThanOrEqual(2);
  });

  it("handles bot integration player resolution and wallet query", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, botToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();

    const botHeaders = {
      Authorization: `Bearer ${botToken}`,
      "Content-Type": "application/json",
    };

    // 1. Resolve or register player by bot identity
    const botRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/integration/players/by-identity/register`, {
        method: "POST",
        headers: botHeaders,
        body: JSON.stringify({
          provider: "qq",
          subject: "88889999",
          displayName: "QQ Player",
        }),
      }),
      env,
    );
    expect(botRes.status).toBe(200);
    const botData = (await botRes.json()) as any;
    expect(botData.player).toBeDefined();
    expect(botData.player.displayName).toBe("QQ Player");

    // Koishi sends nested identity envelopes to both register and resolve.
    // This used to throw on undefined provider in normalizeExternalIdentity,
    // turning every Mahjong join/leave into HTTP 500.
    const koishiRegister = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/integration/players/by-identity/register`, {
        method: "POST",
        headers: botHeaders,
        body: JSON.stringify({
          identity: { provider: " QQ ", subject: " 99998888 " },
          autoRegister: true,
          displayName: "Koishi Mahjong Player",
        }),
      }),
      env,
    );
    expect(koishiRegister.status).toBe(200);
    const koishiData = (await koishiRegister.json()) as any;
    expect(koishiData.player.displayName).toBe("Koishi Mahjong Player");

    const koishiResolve = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/integration/players/by-identity/resolve`, {
        method: "POST",
        headers: botHeaders,
        body: JSON.stringify({ identity: { provider: "qq", subject: "99998888" } }),
      }),
      env,
    );
    expect(koishiResolve.status).toBe(200);
    expect(((await koishiResolve.json()) as any).player.id).toBe(koishiData.player.id);

    // Unexpected input is a domain validation error, never a 500.
    const malformed = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/integration/players/by-identity/register`, {
        method: "POST",
        headers: botHeaders,
        body: JSON.stringify({ identity: { subject: "99998888" } }),
      }),
      env,
    );
    expect(malformed.status).toBe(400);
    expect(((await malformed.json()) as any).error.code).toBe("INVALID_EXTERNAL_IDENTITY");

    // 2. Query wallet by identity
    const walletRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/integration/players/by-identity/wallet`, {
        method: "POST",
        headers: botHeaders,
        body: JSON.stringify({
          provider: "qq",
          subject: "88889999",
        }),
      }),
      env,
    );
    expect(walletRes.status).toBe(200);
    const walletData = (await walletRes.json()) as any;
    expect(walletData.wallet).toBeDefined();
    expect(Array.isArray(walletData.wallet)).toBe(true);
  });

  it("runs Koishi's nested identity flow through real API routes and D1 (resource plans, stop, preview)", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, botToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const prefix = `https://prism.test/api/v1/shops/${publicId}/integration`;
    const identity = { provider: "onebot", subject: "mahjong-guest-1" };
    const secondIdentity = { provider: "telegram", subject: "mahjong-guest-2" };
    const headers = { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" };
    const post = (path: string, body: unknown, auth = headers) =>
      app.fetch(new Request(prefix + path, { method: "POST", headers: auth, body: JSON.stringify(body) }), env);

    try {
      const unauthorized = await post("/players/by-identity/register", { identity }, { ...headers, Authorization: "Bearer wrong-token" });
      expect(unauthorized.status).toBe(403);

      const registered = await post("/players/by-identity/register", {
        identity, displayName: "Koishi Guest", autoRegister: true,
      });
      expect(registered.status).toBe(200);
      const registeredBody = await registered.json() as { player: { id: string; displayName: string } };
      const playerId = registeredBody.player.id;
      expect(registeredBody.player.displayName).toBe("Koishi Guest");

      const entryPlanId = (sqlite.query(
        "SELECT default_pricing_config_id AS id FROM resource_groups WHERE shop_id=? AND id='default'",
      ).get(shopId) as { id: string }).id;
      // The table bills its own plan. It is published before the visit starts,
      // so it belongs to the release the visit is pinned to.
      sqlite.run(
        `INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at)
         SELECT shop_id,'mahjong-table-a',kind,'麻将 A 桌',enabled,status,provider_json,created_at,updated_at
         FROM pricing_configs WHERE shop_id=? AND id=?`,
        [shopId, entryPlanId!],
      );

      // The standalone bot added for the fixture's credential.
      sqlite.run(
        `INSERT INTO shop_bots(shop_id,id,public_id,name,enabled,adapter,token_id,config_json,secret_json,created_at,updated_at)
         VALUES (?,'bot-1','bot-1-pub','bot',1,'koishi','tok_1','{"version":2,"entryPricing":{"mode":"resource_group","targetId":null}}','{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
        [shopId],
      );
      const entry = await post("/players/by-identity/session/start", {
        identity,
      });
      expect(entry.status).toBe(200);
      const entryBody = await entry.json() as { session: { id: string; playerId: string } };
      expect(entryBody.session.playerId).toBe(playerId);

      // Obsolete bots may not start a named Mahjong plan through the login endpoint.
      const named = await post("/players/by-identity/session/start", {
        identity, label: "麻将 A 桌", pricingConfigIds: ["mahjong-table-a"],
      });
      expect(named.status).toBe(400);
      // Only the bot's actual entry pricing binding determines what login starts.
      sqlite.run(
        `UPDATE shop_bots SET config_json = json_set(config_json, '$.entryPricing', json('{"mode":"plan","targetId":"mahjong-table-a"}'))
         WHERE shop_id=? AND id='bot-1'`,
        [shopId],
      );
      const started = await post("/players/by-identity/session/start", { identity });
      expect(started.status).toBe(200);
      const tableBody = await started.json() as { session: { id: string; playerId: string }; created: boolean };
      expect(tableBody.created).toBe(true);
      expect(tableBody.session.playerId).toBe(playerId);
      expect(tableBody.session.id).not.toBe(entryBody.session.id);

      const again = await post("/players/by-identity/session/start", { identity });
      expect(again.status).toBe(200);
      const againBody = await again.json() as { session: { id: string }; created: boolean };
      expect(againBody.session.id).toBe(tableBody.session.id);
      expect(againBody.created).toBe(false);

      const active = await app.fetch(new Request(prefix + "/sessions/active", { headers }), env);
      expect(active.status).toBe(200);
      const activeBody = await active.json() as {
        sessions: Array<{ id: string; playerId: string; label?: string; identities?: Array<{ provider: string; subject: string }> }>;
      };
      expect(activeBody.sessions).toEqual(expect.arrayContaining([
        // Labelled by its plan: there is no default plan to call "entry".
        expect.objectContaining({ id: entryBody.session.id, playerId, label: "标准入场" }),
        expect.objectContaining({ id: tableBody.session.id, playerId, label: "麻将 A 桌" }),
      ]));
      expect(activeBody.sessions.some(s => s.playerId === playerId
        && s.identities?.some(i => i.provider === "onebot" && i.subject === identity.subject))).toBe(true);

      const guest2 = await post("/players/by-identity/register", { identity: secondIdentity, displayName: "Second Guest" });
      expect(guest2.status).toBe(200);
      const forbiddenStop = await post(`/players/by-identity/sessions/${tableBody.session.id}/stop`, { identity: secondIdentity });
      expect([400, 404]).toContain(forbiddenStop.status);
      expect((await forbiddenStop.json() as { error: { code: string } }).error.code).toBe("INTEGRATION_SESSION_NOT_FOUND");
      expect((sqlite.query("SELECT status FROM sessions WHERE shop_id=? AND id=?").get(shopId, tableBody.session.id) as { status: string }).status).toBe("active");

      const leave = await post(`/players/by-identity/sessions/${tableBody.session.id}/stop`, { identity });
      expect(leave.status).toBe(200);
      expect((sqlite.query("SELECT status,payment_status FROM sessions WHERE shop_id=? AND id=?")
        .get(shopId, tableBody.session.id) as { status: string; payment_status: string })).toEqual({
        status: "closed", payment_status: "unpaid",
      });
      expect((sqlite.query("SELECT status FROM sessions WHERE shop_id=? AND id=?")
        .get(shopId, entryBody.session.id) as { status: string }).status).toBe("active");

      sqlite.run("UPDATE shop_billing_settings SET auto_register=0 WHERE shop_id=?", [shopId]);
      const blockedRegistration = await post("/players/by-identity/session/start", {
        identity: { provider: "onebot", subject: "unknown-new-player" },
        autoRegister: true,
      });
      expect([400, 404]).toContain(blockedRegistration.status);
      expect((await blockedRegistration.json() as { error: { code: string } }).error.code)
        .toBe("PLAYER_IDENTITY_NOT_FOUND");

      const preview = await post("/players/by-identity/checkout/preview", { identity });
      expect(preview.status).toBe(200);
      const previewBody = await preview.json() as { settlementPreview?: { playerId: string }; sessionPreviews?: unknown[] };
      expect(previewBody.settlementPreview?.playerId).toBe(playerId);
      expect(previewBody.sessionPreviews?.length).toBeGreaterThanOrEqual(2);
    } finally {
      sqlite.close();
    }
  });

  it("handles platform-binding generation and confirmation via staff and integration", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken, botToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();

    // 1. Create a user and player account
    const bobUserId = "user_bob";
    const bobToken = "token_bob";
    const bobTokenHash = await sha256(bobToken);
    const bobPlayerId = "player_bob";
    const futureExpiry = new Date(Date.now() + 86400000 * 7).toISOString();

    sqlite.run(
      "INSERT INTO users (id, role, created_at, updated_at) VALUES (?, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
      [bobUserId],
    );
    sqlite.run(
      "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('sess_bob', ?, ?, ?, CURRENT_TIMESTAMP)",
      [bobUserId, bobTokenHash, futureExpiry],
    );
    sqlite.run(
      "INSERT INTO players (shop_id, id, status, created_at) VALUES (?, ?, 'active', CURRENT_TIMESTAMP)",
      [shopId, bobPlayerId],
    );
    sqlite.run(
      "INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES (?, ?, ?, CURRENT_TIMESTAMP, 'web-account')",
      [shopId, bobUserId, bobPlayerId],
    );

    // 2. Bob requests a binding code via POST /platform-binding
    const codeRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/platform-binding`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${bobToken}`,
        },
      }),
      env,
    );
    expect(codeRes.status).toBe(200);
    const codeData = (await codeRes.json()) as any;
    expect(codeData.code).toBeDefined();
    expect(codeData.code.length).toBe(8);
    const bindingCode = codeData.code;

    // 3. Confirm platform binding via bot integration
    const confirmRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/integration/platform-binding/confirm`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          code: bindingCode,
          provider: "qq",
          subject: "99887766",
        }),
      }),
      env,
    );
    expect(confirmRes.status).toBe(200);
    const confirmData = (await confirmRes.json()) as any;
    expect(confirmData.playerId).toBe(bobPlayerId);
    expect(confirmData.provider).toBe("qq");
    expect(confirmData.subject).toBe("99887766");

    // 4. The account owns the profile, and the identity sits on that profile
    const bindingRow = sqlite.query(
      `SELECT i.provider, i.subject FROM player_identities a
       JOIN player_identities i ON i.shop_id = a.shop_id AND i.player_id = a.player_id
       WHERE a.shop_id = ? AND a.provider = 'web-account' AND a.subject = ? AND i.provider = 'qq'`,
    ).get(shopId, bobUserId) as { provider: string; subject: string } | null;
    expect(bindingRow).toEqual({ provider: "qq", subject: "99887766" });
  });

  it("lets the shop, never the bot request, decide registration on every bot command", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, botToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    sqlite.run("UPDATE shop_billing_settings SET auto_register=0 WHERE shop_id=?", [shopId]);
    const before = (sqlite.query("SELECT COUNT(*) AS n FROM players WHERE shop_id=?").get(shopId) as { n: number }).n;
    for (const path of ["wallet", "redeem", "history", "assets"]) {
      const res = await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/integration/players/by-identity/${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ identity: { provider: "onebot", subject: `stranger-${path}` }, autoRegister: true, code: "NOPE" }),
      }), env);
      expect(res.status).not.toBe(200);
    }
    const after = (sqlite.query("SELECT COUNT(*) AS n FROM players WHERE shop_id=?").get(shopId) as { n: number }).n;
    expect(after).toBe(before);
    sqlite.close();
  });

  it("lets a bot bind identities and read wallets for a shop where no resource bills", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, botToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const headers = { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" };
    const wallet = () => app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/integration/players/by-identity/wallet`, {
      method: "POST", headers, body: JSON.stringify({ identity: { provider: "onebot", subject: "1" } }),
    }), env);
    const bind = async (user: string) => {
      const token = `token_${user}`;
      sqlite.run("INSERT INTO users (id, role, created_at, updated_at) VALUES (?, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)", [user]);
      sqlite.run("INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, datetime('now','+1 day'), CURRENT_TIMESTAMP)",
        [`sess_${user}`, user, await sha256(token)]);
      const code = await (await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/platform-binding`, {
        method: "POST", headers: { Authorization: `Bearer ${token}` },
      }), env)).json() as { code: string };
      return app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/integration/platform-binding/confirm`, {
        method: "POST", headers, body: JSON.stringify({ code: code.code, provider: "onebot", subject: `qq-${user}` }),
      }), env);
    };
    sqlite.run("UPDATE shop_billing_settings SET entry_pricing_ids_json='[]' WHERE shop_id=?", [shopId]);
    clearShopDependenciesCache();
    // There is no shop-wide billing switch to refuse it.
    expect((await wallet()).status).toBe(200);
    expect((await bind("user_no_billing")).status).toBe(200);
    sqlite.close();
  });

  it("only accepts a changed binding prompt that shows the code", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const url = `https://prism.test/api/v1/shops/${publicId}/settings`;
    const headers = { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" };
    const current = await (await app.fetch(new Request(url, { headers }), env)).json() as Record<string, unknown>;
    // The fixture's legacy contact text has no {code}; untouched, it still saves.
    expect(current).toMatchObject({ botContact: "bot-contact" });
    const save = (patch: Record<string, unknown>) => app.fetch(new Request(url, {
      method: "PUT", headers, body: JSON.stringify({ ...current, ...patch }),
    }), env);
    expect((await save({ locationEnabled: false })).status).toBe(200);
    const missing = await save({ botContact: "加群 123456 后私聊 Bot" });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: { code: "BINDING_PROMPT_CODE_REQUIRED" } });
    expect((await save({ botContact: "在 QQ 群 123456 里发送\n/绑定 {code}" })).status).toBe(200);
    expect(await (await app.fetch(new Request(url, { headers }), env)).json()).toMatchObject({ botContact: "在 QQ 群 123456 里发送\n/绑定 {code}" });
    sqlite.close();
  });

  it("saves the unified location toggle despite stale legacy flags from the settings form", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const url = `https://prism.test/api/v1/shops/${publicId}/settings`;
    const headers = { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" };
    // Imported shops can still contain a mixture of the legacy switches.
    sqlite.run("UPDATE shop_billing_settings SET checkin_geo=1,checkout_geo=0,machine_geo=0 WHERE shop_id=?", [shopId]);
    for (const enabled of [false, true, false]) {
      const current = await (await app.fetch(new Request(url, { headers }), env)).json() as Record<string, unknown>;
      // Match BillingSettings: fetch latest settings, merge only the edited section.
      const response = await app.fetch(new Request(url, {
        method: "PUT", headers, body: JSON.stringify({ ...current, locationEnabled: enabled }),
      }), env);
      expect(response.status).toBe(200);
      const saved = await response.json() as Record<string, unknown>;
      const expected = { locationEnabled: enabled, checkinGeo: enabled, checkoutGeo: enabled, machineGeo: enabled };
      expect(saved).toMatchObject(expected);
      const flags = sqlite.query("SELECT checkin_geo,checkout_geo,machine_geo FROM shop_billing_settings WHERE shop_id=?").get(shopId);
      expect(flags).toEqual({ checkin_geo: +enabled, checkout_geo: +enabled, machine_geo: +enabled });
      const reloaded = await (await app.fetch(new Request(url, { headers }), env)).json();
      expect(reloaded).toMatchObject(expected);
    }
    sqlite.close();
  });

  it("persists independent location flags and RSSI threshold across settings reloads", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const url = `https://prism.test/api/v1/shops/${publicId}/settings`;
    const headers = { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" };
    const current = await (await app.fetch(new Request(url, { headers }), env)).json() as Record<string, unknown>;
    const expected = { checkinGeo: true, checkoutGeo: false, machineGeo: true, locationRssiThreshold: -65 };
    const response = await app.fetch(new Request(url, { method: "PUT", headers,
      body: JSON.stringify({ ...current, ...expected, locationEnabled: undefined }),
    }), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ...expected, locationEnabled: true, locationMode: "gps" });
    expect(await (await app.fetch(new Request(url, { headers }), env)).json()).toMatchObject({ ...expected, locationMode: "gps" });
    sqlite.close();
  });

  for (const invalid of ["pricing", "balance"] as const) {
    it(`allows settings edits with invalid existing ${invalid}, and requires a front-desk resource`, async () => {
      const { db, sqlite, env } = createTestContext();
      const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
      const app = createTestApp();
      const url = `https://prism.test/api/v1/shops/${publicId}/settings`;
      const headers = { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" };
      if (invalid === "pricing") sqlite.run("UPDATE pricing_configs SET enabled=0 WHERE shop_id=?", [shopId]);
      else sqlite.run("UPDATE asset_definitions SET status='archived' WHERE shop_id=? AND type='currency'", [shopId]);
      const current = await (await app.fetch(new Request(url, { headers }), env)).json() as Record<string, unknown>;
      // Settings no longer hold a plan: billing is set on resource groups.
      expect(current).not.toHaveProperty("entryPricingIds");
      expect(current).toMatchObject({ cashierResourceId: "front-desk", billingConfiguration: { ready: invalid === "pricing" } });
      const save = (patch: Record<string, unknown>) => app.fetch(new Request(url, {
        method: "PUT", headers, body: JSON.stringify({ ...current, ...patch }),
      }), env);
      const location = await save({ locationEnabled: false });
      expect(location.status).toBe(200);
      expect(await location.json()).not.toHaveProperty("billingEnabled");
      // The front desk bills through a resource, so it cannot be on without one.
      const noDesk = await save({ cashierResourceId: null });
      expect(noDesk.status).toBe(409);
      expect(await noDesk.json()).toMatchObject({ error: { code: "CASHIER_RESOURCE_REQUIRED" } });
      expect((await save({ cashierResourceId: "missing" })).status).toBe(404);
      expect((await save({ cashierEnabled: false, cashierResourceId: null })).status).toBe(200);
      sqlite.close();
    });
  }

  it("preserves independent legacy geo gates when the unified toggle is omitted", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const config = sqlite.query<{ entry_pricing_ids_json: string }, [string]>(
      "SELECT entry_pricing_ids_json FROM shop_billing_settings WHERE shop_id=?",
    ).get(shopId);
    const response = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/settings`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${staffSessionToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          billingEnabled: true,
          cashierEnabled: true,
          autoRegister: true,
          identityBindingRequired: false,
          checkinGeo: true,
          checkoutGeo: false,
          machineGeo: true,
          entryPricingIds: JSON.parse(config!.entry_pricing_ids_json),
          botContact: "联系 owner@example.test 发送 {code}",
        }),
      }),
      env,
    );
    expect(response.status).toBe(200);
    const flags = sqlite.query<{ checkin_geo: number; checkout_geo: number; machine_geo: number }, [string]>(
      "SELECT checkin_geo,checkout_geo,machine_geo FROM shop_billing_settings WHERE shop_id=?",
    ).get(shopId);
    expect(flags?.checkin_geo).toBe(1);
    expect(flags?.checkout_geo).toBe(0);
    expect(flags?.machine_geo).toBe(1);
  });

  it("lists every checkout of one player, archived ones included, newest first", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    for (const id of ["mine", "other"]) {
      sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES (?,?,'active',CURRENT_TIMESTAMP)", [shopId, id]);
    }
    const checkout = (id: string, player: string, settledAt: string, total: number) =>
      sqlite.run(
        "INSERT INTO player_checkouts(shop_id,id,player_id,subtotal,total,status,settled_at) VALUES (?,?,?,?,?,'settled',?)",
        [shopId, id, player, total, total, settledAt],
      );
    checkout("old", "mine", "2025-01-01T10:00:00.000Z", 1200);
    checkout("new", "mine", "2026-10-01T10:00:00.000Z", 3400);
    checkout("archived", "mine", "2026-06-01T10:00:00.000Z", 500);
    checkout("theirs", "other", "2026-10-02T10:00:00.000Z", 999);
    sqlite.run(
      "INSERT INTO shop_events(shop_id,id,capability,kind,name,origin,player_id,staff_id,payload_json,occurred_at) VALUES (?,'ev_arch_1','shop','signal','checkout.archived','staff','mine','staff','{\"checkoutId\":\"archived\"}',CURRENT_TIMESTAMP)",
      [shopId],
    );
    const headers = { Authorization: `Bearer ${staffSessionToken}` };
    const list = async (query: string) => {
      const response = await app.fetch(
        new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players/mine/checkouts${query}`, { headers }), env,
      );
      expect(response.status).toBe(200);
      return await response.json() as { records: { checkoutId: string; total: number; archived: boolean }[]; page: { hasMore: boolean } };
    };
    const all = await list("");
    expect(all.records.map((record) => [record.checkoutId, record.total, record.archived])).toEqual([
      ["new", 34, false], ["archived", 5, true], ["old", 12, false],
    ]);
    expect(all.page.hasMore).toBe(false);
    const first = await list("?limit=2");
    expect(first.records.map((record) => record.checkoutId)).toEqual(["new", "archived"]);
    expect(first.page.hasMore).toBe(true);
    expect((await list("?limit=2&offset=2")).records.map((record) => record.checkoutId)).toEqual(["old"]);
  });

  it("rejects invalid checkout report ranges and archive filters with stable error codes", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const base = `https://prism.test/api/v1/shops/${publicId}/staff/reports/checkouts`;
    const headers = { Authorization: `Bearer ${staffSessionToken}` };
    const invalidRange = await app.fetch(
      new Request(`${base}?from=invalid&to=2026-10-01T00:00:00.000Z`, { headers }), env,
    );
    expect(invalidRange.status).toBe(400);
    const badRange = await invalidRange.json() as { error: { code: string } };
    expect(badRange.error.code).toBe("INVALID_REPORT_RANGE");
    const invalidFilter = await app.fetch(
      new Request(`${base}?from=2026-10-01T00:00:00.000Z&to=2026-10-02T00:00:00.000Z&archive=unknown`, { headers }), env,
    );
    expect(invalidFilter.status).toBe(400);
    const badFilter = await invalidFilter.json() as { error: { code: string } };
    expect(badFilter.error.code).toBe("INVALID_REPORT_FILTER");
  });

  it("computes timezone-aware dashboard analytics, excludes archived checkouts, and allows viewer read access", async () => {
    const { db, sqlite, env } = createTestContext();
    const { shopId, publicId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();

    // Viewer user for RBAC read check
    const viewerUserId = "user_viewer_analytics";
    const viewerToken = "viewer-session-token-analytics";
    sqlite.run(
      "INSERT INTO users (id, role, created_at, updated_at) VALUES (?, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
      [viewerUserId],
    );
    sqlite.run(
      "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES ('sess_viewer', ?, ?, datetime('now', '+7 days'))",
      [viewerUserId, await sha256(viewerToken)],
    );
    sqlite.run(
      "INSERT INTO shop_members (id, shop_id, user_id, role, permissions_json) VALUES ('sm_viewer', ?, ?, 'staff', '[\"reports.read\",\"players.read\"]')",
      [shopId, viewerUserId],
    );
    sqlite.run(
      "INSERT INTO staff_users (shop_id, id, username, display_name, password_hash, password_salt, role, status, created_at, updated_at) VALUES (?, 'st_viewer', 'viewer1', 'Viewer One', 'hash', 'salt', 'viewer', 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
      [shopId],
    );
    sqlite.run(
      "INSERT INTO shop_staff_accounts (shop_id, user_id, staff_id) VALUES (?, ?, 'st_viewer')",
      [shopId, viewerUserId],
    );

    // Shop uses Asia/Shanghai (+08:00). Let's anchor relative to today's date in Asia/Shanghai.
    const { formatLocalDate, addLocalDays, parseLocalDateTime } = await import("@prism/core");
    const todayLocal = formatLocalDate(new Date(), "Asia/Shanghai");
    const yesterdayLocal = addLocalDays(todayLocal, -1);
    const prevPeriodLocal = addLocalDays(todayLocal, -9);

    // Explicitly create an instant at local 01:30 today (which is 17:30Z yesterday in UTC!).
    const todayEarlyUtc = new Date(parseLocalDateTime(todayLocal, "01:30", "Asia/Shanghai").getTime()).toISOString();
    const todayNoonUtc = new Date(parseLocalDateTime(todayLocal, "12:00", "Asia/Shanghai").getTime()).toISOString();
    const yesterdayAfternoonUtc = new Date(parseLocalDateTime(yesterdayLocal, "15:00", "Asia/Shanghai").getTime()).toISOString();
    const prevPeriodNoonUtc = new Date(parseLocalDateTime(prevPeriodLocal, "12:00", "Asia/Shanghai").getTime()).toISOString();

    sqlite.run(
      "INSERT INTO players(shop_id,id,status,created_at) VALUES (?,?,'active',?)",
      [shopId, "p_a", todayEarlyUtc],
    );
    sqlite.run(
      "INSERT INTO players(shop_id,id,status,created_at) VALUES (?,?,'active',?)",
      [shopId, "p_b", yesterdayAfternoonUtc],
    );

    // Sessions for visit and hourly distribution
    sqlite.run(
      "INSERT INTO sessions(shop_id,id,player_id,started_at,ended_at,status,payment_status) VALUES (?,?,?,?,?,'closed','paid')",
      [shopId, "s_1", "p_a", todayEarlyUtc, todayNoonUtc],
    );
    sqlite.run(
      "INSERT INTO sessions(shop_id,id,player_id,started_at,ended_at,status,payment_status) VALUES (?,?,?,?,?,'closed','paid')",
      [shopId, "s_archived", "p_a", todayEarlyUtc, todayNoonUtc],
    );
    sqlite.run(
      "INSERT INTO sessions(shop_id,id,player_id,started_at,ended_at,status,payment_status) VALUES (?,?,?,?,?,'closed','paid')",
      [shopId, "s_today_2", "p_b", todayNoonUtc, new Date(Date.parse(todayNoonUtc) + 60 * 60_000).toISOString()],
    );
    sqlite.run(
      "INSERT INTO sessions(shop_id,id,player_id,started_at,ended_at,status,payment_status) VALUES (?,?,?,?,?,'closed','paid')",
      [shopId, "s_2", "p_b", yesterdayAfternoonUtc, new Date(Date.parse(yesterdayAfternoonUtc) + 60 * 60_000).toISOString()],
    );
    sqlite.run(
      "INSERT INTO sessions(shop_id,id,player_id,started_at,ended_at,status,payment_status) VALUES (?,?,?,?,?,'closed','paid')",
      [shopId, "s_prev", "p_b", prevPeriodNoonUtc, new Date(Date.parse(prevPeriodNoonUtc) + 30 * 60_000).toISOString()],
    );

    // Checkouts: today balance (25.00), today wechat (15.00), today archived (99.00), yesterday cash (10.00), previous period balance (40.00)
    const addCheckout = (id: string, playerId: string, sessionId: string, cents: number, settledAt: string) => {
      sqlite.run(
        "INSERT INTO player_checkouts(shop_id,id,player_id,subtotal,total,status,settled_at) VALUES (?,?,?,?,?,'settled',?)",
        [shopId, id, playerId, cents, cents, settledAt],
      );
      sqlite.run(
        "INSERT INTO settlements(shop_id,id,session_id,checkout_id,subtotal,total,status,settled_at) VALUES (?,?,?,?,?,?,'settled',?)",
        [shopId, `st_${id}`, sessionId, id, cents, cents, settledAt],
      );
    };
    addCheckout("co_today_1", "p_a", "s_1", 2500, todayEarlyUtc);
    addCheckout("co_today_2", "p_b", "s_today_2", 1500, todayNoonUtc);
    sqlite.run(
      "UPDATE player_checkouts SET cashier_staff_id='staff_1',cashier_method='wechat',cashier_collected_at=? WHERE shop_id=? AND id='co_today_2'",
      [todayNoonUtc, shopId],
    );
    addCheckout("co_archived", "p_a", "s_archived", 9900, todayNoonUtc);
    sqlite.run(
      "INSERT INTO shop_events(shop_id,id,capability,kind,name,origin,player_id,staff_id,payload_json,occurred_at) VALUES (?,'ev_arch_2','shop','signal','checkout.archived','staff','p_a','staff_1','{\"checkoutId\":\"co_archived\"}',CURRENT_TIMESTAMP)",
      [shopId],
    );
    addCheckout("co_yesterday", "p_b", "s_2", 1000, yesterdayAfternoonUtc);
    sqlite.run(
      "UPDATE player_checkouts SET cashier_staff_id='staff_1',cashier_method='cash',cashier_collected_at=? WHERE shop_id=? AND id='co_yesterday'",
      [yesterdayAfternoonUtc, shopId],
    );
    addCheckout("co_prev", "p_b", "s_prev", 4000, prevPeriodNoonUtc);

    // Device operations & asset grants
    sqlite.run(
      "INSERT INTO device_operations(shop_id,id,device_id,capability,action,player_id,status,counts_as_play,requested_at) VALUES (?,'op_1','cab_1','coin','coin','p_a','succeeded',1,?)",
      [shopId, todayEarlyUtc],
    );
    sqlite.run(
      "INSERT INTO device_operations(shop_id,id,device_id,capability,action,player_id,status,counts_as_play,requested_at) VALUES (?,'op_2','cab_1','hinata_io','aime.scan','p_a','succeeded',1,?)",
      [shopId, todayNoonUtc],
    );
    sqlite.run(
      "INSERT INTO device_operations(shop_id,id,device_id,capability,action,player_id,status,counts_as_play,requested_at) VALUES (?,'op_3','cab_2','coin','coin','p_b','failed',1,?)",
      [shopId, yesterdayAfternoonUtc],
    );
    sqlite.run(
      `INSERT INTO shop_events(shop_id,id,capability,kind,name,origin,player_id,payload_json,occurred_at,effects_json) VALUES (?,'ale_1','shop','signal','wallet.adjusted','platform','p_a','{}',?,'[{"kind":"asset","assetType":"currency","assetCode":"paid","delta":5000,"reason":"topup"}]')`,
      [shopId, todayEarlyUtc],
    );

    // 1. Rejects invalid days
    const badDaysRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/analytics?days=10`, {
        headers: { Authorization: `Bearer ${staffSessionToken}` },
      }),
      env,
    );
    expect(badDaysRes.status).toBe(400);

    // 2. Viewer read succeeds and returns exact timezone-bucketed analytics
    const res = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/analytics?days=7`, {
        headers: { Authorization: `Bearer ${viewerToken}` },
      }),
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { analytics: any };
    const { analytics } = body;

    expect(analytics.range.days).toBe(7);
    expect(analytics.range.startDate).toBe(addLocalDays(todayLocal, -6));
    expect(analytics.range.endDate).toBe(todayLocal);
    expect(analytics.daily).toHaveLength(7);

    // Today revenue excludes archived 99.00 -> 25 + 15 = 40
    expect(analytics.today.revenueTotal).toBe(40);
    expect(analytics.today.yesterdayRevenueTotal).toBe(10);
    expect(analytics.today.checkoutCount).toBe(2);
    expect(analytics.today.yesterdayCheckoutCount).toBe(1);
    expect(analytics.today.visitCount).toBe(2);
    expect(analytics.today.yesterdayVisitCount).toBe(1);
    expect(analytics.today.newPlayerCount).toBe(1);
    expect(analytics.today.coinCount).toBe(1);

    // Period totals (7 days) vs previous 7 days
    expect(analytics.period.revenueTotal).toBe(50);
    expect(analytics.period.previousRevenueTotal).toBe(40);
    expect(analytics.period.checkoutCount).toBe(3);
    expect(analytics.period.previousCheckoutCount).toBe(1);
    expect(analytics.period.visitCount).toBe(3);
    expect(analytics.period.uniquePlayerCount).toBe(2);
    expect(analytics.period.newPlayerCount).toBe(2);
    expect(analytics.period.coinCount).toBe(2);
    expect(analytics.period.assetGrantCount).toBe(1);

    // Local 01:30, 12:00 & 15:00 in Asia/Shanghai
    expect(analytics.hourlyVisits[1]).toBe(1);
    expect(analytics.hourlyVisits[12]).toBe(1);
    expect(analytics.hourlyVisits[15]).toBe(1);

    const todayPoint = analytics.daily.find((d: any) => d.date === todayLocal);
    expect(todayPoint).toEqual({ date: todayLocal, revenue: 40, checkouts: 2, visits: 2, coins: 1 });

    expect(analytics.paymentMethods).toEqual([
      { method: "balance", revenue: 25, count: 1 },
      { method: "wechat", revenue: 15, count: 1 },
      { method: "cash", revenue: 10, count: 1 },
    ]);

    // Failed op_3 excluded from topDevices
    expect(analytics.topDevices).toMatchObject([
      { deviceId: "cab_1", operations: 2, coins: 1, swipes: 1, visits: 0 },
    ]);

    // 3. Custom local date range (e.g. single yesterday day) scopes period, daily, and paymentMethods accurately
    const customRes = await app.fetch(
      new Request(
        `https://prism.test/api/v1/shops/${publicId}/staff/reports/analytics?startDate=${yesterdayLocal}&endDate=${yesterdayLocal}`,
        { headers: { Authorization: `Bearer ${viewerToken}` } },
      ),
      env,
    );
    expect(customRes.status).toBe(200);
    const { analytics: customAnalytics } = (await customRes.json()) as { analytics: any };
    expect(customAnalytics.range.days).toBe(1);
    expect(customAnalytics.range.startDate).toBe(yesterdayLocal);
    expect(customAnalytics.range.endDate).toBe(yesterdayLocal);
    expect(customAnalytics.daily).toHaveLength(1);
    expect(customAnalytics.period.revenueTotal).toBe(10);
    expect(customAnalytics.period.checkoutCount).toBe(1);
    expect(customAnalytics.today.revenueTotal).toBe(0);
    expect(customAnalytics.paymentMethods).toEqual([{ method: "cash", revenue: 10, count: 1 }]);

    const sourceRes = await app.fetch(new Request(
      `https://prism.test/api/v1/shops/${publicId}/staff/reports/analytics?source=1&startDate=${yesterdayLocal}&endDate=${yesterdayLocal}`,
      { headers: { Authorization: `Bearer ${viewerToken}` } },
    ), env);
    expect(sourceRes.status).toBe(200);
    const { source } = await sourceRes.json() as { source: import("@prism/application").StaffReportsAnalyticsSource };
    expect(source.range.startDate).toBe(yesterdayLocal);
    expect(source.checkoutRows.filter(row => row.settled_at >= source.range.from).reduce((sum, row) => sum + row.total, 0)).toBe(1000);
    expect(source.sessionRows.every(row => "ended_at" in row)).toBe(true);

    const settingsUrl = `https://prism.test/api/v1/shops/${publicId}/staff/players/p_b/report-settings`;
    const deniedSettings = await app.fetch(new Request(settingsUrl, { method: "PUT", headers: { Authorization: `Bearer ${viewerToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ excluded: true }) }), env);
    expect(deniedSettings.status).toBe(403);
    const writeSettings = await app.fetch(new Request(settingsUrl, { method: "PUT", headers: { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ excluded: true }) }), env);
    expect(writeSettings.status).toBe(200);
    const persisted = await app.fetch(new Request(settingsUrl, { headers: { Authorization: `Bearer ${viewerToken}` } }), env);
    expect(await persisted.json() as { excluded: boolean; isStaff: boolean }).toEqual({ excluded: true, isStaff: false });
    await app.fetch(new Request(settingsUrl, { method: "PUT", headers: { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ excluded: false }) }), env);
    sqlite.run("INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES (?,?,?,CURRENT_TIMESTAMP, 'web-account')", [shopId, viewerUserId, "p_a"]);
    const optionsRes = await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/player-options`, { headers: { Authorization: `Bearer ${viewerToken}` } }), env);
    expect(optionsRes.status).toBe(200);
    const options = await optionsRes.json() as { players: { id: string; isStaff: boolean }[] };
    expect(options.players.find(p => p.id === "p_a")?.isStaff).toBe(true);
    expect(options.players.find(p => p.id === "p_b")?.isStaff).toBe(false);
    const exclusions = encodeURIComponent(JSON.stringify(["p_a"]));
    const filteredRes = await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/analytics?source=1&days=7&excludePlayers=${exclusions}`, { headers: { Authorization: `Bearer ${viewerToken}` } }), env);
    const filtered = await filteredRes.json() as { source: import("@prism/application").StaffReportsAnalyticsSource };
    expect(filteredRes.status).toBe(200);
    expect(filtered.source.checkoutRows.every(r => r.player_id !== "p_a")).toBe(true);
    expect(filtered.source.sessionRows.every(r => r.player_id !== "p_a")).toBe(true);
    expect(filtered.source.assetGrantCount).toBe(0);
    const from = parseLocalDateTime(addLocalDays(todayLocal, -6), "00:00", "Asia/Shanghai").toISOString();
    const to = parseLocalDateTime(addLocalDays(todayLocal, 1), "00:00", "Asia/Shanghai").toISOString();
    const recordsRes = await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/checkouts?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&excludePlayers=${exclusions}&limit=1`, { headers: { Authorization: `Bearer ${viewerToken}` } }), env);
    const records = await recordsRes.json() as { records: { playerId: string }[]; page: { hasMore: boolean } };
    expect(recordsRes.status).toBe(200);
    expect(records.records).toHaveLength(1);
    expect(records.records[0]?.playerId).toBe("p_b");
    expect(records.page.hasMore).toBe(true);
    const page2Res = await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/checkouts?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&excludePlayers=${exclusions}&limit=1&offset=1`, { headers: { Authorization: `Bearer ${viewerToken}` } }), env);
    const page2 = await page2Res.json() as typeof records;
    expect(page2.records).toHaveLength(1);
    expect(page2.records[0]?.playerId).toBe("p_b");
    expect(page2.page.hasMore).toBe(false);
    const allRecordsRes = await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/checkouts?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&archive=all`, { headers: { Authorization: `Bearer ${viewerToken}` } }), env);
    const allRecords = await allRecordsRes.json() as { records: { playerId: string; archived: boolean }[] };
    expect(allRecords.records.some(r => r.playerId === "p_a")).toBe(true);
    expect(allRecords.records.some(r => r.archived)).toBe(true);

    expect(filtered.source.operationRows).toHaveLength(1);
    expect(filtered.source.operationRows[0]?.device_id).toBe("cab_2");
    const invalidFilter = await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/analytics?source=1&excludePlayers=invalid`, { headers: { Authorization: `Bearer ${viewerToken}` } }), env);
    expect(invalidFilter.status).toBe(400);

    // 4. Reject invalid or over-long custom ranges with 400 INVALID_REPORT_RANGE
    for (const qs of [
      `startDate=${yesterdayLocal}`,
      `startDate=${todayLocal}&endDate=${yesterdayLocal}`,
      `startDate=2026-02-30&endDate=2026-03-01`,
      `startDate=2025-01-01&endDate=2026-06-01`,
    ]) {
      const invalidRes = await app.fetch(
        new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/analytics?${qs}`, {
          headers: { Authorization: `Bearer ${viewerToken}` },
        }),
        env,
      );
      expect(invalidRes.status).toBe(400);
    }
  });

  it("clips forgotten checkouts at the 12h stay cap, computes medians, and ranks devices", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();

    const { formatLocalDate, parseLocalDateTime } = await import("@prism/core");
    const now = new Date();
    const todayLocal = formatLocalDate(now, "Asia/Shanghai");
    const todayStartMs = parseLocalDateTime(todayLocal, "10:00", "Asia/Shanghai").getTime();
    const isoAt = (ms: number) => new Date(ms).toISOString();

    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES (?,?,'active',?)", [shopId, "p_norm", isoAt(todayStartMs - 86_400_000)]);
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES (?,?,'active',?)", [shopId, "p_zomb", isoAt(todayStartMs - 5 * 86_400_000)]);
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES (?,?,'active',?)", [shopId, "p_short", isoAt(todayStartMs - 86_400_000)]);

    // 1) Normal 90m session with a coin at +40m and a valid resource.visited at +45m -> 90m effective, 0 inactive
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,ended_at,status,payment_status) VALUES (?,?,?,?,?,'closed','paid')", [shopId, "s_norm", "p_norm", isoAt(todayStartMs), isoAt(todayStartMs + 90 * 60_000)]);
    sqlite.run("INSERT INTO device_operations(shop_id,id,device_id,capability,action,player_id,status,counts_as_play,requested_at) VALUES (?,'op_norm','cab_high','coin','coin','p_norm','succeeded',1,?)", [shopId, isoAt(todayStartMs + 40 * 60_000)]);
    sqlite.run("INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,origin,player_id,payload_json,occurred_at,via) VALUES (?,'ev_visit','cab_high','shop','signal','resource.visited','platform','p_norm','{}',?,'page')", [shopId, isoAt(todayStartMs + 45 * 60_000)]);
    sqlite.run("INSERT INTO player_checkouts(shop_id,id,player_id,subtotal,total,status,settled_at) VALUES (?,?,?,?,?,'settled',?)", [shopId, "co_norm", "p_norm", 3000, 3000, isoAt(todayStartMs + 90 * 60_000)]);
    sqlite.run("INSERT INTO settlements(shop_id,id,session_id,checkout_id,subtotal,total,status,settled_at) VALUES (?,?,?,?,?,?,'settled',?)", [shopId, "st_norm", "s_norm", "co_norm", 3000, 3000, isoAt(todayStartMs + 90 * 60_000)]);

    // 2) Forgotten 50h (3000m) session starting 2 days ago (events don't matter any more) -> 720m effective (12h cap), 2280m inactive
    const zombEndMs = todayStartMs + 60 * 60_000;
    const zombStartMs = zombEndMs - 50 * 60 * 60_000;
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,ended_at,status,payment_status) VALUES (?,?,?,?,?,'closed','paid')", [shopId, "s_zomb", "p_zomb", isoAt(zombStartMs), isoAt(zombEndMs)]);
    sqlite.run(
      "INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,origin,player_id,payload_json,occurred_at) VALUES (?,'ev_card','cab_low','hinata_io','signal','card.consumed','device','p_zomb','{}',?)",
      [shopId, isoAt(zombStartMs + 30 * 60_000)],
    );
    sqlite.run(
      "INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,origin,player_id,staff_id,payload_json,occurred_at) VALUES (?,'ev_settle',NULL,'shop','signal','checkout.settled','platform','p_zomb',NULL,'{}',?)",
      [shopId, isoAt(zombEndMs - 5 * 60_000)],
    );
    sqlite.run(
      "INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,origin,player_id,staff_id,payload_json,occurred_at) VALUES (?,'ev_staff',NULL,'shop','signal','wallet.adjusted','platform','p_zomb','staff_1','{}',?)",
      [shopId, isoAt(zombEndMs - 2 * 60_000)],
    );
    sqlite.run("INSERT INTO player_checkouts(shop_id,id,player_id,subtotal,total,status,settled_at) VALUES (?,?,?,?,?,'settled',?)", [shopId, "co_zomb", "p_zomb", 12000, 12000, isoAt(zombEndMs)]);
    sqlite.run("INSERT INTO settlements(shop_id,id,session_id,checkout_id,subtotal,total,status,settled_at) VALUES (?,?,?,?,?,?,'settled',?)", [shopId, "st_zomb", "s_zomb", "co_zomb", 12000, 12000, isoAt(zombEndMs)]);

    // 3) Short 30m session with zero events -> 30m effective, 0 inactive
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,ended_at,status,payment_status) VALUES (?,?,?,?,?,'closed','paid')", [shopId, "s_short", "p_short", isoAt(todayStartMs), isoAt(todayStartMs + 30 * 60_000)]);
    sqlite.run("INSERT INTO player_checkouts(shop_id,id,player_id,subtotal,total,status,settled_at) VALUES (?,?,?,?,?,'settled',?)", [shopId, "co_short", "p_short", 1500, 1500, isoAt(todayStartMs + 30 * 60_000)]);
    sqlite.run("INSERT INTO settlements(shop_id,id,session_id,checkout_id,subtotal,total,status,settled_at) VALUES (?,?,?,?,?,?,'settled',?)", [shopId, "st_short", "s_short", "co_short", 1500, 1500, isoAt(todayStartMs + 30 * 60_000)]);

    // Operations for Top Devices: cab_high (3 coins), cab_low (1 coin, 5 swipes), cab_zero (4 swipes, 0 coins)
    for (let i = 0; i < 2; i += 1) {
      sqlite.run("INSERT INTO device_operations(shop_id,id,device_id,capability,action,player_id,status,counts_as_play,requested_at) VALUES (?,?, 'cab_high','coin','coin','p_norm','succeeded',1,?)", [shopId, `op_hi_${i}`, isoAt(todayStartMs + (41 + i) * 60_000)]);
    }
    sqlite.run("INSERT INTO device_operations(shop_id,id,device_id,capability,action,player_id,status,counts_as_play,requested_at) VALUES (?,'op_lo_c','cab_low','coin','coin','p_short','succeeded',1,?)", [shopId, isoAt(todayStartMs + 5 * 60_000)]);
    for (let i = 0; i < 5; i += 1) {
      sqlite.run("INSERT INTO device_operations(shop_id,id,device_id,capability,action,player_id,status,counts_as_play,requested_at) VALUES (?,?, 'cab_low','hinata_io','aime.scan','p_short','succeeded',1,?)", [shopId, `op_lo_s_${i}`, isoAt(todayStartMs + (6 + i) * 60_000)]);
    }
    for (let i = 0; i < 4; i += 1) {
      sqlite.run("INSERT INTO device_operations(shop_id,id,device_id,capability,action,player_id,status,counts_as_play,requested_at) VALUES (?,?, 'cab_zero','hinata_io','aime.scan','p_norm','succeeded',1,?)", [shopId, `op_zr_s_${i}`, isoAt(todayStartMs + (10 + i) * 60_000)]);
    }
    // Physical reader card.consumed (operation_id IS NULL) counts in swipes, while virtual op-linked card.consumed does not double-count
    for (let i = 0; i < 3; i += 1) {
      sqlite.run("INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,operation_id,origin,player_id,payload_json,occurred_at) VALUES (?,?,'cab_zero','hinata_io','signal','card.consumed',NULL,'device','p_norm','{}',?)", [shopId, `ev_zr_phy_${i}`, isoAt(todayStartMs + (15 + i) * 60_000)]);
    }
    sqlite.run("INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,operation_id,origin,player_id,payload_json,occurred_at) VALUES (?,'ev_zr_virt','cab_zero','hinata_io','signal','card.consumed','op_zr_s_0','device','p_norm','{}',?)", [shopId, isoAt(todayStartMs + 10 * 60_000)]);
    // Valid resource link visits (both linked and unlinked) feed the heat ranking without inflating hardware operations
    sqlite.run("INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,origin,player_id,payload_json,occurred_at,via) VALUES (?,'ev_qr_1','qr_entry','shop','signal','resource.visited','platform','p_short','{}',?,'page')", [shopId, isoAt(todayStartMs + 50 * 60_000)]);
    sqlite.run("INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,origin,player_id,payload_json,occurred_at,via) VALUES (?,'ev_qr_2','qr_entry','shop','signal','resource.visited','platform',NULL,'{\"userId\":\"u_unlinked\"}',?,'page')", [shopId, isoAt(todayStartMs + 51 * 60_000)]);

    const [analyticsRes, sourceRes] = await Promise.all([
      app.fetch(
        new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/analytics?days=7`, {
          headers: { Authorization: `Bearer ${staffSessionToken}` },
        }),
        env,
      ),
      app.fetch(
        new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/analytics?source=1&days=7`, {
          headers: { Authorization: `Bearer ${staffSessionToken}` },
        }),
        env,
      ),
    ]);
    expect(analyticsRes.status).toBe(200);
    expect(sourceRes.status).toBe(200);

    const { analytics } = (await analyticsRes.json()) as { analytics: any };
    const { source } = (await sourceRes.json()) as { source: import("@prism/application").StaffReportsAnalyticsSource };

    // The fact batch carries the cap, and no per-session activity lookups.
    expect(source.stayCapHours).toBe(12);
    expect(source.sessionRows.find((r) => r.checkout_id === "co_zomb")).not.toHaveProperty("last_event_at");

    // Effective durations: [30, 90, 720] -> median 90 (the outlier doesn't move it), avg 280; inactive: 2280 across 1 checkout
    expect(analytics.period.medianDurationMinutes).toBe(90);
    expect(analytics.period.avgDurationMinutes).toBe(280);
    expect(analytics.period.totalEffectiveDurationMinutes).toBe(840);
    expect(analytics.period.totalInactiveDurationMinutes).toBe(2280);
    expect(analytics.period.inactiveCheckoutCount).toBe(1);
    expect(analytics.period.medianTicket).toBe(30);
    expect(analytics.period.avgTicket).toBe(55);

    // Top devices sorted strictly by coins descending, excluding 0-coin devices
    expect(analytics.topDevices).toMatchObject([
      { deviceId: "cab_high", operations: 3, coins: 3, swipes: 0, visits: 1 },
      { deviceId: "cab_low", operations: 7, coins: 1, swipes: 6, visits: 0 },
    ]);
    // Heat folds each player's signals within 3 minutes into one play: cab_high's coin burst + visit = 2 plays,
    // cab_low's coin + swipes from p_short (2) plus p_zomb's physical card (1) = 3 plays by 2 players.
    expect(analytics.topDevicesByHeat.map((d: { deviceId: string; plays: number; players: number }) => [d.deviceId, d.plays, d.players])).toEqual([
      ["cab_low", 3, 2],
      ["cab_zero", 3, 1],
      ["cab_high", 2, 1],
      ["qr_entry", 2, 1],
    ]);
  });

  it("counts stays in full up to the shop's configurable cap", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const headers = { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" };
    const { formatLocalDate, parseLocalDateTime } = await import("@prism/core");
    const startMs = parseLocalDateTime(formatLocalDate(new Date(Date.now() - 86_400_000), "Asia/Shanghai"), "10:00", "Asia/Shanghai").getTime();
    const isoAt = (ms: number) => new Date(ms).toISOString();

    // A 5h stay, e.g. one mahjong table round on the platform and then arcade games it never sees.
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES (?,?,'active',?)", [shopId, "p_desk", isoAt(startMs - 86_400_000)]);
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,ended_at,status,payment_status) VALUES (?,?,?,?,?,'closed','paid')", [shopId, "s_desk", "p_desk", isoAt(startMs), isoAt(startMs + 5 * 3_600_000)]);
    sqlite.run("INSERT INTO player_checkouts(shop_id,id,player_id,subtotal,total,status,settled_at) VALUES (?,?,?,?,?,'settled',?)", [shopId, "co_desk", "p_desk", 9000, 9000, isoAt(startMs + 5 * 3_600_000)]);
    sqlite.run("INSERT INTO settlements(shop_id,id,session_id,checkout_id,subtotal,total,status,settled_at) VALUES (?,?,?,?,?,?,'settled',?)", [shopId, "st_desk", "s_desk", "co_desk", 9000, 9000, isoAt(startMs + 5 * 3_600_000)]);

    const period = async () => {
      const res = await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/analytics?days=7`, { headers }), env);
      expect(res.status).toBe(200);
      return ((await res.json()) as { analytics: { period: { medianDurationMinutes: number; totalInactiveDurationMinutes: number } } }).analytics.period;
    };
    const settingsUrl = `https://prism.test/api/v1/shops/${publicId}/staff/reports/settings`;

    // Default 12h cap: the whole stay is effective.
    expect((await (await app.fetch(new Request(settingsUrl, { headers }), env)).json()) as unknown).toEqual({ settings: { stayCapHours: 12 } });
    expect(await period()).toMatchObject({ medianDurationMinutes: 300, totalInactiveDurationMinutes: 0 });

    // The shop lowers the cap to 2h: the rest becomes inactive time.
    const put = await app.fetch(new Request(settingsUrl, { method: "PUT", headers, body: JSON.stringify({ stayCapHours: 2 }) }), env);
    expect(put.status).toBe(200);
    expect(await period()).toMatchObject({ medianDurationMinutes: 120, totalInactiveDurationMinutes: 180 });

    // The source batch carries the cap so the History page computes the same.
    const source = await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/staff/reports/analytics?source=1&days=7`, { headers }), env);
    expect(((await source.json()) as { source: { stayCapHours: number } }).source.stayCapHours).toBe(2);

    // Out-of-range values are rejected.
    const bad = await app.fetch(new Request(settingsUrl, { method: "PUT", headers, body: JSON.stringify({ stayCapHours: 0 }) }), env);
    expect(bad.status).toBe(422);
    sqlite.close();
  });

  it("supports binding multiple same-provider identities, propagates displayName, and converts identities safely", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken, botToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const futureExpiry = new Date(Date.now() + 86400000 * 7).toISOString();

    for (const [uid, token, playerId, name] of [
      ["u_multi", "tok_multi", "p_multi", "多号玩家"],
      ["u_other", "tok_other", "p_other", "其他玩家"],
    ] as const) {
      sqlite.run("INSERT INTO users (id, role, created_at, updated_at) VALUES (?, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)", [uid]);
      sqlite.run("INSERT INTO auth_sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)", [`sess_${uid}`, uid, await sha256(token), futureExpiry]);
      sqlite.run("INSERT INTO players (shop_id, id, status, created_at) VALUES (?, ?, 'active', CURRENT_TIMESTAMP)", [shopId, playerId]);
      sqlite.run("INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES (?, ?, ?, CURRENT_TIMESTAMP, 'web-account')", [shopId, uid, playerId]);
    }

    const genCode = async (token: string) => {
      const res = await app.fetch(
        new Request(`https://prism.test/api/v1/shops/${publicId}/platform-binding`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        }),
        env,
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as { code: string }).code;
    };

    const confirm = (body: Record<string, unknown>) =>
      app.fetch(
        new Request(`https://prism.test/api/v1/shops/${publicId}/integration/platform-binding/confirm`, {
          method: "POST",
          headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        env,
      );

    // 1. Bind two different onebot accounts with displayNames to the same user/player
    const code1 = await genCode("tok_multi");
    const res1 = await confirm({ code: code1, provider: "onebot", subject: "10002", displayName: "二号QQ" });
    expect(res1.status).toBe(200);

    const code2 = await genCode("tok_multi");
    const res2 = await confirm({ code: code2, provider: "onebot", subject: "10001", displayName: "一号QQ" });
    expect(res2.status).toBe(200);

    // 2. GET /platform-binding lists both bindings sorted by (provider, subject) with displayNames
    const bindingsRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/platform-binding`, {
        headers: { Authorization: `Bearer tok_multi` },
      }),
      env,
    );
    expect(bindingsRes.status).toBe(200);
    const bindingsBody = (await bindingsRes.json()) as {
      bindings: Array<{ playerId: string; provider: string; subject: string; displayName?: string }>;
    };
    expect(bindingsBody.bindings.map((b) => [b.provider, b.subject, b.displayName])).toEqual([
      ["onebot", "10001", "一号QQ"],
      ["onebot", "10002", "二号QQ"],
    ]);

    // 3. GET /staff/players propagates displayName on onebot identities
    const staffPlayersRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players`, {
        headers: { Authorization: `Bearer ${staffSessionToken}` },
      }),
      env,
    );
    expect(staffPlayersRes.status).toBe(200);
    const staffPlayersBody = (await staffPlayersRes.json()) as {
      players: Array<{ id: string; identities: Array<{ provider: string; subject: string; displayName?: string }> }>;
    };
    const multiPlayer = staffPlayersBody.players.find((p) => p.id === "p_multi");
    expect(multiPlayer).toBeDefined();
    expect(
      multiPlayer!.identities
        .filter((i) => i.provider === "onebot")
        .map((i) => [i.subject, i.displayName] as const)
        .sort((a, b) => a[0].localeCompare(b[0])),
    ).toEqual([
      ["10001", "一号QQ"],
      ["10002", "二号QQ"],
    ]);

    // 4. Another user claiming an already-bound subject gets 409 and retains their binding code
    const otherCode = await genCode("tok_other");
    const conflictRes = await confirm({ code: otherCode, provider: "onebot", subject: "10001", displayName: "冒充" });
    expect(conflictRes.status).toBe(409);
    const retryRes = await confirm({ code: otherCode, provider: "onebot", subject: "20001", displayName: "合法" });
    expect(retryRes.status).toBe(200);

    // 5. Identity conversion from qq -> onebot succeeds even when u_multi already owns onebot bindings
    const codeQq = await genCode("tok_multi");
    expect((await confirm({ code: codeQq, provider: "qq", subject: "30001", displayName: "旧QQ" })).status).toBe(200);

    const previewRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/identity-conversion/preview`, {
        method: "POST",
        headers: { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sourceProvider: "qq", targetProvider: "onebot" }),
      }),
      env,
    );
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as { fingerprint: string; conflicts: unknown[]; bindingCount: number };
    expect(preview.conflicts).toEqual([]);
    expect(preview.bindingCount).toBe(1);

    const applyRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/identity-conversion/apply`, {
        method: "POST",
        headers: { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceProvider: "qq",
          targetProvider: "onebot",
          fingerprint: preview.fingerprint,
          operationId: crypto.randomUUID(),
        }),
      }),
      env,
    );
    expect(applyRes.status).toBe(200);

    const convertedRows = sqlite
      .query("SELECT subject FROM player_identities WHERE shop_id = ? AND player_id = 'p_multi' AND provider = 'onebot' ORDER BY subject")
      .all(shopId) as { subject: string }[];
    expect(convertedRows.map((r) => r.subject)).toEqual(["10001", "10002", "30001"]);

    // 6. Staff removing an identity removes it everywhere: the player's list, and once none
    // are left, the binding gate.
    const listBindings = async () => {
      const res = await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/platform-binding`, { headers: { Authorization: "Bearer tok_multi" } }), env);
      return ((await res.json()) as { bindings: { subject: string }[] }).bindings.map((b) => b.subject);
    };
    const removeIdentity = (subject: string) => app.fetch(new Request(
      `https://prism.test/api/v1/shops/${publicId}/staff/players/p_multi/identities/onebot/${subject}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${staffSessionToken}` } },
    ), env);
    const identityBound = async () => {
      const res = await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}`, { headers: { Authorization: "Bearer tok_multi" } }), env);
      return ((await res.json()) as { membership?: { identityBound?: boolean } }).membership?.identityBound;
    };
    expect(await listBindings()).toEqual(["10001", "10002", "30001"]);
    expect(await identityBound()).toBe(true);
    expect((await removeIdentity("10001")).status).toBe(200);
    expect(await listBindings()).toEqual(["10002", "30001"]);
    expect((await removeIdentity("10002")).status).toBe(200);
    expect((await removeIdentity("30001")).status).toBe(200);
    expect(await listBindings()).toEqual([]);
    expect(await identityBound()).toBe(false);
    // The removed account can be claimed again by another account's binding code.
    const reclaimCode = await genCode("tok_other");
    expect((await confirm({ code: reclaimCode, provider: "onebot", subject: "10001" })).status).toBe(200);

    sqlite.close();
  });

  it("unlinks profile identities while keeping platform-managed cards hidden from staff", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const base = `https://prism.test/api/v1/shops/${publicId}/staff/players`;
    const request = (path: string, method: string, body?: unknown) => app.fetch(new Request(`${base}/${path}`, {
      method, headers: { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }), env);
    for (const player of ["unlink", "keep"]) {
      sqlite.run("INSERT INTO players(shop_id, id, status, created_at) VALUES (?, ?, 'active', CURRENT_TIMESTAMP)", [shopId, player]);
    }
    const keys = [
      { provider: "web-account", subject: "old-account" },
      { provider: " QQ ", subject: ".." },
      { provider: "aime", subject: "12345678901234567890" },
    ];
    for (const { provider, subject } of keys) {
      sqlite.run("INSERT INTO player_identities(shop_id, player_id, provider, subject, created_at) VALUES (?, 'unlink', ?, ?, CURRENT_TIMESTAMP)", [shopId, provider, subject]);
    }
    for (const key of keys) {
      expect((await request("keep/identities", "DELETE", key)).status).toBe(200);
    }
    const count = () => sqlite.query("SELECT count(*) AS n FROM player_identities WHERE shop_id=? AND player_id='unlink'").get(shopId);
    expect(count()).toEqual({ n: 3 });
    for (const key of keys) expect((await request("unlink/identities", "DELETE", key)).status).toBe(200);
    expect(count()).toEqual({ n: 0 });

    sqlite.run(`INSERT INTO player_cards(shop_id,id,player_id,card_hash,card_encrypted,card_type,source,created_at)
      VALUES (?, 'card-id', 'unlink', 'hash', 'ciphertext', 'aime', 'reader', CURRENT_TIMESTAMP)`, [shopId]);
    const profiles = await app.fetch(new Request(base, { headers: { Authorization: `Bearer ${staffSessionToken}` } }), env);
    expect(profiles.status).toBe(200);
    const { players } = await profiles.json() as { players: { id: string; identities: unknown[] }[] };
    const profile = players.find(player => player.id === "unlink");
    expect(profile?.identities).toEqual([]);
    expect(profile).not.toHaveProperty("cards");
    expect((await request("unlink/cards", "GET")).status).toBe(404);
    expect((await request("unlink/cards/card-id", "DELETE")).status).toBe(404);
    sqlite.close();
  });

  it("supports custom redeem codes, prefix-free CDK batch generation, and paginated/filtered redeem-code listing", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const headers = { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" };

    sqlite.run(
      "INSERT INTO presents(shop_id, id, name, once_per_player, grants_json, status) VALUES (?, 'pres-a', '礼物A', 0, '[]', 'active'), (?, 'pres-b', '礼物B', 0, '[]', 'active')",
      [shopId, shopId],
    );
    sqlite.run(
      "INSERT INTO players(shop_id, id, status, created_at) VALUES (?, 'p_redeemer', 'active', CURRENT_TIMESTAMP)",
      [shopId],
    );
    sqlite.run(
      "INSERT INTO player_identities(shop_id, player_id, provider, subject, names_json, created_at) VALUES (?, 'p_redeemer', 'onebot', '90001', ?, CURRENT_TIMESTAMP)",
      [shopId, JSON.stringify({ default: "领奖玩家" })],
    );

    // 1. Custom redeem code creation & validation
    const createCustom = (body: Record<string, unknown>) =>
      app.fetch(
        new Request(`https://prism.test/api/v1/shops/${publicId}/staff/redeem-codes`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
        env,
      );

    const okCustom = await createCustom({
      code: "  WELCOME2026 ",
      presentId: "pres-a",
      maxUseCount: 2,
      activeAt: null,
      expiresAt: null,
    });
    expect(okCustom.status).toBe(201);
    const createdCustom = (await okCustom.json()) as { redeemCode: { id: string; code: string } };
    expect(createdCustom.redeemCode.code).toBe("WELCOME2026");

    const dupCustom = await createCustom({
      code: "WELCOME2026",
      presentId: "pres-a",
      maxUseCount: 1,
      activeAt: null,
      expiresAt: null,
    });
    expect(dupCustom.status).toBe(409);
    expect(await dupCustom.json()).toMatchObject({ error: { code: "REDEEM_CODE_ALREADY_EXISTS" } });

    const spaceCustom = await createCustom({
      code: "BAD CODE",
      presentId: "pres-a",
      maxUseCount: 1,
      activeAt: null,
      expiresAt: null,
    });
    expect(spaceCustom.status).toBe(400);
    expect(await spaceCustom.json()).toMatchObject({ error: { code: "INVALID_REDEEM_CODE" } });

    // 2. Batch generation without prefix (no leading '-') and with prefix ending in '-'
    const createBatch = (body: Record<string, unknown>) =>
      app.fetch(
        new Request(`https://prism.test/api/v1/shops/${publicId}/staff/redeem-codes/batch`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
        env,
      );

    const noPrefixRes = await createBatch({
      presentId: "pres-a",
      prefix: "",
      count: 2,
      maxUseCount: 1,
      activeAt: null,
      expiresAt: null,
    });
    expect(noPrefixRes.status).toBe(200);
    const noPrefixCodes = ((await noPrefixRes.json()) as { redeemCodes: { id: string; code: string }[] }).redeemCodes;
    expect(noPrefixCodes).toHaveLength(2);
    for (const row of noPrefixCodes) {
      expect(row.code).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}(?:-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}){2}$/);
      expect(row.code.startsWith("-")).toBe(false);
    }

    const withPrefixRes = await createBatch({
      presentId: "pres-b",
      prefix: "VIP-",
      count: 2,
      maxUseCount: 1,
      activeAt: null,
      expiresAt: "2020-01-01T00:00:00.000Z",
    });
    expect(withPrefixRes.status).toBe(200);
    const withPrefixCodes = ((await withPrefixRes.json()) as { redeemCodes: { id: string; code: string }[] }).redeemCodes;
    for (const row of withPrefixCodes) {
      expect(row.code).toMatch(/^VIP-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}(?:-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}){2}$/);
      expect(row.code.startsWith("VIP--")).toBe(false);
    }

    // Add a redemption on WELCOME2026 so it becomes "partial", and revoke one noPrefix code
    sqlite.run(
      "INSERT INTO present_claims(shop_id, id, player_id, code_id, present_id, claimed_at) VALUES (?, 'rr-1', 'p_redeemer', ?, 'pres-a', '2026-01-01T00:00:00.000Z')",
      [shopId, createdCustom.redeemCode.id],
    );
    const revokeRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/redeem-codes/${noPrefixCodes[0]!.id}/revoke`, {
        method: "POST",
        headers,
        body: "{}",
      }),
      env,
    );
    expect(revokeRes.status).toBe(200);

    // 3. Unfiltered parameterless GET preserves existing array payload (no page property)
    const fullRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/redeem-codes`, { headers }),
      env,
    );
    expect(fullRes.status).toBe(200);
    const fullBody = (await fullRes.json()) as { redeemCodes: unknown[]; page?: unknown };
    expect(fullBody.page).toBeUndefined();
    expect(fullBody.redeemCodes).toHaveLength(5);

    // 4. Paginated newest-first listing
    const page1Res = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/redeem-codes?limit=2&offset=0`, { headers }),
      env,
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as {
      redeemCodes: Array<{ code: string }>;
      page: { limit: number; offset: number; total: number; hasMore: boolean };
    };
    expect(page1.page).toEqual({ limit: 2, offset: 0, total: 5, hasMore: true });
    expect(page1.redeemCodes.map((r) => r.code)).toEqual([withPrefixCodes[1]!.code, withPrefixCodes[0]!.code]);

    // 5. Filtered queries (usage, validity, presentId, search)
    const partialRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/redeem-codes?limit=10&offset=0&usage=partial&search=welcome`, { headers }),
      env,
    );
    expect(partialRes.status).toBe(200);
    const partialBody = (await partialRes.json()) as {
      redeemCodes: Array<{ code: string; redemptions?: Array<{ playerDisplayName: string }> }>;
      page: { total: number; hasMore: boolean };
    };
    expect(partialBody.page.total).toBe(1);
    expect(partialBody.redeemCodes[0]?.code).toBe("WELCOME2026");
    expect(partialBody.redeemCodes[0]?.redemptions?.map((r) => r.playerDisplayName)).toEqual(["领奖玩家"]);

    const expiredRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/redeem-codes?limit=10&offset=0&validity=expired&presentId=pres-b`, { headers }),
      env,
    );
    expect(expiredRes.status).toBe(200);
    const expiredBody = (await expiredRes.json()) as { page: { total: number } };
    expect(expiredBody.page.total).toBe(2);

    const revokedRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/redeem-codes?limit=10&offset=0&usage=revoked`, { headers }),
      env,
    );
    expect(revokedRes.status).toBe(200);
    const revokedBody = (await revokedRes.json()) as { redeemCodes: Array<{ id: string }>; page: { total: number } };
    expect(revokedBody.page.total).toBe(1);
    expect(revokedBody.redeemCodes[0]?.id).toBe(noPrefixCodes[0]!.id);

    sqlite.close();
  });

  it("enforces configurable requiredBindingProviders, any/all modes, parallel-bot confirmation guard, and excludes cashier", async () => {
    const { db, sqlite, env } = createTestContext();
    const { publicId, shopId, staffSessionToken, botToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const staffHeaders = { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" };
    const botHeaders = { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" };

    // Populate discoverable providers: a QQ Official bot + an announce destination + existing player identity.
    sqlite.run(
      `INSERT INTO shop_bots(shop_id,id,public_id,name,enabled,adapter,token_id,config_json,secret_json,created_at,updated_at)
       VALUES (?,'bot_1','bot_pub_1','官方Bot',1,'qq_official',NULL,?,'{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
      [
        shopId,
        JSON.stringify({
          qqOfficial: { appId: "123456" },
          announceGroups: [{ id: "g1", name: "群", to: ["discord:CHAN_1", "private:999"], events: {}, templates: {} }],
        }),
      ],
    );

    const createPlayerUser = async (userId: string, playerId: string, initialIdentities: Array<[string, string]>) => {
      const token = `tok_${userId}`;
      sqlite.run("INSERT INTO users (id, role, created_at, updated_at) VALUES (?, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)", [userId]);
      sqlite.run(
        "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, datetime('now', '+7 days'))",
        [`sess_${userId}`, userId, await sha256(token)],
      );
      sqlite.run("INSERT INTO players (shop_id, id, status, created_at) VALUES (?, ?, 'active', CURRENT_TIMESTAMP)", [shopId, playerId]);
      sqlite.run(
        "INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES (?, ?, ?, CURRENT_TIMESTAMP, 'web-account')",
        [shopId, userId, playerId],
      );
      for (const [provider, subject] of initialIdentities) {
        sqlite.run(
          "INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES (?, ?, ?, CURRENT_TIMESTAMP, ?)",
          [shopId, subject, playerId, provider],
        );
      }
      return token;
    };

    const legacyToken = await createPlayerUser("u_legacy", "p_legacy", [["onebot", "10001"]]);
    const cashierToken = await createPlayerUser("u_cashier", "p_cashier", [["cashier", "p_cashier"]]);
    const multiToken = await createPlayerUser("u_multi_req", "p_multi_req", []);

    // 1. Default settings expose empty requiredBindingProviders, mode='any', and discovered providers.
    const initialSettings = (await (
      await app.fetch(new Request(`https://prism.test/api/v1/shops/${publicId}/settings`, { headers: staffHeaders }), env)
    ).json()) as Record<string, any>;
    expect(initialSettings.requiredBindingProviders).toEqual([]);
    expect(initialSettings.requiredBindingMode).toBe("any");
    expect(initialSettings.availableBindingProviders).toEqual(["qqbot", "onebot", "discord"]);

    // 2. Reject invalid or system providers in PUT /settings with 400.
    for (const badProvider of ["web-account", "aime", "cashier", "1invalid", "bad:id"]) {
      const badRes = await app.fetch(
        new Request(`https://prism.test/api/v1/shops/${publicId}/settings`, {
          method: "PUT",
          headers: staffHeaders,
          body: JSON.stringify({
            ...initialSettings,
            identityBindingRequired: true,
            requiredBindingProviders: [badProvider],
          }),
        }),
        env,
      );
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toMatchObject({ error: { code: "INVALID_BINDING_PROVIDER" } });
    }

    // 3. Cashier identity alone never satisfies identityBindingRequired (even with requiredBindingProviders empty).
    expect(
      (
        await app.fetch(
          new Request(`https://prism.test/api/v1/shops/${publicId}/settings`, {
            method: "PUT",
            headers: staffHeaders,
            body: JSON.stringify({ ...initialSettings, identityBindingRequired: true, requiredBindingProviders: [] }),
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const cashierMe = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/player/me`, {
        headers: { Authorization: `Bearer ${cashierToken}` },
      }),
      env,
    );
    expect(cashierMe.status).toBe(403);
    expect(await cashierMe.json()).toMatchObject({ error: { code: "PLATFORM_BINDING_REQUIRED" } });

    // Legacy onebot player passes when policy is unrestricted.
    expect(
      (
        await app.fetch(
          new Request(`https://prism.test/api/v1/shops/${publicId}/player/me`, {
            headers: { Authorization: `Bearer ${legacyToken}` },
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // 4. Require qqbot -> legacy onebot player is gated, keeps onebot, and is blocked on wrong bot without consuming code.
    const qqPolicyRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/settings`, {
        method: "PUT",
        headers: staffHeaders,
        body: JSON.stringify({
          ...initialSettings,
          identityBindingRequired: true,
          requiredBindingProviders: [" QQBot ", "qqbot"],
          requiredBindingMode: "any",
        }),
      }),
      env,
    );
    expect(qqPolicyRes.status).toBe(200);
    expect(await qqPolicyRes.json()).toMatchObject({
      identityBindingRequired: true,
      requiredBindingProviders: ["qqbot"],
      requiredBindingMode: "any",
    });

    const gatedOverview = (await (
      await app.fetch(
        new Request(`https://prism.test/api/v1/shops/${publicId}`, {
          headers: { Authorization: `Bearer ${legacyToken}` },
        }),
        env,
      )
    ).json()) as { shop: Record<string, unknown>; membership: { playerId: string; identityBound: boolean } };
    expect(gatedOverview.shop).toMatchObject({ requiredBindingProviders: ["qqbot"], requiredBindingMode: "any" });
    expect(gatedOverview.membership).toEqual({ playerId: "p_legacy", identityBound: false });

    const gatedMe = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/player/me`, {
        headers: { Authorization: `Bearer ${legacyToken}` },
      }),
      env,
    );
    expect(gatedMe.status).toBe(403);
    expect(await gatedMe.json()).toMatchObject({ error: { code: "PLATFORM_BINDING_REQUIRED" } });

    const issueCode = async (token: string) => {
      const res = await app.fetch(
        new Request(`https://prism.test/api/v1/shops/${publicId}/platform-binding`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        }),
        env,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { code: string; lines: Array<{ text: string; command: boolean }> };
    };

    const legacyCode = (await issueCode(legacyToken)).code;
    // Misbound via legacy onebot bot -> rejected without consuming code.
    const wrongBotRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/integration/platform-binding/confirm`, {
        method: "POST",
        headers: botHeaders,
        body: JSON.stringify({ code: legacyCode, provider: "onebot", subject: "10002" }),
      }),
      env,
    );
    expect(wrongBotRes.status).toBe(403);
    expect(await wrongBotRes.json()).toMatchObject({ error: { code: "BINDING_PROVIDER_NOT_ALLOWED" } });

    // Same code still works on qqbot and preserves earlier onebot identity.
    const qqConfirmRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/integration/platform-binding/confirm`, {
        method: "POST",
        headers: botHeaders,
        body: JSON.stringify({ code: legacyCode, provider: "qqbot", subject: "OPENID_LEGACY" }),
      }),
      env,
    );
    expect(qqConfirmRes.status).toBe(200);
    expect(
      (
        await app.fetch(
          new Request(`https://prism.test/api/v1/shops/${publicId}/player/me`, {
            headers: { Authorization: `Bearer ${legacyToken}` },
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const legacyBindings = (await (
      await app.fetch(
        new Request(`https://prism.test/api/v1/shops/${publicId}/platform-binding`, {
          headers: { Authorization: `Bearer ${legacyToken}` },
        }),
        env,
      )
    ).json()) as { bindings: Array<{ provider: string; subject: string }> };
    expect(legacyBindings.bindings.map((b) => `${b.provider}:${b.subject}`)).toEqual([
      "onebot:10001",
      "qqbot:OPENID_LEGACY",
    ]);

    // Staff confirmation channel bypasses the integration provider allowlist.
    const staffCode = (await issueCode(cashierToken)).code;
    const staffConfirmRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/platform-binding/confirm`, {
        method: "POST",
        headers: staffHeaders,
        body: JSON.stringify({ code: staffCode, provider: "onebot", subject: "STAFF_BOUND_1" }),
      }),
      env,
    );
    expect(staffConfirmRes.status).toBe(200);

    // 5. 'any' mode with multiple providers: binding either satisfies gate.
    expect(
      (
        await app.fetch(
          new Request(`https://prism.test/api/v1/shops/${publicId}/settings`, {
            method: "PUT",
            headers: staffHeaders,
            body: JSON.stringify({
              ...initialSettings,
              identityBindingRequired: true,
              requiredBindingProviders: ["qqbot", "discord"],
              requiredBindingMode: "any",
            }),
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.fetch(
          new Request(`https://prism.test/api/v1/shops/${publicId}/player/me`, {
            headers: { Authorization: `Bearer ${legacyToken}` },
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // 6. 'all' mode with multiple providers: requires all; duplicate provider rejected without consuming code.
    expect(
      (
        await app.fetch(
          new Request(`https://prism.test/api/v1/shops/${publicId}/settings`, {
            method: "PUT",
            headers: staffHeaders,
            body: JSON.stringify({
              ...initialSettings,
              identityBindingRequired: true,
              requiredBindingProviders: ["qqbot", "discord"],
              requiredBindingMode: "all",
            }),
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.fetch(
          new Request(`https://prism.test/api/v1/shops/${publicId}/player/me`, {
            headers: { Authorization: `Bearer ${legacyToken}` },
          }),
          env,
        )
      ).status,
    ).toBe(403);

    const step1Code = (await issueCode(multiToken)).code;
    expect(
      (
        await app.fetch(
          new Request(`https://prism.test/api/v1/shops/${publicId}/integration/platform-binding/confirm`, {
            method: "POST",
            headers: botHeaders,
            body: JSON.stringify({ code: step1Code, provider: "qqbot", subject: "OPENID_MULTI" }),
          }),
          env,
        )
      ).status,
    ).toBe(200);
    // Still missing discord.
    expect(
      (
        await app.fetch(
          new Request(`https://prism.test/api/v1/shops/${publicId}/player/me`, {
            headers: { Authorization: `Bearer ${multiToken}` },
          }),
          env,
        )
      ).status,
    ).toBe(403);

    // Re-submitting qqbot with a new code returns 409 BINDING_PROVIDER_ALREADY_BOUND without consuming code.
    const step2Code = (await issueCode(multiToken)).code;
    const dupProviderRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/integration/platform-binding/confirm`, {
        method: "POST",
        headers: botHeaders,
        body: JSON.stringify({ code: step2Code, provider: "qqbot", subject: "OPENID_MULTI_2" }),
      }),
      env,
    );
    expect(dupProviderRes.status).toBe(409);
    expect(await dupProviderRes.json()).toMatchObject({ error: { code: "BINDING_PROVIDER_ALREADY_BOUND" } });

    // Same step2Code succeeds on remaining discord bot and unlocks access.
    const finishRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/integration/platform-binding/confirm`, {
        method: "POST",
        headers: botHeaders,
        body: JSON.stringify({ code: step2Code, provider: "discord", subject: "DC_MULTI" }),
      }),
      env,
    );
    expect(finishRes.status).toBe(200);
    expect(
      (
        await app.fetch(
          new Request(`https://prism.test/api/v1/shops/${publicId}/player/me`, {
            headers: { Authorization: `Bearer ${multiToken}` },
          }),
          env,
        )
      ).status,
    ).toBe(200);

    sqlite.close();
  });

  it("DELETE /staff/players/:playerId deletes empty profiles safely, enforces permissions/blockers, and supports opt-in asset clearing", async () => {
    const { db, sqlite, env } = createTestContext();
    sqlite.run("PRAGMA foreign_keys = ON");
    const { publicId, shopId, staffSessionToken } = await setupShopFixture(db, sqlite);
    const app = createTestApp();
    const staffHeaders = { Authorization: `Bearer ${staffSessionToken}`, "Content-Type": "application/json" };

    // Create a viewer user and a manager-without-balance user for RBAC checks.
    const createMember = async (userId: string, token: string, role: string, permissions: string[]) => {
      sqlite.run("INSERT INTO users(id, role, created_at, updated_at) VALUES (?, 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)", [userId]);
      sqlite.run(
        "INSERT INTO auth_sessions(id, user_id, token_hash, expires_at) VALUES (?, ?, ?, datetime('now', '+7 days'))",
        [`sess_${userId}`, userId, await sha256(token)],
      );
      sqlite.run(
        "INSERT INTO staff_users(shop_id, id, username, display_name, password_hash, password_salt, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'h', 's', 'manager', 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
        [shopId, `st_${userId}`, userId, userId],
      );
      sqlite.run("INSERT INTO shop_staff_accounts(shop_id, user_id, staff_id) VALUES (?, ?, ?)", [shopId, userId, `st_${userId}`]);
      sqlite.run(
        "INSERT INTO shop_members(id, shop_id, user_id, role, permissions_json) VALUES (?, ?, ?, ?, ?)",
        [`mem_${userId}`, shopId, userId, role, JSON.stringify(permissions)],
      );
      return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    };
    const viewerHeaders = await createMember("u_viewer_del", "tok_viewer_del", "staff", ["players.read"]);
    const noBalMgrHeaders = await createMember("u_nobal_del", "tok_nobal_del", "staff", ["players.read", "players.manage"]);

    // 1. Empty profile with web-account + qqbot + zero-quantity holding -> deleted cleanly and frees identity.
    sqlite.run("INSERT INTO users(id, role, created_at, updated_at) VALUES ('u_del_1', 'user', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)");
    sqlite.run("INSERT INTO players(shop_id, id, status, created_at) VALUES (?, 'p_del_empty', 'active', CURRENT_TIMESTAMP)", [shopId]);
    sqlite.run("INSERT INTO players(shop_id, id, status, created_at) VALUES (?, 'p_keep_other', 'active', CURRENT_TIMESTAMP)", [shopId]);
    sqlite.run("INSERT INTO player_identities(shop_id, player_id, provider, subject, created_at) VALUES (?, 'p_del_empty', 'web-account', 'u_del_1', CURRENT_TIMESTAMP)", [shopId]);
    sqlite.run("INSERT INTO player_identities(shop_id, player_id, provider, subject, created_at) VALUES (?, 'p_del_empty', 'qqbot', 'OPENID_REUSE', CURRENT_TIMESTAMP)", [shopId]);
    sqlite.run("INSERT INTO asset_holdings(shop_id, id, player_id, asset_type, asset_code, quantity) VALUES (?, 'h_zero', 'p_del_empty', 'currency', 'free', 0)", [shopId]);

    expect(
      (
        await app.fetch(
          new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players/p_del_empty`, {
            method: "DELETE",
            headers: viewerHeaders,
          }),
          env,
        )
      ).status,
    ).toBe(403);

    const delEmptyRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players/p_del_empty`, {
        method: "DELETE",
        headers: staffHeaders,
      }),
      env,
    );
    expect(delEmptyRes.status).toBe(200);
    expect((await delEmptyRes.json()) as unknown).toEqual({
      ok: true,
      deleted: {
        playerId: "p_del_empty",
        displayName: "p_del_empty",
        deletedIdentities: [
          { provider: "qqbot", subject: "OPENID_REUSE" },
          { provider: "web-account", subject: "u_del_1" },
        ],
        clearedHoldings: 0,
      },
    });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM players WHERE shop_id=? AND id='p_del_empty'").get(shopId)).toEqual({ n: 0 });

    // Freed qqbot identity can now be bound to p_keep_other.
    const rebindRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players/p_keep_other/identities`, {
        method: "POST",
        headers: staffHeaders,
        body: JSON.stringify({ provider: "qqbot", subject: "OPENID_REUSE" }),
      }),
      env,
    );
    expect(rebindRes.status).toBe(201);

    // 2. Profile with non-zero holding refuses 409 without clearAssets, requires players.balance for clearAssets, and clears atomically.
    sqlite.run("INSERT INTO players(shop_id, id, status, created_at) VALUES (?, 'p_del_funded', 'active', CURRENT_TIMESTAMP)", [shopId]);
    sqlite.run("INSERT INTO asset_holdings(shop_id, id, player_id, asset_type, asset_code, quantity) VALUES (?, 'h_paid_del', 'p_del_funded', 'currency', 'paid', 2000)", [shopId]);

    const needConfirmRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players/p_del_funded`, {
        method: "DELETE",
        headers: staffHeaders,
      }),
      env,
    );
    expect(needConfirmRes.status).toBe(409);
    expect(await needConfirmRes.json()).toMatchObject({ error: { code: "PLAYER_HAS_ASSETS" } });

    const forbiddenClearRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players/p_del_funded`, {
        method: "DELETE",
        headers: noBalMgrHeaders,
        body: JSON.stringify({ clearAssets: true }),
      }),
      env,
    );
    expect(forbiddenClearRes.status).toBe(403);

    const clearedRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players/p_del_funded`, {
        method: "DELETE",
        headers: staffHeaders,
        body: JSON.stringify({ clearAssets: true }),
      }),
      env,
    );
    expect(clearedRes.status).toBe(200);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM players WHERE shop_id=? AND id='p_del_funded'").get(shopId)).toEqual({ n: 0 });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM asset_holdings WHERE shop_id=? AND player_id='p_del_funded'").get(shopId)).toEqual({ n: 0 });

    const delEvent = sqlite
      .query("SELECT name, effects_json FROM shop_events WHERE shop_id=? AND player_id='p_del_funded' AND name='player.deleted'")
      .get(shopId) as { name: string; effects_json: string };
    expect(JSON.parse(delEvent.effects_json)).toMatchObject([
      { kind: "asset", assetType: "currency", assetCode: "paid", delta: -2000, reason: "staff.player.delete" },
      { kind: "player_delete", displayName: "p_del_funded", identityCount: 0 },
    ]);

    // 3. Profile with business records (session / checkout / claim / device operation) cannot be deleted (409 PLAYER_HAS_RECORDS).
    sqlite.run("INSERT INTO players(shop_id, id, status, created_at) VALUES (?, 'p_with_sess', 'active', CURRENT_TIMESTAMP)", [shopId]);
    sqlite.run(
      "INSERT INTO sessions(shop_id, id, player_id, started_at, status, payment_status) VALUES (?, 'sess_keep_1', 'p_with_sess', CURRENT_TIMESTAMP, 'active', 'unpaid')",
      [shopId],
    );
    const blockedRes = await app.fetch(
      new Request(`https://prism.test/api/v1/shops/${publicId}/staff/players/p_with_sess`, {
        method: "DELETE",
        headers: staffHeaders,
      }),
      env,
    );
    expect(blockedRes.status).toBe(409);
    expect(await blockedRes.json()).toMatchObject({ error: { code: "PLAYER_HAS_RECORDS" } });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM players WHERE shop_id=? AND id='p_with_sess'").get(shopId)).toEqual({ n: 1 });

    sqlite.close();
  });
});
