import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import type { Env } from "../src/bindings.js";
import { sha256 } from "../src/crypto.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { readShopTTLockConnection } from "../src/resources/capabilities/ttlock-service.js";
import { mintResourceTicket } from "../src/routes/platform/resource-ticket.js";

const migrationsDir = resolve(import.meta.dir, "../../../migrations");

async function createSessionToken(sqlite: Database, userId: string): Promise<string> {
  const token = `session-${userId}-${crypto.randomUUID()}`;
  sqlite.run(
    "INSERT INTO auth_sessions(id, user_id, token_hash, expires_at, created_at) VALUES (?,?,?,?,?)",
    [
      crypto.randomUUID(),
      userId,
      await sha256(token),
      new Date(Date.now() + 86_400_000).toISOString(),
      new Date().toISOString(),
    ],
  );
  return token;
}

async function setupFixture() {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys = OFF");
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = readFileSync(resolve(migrationsDir, file), "utf8");
    for (const statement of splitD1MigrationStatements(sql)) {
      sqlite.run(statement);
    }
  }
  sqlite.run("PRAGMA foreign_keys = ON");

  const now = new Date("2026-11-20T06:00:00.000Z").toISOString();
  for (const [id, username] of [
    ["owner-1", "owner"],
    ["viewer-1", "viewer"],
    ["player-u1", "player1"],
  ] as const) {
    sqlite.run("INSERT INTO users(id, role, created_at, updated_at) VALUES (?,'user',?,?)", [id, now, now]);
    sqlite.run(
      "INSERT INTO auth_identities(id, user_id, provider, provider_subject, username, display_name, created_at, updated_at) VALUES (?,?,'local',?,?,?,?,?)",
      [`ident-${id}`, id, username, username, username, now, now],
    );
  }

  sqlite.run(
    "INSERT INTO shops(id, public_id, name, latitude, longitude, radius_meters, created_by, created_at, updated_at) VALUES ('shop-1','shop-pub','测试店铺',31.23,121.47,80,'owner-1',?,?)",
    [now, now],
  );
  sqlite.run(
    "INSERT INTO shop_members(id, shop_id, user_id, role, created_at) VALUES ('sm-1','shop-1','owner-1','owner',?),('sm-2','shop-1','viewer-1','staff',?)",
    [now, now],
  );
  sqlite.run(
    "INSERT INTO staff_users(shop_id, id, username, display_name, password_hash, password_salt, role, status, created_at, updated_at) VALUES ('shop-1','st-viewer','viewer','只读员工','hash','salt','viewer','active',?,?)",
    [now, now],
  );
  sqlite.run(
    "INSERT INTO shop_staff_accounts(shop_id, user_id, staff_id) VALUES ('shop-1','viewer-1','st-viewer')",
  );
  sqlite.run(
    "INSERT INTO shop_billing_settings(shop_id, auto_register, identity_binding_required, checkin_geo, checkout_geo, machine_geo, bot_contact) VALUES ('shop-1',1,0,0,0,0,'')",
  );
  sqlite.run(
    "INSERT INTO app_settings(shop_id, key, value_json, updated_at) VALUES ('shop-1','store.profile',?,?)",
    [JSON.stringify({ timeZone: "Asia/Shanghai" }), now],
  );
  sqlite.run(
    "INSERT INTO app_settings(shop_id, key, value_json, updated_at) VALUES ('shop-1','devices.ttlock_connection',?,?)",
    [
      JSON.stringify({
        baseUrl: "https://cnapi.ttlock.com",
        clientId: "cid-1",
        clientSecret: "csec-1",
        appAccount: "13800000000",
        appPwd: "plain-pwd",
        accessToken: "atk-1",
        refreshToken: "rtk-1",
        accessTokenExpiresAt: null,
        callbackSecret: "cb-secret-123",
      }),
      now,
    ],
  );
  sqlite.run(
    "INSERT INTO asset_definitions(shop_id, type, code, name, stackable, status) VALUES ('shop-1','currency','paid','充值余额',1,'active'),('shop-1','currency','free','赠送余额',1,'active')",
  );

  sqlite.run(
    "INSERT INTO machines(shop_id, id, public_id, name, hinata_url_encrypted, enabled, kind, created_at, updated_at) VALUES ('shop-1','door-1','door-pub','门店大门','',1,'machine',?,?)",
    [now, now],
  );
  sqlite.run(
    "INSERT INTO device_capabilities(shop_id, device_id, capability, config_json, secret_json, created_at, updated_at) VALUES ('shop-1','door-1','door',?,'{}',?,?)",
    [JSON.stringify({ lockId: 101 }), now, now],
  );

  const db = createD1DatabaseFromSqlite(sqlite);
  const limiter = { limit: async () => ({ success: true }) };
  const env = {
    DB: db,
    SESSION_SECRET: "test-session-secret",
    URL_ENCRYPTION_KEY: "test-encryption-key",
    APP_ORIGIN: "https://prism.test",
    RATE_LIMIT_5: limiter,
    RATE_LIMIT_10: limiter,
    RATE_LIMIT_20: limiter,
    RATE_LIMIT_30: limiter,
  } as unknown as Env;

  const ownerToken = await createSessionToken(sqlite, "owner-1");
  const viewerToken = await createSessionToken(sqlite, "viewer-1");
  const playerToken = await createSessionToken(sqlite, "player-u1");
  const { ticket } = await mintResourceTicket(env.SESSION_SECRET, "shop-pub", "door-pub");

  return { sqlite, db, env, app: createApp(), ownerToken, viewerToken, playerToken, ticket };
}

let activeFetchSpy: ReturnType<typeof spyOn> | null = null;
afterEach(() => {
  activeFetchSpy?.mockRestore();
  activeFetchSpy = null;
});

async function callJson<T = Record<string, unknown>>(
  app: ReturnType<typeof createApp>,
  env: Env,
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; raw: Record<string, unknown>; data: T }> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await app.fetch(
    new Request(`https://prism.test${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
  );
  const raw = (await res.json()) as Record<string, unknown>;
  const data = ("data" in raw ? raw.data : raw) as T;
  return { status: res.status, raw, data };
}

describe("merchant TTLock routes and webhook", () => {
  it("lists shop locks, caches door/summary, enforces viewer permissions, and supports connection testing", async () => {
    const { db, env, app, ownerToken, viewerToken } = await setupFixture();
    const calls: string[] = [];
    activeFetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string | URL | Request, init?: RequestInit) => {
      const reqUrl = String(url);
      calls.push(reqUrl);
      if (reqUrl.includes("/v3/lock/list")) {
        const params = new URL(reqUrl).searchParams;
        const cid = params.get("clientId");
        return Response.json({
          errcode: 0,
          pageNo: 1,
          pageSize: 100,
          pages: 1,
          total: 1,
          list: [
            {
              lockId: 101,
              lockName: cid === "cid-override" ? "OverrideLock" : "ShopFront",
              lockAlias: cid === "cid-override" ? "测试锁" : "正门门锁",
              lockMac: "AA:BB:CC:11:22:33",
              electricQuantity: 76,
              hasGateway: 1,
              featureValue: "402407",
            },
          ],
        });
      }
      void init;
      return Response.json({ errcode: -1, errmsg: "unexpected" });
    }) as typeof fetch);

    const viewerRes = await callJson(app, env, "GET", "/api/v1/merchant/ttlock/locks?shopId=shop-1", viewerToken);
    expect(viewerRes.status).toBe(403);

    const listRes = await callJson<{ locks: Array<{ lockId: number; lockAlias: string; electricQuantity: number }> }>(
      app,
      env,
      "GET",
      "/api/v1/merchant/ttlock/locks?shopId=shop-1",
      ownerToken,
    );
    expect(listRes.status).toBe(200);
    expect(listRes.data.locks).toHaveLength(1);
    expect(listRes.data.locks[0]?.lockAlias).toBe("正门门锁");

    // Verify /merchant/machines reads cached summary without extra TTLock requests
    const callCountBeforeMachines = calls.length;
    const machinesRes = await callJson<{ machines: Array<{ id: string; door?: { electricQuantity: number | null; lowBattery: boolean; lockAlias: string | null } | null }> }>(
      app,
      env,
      "GET",
      "/api/v1/merchant/machines?shopId=shop-1",
      ownerToken,
    );
    expect(machinesRes.status).toBe(200);
    expect(calls.length).toBe(callCountBeforeMachines);
    expect(machinesRes.data.machines[0]?.door).toMatchObject({
      lockAlias: "正门门锁",
      electricQuantity: 76,
      lowBattery: false,
    });

    // Connection test with unsaved override must NOT overwrite stored shop settings
    const testRes = await callJson<{ ok: boolean; lockCount: number; locks: Array<{ lockAlias: string }> }>(
      app,
      env,
      "POST",
      "/api/v1/merchant/ttlock/test?shopId=shop-1",
      ownerToken,
      {
        baseUrl: "https://api.ttlock.com",
        clientId: "cid-override",
        accessToken: "atk-override",
      },
    );
    expect(testRes.status).toBe(200);
    expect(testRes.data.ok).toBe(true);
    expect(testRes.data.locks[0]?.lockAlias).toBe("测试锁");
    expect((await readShopTTLockConnection(db, "shop-1")).clientId).toBe("cid-1");
  });

  it("syncs door summary, enforces live battery and open-state cooldowns, and sanitizes records", async () => {
    const { env, app, ownerToken } = await setupFixture();
    let detailCalls = 0;
    let batteryCalls = 0;
    let openStateCalls = 0;

    activeFetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string | URL | Request) => {
      const reqUrl = String(url);
      if (reqUrl.includes("/v3/lock/detail")) {
        detailCalls += 1;
        return Response.json({
          errcode: 0,
          lockId: 101,
          lockAlias: "正门门锁",
          lockMac: "AA:BB:CC:11:22:33",
          electricQuantity: 80,
          hasGateway: 1,
          featureValue: "402407",
          modelNum: "S2",
          firmwareRevision: "3.0.1",
        });
      }
      if (reqUrl.includes("/v3/gateway/listByLock")) {
        return Response.json({
          errcode: 0,
          list: [{ gatewayId: 10, gatewayMac: "11:22:33:44:55:66", gatewayName: "大厅网关", rssi: -55, isOnline: 1 }],
        });
      }
      if (reqUrl.includes("/v3/lock/getPassageModeConfiguration")) {
        return Response.json({ errcode: 0, passageMode: 2, isAllDay: 1, weekDays: "[1,2,3,4,5,6,7]" });
      }
      if (reqUrl.includes("/v3/lock/queryElectricQuantity")) {
        batteryCalls += 1;
        return Response.json({ errcode: 0, electricQuantity: 18 });
      }
      if (reqUrl.includes("/v3/lock/queryOpenState")) {
        openStateCalls += 1;
        return Response.json({ errcode: 0, state: 0 });
      }
      if (reqUrl.includes("/v3/lockRecord/list")) {
        return Response.json({
          errcode: 0,
          pageNo: 1,
          pageSize: 20,
          pages: 1,
          total: 1,
          list: [
            {
              recordId: 501,
              lockId: 101,
              recordType: 4,
              success: 1,
              username: "player1",
              keyboardPwd: "87654321",
              electricQuantity: 15,
              lockDate: 1_763_618_400_000,
              serverDate: 1_763_618_401_000,
            },
          ],
        });
      }
      return Response.json({ errcode: -1, errmsg: "unexpected" });
    }) as typeof fetch);

    // Sync cloud details on first open
    const synced1 = await callJson<{ summary: { modelNum: string; electricQuantity: number }; gateways: unknown[] }>(
      app,
      env,
      "GET",
      "/api/v1/merchant/machines/door-1/door?sync=cloud",
      ownerToken,
    );
    expect(synced1.status).toBe(200);
    expect(detailCalls).toBe(1);
    expect(synced1.data.summary.modelNum).toBe("S2");
    expect(synced1.data.gateways).toHaveLength(1);

    // Second GET with sync=cloud inside 15m TTL hits cache without calling detail again
    await callJson(app, env, "GET", "/api/v1/merchant/machines/door-1/door?sync=cloud", ownerToken);
    expect(detailCalls).toBe(1);

    // Live battery query succeeds then hits 60s cooldown
    const bat1 = await callJson<{ summary: { electricQuantity: number; lowBattery: boolean } }>(
      app,
      env,
      "POST",
      "/api/v1/merchant/machines/door-1/door/refresh",
      ownerToken,
      { mode: "battery" },
    );
    expect(bat1.status).toBe(200);
    expect(bat1.data.summary.electricQuantity).toBe(18);
    expect(bat1.data.summary.lowBattery).toBe(true);
    expect(batteryCalls).toBe(1);

    const bat2 = await callJson(app, env, "POST", "/api/v1/merchant/machines/door-1/door/refresh", ownerToken, {
      mode: "battery",
    });
    expect(bat2.status).toBe(429);
    expect((bat2.raw.error as { code?: string })?.code).toBe("TTLOCK_BATTERY_COOLDOWN");

    // Live open-state query succeeds then hits 15s cooldown
    const open1 = await callJson<{ summary: { openState: string } }>(
      app,
      env,
      "POST",
      "/api/v1/merchant/machines/door-1/door/refresh",
      ownerToken,
      { mode: "open_state" },
    );
    expect(open1.status).toBe(200);
    expect(open1.data.summary.openState).toBe("locked");
    expect(openStateCalls).toBe(1);

    const open2 = await callJson(app, env, "POST", "/api/v1/merchant/machines/door-1/door/refresh", ownerToken, {
      mode: "open_state",
    });
    expect(open2.status).toBe(429);
    expect((open2.raw.error as { code?: string })?.code).toBe("TTLOCK_OPEN_STATE_COOLDOWN");

    // Records redact keyboardPwd and cache newest battery (15%)
    const recordsRes = await callJson<{ records: Array<Record<string, unknown>> }>(
      app,
      env,
      "GET",
      "/api/v1/merchant/machines/door-1/door/records",
      ownerToken,
    );
    expect(recordsRes.status).toBe(200);
    expect(recordsRes.data.records).toHaveLength(1);
    expect("keyboardPwd" in recordsRes.data.records[0]!).toBe(false);
    expect(recordsRes.data.records[0]?.recordTypeLabel).toBe("密码开锁");
  });

  it("allows staff remote unlock/lock/passage_mode while blocking players, keeping player door.open intact", async () => {
    const { env, app, ownerToken, playerToken, ticket } = await setupFixture();
    const calledEndpoints: string[] = [];

    activeFetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string | URL | Request) => {
      const reqUrl = String(url);
      calledEndpoints.push(reqUrl);
      if (reqUrl.endsWith("/v3/lock/unlock")) return Response.json({ errcode: 0 });
      if (reqUrl.endsWith("/v3/lock/lock")) return Response.json({ errcode: 0 });
      if (reqUrl.endsWith("/v3/lock/configurePassageMode")) return Response.json({ errcode: 0 });
      if (reqUrl.endsWith("/v3/keyboardPwd/add")) return Response.json({ errcode: 0, keyboardPwdId: 91 });
      return Response.json({ errcode: -1, errmsg: "unexpected" });
    }) as typeof fetch);

    // Player cannot execute staffOnly actions
    for (const action of ["door.unlock", "door.lock", "door.passage_mode"] as const) {
      const blocked = await callJson(app, env, "POST", "/api/v1/devices/session/actions", playerToken, {
        ticket,
        operationId: crypto.randomUUID(),
        action,
        ...(action === "door.passage_mode"
          ? { passageMode: { enabled: true, isAllDay: true, weekDays: [1, 2, 3, 4, 5] } }
          : {}),
      });
      expect(blocked.status).toBe(403);
    }
    expect(calledEndpoints).toEqual([]);

    // Player door.open still works cleanly
    const playerOpen = await callJson<{ temporaryPassword?: string }>(
      app,
      env,
      "POST",
      "/api/v1/devices/session/actions",
      playerToken,
      {
        ticket,
        operationId: crypto.randomUUID(),
        action: "door.open",
      },
    );
    expect(playerOpen.status).toBe(200);
    expect(playerOpen.data.temporaryPassword).toMatch(/^\d{8}$/);

    // Staff remote unlock, lock, passage mode
    const staffUnlock = await callJson<{ unlocked?: boolean }>(
      app,
      env,
      "POST",
      "/api/v1/merchant/machines/door-1/actions",
      ownerToken,
      { operationId: crypto.randomUUID(), action: "door.unlock" },
    );
    expect(staffUnlock.status).toBe(200);
    expect(staffUnlock.data.unlocked).toBe(true);

    const staffLock = await callJson<{ locked?: boolean }>(
      app,
      env,
      "POST",
      "/api/v1/merchant/machines/door-1/actions",
      ownerToken,
      { operationId: crypto.randomUUID(), action: "door.lock" },
    );
    expect(staffLock.status).toBe(200);
    expect(staffLock.data.locked).toBe(true);

    const staffPassage = await callJson<{ passageMode?: { enabled: boolean; weekDays: number[] } }>(
      app,
      env,
      "POST",
      "/api/v1/merchant/machines/door-1/actions",
      ownerToken,
      {
        operationId: crypto.randomUUID(),
        action: "door.passage_mode",
        passageMode: {
          enabled: true,
          isAllDay: false,
          startMinutes: 540,
          endMinutes: 1260,
          weekDays: [1, 3, 5],
        },
      },
    );
    expect(staffPassage.status).toBe(200);
    expect(staffPassage.data.passageMode?.weekDays).toEqual([1, 3, 5]);
  });

  it("handles TTLock webhook callback with secret validation, dedup, redacted logs, and plain-text success response", async () => {
    const { sqlite, env, app } = await setupFixture();

    // Missing or wrong secret -> 403
    const badSecret = await app.fetch(
      new Request("https://prism.test/api/v1/integrations/ttlock/callback/shop-pub?secret=wrong", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ notifyType: "1", lockId: "101", records: "[]" }),
      }),
      env,
    );
    expect(badSecret.status).toBe(403);

    const recordsPayload = JSON.stringify([
      {
        recordId: 88,
        lockId: 101,
        recordType: 12,
        success: 1,
        username: "admin",
        keyboardPwd: "11223344",
        electricQuantity: 14,
        lockDate: 1_763_620_000_000,
        serverDate: 1_763_620_001_000,
      },
    ]);

    // First callback via query secret + form-urlencoded
    const okForm = await app.fetch(
      new Request("https://prism.test/api/v1/integrations/ttlock/callback/shop-pub?secret=cb-secret-123", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          notifyType: "1",
          lockId: "101",
          lockMac: "AA:BB:CC:11:22:33",
          records: recordsPayload,
        }),
      }),
      env,
    );
    expect(okForm.status).toBe(200);
    expect(await okForm.text()).toBe("success");

    // Duplicate callback via header secret + JSON -> deduplicated
    const okDuplicate = await app.fetch(
      new Request("https://prism.test/api/v1/integrations/ttlock/callback/shop-pub", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ttlock-secret": "cb-secret-123",
        },
        body: JSON.stringify({
          notifyType: 1,
          lockId: 101,
          lockMac: "AA:BB:CC:11:22:33",
          records: JSON.parse(recordsPayload),
        }),
      }),
      env,
    );
    expect(okDuplicate.status).toBe(200);
    expect(await okDuplicate.text()).toBe("success");

    const eventRows = sqlite
      .query<{ name: string; payload_json: string }, []>(
        "SELECT name, payload_json FROM device_events WHERE shop_id='shop-1' AND device_id='door-1' AND name='door.record'",
      )
      .all();
    expect(eventRows).toHaveLength(1);
    const payload = JSON.parse(eventRows[0]!.payload_json) as Record<string, unknown>;
    expect(payload.recordTypeLabel).toBe("网关远程开锁");
    expect(payload.electricQuantity).toBe(14);
    expect("keyboardPwd" in payload).toBe(false);

    const stateRow = sqlite
      .query<{ value_json: string }, []>(
        "SELECT value_json FROM device_state WHERE shop_id='shop-1' AND device_id='door-1' AND capability='door' AND key='summary'",
      )
      .get();
    expect(stateRow).not.toBeNull();
    const summary = JSON.parse(stateRow!.value_json) as { electricQuantity: number; lockMac: string };
    expect(summary.electricQuantity).toBe(14);
    expect(summary.lockMac).toBe("AA:BB:CC:11:22:33");

    // Low battery signal fires once upon crossing <= 20%
    const lowRows1 = sqlite
      .query<{ payload_json: string }, []>(
        "SELECT payload_json FROM device_events WHERE shop_id='shop-1' AND device_id='door-1' AND name='door.battery.low'",
      )
      .all();
    expect(lowRows1).toHaveLength(1);
    expect(JSON.parse(lowRows1[0]!.payload_json)).toEqual({ electricQuantity: 14 });

    // Webhook omitting top-level lockId (only record.lockId) still routes & detects alerts; staying <= 20% avoids duplicate low-battery signals
    const alertOnlyInRecords = await app.fetch(
      new Request("https://prism.test/api/v1/integrations/ttlock/callback/shop-pub?secret=cb-secret-123", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          notifyType: 1,
          lockMac: "AA:BB:CC:11:22:33",
          records: [
            {
              recordId: 89,
              lockId: 101,
              recordType: 29,
              success: 1,
              electricQuantity: 12,
              lockDate: 1_763_620_100_000,
              serverDate: 1_763_620_101_000,
            },
          ],
        }),
      }),
      env,
    );
    expect(alertOnlyInRecords.status).toBe(200);
    expect(await alertOnlyInRecords.text()).toBe("success");
    expect(
      sqlite
        .query("SELECT id FROM device_events WHERE shop_id='shop-1' AND device_id='door-1' AND name='door.record'")
        .all(),
    ).toHaveLength(2);
    expect(
      sqlite
        .query("SELECT id FROM device_events WHERE shop_id='shop-1' AND device_id='door-1' AND name='door.battery.low'")
        .all(),
    ).toHaveLength(1);

    // Recovering > 20% then dropping <= 20% emits a fresh low-battery signal
    await app.fetch(
      new Request("https://prism.test/api/v1/integrations/ttlock/callback/shop-pub?secret=cb-secret-123", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          notifyType: 1,
          records: [{ recordId: 90, lockId: 101, recordType: 4, success: 1, electricQuantity: 90, lockDate: 1_763_620_200_000 }],
        }),
      }),
      env,
    );
    await app.fetch(
      new Request("https://prism.test/api/v1/integrations/ttlock/callback/shop-pub?secret=cb-secret-123", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          notifyType: 1,
          records: [{ recordId: 91, lockId: 101, recordType: 4, success: 1, electricQuantity: 19, lockDate: 1_763_620_300_000 }],
        }),
      }),
      env,
    );
    expect(
      sqlite
        .query("SELECT id FROM device_events WHERE shop_id='shop-1' AND device_id='door-1' AND name='door.battery.low'")
        .all(),
    ).toHaveLength(2);
  });
});

describe("TTLock remote management", () => {
  it("uses merchant authorization, redacts credentials, and never repeats an acknowledged write", async () => {
    const { sqlite, env, app, ownerToken, viewerToken, playerToken } = await setupFixture();
    let sent = 0;
    const seen: URLSearchParams[] = [];
    activeFetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (_url: string | URL | Request, init?: RequestInit) => {
      sent++;
      seen.push(new URLSearchParams(String(init?.body)));
      return Response.json({ keyboardPwdId: 789, keyboardPwd: "001234", lockData: "SECRET" });
    }) as typeof fetch);
    const path = "/api/v1/merchant/machines/door-1/door/management";
    const catalog = await callJson<{ operations: { id: string; endpoint?: string }[] }>(app, env, "GET", path, ownerToken);
    expect(catalog.status).toBe(200);
    expect(catalog.data.operations.some((op) => op.id === "cards.add")).toBe(true);
    expect(catalog.data.operations.every((op) => !op.endpoint)).toBe(true);
    const body = { operationId: crypto.randomUUID(), command: "passcodes.add", parameters: { keyboardPwd: "001234", keyboardPwdName: "staff", keyboardPwdType: 2, startDate: 0, endDate: 0 } };
    expect((await callJson(app, env, "POST", path, viewerToken, body)).status).toBe(403);
    expect((await callJson(app, env, "POST", path, playerToken, body)).status).toBe(403);
    expect(sent).toBe(0);
    sqlite.run("UPDATE staff_users SET status='disabled' WHERE shop_id='shop-1' AND id='st-viewer'");
    expect((await callJson(app, env, "POST", path, viewerToken, body)).status).toBe(403);
    expect((await callJson(app, env, "GET", path, viewerToken)).status).toBe(403);
    expect(sent).toBe(0);
    const first = await callJson(app, env, "POST", path, ownerToken, body);
    expect(first.status).toBe(200);
    expect(seen[0]!.get("addType")).toBe("2");
    expect(seen[0]!.get("lockId")).toBe("101");
    expect(JSON.stringify(first.data)).not.toContain("SECRET");
    const repeat = await callJson(app, env, "POST", path, ownerToken, body);
    expect(repeat.status).toBe(200);
    expect(repeat.data.replayed).toBe(true);
    expect(repeat.data.result).toBeNull();
    expect(sent).toBe(1);
    const different = await callJson(app, env, "POST", path, ownerToken, { ...body, parameters: { ...body.parameters, keyboardPwd: "006789" } });
    expect(different.status).toBe(409);
    expect(sent).toBe(1);
    const stored = JSON.stringify(sqlite.query("SELECT payload_json FROM device_events WHERE device_id='door-1'").all()) + JSON.stringify(sqlite.query("SELECT payload_json FROM device_operations WHERE device_id='door-1'").all());
    expect(stored).not.toContain("001234");
    expect(stored).not.toContain("keyboardPwd");
    expect(stored).not.toContain("SECRET");
    env.SESSION_SECRET = "";
    const fallback = { ...body, operationId: crypto.randomUUID() };
    expect((await callJson(app, env, "POST", path, ownerToken, fallback)).status).toBe(200);
    expect((await callJson(app, env, "POST", path, ownerToken, fallback)).data.replayed).toBe(true);
    sqlite.close();
  });

  it("rejects unsupported transports and invalid periods before sending; scopes IDs and keeps reads out of event logs", async () => {
    const { sqlite, env, app, ownerToken } = await setupFixture();
    const paths: string[] = [];
    activeFetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string | URL | Request) => {
      paths.push(new URL(String(url)).pathname);
      return Response.json({ list: [{ keyId: 5, keyName: "staff", lockData: "SECRET" }], pageNo: 1, pages: 1 });
    }) as typeof fetch);
    const path = "/api/v1/merchant/machines/door-1/door/management";
    const request = async (command: string, parameters: Record<string, unknown>, confirmed = false) => callJson(app, env, "POST", path, ownerToken, { operationId: crypto.randomUUID(), command, parameters, confirmed });
    expect((await request("setting.10", { value: 1 })).status).toBe(422);
    expect((await request("lock.auto_lock", { seconds: 10, type: 1 })).status).toBe(422);
    expect((await request("passcodes.period", { keyboardPwdId: 1, startDate: 50, endDate: 20 })).status).toBe(422);
    expect((await request("qr.clear", {})).status).toBe(422);
    expect(paths).toEqual([]);
    const read = await request("ekeys.list", { pageNo: 1, pageSize: 20 });
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.data)).not.toContain("SECRET");
    expect(sqlite.query("SELECT COUNT(*) AS n FROM device_operations WHERE device_id='door-1'").get()).toEqual({ n: 0 });
    const foreign = await request("ekeys.delete", { keyId: 999 }, true);
    expect(foreign.status).toBe(502);
    expect(paths).not.toContain("/v3/key/delete");
    sqlite.close();
  });

  it("sends custom passage periods with the documented gateway endpoint and protects failed writes from retries", async () => {
    const { sqlite, env, app, ownerToken } = await setupFixture();
    const calls: { path: string; params: URLSearchParams }[] = [];
    activeFetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ path: new URL(String(url)).pathname, params: new URLSearchParams(String(init?.body)) });
      return Response.json({ errcode: -4067, errmsg: "password=001234" });
    }) as typeof fetch);
    const path = "/api/v1/merchant/machines/door-1/door/management";
    const body = { operationId: crypto.randomUUID(), command: "passage.set", parameters: { passageMode: 1, autoUnlock: 2, cyclicConfig: [{ weekDays: [1, 2], isAllDay: false, startMinutes: 480, endMinutes: 1080 }] } };
    const response = await callJson(app, env, "POST", path, ownerToken, body);
    expect(response.status).toBe(502);
    expect(calls[0]!.path).toBe("/v3/lock/configurePassageMode");
    expect(calls[0]!.params.get("type")).toBe("2");
    expect(JSON.parse(calls[0]!.params.get("cyclicConfig")!)).toEqual([{ isAllDay: 2, startTime: 480, endTime: 1080, weekDays: [1, 2] }]);
    expect((await callJson(app, env, "POST", path, ownerToken, body)).status).toBe(409);
    expect(calls.length).toBe(1);
    expect(JSON.stringify(sqlite.query("SELECT payload_json FROM device_events WHERE device_id='door-1'").all())).not.toContain("001234");
    sqlite.close();
  });
});
