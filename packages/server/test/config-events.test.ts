import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describeEventEffects, type EventEffectRecord } from "@prism/core";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { clearShopDependenciesCache } from "../src/middleware/tenant.js";
import { sha256 } from "../src/crypto.js";
import type { Env } from "../src/bindings.js";

const NOW = new Date().toISOString();
const OWNER = "owner-token";

type Told = { name: string; deviceId: string | null; staffId: string | null; via: string | null; payload: Record<string, unknown>; effects: Array<Extract<EventEffectRecord, { kind: "config" }>> };

async function fixture() {
  const sqlite = new Database(":memory:");
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);
  sqlite.run("PRAGMA foreign_keys=ON");
  sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('owner-user','user',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ('auth','owner-user',?,?)",
    [await sha256(OWNER), new Date(Date.now() + 86_400_000).toISOString()]);
  sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Arcade',0,0,80,'owner-user')");
  sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role) VALUES ('m1','shop','owner-user','owner')");

  const env = { DB: createD1DatabaseFromSqlite(sqlite), SESSION_SECRET: "session-secret", URL_ENCRYPTION_KEY: "unit-test-key" } as unknown as Env;
  const app = createApp();
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await app.fetch(new Request(`https://prism.test/api/v1/merchant${path}`, {
      method,
      headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    const json = await response.json() as any;
    return { status: response.status, body: json?.data ?? json };
  };
  let seen = 0;
  /** The events written since the last look, in the order they were written. */
  const told = (): Told[] => {
    const rows = sqlite.query<{ rowid: number; name: string; device_id: string | null; staff_id: string | null; via: string | null; payload_json: string; effects_json: string | null }, [number]>(
      "SELECT rowid, name, device_id, staff_id, via, payload_json, effects_json FROM shop_events WHERE rowid > ? ORDER BY rowid").all(seen);
    if (rows.length) seen = rows.at(-1)!.rowid;
    return rows.map((row) => ({
      name: row.name, deviceId: row.device_id, staffId: row.staff_id, via: row.via,
      payload: JSON.parse(row.payload_json), effects: JSON.parse(row.effects_json ?? "[]"),
    }));
  };
  const one = () => {
    const events = told();
    expect(events).toHaveLength(1);
    return events[0]!;
  };
  const lines = (event: Told) => describeEventEffects(event.effects).map((effect) => effect.text);
  const column = (sql: string) => sqlite.query<{ v: string }, []>(sql).all().map((row) => row.v);
  /** Nothing an event keeps may hold a credential, however it is stored. */
  const keptSecrets = () => {
    const events = column("SELECT COALESCE(effects_json,'') || payload_json AS v FROM shop_events").join("\n");
    const secrets = [
      ...column("SELECT token_hash AS v FROM api_tokens"),
      ...column("SELECT credential_hash AS v FROM shop_nodes WHERE credential_hash IS NOT NULL"),
      ...column("SELECT channel AS v FROM shop_nodes"),
      ...column("SELECT value AS v FROM device_capabilities, json_each(device_capabilities.secret_json)"),
      ...column("SELECT json_extract(value_json,'$.token') AS v FROM app_settings WHERE key LIKE 'devices.ha_connection:%'"),
    ];
    return secrets.filter((secret) => secret && events.includes(secret));
  };
  return { sqlite, call, told, one, lines, keptSecrets };
}

describe("editing a shop's setup is an event", () => {
  beforeEach(() => clearShopDependenciesCache());
  afterEach(() => clearShopDependenciesCache());

  it("keeps one event per save of a resource, saying who and what differs, and none when nothing does", async () => {
    const { call, told, one, lines, keptSecrets, sqlite } = await fixture();
    const input = {
      shopId: "shop", name: "1 号机", hinataUrl: "https://relay.example/ab", hinataPassword: "p@ss-word",
      homeAssistant: { url: "https://ha.example", entityId: "switch.cab", token: "ha-secret-token" },
      shop: null,
    };
    const created = await call("POST", "/machines", input);
    expect(created.status).toBe(201);
    const id = created.body.machine.id as string;
    const added = one();
    expect([added.name, added.deviceId, added.staffId, added.via]).toEqual(["resource.created", id, "account:owner-user", "merchant"]);
    expect(added.effects.map((effect) => [effect.entity, effect.action])).toEqual([
      ["resource", "created"], ["ha_connection", "created"], ["capability", "created"], ["capability", "created"],
    ]);
    expect(lines(added)).toContain("新增资源「1 号机」");

    // The same again, secrets and all, changes nothing: nothing happened.
    expect((await call("PATCH", `/machines/${id}`, input)).status).toBe(200);
    expect(told()).toEqual([]);

    expect((await call("PATCH", `/machines/${id}`, { name: "夹娃娃机", enabled: false })).status).toBe(200);
    const renamed = one();
    expect(renamed.name).toBe("resource.updated");
    expect(lines(renamed)).toEqual(["修改资源「夹娃娃机」：名称 1 号机 → 夹娃娃机、启用 开 → 关"]);

    expect((await call("PATCH", `/machines/${id}`, { hinataPassword: "another" })).status).toBe(200);
    expect(lines(one())).toEqual(["修改能力「夹娃娃机 · 刷卡 · HINATA IO」：密钥改过"]);

    expect(keptSecrets()).toEqual([]);
    expect(JSON.stringify(sqlite.query("SELECT effects_json, payload_json FROM shop_events").all())).not.toMatch(/p@ss-word|ha-secret-token|another/);
  });

  it("revokes and issues a bot's credential in the same event, and removes a resource with all it had", async () => {
    const { call, told, one, lines, keptSecrets, sqlite } = await fixture();
    const created = await call("POST", "/machines", { shopId: "shop", name: "店铺 Bot", bot: {} });
    const id = created.body.machine.id as string;
    expect(one().effects.map((effect) => [effect.entity, effect.action])).toEqual([
      ["resource", "created"], ["capability", "created"], ["api_token", "created"],
    ]);

    expect((await call("PATCH", `/machines/${id}`, { rotateBotToken: true })).status).toBe(200);
    const rotated = one();
    expect(rotated.effects.map((effect) => [effect.entity, effect.action])).toEqual([
      ["capability", "updated"], ["api_token", "updated"], ["api_token", "created"],
    ]);
    expect(lines(rotated)).toContain("修改接入密钥「店铺 Bot」：状态 active → revoked");
    expect(keptSecrets()).toEqual([]);

    expect((await call("DELETE", `/machines/${id}`)).status).toBe(200);
    const removed = told().at(-1)!;
    // The resource is gone, so the event names it and points at nothing.
    expect([removed.name, removed.deviceId, removed.payload.name]).toEqual(["resource.deleted", null, "店铺 Bot"]);
    expect(removed.effects.map((effect) => [effect.entity, effect.action])).toEqual([
      ["api_token", "updated"], ["capability", "deleted"], ["resource", "deleted"],
    ]);
    expect(sqlite.query("SELECT 1 FROM machines").all()).toEqual([]);
    expect(sqlite.query("SELECT 1 FROM api_tokens WHERE status='active'").all()).toEqual([]);
    // What happened to it stays on the log, saying where.
    expect(sqlite.query("SELECT COUNT(*) AS n, COUNT(device_id) AS here FROM shop_events WHERE name IN ('resource.created','resource.updated')").get())
      .toEqual({ n: 2, here: 0 });
  });

  it("lists a setup edit with the shop's records, not with what its devices did", async () => {
    const { call } = await fixture();
    await call("POST", "/resource-groups", { shopId: "shop", name: "街机区" });
    const listed = async (category: string) => ((await call("GET", `/events?shopId=shop&category=${category}`)).body.events as Array<{
      name: string; display: { title: string }; staff: { name: string | null } | null; effects?: Array<{ text: string }>;
    }>);
    const [event] = await listed("shop");
    expect([event!.name, event!.display.title, event!.effects?.map((effect) => effect.text)])
      .toEqual(["resource_group.created", "添加资源组", ["新增资源组「街机区」"]]);
    expect(event!.staff).not.toBeNull();
    expect(await listed("device")).toEqual([]);
  });

  it("keeps groups and hardware nodes the same way", async () => {
    const { call, told, one, lines, keptSecrets, sqlite } = await fixture();
    const group = await call("POST", "/resource-groups", { shopId: "shop", name: "街机区" });
    expect(group.status).toBe(201);
    const added = one();
    expect([added.name, added.staffId]).toEqual(["resource_group.created", "account:owner-user"]);
    const groupId = group.body.resourceGroup.id as string;
    expect((await call("PATCH", `/resource-groups/${groupId}`, { shopId: "shop", name: "街机区" })).status).toBe(200);
    expect(told()).toEqual([]);
    // A shop without its default group's row gets one with the first edit of it.
    expect((await call("PATCH", "/resource-groups/default", { shopId: "shop", name: "大厅" })).status).toBe(200);
    expect(lines(one())).toEqual(["新增资源组「大厅」"]);
    expect((await call("DELETE", `/resource-groups/${groupId}?shopId=shop`)).status).toBe(200);
    expect(lines(one())).toEqual(["删除资源组「街机区」"]);

    const node = await call("POST", "/nodes", { shopId: "shop", kind: "iot", name: "吧台控制器" });
    expect(node.status).toBe(201);
    expect(one().name).toBe("node.created");
    const nodeId = node.body.node.id as string;
    expect((await call("PATCH", `/nodes/${nodeId}`, { shopId: "shop", rotateToken: true })).status).toBe(200);
    expect(lines(one())).toEqual(["修改硬件节点「吧台控制器」：接入凭据改过"]);
    expect(keptSecrets()).toEqual([]);
    expect((await call("DELETE", `/nodes/${nodeId}?shopId=shop`)).status).toBe(200);
    expect(lines(one())).toEqual(["删除硬件节点「吧台控制器」"]);
    expect(sqlite.query("SELECT 1 FROM shop_nodes").all()).toEqual([]);
  });
});
