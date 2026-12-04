import type { Env } from "../src/bindings.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { MachineRelay } from "../src/durable-objects/machine-relay.js";
import { createCardStore, withoutCardNumber } from "../src/resources/cards.js";
import { createOccupancy } from "../src/resources/occupancy/service.js";
import { planObservation, type OpenOccupancy } from "../src/resources/occupancy/rules.js";

/** The bindings keeping cards needs of a Worker's. */
const cardEnv = (DB: unknown) => ({ DB, URL_ENCRYPTION_KEY: KEY }) as unknown as Env;

const KEY = "unit-test-key";
const MIN = 60_000;
const CARD_A = "01234567890123456789";
const CARD_B = "98765432109876543210";
const CARD_C = "11112222333344445555";

describe("occupancy rules", () => {
  const stay = (id: string, playerId: string, startedMinutesAgo: number): OpenOccupancy => ({
    id, playerId, startedAt: new Date(Date.now() - startedMinutesAgo * MIN), lastSeenAt: new Date(), expiresAt: null,
  });

  it("extends the stay of someone already there instead of adding them again", () => {
    expect(planObservation({ open: [stay("a", "p1", 5)], capacity: 1, observation: { kind: "occupy", playerId: "p1" } }))
      .toEqual({ end: [], refresh: ["a"], start: null });
  });

  it("replaces whoever started earliest when a full resource gets someone new", () => {
    const open = [stay("late", "p2", 1), stay("early", "p1", 9)];
    expect(planObservation({ open, capacity: 2, observation: { kind: "occupy", playerId: "p3" } }))
      .toEqual({ end: [{ id: "early", reason: "replaced" }], refresh: [], start: { playerId: "p3" } });
  });

  it("never occupies a resource of capacity 0, and only extends a known stay on a sign-in", () => {
    expect(planObservation({ open: [], capacity: 0, observation: { kind: "occupy", playerId: "p1" } }).start).toBeNull();
    expect(planObservation({ open: [], capacity: 1, observation: { kind: "refresh", playerId: "p1" } }))
      .toEqual({ end: [], refresh: [], start: null });
  });
});

function database() {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys=OFF");
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);
  // Users and shop membership are beside the point here.
  sqlite.run("PRAGMA foreign_keys=OFF");
  const now = new Date().toISOString();
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Arcade',0,0,80,'u')");
  sqlite.run("INSERT INTO resource_groups(shop_id,id,name,created_at,updated_at) VALUES ('shop','default','Default',?,?)", [now, now]);
  for (const [id, name] of [["p1", "Alice"], ["p2", "Bob"], ["p3", "Carol"]]) {
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop',?,'active',?)", [id, now]);
    if (name && name !== id) {
      sqlite.run("INSERT OR IGNORE INTO player_identities(shop_id,player_id,provider,subject,created_at,names_json) VALUES ('shop',?,'qq',?,?,?)", [id, id, now, JSON.stringify({ default: name })]);
    }
  }
  // A two-player cabinet with a directly connected IO.
  sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted,capacity,occupancy_minutes) VALUES ('cab','cab-pub','shop','maimai','',2,15)");
  sqlite.run(`INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
    VALUES ('shop','cab','hinata_io','{"transport":"embedded","channel":"chan"}','{}',?,?)`, [now, now]);
  // An air conditioner nobody occupies.
  sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('ac','ac-pub','shop','空调','')");
  sqlite.run(`INSERT INTO device_capabilities(shop_id,device_id,capability,config_json,secret_json,created_at,updated_at)
    VALUES ('shop','ac','climate','{}','{}',?,?)`, [now, now]);
  return { sqlite, db: createD1DatabaseFromSqlite(sqlite) };
}

describe("cards at a shop", () => {
  it("recognises a bound card without keeping its number, and refuses one bound to someone else", async () => {
    const { sqlite, db } = database();
    const cards = createCardStore(cardEnv(db), "shop", KEY);
    expect(await cards.bind({ playerId: "p1", card: { type: "aime", accessCode: CARD_A }, source: "scan" })).toBe("bound");
    expect(await cards.bind({ playerId: "p1", card: { type: "aime", accessCode: CARD_B }, source: "reader" })).toBe("bound");
    expect(await cards.bind({ playerId: "p2", card: { type: "aime", accessCode: CARD_A }, source: "scan" })).toBe("taken");
    expect(await cards.playerOf(CARD_A)).toBe("p1");
    expect(await cards.playerOf(CARD_C)).toBeNull();
    expect(sqlite.query("SELECT COUNT(*) AS n FROM player_cards WHERE shop_id='shop' AND player_id='p1'").get()).toEqual({ n: 2 });
    expect(JSON.stringify(sqlite.query("SELECT * FROM player_cards").all())).not.toContain(CARD_A);
    // Another shop cannot match the same card by its hash.
    expect(await createCardStore(cardEnv(db), "other-shop", KEY).hashOf(CARD_A)).not.toBe(await cards.hashOf(CARD_A));
  });

  it("keeps nothing of a card's numbers in the log, whatever shape a device reports it in", () => {
    const numbers = { accessCode: CARD_A, cardNumber: CARD_B, id: "04A1B2C3" };
    const nested = { source: "op", card: { type: "aime", ...numbers }, duration: null, disposable: null };
    expect(withoutCardNumber(nested)).toEqual({ source: "op", duration: null, disposable: null, type: "aime" });
    expect(withoutCardNumber({ type: "aime", value: CARD_A, source: "op", ...numbers })).toEqual({ source: "op", type: "aime" });
    expect(withoutCardNumber(CARD_A)).toEqual({});
    expect(withoutCardNumber(null)).toBeNull();
  });

  it("keeps an aime identity independent of card lookups and explicit bindings", async () => {
    const { sqlite, db } = database();
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,created_at) VALUES ('shop','p2','aime',?,?)", [CARD_C, new Date().toISOString()]);
    const cards = createCardStore(cardEnv(db), "shop", KEY);
    expect(await cards.latestOf("p2")).toBeNull();
    expect(await cards.playerOf(CARD_C)).toBeNull();
    expect(await cards.bind({ playerId: "p1", card: { type: "aime", accessCode: CARD_C }, source: "reader" })).toBe("bound");
    expect(await cards.playerOf(CARD_C)).toBe("p1");
    expect(sqlite.query("SELECT player_id FROM player_identities WHERE shop_id='shop' AND provider='aime' AND subject=?").get(CARD_C)).toEqual({ player_id: "p2" });
  });
});

describe("occupancy from a cabinet's events", () => {
  it("keeps whoever is on a cabinet, replaces the earliest when full, and ends a stay by timeout", async () => {
    const { db } = database();
    let at = Date.now();
    const occupancy = createOccupancy({ db, env: { DB: db } as never, shopId: "shop", now: () => new Date(at) });
    const coin = (playerId: string) => occupancy.observe({ resourceId: "cab", event: { kind: "action", action: "coin", playerId } });

    await coin("p1");
    at += MIN;
    await coin("p2");
    at += MIN;
    await coin("p3");
    const [cab, ...others] = await occupancy.current();
    expect(others).toEqual([]);
    expect(cab!.occupants.map((occupant) => occupant.displayName)).toEqual(["Bob", "Carol"]);
    expect(cab!.capacity).toBe(2);

    at += 16 * MIN;
    expect((await occupancy.current())[0]!.occupants).toEqual([]);
    const history = await occupancy.history("cab");
    expect(history.map((entry) => [entry.displayName, entry.endReason])).toEqual([
      ["Carol", "timeout"], ["Bob", "timeout"], ["Alice", "replaced"],
    ]);
    // A stay that timed out ended when its time ran out, not when it was noticed.
    expect(history[0]!.endedAt!.getTime()).toBe(history[0]!.lastSeenAt.getTime() + 15 * MIN);
  });

  it("records a stay starting and ending as events, and keeping it alive as nothing", async () => {
    const { sqlite, db } = database();
    let at = Date.now();
    const occupancy = createOccupancy({ db, env: { DB: db } as never, shopId: "shop", now: () => new Date(at) });
    const coin = () => occupancy.observe({ resourceId: "cab", event: { kind: "action", action: "coin", playerId: "p1" } });
    const recorded = () => (sqlite.query("SELECT name, player_id AS player, occurred_at AS at, payload_json AS payload FROM shop_events WHERE capability='occupancy' ORDER BY rowid").all() as
      Array<{ name: string; player: string; at: string; payload: string }>).map((row) => [row.name, row.player, JSON.parse(row.payload).reason ?? null]);

    await coin();
    at += 5 * MIN;
    // Seen again: the stay lasts longer, and nothing new happened.
    await coin();
    expect(recorded()).toEqual([["occupancy.started", "p1", null]]);
    at += 16 * MIN;
    // Two reads can both find it over; it ended once.
    await Promise.all([occupancy.history("cab"), occupancy.history("cab")]);
    expect(recorded()).toEqual([["occupancy.started", "p1", null], ["occupancy.ended", "p1", "timeout"]]);
  });

  it("says which occupants have a bill running at the shop", async () => {
    const { sqlite, db } = database();
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,status,pricing_config_ids_json) VALUES ('shop','s2','p2','2026-01-01','active','[]')");
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,status,pricing_config_ids_json) VALUES ('shop','s1','p1','2026-01-01','closed','[]')");
    const occupancy = createOccupancy({ db, env: { DB: db } as never, shopId: "shop" });
    await occupancy.observe({ resourceId: "cab", event: { kind: "action", action: "coin", playerId: "p1" } });
    await occupancy.observe({ resourceId: "cab", event: { kind: "action", action: "coin", playerId: "p2" } });
    expect((await occupancy.current())[0]!.occupants.map((o) => [o.playerId, o.billing])).toEqual([["p1", false], ["p2", true]]);
  });

  it("ignores switching a cabinet on and anything done without a player", async () => {
    const { db } = database();
    const occupancy = createOccupancy({ db, env: { DB: db } as never, shopId: "shop" });
    await occupancy.observe({ resourceId: "cab", event: { kind: "action", action: "power.on", playerId: "p1" } });
    await occupancy.observe({ resourceId: "cab", event: { kind: "action", action: "coin", playerId: null } });
    expect((await occupancy.current())[0]!.occupants).toEqual([]);
  });
});

describe("a cabinet's card reports", () => {
  beforeEach(() => {
    (globalThis as any).WebSocketPair = class { 0 = new FakeSocket(); 1 = new FakeSocket(); };
  });
  afterEach(() => {
    delete (globalThis as any).WebSocketPair;
  });

  class FakeSocket {
    readyState = 1;
    readonly sent: string[] = [];
    private attachment: unknown = null;
    send(payload: string) { this.sent.push(payload); }
    close() {}
    serializeAttachment(value: unknown) { this.attachment = value; }
    deserializeAttachment() { return this.attachment; }
  }

  async function relayFixture() {
    const { sqlite, db } = database();
    const state = new Map<string, unknown>();
    const sockets: FakeSocket[] = [];
    const ctx = {
      storage: {
        async get<T>(key: string) { return state.get(key) as T | undefined; },
        async put(key: string, value: unknown) { state.set(key, value); },
        async delete(key: string) { return state.delete(key); },
        async setAlarm() {},
        async deleteAlarm() {},
      },
      acceptWebSocket(ws: FakeSocket) { sockets.push(ws); },
      getWebSockets() { return sockets; },
    };
    const relay = new MachineRelay(ctx as any, { DB: db, URL_ENCRYPTION_KEY: KEY } as any);
    const agent = new FakeSocket();
    agent.serializeAttachment({ cardProtocol: 2, clientVersion: "1.2.0", role: "agent" });
    sockets.push(agent);
    await relay.fetch(new Request("https://prism.test/io/ws?role=agent", {
      headers: { Upgrade: "websocket", "x-prism-relay-shop": "shop", "x-prism-relay-machine": "cab" },
    }));
    const report = (method: "event.cardStateChanged" | "event.cardConsumed", accessCode: string) =>
      relay.webSocketMessage(agent as any, JSON.stringify({
        jsonrpc: "2.0",
        method,
        params: { interface: "aimeio", unit_no: 0, backend: "Hinata", card: { source: "HINATA(1)", card: { type: "aime", id: "", accessCode } } },
      }));
    return { sqlite, db, relay, report, agent };
  }

  it("logs whose card it was instead of its number, has its owner occupy the cabinet, and ignores an unknown card", async () => {
    const { sqlite, db, report } = await relayFixture();
    sqlite.run("UPDATE resource_groups SET default_pricing_config_id='arcade' WHERE shop_id='shop' AND id='default'");
    sqlite.run(`INSERT INTO sessions(shop_id,id,player_id,started_at,status,pricing_config_ids_json)
      VALUES ('shop','billing','p1','2026-01-01','active','["arcade"]')`);
    await createCardStore(cardEnv(db), "shop", KEY).bind({ playerId: "p1", card: { type: "aime", accessCode: CARD_A }, source: "scan" });
    await report("event.cardConsumed", CARD_A);
    // A card nobody bound here tells nothing.
    await report("event.cardConsumed", CARD_C);

    const logged = sqlite.query("SELECT player_id, payload_json FROM shop_events WHERE kind='signal' AND name='card.consumed'").all() as { player_id: string | null; payload_json: string }[];
    expect(logged.map((row) => row.player_id)).toEqual(["p1", null]);
    // The owner starting on the cabinet is kept as a fact of its own, pointing at the card it came of.
    const started = sqlite.query("SELECT device_id, player_id, payload_json, effects_json FROM shop_events WHERE name='occupancy.started'").all() as Array<Record<string, string>>;
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ device_id: "cab", player_id: "p1" });
    expect(JSON.parse(started[0]!.payload_json!)).toMatchObject({ causeType: "card.consumed" });
    expect(JSON.parse(started[0]!.effects_json!)).toEqual([{ kind: "occupancy", resourceId: "cab", action: "started" }]);
    expect(logged.map((row) => row.payload_json).join()).not.toContain(CARD_A);
    expect(logged.map((row) => row.payload_json).join()).not.toContain(CARD_C);
    expect(JSON.parse(logged[0]!.payload_json).card).toEqual({ source: "HINATA(1)", type: "aime" });

    const [cab] = await createOccupancy({ db, env: { DB: db } as never, shopId: "shop" }).current();
    expect(cab!.occupants.map((occupant) => [occupant.playerId, occupant.displayName])).toEqual([["p1", "Alice"]]);
  });

  for (const scenario of ["coins", "unbilled", "no-limit", "full", "no-books", "not-set"] as const) {
    it(`coins after a card the game took only for a player billing here, below a limit read from the books: ${scenario}`, async () => {
      const { sqlite, db, report, agent } = await relayFixture();
      sqlite.run("UPDATE resource_groups SET default_pricing_config_id='arcade' WHERE shop_id='shop' AND id='default'");
      if (scenario !== "unbilled") sqlite.run(`INSERT INTO sessions(shop_id,id,player_id,started_at,status,pricing_config_ids_json)
        VALUES ('shop','billing','p1','2026-01-01','active','["arcade"]')`);
      sqlite.run("UPDATE device_capabilities SET config_json=? WHERE device_id='cab' AND capability='hinata_io'", [JSON.stringify({
        transport: "embedded", channel: "chan", coinKey: 32, coinAfterSwipe: scenario !== "not-set",
        coinCap: scenario === "no-limit" ? null : 2,
      })]);
      const put = (key: string, value: unknown) => sqlite.run(
        `INSERT OR REPLACE INTO device_state(shop_id,device_id,capability,key,value_json,authority,changed_at)
         VALUES ('shop','cab','hinata_io',?,?,'observed','2026-01-01T00:00:00.000Z')`, [key, JSON.stringify(value)]);
      put("link", "online");
      if (scenario !== "no-books") put("cabinet", { players: [{ credit: scenario === "full" ? 2 : 0, remain: 0 }], bookkeeping: {} });
      await createCardStore(cardEnv(db), "shop", KEY).bind({ playerId: "p1", card: { type: "aime", accessCode: CARD_A }, source: "scan" });
      await report("event.cardConsumed", CARD_A);
      const presses = agent.sent.filter((message) => message.includes("KEY_PRESS"));
      expect(presses).toHaveLength(scenario === "coins" ? 1 : 0);
      if (scenario === "coins") {
        expect(JSON.parse(presses[0]!).body).toMatchObject({ key: 32, count: 1 });
        expect(sqlite.query("SELECT action, player_id, status FROM device_operations WHERE action='coin'").all())
          .toEqual([{ action: "coin", player_id: "p1", status: "succeeded" }]);
      }
      sqlite.close();
    });
  }

  for (const scenario of ["unbilled", "wrong-plan", "closed", "other-shop", "free", "disabled-group", "override", "valid-group", "valid-override"] as const) {
    it(`requires the card owner's active billing for the resource's effective plan: ${scenario}`, async () => {
      const { sqlite, db, report } = await relayFixture();
      sqlite.run("UPDATE resource_groups SET default_pricing_config_id=? WHERE shop_id='shop' AND id='default'", [scenario === "free" ? null : "arcade"]);
      if (scenario === "disabled-group") sqlite.run("UPDATE resource_groups SET enabled=0 WHERE shop_id='shop'");
      if (scenario === "override" || scenario === "valid-override") sqlite.run("UPDATE machines SET pricing_config_override_id='vip' WHERE id='cab'");
      if (scenario !== "unbilled") sqlite.run(
        `INSERT INTO sessions(shop_id,id,player_id,started_at,status,pricing_config_ids_json) VALUES (?,'billing','p1','2026-01-01',?,?)`,
        [scenario === "other-shop" ? "other" : "shop", scenario === "closed" ? "closed" : "active",
          JSON.stringify([scenario === "wrong-plan" ? "other" : scenario === "valid-override" ? "vip" : "arcade"])],
      );
      await createCardStore(cardEnv(db), "shop", KEY).bind({ playerId: "p1", card: { type: "aime", accessCode: CARD_A }, source: "scan" });
      await report("event.cardConsumed", CARD_A);
      const occupancy = createOccupancy({ db, env: { DB: db } as never, shopId: "shop" });
      const allowed = scenario === "valid-group" || scenario === "valid-override";
      expect((await occupancy.current())[0]!.occupants.map((o) => o.playerId)).toEqual(allowed ? ["p1"] : []);
      await occupancy.observe({ resourceId: "cab", event: { kind: "action", action: "aime.scan", playerId: "p1" } });
      expect((await occupancy.current())[0]!.occupants.map((o) => o.playerId)).toEqual(allowed ? ["p1"] : []);
      // Identity remains in the event log even when billing does not permit a stay.
      expect(sqlite.query("SELECT player_id FROM shop_events WHERE name='card.consumed'").get()).toEqual({ player_id: "p1" });
      if (allowed) {
        const before = sqlite.query("SELECT expires_at FROM resource_occupancies").get() as { expires_at: string };
        sqlite.run("UPDATE sessions SET status='closed' WHERE id='billing'");
        await report("event.cardConsumed", CARD_A);
        expect(sqlite.query("SELECT expires_at FROM resource_occupancies").get()).toEqual(before);
      }
      sqlite.close();
    });
  }

  it("accepts an identity-priced active session on reader events after its card expires", async () => {
    const { sqlite, db } = database();
    const rules = JSON.stringify([{ identityGroupIds: ["member"], pricingConfigId: "member-plan" }]);
    sqlite.run("UPDATE resource_groups SET default_pricing_config_id='ordinary',identity_pricing_rules_json=?", [rules]);
    const timestamp = new Date().toISOString();
    sqlite.run("INSERT INTO sessions(shop_id,id,player_id,started_at,status,pricing_config_ids_json,metadata_json) VALUES ('shop','member-session','p1',?,'active',?,?)", [timestamp, JSON.stringify(["member-plan"]), JSON.stringify({ resourceId: "cab", resourceGroupId: "default", resourcePricingConfigId: "member-plan" })]);
    const occupancy = createOccupancy({ db, env: { DB: db } as never, shopId: "shop" });
    const answer = await occupancy.observe({ resourceId: "cab", event: { kind: "signal", name: "card.consumed", payload: {}, playerId: "p1" } });
    expect(answer.started).toEqual({ playerId: "p1" });
    sqlite.run("UPDATE sessions SET status='closed'");
    const next = await occupancy.observe({ resourceId: "cab", event: { kind: "signal", name: "card.consumed", payload: {}, playerId: "p1" } });
    expect(next.counted).toBe(false);
    sqlite.close();
  });

  it("says so when the card on the reader is of a kind that cannot be added", async () => {
    const { sqlite, relay } = await relayFixture();
    await relay.startCardCapture({ id: "cap", shopId: "shop", userId: "user-2", playerId: "p2", expiresAt: Date.now() + MIN });
    await (relay as any).capture(null);
    expect(await relay.cardCaptureResult("cap", "user-2")).toEqual({ status: "unsupported" });
    expect(sqlite.query("SELECT user_id FROM cards").all()).toEqual([]);
  });

  it("adds no card when nobody comes for it, as when the page was closed", async () => {
    const { sqlite, relay, report } = await relayFixture();
    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('user-2','user',?,?)", [new Date().toISOString(), new Date().toISOString()]);
    const now = Date.now();
    await relay.startCardCapture({ id: "cap", shopId: "shop", userId: "user-2", playerId: "p2", expiresAt: now + 1000 });
    await report("event.cardStateChanged", CARD_B);
    const later = Date.now;
    Date.now = () => now + 2000;
    try {
      expect(await relay.cardCaptureResult("cap", "user-2")).toEqual({ status: "expired" });
    } finally {
      Date.now = later;
    }
    expect(sqlite.query("SELECT user_id FROM cards").all()).toEqual([]);
  });

  it("adds no card once the player who opened the window has cancelled it", async () => {
    const { sqlite, relay, report } = await relayFixture();
    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('user-2','user',?,?)", [new Date().toISOString(), new Date().toISOString()]);
    await relay.startCardCapture({ id: "cap", shopId: "shop", userId: "user-2", playerId: "p2", expiresAt: Date.now() + MIN });
    // Only they can.
    await relay.cancelCardCapture("cap", "someone-else");
    await relay.cancelCardCapture("older", "user-2");
    expect(await relay.cardCaptureResult("cap", "user-2")).toEqual({ status: "waiting" });
    await relay.cancelCardCapture("cap", "user-2");
    expect(await relay.cardCaptureResult("cap", "user-2")).toEqual({ status: "expired" });
    await report("event.cardStateChanged", CARD_B);
    expect(sqlite.query("SELECT user_id FROM cards").all()).toEqual([]);
  });

  it("adds the next card put on the reader to the player who opened the window", async () => {
    const { sqlite, relay, report } = await relayFixture();
    const told: unknown[][] = [];
    (relay as any).env.SHOP_HUB = { getByName: () => new Proxy({}, {
      get: (_, name) => async (...args: unknown[]) => { if (name === "cardRead") told.push(args); },
    }) };
    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('user-2','user',?,?)", [new Date().toISOString(), new Date().toISOString()]);
    await relay.startCardCapture({ id: "cap", shopId: "shop", userId: "user-2", playerId: "p2", expiresAt: Date.now() + MIN });
    expect(await relay.cardCaptureResult("cap", "user-2")).toEqual({ status: "waiting" });
    expect(told).toEqual([]);
    await report("event.cardStateChanged", CARD_B);
    // Their page is told, and nothing is added until it asks.
    expect(told.length).toBe(1);
    expect(told[0]![0]).toBe("user-2");
    expect(sqlite.query("SELECT user_id FROM cards").all()).toEqual([]);
    // Nobody else can read the outcome; its owner can ask again if the answer was lost.
    expect(await relay.cardCaptureResult("cap", "someone-else")).toEqual({ status: "expired" });
    expect(sqlite.query("SELECT user_id FROM cards").all()).toEqual([]);
    expect(await relay.cardCaptureResult("cap", "user-2")).toEqual({ status: "added", cardType: "aime" });
    expect(await relay.cardCaptureResult("cap", "user-2")).toEqual({ status: "added", cardType: "aime" });
    expect(sqlite.query("SELECT user_id, card_type, access_code FROM cards").all())
      .toEqual([{ user_id: "user-2", card_type: "aime", access_code: CARD_B }]);
    expect(sqlite.query("SELECT player_id, source FROM player_cards").all()).toEqual([{ player_id: "p2", source: "reader" }]);
    // Bound once, on the player's page, at this cabinet, and the record never holds the number.
    const bound = sqlite.query("SELECT device_id, capability, player_id, via, payload_json FROM shop_events WHERE name = 'card.bound'").all() as Array<Record<string, string>>;
    expect(bound).toEqual([{ device_id: "cab", capability: "shop", player_id: "p2", via: "page", payload_json: JSON.stringify({ type: "aime" }) }]);
    expect(JSON.stringify(sqlite.query("SELECT payload_json FROM shop_events").all())).not.toContain(CARD_B);
  });
});
