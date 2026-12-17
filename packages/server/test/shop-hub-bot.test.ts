import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { parseBotConfigV2 } from "@prism/core";
import { groupsOf } from "./announce-groups.js";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createD1DatabaseFromSqlite, type SqliteD1PreparedStatement } from "../src/local-server.js";
import { sha256Hex } from "../src/crypto.js";
import { ShopHub } from "../src/durable-objects/shop-hub.js";
import { botRequestUrl, parseBotFrame } from "../src/durable-objects/shop-hub-bot.js";

const migrations = resolve(import.meta.dir, "../../../migrations");
const TOKEN = "integration_test_token";

class FakeSocket {
  readyState = 1;
  readonly sent: string[] = [];
  attachment: unknown = null;
  tags: string[] | null = null;
  closed: { code?: number; reason?: string } | null = null;
  send(payload: string) { this.sent.push(payload); }
  close(code?: number, reason?: string) { this.closed = { code, reason }; }
  serializeAttachment(value: unknown) { this.attachment = value; }
  deserializeAttachment() { return this.attachment; }
}

beforeEach(() => {
  (globalThis as any).WebSocketPair = class {
    0 = new FakeSocket();
    1 = new FakeSocket();
  };
});
afterEach(() => {
  delete (globalThis as any).WebSocketPair;
});

/** Insert or replace a standalone `shop_bots` row using canonical `BotConfigV2`. */
function insertBot(
  sqlite: Database,
  id: string,
  config: Record<string, unknown> = {},
  opts: { name?: string; enabled?: number; tokenId?: string | null; adapter?: "koishi" | "qq_official" } = {},
) {
  const { tokenId: cfgToken, ...rest } = config as { tokenId?: unknown };
  const tokenId = opts.tokenId !== undefined ? opts.tokenId : typeof cfgToken === "string" ? cfgToken : "t1";
  sqlite.run(
    `INSERT OR REPLACE INTO shop_bots(shop_id,id,public_id,name,enabled,adapter,token_id,config_json,secret_json,created_at,updated_at)
     VALUES ('shop',?,?,?,?,?,?,?,'{}','2026-01-01','2026-01-01')`,
    [
      id,
      `pub-${id}`,
      opts.name ?? "前台 Bot",
      opts.enabled ?? 1,
      opts.adapter ?? "koishi",
      tokenId,
      JSON.stringify(parseBotConfigV2(rest)),
    ],
  );
}

/** The standalone bot holding the fixture's credential. */
function addBot(sqlite: Database) {
  insertBot(sqlite, "bot-1", {}, { name: "bot" });
  return { id: "bot-1" };
}

async function fixture(options: { databaseLatency?: boolean } = {}) {
  const sqlite = new Database(":memory:");
  for (const name of readdirSync(migrations).filter((s) => s.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);
  sqlite.run("PRAGMA foreign_keys=OFF");
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','A',0,0,80,'u')");
  sqlite.run("INSERT INTO shop_billing_settings(shop_id,billing_enabled,auto_register) VALUES ('shop',1,1)");
  sqlite.run(
    `INSERT INTO api_tokens(shop_id,id,label,role,token_prefix,token_hash,status,created_at)
     VALUES ('shop','t1','bot','integration','integ',?, 'active', '2026-01-01')`,
    [await sha256Hex(TOKEN)],
  );
  const sockets: FakeSocket[] = [];
  const state = new Map<string, unknown>();
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    storage: {
      async get<T>(key: string) { return structuredClone(state.get(key)) as T | undefined; },
      async put(key: string, value: unknown) { state.set(key, structuredClone(value)); },
      async delete(key: string | string[]) { for (const k of [key].flat()) state.delete(k); return true; },
      async list({ prefix }: { prefix: string }) { return new Map([...state].filter(([k]) => k.startsWith(prefix))); },
      async setAlarm() {},
      async deleteAlarm() {},
    },
    acceptWebSocket(ws: FakeSocket, tags?: string[]) { ws.tags = tags ?? null; sockets.push(ws); },
    getWebSockets(tag?: string) { return tag ? sockets.filter((ws) => !ws.tags || ws.tags.includes(tag)) : sockets; },
    waitUntil(task: Promise<unknown>) { tasks.push(task); },
  };
  const db = createD1DatabaseFromSqlite(sqlite);
  if (options.databaseLatency) {
    const originalPrepare: (sql: string) => SqliteD1PreparedStatement = db.prepare;
    db.prepare = (sql) => {
      const statement = originalPrepare(sql);
      const bind = statement.bind.bind(statement);
      statement.bind = (...values) => {
        const bound = bind(...values);
        const first = bound.first.bind(bound);
        bound.first = async <T>() => {
          const result = await first<T>();
          // D1 yields to other requests while a database round trip completes.
          await new Promise((resolve) => setTimeout(resolve, 1));
          return result;
        };
        return bound;
      };
      return statement;
    };
  }
  const env = {
    DB: db,
    SESSION_SECRET: "s",
    RATE_LIMIT_5: { limit: async () => ({ success: true }) },
  };
  const hub = new ShopHub(ctx as any, env as any);
  const response = await hub.fetch(new Request("https://prism.test/api/v1/shops/shop-code/integration/ws", {
    headers: { Upgrade: "websocket", authorization: `Bearer ${TOKEN}`, "x-prism-hub-shop": "shop", "x-prism-hub-shop-code": "shop-code" },
  }));
  expect(response.status).toBe(101);
  const ws = sockets[0]!;
  const send = async (frame: unknown) => {
    await hub.webSocketMessage(ws as any, JSON.stringify(frame));
    return JSON.parse(ws.sent.at(-1) ?? "null");
  };
  return { sqlite, hub, ws, send, state, sockets, env, tasks };
}

describe("bot connection", () => {
  for (const limit of [30, 5]) it(`answers concurrent public-code redemptions without rejecting valid players (limit=${limit})`, async () => {
    const { hub, ws, sqlite } = await fixture({ databaseLatency: true });
    try {
      sqlite.run(`INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','coupon','gift','活动券',1,'active')`);
      sqlite.run(`INSERT INTO presents(shop_id,id,name,once_per_player,grants_json) VALUES ('shop','gift','活动礼物',1,?)`,
        [JSON.stringify([{ assetType: "coupon", assetCode: "gift", amount: 1, mergeStrategy: "stack" }])]);
      sqlite.run(`INSERT INTO redeem_codes(shop_id,id,code,present_id,max_use_count) VALUES ('shop','shared','PUBLIC','gift',?)`, [limit]);
      for (let i = 0; i < 20; i++) {
        sqlite.run(`INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop',?,'active','2026-01-01')`, [`p${i}`]);
        sqlite.run(`INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop',?,'onebot',?,'2026-01-01')`, [`p${i}`, `player-${i}`]);
      }
      const redeem = (id: string, subject: string) => hub.webSocketMessage(ws as any, JSON.stringify({
        type: "request", id, method: "POST", path: "integration/players/by-identity/redeem",
        body: { identity: { provider: "onebot", subject }, code: "PUBLIC" },
      }));
      await Promise.all(Array.from({ length: 20 }, (_, i) => redeem(`redeem-${i}`, `player-${i}`)));
      const replies = ws.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === "response");
      expect(replies).toHaveLength(20);
      expect(replies.filter((reply) => reply.status === 200)).toHaveLength(Math.min(limit, 20));
      expect(replies.filter((reply) => reply.status !== 200).map((reply) => reply.body.error.code))
        .toEqual(Array(Math.max(20 - limit, 0)).fill("REDEEM_CODE_MAX_USE_REACHED"));
      const firstPlayer = (sqlite.query(`SELECT i.subject FROM present_claims r JOIN player_identities i ON i.shop_id=r.shop_id AND i.player_id=r.player_id LIMIT 1`).get() as { subject: string }).subject;
      await redeem("repeat", firstPlayer);
      const repeat = JSON.parse(ws.sent.at(-1)!);
      expect(repeat.body.error.code).toBe(limit === 5 ? "REDEEM_CODE_MAX_USE_REACHED" : "PRESENT_ONCE_PER_PLAYER_REDEEMED");
      expect((sqlite.query("SELECT COUNT(*) AS n FROM present_claims").get() as { n: number }).n).toBe(Math.min(limit, 20));
      expect((sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE effects_json IS NOT NULL").get() as { n: number }).n).toBe(Math.min(limit, 20));
      expect((sqlite.query("SELECT COUNT(*) AS n FROM operation_locks").get() as { n: number }).n).toBe(0);
    } finally { sqlite.close(); }
  });

  it("finds a legacy live socket without an HA watch and backfills its credential usage", async () => {
    const { hub, ws, sqlite } = await fixture();
    const bot = addBot(sqlite);
    const usedAt = () => (sqlite.query("SELECT last_used_at FROM api_tokens WHERE id='t1'").get() as { last_used_at: string | null }).last_used_at;
    expect(usedAt()).toBeNull();
    expect(await hub.connectedBots()).toEqual([bot.id]);
    const firstUse = usedAt();
    expect(Number.isFinite(Date.parse(firstUse!))).toBe(true);
    expect(await hub.connectedBots()).toEqual([bot.id]);
    expect(usedAt()).toBe(firstUse);
    ws.readyState = 3;
    expect(await hub.connectedBots()).toEqual([]);
    // Offline is distinct from never connected.
    expect(usedAt()).toBe(firstUse);
    sqlite.close();
  });

  it("excludes live sockets whose resource is disabled or whose credential is revoked or rotated", async () => {
    const { hub, sqlite } = await fixture();
    const bot = addBot(sqlite);
    sqlite.run("UPDATE shop_bots SET enabled=0 WHERE id=?", [bot.id]);
    expect(await hub.connectedBots()).toEqual([]);
    sqlite.run("UPDATE shop_bots SET enabled=1 WHERE id=?", [bot.id]);
    sqlite.run("UPDATE api_tokens SET status='revoked' WHERE id='t1'");
    expect(await hub.connectedBots()).toEqual([]);
    sqlite.run("UPDATE api_tokens SET status='active',token_hash=? WHERE id='t1'", [await sha256Hex("rotated-token")]);
    expect(await hub.connectedBots()).toEqual([]);
    expect((sqlite.query("SELECT last_used_at FROM api_tokens WHERE id='t1'").get() as { last_used_at: string | null }).last_used_at).toBeNull();
    sqlite.close();
  });

  it("runs a request through the shop's integration routes with the bot's token", async () => {
    const { send, sqlite } = await fixture();
    const reply = await send({ type: "request", id: "r1", method: "GET", path: "integration/sessions/active" });
    expect(reply).toMatchObject({ type: "response", id: "r1", status: 200, body: { data: { sessions: [] } } });
    // The platform's own time comes back with it, for the Bot's speed test.
    expect(typeof reply.serverMs).toBe("number");
    sqlite.close();
  });

  it("answers a resent write from memory instead of running it twice", async () => {
    const { send, sqlite } = await fixture();
    const frame = {
      type: "request", id: "w1", method: "POST", path: "integration/players/by-identity/register",
      body: { identity: { provider: "onebot", subject: "10001" }, displayName: "A" },
    };
    const first = await send(frame);
    expect(first.status).toBe(200);
    const second = await send(frame);
    expect(second).toEqual(first);
    expect((sqlite.query("SELECT COUNT(*) AS n FROM players").get() as { n: number }).n).toBe(1);
    sqlite.close();
  });

  it("refuses paths outside the shop's integration routes", async () => {
    const { send, sqlite } = await fixture();
    expect((await send({ type: "request", id: "x", method: "GET", path: "staff/settings" })).status).toBe(404);
    expect((await send({ type: "request", id: "y", method: "GET", path: "integration/../staff/settings" })).status).toBe(404);
    sqlite.close();
  });

  it("ends the connection once its token is revoked", async () => {
    const { send, ws, sqlite } = await fixture();
    sqlite.run("UPDATE api_tokens SET status='revoked'");
    const reply = await send({ type: "request", id: "r2", method: "GET", path: "integration/sessions/active" });
    expect(reply.status).toBe(403);
    expect(ws.closed?.code).toBe(4003);
    sqlite.close();
  });

  it("says a deployment ahead where its rules send it, and that it is over once, when the bot is back", async () => {
    const { hub, ws, sqlite } = await fixture();
    insertBot(sqlite, "bot-res", {
      announceGroups: groupsOf([{ events: ["platform.maintenance"], sources: [], to: ["onebot:42"] }]),
    });
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    const said = () => ws.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === "say")
      .map((frame) => [frame.to, (frame.message as Array<{ text?: string }>).map((part) => part.text ?? "").join("")]);
    await hub.maintenance({ stage: "ahead", minutes: 5, expectedMinutes: 3 });
    expect(said()).toEqual([["onebot:42", "🛠 5 分钟后开始后端维护，预计 3 分钟内完成，期间暂停服务"]]);
    // Over while the bot is connected: said now, and not again when it says hello after the platform restarted.
    await hub.maintenance({ stage: "done" });
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    expect(said().slice(1)).toEqual([["onebot:42", "✅ 后端维护完成，服务已恢复"]]);
    // Over while it was away: said when it is back.
    ws.sent.length = 0;
    await hub.maintenance({ stage: "ahead", minutes: 5, expectedMinutes: 3 });
    const away = ws.deserializeAttachment();
    ws.serializeAttachment(null);
    await hub.maintenance({ stage: "done" });
    ws.serializeAttachment(away);
    expect(said().map(([, text]) => text)).toEqual(["🛠 5 分钟后开始后端维护，预计 3 分钟内完成，期间暂停服务"]);
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    expect(said().map(([, text]) => text).at(-1)).toBe("✅ 后端维护完成，服务已恢复");
    sqlite.close();
  });

  it("sends local schedules on hello and clears them when the bot is disabled", async () => {
    const { hub, ws, sqlite } = await fixture();
    insertBot(
      sqlite,
      "bot-res",
      {
        announceGroups: [
          {
            id: "group",
            name: "Group",
            to: ["onebot:42"],
            events: {},
            templates: {},
            schedules: [{ id: "rule", enabled: true, time: "18:00", additionalTimes: ["19:00"], text: "hello" }],
          },
        ],
      },
      { name: "Bot" },
    );
    const hello = async () => {
      await hub.botsChanged();
      await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1, schedules: true }));
      return ws.sent.map(raw => JSON.parse(raw)).filter(frame => frame.type === "schedules").at(-1);
    };
    expect((await hello()).rules).toEqual([
      {
        id: JSON.stringify(["group", "rule"]),
        groupId: "group",
        enabled: true,
        time: "18:00",
        additionalTimes: ["19:00"],
        text: "hello",
        to: ["onebot:42"],
      },
    ]);
    sqlite.run("UPDATE shop_bots SET enabled=0 WHERE id='bot-res'");
    expect((await hello()).rules).toEqual([]);
    sqlite.close();
  });

  it("plans an idle reminder only for a bot whose rules say it somewhere, by the lead it is set to", async () => {
    const { hub, ws, sqlite, state } = await fixture();
    const configure = (config: Record<string, unknown>) => insertBot(sqlite, "bot-res", config);
    const lead = async () => {
      await hub.botsChanged();
      await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
      return (ws.attachment as { reminderLeadMs: number | null }).reminderLeadMs;
    };
    // A rule that listens for the warning, with somewhere to say it.
    configure({ idleReminderMinutes: 5, announceGroups: groupsOf([{ events: ["idle.reminder"], sources: [], to: ["onebot:42"] }]) });
    expect(await lead()).toBe(300_000);
    // Its hello sets the alarm for the timers as they stand, now that a lead is known.
    expect(state.has("idle")).toBe(true);
    // No rule listens for it, a rule with nowhere to say it, and a lead of 0: none is planned.
    configure({ idleReminderMinutes: 5, announceGroups: groupsOf([{ events: ["card.consumed"], sources: [], to: ["onebot:42"] }]) });
    expect(await lead()).toBeNull();
    configure({ idleReminderMinutes: 5, announceGroups: groupsOf([{ events: ["idle.reminder"], sources: [], to: [] }]) });
    expect(await lead()).toBeNull();
    configure({ idleReminderMinutes: 0, announceGroups: groupsOf([{ events: ["idle.reminder"], sources: [], to: ["onebot:42"] }]) });
    expect(await lead()).toBeNull();
    // What a bot says in its hello about reminders is not asked.
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1, reminderLeadSeconds: 300 }));
    expect((ws.attachment as { reminderLeadMs: number | null }).reminderLeadMs).toBeNull();
    sqlite.close();
  });
});

describe("bot connection route", () => {
  it("hands an authenticated upgrade to the shop's hub, and refuses a bad token", async () => {
    const { createApp } = await import("../src/app.js");
    const { sqlite } = await fixture();
    const env = { DB: createD1DatabaseFromSqlite(sqlite), SESSION_SECRET: "s" } as any;
    const forwarded: Request[] = [];
    // Workers only builds a 101 response together with its WebSocket; copying a response
    // as `new Response(body, response)` keeps it, rebuilding from status and headers does not.
    const BunResponse = globalThis.Response;
    class WorkersResponse extends BunResponse {
      webSocket: WebSocket | null;
      constructor(body?: BodyInit | null, init?: ResponseInit) {
        if (init?.status === 101 && !init.webSocket)
          throw new RangeError("Responses may only be constructed with status codes in the range 200 to 599, inclusive.");
        super(body, init);
        this.webSocket = init?.webSocket ?? null;
      }
    }
    globalThis.Response = WorkersResponse as typeof Response;
    const socket = { kind: "client end" } as unknown as WebSocket;
    env.SHOP_HUB = { getByName: () => ({ async fetch(request: Request) {
      forwarded.push(request);
      return new WorkersResponse(null, { status: 101, webSocket: socket });
    } }) };
    // One fixed path, like a device's `/io/ws`: the credential names the shop.
    const connect = (token: string) => createApp().fetch(new Request("https://prism.test/integration/ws", {
      headers: { Upgrade: "websocket", authorization: `Bearer ${token}`, origin: "https://prism.test" },
    }), env);
    expect((await connect("wrong")).status).toBe(403);
    expect((await connect("")).status).toBe(403);
    // Rejected before the hub: a bad credential learns nothing about the shop.
    expect(forwarded).toHaveLength(0);
    // A credential no bot resource holds does not connect, and connecting adds none.
    const unheld = await connect(TOKEN);
    expect(unheld.status).toBe(403);
    expect(await unheld.json()).toMatchObject({ error: { code: "BOT_RESOURCE_MISSING" } });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM shop_bots").get()).toEqual({ n: 0 });
    addBot(sqlite);
    // No middleware may rebuild the handshake, or the Bot sees a 500.
    try {
      const handshake = await connect(TOKEN);
      expect(handshake.status).toBe(101);
      expect((handshake as InstanceType<typeof WorkersResponse>).webSocket).toBe(socket);
      // The hub is told which shop the credential belongs to.
      expect(forwarded.at(-1)?.headers.get("x-prism-hub-shop")).toBe("shop");
      expect(forwarded.at(-1)?.headers.get("x-prism-hub-shop-code")).toBe("shop-code");
      const used = sqlite.query("SELECT last_used_at FROM api_tokens WHERE shop_id='shop' AND status='active'").get() as { last_used_at: string | null };
      expect(used.last_used_at).not.toBeNull();
    } finally {
      globalThis.Response = BunResponse;
    }
    expect(forwarded[0]?.headers.get("x-prism-hub-shop")).toBe("shop");
    expect(forwarded[0]?.headers.get("x-prism-hub-shop-code")).toBe("shop-code");
    sqlite.close();
  });
});

describe("bot frames", () => {
  it("only reads well-formed requests", () => {
    expect(parseBotFrame("{")).toBeNull();
    expect(parseBotFrame(JSON.stringify({ type: "request", id: "", method: "GET", path: "integration/x" }))).toBeNull();
    expect(parseBotFrame(JSON.stringify({ type: "request", id: "a", method: "DELETE", path: "integration/x" }))).toBeNull();
    expect(parseBotFrame(JSON.stringify({ type: "hello", reminderLeadSeconds: -1 }))).toEqual({ type: "hello" });
  });

  it("maps paths to the shop's routes only", () => {
    expect(botRequestUrl("s", "integration/players/by-identity/wallet")?.pathname).toBe("/api/v1/shops/s/integration/players/by-identity/wallet");
    expect(botRequestUrl("s", "/version")?.pathname).toBe("/version");
    expect(botRequestUrl("s", "integration/sessions/active", { a: 1 })?.search).toBe("?a=1");
    expect(botRequestUrl("s", "player/me")).toBeNull();
  });
});

describe("what a bot is told", () => {
  /** A bot resource holding the test token, announcing `types` in one group. */
  function botResource(sqlite: Database, types: string[]) {
    insertBot(sqlite, "bot-res", {
      announceGroups: groupsOf([{ events: types, sources: [], to: ["onebot:42"] }]),
    });
  }
  const event = (key: string, extra: Record<string, unknown> = {}) =>
    ({ key, resourceId: "m1", resourceName: "舞萌", player: null, values: { verb: "刷卡" }, ...extra });
  const told = (ws: FakeSocket) =>
    ws.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === "say").map((frame) => frame.message[0].text);

  it("says only what its rules listen for, and not what came of its own commands", async () => {
    const { sqlite, hub, ws, send } = await fixture();
    botResource(sqlite, ["card.consumed", "idle.reminder"]);
    await send({ type: "hello", commands: 1 });
    await hub.shopEvent(event("card.consumed"));
    await hub.shopEvent(event("power.changed.on"));
    await hub.shopEvent(event("card.consumed", { botId: "bot-res" }));
    expect(told(ws)).toEqual(["💳 未绑定的卡 在 舞萌 刷卡"]);
    sqlite.close();
  });

  it("tells a bot that does not send commands nothing of the shop's news", async () => {
    const { sqlite, hub, ws, send } = await fixture();
    botResource(sqlite, ["card.consumed", "idle.reminder"]);
    await send({ type: "hello" });
    const before = ws.sent.length;
    await hub.shopEvent(event("card.consumed"));
    await (hub as any).notify([{ reason: "shop_empty", at: 1, devices: [] }]);
    expect(ws.sent.length).toBe(before);
    sqlite.close();
  });

  it("reads its rules again when its settings change", async () => {
    const { sqlite, hub, ws, send } = await fixture();
    botResource(sqlite, ["card.consumed"]);
    await send({ type: "hello", commands: 1 });
    insertBot(sqlite, "bot-res", {
      announceGroups: groupsOf([{ events: ["power.changed.on"], sources: [], to: ["onebot:42"] }]),
    });
    await hub.botsChanged();
    await hub.shopEvent(event("card.consumed"));
    await hub.shopEvent(event("power.changed.on"));
    expect(told(ws)).toEqual(["✅ 舞萌 已开机"]);
    sqlite.close();
  });
});

describe("a bot's commands", () => {
  function botResource(sqlite: Database, config: Record<string, unknown> = {}) {
    insertBot(sqlite, "bot-res", config);
  }
  const from = { provider: "onebot", subject: "10001", name: "一号" };
  const command = (id: string, name: string, args: string[] = [], extra: Record<string, unknown> = {}) =>
    ({ type: "command", id, name, args, from, channel: "onebot:42", ...extra });
  const says = (ws: FakeSocket) => ws.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === "say");
  const text = (frame: { message: Array<{ text?: string; player?: { displayName: string } }> }) =>
    frame.message.map((segment) => segment.text ?? `<${segment.player?.displayName}>`).join("");

  it("renders configured replies and refreshes them after a resource change", async () => {
    const { sqlite, hub, ws } = await fixture();
    botResource(sqlite, { replyTemplates: { "wallet.success": "余额：{balance} {currency}", "login.free": "本群无需入场" } });
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("w1", "wallet")));
    expect(text(says(ws).at(-1))).toBe("余额：0 余额");
    await hub.webSocketMessage(ws as any, JSON.stringify(command("l1", "入场")));
    expect(text(says(ws).at(-1))).toBe("本群无需入场");
    insertBot(sqlite, "bot-res", { replyTemplates: {} });
    await hub.botsChanged();
    await hub.webSocketMessage(ws as any, JSON.stringify(command("w2", "wallet")));
    expect(text(says(ws).at(-1))).toContain("💰 --- 钱包余额 ---");
    sqlite.close();
  });

  it("runs a command once and says its answer, as a reply to it", async () => {
    const { sqlite, hub, ws } = await fixture();
    botResource(sqlite);
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("c1", "wallet")));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("c1", "wallet")));
    const [first, again] = says(ws);
    expect(first).toMatchObject({ type: "say", replyTo: "c1", done: true });
    expect(text(first)).toContain("💰 --- 钱包余额 ---");
    // Sent again after a lost answer: the same words, and nobody registered twice.
    expect(again).toEqual(first);
    expect((sqlite.query("SELECT COUNT(*) AS n FROM players").get() as { n: number }).n).toBe(1);
    sqlite.close();
  });

  it("keeps each command in the bot's own history: what was said, by whom, and how it ended", async () => {
    const { sqlite, hub, ws } = await fixture();
    botResource(sqlite, { playerCommands: "readonly", readOnlyNotice: "请扫码" });
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("c1", "wallet")));
    // Sent again after a lost answer: answered from memory, and not a second command.
    await hub.webSocketMessage(ws as any, JSON.stringify(command("c1", "wallet")));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("c2", "coin", ["mai"])));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("c3", "billing")));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("c4", "redeem", ["GIFT-1234"])));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("c5", "wallet", [], { target: { provider: "onebot", subject: "10002" } })));
    const rows = sqlite.query(
      "SELECT device_id, capability, kind, name, via, via_resource_id, payload_json FROM shop_events WHERE name='bot.command' ORDER BY rowid",
    ).all() as Array<Record<string, string>>;
    expect(rows.map(({ payload_json: _payload, ...row }) => row)).toEqual(Array(5).fill(
      { device_id: "bot-res", capability: "bot", kind: "signal", name: "bot.command", via: "bot", via_resource_id: "bot-res" },
    ));
    expect(rows.map((row) => JSON.parse(row.payload_json!))).toEqual([
      { command: "wallet", args: [], from, channel: "onebot:42", outcome: "answered" },
      { command: "coin", args: ["mai"], from, channel: "onebot:42", outcome: "refused", code: "BOT_READ_ONLY" },
      { command: "billing", args: [], from, channel: "onebot:42", outcome: "refused", code: "PLAYER_HAS_NO_UNSETTLED_SESSIONS" },
      // A gift code could be used again by whoever reads the history.
      expect.objectContaining({ command: "redeem", args: ["***"] }),
      { command: "wallet", args: [], from, target: { provider: "onebot", subject: "10002" }, channel: "onebot:42", outcome: "refused", code: "FORBIDDEN" },
    ]);
    sqlite.close();
  });

  it("decides who may do what: read-only mode, staff acting for others, and refusals in words", async () => {
    const { sqlite, hub, ws } = await fixture();
    botResource(sqlite, { playerCommands: "readonly", readOnlyNotice: "请扫码" });
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("c1", "coin", ["mai"])));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("c2", "wallet", [], { target: { provider: "onebot", subject: "10002" } })));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("c3", "billing")));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("c4", "nope")));
    expect(says(ws).map(text)).toEqual([
      "请扫码",
      "权限不足",
      // A refusal, in the bot's words.
      "您当前没有未结算的账单，无需结账。",
      "不支持这个命令",
    ]);
    sqlite.close();
  });

  it("shows every kiosk's stock, and lets staff who may change the shop restock a product", async () => {
    const { sqlite, hub, ws, tasks } = await fixture();
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','p-staff','active','2026-01-01'),('shop','p-viewer','active','2026-01-01'),('shop','p-player','active','2026-01-01')");
    sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role,permissions_json) VALUES ('m1','shop','u-staff','owner','[]'),('m2','shop','u-viewer','staff','[\"orders.read\"]')");
    sqlite.run("INSERT INTO staff_users(shop_id,id,username,display_name,password_hash,password_salt,role,status,created_at,updated_at) VALUES ('shop','s-viewer','v','看店的','x','y','viewer','active','2026-01-01','2026-01-01')");
    sqlite.run("INSERT INTO shop_staff_accounts(shop_id,user_id,staff_id) VALUES ('shop','u-viewer','s-viewer')");
    sqlite.run(`INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop','p-staff','web-account','u-staff','2026-01-01'),('shop','p-staff','onebot','10001','2026-01-01'),
      ('shop','p-viewer','web-account','u-viewer','2026-01-01'),('shop','p-viewer','onebot','10002','2026-01-01'),('shop','p-player','onebot','10003','2026-01-01')`);
    const goods = (id: string, name: string) => ({ id, name, costs: [{ assetType: "item", assetCode: "ticket", quantity: 1 }], delivery: { kind: "physical", instructions: "" } });
    const kiosk = (id: string, name: string, products: object[], enabled = 1) => {
      sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,hinata_url_encrypted,enabled) VALUES ('shop',?,?,?,'',?)", [id, `pub-${id}`, name, enabled]);
      sqlite.run("INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at) VALUES ('shop',?,'shop',?,'{}','2026-01-01','2026-01-01')", [id, JSON.stringify({ products })]);
    };
    kiosk("front", "前台", [goods("cola", "可乐"), goods("chips", "薯片"), goods("bar", "Energy Bar")]);
    kiosk("back", "里间 小卖铺", [goods("cola2", "可乐")], 0);
    sqlite.run("INSERT INTO resource_shop_stock(shop_id,resource_id,product_id,quantity) VALUES ('shop','front','cola',3),('shop','front','bar',0),('shop','back','cola2',1)");
    const announceGroups = groupsOf([{ events: ["stock.adjusted"], sources: [], to: ["onebot:42", "onebot:99"] }]);
    botResource(sqlite, { staffCommands: true, playerCommands: "readonly", announceGroups });
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    let sent = 0;
    const say = async (name: string, args: string[] = [], subject = "10001") => {
      await hub.webSocketMessage(ws as any, JSON.stringify(command(`k${++sent}`, name, args, { from: { provider: "onebot", subject, name: "x" } })));
      return text(says(ws).find((frame) => frame.replyTo === `k${sent}`)!);
    };

    // Anyone can look, a read-only bot's players too.
    const listed = await say("库存", [], "10003");
    expect(listed).toContain("【前台】\n- 可乐：3\n- 薯片：不限量\n- Energy Bar：已售罄");
    expect(listed).toContain("【里间 小卖铺（已停用）】\n- 可乐：1");
    expect(await say("库存", ["前台"])).not.toContain("里间");

    expect(await say("补货", ["可乐 5"], "10003")).toBe("权限不足");
    expect(await say("补货", ["Energy Bar 5"], "10002")).toBe("权限不足：没有商品补货权限");
    expect(await say("补货", ["可乐"])).toContain("用法：");
    expect(await say("补货", ["可乐 -2"])).toContain("用法：");
    expect(await say("补货", ["雪碧 2"])).toContain("没有找到商品「雪碧」");
    expect(await say("补货", ["可乐 5"])).toMatch(/都有「可乐」，请指明小卖铺/);
    expect(await say("补货", ["薯片 2"])).toContain("目前不限量");
    // A name with spaces, whether the plugin sends it whole or as words.
    expect(await say("补货", ["energy bar 4"])).toBe("✅ 前台「Energy Bar」补货 +4，现有 4 件");
    expect(await say("补货", ["里间", "小卖铺", "可乐", "+2"])).toBe("✅ 里间 小卖铺「可乐」补货 +2，现有 3 件");
    expect(await say("补货", ["前台 可乐 12"])).toBe("✅ 前台「可乐」补货 +12，现有 15 件");

    // Each is an event of the staff who did it, which came through this bot.
    expect(sqlite.query("SELECT device_id AS kiosk, staff_id AS staff, player_id AS player, via, via_resource_id AS bot FROM shop_events WHERE name='stock.adjusted' ORDER BY rowid").all()).toEqual(
      ["front", "back", "front"].map((id) => ({ kiosk: id, staff: "account:u-staff", player: null, via: "bot", bot: "bot-res" })));
    expect(sqlite.query("SELECT product_id AS id, quantity FROM resource_shop_stock ORDER BY product_id").all())
      .toEqual([{ id: "bar", quantity: 4 }, { id: "cola", quantity: 15 }, { id: "cola2", quantity: 3 }]);

    // Announced like any restock, except in the chat the bot has already answered it in.
    await Promise.all(tasks);
    const news = says(ws).filter((frame) => !frame.replyTo);
    expect(news.map((frame) => [frame.to, text(frame)])).toEqual([
      ["onebot:99", "📦 前台 库存调整：Energy Bar +4"],
      ["onebot:99", "📦 里间 小卖铺 库存调整：可乐 +2"],
      ["onebot:99", "📦 前台 库存调整：可乐 +12"],
    ]);

    insertBot(sqlite, "bot-res", { staffCommands: false });
    await hub.botsChanged();
    expect(await say("补货", ["前台 可乐 1"])).toBe("员工命令未启用");
    expect(await say("库存")).toContain("- 可乐：15");
    sqlite.close();
  });

  it("lets staff add free, optional paid, or paid-only balance with add and addx", async () => {
    const { sqlite, hub, ws } = await fixture();
    sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','paid','猫粮',1,'active'),('shop','currency','free','赠送',1,'active')");
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','p-staff','active','2026-01-01'),('shop','p-target','active','2026-01-01')");
    sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role) VALUES ('m1','shop','u-staff','owner')");
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop','p-staff','web-account','u-staff','2026-01-01'),('shop','p-staff','onebot','10001','2026-01-01'),('shop','p-target','onebot','10002','2026-01-01')");
    botResource(sqlite, { staffCommands: true });
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    const target = { provider: "onebot", subject: "10002", name: "玩家二" };

    await hub.webSocketMessage(ws as any, JSON.stringify(command("a1", "add", ["10"], { target })));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("a2", "add", ["5", "20"], { target })));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("a3", "add", ["0", "7"], { target })));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("a4", "addx", ["13"], { target })));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("a5", "add", ["0"], { target })));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("a6", "add", ["10", "-2"], { target })));
    await hub.webSocketMessage(ws as any, JSON.stringify(command("a7", "addx", ["0"], { target })));

    expect(says(ws).map(text)).toEqual([
      "✅ 已为用户 <玩家二>（onebot:10002）增加 免费 10 猫粮",
      "✅ 已为用户 <玩家二>（onebot:10002）增加 免费 5 猫粮、付费 20 猫粮",
      "✅ 已为用户 <玩家二>（onebot:10002）增加 付费 7 猫粮",
      "✅ 已为用户 <玩家二>（onebot:10002）增加 付费 13 猫粮",
      "金额必须大于 0",
      "金额不能为负数",
      "金额必须大于 0",
    ]);

    const holdings = sqlite.query("SELECT asset_code, quantity FROM asset_holdings WHERE shop_id='shop' AND player_id='p-target' ORDER BY asset_code").all();
    expect(holdings).toEqual([
      { asset_code: "free", quantity: 1500 },
      { asset_code: "paid", quantity: 4000 },
    ]);
    sqlite.close();
  });

  it("uses each group's own words, refreshes them and also customizes idle warnings", async () => {
    const { sqlite, hub, ws, sockets } = await fixture();
    botResource(sqlite, { announceGroups: groupsOf([{ events: ["card.consumed", "idle.reminder"], sources: [], to: ["onebot:42"], templates: {
      "announce.card.consumed.message": "{device} 欢迎 {player}", "announce.idle.reminder.shop_empty": "无人，{minutes} 分钟后关机",
    } }]) });
    sqlite.run(`INSERT INTO api_tokens(shop_id,id,label,role,token_prefix,token_hash,status,created_at) VALUES ('shop','t2','second','integration','integ',?,'active','2026-01-01')`, [await sha256Hex("second")]);
    insertBot(
      sqlite,
      "bot2",
      { announceGroups: groupsOf([{ events: ["card.consumed", "idle.reminder"], sources: [], to: ["onebot:42"] }]) },
      { name: "第二个 Bot", tokenId: "t2" },
    );
    const second = new FakeSocket();
    second.tags = ["bot"];
    second.attachment = { ...(ws.attachment as object), token: "second" };
    sockets.push(second);
    for (const socket of [ws, second]) await hub.webSocketMessage(socket as any, JSON.stringify({ type: "hello", commands: 1 }));
    const event = { key: "card.consumed", resourceId: "m1", resourceName: "舞萌", player: { playerId: "p1", displayName: "小明", identities: [] }, values: { verb: "刷卡" } };
    await hub.shopEvent(event);
    expect(says(ws).at(-1).message).toEqual([{ text: "舞萌 欢迎 " }, { player: event.player }]);
    // The second bot has no words of its own: the catalog's.
    expect(says(second).at(-1).message).toEqual([{ text: "💳 " }, { player: event.player }, { text: " 在 舞萌 刷卡" }]);
    const count = says(ws).length;
    await hub.shopEvent({ ...event, botId: "bot-res" });
    await hub.shopEvent({ ...event, key: "power.changed.on" });
    expect(says(ws).length).toBe(count);
    await (hub as any).notify([{ reason: "shop_empty", at: 1, devices: [] }]);
    expect(text(says(ws).at(-1))).toBe("无人，1 分钟后关机");
    expect(text(says(second).at(-1))).toBe("店里没人，1 分钟后全部关机");
    sqlite.run(`UPDATE shop_bots SET config_json=json_set(config_json,'$.broadcasts.profiles[0].templates',json('{}')) WHERE id='bot-res'`);
    await hub.botsChanged();
    await hub.shopEvent(event);
    expect(says(ws).at(-1).message).toEqual(says(second).at(-1).message);
    sqlite.close();
  });

  it("says the shop's news as words at every destination its rules name, a group and a person alike", async () => {
    const { sqlite, hub, ws } = await fixture();
    botResource(sqlite, { announceGroups: groupsOf([{ events: ["card.consumed", "idle.reminder"], sources: [], to: ["onebot:42", "onebot:private:10001"] }]) });
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    await hub.shopEvent({ key: "card.consumed", resourceId: "m1", resourceName: "舞萌", player: null, values: { verb: "刷卡" } });
    await hub.shopEvent({ key: "power.changed.on", resourceId: "m1", resourceName: "舞萌", player: null });
    // The idle warning goes where the rules send it, like anything else.
    await (hub as any).notify([{ reason: "shop_empty", at: 1, devices: [] }]);
    expect(says(ws)).toEqual([
      { type: "say", to: "onebot:42", message: [{ text: "💳 未绑定的卡 在 舞萌 刷卡" }] },
      { type: "say", to: "onebot:private:10001", message: [{ text: "💳 未绑定的卡 在 舞萌 刷卡" }] },
      { type: "say", to: "onebot:42", message: [{ text: "店里没人，1 分钟后全部关机" }] },
      { type: "say", to: "onebot:private:10001", message: [{ text: "店里没人，1 分钟后全部关机" }] },
    ]);
    expect(ws.sent.some((raw) => JSON.parse(raw).type === "event")).toBe(false);
    sqlite.close();
  });

  it("hears a group's events only from the sources it names", async () => {
    const { sqlite, hub, ws } = await fixture();
    botResource(sqlite, {
      announceGroups: groupsOf([
        { events: ["card.consumed"], sources: [], to: ["onebot:42"] },
        // What is done on a scanned page is told in the staff group, and to the owner privately.
        { events: ["checkout.settled", "power.on.sent"], sources: ["page"], to: ["onebot:staff", "onebot:private:20001"] },
      ]),
    });
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    const told = (key: string, via?: string, extra: Record<string, unknown> = {}) =>
      hub.shopEvent({ key, resourceId: "m1", resourceName: "舞萌", player: null, values: { bill: key, verb: "刷卡" }, ...(via ? { via } : {}), ...extra });

    await told("checkout.settled", "page");
    await told("checkout.settled", "merchant");
    await told("power.on.sent", "page");
    await told("card.consumed", "relay");
    // What this bot's own command did is not told back to it, whatever its rules say.
    await told("checkout.settled", "page", { botId: "bot-res" });
    expect(says(ws).map((frame) => [frame.to, text(frame)])).toEqual([
      ["onebot:staff", "checkout.settled"], ["onebot:private:20001", "checkout.settled"],
      ["onebot:staff", "✅ 玩家 在扫码页开启了 舞萌"], ["onebot:private:20001", "✅ 玩家 在扫码页开启了 舞萌"],
      ["onebot:42", "💳 未绑定的卡 在 舞萌 刷卡"],
    ]);
    sqlite.close();
  });

  it("skips only the chat where this bot answered its own command, and still tells other destinations", async () => {
    const { sqlite, hub, ws } = await fixture();
    botResource(sqlite, {
      announceGroups: groupsOf([
        { events: ["checkout.settled"], sources: ["bot"], to: ["onebot:staff", "onebot:private:20001"] },
      ]),
    });
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    await hub.shopEvent({
      key: "checkout.settled", resourceId: "", resourceName: "", player: null, via: "bot",
      botId: "bot-res", botChannel: "onebot:staff", values: { bill: "🧾 结算账单" },
    });
    expect(says(ws).map((frame) => [frame.to, text(frame)])).toEqual([
      ["onebot:private:20001", "🧾 结算账单"],
    ]);
    sqlite.close();
  });

  it("delivers checkout broadcasts from a bot's own /logout to staff and other groups, without repeating in the answering chat", async () => {
    const { sqlite, hub, ws, tasks } = await fixture();
    sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','paid','猫粮',1,'active'),('shop','currency','free','赠送',1,'active')");
    sqlite.run(
      "INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at) VALUES ('shop','base','time.priority','base',1,'active',?,'2026-01-01','2026-01-01')",
      [JSON.stringify({ id: "base", timeZone: "UTC", rules: [{ id: "r", label: "全天", priority: 0, timeRange: { start: "00:00", end: "00:00" }, pricing: { unitMinutes: 60, unitPrice: 100, roundGraceMinutes: 0, priceCap: 100000 } }] })],
    );
    sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,created_at,updated_at) VALUES ('shop','default','默认',1,'base','2026-01-01','2026-01-01')");
    botResource(sqlite, {
      announceGroups: groupsOf([
        { events: ["checkout.settled"], sources: [], to: ["onebot:42", "onebot:private:20001", "onebot:private:20002"] },
      ]),
    });
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));

    // 1) Group chat /logout: command reply stays in onebot:42; broadcasts go only to the two staff DMs.
    await hub.webSocketMessage(ws as any, JSON.stringify(command("in-1", "login")));
    await Promise.all(tasks.splice(0));
    ws.sent.length = 0;
    await hub.webSocketMessage(ws as any, JSON.stringify(command("out-1", "logout")));
    await Promise.all(tasks.splice(0));

    const groupSays = says(ws);
    const groupReplies = groupSays.filter((frame) => frame.replyTo === "out-1");
    const groupBroadcasts = groupSays.filter((frame) => !frame.replyTo);
    expect(groupReplies).toHaveLength(1);
    expect(groupReplies[0]!.to).toBeUndefined();
    expect(text(groupReplies[0]!)).toContain("✅ 退场成功 · 结算账单");
    expect(groupBroadcasts.map((frame) => frame.to)).toEqual(["onebot:private:20001", "onebot:private:20002"]);
    for (const frame of groupBroadcasts) expect(text(frame).startsWith("🧾 结算账单")).toBe(true);

    // 2) Staff private chat /logout (channel "private:20001"): skips onebot:private:20001, broadcasts to onebot:42 & onebot:private:20002.
    const staff = { provider: "onebot", subject: "20001", name: "店员一" };
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "command", id: "in-2", name: "login", args: [], from: staff, channel: "private:20001" }));
    await Promise.all(tasks.splice(0));
    ws.sent.length = 0;
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "command", id: "out-2", name: "logout", args: [], from: staff, channel: "private:20001" }));
    await Promise.all(tasks.splice(0));

    const dmSays = says(ws);
    const dmReplies = dmSays.filter((frame) => frame.replyTo === "out-2");
    const dmBroadcasts = dmSays.filter((frame) => !frame.replyTo);
    expect(dmReplies).toHaveLength(1);
    expect(dmReplies[0]!.to).toBeUndefined();
    expect(text(dmReplies[0]!)).toContain("✅ 退场成功 · 结算账单");
    expect(dmBroadcasts.map((frame) => frame.to)).toEqual(["onebot:42", "onebot:private:20002"]);
    for (const frame of dmBroadcasts) expect(text(frame).startsWith("🧾 结算账单")).toBe(true);

    sqlite.close();
  });

  it("ends a commands bot's connection once its token is revoked", async () => {
    const { sqlite, hub, ws } = await fixture();
    botResource(sqlite);
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    sqlite.run("UPDATE api_tokens SET status='revoked'");
    await hub.botsChanged();
    expect(ws.closed?.code).toBe(4003);
    sqlite.close();
  });

  it("masks privacy-enabled players in broadcasts and /list unless shop privacy mode is off or group sets ignorePrivacyMode, and filters replyGroups", async () => {
    const { sqlite, hub, ws, tasks } = await fixture();
    sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','paid','猫粮',1,'active')");
    sqlite.run(
      "INSERT INTO players(shop_id,id,status,privacy_mode,created_at) VALUES ('shop','p1','active',1,'2026-01-01'),('shop','p2','active',0,'2026-01-01')",
    );
    sqlite.run(
      "INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at,names_json) VALUES ('shop','p1','onebot','10001','2026-01-01',?),('shop','p2','onebot','10002','2026-01-01',?)",
      [JSON.stringify({ default: "小明" }), JSON.stringify({ default: "小红" })],
    );
    sqlite.run(
      "INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at) VALUES ('shop','base','time.priority','base',1,'active',?,'2026-01-01','2026-01-01')",
      [JSON.stringify({ id: "base", timeZone: "UTC", rules: [{ id: "r", label: "全天", priority: 0, timeRange: { start: "00:00", end: "00:00" }, pricing: { unitMinutes: 60, unitPrice: 100, roundGraceMinutes: 0, priceCap: 100000 } }] })],
    );
    sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,created_at,updated_at) VALUES ('shop','default','默认',1,'base','2026-01-01','2026-01-01')");
    sqlite.run(
      "INSERT INTO sessions(shop_id,id,player_id,started_at,status,pricing_config_ids_json) VALUES ('shop','s1','p1','2026-01-01T00:00:00.000Z','active','[\"base\"]'),('shop','s2','p2','2026-01-01T00:00:00.000Z','active','[\"base\"]')",
    );
    botResource(sqlite, {
      version: 2,
      access: {
        defaultRole: "disabled",
        defaultCommandPreset: "all",
        staffCommands: true,
        defaultIgnorePrivacy: false,
        chats: {
          "onebot:42": { role: "player", ignorePrivacy: false, broadcastProfileIds: ["g-public"] },
          "onebot:99": { role: "admin", ignorePrivacy: true, broadcastProfileIds: ["g-staff"] },
          "onebot:private:10001": { role: "admin", ignorePrivacy: true },
        },
      },
      broadcasts: {
        idleReminderMinutes: 5,
        profiles: [
          { id: "g-public", name: "公开群", enabled: true, events: { "card.consumed": { on: true, sources: [] } }, templates: {} },
          { id: "g-staff", name: "管理群", enabled: true, events: { "card.consumed": { on: true, sources: [] } }, templates: {} },
        ],
      },
    });
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));

    const cardEvent = {
      key: "card.consumed",
      resourceId: "m1",
      resourceName: "舞萌",
      player: { playerId: "p1", displayName: "小明", identities: [] },
      values: { verb: "刷卡" },
    };

    // 1) Shop privacy mode OFF: neither broadcast nor /list hides p1, regardless of group settings.
    await hub.shopEvent(cardEvent);
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "command", id: "list-off", name: "list", args: [], from: { provider: "onebot", subject: "10002", name: "小红" }, channel: "onebot:42" }));
    await Promise.all(tasks.splice(0));
    const offSays = says(ws);
    expect(offSays.filter((f) => !f.replyTo).map((f) => [f.to, text(f)])).toEqual([
      ["onebot:42", "💳 <小明> 在 舞萌 刷卡"],
      ["onebot:99", "💳 <小明> 在 舞萌 刷卡"],
    ]);
    const listOffText = text(offSays.find((f) => f.replyTo === "list-off"));
    expect(listOffText).toContain("小明");
    expect(listOffText).toContain("小红");

    // 2) Turn shop privacy mode ON and refresh hub.
    sqlite.run("INSERT OR REPLACE INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','player.privacy',?,?)", [
      JSON.stringify({ enabled: true }),
      "2026-01-01T00:00:00.000Z",
    ]);
    await hub.botsChanged();
    ws.sent.length = 0;

    await hub.shopEvent(cardEvent);
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "command", id: "list-public", name: "list", args: [], from: { provider: "onebot", subject: "10002", name: "小红" }, channel: "onebot:42" }));
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "command", id: "list-staff", name: "list", args: [], from: { provider: "onebot", subject: "10002", name: "小红" }, channel: "onebot:99" }));
    // Unlisted channel should be filtered out completely (no say reply).
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "command", id: "wallet-blocked", name: "wallet", args: [], from: { provider: "onebot", subject: "10002", name: "小红" }, channel: "onebot:888" }));
    await Promise.all(tasks.splice(0));

    const onSays = says(ws);
    expect(onSays.filter((f) => !f.replyTo).map((f) => [f.to, text(f)])).toEqual([
      ["onebot:42", "💳 匿名玩家 在 舞萌 刷卡"],
      ["onebot:99", "💳 <小明> 在 舞萌 刷卡"],
    ]);

    const listPublic = text(onSays.find((f) => f.replyTo === "list-public"));
    expect(listPublic).not.toContain("小明");
    expect(listPublic).toContain("匿名玩家");
    expect(listPublic).toContain("小红");

    const listStaff = text(onSays.find((f) => f.replyTo === "list-staff"));
    expect(listStaff).toContain("小明");
    expect(listStaff).toContain("小红");

    expect(onSays.some((f) => f.replyTo === "wallet-blocked")).toBe(false);
    sqlite.close();
  });
});

describe("what a page drawn from /session/page hears", () => {
  async function shop() {
    const made = await fixture();
    const { sqlite, hub, env, ws } = made;
    (env as any).SHOP_HUB = { getByName: () => hub };
    sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','paid','猫粮',1,'active'),('shop','currency','free','赠送',1,'active')");
    sqlite.run(
      "INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at) VALUES ('shop','base','time.priority','base',1,'active',?,'2026-01-01','2026-01-01')",
      [JSON.stringify({ id: "base", timeZone: "UTC", rules: [{ id: "r", label: "全天", priority: 0, timeRange: { start: "00:00", end: "00:00" }, pricing: { unitMinutes: 60, unitPrice: 100, roundGraceMinutes: 0, priceCap: 100000 } }] })],
    );
    sqlite.run("INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,created_at,updated_at) VALUES ('shop','default','默认',1,'base','2026-01-01','2026-01-01')");
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','p1','active','2026-01-01')");
    sqlite.run("INSERT INTO player_identities (shop_id, subject, player_id, created_at, provider) VALUES ('shop','u1','p1','2026-01-01', 'web-account')");
    insertBot(sqlite, "bot-res", {});
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop','p1','onebot','1','2026-01-01')");
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "hello", commands: 1 }));
    const open = async (deviceId: string, userId: string, query = "?v=2") => {
      await hub.fetch(new Request(`https://prism.test/ws${query}`, { headers: { Upgrade: "websocket", "x-prism-hub-shop": "shop", "x-prism-hub-device": deviceId, "x-prism-hub-user": userId } }));
      return made.sockets.at(-1)!;
    };
    return { ...made, open };
  }
  const frames = (page: FakeSocket) => page.sent.map((raw) => JSON.parse(raw));
  const changed = (reason: string) => ({ method: "event.pageChanged", params: { reason } });

  it("is greeted with nothing, and costs the hub no reads to connect", async () => {
    const { sqlite, open } = await shop();
    expect(frames(await open("m1", "u1"))).toEqual([]);
    sqlite.close();
  });

  it("tells only the waiting player's page on that device that a card was read", async () => {
    const { sqlite, hub, open } = await shop();
    const waiting = await open("m1", "u1");
    const sameDevice = await open("m1", "u2");
    const sameUserElsewhere = await open("m2", "u1");
    await hub.cardRead("u1", "m1");
    expect(frames(waiting)).toEqual([{ method: "event.cardRead", params: {} }]);
    expect(frames(sameDevice)).toEqual([]);
    expect(frames(sameUserElsewhere)).toEqual([]);
    sqlite.close();
  });

  it("hears only what concerns it: its device, its player, or the whole shop", async () => {
    const { sqlite, hub, open } = await shop();
    const mine = await open("m1", "u1");
    const other = await open("m2", "u2");
    await hub.pagesChanged({ device: "m2" }, "coin");
    expect(frames(mine)).toEqual([]);
    expect(frames(other)).toEqual([changed("coin")]);
    await hub.pagesChanged({ player: "p1" }, "billing");
    expect(frames(mine)).toEqual([changed("billing")]);
    expect(frames(other)).toHaveLength(1);
    await hub.pagesChanged({ shop: true }, "shop");
    expect(frames(mine)).toHaveLength(2);
    expect(frames(other)).toHaveLength(2);
    sqlite.close();
  });

  it("hears at a table whoever's billing moved, as its seats follow sessions", async () => {
    const { sqlite, hub, open } = await shop();
    sqlite.run("INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at) VALUES ('shop','table','table','{}','{}','2026-01-01','2026-01-01')");
    const table = await open("table", "u2");
    const elsewhere = await open("m1", "u2");
    await hub.pagesChanged({ player: "p1" }, "billing");
    expect(frames(table)).toEqual([changed("billing")]);
    expect(frames(elsewhere)).toEqual([]);
    sqlite.close();
  });

  it("hears a device's state change as a change, without the state", async () => {
    const { sqlite, hub, open } = await shop();
    sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,hinata_url_encrypted) VALUES ('shop','m1','pub-m1','空调','')");
    const page = await open("m1", "u1");
    await hub.deviceRead("shop", "m1", { power: "on" });
    expect(frames(page)).toEqual([changed("device")]);
    sqlite.close();
  });

  it("hears a binding, and the shop's setup changing", async () => {
    const { sqlite, hub, open } = await shop();
    const page = await open("m1", "u1");
    await hub.notifyUser("u1", { type: "refresh", reason: "binding" });
    expect(frames(page)).toEqual([changed("binding")]);
    await hub.botsChanged();
    expect(frames(page).at(-1)).toEqual(changed("shop"));
    sqlite.close();
  });

  it("hears when a bot command moved the player's billing", async () => {
    const { sqlite, hub, ws, open } = await shop();
    const page = await open("m1", "u1");
    await hub.webSocketMessage(ws as any, JSON.stringify({ type: "command", id: "c1", name: "login", args: [], from: { provider: "onebot", subject: "1", name: "一号" }, channel: "onebot:9" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(frames(page).map((frame) => frame.method)).toContain("event.pageChanged");
    sqlite.close();
  });

  it("leaves a released client's channel as it was", async () => {
    const { sqlite, hub, open } = await shop();
    sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,hinata_url_encrypted) VALUES ('shop','m1','pub-m1','空调','')");
    const old = await open("m1", "u1", "");
    expect(frames(old)[0].type).toBe("hello");
    const before = old.sent.length;
    await hub.pagesChanged({ player: "p1" }, "billing");
    await hub.pagesChanged({ shop: true }, "shop");
    expect(old.sent.length).toBe(before);
    await hub.deviceRead("shop", "m1", { power: "on" });
    expect(frames(old).at(-1)).toMatchObject({ type: "state", power: "on" });
    await hub.notifyUser("u1", { type: "refresh", reason: "binding" });
    expect(frames(old).at(-1)).toEqual({ type: "refresh", reason: "binding" });
    sqlite.close();
  });

  it("deduplicates the same group command across multiple bots while allowing same-bot retries, private chats, and filtered-bot fallback", async () => {
    const { hub, ws: ws1, sqlite, sockets } = await fixture({ databaseLatency: true });
    try {
      const TOKEN2 = "integration_test_token_2";
      sqlite.run(
        `INSERT INTO api_tokens(shop_id,id,label,role,token_prefix,token_hash,status,created_at)
         VALUES ('shop','t2','bot2','integration','integ',?, 'active', '2026-01-01')`,
        [await sha256Hex(TOKEN2)],
      );
      insertBot(sqlite, "bot-1", {}, { name: "bot-1", tokenId: "t1" });
      insertBot(sqlite, "bot-2", {}, { name: "bot-2", tokenId: "t2" });
      sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','paid','余额',1,'active')");
      sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','free','赠送余额',1,'active')");
      sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('owner-u','user','2026-01-01','2026-01-01')");
      sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role) VALUES ('sm1','shop','owner-u','owner')");
      sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','staff-p','active','2026-01-01')");
      sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at,names_json) VALUES ('shop','staff-p','web-account','owner-u','2026-01-01',NULL)");
      sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at,names_json) VALUES ('shop','staff-p','onebot','10001','2026-01-01','{\"default\":\"店员\"}')");
      sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','target-p','active','2026-01-01')");
      sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at,names_json) VALUES ('shop','target-p','onebot','20002','2026-01-01','{\"default\":\"玩家A\"}')");

      const res2 = await hub.fetch(new Request("https://prism.test/api/v1/shops/shop-code/integration/ws", {
        headers: { Upgrade: "websocket", authorization: `Bearer ${TOKEN2}`, "x-prism-hub-shop": "shop", "x-prism-hub-shop-code": "shop-code" },
      }));
      expect(res2.status).toBe(101);
      const ws2 = sockets[1]!;

      await hub.webSocketMessage(ws1 as any, JSON.stringify({ type: "hello", commands: 1 }));
      await hub.webSocketMessage(ws2 as any, JSON.stringify({ type: "hello", commands: 1 }));
      const says = (ws: FakeSocket) => ws.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === "say");

      // 1. Both bots concurrently receive the exact same non-idempotent `/add` command in a group (same `sentAt`): only ONE executes and replies.
      const addCmd = {
        type: "command",
        name: "add",
        args: ["10"],
        from: { provider: "onebot", subject: "10001", name: "店员" },
        target: { provider: "onebot", subject: "20002", name: "玩家A" },
        channel: "onebot:group-1",
        sentAt: 1733320000000,
      };
      await Promise.all([
        hub.webSocketMessage(ws1 as any, JSON.stringify({ ...addCmd, id: "b1-add-1" })),
        hub.webSocketMessage(ws2 as any, JSON.stringify({ ...addCmd, id: "b2-add-1" })),
      ]);
      expect(says(ws1).length + says(ws2).length).toBe(1);
      const balanceAfterOnce = (sqlite.query("SELECT quantity FROM asset_holdings WHERE shop_id='shop' AND player_id='target-p' AND asset_code='free'").get() as { quantity: number }).quantity;
      expect(balanceAfterOnce).toBe(1000); // 10 yuan = 1000 cents, added once not twice
      const cmdEvents = (sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE name='bot.command'").get() as { n: number }).n;
      expect(cmdEvents).toBe(1);

      // 2. Canonical alias dedup: bot-1 receives `login` (ms) and bot-2 receives `入场` (sec) for the same second -> only 1 reply.
      const before1 = says(ws1).length;
      const before2 = says(ws2).length;
      await hub.webSocketMessage(ws1 as any, JSON.stringify({
        type: "command", id: "b1-alias", name: "login", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "onebot:group-1",
        sentAt: 1733320010000,
      }));
      await hub.webSocketMessage(ws2 as any, JSON.stringify({
        type: "command", id: "b2-alias", name: "入场", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "onebot:group-1",
        sentAt: 1733320010,
      }));
      expect(says(ws1).length - before1).toBe(1);
      expect(says(ws2).length - before2).toBe(0);
      expect(ws2.sent.map((raw) => JSON.parse(raw))).toContainEqual({ type: "command.done", replyTo: "b2-alias" });

      // 3. Same-second duplicate spam is deduplicated, while the next second succeeds immediately (even on a different bot).
      const beforeSame = says(ws1).length;
      const beforeOther = says(ws2).length;
      await hub.webSocketMessage(ws1 as any, JSON.stringify({
        type: "command", id: "b1-wallet-1", name: "wallet", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "onebot:group-1",
        sentAt: 1733320020000,
      }));
      await hub.webSocketMessage(ws1 as any, JSON.stringify({
        type: "command", id: "b1-wallet-spam", name: "wallet", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "onebot:group-1",
        sentAt: 1733320020500,
      }));
      await hub.webSocketMessage(ws2 as any, JSON.stringify({
        type: "command", id: "b2-wallet-next-sec", name: "wallet", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "onebot:group-1",
        sentAt: 1733320021000,
      }));
      expect(says(ws1).length - beforeSame).toBe(1);
      expect(says(ws2).length - beforeOther).toBe(1);

      // 4. Private chats are NOT deduplicated across bots even with identical `sentAt`.
      const beforeDm1 = says(ws1).length;
      const beforeDm2 = says(ws2).length;
      await hub.webSocketMessage(ws1 as any, JSON.stringify({
        type: "command", id: "b1-dm", name: "wallet", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "private:20002",
        sentAt: 1733320030000,
      }));
      await hub.webSocketMessage(ws2 as any, JSON.stringify({
        type: "command", id: "b2-dm", name: "wallet", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "private:20002",
        sentAt: 1733320030000,
      }));
      expect(says(ws1).length - beforeDm1).toBe(1);
      expect(says(ws2).length - beforeDm2).toBe(1);

      // 5. A bot muted for this chat must NOT claim the fingerprint or block an eligible second bot.
      insertBot(
        sqlite,
        "bot-1",
        {
          version: 2,
          access: {
            defaultRole: "disabled",
            defaultCommandPreset: "all",
            staffCommands: true,
            defaultIgnorePrivacy: false,
            chats: { "onebot:other-group": { role: "player" } },
          },
        },
        { name: "bot-1", tokenId: "t1" },
      );
      await hub.botsChanged();
      const beforeFilter1 = says(ws1).length;
      const beforeFilter2 = says(ws2).length;
      await hub.webSocketMessage(ws1 as any, JSON.stringify({
        type: "command", id: "b1-filtered", name: "wallet", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "onebot:group-2",
        sentAt: 1733320040000,
      }));
      await hub.webSocketMessage(ws2 as any, JSON.stringify({
        type: "command", id: "b2-eligible", name: "wallet", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "onebot:group-2",
        sentAt: 1733320040000,
      }));
      expect(says(ws1).length - beforeFilter1).toBe(0);
      expect(says(ws2).length - beforeFilter2).toBe(1);
      expect(ws1.sent.map((raw) => JSON.parse(raw))).toContainEqual({ type: "command.done", replyTo: "b1-filtered" });

      // 6. Custom commandAliases resolve to the canonical English command ID for cross-bot dedup.
      insertBot(
        sqlite,
        "bot-1",
        {
          version: 2,
          commands: {
            defaultTemplates: {},
            aliases: {
              login: { aliases: ["摸鱼"] },
              "table.list": { label: "开台" },
            },
          },
        },
        { name: "bot-1", tokenId: "t1" },
      );
      await hub.botsChanged();
      const beforeCustom1 = says(ws1).length;
      const beforeCustom2 = says(ws2).length;
      await hub.webSocketMessage(ws1 as any, JSON.stringify({
        type: "command", id: "b1-custom-login", name: "摸鱼", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "onebot:group-3",
        sentAt: 1733320050000,
      }));
      await hub.webSocketMessage(ws2 as any, JSON.stringify({
        type: "command", id: "b2-custom-login", name: "login", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "onebot:group-3",
        sentAt: 1733320050000,
      }));
      expect(says(ws1).length - beforeCustom1).toBe(1);
      expect(says(ws2).length - beforeCustom2).toBe(0);

      const beforeTable1 = says(ws1).length;
      const beforeTable2 = says(ws2).length;
      await hub.webSocketMessage(ws1 as any, JSON.stringify({
        type: "command", id: "b1-custom-table", name: "开台", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "onebot:group-3",
        sentAt: 1733320060000,
      }));
      await hub.webSocketMessage(ws2 as any, JSON.stringify({
        type: "command", id: "b2-legacy-table", name: "麻将列表", args: [],
        from: { provider: "onebot", subject: "20002" }, channel: "onebot:group-3",
        sentAt: 1733320060000,
      }));
      expect(says(ws1).length - beforeTable1).toBe(1);
      expect(says(ws2).length - beforeTable2).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it("never records direct-message commands into observed_chats when `isDirect` is true", async () => {
    const { hub, send, sqlite, tasks } = await fixture();
    try {
      insertBot(
        sqlite,
        "bot-1",
        {
          version: 2,
          access: {
            defaultRole: "player",
            defaultCommandPreset: "all",
            staffCommands: true,
            defaultIgnorePrivacy: false,
            chats: {},
          },
        },
        { name: "bot-1", tokenId: "t1" },
      );
      await hub.botsChanged();

      // 1. Direct message without a `private:` prefix (e.g., Discord DM) with explicit `isDirect: true`
      const dmDone = await send({
        type: "command",
        id: "dm-no-prefix",
        name: "wallet",
        args: [],
        from: { provider: "discord", subject: "user-dm-42", name: "DM Player", groupCard: "不应成为群名" },
        channel: "discord:dm-42",
        isDirect: true,
        sentAt: 1733320090000,
      });
      expect(dmDone).toMatchObject({ type: "say", replyTo: "dm-no-prefix", done: true });
      await Promise.all(tasks.splice(0));

      const afterDm = sqlite
        .query("SELECT value_json FROM shop_bot_state WHERE shop_id = 'shop' AND bot_id = 'bot-1' AND key = 'observed_chats'")
        .get() as { value_json: string } | null;
      expect(afterDm).toBeNull();

      // 2. Normal guild group channel without `isDirect` IS recorded into `observed_chats`
      const grpDone = await send({
        type: "command",
        id: "grp-guild-1",
        name: "wallet",
        args: [],
        from: { provider: "discord", subject: "user-grp-1", name: "Group Player" },
        channel: "discord:guild-chan-1",
        sentAt: 1733320091000,
      });
      expect(grpDone).toMatchObject({ type: "say", replyTo: "grp-guild-1", done: true });
      await Promise.all(tasks.splice(0));

      const afterGroup = sqlite
        .query("SELECT value_json FROM shop_bot_state WHERE shop_id = 'shop' AND bot_id = 'bot-1' AND key = 'observed_chats'")
        .get() as { value_json: string } | null;
      expect(afterGroup).not.toBeNull();
      const observed = JSON.parse(afterGroup!.value_json) as Array<{ channel: string }>;
      expect(observed.map((c) => c.channel)).toEqual(["discord:guild-chan-1"]);
    } finally {
      sqlite.close();
    }
  });
});
