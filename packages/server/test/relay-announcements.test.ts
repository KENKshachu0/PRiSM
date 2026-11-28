import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createD1DatabaseFromSqlite, initializeLocalDatabase } from "../src/local-server.js";
import { MachineRelay } from "../src/durable-objects/machine-relay.js";

/** Records what the relay sends and keeps its attachment, like a hibernation socket. */
class FakeSocket {
  readonly sent: string[] = [];
  /** Open, as the relay reads it; without this it takes the socket for gone. */
  readyState = 1;
  private attachment: unknown = null;
  send(payload: string) { this.sent.push(payload); }
  close() { this.readyState = 3; }
  serializeAttachment(value: unknown) { this.attachment = value; }
  deserializeAttachment() { return this.attachment; }
}

beforeEach(() => {
  (globalThis as any).WebSocketPair = class {
    readonly 0 = new FakeSocket();
    readonly 1 = new FakeSocket();
  };
});
afterEach(() => { delete (globalThis as any).WebSocketPair; });

const OP = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";

type Options = {
  kind?: "hinata_io" | "launcher";
  /** The node connects before any resource is bound to it. */
  unbound?: boolean;
};

/** A relay for one cabinet of a real local schema, whose shop hub records announcements and watcher calls. */
async function fixture({ kind = "hinata_io", unbound = false }: Options = {}) {
  const sqlite = new Database(":memory:");
  initializeLocalDatabase(sqlite);
  const shopId = sqlite.query<{ id: string }, []>("SELECT id FROM shops LIMIT 1").get()!.id;
  sqlite.run("INSERT INTO machines(id,public_id,shop_id,name) VALUES ('machine-1','pub-1',?,'舞萌左机')", [shopId]);
  const bind = () => sqlite.run(
    `INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
     VALUES (?,'machine-1',?,?,'{}','2026-01-01','2026-01-01')`,
    [shopId, kind === "launcher" ? "host" : "hinata_io",
      JSON.stringify(kind === "launcher" ? { nodeId: "node-1", programs: [] } : { transport: "embedded", channel: "m_test" })],
  );
  if (!unbound) bind();
  const told: Array<Record<string, any>> = [];
  const watchers: Array<[string, string]> = [];
  const hub = new Proxy({}, {
    get: (_, method) => method === "then" ? undefined
      : method === "shopEvent" ? async (event: Record<string, any>) => { told.push(event); }
      : async (_shop: string, key: string) => {
        if (method === "relayOnline" || method === "relayOffline") watchers.push([method, key]);
        return {};
      },
  });
  const state = new Map<string, unknown>();
  const sockets: FakeSocket[] = [];
  const ctx = {
    storage: {
      async get(key: string) { return state.get(key); },
      async put(key: string, value: unknown) { state.set(key, value); },
      async delete(key: string) { return state.delete(key); },
      async setAlarm() {},
    },
    acceptWebSocket(ws: FakeSocket) { sockets.push(ws); },
    getWebSockets() { return sockets; },
  };
  const env = { DB: createD1DatabaseFromSqlite(sqlite), SHOP_HUB: { getByName: () => hub } };
  const relay = new MachineRelay(ctx as any, env as any);
  await relay.fetch(new Request("https://prism.test/io/ws", {
    headers: {
      Upgrade: "websocket", "x-prism-relay-shop": shopId, "x-prism-relay-kind": kind,
      ...(unbound ? { "x-prism-relay-node": "node-1", "x-prism-relay-channel": "m_test" } : { "x-prism-relay-machine": "machine-1" }),
    },
  }));
  // Connecting is news of its own; what each test is told starts after it.
  const connected = told.splice(0);
  const report = (method: string, params: Record<string, unknown>) =>
    relay.webSocketMessage(sockets[0] as any, JSON.stringify({ jsonrpc: "2.0", method, params }));
  return { relay, told, report, sqlite, sockets, state, connected, watchers, bind, restore: () => new MachineRelay(ctx as any, env as any) };
}

const read = (revision: number, credit: number, totalCoin: number, coinCredit: number) => ({
  revision, read_at_ms: 1793987190957 + revision,
  credit_config: { cost: [1, 1, 1, 1, 1, 1, 1, 1], coin_amount: 100 },
  players: [{ credit, remain: 0 }, { credit, remain: 0 }],
  bookkeeping: { coin_chute: [totalCoin], total_coin: totalCoin, coin_credit: coinCredit, service_credit: 0, emoney_coin: 0, emoney_credit: 0, total_credit: coinCredit },
});

describe("what a cabinet's books tell the platform", () => {
  it("tells each change once, from snapshots and heartbeats alike, and keeps the latest books", async () => {
    const { told, report, sqlite } = await fixture();
    await report("event.cabinetSnapshot", read(1, 4, 218, 59));
    expect(told).toEqual([]);
    await report("event.cabinetSnapshot", read(2, 5, 219, 60));
    // The beat repeats what is already known: nothing new.
    await report("io.heartbeat", { ha: [], cabinet: read(2, 5, 219, 60) });
    // A snapshot event was missed; the beat carries the whole difference.
    await report("io.heartbeat", { ha: [], cabinet: read(4, 4, 220, 60) });
    expect(told.map(({ key, values }) => ({ key, values }))).toEqual([
      { key: "cabinet.coin", values: { coins: "1", credits: "0", credit: "5" } },
      { key: "cabinet.coin", values: { coins: "1", credits: "0", credit: "4" } },
      { key: "cabinet.consumed", values: { coins: "0", credits: "1", credit: "4" } },
    ]);
    expect(told.every((event) => event.at && event.player === null)).toBe(true);
    const logged = sqlite.query<{ name: string }, []>("SELECT name FROM device_events WHERE kind='signal' AND name NOT LIKE 'node.%' ORDER BY rowid").all();
    expect(logged.map((row) => row.name)).toEqual(["cabinet.coin", "cabinet.coin", "cabinet.consumed"]);
    const state = sqlite.query<{ value_json: string }, []>(
      "SELECT value_json FROM device_state WHERE capability='hinata_io' AND key='cabinet'",
    ).get();
    expect(JSON.parse(state!.value_json)).toMatchObject({ players: [{ credit: 4 }, { credit: 4 }], bookkeeping: { totalCoin: 220 } });
  });

  it("asks the IO to read its books now and treats the answer as any report", async () => {
    const { relay, told, report, sockets } = await fixture();
    await report("event.cabinetSnapshot", read(1, 4, 218, 59));
    const reading = relay.readCabinet();
    const request = JSON.parse(sockets[0]!.sent.at(-1)!);
    expect(request).toMatchObject({ jsonrpc: "2.0", method: "cabinet.getSnapshot", params: {} });
    await relay.webSocketMessage(sockets[0] as any, JSON.stringify({ jsonrpc: "2.0", id: request.id, result: read(2, 3, 218, 59) }));
    expect(await reading).toMatchObject({ ok: true, cabinet: { players: [{ credit: 3, remain: 0 }, { credit: 3, remain: 0 }] } });
    expect(told.map(({ key }) => key)).toEqual(["cabinet.consumed"]);
  });

  it("audits balance increases and clears with before/after readings without duplicate heartbeat entries", async () => {
    const { told, report, sqlite } = await fixture();
    await report("event.cabinetSnapshot", read(1, 4, 218, 59));
    const service = read(2, 6, 218, 59);
    service.bookkeeping.service_credit = 2;
    service.bookkeeping.total_credit = 61;
    await report("event.cabinetSnapshot", service);
    await report("io.heartbeat", { ha: [], cabinet: service });
    await report("event.cabinetSnapshot", { revision: 3, read_at_ms: 3, error: "unreadable" });
    const decreased = { ...service, ...read(4, 5, 218, 59), bookkeeping: service.bookkeeping };
    await report("event.cabinetSnapshot", decreased);
    await report("event.cabinetSnapshot", read(5, 0, 0, 0));
    const logged = sqlite.query<{ name: string; payload_json: string }, []>(
      "SELECT name,payload_json FROM device_events WHERE kind='signal' AND name NOT LIKE 'node.%' ORDER BY rowid",
    ).all().map((row) => ({ name: row.name, payload: JSON.parse(row.payload_json) }));
    expect(logged).toEqual([
      { name: "cabinet.credit", payload: { credits: 2, credit: 6, previousCredit: 4, previousTotalCoin: 218, totalCoin: 218 } },
      { name: "cabinet.consumed", payload: { credits: 1, credit: 5, previousCredit: 6, previousTotalCoin: 218, totalCoin: 218 } },
      { name: "cabinet.reset", payload: { credit: 0, previousCredit: 5, previousTotalCoin: 218, totalCoin: 0 } },
    ]);
    expect(told.map(({ key }) => key)).toEqual(["cabinet.consumed", "cabinet.reset"]);
  });

  it("passes on an IO that cannot read its books", async () => {
    const { relay, sockets } = await fixture();
    const reading = relay.readCabinet();
    const request = JSON.parse(sockets[0]!.sent.at(-1)!);
    await relay.webSocketMessage(sockets[0] as any, JSON.stringify({
      jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "cabinet monitor is disabled ([aimeio] cabinetMonitor=0)" },
    }));
    expect(await reading).toEqual({ ok: false, error: "这台 IO 没有读取机台状态（游戏没有 sysfile.dat，或 IO 版本太旧）" });
  });

  it("stores a failed read without comparing it, and compares the next good one with the last good one", async () => {
    const { told, report } = await fixture();
    await report("event.cabinetSnapshot", read(1, 4, 218, 59));
    await report("event.cabinetSnapshot", { revision: 2, read_at_ms: 2, error: "backup: copy differs" });
    expect(told).toEqual([]);
    await report("event.cabinetSnapshot", read(3, 3, 218, 59));
    expect(told.map(({ key }) => key)).toEqual(["cabinet.consumed"]);
  });
});

describe("what a cabinet's card reports tell the shop's bots", () => {
  it("tells a card the game took once, whether the platform sent it or it was on the reader", async () => {
    const { told, report } = await fixture();
    await report("event.cardConsumed", { interface: "aimeio", unit_no: 0, card: { source: OP } });
    await report("event.cardConsumed", { interface: "aimeio", unit_no: 0, card: { source: "HINATA(1)" } });
    // Each says how the card got there: sent from a page or a bot (a virtual swipe), or put on the reader.
    expect(told.map(({ key, via, resourceName, values }) => ({ key, via, resourceName, values }))).toEqual([
      { key: "card.consumed", via: "relay", resourceName: "舞萌左机", values: { verb: "虚拟刷卡" } },
      { key: "card.consumed", via: "relay", resourceName: "舞萌左机", values: { verb: "刷卡" } },
    ]);
  });

  it("tells nothing for a card that is only on the reader", async () => {
    const { told, report } = await fixture();
    await report("event.cardStateChanged", { interface: "aimeio", unit_no: 0, card: { source: OP } });
    expect(told).toEqual([]);
  });

  it("answers a caller waiting on the card with the report, and only for its own operation", async () => {
    const { relay, report } = await fixture();
    const waiting = relay.sendCard({ accessCode: "01234567890123456789", source: OP, wait: { signal: "card.consumed", timeoutMs: 2000 } });
    await report("event.cardConsumed", { interface: "aimeio", unit_no: 0, card: { source: "7f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b" } });
    await report("event.cardConsumed", { interface: "aimeio", unit_no: 0, card: { source: OP } });
    expect(await waiting).toMatchObject({ ok: true, awaited: { name: "card.consumed", payload: { unit_no: 0 } } });
  });
});

describe("what an IO says of its readers", () => {
  const reader = (chip_id: string) =>
    ({ chip_id, name: "HINATA", firmware_timestamp: 20261001, commit_hash: "abcd1234" });
  const signals = (sqlite: Database) => (sqlite.query("SELECT name, payload_json FROM device_events WHERE kind='signal' AND name LIKE 'reader.%' ORDER BY rowid").all() as Array<{ name: string; payload_json: string }>)
    .map((row) => [row.name, JSON.parse(row.payload_json).chipId]);
  const stored = (sqlite: Database, key: string) => {
    const row = sqlite.query("SELECT value_json FROM device_state WHERE device_id='machine-1' AND capability='hinata_io' AND key=?").get(key) as { value_json: string } | null;
    return row ? JSON.parse(row.value_json) : null;
  };
  const hello = (relay: any, sockets: any[], body: Record<string, unknown>) =>
    relay.webSocketMessage(sockets[0], JSON.stringify({ action: "CLIENT_HELLO", body: { auth: "bearer", events: [], ...body } }));

  const beat = (report: any, readers: unknown[] | undefined) => report("io.heartbeat", { ha: [], ...(readers ? { readers } : {}) });

  it("turns cabinet reporting on for a token connection, in memory, and for no other", async () => {
    const { relay, sockets } = await fixture();
    const turnedOn = () => sockets[0]!.sent.some((sent: string) => sent.includes("io.setLiveConfig"));
    await hello(relay, sockets, { auth: undefined });
    expect(turnedOn()).toBe(false);
    await hello(relay, sockets, { e2ee: true });
    expect(turnedOn()).toBe(false);
    await hello(relay, sockets, {});
    expect(JSON.parse(sockets[0]!.sent.at(-1)!)).toEqual({ jsonrpc: "2.0", method: "io.setLiveConfig", params: { key: "cabinetMonitor", value: "1" } });
  });

  it("keeps the version from the hello, which says nothing of readers", async () => {
    const { relay, sockets, sqlite } = await fixture();
    await hello(relay, sockets, { io: { version: "1.2.3" } });
    expect(stored(sqlite, "version")).toBe("1.2.3");
    expect(stored(sqlite, "readers")).toBeNull();
    sqlite.close();
  });

  const changed = (report: any, readers: unknown[], type?: string, one?: unknown) =>
    report("event.readersChanged", { readers, ...(type ? { change: { type, reader: one } } : {}) });

  it("replaces the list with whatever the IO last said, from a change or a heartbeat", async () => {
    const { sqlite, report } = await fixture();
    await beat(report, [reader("usb-1")]);
    expect(stored(sqlite, "readers")).toMatchObject([{ chipId: "usb-1", firmwareTimestamp: 20261001, commitHash: "abcd1234" }]);
    await changed(report, [reader("usb-1"), reader("usb-2")]);
    expect(stored(sqlite, "readers")).toHaveLength(2);
    await beat(report, []);
    expect(stored(sqlite, "readers")).toEqual([]);
    sqlite.close();
  });

  it("leaves the list alone when a heartbeat has none yet, and writes nothing when it is the same", async () => {
    const { sqlite, report } = await fixture();
    await beat(report, [reader("usb-1")]);
    await beat(report, undefined);
    expect(stored(sqlite, "readers")).toHaveLength(1);
    const at = () => sqlite.query("SELECT changed_at FROM device_state WHERE device_id='machine-1' AND key='readers'").get();
    sqlite.run("UPDATE device_state SET changed_at='2000-01-01' WHERE device_id='machine-1' AND key='readers'");
    await beat(report, [reader("usb-1")]);
    expect(at()).toEqual({ changed_at: "2000-01-01" });
    sqlite.close();
  });

  it("records what the IO says was plugged in and unplugged, and tells the bots", async () => {
    const { sqlite, report, told } = await fixture();
    await changed(report, [reader("usb-1")], "connected", reader("usb-1"));
    await changed(report, [], "disconnected", reader("usb-1"));
    expect(signals(sqlite)).toEqual([["reader.connected", "usb-1"], ["reader.disconnected", "usb-1"]]);
    expect(told.map(({ key, resourceName }) => ({ key, resourceName }))).toEqual([
      { key: "reader.connected", resourceName: "舞萌左机" },
      { key: "reader.disconnected", resourceName: "舞萌左机" },
    ]);
    sqlite.close();
  });

  it("records nothing for a list without a change, as when an IO starts up", async () => {
    const { sqlite, report } = await fixture();
    await changed(report, [reader("usb-1")]);
    await beat(report, []);
    expect(signals(sqlite)).toEqual([]);
    sqlite.close();
  });
});

describe("what a node's link tells the shop's bots", () => {
  it("says once that it came online and once that it went offline, however much it says in between", async () => {
    const { relay, connected, told, report, sockets, sqlite } = await fixture();
    expect(connected.map(({ key, values }) => ({ key, values }))).toEqual([{ key: "node.online", values: { nodeKind: "HINATA IO" } }]);
    await report("event.cardStateChanged", { interface: "aimeio", unit_no: 0, card: { source: OP } });
    await report("io.heartbeat", { ha: [] });
    expect(told).toEqual([]);
    sockets[0]!.close();
    await relay.webSocketClose(sockets[0] as any, 1000, "bye");
    await relay.alarm();
    expect(told.map(({ key }) => key)).toEqual(["node.offline"]);
    sqlite.close();
  });

  it("leaves the shop hub under the name it registered, when its resource is bound only after it connected", async () => {
    const { relay, sockets, watchers, bind, sqlite } = await fixture({ unbound: true });
    await relay.webSocketMessage(sockets[0] as any, JSON.stringify({ action: "CLIENT_HELLO", body: { auth: "bearer", events: [], features: ["ha.watch"] } }));
    bind();
    sockets[0]!.close();
    await relay.webSocketClose(sockets[0] as any, 1000, "bye");
    expect(watchers).toEqual([["relayOnline", "node-1"], ["relayOffline", "node-1"]]);
    sqlite.close();
  });
});

describe("what a launcher says of its game", () => {
  it("tells the first restart of a game that keeps exiting, and records every one", async () => {
    const { told, report, state, sqlite } = await fixture({ kind: "launcher" });
    const restarted = (program: string) => report("event.gameRestarted", { program });
    await restarted("music");
    await restarted("music");
    await restarted("music");
    await restarted("chunithm");
    expect(told.map(({ key, values }) => [key, values.program])).toEqual([
      ["game.restarted", "music"], ["game.restarted", "chunithm"],
    ]);
    // Quiet for long enough, the next exit is news again.
    state.set("last-game-restart", { program: "chunithm", at: Date.now() - 11 * 60_000 });
    await restarted("chunithm");
    expect(told).toHaveLength(3);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM device_events WHERE name='game.restarted'").get()).toEqual({ n: 5 });
    sqlite.close();
  });
});


describe("Launcher maintenance facts", () => {
  it("announces real transitions once, keeps the state across relay restoration, and ignores old clients", async () => {
    const { told, report, sqlite, restore, sockets, bind } = await fixture({ kind: "launcher", unbound: true });
    bind();
    await report("node.heartbeat", { maintenance: false });
    expect(told).toEqual([]);
    await report("node.heartbeat", { maintenance: true });
    await report("node.heartbeat", { maintenance: true });
    const restored = restore();
    await restored.webSocketMessage(sockets[0] as any, JSON.stringify({ jsonrpc:"2.0", method:"node.heartbeat", params:{maintenance:true} }));
    await report("node.heartbeat", {});
    await report("node.heartbeat", { maintenance: "false" });
    expect(told.map(event => event.key)).toEqual(["host.maintenance.entered"]);
    await report("node.heartbeat", { maintenance: false });
    await report("node.heartbeat", { maintenance: false });
    expect(told.map(event => event.key)).toEqual(["host.maintenance.entered", "host.maintenance.exited"]);
    expect(told.every(event => event.resourceName === "舞萌左机" && event.via === "relay")).toBe(true);
    const events = sqlite.query<{payload_json:string},[]>("SELECT payload_json FROM device_events WHERE capability='host' AND name='maintenance' AND kind='change' ORDER BY rowid").all();
    expect(events.map(event => JSON.parse(event.payload_json).to)).toEqual([true,false]);
  });
  it("records restored maintenance on first contact but accepts no maintenance state from an IO", async () => {
    const launcher = await fixture({kind:"launcher"});
    await launcher.report("node.heartbeat", {maintenance:true});
    expect(launcher.told.map(event => event.key)).toEqual(["host.maintenance.entered"]);
    const io = await fixture();
    await io.report("node.heartbeat", {maintenance:true});
    expect(io.told).toEqual([]);
  });
});
