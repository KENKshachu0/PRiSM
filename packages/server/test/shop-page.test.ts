import {
  allPageBlocks, buildButtonPayload, reconcileFieldValues, shownFooter, tallyOf, walkPageBlocks, type PageFieldValue, type PageSegments,
} from "@prism/page-protocol";
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Page, PageBill, PageList } from "@prism/page-protocol";
import { splitD1MigrationStatements } from "@prism/storage-sql";
import { createApp } from "../src/app.js";
import type { Env } from "../src/bindings.js";
import { sha256 } from "../src/crypto.js";
import { createD1DatabaseFromSqlite } from "../src/local-server.js";
import { clearRateLimitMemory } from "../src/middleware/rate-limit.js";
import { clearShopDependenciesCache } from "../src/middleware/tenant.js";
import { accountMenuFor } from "../src/resources/page-blocks/account.js";
import { renderAccountSheetPage, renderShopPage, type ShopPageHead } from "../src/resources/shop-page.js";
import { mintResourceTicket } from "../src/routes/platform/resource-ticket.js";

const NOW = "2026-10-02T02:00:00.000Z";
const TOKEN = "shop-page-token";
const SECRET = "shop-page-secret";

const HEAD: ShopPageHead = {
  shop: "Tsukimiya",
  shopCode: "tsukimiya",
  heroUrl: "/api/v1/shops/tsukimiya/hero?v=1",
  timeZone: "Asia/Tokyo",
};

const SAMPLE_RECEIPT = {
  playerSettlement: { total: 24, settledAt: "2026-10-02T03:00:00.000Z" },
  timeline: {
    tracks: [{ id: "t1", name: "畅玩", lane: 0, color: 0, startedAt: "2026-10-02T02:00:00.000Z", endedAt: "2026-10-02T03:00:00.000Z" }],
    events: [],
    totals: [{ name: "畅玩", amount: 24 }],
  },
  wallet: { balanceAfter: 76 },
  chargeItems: [{ id: "c1", label: "畅玩", amount: 24 }],
  adjustments: [],
};

describe("shop page renderers", () => {
  it("renders accountMenu tabs for billing vs non-billing shops", () => {
    const tZh = (s: string) => s;
    expect(accountMenuFor(tZh, { billingActive: true, shopBills: true, includeBillTab: true })).toEqual({
      billingBadge: "计费中",
      tabs: [
        { id: "bill", label: "账单" },
        { id: "redeem", label: "充值" },
        { id: "history", label: "记录" },
        { id: "wallet", label: "钱包" },
        { id: "bindings", label: "身份" },
      ],
      logoutLabel: "退出登录",
    });

    expect(accountMenuFor(tZh, { billingActive: false, shopBills: true, includeBillTab: false }).tabs.map((tab) => tab.id)).toEqual([
      "redeem",
      "history",
      "wallet",
      "bindings",
    ]);

    expect(
      accountMenuFor(tZh, { billingActive: false, shopBills: false, identityBindingRequired: true, includeBillTab: true }).tabs,
    ).toEqual([{ id: "bindings", label: "身份" }]);

    expect(
      accountMenuFor(tZh, { billingActive: false, shopBills: false, identityBindingRequired: false, includeBillTab: true }).tabs,
    ).toEqual([]);

    expect(
      accountMenuFor(tZh, {
        billingActive: false,
        shopBills: false,
        identityBindingRequired: false,
        includeBillTab: false,
        privacyModeEnabled: true,
      }).tabs,
    ).toEqual([{ id: "options", label: "选项" }]);

    expect(
      accountMenuFor(tZh, {
        billingActive: false,
        shopBills: true,
        includeBillTab: false,
        privacyModeEnabled: true,
      }).tabs.map((tab) => tab.id),
    ).toEqual(["redeem", "history", "wallet", "bindings", "options"]);

    // A session still running where the shop no longer bills keeps its tabs, so it can be checked out.
    expect(
      accountMenuFor(tZh, { billingActive: true, shopBills: false, includeBillTab: true }).tabs.map((tab) => tab.id),
    ).toEqual(["bill", "redeem", "history", "wallet", "bindings"]);

    expect(
      accountMenuFor(tZh, { billingActive: true, shopBills: true, includeBillTab: true, shopMenuAvailable: false }),
    ).toEqual({
      tabs: [],
      logoutLabel: "退出登录",
    });
  });

  it("renders signed-out, binding, live bill, settled, and empty shop views", () => {
    const signedOut = renderShopPage({
      locale: "zh",
      head: HEAD,
      signedIn: false,
      needsBinding: false,
      shopBills: true,
      checkoutGeo: false,
      liveBill: null,
      settledReceipt: null,
    });
    expect(signedOut.blocks.map((b) => b.kind)).toEqual(["signin"]);
    expect(signedOut.accountMenu).toBeUndefined();
    expect(signedOut.offerPasskeySetup).toBe(false);

    const binding = renderShopPage({
      locale: "zh",
      head: HEAD,
      signedIn: true,
      needsBinding: true,
      shopBills: true,
      identityBindingRequired: true,
      checkoutGeo: false,
      liveBill: null,
      settledReceipt: null,
    });
    expect(binding.resource).toBe("未入场");
    expect(binding.blocks.map((b) => b.kind)).toEqual(["binding"]);
    expect(binding.offerPasskeySetup).toBe(false);
    expect(binding.accountMenu).toEqual({ tabs: [], logoutLabel: "退出登录" });

    // Billing while unbound: the bill shows, but only binding is offered, never a checkout that would be refused.
    const liveUnbound = renderShopPage({
      locale: "zh",
      head: HEAD,
      signedIn: true,
      needsBinding: true,
      shopBills: true,
      identityBindingRequired: true,
      checkoutGeo: false,
      liveBill: { billingInputs: { playerId: "p1", billingSnapshot: { version: 1 } } },
      settledReceipt: null,
    });
    expect(liveUnbound.resource).toBe("计费中");
    expect(liveUnbound.blocks.map((b) => b.kind)).toEqual(["binding", "bill"]);
    expect(liveUnbound.footer).toBeUndefined();
    expect(liveUnbound.accountMenu).toEqual({ tabs: [], logoutLabel: "退出登录" });

    const disabled = renderShopPage({
      locale: "zh",
      head: HEAD,
      signedIn: true,
      needsBinding: false,
      disabled: true,
      shopBills: true,
      checkoutGeo: false,
      liveBill: null,
      settledReceipt: null,
    });
    expect(disabled.blocks.map((b) => b.id)).toEqual(["disabled"]);
    expect(disabled.offerPasskeySetup).toBe(false);
    expect(disabled.accountMenu).toEqual({ tabs: [], logoutLabel: "退出登录" });

    const live = renderShopPage({
      locale: "zh",
      head: HEAD,
      signedIn: true,
      needsBinding: false,
      shopBills: true,
      checkoutGeo: true,
      liveBill: { billingInputs: { playerId: "p1", billingSnapshot: { version: 1 } } },
      settledReceipt: null,
    });
    expect(live.resource).toBe("计费中");
    expect(live.billingActive).toBe(true);
    expect(live.offerPasskeySetup).toBe(true);
    expect(live.accountMenu?.billingBadge).toBe("计费中");
    const liveBlock = live.blocks[0] as PageBill;
    expect(liveBlock).toMatchObject({ kind: "bill", mode: "live", timeZone: "Asia/Tokyo" });
    expect(liveBlock.billingInputs).toEqual({ playerId: "p1", billingSnapshot: { version: 1 } });
    expect(liveBlock.preview).toBeUndefined();
    expect(live.footer).toHaveLength(1);
    expect(live.footer?.[0]).toMatchObject({ kind: "button", action: "checkout.confirm", needsLocation: true });

    const settled = renderShopPage({
      locale: "zh",
      head: HEAD,
      signedIn: true,
      needsBinding: false,
      shopBills: true,
      checkoutGeo: false,
      liveBill: null,
      settledReceipt: SAMPLE_RECEIPT,
    });
    expect(settled.resource).toBe("结账成功");
    expect(settled.billingActive).toBe(false);
    expect(settled.footer).toBeUndefined();
    expect(settled.blocks[0]).toMatchObject({
      kind: "bill",
      mode: "settled",
      settledAt: SAMPLE_RECEIPT.playerSettlement.settledAt,
      balanceAfter: 76,
    });

    const empty = renderShopPage({
      locale: "zh",
      head: HEAD,
      signedIn: true,
      needsBinding: false,
      shopBills: true,
      checkoutGeo: false,
      liveBill: null,
      settledReceipt: null,
    });
    expect(empty.resource).toBe("未入场");
    expect(empty.blocks[0]).toMatchObject({ kind: "text", style: "status", icon: "scan", text: "请碰一下 NFC 或扫描机台上的二维码" });
  });

  it("renders account sheets and honors English translations", () => {
    const redeemForm = renderAccountSheetPage({
      locale: "en",
      view: "redeem",
      head: HEAD,
      checkoutGeo: false,
    });
    expect(redeemForm.title).toBe("Top up");
    expect(redeemForm.blocks[0]).toMatchObject({ kind: "input", id: "code", placeholder: "Redemption code", required: true });
    expect((redeemForm.blocks[0] as { label?: string }).label).toBeUndefined();
    expect(redeemForm.blocks[1]).toMatchObject({ kind: "button", action: "redeem.submit", collect: ["code"] });

    const redeemDone = renderAccountSheetPage({
      locale: "en",
      view: "redeem",
      head: HEAD,
      checkoutGeo: false,
      recharge: { receipt: { source: "redeem", presentName: "Gift", items: [] } },
    });
    expect(redeemDone.blocks[0]).toMatchObject({ icon: "success", text: "Redeemed successfully", detail: "Added to your account" });

    const historyList = renderAccountSheetPage({
      locale: "en",
      view: "history",
      head: HEAD,
      checkoutGeo: false,
      now: new Date("2026-10-02T12:00:00.000Z"),
      history: {
        records: [
          {
            id: "co-1",
            subtotal: 24,
            total: 18.5,
            settledAt: "2026-10-02T03:00:00.000Z",
            startedAt: "2026-10-02T02:00:00.000Z",
            endedAt: "2026-10-02T03:00:00.000Z",
            sessionCount: 1,
            paymentMethod: null,
          },
          {
            id: "co-2",
            subtotal: 48,
            total: 48,
            settledAt: "2026-10-01T16:00:00.000Z",
            startedAt: "2026-10-01T13:00:00.000Z",
            endedAt: "2026-10-01T16:00:00.000Z",
            sessionCount: 2,
            paymentMethod: "wechat",
          },
          {
            id: "co-3",
            subtotal: 30,
            total: 30,
            settledAt: "2026-10-01T15:05:00.000Z",
            startedAt: "2026-10-01T13:00:00.000Z",
            endedAt: "2026-10-01T14:30:00.000Z",
            sessionCount: 1,
            paymentMethod: null,
          },
          {
            id: "co-4",
            subtotal: 15,
            total: 15,
            settledAt: "2025-12-31T09:40:00.000Z",
            startedAt: null,
            endedAt: null,
            sessionCount: 0,
            paymentMethod: "alipay",
          },
        ],
        nextOffset: 20,
      },
    });
    expect(historyList.title).toBe("History");
    const listBlock = historyList.blocks[0] as PageList;
    expect(listBlock).toMatchObject({
      kind: "list",
      emptyText: "No settled bills yet",
      emptyIcon: "receipt",
      moreLabel: "Load more",
      moreTarget: { view: "history", cursor: "20" },
    });
    expect(listBlock.items).toEqual([
      {
        id: "co-1",
        group: "Oct 2",
        title: "11:00 – 12:00",
        titleMeta: "1h",
        subtitle: "Wallet",
        trailing: "18.50",
        trailingStrikethrough: "24.00",
        open: { view: "history", item: "co-1" },
      },
      {
        id: "co-2",
        group: "Oct 2",
        title: "10-01 22:00 – 01:00",
        titleMeta: "3h",
        subtitle: "Cashier · WeChat · 2 items",
        trailing: "48.00",
        open: { view: "history", item: "co-2" },
      },
      {
        id: "co-3",
        group: "Oct 2",
        title: "10-01 22:00 – 23:30",
        titleMeta: "1h 30m",
        subtitle: "Wallet · Settled 00:05",
        trailing: "30.00",
        open: { view: "history", item: "co-3" },
      },
      {
        id: "co-4",
        group: "Dec 31, 2025",
        title: "18:40",
        subtitle: "Cashier · Alipay",
        trailing: "15.00",
        open: { view: "history", item: "co-4" },
      },
    ]);

    const historyZh = renderAccountSheetPage({
      locale: "zh",
      view: "history",
      head: HEAD,
      checkoutGeo: false,
      now: new Date("2026-10-02T12:00:00.000Z"),
      history: {
        records: [
          {
            id: "zh-1",
            subtotal: 30,
            total: 24,
            settledAt: "2026-10-02T03:06:00.000Z",
            startedAt: "2026-10-02T01:30:00.000Z",
            endedAt: "2026-10-02T03:00:00.000Z",
            sessionCount: 2,
            paymentMethod: "wechat",
          },
          {
            id: "zh-2",
            subtotal: 15,
            total: 15,
            settledAt: "2025-12-31T09:40:00.000Z",
            startedAt: null,
            endedAt: null,
            sessionCount: 0,
            paymentMethod: null,
          },
        ],
        nextOffset: null,
      },
    });
    expect((historyZh.blocks[0] as PageList).items).toEqual([
      {
        id: "zh-1",
        group: "10月2日",
        title: "10:30 – 12:00",
        titleMeta: "1小时30分",
        subtitle: "现场收款 · 微信 · 2 项 · 结账时间 12:06",
        trailing: "24.00",
        trailingStrikethrough: "30.00",
        open: { view: "history", item: "zh-1" },
      },
      {
        id: "zh-2",
        group: "2025年12月31日",
        title: "18:40",
        subtitle: "资产结算",
        trailing: "15.00",
        open: { view: "history", item: "zh-2" },
      },
    ]);

    const historyDetail = renderAccountSheetPage({
      locale: "en",
      view: "history",
      head: HEAD,
      checkoutGeo: false,
      detailReceipt: SAMPLE_RECEIPT,
    });
    expect(historyDetail.title).toBe("Bill details");
    expect(historyDetail.backLabel).toBeUndefined();
    expect(historyDetail.blocks[0]).toMatchObject({ kind: "bill", mode: "settled" });

    const wallet = renderAccountSheetPage({
      locale: "en",
      view: "wallet",
      head: HEAD,
      checkoutGeo: false,
      holdings: [
        { id: "h-coupon", assetType: "coupon", assetName: "Free Play", assetCode: "free-play", quantity: 2 },
        { id: "h-free", assetType: "currency", assetName: "Bonus", assetCode: "free", quantity: 20 },
        { id: "h-paid", assetType: "currency", assetName: "Balance", assetCode: "paid", quantity: 80 },
        { id: "h-pass", assetType: "pass", assetName: "Monthly Pass", assetCode: "pass-1", quantity: 1 },
        { id: "h-ticket", assetType: "ticket", assetName: "Event Ticket", assetCode: "ticket-1", quantity: 3 },
      ],
    });
    expect(wallet.blocks[0]).toMatchObject({
      kind: "kv",
      items: [
        { id: "h-paid", label: "Balance", value: "80", icon: "wallet", badge: "Paid balance", badgeTone: "success" },
        { id: "h-free", label: "Bonus", value: "20", icon: "gift", badge: "Bonus balance", badgeTone: "accent" },
        { id: "h-coupon", label: "Free Play", value: "2", icon: "coupon", badge: "Coupon", badgeTone: "warning" },
        { id: "h-pass", label: "Monthly Pass", value: "1", icon: "pass", badge: "Pass", badgeTone: "purple" },
        { id: "h-ticket", label: "Event Ticket", value: "3", icon: "ticket", badge: "Ticket", badgeTone: "accent" },
      ],
    });

    const bindingsEmpty = renderAccountSheetPage({
      locale: "en",
      view: "bindings",
      head: HEAD,
      checkoutGeo: false,
      bindings: [],
    });
    expect(bindingsEmpty.title).toBe("Identity");
    expect(bindingsEmpty.blocks).toHaveLength(1);
    expect(bindingsEmpty.blocks[0]).toMatchObject({ kind: "text", text: "No linked identities" });
  });
});

async function createShopPageFixture() {
  const sqlite = new Database(":memory:");
  const migrations = resolve(import.meta.dir, "../../../migrations");
  for (const name of readdirSync(migrations).filter((file) => file.endsWith(".sql")).sort()) {
    for (const sql of splitD1MigrationStatements(readFileSync(resolve(migrations, name), "utf8"))) {
      sqlite.run(sql);
    }
  }
  sqlite.run("PRAGMA foreign_keys=OFF");
  sqlite.run("INSERT INTO users(id,role,created_at,updated_at) VALUES ('u1','user',?,?)", [NOW, NOW]);
  sqlite.run("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ('auth','u1',?,?)", [
    await sha256(TOKEN),
    new Date(Date.now() + 86_400_000).toISOString(),
  ]);
  sqlite.run(
    "INSERT INTO shops(id,public_id,name,latitude,longitude,radius_meters,created_by) VALUES ('shop','shop-code','Arcade',0,0,80,'u1')",
  );
  sqlite.run(
    "INSERT INTO shop_billing_settings(shop_id,billing_enabled,auto_register,identity_binding_required) VALUES ('shop',1,1,0)",
  );
  sqlite.run("INSERT INTO players(shop_id,id,status,created_at) VALUES ('shop','p1','active',?)", [NOW]);
  sqlite.run(
    "INSERT INTO player_identities(shop_id,subject,player_id,created_at,provider) VALUES ('shop','u1','p1',?, 'web-account')",
    [NOW],
  );
  sqlite.run("INSERT INTO asset_definitions(shop_id,type,code,name,stackable,status) VALUES ('shop','currency','paid','猫粮',1,'active')");
  sqlite.run(
    "INSERT INTO asset_holdings(shop_id,id,player_id,asset_type,asset_code,quantity) VALUES ('shop','h1','p1','currency','paid',1000000)",
  );
  sqlite.run(
    `INSERT INTO pricing_configs(shop_id,id,kind,name,enabled,status,provider_json,created_at,updated_at)
     VALUES ('shop','plan','time.priority','畅玩',1,'active',?,?,?)`,
    [
      JSON.stringify({
        id: "plan",
        timeZone: "UTC",
        rules: [
          {
            id: "all",
            label: "全天",
            priority: 0,
            timeRange: { start: "00:00", end: "00:00" },
            pricing: { unitMinutes: 60, unitPrice: 100, roundGraceMinutes: 0, priceCap: 100000 },
          },
        ],
      }),
      NOW,
      NOW,
    ],
  );
  sqlite.run(
    "INSERT INTO resource_groups(shop_id,id,name,enabled,default_pricing_config_id,created_at,updated_at) VALUES ('shop','default','默认',1,'plan',?,?)",
    [NOW, NOW],
  );
  sqlite.run("INSERT INTO machines(id,public_id,shop_id,name,hinata_url_encrypted) VALUES ('cab','cab-pub','shop','舞萌','')");
  sqlite.run(
    `INSERT INTO presents(shop_id,id,name,once_per_player,grants_json,status)
     VALUES ('shop','gift','充值礼',0,?,'active')`,
    [JSON.stringify([{ assetType: "currency", assetCode: "paid", amount: 500, mergeStrategy: "stack" }])],
  );
  sqlite.run(
    "INSERT INTO redeem_codes(shop_id,id,code,present_id,max_use_count) VALUES ('shop','rc1','GIFT-1','gift',1)",
  );

  const env = {
    DB: createD1DatabaseFromSqlite(sqlite),
    SESSION_SECRET: SECRET,
    APP_ORIGIN: "https://prism.test",
  } as unknown as Env;
  const app = createApp();
  return { sqlite, env, app };
}

describe("shop player page routes", () => {
  beforeEach(() => {
    clearShopDependenciesCache();
    clearRateLimitMemory();
  });

  it("serves shop page, account sheets, actions, scanned accountMenu, and keeps legacy /player/me intact", async () => {
    const { sqlite, env, app } = await createShopPageFixture();
    try {
      const authHeaders = { authorization: `Bearer ${TOKEN}` };

      // Unauthenticated: shop view returns signin block, sheet view requires auth
      const guestShop = await app.fetch(new Request("https://prism.test/api/v1/shops/shop-code/player/page?view=shop"), env);
      expect(guestShop.status).toBe(200);
      const guestData = ((await guestShop.json()) as { data: Page }).data;
      expect(guestData.blocks.map((b) => b.kind)).toEqual(["signin"]);
      expect(guestData.accountMenu).toBeUndefined();

      const guestSheet = await app.fetch(new Request("https://prism.test/api/v1/shops/shop-code/player/page?view=redeem"), env);
      expect(guestSheet.status).toBe(401);

      // Scanned resource page attaches accountMenu with bill tab when signed in, omits when guest
      const { ticket } = await mintResourceTicket(SECRET, "shop-code", "cab-pub");
      const guestScan = await app.fetch(
        new Request(`https://prism.test/api/v1/devices/session/page?ticket=${encodeURIComponent(ticket)}`),
        env,
      );
      expect(guestScan.status).toBe(200);
      expect(((await guestScan.json()) as { data: Page }).data.accountMenu).toBeUndefined();

      const signedScan = await app.fetch(
        new Request(`https://prism.test/api/v1/devices/session/page?ticket=${encodeURIComponent(ticket)}`, { headers: authHeaders }),
        env,
      );
      expect(signedScan.status).toBe(200);
      const scanPage = ((await signedScan.json()) as { data: Page }).data;
      expect(scanPage.accountMenu?.tabs.map((t) => t.id)).toContain("bill");

      // Active billing session + live shop page with client-side billingInputs (no server preview calculation)
      const startedAt = new Date(Date.now() - 30 * 60_000).toISOString();
      sqlite.run(
        "INSERT INTO sessions(shop_id,id,player_id,started_at,status,payment_status,pricing_config_ids_json) VALUES ('shop','s1','p1',?,'active','unpaid',?)",
        [startedAt, JSON.stringify(["plan"])],
      );

      const shopLiveRes = await app.fetch(
        new Request("https://prism.test/api/v1/shops/shop-code/player/page?view=shop", { headers: authHeaders }),
        env,
      );
      expect(shopLiveRes.status).toBe(200);
      const shopLive = ((await shopLiveRes.json()) as { data: Page }).data;
      expect(shopLive.billingActive).toBe(true);
      expect(shopLive.resource).toBe("计费中");
      expect(shopLive.accountMenu?.billingBadge).toBe("计费中");
      expect(shopLive.accountMenu?.tabs.map((t) => t.id)).toEqual(["redeem", "history", "wallet", "bindings"]);
      const liveBill = shopLive.blocks[0] as PageBill;
      expect(liveBill.kind).toBe("bill");
      expect(liveBill.mode).toBe("live");
      expect(liveBill.billingInputs?.playerId).toBe("p1");
      expect(liveBill.preview).toBeUndefined();
      expect(shopLive.footer?.[0]).toMatchObject({ kind: "button", action: "checkout.confirm" });

      // Wallet sheet shows currency holding
      const walletRes = await app.fetch(
        new Request("https://prism.test/api/v1/shops/shop-code/player/page?view=wallet", { headers: authHeaders }),
        env,
      );
      expect(walletRes.status).toBe(200);
      const walletPage = ((await walletRes.json()) as { data: Page }).data;
      expect(walletPage.title).toBe("钱包");
      expect(walletPage.blocks[0]).toMatchObject({
        kind: "kv",
        items: [{ id: "h1", label: "猫粮", value: "10000", icon: "wallet", badge: "充值余额", badgeTone: "success" }],
      });

      // Redeem invalid code -> ok: false + inline notice; valid code -> ok: true + success banner
      const badRedeem = await app.fetch(
        new Request("https://prism.test/api/v1/shops/shop-code/player/action", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ view: "redeem", operationId: crypto.randomUUID(), action: "redeem.submit", payload: { code: "NOPE" } }),
        }),
        env,
      );
      expect(badRedeem.status).toBe(200);
      const badRedeemBody = ((await badRedeem.json()) as { data: { ok: boolean; notices: unknown[]; page: Page } }).data;
      expect(badRedeemBody.ok).toBe(false);
      expect(badRedeemBody.notices.length).toBeGreaterThanOrEqual(1);
      expect(badRedeemBody.page.blocks[0]).toMatchObject({ kind: "input", id: "code" });

      const goodRedeem = await app.fetch(
        new Request("https://prism.test/api/v1/shops/shop-code/player/action", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ view: "redeem", operationId: crypto.randomUUID(), action: "redeem.submit", payload: { code: "GIFT-1" } }),
        }),
        env,
      );
      expect(goodRedeem.status).toBe(200);
      const goodRedeemBody = ((await goodRedeem.json()) as { data: { ok: boolean; page: Page } }).data;
      expect(goodRedeemBody.ok).toBe(true);
      expect(goodRedeemBody.page.blocks[0]).toMatchObject({ icon: "success", text: "兑换成功" });
      // 500 cents granted on top of the 10000 yuan held.
      expect(goodRedeemBody.page.blocks[1]).toMatchObject({
        blocks: [{ items: [{ label: "猫粮", value: "+5", badge: "现有 10005" }] }],
      });
      expect(goodRedeemBody.page.blocks[2]).toMatchObject({ items: [{ id: "item", value: "充值礼" }] });

      // Checkout confirm -> returns celebration + receipt + settled shop page without footer
      const checkoutRes = await app.fetch(
        new Request("https://prism.test/api/v1/shops/shop-code/player/action", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ view: "shop", operationId: crypto.randomUUID(), action: "checkout.confirm" }),
        }),
        env,
      );
      expect(checkoutRes.status).toBe(200);
      const checkoutBody = ((await checkoutRes.json()) as {
        data: { ok: boolean; page: Page; celebration?: { effect?: string }; receipt?: unknown };
      }).data;
      expect(checkoutBody.ok).toBe(true);
      expect(checkoutBody.celebration?.effect).toBe("checkout");
      expect(checkoutBody.receipt).toBeDefined();
      expect(checkoutBody.page.footer).toBeUndefined();
      expect(checkoutBody.page.resource).toBe("结账成功");
      expect(checkoutBody.page.blocks[0]).toMatchObject({ kind: "bill", mode: "settled" });

      // History list + drill-down detail
      const historyRes = await app.fetch(
        new Request("https://prism.test/api/v1/shops/shop-code/player/page?view=history", { headers: authHeaders }),
        env,
      );
      expect(historyRes.status).toBe(200);
      const historyPage = ((await historyRes.json()) as { data: Page }).data;
      const list = historyPage.blocks[0] as PageList;
      expect(list.kind).toBe("list");
      expect(list.items.length).toBe(1);
      const checkoutId = list.items[0]!.open!.item!;

      const detailRes = await app.fetch(
        new Request(
          `https://prism.test/api/v1/shops/shop-code/player/page?view=history&item=${encodeURIComponent(checkoutId)}`,
          { headers: authHeaders },
        ),
        env,
      );
      expect(detailRes.status).toBe(200);
      const detailPage = ((await detailRes.json()) as { data: Page }).data;
      expect(detailPage.title).toBe("账单详情");
      expect(detailPage.backLabel).toBeUndefined();
      expect(detailPage.blocks[0]).toMatchObject({ kind: "bill", mode: "settled" });

      // Bindings page & refresh action & legacy /player/me route
      const bindingsRes = await app.fetch(
        new Request("https://prism.test/api/v1/shops/shop-code/player/action", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ view: "bindings", operationId: crypto.randomUUID(), action: "page.refresh" }),
        }),
        env,
      );
      expect(bindingsRes.status).toBe(200);
      const bindingsAnswer = ((await bindingsRes.json()) as { data: { ok: boolean; page: Page } }).data;
      expect(bindingsAnswer.page.title).toBe("身份");
      expect(bindingsAnswer.page.blocks).toHaveLength(1);
      expect(bindingsAnswer.page.blocks[0]).toMatchObject({ kind: "text", text: "暂无绑定身份" });

      const legacyMe = await app.fetch(
        new Request("https://prism.test/api/v1/shops/shop-code/player/me", { headers: authHeaders }),
        env,
      );
      expect(legacyMe.status).toBe(200);
    } finally {
      sqlite.close();
    }
  });

  it("hides shop accountMenu tabs and refuses sheet views when platform binding is required but missing", async () => {
    const { sqlite, env, app } = await createShopPageFixture();
    try {
      const authHeaders = { authorization: `Bearer ${TOKEN}` };
      sqlite.run("UPDATE shop_billing_settings SET identity_binding_required = 1 WHERE shop_id = 'shop'");
      const { ticket } = await mintResourceTicket(SECRET, "shop-code", "cab-pub");

      const shopRes = await app.fetch(
        new Request("https://prism.test/api/v1/shops/shop-code/player/page?view=shop", { headers: authHeaders }),
        env,
      );
      expect(shopRes.status).toBe(200);
      const shopPage = ((await shopRes.json()) as { data: Page }).data;
      expect(shopPage.blocks.map((b) => b.kind)).toEqual(["binding"]);
      expect(shopPage.accountMenu).toEqual({ tabs: [], logoutLabel: "退出登录" });

      const scanRes = await app.fetch(
        new Request(`https://prism.test/api/v1/devices/session/page?ticket=${encodeURIComponent(ticket)}`, { headers: authHeaders }),
        env,
      );
      expect(scanRes.status).toBe(200);
      const scanPage = ((await scanRes.json()) as { data: Page }).data;
      expect(scanPage.blocks.map((b) => b.kind)).toEqual(["binding"]);
      expect(scanPage.accountMenu).toEqual({ tabs: [], logoutLabel: "退出登录" });

      for (const view of ["bill", "redeem", "history", "wallet", "bindings", "options"] as const) {
        const sheetRes = await app.fetch(
          new Request(`https://prism.test/api/v1/shops/shop-code/player/page?view=${view}`, { headers: authHeaders }),
          env,
        );
        expect(sheetRes.status).toBe(403);
        const body = (await sheetRes.json()) as { error: { code: string; notice?: { flow?: string } } };
        expect(body.error.code).toBe("PLATFORM_BINDING_REQUIRED");
        expect(body.error.notice?.flow).toBe("refresh");
      }
    } finally {
      sqlite.close();
    }
  });
  it("shows a disabled player the shop page saying so, and a billing unbound player only binding", async () => {
    const { sqlite, env, app } = await createShopPageFixture();
    try {
      const authHeaders = { authorization: `Bearer ${TOKEN}` };
      const read = async () => {
        const res = await app.fetch(
          new Request("https://prism.test/api/v1/shops/shop-code/player/page?view=shop", { headers: authHeaders }),
          env,
        );
        expect(res.status).toBe(200);
        return ((await res.json()) as { data: Page }).data;
      };

      sqlite.run("UPDATE players SET status = 'disabled' WHERE id = 'p1'");
      const disabled = await read();
      expect(disabled.blocks.map((b) => b.id)).toEqual(["disabled"]);
      expect(disabled.offerPasskeySetup).toBe(false);
      expect(disabled.accountMenu).toEqual({ tabs: [], logoutLabel: "退出登录" });

      sqlite.run("UPDATE players SET status = 'active' WHERE id = 'p1'");
      sqlite.run("UPDATE shop_billing_settings SET identity_binding_required = 1 WHERE shop_id = 'shop'");
      sqlite.run(
        "INSERT INTO sessions(shop_id,id,player_id,started_at,status,payment_status,pricing_config_ids_json) VALUES ('shop','s1','p1',?,'active','unpaid',?)",
        [new Date(Date.now() - 30 * 60_000).toISOString(), JSON.stringify(["plan"])],
      );
      const unbound = await read();
      expect(unbound.blocks.map((b) => b.kind)).toEqual(["binding", "bill"]);
      expect(unbound.footer).toBeUndefined();
      expect(unbound.accountMenu).toEqual({ tabs: [], logoutLabel: "退出登录" });
    } finally {
      sqlite.close();
    }
  });

  it("gates existing players missing required providers via the standard binding block and updates block id in all mode", async () => {
    const { sqlite, env, app } = await createShopPageFixture();
    try {
      const authHeaders = { authorization: `Bearer ${TOKEN}` };
      const { ticket } = await mintResourceTicket(SECRET, "shop-code", "cab-pub");
      sqlite.run("UPDATE shop_billing_settings SET identity_binding_required = 1 WHERE shop_id = 'shop'");
      sqlite.run(
        "INSERT INTO player_identities(shop_id,subject,player_id,created_at,provider) VALUES ('shop','10001','p1',?,'onebot')",
        [NOW],
      );
      sqlite.run(
        "INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','player.binding_policy',?,?)",
        [JSON.stringify({ providers: ["qqbot"], mode: "any" }), NOW],
      );

      const readShop = async () =>
        ((await (
          await app.fetch(
            new Request("https://prism.test/api/v1/shops/shop-code/player/page?view=shop", { headers: authHeaders }),
            env,
          )
        ).json()) as { data: Page }).data;

      const readScan = async () =>
        ((await (
          await app.fetch(
            new Request(`https://prism.test/api/v1/devices/session/page?ticket=${encodeURIComponent(ticket)}`, { headers: authHeaders }),
            env,
          )
        ).json()) as { data: Page }).data;

      expect((await readShop()).blocks).toMatchObject([{ kind: "binding", id: "binding", title: "绑定身份" }]);
      expect((await readScan()).blocks).toMatchObject([{ kind: "binding", id: "binding", title: "绑定身份" }]);

      sqlite.run(
        "UPDATE app_settings SET value_json = ?, updated_at = ? WHERE shop_id = 'shop' AND key = 'player.binding_policy'",
        [JSON.stringify({ providers: ["qqbot", "discord"], mode: "all" }), NOW],
      );

      const step1Shop = await readShop();
      expect(step1Shop.blocks).toMatchObject([
        { kind: "binding", id: "binding:qqbot,discord", title: "绑定身份" },
      ]);
      const step1Scan = await readScan();
      expect(step1Scan.blocks).toMatchObject([
        { kind: "binding", id: "binding:qqbot,discord", title: "绑定身份" },
      ]);

      // Binding qqbot transitions block id to binding:discord so the web client remounts for a fresh code.
      sqlite.run(
        "INSERT INTO player_identities(shop_id,subject,player_id,created_at,provider) VALUES ('shop','QQ_1','p1',?,'qqbot')",
        [NOW],
      );
      const step2Shop = await readShop();
      expect(step2Shop.blocks).toMatchObject([
        { kind: "binding", id: "binding:discord", title: "绑定身份" },
      ]);

      // Binding discord satisfies 'all' mode and unlocks both shop and scan pages.
      sqlite.run(
        "INSERT INTO player_identities(shop_id,subject,player_id,created_at,provider) VALUES ('shop','DC_1','p1',?,'discord')",
        [NOW],
      );
      const unlockedShop = await readShop();
      expect(unlockedShop.blocks.some((b) => b.kind === "binding")).toBe(false);
      expect(unlockedShop.accountMenu?.tabs.length).toBeGreaterThan(0);

      const unlockedScan = await readScan();
      expect(unlockedScan.blocks.some((b) => b.kind === "binding")).toBe(false);
    } finally {
      sqlite.close();
    }
  });
});

describe("recharge sheet", () => {
  const offers = [
    { id: "p50", name: "50 元余额", price: 5000, section: "余额", limit: 99 },
    { id: "pass", name: "月卡", price: 19900, section: "通行证", limit: 0 },
    { id: "p100", name: "100 元余额", price: 10000, section: "余额", limit: 1 },
  ];
  const paymentQrLinks = ["https://example.com/pay", "https://example.com/pay2"];
  const cart = [{ offer: offers[0]!, quantity: 2 }, { offer: offers[2]!, quantity: 1 }];
  const channels = [{ label: "店家商城", url: "https://example.com/store" }];
  const sheet = (recharge: Parameters<typeof renderAccountSheetPage>[0]["recharge"]) =>
    renderAccountSheetPage({ locale: "zh", view: "redeem", head: HEAD, checkoutGeo: false, recharge });
  const kinds = (page: Page) => page.blocks.map((block) => block.kind);

  it("keeps code redemption first, with tabs only when the shop sells something", () => {
    expect(kinds(sheet({}))).toEqual(["input", "button"]);
    // Without a code to be paid with there is nothing to sell.
    expect(kinds(sheet({ offers }))).toEqual(["input", "button"]);
    const page = sheet({ offers, paymentQrLinks, channels });
    expect(page.title).toBe("充值");
    expect(page.blocks[0]).toMatchObject({ selected: "code", items: [{ label: "兑换码" }, { label: "自助购买" }] });
    expect((page.blocks[0] as PageSegments).items[0]!.blocks[2]).toMatchObject({ title: "购买兑换码", items: [channels[0]] });
  });

  const find = (page: Page, id: string) => walkPageBlocks(allPageBlocks(page)).find((block) => block.id === id) as any;

  it("sends both tabs and every section at once, and leaves counting to the page", () => {
    const page = sheet({ offers, paymentQrLinks, channels });
    expect(kinds(page)).toEqual(["segments"]);
    expect(page.footer).toBeUndefined();
    const [code, store] = (page.blocks[0] as PageSegments).items;
    expect(code!.blocks.map((block) => block.kind)).toEqual(["input", "button", "links"]);
    expect(store!.blocks).toMatchObject([{ kind: "segments", id: "store-sections", selected: "all" }]);
    expect(find(page, "store-section:余额")).toMatchObject({ title: "余额", blocks: [{ kind: "row", layout: "grid", blocks: [
      { id: "offer:p50", style: "tile", title: "50 元余额", subtitle: "¥50.00" }, { id: "offer:p100" },
    ] }] });
    // One quantity for an item, however many tabs list it; what is already the player's holds none.
    expect(find(page, "qty:p50")).toMatchObject({ kind: "stepper", value: 0, max: 99, amounts: [{ unit: "cny", value: 5000 }] });
    expect([find(page, "qty:p100").max, find(page, "qty:pass").max]).toEqual([1, 0]);
    const values = (held: Record<string, PageFieldValue>) => reconcileFieldValues(allPageBlocks(page), held);
    // The bar belongs to the store tab and is there once something is held.
    expect(shownFooter(page, values({}))).toEqual([]);
    expect(shownFooter(page, values({ "recharge-tabs": "store" }))).toEqual([]);
    const held = values({ "recharge-tabs": "store", "qty:p50": 2, "qty:p100": 1 });
    expect(shownFooter(page, held).map((block) => block.id)).toEqual(["gift-cart-bar"]);
    expect(shownFooter(page, { ...held, "recharge-tabs": "code" })).toEqual([]);
    expect(tallyOf(find(page, "gift-cart-total"), page, held)).toMatchObject({ title: "¥200.00", subtitle: "已选 3 件" });
    expect(find(page, "gift-checkout")).toMatchObject({
      action: "page.open", open: { view: "redeem", item: "checkout" }, collect: ["qty:p50", "qty:pass", "qty:p100"],
    });
    expect(buildButtonPayload(find(page, "gift-checkout"), allPageBlocks(page), held)).toEqual({ "qty:p50": 2, "qty:pass": 0, "qty:p100": 1 });
    expect((sheet({ item: "store", offers, paymentQrLinks }).blocks[0] as PageSegments).selected).toBe("store");
    expect(kinds(sheet({ item: "store", offers: [], paymentQrLinks }))).toEqual(["input", "button"]);
  });

  it("pays the whole cart on one step, with receipts required to submit", () => {
    const page = sheet({ item: "checkout", offers, cart, quote: "q", paymentQrLinks });
    expect(page.title).toBe("确认购买");
    expect(page.backLabel).toBe("返回选择项目");
    expect(kinds(page)).toEqual(["kv", "qr", "upload"]);
    expect(page.blocks[0]).toMatchObject({ items: [
      { label: "50 元余额 × 2", value: "¥100.00" }, { label: "100 元余额 × 1", value: "¥100.00" }, { label: "合计", value: "¥200.00" },
    ] });
    // A link that names no app is only numbered; picking between codes is the client's, one block for all of them.
    expect(page.blocks[1]).toMatchObject({
      id: "payment-qr",
      items: [{ label: "收款码 1", value: "https://example.com/pay" }, { label: "收款码 2", value: "https://example.com/pay2" }],
    });
    expect(page.blocks[2]).toMatchObject({ id: "proofs", name: "proofs", required: true, maxFiles: 4 });
    const codes = (links: string[]) =>
      (sheet({ item: "checkout", offers, cart, paymentQrLinks: links }).blocks[1] as { items: Array<{ label: string; color?: string }> }).items;
    expect(codes(["wxp://f2f0example", "https://qr.alipay.com/example"]).map((item) => item.label)).toEqual(["微信", "支付宝"]);
    expect(codes(["https://payapp.weixin.qq.com/a", "alipays://platformapi/a", "weixin://wxpay/b", "https://alipay.com.example.com/c"]).map((item) => item.label))
      .toEqual(["微信 1", "支付宝", "微信 2", "收款码 4"]);
    expect(codes(["https://example.com/pay"]).map((item) => item.label)).toEqual(["收款码"]);
    // The app's brand colour rides along; a code that names no app has none.
    expect(codes(["wxp://f2f0example", "https://qr.alipay.com/example", "https://example.com/pay"]).map((item) => item.color))
      .toEqual(["#07c160", "#1677ff", undefined]);
    // What is being paid for goes with the receipts.
    expect(page.footer).toMatchObject([{ kind: "button", action: "gift.purchase", collect: ["proofs"],
      payload: { quote: "q", "qty:p50": 2, "qty:p100": 1 } }]);
    expect(sheet({ item: "checkout", offers, paymentQrLinks }).blocks[0]).toMatchObject({ style: "status", text: "购物车还是空的" });
  });

  it("ends redeeming and buying on one receipt that says what came in and what is held now", () => {
    const items = [
      { assetType: "currency", assetCode: "paid", name: "充值余额", quantity: 50, owned: 150 },
      { assetType: "pass", assetCode: "night", name: "夜场月卡", quantity: 1, owned: null },
    ];
    const bought = sheet({ receipt: { source: "purchase", presentName: "50 元余额", price: 5000, orderId: "o1", items } });
    const redeemed = sheet({ receipt: { source: "redeem", presentName: "50 元余额", items } });
    for (const page of [bought, redeemed]) {
      expect(page.blocks.map((block) => block.id)).toEqual(["receipt-status", "receipt-grants", "receipt-details"]);
      expect(page.blocks[1]).toMatchObject({
        title: "本次到账",
        blocks: [{ items: [
          { label: "充值余额", value: "+50", badge: "现有 150", icon: "wallet" },
          { label: "夜场月卡", value: "+1", badge: "尚未生效", icon: "pass" },
        ] }],
      });
      expect(page.footer).toMatchObject([{ kind: "button", action: "sheet.close", label: "完成" }]);
      expect(page.hidesBack).toBe(true);
    }
    expect(bought.blocks[0]).toMatchObject({ style: "status", icon: "success", text: "充值成功" });
    expect(redeemed.blocks[0]).toMatchObject({ style: "status", icon: "success", text: "兑换成功" });
    expect(bought.blocks[2]).toMatchObject({ items: [{ value: "50 元余额" }, { value: "¥50.00" }, { value: "o1" }] });
    expect(redeemed.blocks[2]).toMatchObject({ items: [{ value: "50 元余额" }] });
    expect((redeemed.blocks[2] as { items: unknown[] }).items).toHaveLength(1);
  });
});

describe("self-service purchase through the page action", () => {
  beforeEach(() => {
    clearShopDependenciesCache();
    clearRateLimitMemory();
  });

  it("serves the store, grants on submit and keeps the confirm step when refused", async () => {
    const { sqlite, env, app } = await createShopPageFixture();
    try {
      sqlite.run(
        "INSERT INTO self_service_gift_offers(shop_id,present_id,enabled,price,section,sort_order) VALUES ('shop','gift',1,5000,'余额',0)",
      );
      sqlite.run("INSERT INTO app_settings(shop_id,key,value_json,updated_at) VALUES ('shop','store.payment_qr_links','[\"https://example.com/pay\"]',?)", [NOW]);
      const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
      const read = async (query: string) =>
        ((await (await app.fetch(new Request(`https://prism.test/api/v1/shops/shop-code/player/page?${query}`, { headers }), env)).json()) as { data: Page }).data;
      const press = async (payload: Record<string, unknown>, operationId: string = crypto.randomUUID(), action = "gift.purchase") => {
        const response = await app.fetch(new Request("https://prism.test/api/v1/shops/shop-code/player/action", {
          method: "POST", headers,
          body: JSON.stringify({ view: "redeem", operationId, action, payload }),
        }), env);
        expect(response.status).toBe(200);
        return ((await response.json()) as { data: { ok: boolean; page: Page; notices: Array<{ code: string }> } }).data;
      };

      const store = await read("view=redeem&item=store");
      expect(store.blocks.map((block) => block.kind)).toEqual(["segments"]);
      // The quantities come with the read of the checkout step: nothing was sent as they changed.
      const query = `view=redeem&item=checkout&values=${encodeURIComponent(JSON.stringify({ "qty:gift": 2 }))}`;
      const checkout = await read(query);
      expect(checkout.blocks.map((block) => block.kind)).toEqual(["kv", "qr", "upload"]);
      expect((await read("view=redeem&item=checkout&values=nonsense")).blocks[0]).toMatchObject({ style: "status", text: "购物车还是空的" });
      const payloadOf = (page: Page) => (page.footer![0] as unknown as { payload: Record<string, unknown> }).payload;

      const images = ["data:image/png;base64,YQ==", "data:image/png;base64,Yg=="];
      const proofs: string[] = [];
      for (const proof of images) {
        const uploaded = await app.fetch(new Request("https://prism.test/api/v1/shops/shop-code/player/proof-uploads", {
          method: "POST", headers, body: JSON.stringify({ proof }),
        }), env);
        expect(uploaded.status).toBe(201);
        proofs.push(((await uploaded.json()) as { data: { key: string } }).data.key);
      }
      expect(checkout.blocks[2]).toMatchObject({ uploadUrl: "/api/v1/shops/shop-code/player/proof-uploads" });
      // A price changed under the player: nothing is bought at a sum they did not see.
      sqlite.run("UPDATE self_service_gift_offers SET price=6000");
      const stale = await press({ ...payloadOf(checkout), proofs });
      expect(stale.notices.map((item) => item.code)).toEqual(["GIFT_CART_CHANGED"]);
      expect(stale.page.blocks[0]).toMatchObject({ items: [{ value: "¥120.00" }, { label: "合计", value: "¥120.00" }] });

      const payload = { ...payloadOf(stale.page), proofs };
      const operationId = crypto.randomUUID();
      const granted = await press(payload, operationId);
      expect(granted.ok).toBe(true);
      expect(granted.page.blocks[0]).toMatchObject({ icon: "success", text: "充值成功" });
      expect(granted.page.blocks[1]).toMatchObject({ blocks: [{ items: [{ value: "+10", badge: "现有 10010" }] }] });
      expect(granted.page.blocks[2]).toMatchObject({ items: [{ value: expect.stringContaining("×2") }, { value: "¥120.00" }, {}] });
      // The same operation again answers the same receipt without granting twice.
      expect((await press(payload, operationId)).page.blocks).toEqual(granted.page.blocks);
      expect(sqlite.query("SELECT data FROM self_service_gift_order_proofs ORDER BY position").all()).toEqual(images.map((data) => ({ data })));
      // The record names the order; the pictures are read from it, not kept in the event.
      expect(sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE name LIKE 'gift.%' AND payload_json LIKE '%base64%'").get()).toEqual({ n: 0 });
      // A client that does not know `sheet.close` sends it: it gets the form back, not an error.
      const closed = await app.fetch(new Request("https://prism.test/api/v1/shops/shop-code/player/action", {
        method: "POST", headers,
        body: JSON.stringify({ view: "redeem", operationId: crypto.randomUUID(), action: "sheet.close" }),
      }), env);
      expect(((await closed.json()) as { data: { ok: boolean; page: Page } }).data.page.blocks.map((block) => block.kind))
        .toEqual(["segments"]);
      expect(sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE name='gift.purchased'").get()).toEqual({ n: 1 });

      // A once-only item already claimed is in no cart: its checkout is empty.
      sqlite.run("UPDATE presents SET once_per_player=1 WHERE id='gift'");
      const refused = await press(payload);
      expect(refused.ok).toBe(false);
      expect(refused.notices.map((item) => item.code)).toEqual(["GIFT_CART_EMPTY"]);
      expect(refused.page.blocks[0]).toMatchObject({ style: "status", text: "购物车还是空的" });
    } finally {
      sqlite.close();
    }
  });
});

it("manages a shop-wide model as owner, redacts and retains its key, and keeps store review separate", async () => {
  clearShopDependenciesCache();
  const { sqlite, env, app } = await createShopPageFixture();
  try {
    sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role,created_at) VALUES ('model-owner','shop','u1','owner',?)", [NOW]);
    const request = (path: string, method = "GET", body?: unknown) => app.fetch(new Request(`https://prism.test/api/v1/shops/shop-code/staff/${path}`, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    const model = { endpoint: "https://model.example/v1/chat/completions", model: "vision", apiKey: "secret" };
    const normalizedModel = {
      endpoint: "https://model.example/v1",
      model: "vision",
      apiKey: "secret",
      maxTokens: 32768,
      contextWindow: 262144,
    };
    expect((await request("model", "PUT", { model })).status).toBe(200);
    const read = await request("model");
    const text = await read.text();
    expect(text).not.toContain("secret");
    expect(JSON.parse(text).data.model).toEqual({ ...normalizedModel, apiKey: "" });
    expect((await request("model", "PUT", { model: { ...normalizedModel, model: "vision-2", apiKey: "" } })).status).toBe(200);
    const saved = sqlite.query<{ value_json: string }, []>("SELECT value_json FROM app_settings WHERE shop_id='shop' AND key='ai.model'").get();
    expect(JSON.parse(saved!.value_json)).toEqual({ ...normalizedModel, model: "vision-2" });
    const store = await (await request("gift-store")).json() as { data: { modelConfigured: boolean; proofVerificationEnabled: boolean } };
    expect(store.data).toMatchObject({ modelConfigured: true, proofVerificationEnabled: true });
    expect((await request("model", "PUT", { model: null })).status).toBe(200);
    const disconnected = await (await request("gift-store")).json() as { data: { modelConfigured: boolean; proofVerificationEnabled: boolean } };
    expect(disconnected.data).toMatchObject({ modelConfigured: false, proofVerificationEnabled: true });
    expect((await request("model", "PUT", { model })).status).toBe(200);
    expect((await request("gift-store", "POST", { offers: [], proofVerificationEnabled: false })).status).toBe(200);
    expect((await (await request("model")).json() as { data: { model: unknown } }).data.model).not.toBeNull();
    expect((await request("model", "PUT", { model: null })).status).toBe(200);
    expect((await request("gift-store", "POST", { offers: [], proofVerificationEnabled: true })).status).toBe(400);
    // Revoking ownership revokes both read and write access to the connection.
    sqlite.run("UPDATE shop_members SET role='member' WHERE shop_id='shop' AND user_id='u1'");
    expect((await request("model")).status).toBe(403);
    expect((await request("model", "PUT", { model })).status).toBe(403);
    expect((await request("model/models", "POST", { endpoint: "https://model.example", apiKey: "secret" })).status).toBe(403);
    expect((await request("model/test", "POST", { endpoint: "https://model.example", model: "vision", apiKey: "secret" })).status).toBe(403);
  } finally { sqlite.close(); }
});

it("lists available models and runs quick connection tests with origin-safe saved key reuse", async () => {
  clearShopDependenciesCache();
  const { sqlite, env, app } = await createShopPageFixture();
  const mock = spyOn(globalThis, "fetch");
  try {
    sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role,created_at) VALUES ('model-tools-owner','shop','u1','owner',?)", [NOW]);
    const request = (path: string, method = "GET", body?: unknown) => app.fetch(new Request(`https://prism.test/api/v1/shops/shop-code/staff/${path}`, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);

    const seenUrls: string[] = [];
    mock.mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url.endsWith("/models")) {
        return Response.json({ data: [{ id: "deepseek-flash", owned_by: "deepseek" }, { id: "gpt-4o-mini", owned_by: "openai" }] });
      }
      return Response.json({ model: "deepseek-v4.1-flash", choices: [{ message: { content: "OK", reasoning_content: "ok" } }] });
    }, { preconnect: globalThis.fetch.preconnect }));

    // Draft fetch models & quick test before saving (root domain auto-appends /v1).
    const listed = await (await request("model/models", "POST", { endpoint: "https://ai.example.test", apiKey: "sk-test" })).json() as {
      data: { models: Array<{ id: string }>; endpoint: string };
    };
    expect(listed.data.endpoint).toBe("https://ai.example.test/v1/models");
    expect(listed.data.models.map((item) => item.id)).toEqual(["deepseek-flash", "gpt-4o-mini"]);

    const tested = await (await request("model/test", "POST", { endpoint: "https://ai.example.test", model: "deepseek-flash", apiKey: "sk-test" })).json() as {
      data: { result: { ok: boolean; model: string; reply: string; endpoint: string; latencyMs: number } };
    };
    expect(tested.data.result).toMatchObject({
      ok: true,
      model: "deepseek-v4.1-flash",
      reply: "OK",
      endpoint: "https://ai.example.test/v1/chat/completions",
    });

    // Save normalized base URL, then reuse saved key on same origin, and refuse on different origin.
    expect((await request("model", "PUT", { model: { endpoint: "https://ai.example.test", model: "deepseek-flash", apiKey: "sk-saved" } })).status).toBe(200);
    expect((await request("model/models", "POST", { endpoint: "https://ai.example.test/v1" })).status).toBe(200);
    expect((await request("model/test", "POST", { endpoint: "https://ai.example.test/v1", model: "deepseek-flash" })).status).toBe(200);
    expect((await request("model/models", "POST", { endpoint: "https://evil.example.test" })).status).toBe(400);
    expect((await request("model/test", "POST", { endpoint: "https://evil.example.test", model: "deepseek-flash" })).status).toBe(400);
    expect(seenUrls.every((url) => url.startsWith("https://ai.example.test/"))).toBe(true);
  } finally { mock.mockRestore(); sqlite.close(); }
});

it("tests receipt recognition using saved recipient rules without granting or reserving the payment", async () => {
  clearShopDependenciesCache();
  const { sqlite, env, app } = await createShopPageFixture();
  const mock = spyOn(globalThis, "fetch");
  try {
    sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role,created_at) VALUES ('test-model','shop','u1','owner',?)", [NOW]);
    const request = (path: string, method = "GET", body?: unknown) => app.fetch(new Request(`https://prism.test/api/v1/shops/shop-code/staff/${path}`, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), env);
    await request("model", "PUT", { model: { endpoint: "https://model.example/v1/chat/completions", model: "vision", apiKey: "secret" } });
    expect((await request("model/receipt-settings", "PUT", { keywords: ["月见"] })).status).toBe(200);
    expect((await (await request("model/receipt-settings")).json() as { data: unknown }).data).toEqual({ recipients: { keywords: ["月见"] }, modelConfigured: true, enabled: true });
    expect((await request("model/receipt-settings", "PUT", { enabled: false, keywords: ["月见"] })).status).toBe(200);
    expect((await request("gift-store", "POST", { offers: [] })).status).toBe(200);
    const settingsAfterProductSave = await (await request("model/receipt-settings")).json() as { data: { enabled: boolean; recipients: unknown } };
    expect(settingsAfterProductSave.data).toMatchObject({ enabled: false, recipients: { keywords: ["月见"] } });
    // The fixture shop names no zone, so it is on Asia/Shanghai: eight hours ahead of UTC all year.
    const paid = new Date(Date.now() - 60_000 + 8 * 3_600_000).toISOString().slice(0, 19);
    let recipient = "月见游戏室";
    mock.mockImplementation(Object.assign(async () => Response.json({ choices: [{ message: { content: JSON.stringify({ status: "ok", amountCents: 1000, platform: "wechat", orderNumber: "12345678901234567890", paymentTime: paid, recipient, tampering: "none", orderNumberTime: "match" }) } }] }), { preconnect: globalThis.fetch.preconnect }));
    const input = { expectedAmountCents: 1000, proof: "data:image/png;base64,YQ==" };
    const test = async () => (await (await request("model/test-receipt", "POST", input)).json() as { data: { result: { passed: boolean; reasons: string[]; extracted: { recipient: string } } } }).data.result;
    const passed = await test();
    expect(passed).toMatchObject({ passed: true, timeZone: "Asia/Shanghai" });
    expect(passed.extracted.recipient).toBe("月见游戏室");
    expect(sqlite.query("SELECT COUNT(*) AS n FROM verified_payment_receipts").get()).toEqual({ n: 0 });
    expect(sqlite.query("SELECT COUNT(*) AS n FROM shop_events WHERE name='gift.purchased'").get()).toEqual({ n: 0 });
    recipient = "其他收款方";
    expect((await test()).reasons[0]).toContain("关键词不匹配");
    recipient = "月见游戏室";
    sqlite.run("INSERT INTO verified_payment_receipts (shop_id,platform,order_number,purchase_id,amount_cents,payment_time,time_zone,created_at) VALUES ('shop','wechat','12345678901234567890','old',1000,'2026-11-29T12:00:00','UTC',?)", [NOW]);
    expect((await test()).reasons[0]).toContain("已用于领取");
    await request("model", "PUT", { model: null });
    expect((await request("model/receipt-settings", "PUT", { enabled: true, keywords: ["不能保存"] })).status).toBe(400);
    const rejectedSettings = await (await request("model/receipt-settings")).json() as { data: { enabled: boolean; recipients: unknown } };
    expect(rejectedSettings.data).toMatchObject({ enabled: false, recipients: { keywords: ["月见"] } });
  } finally { mock.mockRestore(); sqlite.close(); }
});

it("saves store products, receiving codes, channels and review flags independently", async () => {
  clearShopDependenciesCache();
  const { sqlite, env, app } = await createShopPageFixture();
  try {
    sqlite.run("INSERT INTO shop_members(id,shop_id,user_id,role,created_at) VALUES ('store-settings-owner','shop','u1','owner',?)", [NOW]);
    sqlite.run("INSERT INTO self_service_gift_offers(shop_id,present_id,enabled,price) VALUES ('shop','gift',1,1000)");
    const save = (body: unknown) => app.fetch(new Request("https://prism.test/api/v1/shops/shop-code/staff/gift-store", {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body),
    }), env);
    expect((await save({ purchaseChannels: [{ label: "购买", url: "https://example.com/codes" }] })).status).toBe(200);
    expect(sqlite.query("SELECT price FROM self_service_gift_offers WHERE shop_id='shop'").get()).toEqual({ price: 1000 });
    expect((await save({ proofVerificationEnabled: false })).status).toBe(200);
    expect(sqlite.query("SELECT price FROM self_service_gift_offers WHERE shop_id='shop'").get()).toEqual({ price: 1000 });
    expect((await save({ paymentQrLinks: ["javascript:alert(1)"] })).status).toBe(422);
    const paymentQrLinks = ["wxp://f2f/example", "https://qr.alipay.com/example"];
    expect((await save({ paymentQrLinks })).status).toBe(200);
    expect((await save({ offers: [] })).status).toBe(200);
    expect(sqlite.query("SELECT COUNT(*) AS n FROM self_service_gift_offers WHERE shop_id='shop'").get()).toEqual({ n: 0 });
    const settings = sqlite.query<{ key: string; value_json: string }, []>("SELECT key,value_json FROM app_settings WHERE shop_id='shop' AND key LIKE 'store.%' ORDER BY key").all();
    expect(settings.map(row => [row.key, JSON.parse(row.value_json)])).toEqual([
      ["store.payment_qr_links", paymentQrLinks], ["store.proof_verification", false],
      ["store.recharge_channels", [{ label: "购买", url: "https://example.com/codes" }]],
    ]);
    expect((await save({})).status).toBe(422);
  } finally { sqlite.close(); }
});
