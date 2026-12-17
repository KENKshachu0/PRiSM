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
    // A path is the merchant API's unless it says otherwise.
    const response = await app.fetch(new Request(`https://prism.test${path.startsWith("/api/") ? path : `/api/v1/merchant${path}`}`, {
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
  return { sqlite, db: env.DB, call, told, one, lines, keptSecrets };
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
    expect(lines(one())).toEqual(["修改能力「夹娃娃机 · 刷卡 · HINATA IO」：密钥 *** → ***"]);

    expect(keptSecrets()).toEqual([]);
    expect(JSON.stringify(sqlite.query("SELECT effects_json, payload_json FROM shop_events").all())).not.toMatch(/p@ss-word|ha-secret-token|another/);
  });

  it("revokes and issues a bot's credential in the same event, and removes a bot with all it had", async () => {
    const { call, told, one, lines, keptSecrets, sqlite } = await fixture();
    const created = await call("POST", "/bots", { shopId: "shop", name: "店铺 Bot" });
    const id = created.body.bot.id as string;
    expect(one().effects.map((effect) => [effect.entity, effect.action])).toEqual([
      ["api_token", "created"], ["shop_bot", "created"],
    ]);

    expect((await call("PATCH", `/bots/${id}`, { rotateToken: true })).status).toBe(200);
    const rotated = one();
    expect(rotated.effects.map((effect) => [effect.entity, effect.action])).toEqual([
      ["api_token", "created"], ["api_token", "updated"], ["shop_bot", "updated"],
    ]);
    expect(lines(rotated)).toContain("修改接入密钥「店铺 Bot」：状态 有效 → 已撤销");
    expect(keptSecrets()).toEqual([]);

    expect((await call("DELETE", `/bots/${id}`)).status).toBe(200);
    const removed = told().at(-1)!;
    // The bot is gone, so the event names it and points at nothing.
    expect([removed.name, removed.deviceId, removed.payload.name]).toEqual(["bot.deleted", null, "店铺 Bot"]);
    expect(removed.effects.map((effect) => [effect.entity, effect.action])).toEqual([
      ["shop_bot", "deleted"], ["api_token", "updated"],
    ]);
    expect(sqlite.query("SELECT 1 FROM shop_bots").all()).toEqual([]);
    expect(sqlite.query("SELECT 1 FROM api_tokens WHERE status='active'").all()).toEqual([]);
    // What happened to it stays on the log, without pointing at a machine resource.
    expect(sqlite.query("SELECT COUNT(*) AS n, COUNT(device_id) AS here FROM shop_events WHERE name IN ('bot.created','bot.updated')").get())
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

  it("keeps what the shop gives out and sells, without the codes themselves", async () => {
    const { call, told, one, lines, sqlite } = await fixture();
    const staff = "/api/v1/shops/shop-code/staff";
    const ticket = { name: "游玩券", stackable: true };
    expect((await call("PUT", `${staff}/asset-definitions/ticket/play`, ticket)).status).toBe(200);
    const added = one();
    expect([added.name, added.staffId, added.via, lines(added)])
      .toEqual(["asset_definition.created", "account:owner-user", "merchant", ["新增资产定义「游玩券」"]]);
    expect((await call("PUT", `${staff}/asset-definitions/ticket/play`, ticket)).status).toBe(200);
    expect(told()).toEqual([]);
    expect((await call("PUT", `${staff}/asset-definitions/ticket/play`, { ...ticket, name: "单次券" })).status).toBe(200);
    expect(lines(one())).toEqual(["修改资产定义「单次券」：名称 游玩券 → 单次券"]);

    const made = await call("POST", `${staff}/presents`, {
      name: "开业礼包", grants: [{ assetType: "ticket", assetCode: "play", amount: 2, mergeStrategy: "stack" }],
    });
    expect(made.status).toBe(201);
    const presentId = made.body.present.id as string;
    expect(one().name).toBe("present.created");

    const window = { activeAt: null, expiresAt: null, maxUseCount: 5 };
    expect((await call("POST", `${staff}/redeem-codes`, { presentId, code: "OPENING-2026", ...window })).status).toBe(201);
    expect(lines(one())).toEqual(["新增 1 个「开业礼包」的兑换码"]);
    // A code already in use is refused, and nothing happens.
    expect((await call("POST", `${staff}/redeem-codes`, { presentId, code: "OPENING-2026", ...window })).body.error.code)
      .toBe("REDEEM_CODE_ALREADY_EXISTS");
    expect(told()).toEqual([]);
    const batch = await call("POST", `${staff}/redeem-codes/batch`, { presentId, count: 40, ...window });
    expect(batch.status).toBe(200);
    expect(lines(one())).toEqual(["新增 40 个「开业礼包」的兑换码"]);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM redeem_codes").get()).toEqual({ n: 41 });
    const first = sqlite.query("SELECT id, code FROM redeem_codes WHERE code='OPENING-2026'").get() as { id: string; code: string };
    expect((await call("POST", `${staff}/redeem-codes/${first.id}/revoke`)).status).toBe(200);
    expect(lines(one())).toEqual(["修改兑换码「…2026」：可用次数 5 → 0"]);
    const kept = JSON.stringify(sqlite.query("SELECT effects_json, payload_json FROM shop_events").all());
    for (const { code } of sqlite.query("SELECT code FROM redeem_codes").all() as { code: string }[]) expect(kept).not.toContain(code);

    const store = { offers: [{ presentId, enabled: true, price: 1000, section: "充值", sortOrder: 0 }], paymentQrLinks: ["https://pay.example/shop"] };
    expect((await call("POST", `${staff}/gift-store`, store)).status).toBe(200);
    const stocked = one();
    expect([stocked.name, stocked.staffId, lines(stocked)])
      .toEqual(["gift_store.updated", "account:owner-user", ["新增设置「收款码」", "新增充值商品「开业礼包」"]]);
    expect((await call("POST", `${staff}/gift-store`, store)).status).toBe(200);
    expect(told()).toEqual([]);
    expect((await call("POST", `${staff}/gift-store`, { offers: [{ ...store.offers[0]!, price: 1500 }] })).status).toBe(200);
    expect(lines(one())).toEqual(["修改充值商品「开业礼包」：价格 10 → 15"]);
    expect((await call("POST", `${staff}/gift-store`, { offers: [] })).status).toBe(200);
    expect(lines(one())).toEqual(["删除充值商品「开业礼包」"]);
    expect(sqlite.query("SELECT 1 FROM self_service_gift_offers").all()).toEqual([]);
  });

  it("pins a shop time zone independently of its location until the owner switches back to automatic", async () => {
    const { call, one, told, lines, sqlite } = await fixture();
    const shop = "/api/v1/shops/shop-code";
    const patch = (body: object) => call("PATCH", "/shops/shop", body);
    const tokyo = { latitude: 35.6812, longitude: 139.7671 };
    const auto = { timeZone: "Asia/Tokyo", timeZoneOverride: null };
    expect((await patch({ ...tokyo, timeZone: "UTC" })).body.shop).toMatchObject(auto);
    one();
    const stale = (await call("GET", `${shop}/staff/settings`)).body.settings;

    // Selecting the current zone still changes the mode and must create an event.
    const pinned = { timeZone: "Asia/Tokyo", timeZoneOverride: "Asia/Tokyo" };
    expect((await patch({ timeZoneOverride: pinned.timeZone })).body.shop).toMatchObject(pinned);
    expect(lines(one()).join(" ")).toContain("手动设置时区");
    expect((await patch({ name: "Moved", latitude: 31.2304, longitude: 121.4737 })).body.shop).toMatchObject(pinned);
    one();
    const manual = { timeZone: "America/New_York", timeZoneOverride: "America/New_York" };
    expect((await patch({ timeZoneOverride: manual.timeZone })).body.shop).toMatchObject(manual);
    one();
    expect((await patch({ timeZoneOverride: "Invalid/Zone", ...tokyo })).status).toBe(422);
    expect(told()).toEqual([]);
    expect((await call("PUT", `${shop}/staff/settings`, stale)).status).toBe(200);
    expect((await call("GET", "/shops")).body.shops[0]).toMatchObject({ ...manual, name: "Moved" });
    expect((await call("GET", "/shops/shop")).body.shop).toMatchObject(manual);
    expect((await call("GET", shop)).body.shop.timeZone).toBe(manual.timeZone);
    expect((await patch({ timeZoneOverride: null })).body.shop).toMatchObject({
      timeZone: "Asia/Shanghai", timeZoneOverride: null,
    });
    expect((await patch(tokyo)).body.shop).toMatchObject(auto);
    sqlite.close();
  });

  it("keeps both a manual time zone and a concurrent shop rename", async () => {
    const { call, sqlite, db, one, told } = await fixture();
    const patch = (body: object) => call("PATCH", "/shops/shop", body);
    expect((await patch({ latitude: 31.2304, longitude: 121.4737 })).status).toBe(200);
    one();

    // Pause after the rename reads the old profile but before it commits.
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const batch = db.batch.bind(db);
    db.batch = async statements => {
      db.batch = batch;
      paused.resolve();
      await resume.promise;
      return batch(statements);
    };
    const renaming = patch({ name: "Renamed" });
    await paused.promise;
    const contending = Promise.withResolvers<void>();
    const prepare = db.prepare.bind(db);
    db.prepare = sql => {
      if (sql.includes("INSERT INTO operation_locks")) contending.resolve();
      return prepare(sql);
    };
    const pinning = patch({ timeZoneOverride: "UTC" });
    // Without a lease the pin finishes first, then the stale rename overwrites it.
    await Promise.race([contending.promise, pinning]);
    resume.resolve();
    const [pin, rename] = await Promise.all([pinning, renaming]);
    expect([pin.status, rename.status]).toEqual([200, 200]);
    expect((await call("GET", "/shops/shop")).body.shop).toMatchObject({
      name: "Renamed", timeZone: "UTC", timeZoneOverride: "UTC",
    });
    const profile = sqlite.query<{ value_json: string }, []>(
      "SELECT value_json FROM app_settings WHERE shop_id='shop' AND key='store.profile'",
    ).get();
    expect(JSON.parse(profile!.value_json)).toMatchObject({ name: "Renamed", timeZone: "UTC", manualTimeZone: true });
    expect(told().map(event => event.name)).toEqual(["shop.updated", "shop.updated"]);
    sqlite.close();
  });

  it("keeps the shop's own settings, saying a key changed and never what it is", async () => {
    const { call, told, one, lines, sqlite } = await fixture();
    const shop = "/api/v1/shops/shop-code";
    const names = (event: Told) => event.effects.map((effect) => effect.name);

    const page = { autoRegister: true, identityBindingRequired: false, botContact: "发送 绑定 {code}", privacyModeEnabled: true };
    expect((await call("PUT", `${shop}/settings`, page)).status).toBe(200);
    const first = one();
    expect([first.name, first.staffId, first.via]).toEqual(["settings.updated", "account:owner-user", "merchant"]);
    // The front desk was never on, so saving that it is off changes nothing.
    expect(names(first)).toEqual(["营业设置", "玩家隐私模式"]);
    expect((await call("PUT", `${shop}/settings`, page)).status).toBe(200);
    expect(told()).toEqual([]);
    expect((await call("PUT", `${shop}/settings`, { ...page, autoRegister: false })).status).toBe(200);
    expect(lines(one())).toEqual(["修改营业设置「营业设置」：自动建档 开 → 关"]);

    const details = { name: "新店名", radiusMeters: 120, heroData: `data:image/png;base64,${"A".repeat(2000)}` };
    expect((await call("PATCH", "/api/v1/merchant/shops/shop", details)).status).toBe(200);
    const renamed = one();
    expect([renamed.name, lines(renamed)[0]]).toEqual(["shop.updated", "修改店铺资料「新店名」：名称 Arcade → 新店名、允许距离（米） 80 → 120、封面"]);
    expect(JSON.stringify(renamed.effects)).not.toContain("AAAAAAAA");
    expect((await call("PATCH", "/api/v1/merchant/shops/shop", details)).status).toBe(200);
    expect(told()).toEqual([]);

    const model = { endpoint: "https://ai.example/v1", model: "reader", apiKey: "sk-very-secret" };
    expect((await call("PUT", `${shop}/staff/model`, { model })).status).toBe(200);
    expect(one().name).toBe("model_settings.updated");
    expect((await call("GET", `${shop}/staff/model`)).body.model).toEqual({
      endpoint: "https://ai.example/v1",
      model: "reader",
      apiKey: "",
      maxTokens: 32768,
      contextWindow: 262144,
    });
    // Sent without the key, the stored one is kept: nothing changed.
    expect((await call("PUT", `${shop}/staff/model`, { model: { ...model, apiKey: "" } })).status).toBe(200);
    expect(told()).toEqual([]);
    expect((await call("PUT", `${shop}/staff/model`, { model: { ...model, apiKey: "", maxTokens: 65536, contextWindow: 131072 } })).status).toBe(200);
    expect(lines(one())).toEqual(["修改设置「大模型」：最大输出 Token 32768 → 65536、上下文窗口 262144 → 131072"]);
    expect((await call("GET", `${shop}/staff/model`)).body.model).toMatchObject({
      maxTokens: 65536,
      contextWindow: 131072,
    });
    expect((await call("PUT", `${shop}/staff/model`, { model: { ...model, apiKey: "", maxTokens: 65536, contextWindow: 32768 } })).status).toBe(422);
    expect((await call("PUT", `${shop}/staff/model`, { model: { ...model, apiKey: "sk-another-secret" } })).status).toBe(200);
    expect(lines(one())).toEqual(["修改设置「大模型」：接口密钥 *** → ***"]);
    expect((await call("PUT", `${shop}/staff/model`, { model: null })).status).toBe(200);
    expect(lines(one())).toEqual(["新增设置「付款凭证自动核验」", "删除设置「大模型」"]);

    const staffSettings = (await call("GET", `${shop}/staff/settings`)).body.settings;
    expect((await call("PUT", `${shop}/staff/settings`, {
      ...staffSettings,
      ttLockConnection: { ...staffSettings.ttLockConnection, appAccount: "front", appPwd: "lock-password", clientSecret: "lock-client-secret", accessToken: "lock-access" },
    })).status).toBe(200);
    const locked = one();
    expect([locked.name, locked.staffId]).toEqual(["settings.updated", "account:owner-user"]);
    expect(lines(locked).find((line) => line.includes("通通锁"))).toBeDefined();

    expect((await call("PUT", "/api/v1/merchant/idle-power?shopId=shop", { keepMinutes: 30 })).status).toBe(200);
    const idle = one();
    expect([idle.name, lines(idle)[0]!.includes("闲置自动关机")]).toEqual(["idle.settings.changed", true]);
    expect((await call("PUT", `${shop}/staff/reports/settings`, { stayCapHours: 20 })).status).toBe(200);
    expect(one().name).toBe("report_settings.updated");

    const kept = JSON.stringify(sqlite.query("SELECT effects_json, payload_json FROM shop_events").all());
    expect(kept).not.toMatch(/sk-very-secret|sk-another-secret|lock-password|lock-client-secret|lock-access/);
  });

  it("records nothing for a setting saved as the shop already reads it, before it ever had a row", async () => {
    const { call, told, one, lines, sqlite } = await fixture();
    const staff = "/api/v1/shops/shop-code/staff";
    const settings = (await call("GET", `${staff}/settings`)).body.settings;
    // Only what was changed is said, not every default the page sent back with it.
    expect((await call("PUT", `${staff}/settings`, { ...settings, privacyModeEnabled: true })).status).toBe(200);
    expect(lines(one())).toEqual(["新增设置「玩家隐私模式」"]);
    expect((await call("PUT", "/api/v1/merchant/idle-power?shopId=shop", {})).status).toBe(200);
    expect((await call("PUT", `${staff}/reports/settings`, { stayCapHours: 12 })).status).toBe(200);
    expect((await call("PUT", `${staff}/model/receipt-settings`, { keywords: [] })).status).toBe(200);
    expect(told()).toEqual([]);

    expect((await call("PUT", `${staff}/model`, { model: { endpoint: "https://ai.example/v1", model: "reader", apiKey: "sk-secret" } })).status).toBe(200);
    one();
    // A shop with a model checks receipts without having said so: turning that off is the one change.
    expect((await call("PUT", `${staff}/model/receipt-settings`, { keywords: [], enabled: false })).status).toBe(200);
    expect(lines(one())).toEqual(["新增设置「付款凭证自动核验」"]);
    expect((await call("PUT", `${staff}/model/receipt-settings`, { keywords: ["本店"], enabled: true })).status).toBe(200);
    expect(lines(one())).toEqual(["新增设置「收款方信息」", "修改设置「付款凭证自动核验」：开关 关 → 开"]);
    expect((await call("PUT", `${staff}/model/receipt-settings`, { keywords: ["本店", "老板"], enabled: true })).status).toBe(200);
    expect(lines(one())).toEqual(["修改设置「收款方信息」：收款方关键词"]);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM app_settings WHERE shop_id='shop' AND key IN ('venue.operations','devices.ttlock_connection','devices.idle_power','reports.settings')").get()).toEqual({ n: 0 });
  });

  it("records player.binding_policy edits only when changed from default", async () => {
    const { call, told, one, lines, sqlite } = await fixture();
    const shop = "/api/v1/shops/shop-code";
    const current = (await call("GET", `${shop}/settings`)).body;

    // First save creates the shop_billing_settings row (absent in fixture), without creating player.binding_policy.
    expect((await call("PUT", `${shop}/settings`, {
      ...current,
      requiredBindingProviders: [],
      requiredBindingMode: "any",
    })).status).toBe(200);
    expect(one().effects.map((effect) => effect.name)).toEqual(["营业设置"]);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM app_settings WHERE shop_id='shop' AND key='player.binding_policy'").get()).toEqual({ n: 0 });

    // Saving default empty binding policy again emits no audit effect when no row exists.
    expect((await call("PUT", `${shop}/settings`, {
      ...current,
      requiredBindingProviders: [],
      requiredBindingMode: "any",
    })).status).toBe(200);
    expect(told()).toEqual([]);

    // Setting requiredBindingProviders emits a player.binding_policy config effect.
    expect((await call("PUT", `${shop}/settings`, {
      ...current,
      requiredBindingProviders: ["qqbot", "discord"],
      requiredBindingMode: "all",
    })).status).toBe(200);
    const added = one();
    expect(added.name).toBe("settings.updated");
    expect(lines(added)).toEqual(["新增设置「必绑平台身份规则」"]);

    // Saving identical policy emits nothing.
    expect((await call("PUT", `${shop}/settings`, {
      ...current,
      requiredBindingProviders: ["qqbot", "discord"],
      requiredBindingMode: "all",
    })).status).toBe(200);
    expect(told()).toEqual([]);

    // Updating mode emits a field diff under the setting name.
    expect((await call("PUT", `${shop}/settings`, {
      ...current,
      requiredBindingProviders: ["qqbot", "discord"],
      requiredBindingMode: "any",
    })).status).toBe(200);
    expect(lines(one())).toEqual(["修改设置「必绑平台身份规则」：满足方式 all → any"]);
  });

  it("keeps identity groups, and turning billing on as the one thing it is", async () => {
    const { call, told, one, lines, sqlite } = await fixture();
    const shop = "/api/v1/shops/shop-code";
    const setup = {
      operationId: "7d9b8a52-2b6f-4a0e-9d43-1f1f4b7a2c10", paidName: "猫粮", freeName: "小鱼干",
      hourlyPrice: 30, graceMinutes: 5, dailyCap: 180, cashierEnabled: true,
    };
    expect((await call("POST", `${shop}/billing/setup`, setup)).status).toBe(200);
    const enabled = one();
    expect([enabled.name, enabled.staffId]).toEqual(["billing.enabled", "account:owner-user"]);
    expect(enabled.effects.map((effect) => [effect.entity, effect.action])).toEqual([
      ["asset_definition", "created"], ["asset_definition", "created"], ["pricing_plan", "created"], ["billing_settings", "created"],
      ["resource", "created"], ["shop_setting", "created"], ["resource_group", "created"],
    ]);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM pricing_releases WHERE shop_id='shop'").get()).toEqual({ n: 1 });
    expect(sqlite.query("SELECT default_pricing_config_id IS NOT NULL AS billed FROM resource_groups WHERE id='default'").get()).toEqual({ billed: 1 });
    // Asked again, as after a lost answer: the same answer, and nothing more happens.
    expect((await call("POST", `${shop}/billing/setup`, setup)).status).toBe(200);
    sqlite.run("DELETE FROM player_operations");
    expect((await call("POST", `${shop}/billing/setup`, setup)).status).toBe(200);
    expect((await call("POST", `${shop}/billing/setup`, { ...setup, hourlyPrice: 40 })).body.error.code).toBe("OPERATION_CONFLICT");
    expect(told()).toEqual([]);

    const group = { name: "会员", assets: [{ type: "currency", code: "paid" }] };
    expect((await call("PUT", `${shop}/staff/identity-groups/member`, group)).status).toBe(200);
    expect(lines(one())).toEqual(["新增身份组「会员」"]);
    expect((await call("PUT", `${shop}/staff/identity-groups/member`, group)).status).toBe(200);
    expect(told()).toEqual([]);
    expect((await call("DELETE", `${shop}/staff/identity-groups/member`)).status).toBe(200);
    expect(lines(one())).toEqual(["删除身份组「会员」"]);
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
    expect(lines(one())).toEqual(["修改硬件节点「吧台控制器」：接入凭据 *** → ***"]);
    expect(keptSecrets()).toEqual([]);
    expect((await call("DELETE", `/nodes/${nodeId}?shopId=shop`)).status).toBe(200);
    expect(lines(one())).toEqual(["删除硬件节点「吧台控制器」"]);
    expect(sqlite.query("SELECT 1 FROM shop_nodes").all()).toEqual([]);
  });

  it("keeps who joined, changed or left the shop, and what they may do with its billing", async () => {
    const { call, told, one, lines, sqlite } = await fixture();
    sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('lin-user','user',?,?)", [NOW, NOW]);
    sqlite.run("INSERT INTO auth_identities(id,user_id,provider,provider_subject,username,display_name) VALUES ('i-lin','lin-user','munet','lin','lin','小林')");
    const staff = "/api/v1/shops/shop-code";
    const members = () => sqlite.query("SELECT user_id, role FROM shop_members ORDER BY user_id").all();

    expect((await call("POST", "/shop-members", { shopId: "shop", user: "lin", role: "staff" })).status).toBe(200);
    const added = one();
    expect([added.name, added.staffId, added.via, lines(added)]).toEqual(["member.added", "account:owner-user", "merchant", ["新增成员「小林」"]]);
    expect(added.effects[0]!.changes).toContainEqual({ field: "user_id", to: "lin-user" });
    // Saving what is already so is nothing.
    expect((await call("POST", "/shop-members", { shopId: "shop", user: "lin", role: "staff" })).status).toBe(200);
    expect(told()).toEqual([]);

    expect((await call("PUT", `${staff}/billing-members/lin-user`, { role: "viewer" })).status).toBe(200);
    const granted = one();
    expect(granted.name).toBe("member.billing_access_changed");
    expect(lines(granted)).toContain("「小林」的账务权限 无 → 账务查看");
    expect((await call("PUT", `${staff}/billing-members/lin-user`, { role: "viewer" })).status).toBe(200);
    expect(told()).toEqual([]);
    expect((await call("PUT", `${staff}/billing-members/lin-user`, { role: "none" })).status).toBe(200);
    expect(lines(one())).toContain("「小林」的账务权限 账务查看 → 无");
    expect(sqlite.query("SELECT role, status FROM staff_users WHERE id='account:lin-user'").get()).toEqual({ role: "viewer", status: "disabled" });

    // The shop's only owner can neither step down nor leave: the whole commit fails.
    const before = members();
    for (const refused of [
      await call("POST", "/shop-members", { shopId: "shop", user: "owner-user", role: "staff" }),
      await call("DELETE", "/shop-members/m1"),
    ]) expect([refused.status, refused.body.error.code]).toEqual([409, "LAST_OWNER_REQUIRED"]);
    expect(told()).toEqual([]);
    expect(members()).toEqual(before);

    expect((await call("POST", "/shop-members", { shopId: "shop", user: "lin", role: "owner" })).status).toBe(200);
    expect(lines(one())).toEqual(["修改成员「小林」：身份 店员 → 负责人"]);
    const lin = sqlite.query("SELECT id FROM shop_members WHERE user_id='lin-user'").get() as { id: string };
    expect((await call("DELETE", `/shop-members/${lin.id}`)).status).toBe(200);
    const removed = one();
    expect([removed.name, lines(removed)]).toEqual(["member.removed", ["删除成员「小林」"]]);
    expect(members()).toEqual([{ user_id: "owner-user", role: "owner" }]);

    // Billing access leaves with the member, in the same commit, and does not come back with them.
    const join = () => call("POST", "/shop-members", { shopId: "shop", user: "lin", role: "staff" });
    const linStaff = () => sqlite.query("SELECT display_name, status FROM staff_users WHERE id='account:lin-user'").get();
    const memberId = () => (sqlite.query("SELECT id FROM shop_members WHERE user_id='lin-user'").get() as { id: string }).id;
    await join();
    one();
    await call("PUT", `${staff}/billing-members/lin-user`, { role: "manager" });
    expect(lines(one())).toContain("「小林」的账务权限 无 → 账务管理");
    // Named for the person, which is what the history calls whoever acts under this record.
    expect(linStaff()).toEqual({ display_name: "小林", status: "active" });
    expect((await call("DELETE", `/shop-members/${memberId()}`)).status).toBe(200);
    expect(lines(one())).toEqual(["删除成员「小林」", "「小林」的账务权限 账务管理 → 无"]);
    expect(linStaff()).toEqual({ display_name: "小林", status: "disabled" });
    await join();
    expect(lines(one())).toEqual(["新增成员「小林」"]);
    expect(linStaff()).toEqual({ display_name: "小林", status: "disabled" });

    // Access left behind by an earlier removal is taken back as its holder is added again.
    sqlite.run("DELETE FROM shop_members WHERE user_id='lin-user'");
    sqlite.run("UPDATE staff_users SET status='active', role='manager' WHERE id='account:lin-user'");
    await join();
    expect(lines(one())).toEqual(["新增成员「小林」", "「小林」的账务权限 账务管理 → 无"]);
  });
});
