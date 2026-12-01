import { clearRateLimitMemory } from "../src/middleware/rate-limit.js";
import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createD1Repositories } from "@prism/adapter-d1";
import { createApp } from "../src/app.js";
import type { Env } from "../src/bindings.js";
import { sha256 } from "../src/crypto.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { giftCartLines, giftCartQuote, listSelfServiceGiftOffers, readGiftOrderProofs } from "../src/resources/self-service-gifts.js";
import { seedAssetDefinition, seedPresent } from "@prism/storage-sql/testing";

const NOW = "2026-11-20T06:00:00.000Z";
const PROOF = "data:image/png;base64,YQ==";

async function fixture() {
  clearRateLimitMemory();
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
  sqlite.run("INSERT INTO users(id, role, created_at, updated_at) VALUES ('u1','user',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO auth_sessions(id, user_id, token_hash, expires_at, created_at) VALUES ('as1','u1',?,?,?)",
    [await sha256("token"), new Date(Date.now() + 3600_000).toISOString(), NOW]);
  sqlite.run("INSERT INTO shops(id, public_id, name, latitude, longitude, radius_meters, created_by, created_at, updated_at) VALUES ('shop','shop-pub','店',0,0,80,'u1',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO shop_billing_settings(shop_id, auto_register, identity_binding_required, checkin_geo, checkout_geo, machine_geo, bot_contact) VALUES ('shop',1,0,0,0,0,'')");
  sqlite.run("INSERT INTO players(shop_id, id, display_name, status, created_at) VALUES ('shop','p1','小明','active',?)", [NOW]);
  sqlite.run("INSERT INTO player_identities(shop_id, player_id, provider, subject, created_at) VALUES ('shop','p1','web-account','u1',?)", [NOW]);
  const repos = createD1Repositories({ db, shopId: "shop", now: () => new Date(), id: () => crypto.randomUUID() });
  await seedAssetDefinition(repos, { type: "currency", code: "balance", name: "余额", stackable: true, status: "active", metadata: {} });
  await seedPresent(repos, { id: "gift", name: "充值", oncePerPlayer: false, status: "active",
    grants: [{ assetType: "currency", assetCode: "balance", amount: 10, mergeStrategy: "stack", activeAt: null, expiresAt: null }] });
  sqlite.run("INSERT INTO self_service_gift_offers (shop_id,present_id,enabled,price) VALUES ('shop','gift',1,1000)");
  sqlite.run(`INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','store.payment_qr_links','["https://example.com/pay"]',?)`, [NOW]);
  sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','ai.model',?,?)",
    [JSON.stringify({ endpoint: "https://model.example/v1/chat/completions", model: "vision", apiKey: "secret" }), NOW]);

  const app = createApp();
  const buy = async (quote?: string) => {
    const items = [{ presentId: "gift", quantity: 2 }];
    const upload = await app.fetch(new Request("https://prism.test/api/v1/shops/shop-pub/player/proof-uploads", {
      method: "POST", headers: { cookie: "arcadelink_session=token", "content-type": "application/json", origin: "https://prism.test" },
      body: JSON.stringify({ proof: PROOF }),
    }), env);
    expect(upload.status).toBe(201);
    const { data: { key } } = await upload.json() as { data: { key: string } };
    return app.fetch(new Request("https://prism.test/api/v1/shops/shop-pub/player/self-service-gifts", {
      method: "POST",
      headers: { cookie: "arcadelink_session=token", "content-type": "application/json", origin: "https://prism.test" },
      body: JSON.stringify({ operationId: crypto.randomUUID(), items, proofs: [key],
        quote: quote ?? await giftCartQuote(giftCartLines(await listSelfServiceGiftOffers(db, "shop", "p1"), items)) }),
    }), env);
  };
  const events = () => (sqlite.query("SELECT name, player_id, payload_json FROM shop_events WHERE capability='shop' AND name<>'test.seeded' ORDER BY rowid").all() as
    Array<{ name: string; player_id: string; payload_json: string }>)
    .map((row) => ({ name: row.name, playerId: row.player_id, payload: JSON.parse(row.payload_json) }));
  return { sqlite, db, buy, events, announced, app, env };
}

test("a refused receipt leaves a record with why and the picture, and tells the player no more than before", async () => {
  const { sqlite, db, buy, events, announced } = await fixture();
  const fetchMock = spyOn(globalThis, "fetch");
  try {
    // The receipt is genuine but pays less than the cart costs.
    fetchMock.mockImplementation(Object.assign(async () => {
      const paymentTime = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium" })
        .format(new Date(Date.now() - 60_000)).replace(" ", "T");
      return Response.json({ choices: [{ message: { content: JSON.stringify({ status: "ok", amountCents: 500, platform: "wechat",
        orderNumber: "11111111111111111111", paymentTime, tampering: "none", orderNumberTime: "match" }) } }] });
    }, { preconnect: globalThis.fetch.preconnect }));
    const answered = await buy();
    expect(answered.status).toBe(400);
    const body = await answered.text();
    expect(body).toContain("PAYMENT_PROOF_AMOUNT_MISMATCH");
    expect(body).not.toContain("识别到合计");

    const [refused] = events();
    expect(events()).toHaveLength(1);
    expect(refused).toMatchObject({ name: "gift.purchase.refused", playerId: "p1", payload: {
      code: "PAYMENT_PROOF_AMOUNT_MISMATCH", message: "金额不符：识别到合计 ¥5.00，目标 ¥20.00", presentName: "充值 ×2", price: 2000,
      items: [{ presentId: "gift", quantity: 2, price: 1000 }], timeZone: "Asia/Shanghai",
      payments: [{ proof: 1, platform: "wechat", orderNumber: "11111111111111111111", amountCents: 500, paymentTime: expect.any(String) }],
    } });
    expect(refused!.payload.proofsId).toStartWith("refused-at:");
    expect(await readGiftOrderProofs(db, "shop", refused!.payload.proofsId)).toEqual([PROOF]);
    // The shop's bots hear it with why and the picture.
    expect(announced.map((event) => event.key)).toEqual(["gift.purchase.refused"]);
    expect(JSON.stringify(announced[0]!.values.bill)).toContain("充值购买被拒绝（未发放）：金额不符");
    // What the model read off the receipt goes with the refusal, for staff to look up.
    expect(JSON.stringify(announced[0]!.values.bill)).toContain("订单号 11111111111111111111");
    expect(announced[0]!.values.bill.at(-1)).toEqual({ image: PROOF });

    // Nothing was sold, and the transfer can still pay for something.
    expect(sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE name='gift.purchased'").get()).toEqual({ n: 0 });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM verified_payment_receipts").get()).toEqual({ n: 0 });

    // The model not answering is a refusal the shop has to hear of too.
    fetchMock.mockImplementation(Object.assign(async () => { throw new Error("unavailable"); }, { preconnect: globalThis.fetch.preconnect }));
    expect((await buy()).status).toBe(400);
    expect(events()[1]?.payload).toMatchObject({ code: "INVALID_PAYMENT_PROOF", message: "模型请求失败或返回格式无效，请检查模型连接" });
  } finally { fetchMock.mockRestore(); sqlite.close(); }
});

test("a cart that went stale is shown again, not recorded as refused", async () => {
  const { sqlite, buy, events } = await fixture();
  try {
    expect(await (await buy("stale")).text()).toContain("GIFT_CART_CHANGED");
    expect(events()).toEqual([]);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM self_service_gift_order_proofs").get()).toEqual({ n: 0 });
  } finally { sqlite.close(); }
});

test("proof uploads require authentication, return only keys, and purchase rejects inline images", async () => {
  const { sqlite, app, env } = await fixture();
  try {
    const path = "https://prism.test/api/v1/shops/shop-pub/player";
    const headers = { cookie: "arcadelink_session=token", "content-type": "application/json", origin: "https://prism.test" };
    const send = (suffix: string, body: unknown, authenticated = true) => app.fetch(new Request(path + suffix, {
      method: "POST", headers: authenticated ? headers : { "content-type": "application/json", origin: "https://prism.test" }, body: JSON.stringify(body),
    }), env);
    expect((await send("/proof-uploads", { proof: PROOF }, false)).status).toBe(401);
    expect((await send("/proof-uploads", { proof: "https://external/image.png" })).status).toBe(422);
    const response = await send("/proof-uploads", { proof: PROOF });
    const answer = await response.json() as { data: { key: string } };
    expect(Object.keys(answer.data)).toEqual(["key"]);
    const preview = await app.fetch(new Request(path + "/proof-uploads/" + answer.data.key, { headers }), env);
    expect(await preview.json()).toMatchObject({ data: { proof: PROOF } });
    expect((await send("/self-service-gifts", { operationId: crypto.randomUUID(), quote: "quote", items: [{ presentId: "gift", quantity: 1 }], proofs: [PROOF] })).status).toBe(422);
  } finally { sqlite.close(); }
});
