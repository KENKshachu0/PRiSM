import type { Env } from "../src/bindings.js";
import { uploadPaymentProof, readPaymentProof, purgeProofUploadsStatement, PROOF_UPLOAD_TTL_MS } from "../src/resources/payment-proof-uploads.js";
import { expect, test, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createD1Repositories } from "@prism/adapter-d1";
import { createD1DatabaseFromSqlite, initializeLocalDatabase } from "../src/local-server.js";
import {
  giftCartFrom, readGiftOrderProofs, purgeRefusedProofsStatement, REFUSED_PROOF_DAYS, giftCartLines, giftCartQuote, listSelfServiceGiftOffers, purchaseGiftCart,
} from "../src/resources/self-service-gifts.js";
import { botMessage, botMessageText, maskBotMessagePlayers } from "@prism/core";
import { seedAssetDefinition, seedPresent } from "@prism/storage-sql/testing";

/** The bindings these need of a Worker's: its database. */
const envOf = (DB: unknown) => ({ DB }) as unknown as Env;

const SHOP = { id: "shop", time_zone: "Asia/Tokyo" };

/** The purchase a checkout page would send for these quantities: one `gift` unless said otherwise. */
async function order(db: ReturnType<typeof createD1DatabaseFromSqlite>, player: string, proofs = ["data:image/png;base64,YQ=="],
  items = [{ presentId: "gift", quantity: 1 }]) {
  const quote = await giftCartQuote(giftCartLines(await listSelfServiceGiftOffers(db, "shop", player), items));
  return { operationId: crypto.randomUUID(), quote, items, proofs };
}

function sell(sqlite: Database, price = 1000) {
  sqlite.run("INSERT INTO self_service_gift_offers (shop_id,present_id,enabled,price) VALUES ('shop','gift',1,?)", [price]);
  sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','store.payment_qr_links','[\"https://example.com/pay\"]','2026-01-01')");
}

function fixture() {
  const sqlite = new Database(":memory:");
  const dir = resolve(import.meta.dir, "../../../migrations");
  for (const file of readdirSync(dir).filter(f => f.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(dir, file), "utf8"))) sqlite.run(sql);
  sqlite.run("PRAGMA foreign_keys=OFF");
  const db = createD1DatabaseFromSqlite(sqlite);
  const repos = createD1Repositories({ db, shopId: "shop", now: () => new Date(), id: () => crypto.randomUUID() });
  return { sqlite, db, repos };
}

test("purchase commits receipt, redemption and assets together; duplicate order cannot grant twice", async () => {
  const { sqlite, db, repos } = fixture();
  await seedAssetDefinition(repos, { type: "currency", code: "balance", name: "余额", stackable: true, status: "active", metadata: {} });
  await seedPresent(repos, { id: "gift", name: "充值", oncePerPlayer: false, status: "active",
    grants: [{ assetType: "currency", assetCode: "balance", amount: 10, mergeStrategy: "stack", activeAt: null, expiresAt: null }] });
  sell(sqlite);
  const input = await order(db, "player");
  await expect(purchaseGiftCart(envOf(db), { ...SHOP, id: "other" }, "player", input)).rejects.toThrow();
  await purchaseGiftCart(envOf(db), SHOP, "player", input);
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  expect(await readGiftOrderProofs(db, "shop", input.operationId)).toEqual(input.proofs);
  // Replaying the operation grants nothing twice.
  await expect(purchaseGiftCart(envOf(db), SHOP, "player", input)).rejects.toThrow();
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  sqlite.run("CREATE TRIGGER fail_order BEFORE INSERT ON shop_events WHEN NEW.name='gift.purchased' BEGIN SELECT RAISE(ABORT, 'order failed'); END");
  await expect(purchaseGiftCart(envOf(db), SHOP, "player", await order(db, "player"))).rejects.toThrow("order failed");
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  // Buying is claiming a present: no code is made up for it.
  expect(sqlite.query("SELECT COUNT(*) AS n, COUNT(code_id) AS coded FROM present_claims").get()).toEqual({ n: 1, coded: 0 });
  expect(sqlite.query("SELECT COUNT(*) AS n FROM redeem_codes").get()).toEqual({ n: 0 });
  sqlite.run("DROP TRIGGER fail_order");
  const next = await order(db, "player");
  sqlite.run("UPDATE self_service_gift_offers SET enabled=0");
  await expect(purchaseGiftCart(envOf(db), SHOP, "player", next)).rejects.toThrow();
  expect((await repos.assets.listAssetHoldings("player"))[0]?.quantity).toBe(1000);
  sqlite.close();
});

test("receipt image survives template message composition and player privacy masking", () => {
  const image = { image: "data:image/png;base64,YQ==" };
  const message = botMessage("凭证", [{ player: { playerId: "p", displayName: "玩家", identities: [] } }, image]);
  const masked = maskBotMessagePlayers(message, () => true);
  expect(masked).toContainEqual(image);
  expect(botMessageText(masked)).toBe("凭证匿名玩家[图片]");
});

test("local initialization upgrades legacy operation records and supports idempotent purchase fields", () => {
  const sqlite = new Database(":memory:");
  sqlite.run("CREATE TABLE player_operations(id TEXT PRIMARY KEY,shop_id TEXT NOT NULL,user_id TEXT NOT NULL,type TEXT NOT NULL,created_at TEXT NOT NULL)");
  sqlite.run("INSERT INTO player_operations VALUES ('old','default','u','gift.purchase','2026-01-01')");
  initializeLocalDatabase(sqlite);
  initializeLocalDatabase(sqlite);
  expect(sqlite.query("SELECT id,kind,status,request_hash FROM player_operations").get()).toEqual({
    id: "old", kind: "gift.purchase", status: "unknown", request_hash: "",
  });
  sqlite.run("INSERT INTO player_operations(shop_id,user_id,id,kind,status,request_hash,created_at) VALUES ('default','u','new','gift.purchase','pending','hash','2026-01-02')");
  expect(sqlite.query("SELECT COUNT(*) AS n FROM player_operations").get()).toEqual({ n: 2 });
  sqlite.close();
});

test("verified purchases read payment times in the shop's zone and reject duplicate or invalid receipts without issuing assets", async () => {
  const { sqlite, db, repos } = fixture();
  const fetchMock = spyOn(globalThis, "fetch");
  try {
    await seedAssetDefinition(repos, { type: "currency", code: "balance", name: "余额", stackable: true, status: "active", metadata: {} });
    await seedPresent(repos, { id: "gift", name: "充值", oncePerPlayer: false, status: "active", grants: [{ assetType: "currency", assetCode: "balance", amount: 10, mergeStrategy: "stack", activeAt: null, expiresAt: null }] });
    sell(sqlite);
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','ai.model',?,?)", [JSON.stringify({ endpoint: "https://model.example/v1/chat/completions", model: "vision", apiKey: "secret" }), new Date().toISOString()]);
    // How long before now the screenshot says the payment was made, on the shop's clock.
    let paidAgoMs = 60_000;
    let amount = 1000;
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','store.proof_recipients',?,?)", [JSON.stringify({ keywords: ["月见"] }), new Date().toISOString()]);
    let recipient = "月见游戏室";
    let incomplete = false;
    fetchMock.mockImplementation(Object.assign(async () => {
      const paid = new Date(Date.now() - paidAgoMs);
      const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(paid);
      const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(paid);
      return Response.json({ choices: [{ message: { content: JSON.stringify(incomplete ? { status: "incomplete" } : {
        status: "ok", amountCents: amount, platform: "wechat", orderNumber: "12345678901234567890",
        paymentTime: `${date}T${clock}`, recipient, tampering: "none", orderNumberTime: "match",
      }) } }] });
    }, { preconnect: globalThis.fetch.preconnect }));
    // Five hours old. A zone sent along, which would read it as just paid, changes nothing.
    paidAgoMs = 5 * 3_600_000 + 60_000;
    await expect(purchaseGiftCart(envOf(db), SHOP, "p1", { ...await order(db, "p1"), timeZone: "+04:00" } as Awaited<ReturnType<typeof order>>)).rejects.toThrow("staff");
    expect(await repos.assets.listAssetHoldings("p1")).toEqual([]);
    paidAgoMs = 60_000;
    incomplete = true;
    await expect(purchaseGiftCart(envOf(db), SHOP, "p1", await order(db, "p1"))).rejects.toThrow("重新上传");
    expect(await repos.assets.listAssetHoldings("p1")).toEqual([]);
    incomplete = false;
    recipient = "其他店铺";
    await expect(purchaseGiftCart(envOf(db), SHOP, "p1", await order(db, "p1"))).rejects.toThrow("staff");
    expect(await repos.assets.listAssetHoldings("p1")).toEqual([]);
    recipient = "月见游戏室";
    await purchaseGiftCart(envOf(db), SHOP, "p1", await order(db, "p1"));
    await expect(purchaseGiftCart(envOf(db), SHOP, "p2", await order(db, "p2"))).rejects.toThrow("staff");
    amount = 999;
    await expect(purchaseGiftCart(envOf(db), SHOP, "p2", await order(db, "p2"))).rejects.toThrow("staff");
    fetchMock.mockImplementation(Object.assign(async () => { throw new Error("unavailable"); }, { preconnect: globalThis.fetch.preconnect }));
    await expect(purchaseGiftCart(envOf(db), SHOP, "p2", await order(db, "p2"))).rejects.toThrow("staff");
    expect(await repos.assets.listAssetHoldings("p2")).toEqual([]);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM verified_payment_receipts").get()).toEqual({ n: 1 });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE name='gift.purchased'").get()).toEqual({ n: 1 });
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','store.proof_verification','true',?)", [new Date().toISOString()]);
    sqlite.run("DELETE FROM app_settings WHERE key='ai.model'");
    await expect(purchaseGiftCart(envOf(db), SHOP, "p2", await order(db, "p2"))).rejects.toThrow("staff");
    expect(await repos.assets.listAssetHoldings("p2")).toEqual([]);
  } finally { fetchMock.mockRestore(); sqlite.close(); }
});

test("one order buys several items by the unit and holds once-only items to one", async () => {
  const { sqlite, db, repos } = fixture();
  await seedAssetDefinition(repos, { type: "currency", code: "balance", name: "余额", stackable: true, status: "active", metadata: {} });
  const grants = [{ assetType: "currency" as const, assetCode: "balance", amount: 10, mergeStrategy: "stack" as const, activeAt: null, expiresAt: null }];
  await seedPresent(repos, { id: "gift", name: "充值", oncePerPlayer: false, status: "active", grants });
  await seedPresent(repos, { id: "once", name: "新手礼包", oncePerPlayer: true, status: "active", grants });
  sell(sqlite);
  sqlite.run("INSERT INTO self_service_gift_offers (shop_id,present_id,enabled,price,sort_order) VALUES ('shop','once',1,500,1)");
  // What a page sends for its quantities: the ones holding nothing, and anything else, are left out.
  expect(giftCartFrom({ "qty:gift": 2, "qty:once": 1, "qty:none": 0, "qty:odd": 1.5, quote: "q" }))
    .toEqual([{ presentId: "gift", quantity: 2 }, { presentId: "once", quantity: 1 }]);
  // Two of a once-only item is not what any quote names: it is held to one.
  const twice = await order(db, "p1", undefined, [{ presentId: "once", quantity: 2 }]);
  expect(twice.quote).toBe((await order(db, "p1", undefined, [{ presentId: "once", quantity: 1 }])).quote);
  const bought = await purchaseGiftCart(envOf(db), SHOP, "p1", await order(db, "p1", undefined, [{ presentId: "once", quantity: 1 }, { presentId: "gift", quantity: 2 }]));
  expect(bought).toMatchObject({ price: 2500, presentName: "充值 ×2、新手礼包",
    items: [{ presentId: "gift", quantity: 2, price: 1000 }, { presentId: "once", quantity: 1, price: 500 }] });
  expect((await repos.assets.listAssetHoldings("p1")).reduce((sum, holding) => sum + holding.quantity, 0)).toBe(3000);
  // Buying is claiming a present: no code is made up for it.
  expect(sqlite.query("SELECT COUNT(*) AS n, COUNT(code_id) AS coded FROM present_claims").get()).toEqual({ n: 3, coded: 0 });
  expect(sqlite.query("SELECT COUNT(*) AS n FROM redeem_codes").get()).toEqual({ n: 0 });
  expect(sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE name='gift.purchased'").get()).toEqual({ n: 1 });
  expect((await listSelfServiceGiftOffers(db, "shop", "p1")).map((offer) => offer.limit)).toEqual([99, 0]);
  await expect(purchaseGiftCart(envOf(db), SHOP, "p1", await order(db, "p1", undefined, [{ presentId: "once", quantity: 1 }]))).rejects.toThrow("购物车是空的");
  sqlite.close();
});

test("several transfers pay one cart only when each passes and together they match the total", async () => {
  const { sqlite, db, repos } = fixture();
  const fetchMock = spyOn(globalThis, "fetch");
  try {
    await seedAssetDefinition(repos, { type: "currency", code: "balance", name: "余额", stackable: true, status: "active", metadata: {} });
    await seedPresent(repos, { id: "gift", name: "充值", oncePerPlayer: false, status: "active", grants: [{ assetType: "currency", assetCode: "balance", amount: 10, mergeStrategy: "stack", activeAt: null, expiresAt: null }] });
    sell(sqlite);
    sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','ai.model',?,?)", [JSON.stringify({ endpoint: "https://model.example/v1/chat/completions", model: "vision", apiKey: "secret" }), new Date().toISOString()]);
    // Each picture's data says which transfer it shows.
    const transfers: Record<string, { amountCents: number; orderNumber: string }> = {
      "data:image/png;base64,YQ==": { amountCents: 600, orderNumber: "11111111111111111111" },
      "data:image/png;base64,Yg==": { amountCents: 400, orderNumber: "22222222222222222222" },
      // Another screenshot of the first transfer.
      "data:image/png;base64,Yw==": { amountCents: 600, orderNumber: "11111111111111111111" },
    };
    const [first, second, again] = Object.keys(transfers) as [string, string, string];
    fetchMock.mockImplementation(Object.assign(async (_url: unknown, init?: RequestInit) => {
      const proof = Object.keys(transfers).find((key) => String(init?.body).includes(key))!;
      const parts = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo", dateStyle: "short", timeStyle: "medium" }).format(new Date(Date.now() - 60_000));
      return Response.json({ choices: [{ message: { content: JSON.stringify({ status: "ok", platform: "wechat", tampering: "none", orderNumberTime: "match", paymentTime: parts.replace(" ", "T"), ...transfers[proof] }) } }] });
    }, { preconnect: globalThis.fetch.preconnect }));
    const buy = async (proofs: string[]) => purchaseGiftCart(envOf(db), SHOP, "p1", await order(db, "p1", proofs));
    await expect(buy([first])).rejects.toMatchObject({ code: "PAYMENT_PROOF_AMOUNT_MISMATCH" });
    await expect(buy([first, again])).rejects.toMatchObject({ code: "PAYMENT_PROOF_AMOUNT_MISMATCH" });
    expect(await repos.assets.listAssetHoldings("p1")).toEqual([]);
    await buy([first, second]);
    expect((await repos.assets.listAssetHoldings("p1"))[0]?.quantity).toBe(1000);
    expect(sqlite.query("SELECT order_number, amount_cents FROM verified_payment_receipts ORDER BY order_number").all())
      .toEqual([{ order_number: "11111111111111111111", amount_cents: 600 }, { order_number: "22222222222222222222", amount_cents: 400 }]);
    // The purchase's event says which transfers paid, with the number and time the model read, and which it used up.
    const [purchase] = await repos.deviceEvents.listShopEvents!({ names: ["gift.purchased"], limit: 10 });
    expect(purchase!.payload).toMatchObject({ timeZone: "Asia/Tokyo", payments: [
      { proof: 1, platform: "wechat", orderNumber: "11111111111111111111", amountCents: 600, paymentTime: expect.any(String) },
      { proof: 2, platform: "wechat", orderNumber: "22222222222222222222", amountCents: 400, paymentTime: expect.any(String) },
    ] });
    expect(purchase!.effects?.filter((effect) => effect.kind === "payment")).toEqual([
      { kind: "payment", platform: "wechat", orderNumber: "11111111111111111111" },
      { kind: "payment", platform: "wechat", orderNumber: "22222222222222222222" },
    ]);
    expect(sqlite.query("SELECT DISTINCT purchase_id FROM verified_payment_receipts").all()).toEqual([{ purchase_id: purchase!.id }]);
    // A transfer that has paid for something never pays again.
    await expect(buy([again, second])).rejects.toMatchObject({ code: "INVALID_PAYMENT_PROOF" });
  } finally { fetchMock.mockRestore(); sqlite.close(); }
});

test("receipts larger than a database row come back whole and in order", async () => {
  const { sqlite, db, repos } = fixture();
  await seedAssetDefinition(repos, { type: "currency", code: "balance", name: "余额", stackable: true, status: "active", metadata: {} });
  await seedPresent(repos, { id: "gift", name: "充值", oncePerPlayer: false, status: "active", grants: [{ assetType: "currency", assetCode: "balance", amount: 10, mergeStrategy: "stack", activeAt: null, expiresAt: null }] });
  sell(sqlite);
  const large = (letter: string) => `data:image/png;base64,${letter.repeat(2_796_204)}`;
  const input = await order(db, "p1", [large("A"), "data:image/png;base64,YQ==", large("B")]);
  await purchaseGiftCart(envOf(db), SHOP, "p1", input);
  expect(await readGiftOrderProofs(db, "shop", input.operationId)).toEqual(input.proofs);
  expect((sqlite.query("SELECT MAX(LENGTH(data)) AS n FROM self_service_gift_order_proofs").get() as { n: number }).n).toBeLessThan(1_000_000);
  sqlite.close();
});

test("receipts of refused purchases are removed after a while; an order's are kept", async () => {
  const { sqlite, db } = fixture();
  const now = new Date("2026-12-31T08:00:00.000Z");
  const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const ids = [`refused-at:${daysAgo(REFUSED_PROOF_DAYS + 1)}:old`, `refused-at:${daysAgo(REFUSED_PROOF_DAYS - 1)}:recent`, "0f8e-order"];
  for (const id of ids) sqlite.run("INSERT INTO self_service_gift_order_proofs(shop_id,order_id,position,part,data) VALUES ('shop',?,0,0,'x')", [id]);
  await purgeRefusedProofsStatement(db, now).run();
  expect(sqlite.query("SELECT order_id FROM self_service_gift_order_proofs ORDER BY order_id").all())
    .toEqual([{ order_id: "0f8e-order" }, { order_id: ids[1]! }]);
  sqlite.close();
});

test("uploaded receipts are chunked, scoped to shop and player, reusable until expiry and purged", async () => {
  const { sqlite, db } = fixture();
  try {
    const proof = "data:image/png;base64," + "A".repeat(2_000_000);
    const now = new Date();
    const key = await uploadPaymentProof(db, "shop", "player", proof, now);
    expect(key).toMatch(/^[a-f0-9-]{36}$/);
    expect(await readPaymentProof(db, "shop", "player", key, now)).toBe(proof);
    expect(await readPaymentProof(db, "shop", "player", key, now)).toBe(proof);
    await expect(readPaymentProof(db, "other", "player", key, now)).rejects.toThrow();
    await expect(readPaymentProof(db, "shop", "other", key, now)).rejects.toThrow();
    await expect(readPaymentProof(db, "shop", "player", crypto.randomUUID(), now)).rejects.toThrow();
    const expired = new Date(now.getTime() + PROOF_UPLOAD_TTL_MS + 1);
    await expect(readPaymentProof(db, "shop", "player", key, expired)).rejects.toThrow();
    expect(sqlite.query("SELECT COUNT(*) AS n FROM payment_proof_uploads").get()).toEqual({ n: 3 });
    await purgeProofUploadsStatement(db, expired).run();
    expect(sqlite.query("SELECT COUNT(*) AS n FROM payment_proof_uploads").get()).toEqual({ n: 0 });
  } finally { sqlite.close(); }
});
