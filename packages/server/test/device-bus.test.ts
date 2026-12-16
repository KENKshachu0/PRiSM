import { describe, expect, it } from "bun:test";
import { deviceEventType } from "@prism/core";
import type { DeviceEvent, DeviceEventRepository, DeviceEventVia, DeviceOperation, DeviceRecord, DeviceStateValue } from "@prism/core";
import { createDeviceBus, type ActionRunner, type StateReader } from "../src/resources/capabilities/bus.js";
import type { BoundCapability, Resource } from "../src/resources/resource.js";
import type { CapabilityId } from "../src/resources/capabilities/catalog.js";

/** In-memory repository that applies a record the way the SQL one does. */
function memoryRepository() {
  const events: DeviceEvent[] = [];
  const operations = new Map<string, DeviceOperation>();
  const state = new Map<string, { value: unknown; changedAt: Date }>();
  const repo: DeviceEventRepository = {
    async record(input: DeviceRecord) {
      const before = events.length;
      events.push(...input.events);
      if (input.operation) operations.set(input.operation.id, input.operation);
      if (input.settle) {
        const op = operations.get(input.settle.operationId);
        if (op && op.status === "pending") {
          operations.set(op.id, { ...op, status: input.settle.status, failure: input.settle.failure, settledAt: input.settle.settledAt });
        }
      }
      for (const { write, event } of input.states ?? []) {
        const key = `${write.deviceId}/${write.capability}/${write.key}`;
        const previous = state.get(key);
        if (previous && JSON.stringify(previous.value) === JSON.stringify(write.value)) continue;
        if (event) events.push(event);
        state.set(key, { value: write.value, changedAt: event?.occurredAt ?? write.at ?? new Date(0) });
      }
      return events.slice(before);
    },
    async listEvents() { return [...events].reverse(); },
    async getOperation(id) { return operations.get(id) ?? null; },
    async listOperationsByPlayer(playerId) { return [...operations.values()].filter((o) => o.playerId === playerId); },
    async listRecentOperations() { return [...operations.values()]; },
    async listState(): Promise<DeviceStateValue[]> { return []; },
  };
  return { repo, events, operations, state };
}

function device(bound: Partial<Record<CapabilityId, Partial<BoundCapability>>>, enabled = true): Resource {
  const capabilities = new Map<CapabilityId, BoundCapability>();
  for (const [id, value] of Object.entries(bound) as [CapabilityId, Partial<BoundCapability>][]) {
    capabilities.set(id, { id, config: {}, secretNames: new Set(), credentialHash: null, ...value });
  }
  return { id: "m1", shopId: "shop", publicId: "pub", name: "Cabinet", aliases: [], enabled, kind: "machine", capacity: 1, occupancyMinutes: 15, capabilities };
}

/** A cabinet with a HINATA IO and unified `keys` whose button 投币 its coin presses; `coinKey: 0` leaves the coin out. */
const ioDevice = (config: Record<string, unknown> = {}, secrets: string[] = ["url", "password"]) => {
  const { coinKey, coinKeyId: _chosen, keys: customKeys, ...io } = config;
  const buttons = Array.isArray(customKeys)
    ? customKeys.map((k: { id: string; name: string; key: number }) => ({ ...k, mode: "keyboard" as const }))
    : [{ id: "coin", name: "投币", mode: "keyboard" as const, key: 32 }];
  return device({
    hinata_io: { config: { transport: "external", keys: [], ...io }, secretNames: new Set(secrets) },
    keys: { config: { buttons } },
    ...(coinKey === 0 ? {} : { coin: { config: { keyId: "coin", cap: null, afterSwipe: false } } }),
  });
};
const powerDevice = () => device({ power: { secretNames: new Set(["binding"]) } });

function busWith(input: {
  runners?: Record<string, ActionRunner>;
  readers?: Record<string, StateReader>;
  via?: DeviceEventVia;
  published?: (events: readonly DeviceEvent[]) => Promise<void>;
} = {}) {
  const memory = memoryRepository();
  let tick = 0;
  let next = 0;
  const bus = createDeviceBus({
    events: memory.repo,
    now: () => new Date(Date.UTC(2026, 1, 1, 10, 0, tick++)),
    id: () => `id${next++}`,
    runners: input.runners ?? {},
    readers: input.readers ?? {},
    ...(input.via ? { via: input.via } : {}),
    ...(input.published ? { published: input.published } : {}),
  });
  return { bus, ...memory };
}

const player = { type: "player" as const, playerId: "p1" };

describe("device bus: perform", () => {
  it("records the request before running, then the result that settles it", async () => {
    let seenAtRun = 0;
    const { bus, events, operations } = busWith({
      runners: {
        coin: async () => {
          seenAtRun = events.length;
          return { outcome: "ok" };
        },
      },
    });
    const { operation } = await bus.perform({ device: ioDevice(), action: "coin", actor: player, operationId: "op" });
    // A crash inside the runner would still leave this request on record.
    expect(seenAtRun).toBe(1);
    expect(events.map((e) => `${e.kind}:${e.name}`)).toEqual(["request:coin", "result:coin"]);
    expect(operation).toMatchObject({ status: "succeeded", countsAsPlay: true, playerId: "p1" });
    expect(operations.get("op")!.status).toBe("succeeded");
  });

  it("keeps why the platform asked by itself on the request and its result", async () => {
    const { bus, events } = busWith({ runners: { coin: async () => ({ outcome: "ok" }) } });
    await bus.perform({ device: ioDevice(), action: "coin", actor: player, operationId: "op", cause: "card" });
    expect(events.map((e) => [e.kind, e.payload.cause])).toEqual([["request", "card"], ["result", "card"]]);
    // Someone asking says no cause.
    await bus.perform({ device: ioDevice(), action: "coin", actor: player, operationId: "op2" });
    expect(events.slice(2).map((e) => e.payload.cause)).toEqual([undefined, undefined]);
  });

  it("keeps an unknown outcome pending, the way billing has always counted it", async () => {
    const { bus, operations } = busWith({
      runners: { coin: async () => { throw new Error("socket closed"); } },
    });
    const { operation } = await bus.perform({ device: ioDevice(), action: "coin", actor: player, operationId: "op" });
    expect(operation.status).toBe("pending");
    expect(operations.get("op")!.status).toBe("pending");
  });

  it("records a failure with its reason", async () => {
    const { bus, operations } = busWith({
      runners: { coin: async () => ({ outcome: "failed", message: "机台未在线" }) },
    });
    await bus.perform({ device: ioDevice(), action: "coin", actor: player, operationId: "op" });
    expect(operations.get("op")).toMatchObject({ status: "failed", failure: "机台未在线" });
  });

  it("never stores a sensitive result, but still returns it to the caller", async () => {
    const { bus, events } = busWith({
      runners: { "door.open": async () => ({ outcome: "ok", result: { temporaryPassword: "12345678" } }) },
    });
    const done = await bus.perform({
      device: device({ door: { config: { lockId: 1 } } }),
      action: "door.open",
      actor: player,
    });
    expect(done.result.temporaryPassword).toBe("12345678");
    expect(JSON.stringify(events)).not.toContain("12345678");
    expect(done.operation.countsAsPlay).toBe(false);
  });

  it("passes transient values to the runner without persisting them", async () => {
    let received: Record<string, unknown> = {};
    const { bus, events, operations } = busWith({
      runners: { "aime.scan": async ({ payload }) => { received = payload; return { outcome: "ok" }; } },
    });
    await bus.perform({
      device: ioDevice(),
      action: "aime.scan",
      actor: player,
      operationId: "op",
      payload: { cardId: "card-1" },
      transient: { accessCode: "01234567890123456789" },
    });
    expect(received).toEqual({ cardId: "card-1", accessCode: "01234567890123456789" });
    const stored = JSON.stringify([events, [...operations.values()]]);
    expect(stored).not.toContain("01234567890123456789");
    expect(stored).toContain("card-1");
  });

  it("does not read the state back after acting", async () => {
    let reads = 0;
    const { bus, events } = busWith({
      runners: { "power.on": async () => ({ outcome: "ok" }) },
      readers: { "power.power": async () => { reads += 1; return "on"; } },
    });
    // Home Assistant accepting the request is the outcome; the state that follows
    // arrives as a watcher's event, or is not known at all.
    await bus.perform({ device: powerDevice(), action: "power.on", actor: player });
    expect(reads).toBe(0);
    expect(events.filter((e) => e.kind === "change")).toEqual([]);
  });

  it("reports watched states in one batch and stores a quiet one without a change event", async () => {
    const { bus, events, state } = busWith();
    const at = new Date("2026-10-21T09:00:00.000Z");
    await bus.reportMany([
      { device: { id: "m1" }, capability: "power", key: "power", value: "on", at },
      { device: { id: "m1" }, capability: "climate", key: "view", value: { mode: "cool" }, quiet: true, at },
    ]);
    expect(events.filter((e) => e.kind === "change").map((e) => [e.name, e.origin, e.occurredAt.toISOString()]))
      .toEqual([["power", "observer", "2026-10-21T09:00:00.000Z"]]);
    expect(state.get("m1/climate/view")?.value).toEqual({ mode: "cool" });
    // Reporting the same value again adds nothing.
    await bus.reportMany([{ device: { id: "m1" }, capability: "power", key: "power", value: "on", at }]);
    expect(events.filter((e) => e.kind === "change")).toHaveLength(1);
  });

  it("refuses an action the device's configuration cannot perform", async () => {
    const { bus, events } = busWith({ runners: { coin: async () => ({ outcome: "ok" }) } });
    // External relay without a password cannot send a key press.
    await expect(bus.perform({ device: ioDevice({}, ["url"]), action: "coin", actor: player }))
      .rejects.toMatchObject({ code: "DEVICE_ACTION_UNSUPPORTED" });
    // Coin disabled by a zero key.
    await expect(bus.perform({ device: ioDevice({ coinKey: 0 }), action: "coin", actor: player }))
      .rejects.toMatchObject({ code: "DEVICE_ACTION_UNSUPPORTED" });
    expect(events).toEqual([]);
  });

  it("lets a direct-connect machine coin without a relay password", async () => {
    const { bus } = busWith({ runners: { coin: async () => ({ outcome: "ok" }) } });
    const embedded = ioDevice({ transport: "embedded", channel: "m_x" }, []);
    const { operation } = await bus.perform({ device: embedded, action: "coin", actor: player });
    expect(operation.status).toBe("succeeded");
  });

  it("presses a named key on a cabinet that has no coin key, as a key press and not a coin", async () => {
    const pressed: Array<Record<string, unknown>> = [];
    const { bus, events } = busWith({ runners: { "key.press": async ({ payload }) => { pressed.push(payload); return { outcome: "ok" }; } } });
    const service = { id: "service", name: "服务", key: 112 };
    const noCoin = ioDevice({ transport: "embedded", channel: "m_x", coinKey: 0, keys: [service], coinKeyId: null }, []);
    // Without a named key there is nothing to press.
    await expect(bus.perform({ device: ioDevice({ transport: "embedded", channel: "m_x", coinKey: 0, keys: [] }, []), action: "key.press", actor: player }))
      .rejects.toMatchObject({ code: "DEVICE_ACTION_UNSUPPORTED" });
    await expect(bus.perform({ device: noCoin, action: "coin", actor: player })).rejects.toMatchObject({ code: "DEVICE_ACTION_UNSUPPORTED" });
    const staff = { type: "staff" as const, staffId: "user:s1" };
    const { operation } = await bus.perform({ device: noCoin, action: "key.press", actor: staff, payload: { key: 112 } });
    expect(operation.status).toBe("succeeded");
    expect(pressed).toEqual([expect.objectContaining({ key: 112 })]);
    expect(events.map(deviceEventType).every((type) => type.startsWith("key.press"))).toBe(true);
  });

  it("refuses a disabled device", async () => {
    const { bus } = busWith({ runners: { coin: async () => ({ outcome: "ok" }) } });
    const disabled = { ...ioDevice(), enabled: false };
    await expect(bus.perform({ device: disabled, action: "coin", actor: player }))
      .rejects.toMatchObject({ code: "DEVICE_DISABLED" });
  });
});

describe("device bus: signals and state", () => {
  it("records a card report as its own event and leaves the request as it was", async () => {
    const { bus, operations, events } = busWith({ runners: { "aime.scan": async () => ({ outcome: "ok" }) } });
    await bus.perform({ device: ioDevice(), action: "aime.scan", actor: player, operationId: "scan" });
    const before = operations.get("scan");
    await bus.signal({ device: { id: "m1" }, capability: "hinata_io", name: "card.consumed", operationId: "scan" });
    expect(operations.get("scan")).toEqual(before);
    expect(events.at(-1)).toMatchObject({ kind: "signal", name: "card.consumed", operationId: "scan", origin: "device" });
  });

  it("hands the runner what the action awaits only when the caller waits", async () => {
    const seen: unknown[] = [];
    const { bus } = busWith({
      runners: {
        "aime.scan": async ({ awaits }) => {
          seen.push(awaits ?? null);
          return { outcome: "ok", ...(awaits ? { awaited: { name: awaits.signal, payload: {} } } : {}) };
        },
        coin: async ({ awaits }) => (seen.push(awaits ?? null), { outcome: "ok" }),
      },
    });
    const waited = await bus.perform({ device: ioDevice(), action: "aime.scan", actor: player, wait: true });
    const plain = await bus.perform({ device: ioDevice(), action: "aime.scan", actor: player });
    // Coin declares nothing to wait for, so asking to wait changes nothing.
    await bus.perform({ device: ioDevice(), action: "coin", actor: player, wait: true });
    expect(seen).toEqual([{ signal: "card.consumed", timeoutMs: 4500 }, null, null]);
    expect(waited.awaited).toEqual({ name: "card.consumed", payload: {} });
    expect(plain.awaited).toBeUndefined();
  });

  it("drops per-frame telemetry instead of storing it", async () => {
    const { bus, events } = busWith();
    expect(await bus.signal({ device: { id: "m1" }, capability: "hinata_io", name: "led.set" })).toBe(false);
    expect(events).toEqual([]);
  });

  it("logs an owned state only when it changes", async () => {
    const { bus, events } = busWith();
    await bus.setOwned({ device: { id: "m1" }, capability: "hinata_io", key: "link", value: { online: true } });
    await bus.setOwned({ device: { id: "m1" }, capability: "hinata_io", key: "link", value: { online: true } });
    await bus.setOwned({ device: { id: "m1" }, capability: "hinata_io", key: "link", value: { online: false } });
    expect(events.map((e) => (e.payload.to as { online: boolean }).online)).toEqual([true, false]);
  });

  it("refuses to treat an external state as owned", async () => {
    const { bus } = busWith();
    await expect(bus.setOwned({ device: { id: "m1" }, capability: "power", key: "power", value: "on" }))
      .rejects.toMatchObject({ code: "DEVICE_STATE_NOT_OWNED" });
  });

  it("returns null and records nothing when an external source is unreachable", async () => {
    const { bus, events } = busWith({ readers: { "power.power": async () => null } });
    expect(await bus.observe(powerDevice(), "power", "power")).toBeNull();
    expect(events).toEqual([]);
  });
});

describe("device bus: where events come from and who hears them", () => {
  it("stamps every event with the way the bus was given, and a request with its own", async () => {
    const { bus, events } = busWith({
      runners: { "power.on": async () => ({ outcome: "ok" }) },
      via: { channel: "page", resourceId: null },
    });
    await bus.perform({ device: powerDevice(), action: "power.on", actor: player });
    await bus.perform({ device: powerDevice(), action: "power.on", actor: player, via: { channel: "bot", resourceId: "bot-1" } });
    await bus.reportMany([{ device: { id: "m1" }, capability: "power", key: "power", value: "on" }]);
    expect(events.map((e) => [e.kind, e.via?.channel, e.via?.resourceId ?? null])).toEqual([
      ["request", "page", null], ["result", "page", null],
      ["request", "bot", "bot-1"], ["result", "bot", "bot-1"],
      ["change", "page", null],
    ]);
  });

  it("says nothing about where an event came from when nobody told it", async () => {
    const { bus, events } = busWith();
    await bus.signal({ device: { id: "m1" }, capability: "hinata_io", name: "card.consumed" });
    expect(events[0]!.via).toBeNull();
  });

  it("publishes each event once it is written, by its one name, and not a change that did not happen", async () => {
    const heard: string[] = [];
    const { bus } = busWith({
      runners: { "power.on": async () => ({ outcome: "ok" }), coin: async () => ({ outcome: "failed", message: "设备未连接" }) },
      published: async (events) => { heard.push(...events.map(deviceEventType)); },
    });
    await bus.perform({ device: powerDevice(), action: "power.on", actor: player });
    await bus.perform({ device: ioDevice(), action: "coin", actor: player });
    await bus.signal({ device: { id: "m1" }, capability: "hinata_io", name: "card.consumed" });
    // A per-frame signal is not stored, so there is nothing to hear.
    await bus.signal({ device: { id: "m1" }, capability: "hinata_io", name: "led.set" });
    await bus.reportMany([{ device: { id: "m1" }, capability: "power", key: "power", value: "on" }]);
    await bus.reportMany([{ device: { id: "m1" }, capability: "power", key: "power", value: "on" }]);
    await bus.setOwned({ device: { id: "m1" }, capability: "hinata_io", key: "link", value: "online" });
    expect(heard).toEqual([
      "power.on.requested", "power.on.sent",
      "coin.requested", "coin.failed",
      "card.consumed",
      "power.changed",
      "hinata_io.link.changed",
    ]);
  });

  it("names a request nobody answered", () => {
    expect(deviceEventType({ kind: "result", name: "aime.scan", capability: "hinata_io", payload: { outcome: "unknown" } }))
      .toBe("aime.scan.unanswered");
  });

  it("carries declared non-sensitive request parameters onto result events without leaking transient inputs or sensitive results", async () => {
    const climateDev = device({ climate: { secretNames: new Set(["binding"]) } });
    const doorDev = device({ door: { config: { lockId: 1 } } });
    const keyDev = ioDevice({ customKeys: [{ id: "service", name: "测试键", key: 112 }], coinKey: 0 }, ["url", "password"]);
    const staff = { type: "staff" as const, staffId: "user:s1" };
    let failClimate = false;
    const { bus, events } = busWith({
      runners: {
        "climate.set_temperature": async () => failClimate ? { outcome: "failed", message: "HA 离线" } : { outcome: "ok" },
        coin: async () => ({ outcome: "ok" }),
        "key.press": async () => ({ outcome: "ok" }),
        "door.passage_mode": async () => ({ outcome: "ok", result: { passageMode: { enabled: false, isAllDay: false, startMinutes: 540, endMinutes: 1320 } } }),
        "door.manage": async () => ({ outcome: "ok", result: { secretLockToken: "top-secret-value" } }),
      },
    });

    await bus.perform({ device: climateDev, action: "climate.set_temperature", actor: player, payload: { temperature: 23 } });
    failClimate = true;
    await bus.perform({ device: climateDev, action: "climate.set_temperature", actor: player, payload: { temperature: 25 } });
    await bus.perform({ device: ioDevice(), action: "coin", actor: player, payload: { count: 2 } });
    await bus.perform({ device: keyDev, action: "key.press", actor: staff, payload: { keyName: "测试键", key: 112 } });
    await bus.perform({ device: doorDev, action: "door.passage_mode", actor: staff, payload: { enabled: false, isAllDay: false, startMinutes: 540, endMinutes: 1320 } });
    const managed = await bus.perform({
      device: doorDev,
      action: "door.manage",
      actor: staff,
      payload: { command: "lock.rename", label: "修改云端门锁名称" },
      transient: { parameters: { lockAlias: "secret-pin-123456" } },
    });

    const results = events.filter((e) => e.kind === "result");
    expect(results[0]!.payload).toEqual({ temperature: 23, outcome: "ok" });
    expect(results[1]!.payload).toEqual({ temperature: 25, outcome: "failed", message: "HA 离线" });
    expect(results[2]!.payload).toEqual({ count: 2, outcome: "ok" });
    expect(results[3]!.payload).toEqual({ keyName: "测试键", key: 112, outcome: "ok" });
    expect(results[4]!.payload).toMatchObject({ enabled: false, isAllDay: false, startMinutes: 540, endMinutes: 1320, outcome: "ok" });
    expect(results[5]!.payload).toEqual({ command: "lock.rename", label: "修改云端门锁名称", outcome: "ok" });
    expect(managed.result).toEqual({ secretLockToken: "top-secret-value" });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("top-secret-value");
    expect(serialized).not.toContain("secret-pin-123456");
  });
});
