import { seedPlayer, seedAssetDefinition, seedPresent, seedRedeemCode } from "@prism/storage-sql/testing";
import { fromOrigin } from "../src/events/event-origin.js";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createD1Repositories } from "@prism/adapter-d1";
import { createApp } from "../src/app.js";
import type { Env } from "../src/bindings.js";
import { sha256 } from "../src/crypto.js";
import { withOrigin } from "../src/events/shop-facts.js";
import { getOrCreateShopDependencies, readTenantShop } from "../src/middleware/tenant.js";
import { listShopOperationEvents } from "../src/events/operation-history.js";
import { exchangeShopProduct } from "../src/resources/shop-exchange.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";

/** The bindings these need of a Worker's: its database. */
const envOf = (DB: unknown) => ({ DB }) as unknown as Env;

const NOW = "2026-11-20T06:00:00.000Z";

async function fixture() {
  const sqlite = new Database(":memory:");
  const dir = resolve(import.meta.dir, "../../../migrations");
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(dir, file), "utf8"))) sqlite.run(sql);
  sqlite.run("PRAGMA foreign_keys=OFF");
  const db = createD1DatabaseFromSqlite(sqlite);
  /** What the shop's bots were told. */
  const announced: Array<Record<string, any>> = [];
  const hub = new Proxy({}, { get: (_target, name) => name === "then" ? undefined
    : async (event: Record<string, any>) => { if (name === "shopEvent") announced.push(event); } });
  const env = { DB: db, SESSION_SECRET: "test-session-secret", URL_ENCRYPTION_KEY: "test-encryption-key", APP_ORIGIN: "https://prism.test",
    SHOP_HUB: { getByName: () => hub } } as unknown as Env;
  sqlite.run("INSERT INTO users(id, role, created_at, updated_at) VALUES ('owner','user',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO auth_sessions(id, user_id, token_hash, expires_at, created_at) VALUES ('as1','owner',?,?,?)",
    [await sha256("token"), new Date(Date.now() + 3600_000).toISOString(), NOW]);
  sqlite.run("INSERT INTO shops(id, public_id, name, latitude, longitude, radius_meters, created_by, created_at, updated_at) VALUES ('shop','shop-pub','店',0,0,80,'owner',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO shop_members(id, shop_id, user_id, role, created_at) VALUES ('m1','shop','owner','owner',?)", [NOW]);
  const repos = createD1Repositories({ db, shopId: "shop", now: () => new Date(), id: () => crypto.randomUUID() });
  for (const [type, code, name] of [["currency", "free", "余额"], ["currency", "paid", "充值余额"], ["item", "ticket", "兑换券"]] as const)
    await seedAssetDefinition(repos, { type, code, name, stackable: true, status: "active", metadata: {} });
  await seedPresent(repos, { id: "gift", name: "开业礼包", oncePerPlayer: false, status: "active",
    grants: [{ assetType: "item", assetCode: "ticket", amount: 3, mergeStrategy: "stack", activeAt: null, expiresAt: null }] });
  await seedRedeemCode(repos, { id: "code", code: "OPEN-1", presentId: "gift", activeAt: null, expiresAt: null, maxUseCount: 1 });
  for (const id of ["p1", "p2"]) await seedPlayer(repos, { id, displayName: id, status: "active", createdAt: new Date(NOW) });
  const shop = (await readTenantShop(db, "shop-pub"))!;
  const deps = withOrigin(getOrCreateShopDependencies(db, shop, env.URL_ENCRYPTION_KEY, env), { db, env, shopId: "shop" },
    { via: { channel: "page", resourceId: null } });
  // What the test put there to start with is not what it looks for.
  const events = async () => (await repos.deviceEvents.listShopEvents!({ limit: 50 })).filter((event) => event.name !== "test.seeded");
  return { sqlite, db, env, repos, deps, events, announced };
}

test("a redeemed code, what it gave and the record that uses it up are one commit, told without anyone publishing it", async () => {
  const { sqlite, repos, deps, events, announced } = await fixture();
  // The record that counts the code as used cannot be written: nothing may have been given.
  sqlite.run("CREATE TRIGGER no_record BEFORE INSERT ON present_claims BEGIN SELECT RAISE(ABORT, 'record failed'); END");
  await expect(deps.playerRedeemCommands.redeemCode({ playerId: "p1", code: "OPEN-1" })).rejects.toThrow("record failed");
  expect(await repos.assets.listAssetHoldings("p1")).toEqual([]);
  expect(await events()).toEqual([]);
  expect(announced).toEqual([]);

  sqlite.run("DROP TRIGGER no_record");
  // From where its way in says it stands, as a request on the player's page does.
  await fromOrigin({ via: { channel: "page", resourceId: null } }, () => deps.playerRedeemCommands.redeemCode({ playerId: "p1", code: "OPEN-1" }));
  expect((await events()).map(({ name, playerId, via, payload, effects }) => ({ name, playerId, via: via?.channel, payload, effects }))).toEqual([{
    name: "gift.redeemed", playerId: "p1", via: "page",
    payload: { presentId: "gift", presentName: "开业礼包", codeId: "code", code: "OPEN-1", granted: [{ name: "兑换券", quantity: 3 }] },
    effects: [
      { kind: "asset", assetType: "item", assetCode: "ticket", delta: 3, reason: "gift.redeem" },
      { kind: "claim", presentId: "gift", codeId: "code" },
    ],
  }]);
  expect(announced.map((event) => event.key)).toEqual(["gift.redeemed"]);
  expect(announced[0]!.values).toMatchObject({
    item: "开业礼包",
    code: "OPEN-1",
    granted: "兑换券 ×3",
    effects: "兑换券 +3；领取 开业礼包（兑换码）",
  });
  // A single-use code is spent.
  await expect(deps.playerRedeemCommands.redeemCode({ playerId: "p2", code: "OPEN-1" })).rejects.toMatchObject({ code: "REDEEM_CODE_MAX_USE_REACHED" });
});

test("a player's asset history reads why off the events, which outlive the resource they happened at", async () => {
  const { sqlite, db, env, deps, events } = await fixture();
  sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,hinata_url_encrypted,enabled) VALUES ('shop','kiosk','kiosk-pub','前台小卖铺','',1)");
  await deps.playerRedeemCommands.redeemCode({ playerId: "p1", code: "OPEN-1" });
  await exchangeShopProduct(envOf(db), "shop", "p1", "op-1", "kiosk",
    { id: "water", name: "矿泉水", costs: [{ assetType: "item", assetCode: "ticket", quantity: 1 }], delivery: { kind: "physical", instructions: "自取" } });
  await deps.staffAssetCommands.adjustWallet({ staffId: "st1", playerId: "p1", amount: 5, reason: "机台吞币补偿" });

  const history = async () => (await deps.staffQueries.getPlayerAssets!("p1")).ledgerEntries
    .map(({ assetName, delta, event }) => ({ assetName, delta, event: event.name, summary: event.summary, note: event.note }));
  const expected = [
    { assetName: "余额", delta: expect.any(Number), event: "wallet.adjusted", summary: null, note: "机台吞币补偿" },
    { assetName: "兑换券", delta: -1, event: "kiosk.exchanged", summary: "矿泉水", note: null },
    { assetName: "兑换券", delta: 3, event: "gift.redeemed", summary: "开业礼包", note: null },
  ];
  expect(await history()).toEqual(expect.arrayContaining(expected));
  expect(await history()).toHaveLength(3);

  const deleted = await createApp().fetch(new Request("https://prism.test/api/v1/merchant/machines/kiosk", {
    method: "DELETE", headers: { cookie: "arcadelink_session=token", origin: "https://prism.test" },
  }), env);
  expect(deleted.status).toBe(200);
  expect((await events()).find((event) => event.name === "kiosk.exchanged"))
    .toMatchObject({ deviceId: null, payload: { resourceName: "前台小卖铺", summary: "矿泉水" } });
  expect(await history()).toHaveLength(3);

  // History carried over from the old tables explains holdings, and is left out of the operation records.
  sqlite.run("INSERT INTO shop_events(shop_id,id,capability,kind,name,origin,player_id,payload_json,occurred_at) VALUES ('shop','old','shop','signal','assets.recorded','platform','p1','{}',?)", [NOW]);
  expect((await listShopOperationEvents(db, "shop", {})).events.map((event) => event.name)).not.toContain("assets.recorded");
});

test("orders are the events a player got something in; staff void them without taking anything back", async () => {
  const { sqlite, db, env, repos, deps } = await fixture();
  sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,hinata_url_encrypted,enabled) VALUES ('shop','kiosk','kiosk-pub','前台小卖铺','',1)");
  await deps.playerRedeemCommands.redeemCode({ playerId: "p1", code: "OPEN-1" });
  await exchangeShopProduct(envOf(db), "shop", "p1", "op-1", "kiosk",
    { id: "water", name: "矿泉水", costs: [{ assetType: "item", assetCode: "ticket", quantity: 1 }], delivery: { kind: "physical", instructions: "自取" } });
  // A change to a balance by hand is no order.
  await deps.staffAssetCommands.adjustWallet({ staffId: "st1", playerId: "p1", amount: 5, reason: "补偿" });

  const app = createApp();
  const call = async (path: string, body?: unknown, token = "token") => {
    const answered = await app.fetch(new Request(`https://prism.test/api/v1/shops/shop-pub/staff/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { cookie: `arcadelink_session=${token}`, origin: "https://prism.test", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    return { status: answered.status, data: ((await answered.json()) as { data: any }).data };
  };
  const orders = async (query = "") => ((await call(`orders${query}`)).data.orders as Array<{ id: string; type: string; voided: any; payload: any }>);

  const all = await orders();
  expect(all.map((order) => order.type).sort()).toEqual(["kiosk", "redeem"]);
  expect(all.find((order) => order.type === "kiosk")!.payload).toMatchObject({ summary: "矿泉水", costSummary: "1 兑换券", resourceName: "前台小卖铺" });
  expect((await orders("?type=redeem")).map((order) => order.type)).toEqual(["redeem"]);
  const kiosk = all.find((order) => order.type === "kiosk")!;
  const holdings = await repos.assets.listAssetHoldings("p1");

  expect((await call(`orders/${encodeURIComponent(kiosk.id)}/void`, { reason: "没有取货" })).status).toBe(200);
  expect((await call(`orders/${encodeURIComponent(kiosk.id)}/void`, {})).status).toBe(409);
  expect(await orders("?status=voided")).toEqual([expect.objectContaining({ id: kiosk.id, voided: expect.objectContaining({ reason: "没有取货" }) })]);
  expect((await orders("?status=valid")).map((order) => order.type)).toEqual(["redeem"]);
  // Only marked: nothing is given back or taken, and the order's own event is as it was.
  expect(await repos.assets.listAssetHoldings("p1")).toEqual(holdings);
  expect((await orders()).find((order) => order.id === kiosk.id)!.payload).toEqual(kiosk.payload);

  await new Promise((done) => setTimeout(done, 5));
  expect((await call(`orders/${encodeURIComponent(kiosk.id)}/restore`, {})).status).toBe(200);
  expect(await orders("?status=voided")).toEqual([]);
  expect(await orders("?status=valid")).toHaveLength(2);
  expect((await orders()).every((order) => order.voided === null)).toBe(true);

  const [adjustment] = await repos.deviceEvents.listShopEvents!({ names: ["wallet.adjusted"], limit: 1 });
  expect((await call(`orders/${encodeURIComponent(adjustment!.id)}/void`, {})).status).toBe(404);

  // Someone who may only look reads the orders and voids none.
  sqlite.run("INSERT INTO users(id, role, created_at, updated_at) VALUES ('viewer','user',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO auth_sessions(id, user_id, token_hash, expires_at, created_at) VALUES ('as2','viewer',?,?,?)",
    [await sha256("viewer-token"), new Date(Date.now() + 3600_000).toISOString(), NOW]);
  sqlite.run("INSERT INTO staff_users(shop_id,id,username,display_name,password_hash,password_salt,role,status,created_at,updated_at) VALUES ('shop','s-view','viewer','只读','h','s','viewer','active',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO shop_staff_accounts(shop_id,user_id,staff_id) VALUES ('shop','viewer','s-view')");
  sqlite.run("INSERT INTO shop_members(id, shop_id, user_id, role, permissions_json, created_at) VALUES ('m2','shop','viewer','staff','[\"orders.read\"]',?)", [NOW]);
  expect((await call("orders", undefined, "viewer-token")).status).toBe(200);
  expect((await call(`orders/${encodeURIComponent(kiosk.id)}/void`, {}, "viewer-token")).status).toBe(403);
});

test("commits player status, options, and identity changes atomically as shop_events effects", async () => {
  const { sqlite, repos } = await fixture();
  const events = repos.events;
  await events.commit({
    id: "ev-status",
    name: "player.changed",
    playerId: "p1",
    staffId: "s1",
    occurredAt: new Date("2026-10-01T00:05:00.000Z"),
    payload: { status: "disabled", reportExcluded: true, privacyMode: true },
  }, [{ kind: "player_update", status: "disabled", reportExcluded: true, privacyMode: true }]);

  const updated = sqlite.query("SELECT status, report_excluded, privacy_mode FROM players WHERE shop_id='shop' AND id='p1'")
    .get() as { status: string; report_excluded: number; privacy_mode: number };
  expect(updated).toEqual({ status: "disabled", report_excluded: 1, privacy_mode: 1 });

  await events.commit({
    id: "ev-bind",
    name: "player.changed",
    playerId: "p1",
    staffId: "s1",
    occurredAt: new Date("2026-10-01T00:06:00.000Z"),
    payload: { provider: "qq", subject: "123456" },
  }, [{ kind: "player_identity", action: "bind", provider: "qq", subject: "123456" }]);
  expect(await repos.playerIdentities.findPlayerByIdentity("qq", "123456")).toMatchObject({ id: "p1" });

  await events.commit({
    id: "ev-unbind",
    name: "player.changed",
    playerId: "p1",
    staffId: "s1",
    occurredAt: new Date("2026-10-01T00:07:00.000Z"),
    payload: { provider: "qq", subject: "123456" },
  }, [{ kind: "player_identity", action: "unbind", provider: "qq", subject: "123456" }]);
  expect(await repos.playerIdentities.findPlayerByIdentity("qq", "123456")).toBeNull();

  const recorded = sqlite.query("SELECT id, effects_json FROM shop_events WHERE id IN ('ev-status','ev-bind','ev-unbind') ORDER BY occurred_at")
    .all() as Array<{ id: string; effects_json: string }>;
  expect(recorded.map((r) => [r.id, JSON.parse(r.effects_json)])).toEqual([
    ["ev-status", [{ kind: "player_update", status: "disabled", reportExcluded: true, privacyMode: true }]],
    ["ev-bind", [{ kind: "player_identity", action: "bind", provider: "qq", subject: "123456" }]],
    ["ev-unbind", [{ kind: "player_identity", action: "unbind", provider: "qq", subject: "123456" }]],
  ]);
  sqlite.close();
});

test("listShopOperationEvents returns self-declared effect descriptions with resolved names and supports onlyEffects filter", async () => {
  const { sqlite, db, deps } = await fixture();
  sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,hinata_url_encrypted,enabled) VALUES ('shop','m1','m1-pub','舞萌 1 号','',1)");
  // Event with effects (redeem code grants asset + claim)
  await deps.playerRedeemCommands.redeemCode({ playerId: "p1", code: "OPEN-1" });
  // Event without effects (machine.login)
  sqlite.run(
    "INSERT INTO shop_events(shop_id,id,device_id,capability,kind,name,origin,player_id,payload_json,occurred_at) VALUES ('shop','ev-login','m1','aime','signal','machine.login','device','p1',?,?)",
    [JSON.stringify({ result: "ok" }), "2026-11-20T06:01:00.000Z"],
  );

  const all = await listShopOperationEvents(db, "shop", {});
  expect(all.events.map((e) => e.name)).toContain("machine.login");
  expect(all.events.map((e) => e.name)).toContain("gift.redeemed");

  const redeemEvent = all.events.find((e) => e.name === "gift.redeemed")!;
  expect(redeemEvent.display).toEqual({
    title: "兑换码兑换",
    details: ["发放：兑换券 ×3", "开业礼包"],
  });
  expect(redeemEvent.effects).toEqual([
    {
      kind: "asset",
      label: "资产变动",
      template: "{asset} {delta}",
      params: { asset: "兑换券", delta: "+3", assetType: "item", assetCode: "ticket", reason: "gift.redeem" },
      text: "兑换券 +3",
    },
    {
      kind: "claim",
      label: "领取礼物",
      template: "领取 {present}（兑换码）",
      params: { present: "开业礼包", codeId: "code" },
      text: "领取 开业礼包（兑换码）",
    },
  ]);

  const onlyEffects = await listShopOperationEvents(db, "shop", { onlyEffects: "1" });
  expect(onlyEffects.events.map((e) => e.name).filter((name) => name !== "test.seeded")).toEqual(["gift.redeemed"]);
  sqlite.close();
});

test("player_delete removes empty profile and related child rows under foreign_keys=ON and keeps audit history", async () => {
  const { sqlite, db, deps } = await fixture();
  sqlite.run("PRAGMA foreign_keys = ON");
  sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,hinata_url_encrypted,enabled) VALUES ('shop','m1','m1-pub','舞萌 1 号','',1)");
  await deps.staffPlayerCommands.bindPlayerIdentity({ playerId: "p2", provider: "qqbot", subject: "QQ_DEL_TEST" });
  sqlite.run("INSERT INTO cashier_profiles(shop_id,player_id,card_kind,card_uid,created_at) VALUES ('shop','p2','felica','CARD_UID_1',?)", [NOW]);
  sqlite.run("INSERT INTO player_cards(shop_id,id,player_id,card_hash,card_encrypted,card_type,source,created_at,last_used_at) VALUES ('shop','pc-1','p2','h1','e1','aime','scan',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO resource_occupancies(shop_id,id,resource_id,player_id,source,started_at,last_seen_at,ended_at,end_reason) VALUES ('shop','occ-ended','m1','p2','scan',?,?,?,'left')", [NOW, NOW, NOW]);
  sqlite.run("INSERT INTO payment_proof_uploads(shop_id,player_id,key,part,data,created_at) VALUES ('shop','p2','proof-1',0,'data',?)", [NOW]);

  const result = await deps.staffPlayerCommands.deletePlayer({ staffId: "s1", playerId: "p2" });
  expect(result).toEqual({
    playerId: "p2",
    displayName: "p2",
    deletedIdentities: [{ provider: "qqbot", subject: "QQ_DEL_TEST" }],
    clearedHoldings: 0,
  });

  expect(sqlite.query("SELECT COUNT(*) AS n FROM players WHERE id='p2'").get()).toEqual({ n: 0 });
  expect(sqlite.query("SELECT COUNT(*) AS n FROM player_identities WHERE player_id='p2'").get()).toEqual({ n: 0 });
  expect(sqlite.query("SELECT COUNT(*) AS n FROM cashier_profiles WHERE player_id='p2'").get()).toEqual({ n: 0 });
  expect(sqlite.query("SELECT COUNT(*) AS n FROM player_cards WHERE player_id='p2'").get()).toEqual({ n: 0 });
  expect(sqlite.query("SELECT COUNT(*) AS n FROM resource_occupancies WHERE player_id='p2'").get()).toEqual({ n: 0 });
  expect(sqlite.query("SELECT COUNT(*) AS n FROM payment_proof_uploads WHERE player_id='p2'").get()).toEqual({ n: 0 });

  const history = await listShopOperationEvents(db, "shop", { names: "player.deleted" });
  expect(history.events).toHaveLength(1);
  expect(history.events[0]!.display).toEqual({ title: "删除玩家档案", details: ["档案：p2"] });
  expect(history.events[0]!.effects).toMatchObject([
    { kind: "player_delete", label: "删除玩家", text: "删除玩家档案「p2」" },
  ]);
  sqlite.close();
});
