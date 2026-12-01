import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createD1Executor } from "@prism/adapter-d1";
import type { PlayerIdentity, Session } from "@prism/core";
import { createDeviceEventRepository, sqliteSchema } from "@prism/storage-sql";
import type { Env } from "../src/bindings.js";
import { encryptSecret } from "../src/crypto.js";
import { createCardStore } from "../src/resources/cards.js";
import { createDeviceActionService } from "../src/resources/capabilities/actions.js";
import { listDeviceStates } from "../src/resources/capabilities/legacy-views.js";
import { createD1DatabaseFromSqlite, platformSchema } from "../src/local-server.js";

/** The bindings keeping cards needs of a Worker's. */
const cardEnv = (DB: unknown) => ({ DB, URL_ENCRYPTION_KEY: KEY }) as unknown as Env;

/** A cabinet's IO key 投币, and the coin that presses it. */
const COIN_KEYS = [{ id: "coin", name: "投币", key: 32 }];
const COIN = { method: "key", keyId: "coin", cap: null, afterSwipe: false };

const KEY = "unit-test-encryption-key";
const SHOP = "shop-1";
const NOW = new Date("2026-10-17T10:00:00.000Z");

type HaCall = { url: string; body: unknown };

async function fixture(options: { activeSession?: boolean; identities?: PlayerIdentity[] } = {}) {
  const sqlite = new Database(":memory:");
  for (const statement of [...sqliteSchema, ...platformSchema]) sqlite.run(statement);
  const db = createD1DatabaseFromSqlite(sqlite);
  const ha: HaCall[] = [];
  const io: string[] = [];
  let power = "off";
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/services/")) {
      ha.push({ url, body: JSON.parse(String(init?.body)) });
      power = url.endsWith("turn_on") ? "on" : "off";
      return Response.json([]);
    }
    if (url.includes("/api/states/")) return Response.json({ state: power });
    io.push(url);
    return new Response("ok");
  }) as typeof fetch;

  let ids = 0;
  const sessions: Session[] = options.activeSession
    ? [{ id: "s1", playerId: "p1", startedAt: NOW, status: "active", paymentStatus: "unpaid" } as Session]
    : [];
  const service = createDeviceActionService({
    db,
    env: { DB: db, URL_ENCRYPTION_KEY: KEY } as unknown as Env,
    shopId: SHOP,
    sessions: {
      async findActiveByPlayerId(playerId: string) {
        return sessions.filter((session) => session.playerId === playerId);
      },
    } as never,
    deviceEvents: createDeviceEventRepository(createD1Executor(db, SHOP)),
    playerIdentities: {
      async listByPlayerId(playerId: string) {
        return (options.identities ?? []).filter((identity) => identity.playerId === playerId);
      },
    } as never,
    coinCooldownMs: async () => 60_000,
    now: () => NOW,
    id: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
    fetcher,
  });

  async function machine(id: string, name: string, capabilities: Record<string, { config?: object; secrets?: Record<string, string> }>, aliases: string[] = []) {
    sqlite.run("INSERT INTO machines(id, public_id, shop_id, name, aliases_json) VALUES (?,?,?,?,?)", [id, `pub-${id}`, SHOP, name, JSON.stringify(aliases)]);
    for (const [capability, value] of Object.entries(capabilities)) {
      const secrets: Record<string, string> = {};
      for (const [secret, plain] of Object.entries(value.secrets ?? {})) secrets[secret] = await encryptSecret(plain, KEY);
      sqlite.run(
        `INSERT INTO device_capabilities(shop_id, device_id, capability, config_json, secret_json, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?)`,
        [SHOP, id, capability, JSON.stringify(value.config ?? {}), JSON.stringify(secrets), NOW.toISOString(), NOW.toISOString()],
      );
    }
  }
  const binding = (entityId: string) => JSON.stringify({ url: "https://ha.test", token: "ha-token", entityId });
  const operations = () =>
    sqlite.query<{ action: string; device_id: string | null; status: string; payload_json: string }, []>(
      "SELECT action, device_id, status, payload_json FROM device_operations ORDER BY requested_at, id",
    ).all();
  return { sqlite, db, service, ha, io, machine, binding, operations, fetcher };
}

describe("device action service", () => {
  it("refuses a player action that needs an entry when the player has none", async () => {
    const { service, machine } = await fixture();
    await machine("m1", "舞萌", { hinata_io: { config: { keys: COIN_KEYS }, secrets: { url: "https://io.test/m1", password: "pw" } }, coin: { config: COIN, secrets: {} } });
    await expect(service.requestDeviceAction({
      actor: { type: "player", playerId: "p1" },
      target: { kind: "game_machine", ref: "舞萌" },
      type: "coin",
    })).rejects.toMatchObject({ code: "DEVICE_COMMAND_REQUIRES_ACTIVE_SESSION" });
  });

  it("records a request that was turned away as an event of the device, and of none when it named none", async () => {
    const { service, machine, sqlite, operations } = await fixture();
    await machine("m1", "舞萌", { hinata_io: { config: { keys: COIN_KEYS }, secrets: { url: "https://io.test/m1", password: "pw" } }, coin: { config: COIN, secrets: {} } });
    const coin = { actor: { type: "player" as const, playerId: "p1" }, type: "coin" as const, via: { channel: "bot" as const, resourceId: "bot-1" } };
    await expect(service.requestDeviceAction({ ...coin, target: { kind: "game_machine", ref: "舞萌" } })).rejects.toThrow();
    await expect(service.requestDeviceAction({ ...coin, target: { kind: "game_machine", ref: "没有这台" } })).rejects.toThrow();
    expect(sqlite.query("SELECT device_id, capability, kind, name, origin, player_id, via, via_resource_id, payload_json FROM shop_events ORDER BY rowid").all()).toEqual([
      { device_id: "m1", capability: "coin", kind: "signal", name: "coin.refused", origin: "platform", player_id: "p1", via: "bot", via_resource_id: "bot-1",
        payload_json: JSON.stringify({ code: "DEVICE_COMMAND_REQUIRES_ACTIVE_SESSION" }) },
      { device_id: null, capability: "coin", kind: "signal", name: "coin.refused", origin: "platform", player_id: "p1", via: "bot", via_resource_id: "bot-1",
        payload_json: JSON.stringify({ code: "DEVICE_NOT_FOUND" }) },
    ]);
    // Nothing was asked of the hardware.
    expect(operations()).toEqual([]);
  });

  it("records which bot a request came through, on the request and its result, and nothing in the payload", async () => {
    const { service, machine, sqlite } = await fixture({ activeSession: true });
    await machine("m1", "舞萌", { hinata_io: { config: { keys: COIN_KEYS }, secrets: { url: "https://io.test/m1", password: "pw" } }, coin: { config: COIN, secrets: {} } });
    await machine("m2", "中二", { hinata_io: { config: { keys: COIN_KEYS }, secrets: { url: "https://io.test/m2", password: "pw" } }, coin: { config: COIN, secrets: {} } });
    const coin = { actor: { type: "staff" as const, staffId: "s1" }, type: "coin" as const };
    await service.requestDeviceAction({ ...coin, target: { kind: "game_machine", ref: "舞萌" }, via: { channel: "bot", resourceId: "bot-1" } });
    // A caller that does not say came through the API.
    await service.requestDeviceAction({ ...coin, target: { kind: "game_machine", ref: "中二" } });
    expect(sqlite.query("SELECT device_id, kind, via, via_resource_id, payload_json FROM shop_events ORDER BY device_id, occurred_at, kind").all()).toEqual([
      { device_id: "m1", kind: "request", via: "bot", via_resource_id: "bot-1", payload_json: JSON.stringify({ deviceLabel: "舞萌" }) },
      { device_id: "m1", kind: "result", via: "bot", via_resource_id: "bot-1", payload_json: JSON.stringify({ outcome: "ok" }) },
      { device_id: "m2", kind: "request", via: "api", via_resource_id: null, payload_json: JSON.stringify({ deviceLabel: "中二" }) },
      { device_id: "m2", kind: "result", via: "api", via_resource_id: null, payload_json: JSON.stringify({ outcome: "ok" }) },
    ]);
  });

  it("applies the coin cooldown to a player's earlier coin", async () => {
    const { service, machine, io } = await fixture({ activeSession: true });
    await machine("m1", "舞萌", { hinata_io: { config: { keys: COIN_KEYS }, secrets: { url: "https://io.test/m1", password: "pw" } }, coin: { config: COIN, secrets: {} } });
    const request = { actor: { type: "player" as const, playerId: "p1" }, target: { kind: "game_machine" as const, ref: "舞萌" }, type: "coin" as const };
    const first = await service.requestDeviceAction(request);
    expect(first).toMatchObject({ type: "coin", status: "acked", executorKind: "hinata_io", targetKind: "game_machine" });
    expect(io).toEqual(["https://io.test/m1/event"]);
    await expect(service.requestDeviceAction(request)).rejects.toMatchObject({ code: "COIN_COMMAND_COOLDOWN_ACTIVE" });
  });

  it("swipes only a card bound to the player and never stores the number", async () => {
    const { service, machine, operations, sqlite, db } = await fixture({ activeSession: true });
    // The player's card at this shop, kept encrypted.
    await createCardStore(cardEnv(db), SHOP, KEY).bind({ playerId: "p1", card: { type: "aime", accessCode: "12345678901234567890" }, source: "scan" });
    await machine("m1", "舞萌", { hinata_io: { config: {}, secrets: { url: "https://io.test/m1" } } });
    const scan = { actor: { type: "player" as const, playerId: "p1" }, target: { kind: "game_machine" as const, ref: "舞萌" }, type: "aime.scan" as const };
    await expect(service.requestDeviceAction({ ...scan, payload: { subject: "99999999999999999999" } }))
      .rejects.toMatchObject({ code: "SCAN_IDENTITY_NOT_BOUND_TO_PLAYER" });
    await service.requestDeviceAction(scan);
    expect(operations().map((operation) => operation.action)).toEqual(["aime.scan"]);
    const stored = JSON.stringify(sqlite.query("SELECT * FROM shop_events").all()) + JSON.stringify(operations());
    expect(stored).not.toContain("12345678901234567890");
  });

  it("turns every powered device off for `all` and answers in the legacy shape", async () => {
    const { service, machine, binding, ha, operations } = await fixture();
    await machine("m1", "舞萌", { power: { secrets: { binding: binding("switch.mai") } } });
    await machine("m2", "中二", { power: { secrets: { binding: binding("switch.chu") } } });
    await machine("m3", "门", { door: { config: { lockId: 1 } } });
    const command = await service.requestDeviceAction({
      actor: { type: "staff", staffId: "bot" },
      target: { kind: "facility", ref: "all" },
      type: "power.off",
    });
    expect(command).toMatchObject({ deviceId: null, status: "acked", executorKind: "home_assistant", payload: { deviceLabel: "所有设备" } });
    expect(ha.map((call) => call.body)).toEqual([{ entity_id: "switch.mai" }, { entity_id: "switch.chu" }]);
    expect(operations().map((operation) => [operation.device_id, operation.status])).toEqual([["m1", "succeeded"], ["m2", "succeeded"]]);
  });
});
