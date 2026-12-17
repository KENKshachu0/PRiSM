import { describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { sha256, encryptSecret } from "../src/crypto.js";
import { loadResource } from "../src/resources/resource.js";
import { announcementMessage } from "../src/resources/shop-events.js";
import { newHaConnection, writeHaConnection } from "../src/resources/capabilities/ha-connections.js";
import { createRuntimeBus } from "../src/resources/capabilities/runtime.js";
import { mintResourceTicket } from "../src/routes/platform/resource-ticket.js";
import type { Env } from "../src/bindings.js";

const migrations = resolve(import.meta.dir, "../../../migrations");
const KEY = "state-test-key";
const PLAYER = "player-token";
const ADMIN = "admin-token";

const view = {
  mode: "cool", modes: ["off", "cool"], temperature: 24, currentTemperature: 27, minTemperature: 16,
  maxTemperature: 30, temperatureStep: 1, fanMode: "low", fanModes: ["auto", "low"],
};

async function fixture() {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys=OFF");
  for (const name of readdirSync(migrations).filter((s) => s.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);
  const now = new Date().toISOString();
  for (const [id, role, token] of [["player-one", "user", PLAYER], ["boss", "admin", ADMIN]] as const) {
    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES (?,?,?,?)", [id, role, now, now]);
    sqlite.run("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES (?,?,?,?)", [
      `s-${id}`, id, await sha256(token), new Date(Date.now() + 86_400_000).toISOString(),
    ]);
  }
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop-id','shop-code','Arcade',0,0,80,'boss')");
  sqlite.run("INSERT INTO shop_billing_settings(shop_id,billing_enabled,auto_register,identity_binding_required) VALUES ('shop-id',0,1,0)");
  const db = createD1DatabaseFromSqlite(sqlite);
  const connection = await newHaConnection("https://ha.test", "control", KEY);
  await writeHaConnection(db, "shop-id", connection).run();
  const bind = (device: string, capability: string, config: Record<string, unknown>) =>
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
       VALUES ('shop-id',?,?,?,'{}',?,?)`,
      [device, capability, JSON.stringify(config), now, now],
    );
  // A cabinet with its power and an air conditioner, and an IO-driven machine with power.
  sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('cab','cab','shop-id','Cabinet','')");
  bind("cab", "power", { connectionId: connection.id, entityId: "switch.cab" });
  bind("cab", "climate", { connectionId: connection.id, entityId: "climate.room" });
  sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('io','io','shop-id','Mai','')");
  bind("io", "power", { connectionId: connection.id, entityId: "switch.io" });
  bind("io", "hinata_io", { transport: "embedded", channel: "m_io", coinKey: 32 });

  const hub = {
    poweredOff: [] as Array<[string, string]>,
    /** What the backend read of a device that is not live and handed the hub for its pages and the boards. */
    reads: [] as Array<[string, string, Record<string, unknown>]>,
    /** What the hub was asked to tell the shop's bots. */
    events: [] as Array<Record<string, unknown>>,
    /** What the route handed the hub when a board connected. */
    boards: [] as Array<{ name: string; headers: Record<string, string | null> }>,
  };
  const env = {
    DB: db,
    URL_ENCRYPTION_KEY: KEY,
    SESSION_SECRET: "session-test-secret",
    RATE_LIMIT_5: { limit: async () => ({ success: true }) },
    RATE_LIMIT_10: { limit: async () => ({ success: true }) },
    RATE_LIMIT_20: { limit: async () => ({ success: true }) },
    RATE_LIMIT_30: { limit: async () => ({ success: true }) },
    SHOP_HUB: {
      getByName: (name: string) => ({
        async poweredOff(shop: string, machine: string) { hub.poweredOff.push([shop, machine]); },
        async deviceRead(shop: string, device: string, view: Record<string, unknown>) { hub.reads.push([shop, device, view]); },
        async shopEvent(event: Record<string, unknown>) { hub.events.push(event); },
        async idleEvents() {},
        async pagesChanged() {},
        async fetch(request: Request) {
          const read = (header: string) => request.headers.get(header);
          hub.boards.push({ name, headers: { shop: read("x-prism-hub-shop"), board: read("x-prism-hub-board"), device: read("x-prism-hub-device"), authorization: read("authorization") } });
          return new Response("hub");
        },
      }),
    },
  } as unknown as Env;
  const ticket = async (publicId: string) => (await mintResourceTicket(env.SESSION_SECRET, "shop-code", publicId)).ticket;
  const app = createApp();
  const call = (path: string, token: string | null = PLAYER, init: RequestInit = {}) =>
    app.fetch(new Request(`https://prism.test${path}`, {
      ...init,
      headers: {
        ...((init.headers as Record<string, string> | undefined) ?? {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
    }), env);
  const json = async (response: Response): Promise<any> => ((await response.json()) as { data: unknown }).data;
  const jsonAs = async <T>(response: Response): Promise<T> => ((await response.json()) as { data: T }).data;
  const watch = () => {
    sqlite.run("INSERT INTO ha_event_connections(shop_id,connection_id,since) VALUES ('shop-id',?,?)", [connection.id, now]);
    const state = (device: string, capability: string, key: string, value: unknown) =>
      sqlite.run(
        `INSERT INTO device_state(shop_id,device_id,capability,key,value_json,authority,changed_at)
         VALUES ('shop-id',?,?,?,?,'observed',?)`,
        [device, capability, key, JSON.stringify(value), now],
      );
    state("cab", "power", "power", "off");
    state("cab", "climate", "view", view);
  };
  const recorded = () => (sqlite.query("SELECT (SELECT COUNT(*) FROM shop_events WHERE kind='change') + (SELECT COUNT(*) FROM device_state) AS n").get() as { n: number }).n;
  return { sqlite, db, env, call, json, jsonAs, ticket, watch, recorded, hub, connection };
}

/** Home Assistant as the unwatched path sees it: asked on demand. */
const homeAssistant = () => {
  const calls: Array<{ method: string; path: string }> = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? "GET", path: url.pathname });
    if (url.pathname.startsWith("/api/services/")) return Response.json([]);
    if (url.pathname === "/api/states/climate.room")
      return Response.json({
        state: "cool",
        attributes: {
          hvac_modes: ["off", "cool"], min_temp: 16, max_temp: 30, target_temp_step: 1,
          temperature: 24, current_temperature: 27, fan_mode: "low", fan_modes: ["auto", "low"],
        },
      });
    if (url.pathname.startsWith("/api/states/")) return Response.json({ state: "on" });
    return new Response("", { status: 404 });
  }) as typeof fetch);
  return { calls, spy };
};

describe("device page state", () => {
  for (const power of ["on", "off", null]) it(`accepts the merchant keep-on action and validates real power=${power}`, async () => {
    const { call, watch, sqlite } = await fixture();
    watch();
    sqlite.run("UPDATE device_state SET value_json=? WHERE device_id='cab' AND key='power'", [JSON.stringify(power)]);
    const ha = homeAssistant();
    const operationId = crypto.randomUUID();
    try {
      const response = await call("/api/v1/merchant/machines/cab/actions", ADMIN, {
        method: "POST", body: JSON.stringify({ operationId, action: "power.keep" }),
      });
      expect(response.status).toBe(power === "on" ? 200 : 502);
      expect(sqlite.query("SELECT action,status,staff_id FROM device_operations WHERE id=?").get(operationId)).toEqual({
        action: "power.keep", status: power === "on" ? "succeeded" : "failed", staff_id: "user:boss",
      });
      expect(ha.calls).toEqual([]);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("answers a signed-out scan with the machine and no state", async () => {
    const { call, jsonAs, ticket, sqlite } = await fixture();
    const ha = homeAssistant();
    try {
      const res = await call(`/api/v1/devices/session/bootstrap?ticket=${await ticket("cab")}`, null);
      expect(res.status).toBe(200);
      const data = await jsonAs<{ machine: { publicId: string; capabilities: { power: boolean; climate: boolean } }; state: unknown }>(res);
      expect(data.machine).toMatchObject({ publicId: "cab", capabilities: { power: true, climate: true } });
      expect(data.state).toBeNull();
      expect(ha.calls).toEqual([]);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("carries a watched device's stored facts in the first read and never asks Home Assistant", async () => {
    const { call, jsonAs, ticket, watch, sqlite } = await fixture();
    watch();
    const ha = homeAssistant();
    try {
      const res = await call(`/api/v1/devices/session/bootstrap?ticket=${await ticket("cab")}`);
      const { state } = await jsonAs<{ state: { gate: string; power: string; climate: unknown; device: unknown } }>(res);
      expect(state.gate).toBe("ready");
      expect(state.device).toEqual({ watching: true, power: "off", climate: view });
      // The older fields only exist for clients that have not moved to `device`.
      expect(state.power).toBe("unmanaged");
      expect(state.climate).toBeNull();
      expect(ha.calls).toEqual([]);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("leaves an unwatched device's state to the page's channel, without asking Home Assistant", async () => {
    const { call, jsonAs, ticket, sqlite } = await fixture();
    const ha = homeAssistant();
    try {
      const res = await call(`/api/v1/devices/session/bootstrap?ticket=${await ticket("cab")}`);
      const { state } = await jsonAs<{ state: { device: unknown } }>(res);
      // No power or climate at all: an unknown value is not sent as if it were one.
      expect(state.device).toEqual({ watching: false });
      expect(ha.calls).toEqual([]);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("asks Home Assistant for both power and climate at once when unwatched, and records nothing", async () => {
    const { call, json, ticket, recorded, sqlite } = await fixture();
    const ha = homeAssistant();
    try {
      const res = await call(`/api/v1/devices/session/device?ticket=${await ticket("cab")}`);
      expect(await json(res)).toEqual({ watching: false, power: "on", climate: view });
      expect(ha.calls.map((call) => call.path).sort()).toEqual(["/api/states/climate.room", "/api/states/switch.cab"]);
      expect(recorded()).toBe(0);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("answers from the stored facts while watched", async () => {
    const { call, json, ticket, watch, sqlite } = await fixture();
    watch();
    const ha = homeAssistant();
    try {
      const res = await call(`/api/v1/devices/session/device?ticket=${await ticket("cab")}`);
      expect(await json(res)).toEqual({ watching: true, power: "off", climate: view });
      const power = await call(`/api/v1/devices/session/power?ticket=${await ticket("cab")}`);
      expect(await json(power)).toEqual({ power: "off" });
      expect(ha.calls).toEqual([]);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("keeps the older state read asking Home Assistant for clients that still rely on it", async () => {
    const { call, jsonAs, ticket, sqlite } = await fixture();
    const ha = homeAssistant();
    try {
      const old = await jsonAs<{ power: string; climate: { mode: string } }>(await call(`/api/v1/devices/session/state?ticket=${await ticket("cab")}`));
      expect(old).toMatchObject({ power: "on", climate: { mode: "cool" } });
      expect(ha.calls.length).toBe(2);
      ha.calls.length = 0;
      const lean = await jsonAs<{ power: string; climate: unknown }>(
        await call(`/api/v1/devices/session/state?ticket=${await ticket("cab")}&includePower=0&includeClimate=0`));
      expect(lean).toMatchObject({ power: "unmanaged", climate: null });
      expect(ha.calls).toEqual([]);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("answers a power action with what Home Assistant shows after it, and hands that to the hub", async () => {
    const { call, json, ticket, recorded, hub, sqlite } = await fixture();
    const ha = homeAssistant();
    try {
      const res = await call("/api/v1/devices/session/actions", PLAYER, {
        method: "POST",
        body: JSON.stringify({ ticket: await ticket("cab"), operationId: crypto.randomUUID(), action: "power.on" }),
      });
      expect(res.status).toBe(200);
      expect((await json(res)).device).toEqual({ power: "on", climate: view });
      expect(ha.calls[0]).toEqual({ method: "POST", path: "/api/services/switch/turn_on" });
      // It showed on at the first read, so it was not read again.
      expect(ha.calls.slice(1).map((entry) => entry.path).sort()).toEqual(["/api/states/climate.room", "/api/states/switch.cab"]);
      expect(hub.reads).toEqual([["shop-id", "cab", { power: "on", climate: view }]]);
      // Only the request and its result are logged; a read is not recorded as a state change.
      expect((sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE kind='change'").get() as { n: number }).n).toBe(0);
      expect(recorded()).toBe(0);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("reads an air conditioner a few times when it does not show the setting yet, and answers with the last read", async () => {
    const { call, json, ticket, sqlite } = await fixture();
    const ha = homeAssistant();
    try {
      const res = await call("/api/v1/devices/session/actions", PLAYER, {
        method: "POST",
        body: JSON.stringify({ ticket: await ticket("cab"), operationId: crypto.randomUUID(), action: "climate.set_temperature", temperature: 23 }),
      });
      expect(res.status).toBe(200);
      // This Home Assistant keeps saying 24°, which is what the page is told.
      expect((await json(res)).device).toEqual({ power: "on", climate: view });
      expect(ha.calls[0]).toEqual({ method: "POST", path: "/api/services/climate/set_temperature" });
      expect(ha.calls.filter((entry) => entry.path === "/api/states/climate.room")).toHaveLength(3);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("answers a watched device's action from storage and leaves telling its pages to its watcher", async () => {
    const { call, json, ticket, watch, hub, sqlite } = await fixture();
    watch();
    // The watcher's event has already been stored.
    sqlite.run("UPDATE device_state SET value_json='\"on\"' WHERE device_id='cab' AND capability='power'");
    const ha = homeAssistant();
    try {
      const res = await call("/api/v1/devices/session/actions", PLAYER, {
        method: "POST",
        body: JSON.stringify({ ticket: await ticket("cab"), operationId: crypto.randomUUID(), action: "power.on" }),
      });
      expect((await json(res)).device).toEqual({ power: "on", climate: view });
      expect(ha.calls).toEqual([{ method: "POST", path: "/api/services/switch/turn_on" }]);
      expect(hub.reads).toEqual([]);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });
});

describe("one device's state for the board", () => {
  it("asks Home Assistant for a device with no state of its own, and records nothing", async () => {
    const { call, json, recorded, sqlite } = await fixture();
    const ha = homeAssistant();
    try {
      const state = await json(await call("/api/v1/merchant/machines/cab/state", ADMIN));
      expect(state).toEqual({ watching: false, power: "on", climate: view });
      expect(ha.calls.length).toBe(2);
      expect(recorded()).toBe(0);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("answers a watched device from its stored facts without asking Home Assistant", async () => {
    const { call, json, watch, sqlite } = await fixture();
    watch();
    const ha = homeAssistant();
    try {
      expect(await json(await call("/api/v1/merchant/machines/cab/state", ADMIN))).toEqual({ watching: true, power: "off", climate: view });
      expect(ha.calls).toEqual([]);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("keeps the table seats apart: they are not Home Assistant state and reading them asks it nothing", async () => {
    const { call, json, sqlite } = await fixture();
    const ha = homeAssistant();
    try {
      const table = await json(await call("/api/v1/merchant/machines/cab/table", ADMIN));
      expect(table).toEqual({ table: null });
      expect(ha.calls).toEqual([]);
      expect((await call("/api/v1/merchant/machines/cab/table", PLAYER)).status).toBe(403);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });
});

describe("shop-wide board state", () => {
  const BOARD = "/api/v1/merchant/machines/states?shopId=shop-id";
  const idle = { watching: false, power: null, climate: null };

  it("asks Home Assistant for every device with no state of its own, in one read, and records nothing", async () => {
    const { call, json, sqlite, recorded } = await fixture();
    sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('door','door','shop-id','Door','')");
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
       VALUES ('shop-id','door','door','{"lockId":7}','{}','2026-01-01','2026-01-01')`,
    );
    const ha = homeAssistant();
    try {
      const board = await json(await call(BOARD, ADMIN));
      // The door has nothing to show, so it is not part of the board's state.
      expect(board.states).toEqual({
        cab: { watching: false, power: "on", climate: view },
        io: { watching: false, power: "on" },
      });
      expect(ha.calls.map((entry) => entry.path).sort())
        .toEqual(["/api/states/climate.room", "/api/states/switch.cab", "/api/states/switch.io"]);
      expect(recorded()).toBe(0);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("answers a watched device from its stored facts and asks Home Assistant only for the others", async () => {
    const { call, json, watch, sqlite, db } = await fixture();
    // The IO's switch lives on a second Home Assistant that nothing watches.
    const other = await newHaConnection("https://ha2.test", "control-2", KEY);
    await writeHaConnection(db, "shop-id", other).run();
    sqlite.run(
      "UPDATE device_capabilities SET config_json=? WHERE device_id='io' AND capability='power'",
      [JSON.stringify({ connectionId: other.id, entityId: "switch.io" })],
    );
    watch();
    const ha = homeAssistant();
    try {
      const board = await json(await call(BOARD, ADMIN));
      expect(board.states).toEqual({
        cab: { watching: true, power: "off", climate: view },
        io: { watching: false, power: "on" },
      });
      expect(ha.calls).toEqual([{ method: "GET", path: "/api/states/switch.io" }]);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("asks Home Assistant nothing when every device is watched", async () => {
    const { call, json, watch, sqlite } = await fixture();
    watch();
    const ha = homeAssistant();
    try {
      const board = await json(await call(BOARD, ADMIN));
      expect(board.states.cab).toEqual({ watching: true, power: "off", climate: view });
      expect(ha.calls.map((entry) => entry.path)).not.toContain("/api/states/switch.cab");
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });

  it("treats a device whose Home Assistant cannot be reached as unknown, not as failed", async () => {
    const { call, json, sqlite } = await fixture();
    const spy = spyOn(globalThis, "fetch").mockImplementation((async () => { throw new TypeError("offline"); }) as unknown as typeof fetch);
    try {
      const res = await call(BOARD, ADMIN);
      expect(res.status).toBe(200);
      expect((await json(res)).states).toEqual({ cab: idle, io: { watching: false, power: null } });
    } finally { spy.mockRestore(); sqlite.close(); }
  });

  it("needs a shop, and only shows it to that shop's members", async () => {
    const { call, sqlite } = await fixture();
    try {
      expect((await call("/api/v1/merchant/machines/states", ADMIN)).status).toBe(400);
      // A signed-in player who is not a member of the shop.
      expect((await call(BOARD, PLAYER)).status).toBe(403);
      expect((await call(BOARD, null)).status).toBe(401);
    } finally { sqlite.close(); }
  });
});

describe("board live channel", () => {
  const WS = "/api/v1/merchant/machines/ws?shopId=shop-id";
  const upgrade = { upgrade: "websocket" };

  it("hands a member's connection to the shop's hub as a board, without the caller's credentials", async () => {
    const { call, hub, sqlite } = await fixture();
    try {
      const res = await call(WS, ADMIN, { headers: upgrade });
      expect(res.status).toBe(200);
      expect(hub.boards).toEqual([{ name: "shop-id", headers: { shop: "shop-id", board: "1", device: null, authorization: null } }]);
    } finally { sqlite.close(); }
  });

  it("is only for a WebSocket upgrade from a member of the shop", async () => {
    const { call, hub, sqlite } = await fixture();
    try {
      expect((await call(WS, ADMIN)).status).toBe(426);
      expect((await call("/api/v1/merchant/machines/ws", ADMIN, { headers: upgrade })).status).toBe(400);
      expect((await call(WS, PLAYER, { headers: upgrade })).status).toBe(403);
      expect((await call(WS, null, { headers: upgrade })).status).toBe(401);
      expect(hub.boards).toEqual([]);
    } finally { sqlite.close(); }
  });

  it("refuses a browser page from another origin, because the session is a cookie", async () => {
    const { call, hub, env, sqlite } = await fixture();
    (env as unknown as { APP_ORIGIN: string }).APP_ORIGIN = "https://prism.test";
    try {
      expect((await call(WS, ADMIN, { headers: { ...upgrade, origin: "https://evil.example" } })).status).toBe(403);
      expect(hub.boards).toEqual([]);
      expect((await call(WS, ADMIN, { headers: { ...upgrade, origin: "https://prism.test" } })).status).toBe(200);
      expect(hub.boards).toHaveLength(1);
    } finally { sqlite.close(); }
  });
});

describe("telling bots what happened", () => {
  it("does not announce accepted power commands before HA confirms a transition, including Bot and idle commands", async () => {
    const { db, env, hub, sqlite } = await fixture();
    const ha = homeAssistant();
    try {
      sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop-id','p1','active',?)", [new Date().toISOString()]);
      const device = (await loadResource(db, "shop-id", "cab"))!;
      const bus = createRuntimeBus({ db, env, shopId: "shop-id" });
      await bus.perform({ device, action: "power.on", actor: { type: "player", playerId: "p1" }, via: { channel: "bot", resourceId: "bot-1" } });
      await bus.perform({ device, action: "power.off", actor: { type: "staff", staffId: "boss" } });
      // The hub's own idle power-off: its listeners reach the hub in hand, which tells the bots.
      const own: unknown[] = [];
      await createRuntimeBus({ db, env, shopId: "shop-id", via: { channel: "system", resourceId: null },
        hub: { async shopEvent(event: unknown) { own.push(event); }, async idleEvents() {}, async poweredOff() {}, async pagesChanged() {} } })
        .perform({ device, action: "power.off", actor: { type: "system" } });
      expect(own).toEqual([expect.objectContaining({ key: "power.off.idle.sent", via: "system" })]);
      // An attempt is told as one, by how it went; that the machine came on is Home Assistant's to say.
      expect((hub.events as Array<Record<string, unknown>>).map((event) => [event.key, event.via, event.botId ?? null]))
        .toEqual([["power.on.sent", "bot", "bot-1"], ["power.off.sent", null, null]]);
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  });
});

describe("switching a shared power supply off", () => {
  const off = async (machine: string, runtime: { hub?: Parameters<typeof createRuntimeBus>[0]["hub"] } = {}) => {
    const { db, env, hub, sqlite } = await fixture();
    const ha = homeAssistant();
    try {
      const device = (await loadResource(db, "shop-id", machine))!;
      const bus = createRuntimeBus({ db, env, shopId: "shop-id", ...runtime });
      const done = await bus.perform({ device, action: "power.off", actor: { type: "system" } });
      return { status: done.operation.status, poweredOff: hub.poweredOff };
    } finally { ha.spy.mockRestore(); sqlite.close(); }
  };

  it("tells the shop hub, so the watch moves without waiting out the lease", async () => {
    expect(await off("io")).toEqual({ status: "succeeded", poweredOff: [["shop-id", "io"]] });
  });

  it("also tells the hub for a resource without an IO, since other IOs may share its power", async () => {
    expect((await off("cab")).poweredOff).toEqual([["shop-id", "cab"]]);
  });

  it("tells the hub in hand of its own power-offs, never through its object", async () => {
    const own: unknown[][] = [];
    const hub = { async shopEvent() {}, async idleEvents() {}, async poweredOff(...args: unknown[]) { own.push(args); }, async pagesChanged() {} };
    expect((await off("io", { hub })).poweredOff).toEqual([]);
    expect(own).toEqual([["shop-id", "io"]]);
  });
});

describe("free-resource scan-page actor and result announcements", () => {
  const linkPlayer = (sqlite: Database, playerId = "p-sweet", name = "Sweet") => {
    const now = new Date().toISOString();
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop-id',?,'active',?)", [playerId, now]);
    sqlite.run(
      "INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop-id',?,'web-account','player-one',NULL,?)",
      [playerId, now],
    );
    sqlite.run(
      "INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop-id',?,'onebot','10001',?,?)",
      [playerId, JSON.stringify({ default: name }), now],
    );
  };

  const renderAnnouncement = (frame: Record<string, unknown>) =>
    (announcementMessage(frame as never) as Array<{ text?: string; player?: { displayName: string | null } }>)
      .map((part) => part.text ?? part.player?.displayName ?? "")
      .join("");

  it("announces a linked player and target temperature on a free resource scan page instead of 店员", async () => {
    const { call, ticket, hub, sqlite } = await fixture();
    linkPlayer(sqlite, "p-sweet", "Sweet");
    const ha = homeAssistant();
    try {
      const powerRes = await call("/api/v1/devices/session/actions", PLAYER, {
        method: "POST",
        body: JSON.stringify({ ticket: await ticket("cab"), operationId: crypto.randomUUID(), action: "power.on" }),
      });
      expect(powerRes.status).toBe(200);

      const tempRes = await call("/api/v1/devices/session/actions", PLAYER, {
        method: "POST",
        body: JSON.stringify({ ticket: await ticket("cab"), operationId: crypto.randomUUID(), action: "climate.set_temperature", temperature: 23 }),
      });
      expect(tempRes.status).toBe(200);

      const ops = sqlite.query("SELECT action, player_id, staff_id FROM device_operations ORDER BY rowid").all();
      expect(ops).toEqual([
        { action: "power.on", player_id: "p-sweet", staff_id: null },
        { action: "climate.set_temperature", player_id: "p-sweet", staff_id: null },
      ]);
      const evs = sqlite.query("SELECT kind, name, player_id, staff_id FROM shop_events ORDER BY rowid").all();
      expect(evs).toEqual([
        { kind: "request", name: "power.on", player_id: "p-sweet", staff_id: null },
        { kind: "result", name: "power.on", player_id: "p-sweet", staff_id: null },
        { kind: "request", name: "climate.set_temperature", player_id: "p-sweet", staff_id: null },
        { kind: "result", name: "climate.set_temperature", player_id: "p-sweet", staff_id: null },
      ]);

      expect(hub.events.map((event) => renderAnnouncement(event))).toEqual([
        "✅ Sweet 在扫码页开启了 Cabinet",
        "🌡️ Sweet 在扫码页将 Cabinet 温度调至 23°C",
      ]);
      expect(hub.events[1]).toMatchObject({
        key: "climate.set_temperature.sent",
        via: "page",
        player: { playerId: "p-sweet", displayName: "Sweet" },
        values: { temperature: "23" },
      });
    } finally {
      ha.spy.mockRestore();
      sqlite.close();
    }
  });

  it("never records or announces an unlinked scan-page user as staff or 店员", async () => {
    const { call, ticket, hub, sqlite } = await fixture();
    const ha = homeAssistant();
    try {
      const res = await call("/api/v1/devices/session/actions", PLAYER, {
        method: "POST",
        body: JSON.stringify({ ticket: await ticket("cab"), operationId: crypto.randomUUID(), action: "climate.set_temperature", temperature: 24 }),
      });
      expect(res.status).toBe(200);

      expect(sqlite.query("SELECT player_id, staff_id FROM device_operations").all()).toEqual([
        { player_id: null, staff_id: null },
      ]);
      expect(sqlite.query("SELECT kind, name, player_id, staff_id FROM shop_events ORDER BY rowid").all()).toEqual([
        { kind: "request", name: "climate.set_temperature", player_id: null, staff_id: null },
        { kind: "result", name: "climate.set_temperature", player_id: null, staff_id: null },
      ]);
      expect(hub.events).toHaveLength(1);
      expect(hub.events[0]).toMatchObject({ key: "climate.set_temperature.sent", via: "page", player: null, values: { temperature: "24" } });
      expect(renderAnnouncement(hub.events[0]!)).toBe("🌡️ 玩家 在扫码页将 Cabinet 温度调至 24°C");
    } finally {
      ha.spy.mockRestore();
      sqlite.close();
    }
  });

  it("attributes early scan-page refusals to the linked player rather than 店员", async () => {
    const { call, ticket, hub, watch, sqlite, connection } = await fixture();
    const now = new Date().toISOString();
    linkPlayer(sqlite, "p-sweet", "Sweet");
    sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('coin-cab','coin-cab','shop-id','Maimai','')");
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
       VALUES ('shop-id','coin-cab','power',?,'{}',?,?)`,
      [JSON.stringify({ connectionId: connection.id, entityId: "switch.cab" }), now, now],
    );
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
       VALUES ('shop-id','coin-cab','hinata_io','{"transport":"external","keys":[]}',?,?,?)`,
      [JSON.stringify({ url: await encryptSecret("https://io.test/coin", KEY), password: await encryptSecret("pass", KEY) }), now, now],
    );
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
       VALUES ('shop-id','coin-cab','keys','{"buttons":[{"id":"coin","name":"投币","mode":"keyboard","key":32}]}','{}',?,?)`,
      [now, now],
    );
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
       VALUES ('shop-id','coin-cab','coin','{"keyId":"coin","cap":null,"afterSwipe":false}','{}',?,?)`,
      [now, now],
    );
    watch();
    sqlite.run(
      `INSERT INTO device_state(shop_id,device_id,capability,key,value_json,authority,changed_at)
       VALUES ('shop-id','coin-cab','power','power','"off"','observed',?)`,
      [now],
    );

    const res = await call("/api/v1/devices/session/actions", PLAYER, {
      method: "POST",
      body: JSON.stringify({ ticket: await ticket("coin-cab"), operationId: crypto.randomUUID(), action: "coin" }),
    });
    expect(res.status).toBe(409);
    expect(sqlite.query("SELECT kind, name, player_id, staff_id FROM shop_events").all()).toEqual([
      { kind: "signal", name: "coin.refused", player_id: "p-sweet", staff_id: null },
    ]);
    expect(hub.events).toHaveLength(1);
    expect(renderAnnouncement(hub.events[0]!)).toBe("⛔ Sweet 在扫码页投币被拒绝：设备未开机");
    sqlite.close();
  });

  it("attributes free-resource aime.scan to the linked player and never labels an unlinked user as staff", async () => {
    const { call, ticket, hub, sqlite } = await fixture();
    const now = new Date().toISOString();
    sqlite.run("INSERT INTO cards(id,user_id,label,card_type,access_code) VALUES ('card-1','player-one','Main','aime','01234567890123456789')");
    sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('ext-io','ext-io','shop-id','舞萌','')");
    sqlite.run(
      `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
       VALUES ('shop-id','ext-io','hinata_io','{"transport":"external","keys":[]}',?,?,?)`,
      [JSON.stringify({ url: await encryptSecret("https://io.test/card", KEY) }), now, now],
    );
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === "io.test") return Response.json({ ok: true });
      return new Response("", { status: 404 });
    }) as typeof fetch);

    try {
      const unlinkedRes = await call("/api/v1/machines/login", PLAYER, {
        method: "POST",
        body: JSON.stringify({ ticket: await ticket("ext-io"), cardId: "card-1", operationId: crypto.randomUUID() }),
      });
      expect(unlinkedRes.status).toBe(200);
      expect(sqlite.query("SELECT player_id, staff_id FROM device_operations").all()).toEqual([
        { player_id: null, staff_id: null },
      ]);
      expect(renderAnnouncement(hub.events[0]!)).toBe("💳 玩家 在扫码页给 舞萌 虚拟刷卡");

      hub.events.length = 0;
      linkPlayer(sqlite, "p-sweet", "Sweet");
      const linkedRes = await call("/api/v1/machines/login", PLAYER, {
        method: "POST",
        body: JSON.stringify({ ticket: await ticket("ext-io"), cardId: "card-1", operationId: crypto.randomUUID() }),
      });
      expect(linkedRes.status).toBe(200);
      expect(sqlite.query("SELECT player_id, staff_id FROM device_operations ORDER BY rowid").all()).toEqual([
        { player_id: null, staff_id: null },
        { player_id: "p-sweet", staff_id: null },
      ]);
      expect(renderAnnouncement(hub.events[0]!)).toBe("💳 Sweet 在扫码页给 舞萌 虚拟刷卡");
    } finally {
      spy.mockRestore();
      sqlite.close();
    }
  });
});
