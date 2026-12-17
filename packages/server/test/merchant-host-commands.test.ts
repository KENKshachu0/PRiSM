import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { D1BoundStatementLike, D1DatabaseLike, SqlValue } from "@prism/adapter-d1";
import type { AppBindings, AuthUser, Env } from "../src/bindings.js";
import { deviceEventSchema } from "@prism/storage-sql";
import { MachineRelay } from "../src/durable-objects/machine-relay.js";
import { merchantResourceRouter } from "../src/routes/platform/merchant-resources.js";
import { MAX_HOST_FILE_BYTES } from "../src/hardware/node-protocol.js";
import { deriveNodeRuntimeConfig, getNode } from "../src/resources/nodes.js";

class SqliteD1 implements D1DatabaseLike {
  constructor(private readonly sqlite: Database) {}
  prepare(sql: string) {
    const db = this.sqlite;
    return {
      bind(...values: SqlValue[]) {
        return {
          async first<T = unknown>() {
            return (db.query(sql).get(...values) as T | null) ?? null;
          },
          async all<T = unknown>() {
            return { results: db.query(sql).all(...values) as T[] };
          },
          async run() {
            const result = db.run(sql, values);
            return { meta: { changes: result.changes } };
          },
        };
      },
    };
  }
  async batch(statements: readonly D1BoundStatementLike[]) {
    const results = [];
    for (const stmt of statements) results.push(await stmt.run());
    return results;
  }
}

class FakeSocket {
  readyState = 1;
  readonly sent: string[] = [];
  readonly attachment = { ref: null as unknown };
  closed: { code?: number; reason?: string } | null = null;
  send(payload: string) {
    this.sent.push(payload);
  }
  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closed = { code, reason };
  }
  serializeAttachment(value: unknown) {
    this.attachment.ref = value;
  }
  deserializeAttachment() {
    return this.attachment.ref;
  }
}

beforeEach(() => {
  (globalThis as any).WebSocketPair = class {
    readonly 0: FakeSocket;
    readonly 1: FakeSocket;
    constructor() {
      this[0] = new FakeSocket();
      this[1] = new FakeSocket();
    }
  };
});

afterEach(() => {
  delete (globalThis as any).WebSocketPair;
});

function fixture() {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE shops(
      id TEXT PRIMARY KEY, public_id TEXT NOT NULL, name TEXT NOT NULL,
      latitude REAL NOT NULL, longitude REAL NOT NULL, radius_meters INTEGER NOT NULL,
      hero_data TEXT, hero_hash TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE machines(
      shop_id TEXT NOT NULL, id TEXT NOT NULL, public_id TEXT NOT NULL, name TEXT NOT NULL,
      hinata_url_encrypted TEXT NOT NULL DEFAULT '', hinata_password_encrypted TEXT,
      enabled INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL DEFAULT 'machine',
      ha_binding_encrypted TEXT, ttlock_lock_id INTEGER, coin_key INTEGER NOT NULL DEFAULT 32,
      coin_after_swipe INTEGER NOT NULL DEFAULT 0, mahjong_config_json TEXT,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      resource_group_id TEXT, pricing_config_override_id TEXT, capacity INTEGER NOT NULL DEFAULT 0,
      occupancy_minutes INTEGER NOT NULL DEFAULT 15, PRIMARY KEY(shop_id, id)
    );
    CREATE TABLE shop_members(shop_id TEXT, user_id TEXT, role TEXT, permissions_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE shop_staff_accounts(shop_id TEXT, staff_id TEXT, user_id TEXT, PRIMARY KEY(shop_id, user_id));
    CREATE TABLE staff_users(shop_id TEXT, id TEXT, username TEXT, display_name TEXT, password_hash TEXT, password_salt TEXT, role TEXT, status TEXT, created_at TEXT, updated_at TEXT, PRIMARY KEY(shop_id, id));
    CREATE TABLE app_settings(shop_id TEXT, key TEXT, value_json TEXT, updated_at TEXT, PRIMARY KEY(shop_id,key));
    CREATE TABLE players(shop_id TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', PRIMARY KEY(shop_id, id));
  `);
  for (const statement of deviceEventSchema) sqlite.exec(statement);

  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters) VALUES ('shop-1','shop-code','Test Shop',0,0,80)");
  sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,enabled) VALUES ('shop-1','pc-1','pub-pc-1','PC-1',1)");
  sqlite.run(
    `INSERT INTO shop_nodes(shop_id,id,kind,name,enabled,channel,credential_hash,config_json,created_at,updated_at)
     VALUES ('shop-1','ln-1','launcher','PC-1 Launcher',1,'ln_chan1','hash_ln','{}','2026-01-01','2026-01-01')`,
  );
  sqlite.run(
    `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,credential_hash,created_at,updated_at)
     VALUES ('shop-1','pc-1','host',?,'{}',NULL,'2026-01-01','2026-01-01')`,
    [JSON.stringify({ nodeId: "ln-1", defaultProgram: null, programs: [] })],
  );

  sqlite.run("INSERT INTO shop_members(shop_id,user_id,role,permissions_json) VALUES ('shop-1','owner-1','owner','[]'),('shop-1','readonly-1','staff','[\"resources.read\"]'),('shop-1','mgr-1','staff','[\"resources.read\",\"resources.manage\"]'),('shop-1','clerk-1','staff','[\"resources.read\"]')");
  sqlite.run("INSERT INTO staff_users(shop_id,id,role,status) VALUES ('shop-1','st-mgr','manager','active'),('shop-1','st-clerk','clerk','active')");
  sqlite.run("INSERT INTO shop_staff_accounts(shop_id,staff_id,user_id) VALUES ('shop-1','st-mgr','mgr-1'),('shop-1','st-clerk','clerk-1')");

  const callLogs: Array<{ method: string; params: Record<string, unknown>; options?: { id?: string; expiresAt?: number; timeoutMs?: number } }> = [];
  let nextReply: { ok: boolean; result?: unknown; error?: string } = { ok: true, result: {} };

  const db = new SqliteD1(sqlite);
  const env = {
    DB: db,
    SESSION_SECRET: "session-secret",
    URL_ENCRYPTION_KEY: "unit-test-encryption-key",
    APP_ORIGIN: "https://prism.test",
    MACHINE_RELAY: {
      getByName: () => ({
        async nodeStatus() {
          return { online: true, kind: "launcher" as const, version: "0.2.0", model: "windows-x86_64", program: null, e2ee: false };
        },
        async pushConfig() {
          return { delivered: true };
        },
        async callNode(method: string, params: Record<string, unknown>, options?: { id?: string; expiresAt?: number; timeoutMs?: number }) {
          callLogs.push({ method, params, options });
          return nextReply;
        },
      }),
    },
  } as unknown as Env;

  let currentUser: AuthUser = { id: "owner-1", role: "user", username: "owner", displayName: "Owner", bannedAt: null };
  const app = new Hono<AppBindings>();
  app.use("*", async (c, next) => {
    c.set("user", currentUser);
    await next();
  });
  app.route("/api/v1/merchant", merchantResourceRouter);

  return {
    app,
    env,
    sqlite,
    callLogs,
    setUser: (user: AuthUser) => {
      currentUser = user;
    },
    setReply: (reply: { ok: boolean; result?: unknown; error?: string }) => {
      nextReply = reply;
    },
  };
}

describe("merchant host file management & PowerShell routes", () => {
  it("enforces merchant staff write permissions on host commands and config", async () => {
    const { app, env, setUser, setReply } = fixture();
    const sendCmd = (body: unknown) =>
      app.fetch(
        new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        env,
      );

    // Read-only / non-manager staff & outsiders are rejected with 403.
    for (const userId of ["readonly-1", "clerk-1", "stranger-1"]) {
      setUser({ id: userId, role: "user", username: userId, displayName: userId, bannedAt: null });
      const res = await sendCmd({ action: "powershell", script: "Get-Date" });
      expect(res.status).toBe(403);
      const fsRes = await sendCmd({ action: "fs.list", path: "D:\\Games" });
      expect(fsRes.status).toBe(403);
    }

    // Active manager staff is allowed.
    setUser({ id: "mgr-1", role: "user", username: "mgr", displayName: "Manager", bannedAt: null });
    setReply({ ok: true, result: { stdout: "ok\n", stderr: "", exitCode: 0, timedOut: false, durationMs: 42 } });
    const mgrRes = await sendCmd({ action: "powershell", script: "Write-Output ok" });
    expect(mgrRes.status).toBe(200);
    expect(await mgrRes.json()).toMatchObject({ ok: true, result: { stdout: "ok\n", exitCode: 0, timedOut: false } });
  });

  it("scales DO timeout dynamically for PowerShell and keeps transient script/content out of shop_events", async () => {
    const { app, env, sqlite, callLogs, setReply } = fixture();

    setReply({ ok: true, result: { stdout: "done", stderr: "", exitCode: 0, timedOut: false, durationMs: 120 } });
    const psRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "powershell", script: "Start-Sleep -Seconds 50", cwd: "D:\\Games", timeoutMs: 60_000, shell: "pwsh" }),
      }),
      env,
    );
    expect(psRes.status).toBe(200);
    expect(callLogs[0]!.method).toBe("host.powershell");
    expect(callLogs[0]!.params).toMatchObject({ script: "Start-Sleep -Seconds 50", cwd: "D:\\Games", timeoutMs: 60_000, shell: "pwsh" });
    expect(callLogs[0]!.options?.timeoutMs).toBe(75_000);

    // Oversized fs.write rejected cleanly at route validation boundary.
    const bigRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "fs.write", path: "D:\\Games\\big.txt", content: "x".repeat(MAX_HOST_FILE_BYTES + 1), encoding: "utf8" }),
      }),
      env,
    );
    expect(bigRes.status).toBe(422);

    // Valid fs.write sends content via transient without persisting content in shop_events.
    setReply({ ok: true, result: { path: "D:\\Games\\note.txt", bytesWritten: 12 } });
    const writeRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "fs.write", path: "D:\\Games\\note.txt", content: "secret-body!", encoding: "utf8" }),
      }),
      env,
    );
    expect(writeRes.status).toBe(200);
    const storedEvents = sqlite.query<{ payload_json: string }, []>("SELECT payload_json FROM shop_events").all();
    const joined = storedEvents.map((e) => e.payload_json).join("\n");
    expect(joined).not.toContain("secret-body!");
    expect(joined).not.toContain("\"stdout\":\"done\"");
  });

  it("saves and preserves allowedRoots in host config", async () => {
    const { app, env } = fixture();
    const put1 = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ programs: [{ name: "kof", path: "D:\\Games\\kof.exe" }], defaultProgram: "kof", allowedRoots: ["D:\\Games"] }),
      }),
      env,
    );
    expect(put1.status).toBe(200);

    // Subsequent PUT omitting allowedRoots preserves the existing allowedRoots.
    const put2 = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ programs: [{ name: "kof", path: "D:\\Games\\kof.exe" }], defaultProgram: "kof" }),
      }),
      env,
    );
    expect(put2.status).toBe(200);
    const getHost = await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host"), env);
    expect(await getHost.json()).toMatchObject({
      config: { default: "kof", allowedRoots: ["D:\\Games"] },
    });
  });

  it("enforces MachineRelay outbound WebSocket frame cap and custom timeout", async () => {
    const state = new Map<string, unknown>();
    const sockets: FakeSocket[] = [];
    const ctx = {
      storage: {
        async get<T>(key: string) { return state.get(key) as T | undefined; },
        async put(key: string, value: unknown) { state.set(key, value); },
        async delete(key: string) { return state.delete(key); },
        async getAlarm() { return null; },
        async setAlarm() {},
        async deleteAlarm() {},
      },
      acceptWebSocket(ws: FakeSocket) { sockets.push(ws); },
      getWebSockets() { return sockets; },
    };
    const relay = new MachineRelay(ctx as any, {} as any);
    await relay.fetch(
      new Request("https://prism.test/node/ws", {
        headers: {
          Upgrade: "websocket",
          "x-prism-relay-shop": "shop-1",
          "x-prism-relay-node": "ln-1",
          "x-prism-relay-kind": "launcher",
          "x-prism-relay-channel": "ln_chan1",
        },
      }),
    );

    const oversized = await relay.callNode("host.fs.write", { path: "D:\\a.txt", content: "a".repeat(1_050_000) });
    expect(oversized.ok).toBe(false);
    expect(oversized.error).toContain("WebSocket");
  });

  it("relays fs.copy with 65s DO timeout and enforces permissions and validation", async () => {
    const { app, env, callLogs, setReply, setUser } = fixture();

    setUser({ id: "clerk-1", role: "user", username: "clerk", displayName: "Clerk", bannedAt: null });
    const clerkRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "fs.copy", from: "D:\\Games\\a.ini", to: "D:\\Games\\b.ini" }),
      }),
      env,
    );
    expect(clerkRes.status).toBe(403);
    expect(callLogs).toHaveLength(0);

    setUser({ id: "owner-1", role: "user", username: "owner", displayName: "Owner", bannedAt: null });
    for (const invalidBody of [
      { action: "fs.copy", to: "D:\\Games\\b.ini" },
      { action: "fs.copy", from: "D:\\Games\\a.ini" },
      { action: "fs.copy", from: "", to: "D:\\Games\\b.ini" },
    ]) {
      const badRes = await app.fetch(
        new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(invalidBody),
        }),
        env,
      );
      expect(badRes.status).toBe(422);
    }

    setReply({ ok: true, result: { from: "D:\\Games\\a.ini", to: "D:\\Games\\b.ini" } });
    const okRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "fs.copy", from: "D:\\Games\\a.ini", to: "D:\\Games\\b.ini", overwrite: true }),
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    expect(callLogs[0]?.method).toBe("host.fs.copy");
    expect(callLogs[0]?.params).toEqual({ from: "D:\\Games\\a.ini", to: "D:\\Games\\b.ini", overwrite: true });
    expect(callLogs[0]?.options?.timeoutMs).toBe(65_000);
    expect(await okRes.json()).toMatchObject({
      ok: true,
      result: { from: "D:\\Games\\a.ini", to: "D:\\Games\\b.ini" },
    });
  });
});


describe("Launcher update checks", () => {
  it("relays the update check and returns the pending version", async () => {
    const { app, env, callLogs, setReply } = fixture();
    setReply({ ok: true, result: { status: "pending", version: "0.3.0" } });
    const res = await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "update.check" }),
    }), env);
    expect(res.status).toBe(200);
    expect(callLogs[0]?.method).toBe("host.update.check");
    expect(callLogs[0]?.options?.timeoutMs).toBe(95_000);
    expect(await res.json()).toMatchObject({ ok: true, result: { status: "pending", version: "0.3.0" } });
  });
  it("rejects update checks from ordinary clerks", async () => {
    const { app, env, setUser, callLogs } = fixture();
    setUser({ id: "clerk-1", role: "user", username: "clerk", displayName: "Clerk", bannedAt: null });
    const res = await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "update.check" }),
    }), env);
    expect(res.status).toBe(403);
    expect(callLogs).toHaveLength(0);
  });

  it("relays update.apply via local path or HTTPS URL, keeps transient url/sha256/signature out of audit logs, and validates inputs", async () => {
    const { app, env, sqlite, callLogs, setReply, setUser } = fixture();

    // Clerk rejected with 403
    setUser({ id: "clerk-1", role: "user", username: "clerk", displayName: "Clerk", bannedAt: null });
    const clerkRes = await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "update.apply", path: "D:\\Games\\prism-launcher.exe" }),
    }), env);
    expect(clerkRes.status).toBe(403);
    expect(callLogs).toHaveLength(0);

    // Owner/manager allowed
    setUser({ id: "owner-1", role: "user", username: "owner", displayName: "Owner", bannedAt: null });
    for (const invalidBody of [
      { action: "update.apply" },
      { action: "update.apply", path: "D:\\a.exe", url: "https://cdn.example/a.exe" },
      { action: "update.apply", url: "http://cdn.example/a.exe" },
    ]) {
      const invalidRes = await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(invalidBody),
      }), env);
      expect(invalidRes.status).toBe(422);
    }

    setReply({ ok: true, result: { status: "pending", version: "0.3.8" } });
    const pathRes = await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "update.apply", path: "D:\\Games\\prism-launcher.exe", force: true }),
    }), env);
    expect(pathRes.status).toBe(200);
    expect(callLogs[0]?.method).toBe("host.update.apply");
    expect(callLogs[0]?.params).toEqual({ path: "D:\\Games\\prism-launcher.exe", force: true });
    expect(callLogs[0]?.options?.timeoutMs).toBe(125_000);

    const sha = "a".repeat(64);
    const urlRes = await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "update.apply",
        url: "https://secret-cdn.example/drop/prism-launcher.exe",
        sha256: sha,
        signature: "secret-sig-value",
      }),
    }), env);
    expect(urlRes.status).toBe(200);
    expect(callLogs[1]?.method).toBe("host.update.apply");
    expect(callLogs[1]?.params).toEqual({
      url: "https://secret-cdn.example/drop/prism-launcher.exe",
      sha256: sha,
      signature: "secret-sig-value",
    });

    const events = sqlite.query<{ payload_json: string }, []>("SELECT payload_json FROM shop_events").all();
    const joined = events.map((e) => e.payload_json).join("\n");
    expect(joined).not.toContain("secret-cdn.example");
    expect(joined).not.toContain(sha);
    expect(joined).not.toContain("secret-sig-value");
  });

  it("saves, reads, resets, and derives updateSource in host config", async () => {
    const { app, env } = fixture();

    const saveSource = async (updateSource: unknown) =>
      app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ programs: [], defaultProgram: null, updateSource }),
      }), env);

    expect((await saveSource({ mode: "mirror", prefix: "https://ghproxy.example/" })).status).toBe(200);
    let hostJson = await (await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host"), env)).json() as any;
    expect(hostJson.config.updateSource).toEqual({ mode: "mirror", prefix: "https://ghproxy.example/" });

    const node = (await getNode(env.DB, "shop-1", "ln-1"))!;
    expect(await deriveNodeRuntimeConfig(env.DB, "shop-1", node)).toEqual({
      default: null,
      programs: [],
      updateSource: { mode: "mirror", prefix: "https://ghproxy.example/" },
    });

    for (const src of [
      { mode: "custom", manifestUrl: "https://oss.example/launcher-update.json" },
      { mode: "github" },
      { mode: "platform" },
    ]) {
      expect((await saveSource(src)).status).toBe(200);
      hostJson = await (await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host"), env)).json() as any;
      expect(hostJson.config.updateSource).toEqual(src);
    }

    // Null resets updateSource back to omitted (default platform relay).
    expect((await saveSource(null)).status).toBe(200);
    hostJson = await (await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host"), env)).json() as any;
    expect(hostJson.config.updateSource).toBeUndefined();
    expect(await deriveNodeRuntimeConfig(env.DB, "shop-1", node)).toEqual({
      default: null,
      programs: [],
    });
  });
});

describe("Launcher remote downloads", () => {
  it("relays inspect, start, captcha, cancel, and silent status polling", async () => {
    const { app, env, callLogs, setReply } = fixture();
    setReply({
      ok: true,
      result: {
        kind: "qq_flash",
        title: "hinata等2项文件",
        destDir: "D:\\Games",
        totalFiles: 2,
        totalSize: 811861,
        truncated: false,
        files: [
          {
            id: "phys-1",
            name: "hinata.log",
            relativePath: "hinata.log",
            size: 646,
            restricted: false,
            exists: true,
            existingSize: 500,
          },
        ],
      },
    });
    const inspectRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "download.inspect",
          source: "https://qfile.qq.com/q/zKMdqMrRFm",
          destDir: "D:\\Games",
        }),
      }),
      env,
    );
    expect(inspectRes.status).toBe(200);
    expect(callLogs[0]?.method).toBe("host.download.inspect");
    expect(callLogs[0]?.params).toEqual({
      source: "https://qfile.qq.com/q/zKMdqMrRFm",
      destDir: "D:\\Games",
    });

    setReply({
      ok: true,
      result: {
        task: { taskId: "dl_1", status: "captcha_required", captcha: { appId: "2068903614", attempts: 1 } },
      },
    });
    const startRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "download.start",
          source: "https://qfile.qq.com/q/zKMdqMrRFm",
          destDir: "D:\\Games",
          conflict: "overwrite",
          fileIds: ["phys-1"],
        }),
      }),
      env,
    );
    expect(startRes.status).toBe(200);
    expect(callLogs[1]?.method).toBe("host.download.start");
    expect(callLogs[1]?.params).toMatchObject({
      source: "https://qfile.qq.com/q/zKMdqMrRFm",
      destDir: "D:\\Games",
      conflict: "overwrite",
      fileIds: ["phys-1"],
    });

    const pollRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/download?taskId=dl_1"),
      env,
    );
    expect(pollRes.status).toBe(200);
    expect(callLogs[2]?.method).toBe("host.download.status");
    expect(callLogs[2]?.params).toEqual({ taskId: "dl_1" });
    expect(await pollRes.json()).toMatchObject({ ok: true, task: { taskId: "dl_1", status: "captcha_required" } });

    setReply({ ok: true, result: { task: { taskId: "dl_1", status: "downloading" } } });
    const captchaRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "download.captcha",
          taskId: "dl_1",
          ticket: "t03_secret_ticket",
          randstr: "@abc",
        }),
      }),
      env,
    );
    expect(captchaRes.status).toBe(200);
    expect(callLogs[3]?.method).toBe("host.download.captcha");
    expect(callLogs[3]?.params).toEqual({
      taskId: "dl_1",
      ticket: "t03_secret_ticket",
      randstr: "@abc",
    });

    const cancelRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "download.cancel", taskId: "dl_1" }),
      }),
      env,
    );
    expect(cancelRes.status).toBe(200);
    expect(callLogs[4]?.method).toBe("host.download.cancel");
  });

  it("rejects download endpoints for ordinary clerks", async () => {
    const { app, env, setUser, callLogs } = fixture();
    setUser({ id: "clerk-1", role: "user", username: "clerk", displayName: "Clerk", bannedAt: null });
    const res = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/download"),
      env,
    );
    expect(res.status).toBe(403);
    expect(callLogs).toHaveLength(0);
  });
});

describe("Launcher archive extraction", () => {
  it("relays extract, silent status polling, cancel, and keeps password out of shop_events", async () => {
    const { app, env, sqlite, callLogs, setReply } = fixture();
    setReply({
      ok: true,
      result: {
        task: {
          taskId: "arc_1",
          status: "extracting",
          format: "opt",
          sourcePath: "D:\\Games\\TEST_T001_20240101120000_0.opt",
          destDir: "D:\\Games\\TEST_T001_20240101120000_0",
          extractedFiles: 0,
          skippedFiles: 0,
          extractedBytes: 0,
        },
      },
    });
    const extractRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "archive.extract",
          path: "D:\\Games\\pack.7z",
          destDir: "D:\\Games\\pack",
          conflict: "overwrite",
          password: "super-secret-archive-pw",
        }),
      }),
      env,
    );
    expect(extractRes.status).toBe(200);
    expect(callLogs[0]?.method).toBe("host.archive.extract");
    expect(callLogs[0]?.params).toEqual({
      path: "D:\\Games\\pack.7z",
      destDir: "D:\\Games\\pack",
      conflict: "overwrite",
      password: "super-secret-archive-pw",
    });

    const storedEvents = sqlite.query<{ payload_json: string }, []>("SELECT payload_json FROM shop_events").all();
    expect(storedEvents.map((e) => e.payload_json).join("\n")).not.toContain("super-secret-archive-pw");

    const pollRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/archive?taskId=arc_1"),
      env,
    );
    expect(pollRes.status).toBe(200);
    expect(callLogs[1]?.method).toBe("host.archive.status");
    expect(callLogs[1]?.params).toEqual({ taskId: "arc_1" });
    expect(await pollRes.json()).toMatchObject({ ok: true, task: { taskId: "arc_1", status: "extracting" } });

    setReply({ ok: true, result: { task: { taskId: "arc_1", status: "cancelled" } } });
    const cancelRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "archive.cancel", taskId: "arc_1" }),
      }),
      env,
    );
    expect(cancelRes.status).toBe(200);
    expect(callLogs[2]?.method).toBe("host.archive.cancel");
    expect(callLogs[2]?.params).toEqual({ taskId: "arc_1" });
  });

  it("rejects archive endpoints for ordinary clerks", async () => {
    const { app, env, setUser, callLogs } = fixture();
    setUser({ id: "clerk-1", role: "user", username: "clerk", displayName: "Clerk", bannedAt: null });
    const pollRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/archive"),
      env,
    );
    expect(pollRes.status).toBe(403);
    const cmdRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "archive.extract", path: "D:\\Games\\a.opt" }),
      }),
      env,
    );
    expect(cmdRes.status).toBe(403);
    expect(callLogs).toHaveLength(0);
  });
});


describe("Launcher task center and maintenance", () => {
  it("reads tasks without adding audit noise and relays maintenance/retries", async () => {
    const { app, env, sqlite, callLogs, setReply } = fixture();
    setReply({ ok: true, result: { maintenance: true, tasks: [{ kind: "download", task: { taskId: "dl_1", status: "failed" } }] } });
    const before = (sqlite.query("SELECT count(*) AS n FROM shop_events").get() as { n: number }).n;
    const response = await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/tasks"), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, maintenance: true, tasks: [{ kind: "download" }] });
    expect(callLogs[0]?.method).toBe("host.tasks.list");
    expect((sqlite.query("SELECT count(*) AS n FROM shop_events").get() as { n: number }).n).toBe(before);
    for (const input of [{ action: "maintenance.set", enabled: true }, { action: "tasks.retry", taskId: "dl_1" }, { action: "tasks.remove", taskId: "dl_1" }, { action: "stop" }]) {
      const result = await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
      }), env);
      expect(result.status).toBe(200);
    }
    expect(callLogs[1]?.method).toBe("host.maintenance.set");
    expect(callLogs[1]?.params).toEqual({ enabled: true });
    expect(callLogs[2]?.method).toBe("host.tasks.retry");
    expect(callLogs[2]?.params).toEqual({ taskId: "dl_1" });
    expect(callLogs[2]?.options?.timeoutMs).toBe(95_000);
    expect(callLogs[3]?.method).toBe("host.tasks.remove");
    expect(callLogs[3]?.params).toEqual({ taskId: "dl_1" });
    expect(callLogs[4]?.method).toBe("host.stop");
    expect(callLogs[4]?.params).toEqual({});
  });
  it("relays the persisted Launcher log to device managers only", async () => {
    const { app, env, sqlite, callLogs, setReply, setUser } = fixture();
    const read = () => app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "log.read" }),
    }), env);
    setReply({ ok: true, result: { path: "C:\\log\\launcher.log", content: "LAUNCHER ERROR PANIC\n", size: 21, truncated: false } });
    const response = await read();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, result: { content: "LAUNCHER ERROR PANIC\n", truncated: false } });
    expect(callLogs[0]?.method).toBe("host.log.read");
    expect(callLogs[0]?.params).toEqual({});
    // The log text is returned to the caller but never copied into the audit trail.
    const events = sqlite.query("SELECT * FROM shop_events").all();
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain("PANIC");
    setUser({ id: "clerk-1", role: "user", username: "clerk", displayName: "Clerk", bannedAt: null });
    expect((await read()).status).toBe(403);
    expect(callLogs).toHaveLength(1);
  });
  it("rejects ordinary clerks and invalid maintenance inputs", async () => {
    const { app, env, setUser, callLogs } = fixture();
    setUser({ id: "clerk-1", role: "user", username: "clerk", displayName: "Clerk", bannedAt: null });
    expect((await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/tasks"), env)).status).toBe(403);
    for (const input of [{ action: "maintenance.set", enabled: true }, { action: "tasks.retry", taskId: "dl_1" }, { action: "tasks.remove", taskId: "dl_1" }, { action: "stop" }]) {
      expect((await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
      }), env)).status).toBe(403);
    }
    expect(callLogs).toHaveLength(0);
    setUser({ id: "owner-1", role: "user", username: "owner", displayName: "Owner", bannedAt: null });
    const invalid = await app.fetch(new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "maintenance.set", enabled: "false" }),
    }), env);
    expect(invalid.status).toBe(422);
  });
});

describe("Launcher smart unpack and game dataDirs", () => {
  it("persists per-game dataDirs and relays smart unpack commands", async () => {
    const { app, env, callLogs, setReply } = fixture();
    const putRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          defaultProgram: "maimai",
          programs: [
            {
              name: "maimai",
              title: "舞萌 DX",
              path: "D:\\Games\\maimai\\start.bat",
              dataDirs: ["D:\\Games\\maimai\\option", "D:\\Games\\maimai\\custom"],
            },
          ],
        }),
      }),
      env,
    );
    expect(putRes.status).toBe(200);

    const statusRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host"),
      env,
    );
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { config: { programs: Array<{ name: string; dataDirs?: string[] }> } };
    expect(statusJson.config.programs[0]?.dataDirs).toEqual([
      "D:\\Games\\maimai\\option",
      "D:\\Games\\maimai\\custom",
    ]);

    setReply({ ok: true, result: { task: { taskId: "arc_smart_1", status: "extracting", smart: true } } });
    const extractRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "archive.extract",
          path: "D:\\Downloads\\SDEZ_A001.opt",
          destDir: "D:\\Games\\maimai\\option",
          conflict: "overwrite",
          smart: true,
          autoPlace: true,
        }),
      }),
      env,
    );
    expect(extractRes.status).toBe(200);
    expect(callLogs[0]?.method).toBe("host.archive.extract");
    expect(callLogs[0]?.params).toEqual({
      path: "D:\\Downloads\\SDEZ_A001.opt",
      destDir: "D:\\Games\\maimai\\option",
      conflict: "overwrite",
      smart: true,
      autoPlace: true,
    });

    setReply({ ok: true, result: { task: { taskId: "arc_smart_1", status: "placing" } } });
    const applyRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "archive.smartApply",
          taskId: "arc_smart_1",
          placements: [
            { packageId: "pkg_0", destDir: "D:\\Games\\maimai\\option", folderName: "A001" },
          ],
          conflict: "skip",
          cleanup: true,
        }),
      }),
      env,
    );
    expect(applyRes.status).toBe(200);
    expect(callLogs[1]?.method).toBe("host.archive.smartApply");
    expect(callLogs[1]?.params).toEqual({
      taskId: "arc_smart_1",
      placements: [{ packageId: "pkg_0", destDir: "D:\\Games\\maimai\\option", folderName: "A001" }],
      conflict: "skip",
      cleanup: true,
    });

    setReply({ ok: true, result: { task: { taskId: "arc_smart_1", status: "cancelled" } } });
    const discardRes = await app.fetch(
      new Request("https://prism.test/api/v1/merchant/machines/pc-1/host/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "archive.smartDiscard", taskId: "arc_smart_1" }),
      }),
      env,
    );
    expect(discardRes.status).toBe(200);
    expect(callLogs[2]?.method).toBe("host.archive.smartDiscard");
    expect(callLogs[2]?.params).toEqual({ taskId: "arc_smart_1" });
  });
});
