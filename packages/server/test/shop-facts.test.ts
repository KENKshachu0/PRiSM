import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { fromOrigin } from "../src/events/event-origin.js";
import { shopRepositories } from "../src/events/shop-repositories.js";
import type { Env, PrismAppDependencies } from "../src/bindings.js";
import { publishShopFacts, withOrigin, type FactOrigin } from "../src/events/shop-facts.js";
import { announcementSubscriber, billingSubscriber, idleTimerSubscriber, shopChangedSubscriber } from "../src/events/subscribers.js";
import type { Heard } from "../src/events/dispatcher.js";
import { PrismDomainError, type DeviceEvent } from "@prism/core";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { announcementMessage, type Announcement } from "../src/resources/shop-events.js";

/** What a bot would say for a frame its hub was handed, in the catalog's words or a shop's own. */
const said = (frame: Record<string, any>, templates?: Record<string, string>) =>
  (announcementMessage(frame as Announcement, templates) as Array<{ text?: string; player?: { displayName: string } }>)
    .map((part) => part.text ?? `<${part.player?.displayName}>`).join("");

const migrations = resolve(import.meta.dir, "../../../migrations");

/**
 * The services as a caller calls them: what `withOrigin` hands out, each call made from where the
 * caller's way in (`app.ts`, the shop hub) says it stands.
 */
function reached(base: PrismAppDependencies, runtime: Parameters<typeof withOrigin>[1], origin: FactOrigin): PrismAppDependencies {
  const deps = withOrigin(base, runtime, origin);
  return Object.fromEntries(Object.entries(deps).map(([key, service]) => [key, key === "repositories" || !service || typeof service !== "object" ? service
    : Object.fromEntries(Object.entries(service).map(([name, call]) => [name, typeof call === "function"
      ? (...args: unknown[]) => fromOrigin(origin, () => call.apply(service, args))
      : call]))])) as unknown as PrismAppDependencies;
}

function fixture() {
  const sqlite = new Database(":memory:");
  for (const name of readdirSync(migrations).filter((s) => s.endsWith(".sql")).sort())
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) sqlite.run(sql);
  sqlite.run("PRAGMA foreign_keys=OFF");
  const db = createD1DatabaseFromSqlite(sqlite);
  const runtime = { db, env: { DB: db } as unknown as Env, shopId: "shop" };
  const origin = (via: FactOrigin["via"]): FactOrigin & { deferred: Promise<unknown>[] } => {
    const deferred: Promise<unknown>[] = [];
    return { via, deferred, defer: (work) => { deferred.push(work); } };
  };
  const facts = () => sqlite.query(
    "SELECT device_id, capability, kind, name, origin, player_id, staff_id, via, via_resource_id, payload_json FROM shop_events ORDER BY rowid",
  ).all() as Array<Record<string, string | null>>;
  const store = shopRepositories({ db, env: runtime.env, shopId: "shop" }).events;
  /** Commits as the real services do, for the stubs that stand in for them. */
  const commit: Commit = async (name, playerId, payload, staffId, resourceId) => {
    await store.commit({ id: crypto.randomUUID(), name, playerId, ...(staffId ? { staffId } : {}), ...(resourceId ? { resourceId } : {}), occurredAt: new Date(), payload }, []);
  };
  return { sqlite, runtime, origin, facts, commit };
}

type Commit = (name: string, playerId: string, payload: Record<string, unknown>, staffId?: string, resourceId?: string) => Promise<void>;

/** The services a caller reaches, answering as the real ones do: what moves a bill or a balance commits its event. */
function services(calls: string[], commit: Commit = async () => {}) {
  const settlement = async (playerId: string) => {
    await commit("checkout.settled", playerId, { sessionIds: ["s1", "s2"], subtotal: 3000, total: 2500 });
    return {
      playerSettlement: { playerId, sessionIds: ["s1", "s2"], subtotal: 3000, total: 2500, status: "settled", settledAt: new Date() },
      settlements: [], sessionDetails: [],
    };
  };
  const checkout = {
    async checkout(input: { playerId: string }) { calls.push("checkout"); return settlement(input.playerId); },
    async checkoutExternal(input: { playerId: string }) { return settlement(input.playerId); },
    async checkoutWithOverride(input: { playerId: string }) { return settlement(input.playerId); },
    async checkoutWithRecharge(input: { playerId: string }) { return settlement(input.playerId); },
    async stopSession(input: { playerId: string; sessionId: string }) { return { id: input.sessionId, playerId: input.playerId }; },
    async previewCheckout() { calls.push("preview"); return { preview: true }; },
  };
  return {
    repositories: { marker: "shared" },
    playerCommands: { async startSession() { return {}; } },
    resourceBilling: {
      async activate(input: { resourceId?: string; playerId: string }) {
        calls.push("activate");
        const created = input.playerId !== "already-in";
        // A plan that was already running starts nothing, and nothing is committed.
        if (created) await commit("session.started", input.playerId, { sessionId: "s1", pricingConfigId: "plan" }, undefined, input.resourceId);
        return { created, session: { id: "s1", pricingConfigId: "plan" } };
      },
      async planOf() { return "plan"; },
    },
    playerCheckoutCommands: checkout,
    staffCheckoutCommands: checkout,
    staffOperations: { async checkoutAllActivePlayers() { return [await settlement("p1"), await settlement("p2")]; }, async listLivePlayers() { return []; } },
    staffAssetCommands: {
      async adjustWallet(input: { staffId: string; playerId: string; amount: number; reason: string }) {
        await commit("wallet.adjusted", input.playerId, { amount: input.amount, reason: input.reason, balanceBefore: 1000, balanceAfter: 1500 }, input.staffId);
        return { balanceBefore: 1000, balanceAfter: 1500 };
      },
      async adjustAssets() { return {}; },
      async grantAssets() { return {}; },
    },
    playerRedeemCommands: { async redeemCode() { return { grantedAssets: [{ assetName: "券", quantity: 2, assetCode: "t", assetType: "ticket" }] }; } },
    staffPlayerCommands: {
      async createPlayer() {
        await commit("player.changed", "p-new", {});
        return { id: "p-new", status: "active" };
      },
      async updatePlayerStatus(input: { playerId: string; status: string }) {
        await commit("player.changed", input.playerId, { status: input.status });
        return { id: input.playerId, status: input.status };
      },
      async bindPlayerIdentity(input: { playerId: string }) {
        await commit("player.changed", input.playerId, {});
        return {};
      },
      async deletePlayerIdentity(input: { playerId: string }) {
        await commit("player.changed", input.playerId, {});
      },
      async deletePlayer(input: { playerId: string }) {
        await commit("player.deleted", input.playerId, {});
        return { playerId: input.playerId, displayName: input.playerId, deletedIdentities: [], clearedHoldings: 0 };
      },
      async resolvePlayerIdentity() { return null; },
    },
    staffAssetDefinitionCommands: {
      async saveAssetDefinition() { return {}; }, async archiveAssetDefinition() { return {}; },
      async restoreAssetDefinition() { return {}; }, async listAssetDefinitions() { calls.push("definitions"); return []; },
    },
    staffPricingEffectCommands: {
      async savePricingEffect() { return {}; }, async archivePricingEffect() { return {}; },
      async restorePricingEffect() { return {}; }, async listPricingEffects() { return []; },
    },
    staffPricingCommands: {
      async createPricingConfig() { return {}; }, async updatePricingConfig() { return {}; },
      async archivePricingConfig() { return {}; }, async restorePricingConfig() { return {}; },
      async listPricingConfigs() { calls.push("plans"); return []; },
    },
    integrationCommands: {
      async resolvePlayerByIdentity() { return { id: "p-chat" }; },
      async confirmCheckoutByIdentity() { return settlement("p-chat"); },
      async checkoutWithOverrideByIdentity() { return settlement("p-chat"); },
      async stopSessionByIdentity() { return { id: "s9", playerId: "p-chat" }; },
      async adjustWalletByIdentity() { return { balanceBefore: 0, balanceAfter: 500 }; },
      async adjustAssetsByIdentity() { return {}; },
      async redeemByIdentity() {
        await commit("gift.redeemed", "p-chat", { granted: [] });
        return { grantedAssets: [] };
      },
    },
  } as unknown as PrismAppDependencies;
}

describe("shop facts", () => {
  it("publishes what a service did from where its caller stands, and answers as before", async () => {
    const { sqlite, runtime, origin, facts, commit } = fixture();
    const calls: string[] = [];
    const base = services(calls, commit);
    const bot = origin({ channel: "bot", resourceId: "bot-1" });
    const deps = reached(base, runtime, bot);

    // Everything that does not move a bill is the shared instance.
    expect(deps.repositories).toMatchObject({ marker: "shared" });
    expect(deps.playerCommands).not.toBe(base.playerCommands);
    expect(await deps.resourceBilling.activate({ resourceId: "bot-1", playerId: "p1" } as never))
      .toEqual({ created: true, session: { id: "s1", pricingConfigId: "plan" } } as never);
    expect((await deps.playerCheckoutCommands.checkout({ playerId: "p1" })).playerSettlement.total).toBe(2500 as never);
    await deps.staffAssetCommands.adjustWallet({ staffId: "st1", playerId: "p2", amount: 5, reason: "补偿" });
    await deps.integrationCommands.redeemByIdentity({ identity: { provider: "onebot", subject: "1" }, code: "GIFT" } as never);
    // Reading is not a fact.
    await deps.playerCheckoutCommands.previewCheckout({ playerId: "p1" });
    expect(calls).toEqual(["activate", "checkout", "preview"]);

    expect(facts().map(({ payload_json, ...row }) => [row, JSON.parse(payload_json!)])).toEqual([
      [{ device_id: "bot-1", capability: "shop", kind: "signal", name: "session.started", origin: "platform", player_id: "p1", staff_id: null, via: "bot", via_resource_id: "bot-1" },
        { sessionId: "s1", pricingConfigId: "plan" }],
      [{ device_id: null, capability: "shop", kind: "signal", name: "checkout.settled", origin: "platform", player_id: "p1", staff_id: null, via: "bot", via_resource_id: "bot-1" },
        { sessionIds: ["s1", "s2"], subtotal: 3000, total: 2500 }],
      [{ device_id: null, capability: "shop", kind: "signal", name: "wallet.adjusted", origin: "platform", player_id: "p2", staff_id: "st1", via: "bot", via_resource_id: "bot-1" },
        { amount: 5, reason: "补偿", balanceBefore: 1000, balanceAfter: 1500 }],
      [{ device_id: null, capability: "shop", kind: "signal", name: "gift.redeemed", origin: "platform", player_id: "p-chat", staff_id: null, via: "bot", via_resource_id: "bot-1" },
        { granted: [] }],
    ]);
    // Telling them is left for after the answer.
    expect(bot.deferred).toHaveLength(4);
    await Promise.all(bot.deferred);
    sqlite.close();
  });

  it("says nothing when nothing happened, and one fact per player a sweep checked out", async () => {
    const { sqlite, runtime, origin, facts, commit } = fixture();
    const page = origin({ channel: "page", resourceId: null });
    const deps = reached(services([], commit), runtime, page);
    // The plan was already running: no visit started.
    await deps.resourceBilling.activate({ resourceId: "door", playerId: "already-in" } as never);
    expect(facts()).toEqual([]);
    await deps.staffOperations.checkoutAllActivePlayers();
    expect(facts().map((row) => [row.name, row.player_id, row.via])).toEqual([
      ["checkout.settled", "p1", "page"], ["checkout.settled", "p2", "page"],
    ]);
    await Promise.all(page.deferred);
    sqlite.close();
  });

  it("says a player's standing changed, and nothing for a read", async () => {
    const { sqlite, runtime, origin, facts, commit } = fixture();
    const calls: string[] = [];
    const merchant = origin({ channel: "merchant", resourceId: null });
    const deps = reached(services(calls, commit), runtime, merchant);
    await deps.staffPlayerCommands.updatePlayerStatus({ playerId: "p4", status: "disabled" } as never);
    await deps.staffPlayerCommands.deletePlayerIdentity({ playerId: "p4", provider: "onebot", subject: "1" } as never);
    await deps.staffPricingCommands.listPricingConfigs();
    await deps.staffAssetDefinitionCommands.listAssetDefinitions();
    expect(calls).toEqual(["plans", "definitions"]);
    expect(facts().map((row) => [row.name, row.player_id, row.via, JSON.parse(row.payload_json!)])).toEqual([
      ["player.changed", "p4", "merchant", { status: "disabled" }],
      ["player.changed", "p4", "merchant", {}],
    ]);
    await Promise.all(merchant.deferred);
    sqlite.close();
  });

  it("never fails what was done when a fact cannot be written, and does nothing whose own event cannot be", async () => {
    const { sqlite, runtime, origin, commit } = fixture();
    sqlite.run("DROP TABLE shop_events");
    const merchant = origin({ channel: "merchant", resourceId: null });
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { errors.push(args); };
    try {
      await publishShopFacts(runtime, merchant, [{ name: "wallet.adjusted", playerId: "p1" }]);
      // A checkout is its event: nothing is settled without it.
      await expect(reached(services([], commit), runtime, merchant).playerCheckoutCommands.checkout({ playerId: "p1" })).rejects.toThrow();
    } finally {
      console.error = original;
    }
    // The fact was lost, and said so.
    expect(errors.filter((args) => ((args as unknown[])[0] as { event?: string }).event === "shop_fact_publish_failed")).toHaveLength(1);
    sqlite.close();
  });

  it("says a checkout the shop's rules turned away, with the bill as it stands when the balance fell short", async () => {
    const { sqlite, runtime, origin, facts } = fixture();
    const calls: string[] = [];
    const base = services(calls);
    let refusal = new PrismDomainError("Insufficient currency holdings for this operation.", "INSUFFICIENT_BALANCE");
    const failing = {
      ...base.playerCheckoutCommands,
      async checkout() { throw refusal; },
      async previewCheckout() {
        calls.push("preview");
        const at = new Date("2026-11-20T07:00:00.000Z");
        return {
          settlementPreview: { playerId: "p1", sessionIds: ["s1"], subtotal: 3000, total: 3000, previewedAt: at },
          sessionPreviews: [{
            sessionId: "s1", label: "畅玩", startedAt: new Date("2026-11-20T06:00:00.000Z"), endedAt: null, status: "active",
            subtotal: 3000, total: 3000, chargeItems: [], adjustments: [],
          }],
          chargeItems: [], adjustments: [], checkoutAdjustments: [], pricingCapAdjustments: [], globalCapWindows: [],
          wallet: { balanceBefore: 2500, balanceAfter: -500 },
        } as never;
      },
    };
    const deps = reached({ ...base, playerCheckoutCommands: failing } as unknown as PrismAppDependencies, runtime, origin({ channel: "page", resourceId: null }));
    // The caller hears the same error; the refusal is a fact of its own.
    await expect(deps.playerCheckoutCommands.checkout({ playerId: "p1" } as never)).rejects.toBe(refusal);
    const [refused] = facts();
    expect(refused).toMatchObject({ capability: "shop", kind: "signal", name: "checkout.refused", player_id: "p1", via: "page" });
    const payload = JSON.parse(refused!.payload_json!);
    expect(payload).toMatchObject({ code: "INSUFFICIENT_BALANCE" });
    // Short of money: the bill as it stands goes with it, to say how much.
    expect(calls).toEqual(["preview"]);
    expect(payload.bill).toMatchObject({ settlementPreview: { total: 30 }, wallet: { balanceBefore: 25, balanceAfter: -5 } });
    expect(payload.bill.timeline).toBeUndefined();
    // Nothing to pay is not news, and a fault is not a refusal.
    refusal = new PrismDomainError("Player has no sessions to settle.", "PLAYER_HAS_NO_UNSETTLED_SESSIONS");
    await expect(deps.playerCheckoutCommands.checkout({ playerId: "p1" } as never)).rejects.toBe(refusal);
    refusal = new Error("D1 went away") as never;
    await expect(deps.playerCheckoutCommands.checkout({ playerId: "p1" } as never)).rejects.toBe(refusal);
    expect(facts()).toHaveLength(1);
    // Another reason is said without a bill.
    refusal = new PrismDomainError("请在前台确认现场收款", "CASHIER_PAYMENT_REQUIRED");
    await expect(deps.playerCheckoutCommands.checkout({ playerId: "p1" } as never)).rejects.toBe(refusal);
    expect(JSON.parse(facts()[1]!.payload_json!)).toEqual({ code: "CASHIER_PAYMENT_REQUIRED", message: "请在前台确认现场收款" });
    expect(calls).toEqual(["preview"]);
    sqlite.close();
  });

  it("tells a card bound without its number, and where a coin or a card came from", async () => {
    const { sqlite, runtime } = fixture();
    sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,hinata_url_encrypted) VALUES ('shop','m1','pub-m1','舞萌','')");
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','p1','active','2026-01-01')");
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p1','onebot','10001','{\"default\":\"小明\"}','2026-01-01')");
    const told: Array<Record<string, any>> = [];
    const env = { DB: runtime.db, SHOP_HUB: { getByName: () => ({ async shopEvent(event: Record<string, any>) { told.push(event); } }) } } as unknown as Env;
    let seq = 0;
    const heard = (type: string, extra: Partial<DeviceEvent>): Heard => ({
      type,
      event: {
        id: `c${++seq}`, deviceId: "m1", capability: "hinata_io", kind: "signal", name: type, operationId: null, parentOperationId: null,
        origin: "platform", playerId: "p1", staffId: null, payload: {}, occurredAt: new Date(), via: { channel: "page", resourceId: null }, ...extra,
      },
    });
    await announcementSubscriber.run({ db: runtime.db, env, shopId: "shop" }, [
      heard("card.bound", { capability: "shop", payload: { type: "aime" } }),
      heard("coin.sent", { kind: "result", name: "coin", payload: { outcome: "ok", cause: "card" }, via: { channel: "system", resourceId: null } }),
      heard("coin.sent", { kind: "result", name: "coin", payload: { outcome: "ok" } }),
      heard("card.consumed", { origin: "device", payload: { cardFrom: "reader" }, via: { channel: "relay", resourceId: null } }),
      // Recorded before it said so: a card the platform sent belongs to an operation.
      heard("card.consumed", { origin: "device", operationId: "op", payload: {}, via: { channel: "relay", resourceId: null } }),
    ]);
    expect(told.map((frame) => [frame.key, said(frame)])).toEqual([
      ["card.bound", "💳 <小明> 添加了一张 Aime 卡"],
      ["coin.auto.sent", "🪙 <小明> 刷卡后，舞萌 自动投了一枚币"],
      ["coin.sent", "🪙 <小明> 在扫码页给 舞萌 投币 1 枚"],
      ["card.consumed", "💳 <小明> 在 舞萌 刷卡"],
      ["card.consumed", "💳 <小明> 在 舞萌 虚拟刷卡"],
    ]);
    // A shop's own words, which need not say where from.
    expect(said(told[2]!, { "announce.coin.sent.message": "{player} 在 {device} 投了币" })).toBe("<小明> 在 舞萌 投了币");
    sqlite.close();
  });

  it("says an entry, a balance change or a redemption the shop's rules turned away, and passes the error on", async () => {
    const { sqlite, runtime, origin, facts } = fixture();
    const base = services([]);
    const refusal = (code: string) => new PrismDomainError(code, code);
    const deps = reached({
      ...base,
      resourceBilling: { ...base.resourceBilling, async activate() { throw refusal("BILLING_DISABLED"); } },
      staffAssetCommands: { ...base.staffAssetCommands, async adjustWallet() { throw refusal("INSUFFICIENT_BALANCE"); } },
      playerRedeemCommands: { async redeemCode() { throw refusal("REDEEM_CODE_USED"); } },
    } as unknown as PrismAppDependencies, runtime, origin({ channel: "merchant", resourceId: null }));
    await expect(deps.resourceBilling.activate({ playerId: "p1", resourceId: "m1" } as never)).rejects.toThrow("BILLING_DISABLED");
    await expect(deps.staffAssetCommands.adjustWallet({ playerId: "p1", staffId: "s1", amount: -5 } as never)).rejects.toThrow("INSUFFICIENT_BALANCE");
    await expect(deps.playerRedeemCommands.redeemCode({ playerId: "p2", code: "X" } as never)).rejects.toThrow("REDEEM_CODE_USED");
    expect(facts().map((row) => [row.name, row.device_id, row.player_id, row.staff_id, JSON.parse(row.payload_json!).code])).toEqual([
      ["entry.refused", "m1", "p1", null, "BILLING_DISABLED"],
      ["wallet.adjust.refused", null, "p1", "s1", "INSUFFICIENT_BALANCE"],
      ["redeem.refused", null, "p2", null, "REDEEM_CODE_USED"],
    ]);
    // Being asked to agree first is a step, not a refusal.
    const consent = reached({
      ...base,
      resourceBilling: { ...base.resourceBilling, async activate() { throw refusal("CHECKIN_CONSENT_REQUIRED"); } },
    } as unknown as PrismAppDependencies, runtime, origin({ channel: "page", resourceId: null }));
    await expect(consent.resourceBilling.activate({ playerId: "p1" } as never)).rejects.toThrow();
    expect(facts()).toHaveLength(3);
    sqlite.close();
  });

  it("tells a refused checkout why, and the bill as it stands when there is one", async () => {
    const { sqlite, runtime } = fixture();
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','p1','active','2026-01-01')");
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p1','onebot','10001','{\"default\":\"小明\"}','2026-01-01')");
    const told: Array<Record<string, any>> = [];
    const env = { DB: runtime.db, SHOP_HUB: { getByName: () => ({ async shopEvent(event: Record<string, any>) { told.push(event); } }) } } as unknown as Env;
    const refused = (payload: Record<string, unknown>): Heard => ({
      type: "checkout.refused",
      event: {
        id: `r${told.length}`, deviceId: null, capability: "shop", kind: "signal", name: "checkout.refused", operationId: null, parentOperationId: null,
        origin: "platform", playerId: "p1", staffId: null, occurredAt: new Date(), via: { channel: "bot", resourceId: "bot-1" }, payload,
      },
    });
    await announcementSubscriber.run({ db: runtime.db, env, shopId: "shop" }, [refused({ code: "CASHIER_PAYMENT_REQUIRED", message: "请在前台确认现场收款" })]);
    // The words the player is told, as the platform has them.
    expect(told[0]).toMatchObject({ key: "checkout.refused", botId: "bot-1", values: { reason: "请在前台确认现场收款" } });
    expect(said(told[0]!)).toBe("⛔ <小明> 结账失败：请在前台确认现场收款");
    const bill = {
      settlementPreview: { playerId: "p1", subtotal: 30, total: 30, previewedAt: "2026-11-20T07:00:00.000Z" },
      sessionPreviews: [{ label: "畅玩", startedAt: "2026-11-20T06:00:00.000Z", endedAt: null, status: "active", total: 30, adjustments: [] }],
      checkoutAdjustments: [], pricingCapAdjustments: [], globalCapWindows: [],
      wallet: { balanceBefore: 25, balanceAfter: -5 },
    };
    await announcementSubscriber.run({ db: runtime.db, env, shopId: "shop" }, [refused({ code: "INSUFFICIENT_BALANCE", message: "x", bill })]);
    const bill2 = said(told[1]!);
    expect(bill2.startsWith("⛔ 结账失败：余额不足\n玩家：<小明>\n")).toBe(true);
    expect(bill2).toContain("还差 5");
    sqlite.close();
  });

  it("tells a checkout as its bill, which a shop's own words may place with {bill}", async () => {
    const { sqlite, runtime } = fixture();
    sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','A',0,0,80,'u')");
    sqlite.run(`INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','store.profile','{"timeZone":"Asia/Shanghai"}','2026-01-01')`);
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','p1','active','2026-01-01')");
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p1','onebot','10001','{\"default\":\"小明\"}','2026-01-01')");
    const told: Array<Record<string, any>> = [];
    const env = { DB: runtime.db, SHOP_HUB: { getByName: () => ({ async shopEvent(event: Record<string, any>) { told.push(event); } }) } } as unknown as Env;
    const bill = {
      settlementPreview: { playerId: "p1", subtotal: 30, total: 25 },
      sessionPreviews: [{ label: "畅玩", startedAt: "2026-11-20T06:00:00.000Z", endedAt: "2026-11-20T07:30:00.000Z", status: "closed", total: 30, adjustments: [] }],
      checkoutAdjustments: [{ id: "d", label: "会员折扣", amount: -5 }],
      pricingCapAdjustments: [], globalCapWindows: [],
      wallet: { balanceBefore: 100, balanceAfter: 75 },
    };
    await announcementSubscriber.run({ db: runtime.db, env, shopId: "shop" }, [{
      type: "checkout.settled",
      event: {
        id: "e1", deviceId: null, capability: "shop", kind: "signal", name: "checkout.settled", operationId: null, parentOperationId: null,
        origin: "platform", playerId: "p1", staffId: null, occurredAt: new Date(), via: { channel: "page", resourceId: null },
        payload: { sessionIds: ["s1"], subtotal: 3000, total: 2500, bill },
      },
    }]);
    const receipt = said(told[0]!);
    expect(receipt.startsWith("🧾 结算账单\n玩家：<小明>\n")).toBe(true);
    for (const line of ["畅玩", "游玩时段：14:00-15:30", "会员折扣", "75"]) expect(receipt).toContain(line);
    // Each bot renders its own words over it.
    expect(said(told[0]!, { "announce.checkout.settled.message": "{player} 付了 {amount}" })).toBe("<小明> 付了 25");
    expect(said(told[0]!, { "announce.checkout.settled.message": "收银台：\n{bill}" })).toBe(`收银台：\n${receipt}`);
    sqlite.close();
  });

  it("is told to the shop's bots under its own name, saying where it came from and what it was about", async () => {
    const { sqlite, runtime } = fixture();
    sqlite.run("INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','A',0,0,80,'u')");
    sqlite.run("INSERT INTO machines(shop_id,id,public_id,name,hinata_url_encrypted) VALUES ('shop','m1','pub-m1','舞萌','')");
    sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','p1','active','2026-01-01')");
    sqlite.run("INSERT INTO player_identities(shop_id,player_id,provider,subject,names_json,created_at) VALUES ('shop','p1','onebot','10001','{\"default\":\"小明\"}','2026-01-01')");
    const told: Array<Record<string, any>> = [];
    const env = { DB: runtime.db, SHOP_HUB: { getByName: () => ({ async shopEvent(event: Record<string, any>) { told.push(event); } }) } } as unknown as Env;
    let seq = 0;
    const heard = (name: string, extra: Partial<DeviceEvent>): Heard => ({
      type: name,
      event: {
        id: `e${++seq}`, deviceId: null, capability: "shop", kind: "signal", name, operationId: null, parentOperationId: null,
        origin: "platform", playerId: "p1", staffId: null, payload: {}, occurredAt: new Date(), via: { channel: "page", resourceId: null }, ...extra,
      },
    });
    await announcementSubscriber.run({ db: runtime.db, env, shopId: "shop" }, [
      heard("session.started", { deviceId: "m1", payload: { sessionId: "s1" } }),
      heard("checkout.settled", { payload: { sessionIds: ["s1"], subtotal: 3000, total: 2500 } }),
      heard("wallet.adjusted", { payload: { amount: -5 }, via: { channel: "bot", resourceId: "bot-1" } }),
      heard("coin.refused", { deviceId: "m1", capability: "hinata_io", payload: { code: "COIN_CABINET_FULL", message: "达到机台投币上限" } }),
      heard("power.on.refused", { deviceId: "m1", capability: "power", playerId: null, payload: { code: "SOMETHING_NEW", message: "请先开机" } }),
    ]);
    expect(told.map((frame) => [frame.key, frame.via, frame.resourceName, frame.botId ?? null, said(frame)])).toEqual([
      ["session.started", "page", "舞萌", null, "🚪 <小明> 在扫码页入场（标准计费）"],
      // Without a bill to word, the amount alone.
      ["checkout.settled", "page", "", null, "🧾 <小明> 结账 25"],
      // Through a bot: that bot answered it already and is not told again.
      ["wallet.adjusted", "bot", "", "bot-1", "💰 <小明> 余额调整 -5（后台调整）"],
      ["coin.refused", "page", "舞萌", null, "⛔ <小明> 在扫码页投币被拒绝：达到机台投币上限"],
      // A reason the platform has no word for is told in the refusal's own.
      ["power.on.refused", "page", "舞萌", null, "⛔ 玩家 在扫码页开机被拒绝：请先开机"],
    ]);
    sqlite.close();
  });

  it("tells a player's pages and the idle timers from what happened, with nobody reading a response for it", async () => {
    const { sqlite, runtime } = fixture();
    const hub = { pages: [] as Array<[unknown, string]>, idle: [] as unknown[] };
    const env = { DB: runtime.db, SHOP_HUB: { getByName: () => ({
      async pagesChanged(scope: unknown, reason: string) { hub.pages.push([scope, reason]); },
      async idleEvents(_shopId: string, signals: unknown[]) { hub.idle.push(...signals); },
    }) } } as unknown as Env;
    const context = { db: runtime.db, env, shopId: "shop" };
    let seq = 0;
    const heard = (name: string, extra: Partial<DeviceEvent> = {}): Heard => {
      const event: DeviceEvent = {
        id: `e${++seq}`, deviceId: null, capability: "shop", kind: "signal", name, operationId: null, parentOperationId: null,
        origin: "platform", playerId: "p1", staffId: null, payload: {}, occurredAt: new Date(), via: { channel: "page", resourceId: null }, ...extra,
      };
      return { event, type: event.kind === "result" ? `${name}.sent` : name };
    };
    const coin = heard("coin", { kind: "result", capability: "hinata_io", deviceId: "m1", playerId: null, payload: { outcome: "ok", forPlayerId: "p2" } });

    // A bill or balance moved, assets changed, and a request made for a player was taken by the hardware.
    await billingSubscriber.run(context, [heard("checkout.settled", { payload: { sessionIds: ["s1"] } }), heard("assets.adjusted", { playerId: "p3" }), coin]);
    expect(hub.pages).toEqual([[{ player: "p1" }, "billing"], [{ player: "p3" }, "billing"], [{ player: "p2" }, "billing"]]);

    // The shop's rules changed: every page shows them.
    hub.pages.length = 0;
    await shopChangedSubscriber.run(context, [heard("settings.updated", { playerId: null })]);
    expect(hub.pages).toEqual([[{ shop: true }, "shop"]]);

    // The idle timers hear only what moves them. A balance does not.
    await idleTimerSubscriber.run(context, [heard("wallet.adjusted")]);
    expect(hub.idle).toEqual([]);
    // A bill closing, once however many closed; a coin the hardware took; a device switched on and off.
    const result = (name: string) => heard(name, { kind: "result", capability: "power", deviceId: "m1", playerId: null, payload: { outcome: "ok" } });
    await idleTimerSubscriber.run(context, [heard("checkout.settled"), heard("session.stopped"), coin, result("power.on"), result("power.off"), result("power.keep")]);
    expect(hub.idle).toEqual([
      { kind: "sessions" },
      { kind: "activity", deviceId: "m1" },
      { kind: "on", deviceId: "m1" },
      { kind: "off", deviceId: "m1" },
      { kind: "keep", deviceId: "m1" },
    ]);
    // An authorised card is the stay it begins; a cabinet's own count of a coin is a coin; a card nobody is billed for is nothing.
    hub.idle.length = 0;
    const reported = (name: string, capability = "hinata_io") => heard(name, { capability, deviceId: "m2", origin: "device", playerId: null });
    await idleTimerSubscriber.run(context, [reported("occupancy.seen", "occupancy"), reported("cabinet.coin"), reported("card.consumed")]);
    expect(hub.idle).toEqual([{ kind: "activity", deviceId: "m2", stay: true }, { kind: "activity", deviceId: "m2" }]);
    hub.idle.length = 0;
    // A seat taken or left holds or frees its table, and the bills that moved with it may empty the shop;
    // edited idle rules are read again.
    hub.idle.length = 0;
    await idleTimerSubscriber.run(context, [heard("seat.changed", { deviceId: "t1", payload: { joined: true } }), heard("idle.settings.changed", { playerId: null })]);
    expect(hub.idle).toEqual([{ kind: "seats" }, { kind: "sessions" }, { kind: "settings" }]);
    // The idle rule's own power-off is the hub's to settle.
    hub.idle.length = 0;
    await idleTimerSubscriber.run(context, [heard("power.off.sent", { kind: "result", capability: "power", deviceId: "m1", playerId: null,
      payload: { outcome: "ok" }, via: { channel: "system", resourceId: null } })]);
    expect(hub.idle).toEqual([]);
    sqlite.close();
  });
});
