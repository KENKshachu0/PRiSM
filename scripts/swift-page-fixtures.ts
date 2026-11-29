/**
 * Scanned pages for the App Clip's native checks (hinata_go test/native). Every page is made by the
 * server's own `renderPage`, so the checks decode and act on exactly what the platform sends: when
 * the page changes shape and the Swift models do not follow, they fail. Regenerate after changing
 * the page:
 *
 *   bun scripts/swift-page-fixtures.ts <hinata_go>/test/native/fixtures/prism-page
 *
 * All data is synthetic.
 */
import { notice, noticeCodes } from "../packages/server/src/notices";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pageCode, renderPage, type PageInput } from "../packages/server/src/resources/page";
import { checkoutCelebration } from "../packages/server/src/resources/page-blocks/bill";
import { renderBindingPromptLines, translator } from "../packages/server/src/resources/page-text";
import { pageUi } from "../packages/server/src/resources/page-ui";
import { renderAccountSheetPage, renderShopPage, type ShopPageHead } from "../packages/server/src/resources/shop-page";

const outDir = process.argv[2];
if (!outDir) {
  console.error("usage: bun scripts/swift-page-fixtures.ts <outDir>");
  process.exit(2);
}

const none = { power: false, climate: false, card: false, coin: false, door: false, table: false };
const on = (...names: Array<keyof typeof none>) => ({ ...none, ...Object.fromEntries(names.map((name) => [name, true])) });
const base: PageInput = {
  locale: "zh",
  head: { shop: "Store", shopCode: "store", heroUrl: "/api/v1/shops/store/hero?v=abc123", resource: "Device", publicId: "device" },
  billingActive: false, capabilities: none, billed: false, cardCapture: false,
  geo: { checkin: false, machine: false }, signedIn: true, gate: "ready", billing: null, power: null,
  climate: null, coinFull: false, ioWaiting: false, table: null,
};

const plan = {
  id: "fee", kind: "charge.fixed", name: "入场费", enabled: true, status: "active",
  provider: { id: "fee", label: "入场费", amount: 12 },
};
const billing = {
  rules: { source: { kind: "resource" }, timeZone: "Asia/Tokyo", plans: [{ role: "resource", config: plan }], caps: { unsettled: 0, plans: [], shared: [] } },
  preview: {
    pricingConfigId: "fee", planName: "入场费", changed: true, revision: "rev-1",
    started: [{ planId: "fee", planName: "入场费" }], stopped: [], kept: [],
  },
};
const climate = {
  mode: "off", modes: ["off", "cool", "heat", "dry", "fan_only", "auto"], temperature: 26, currentTemperature: 28.5,
  minTemperature: 16, maxTemperature: 30, temperatureStep: 1, fanMode: "auto", fanModes: ["auto", "low", "high"],
};
const seat = (name: string, mine: boolean) => ({ name, mine, playing: false });

const scenes: Record<string, Partial<PageInput>> = {
  signin: { capabilities: on("card"), signedIn: false },
  shop: { capabilities: { ...none, shop: true }, shop: { products: [
    { id: "water", name: "水", costs: [{ assetType: "item", assetCode: "ticket", quantity: 1 }], delivery: { kind: "physical", instructions: "冰箱自取" } },
    { id: "coupon", name: "券", costs: [{ assetType: "currency", assetCode: "balance", quantity: 2 }], delivery: { kind: "virtual", assets: [{ assetType: "item", assetCode: "coupon", quantity: 1 }] } },
  ] } },
  empty: {},
  disabled: { capabilities: on("coin"), gate: "disabled" },
  binding: { capabilities: on("card", "door"), gate: "binding" },
  entryDoor: { capabilities: on("door"), gate: "entry", geo: { checkin: true, machine: false }, billing },
  entryError: { capabilities: on("door"), gate: "entry", billing: { error: { message: "没有配置计费" } } },
  door: { capabilities: on("door"), geo: { checkin: true, machine: false }, billingActive: true },
  doorCardsCoin: { capabilities: on("door", "card", "coin"), billingActive: true },
  cards: { capabilities: on("card") },
  cardsCapture: { capabilities: on("card", "coin"), cardCapture: true },
  coinFull: { capabilities: on("coin"), coinFull: true },
  ioWaiting: { capabilities: on("card", "coin"), ioWaiting: true },
  tableEmpty: { capabilities: on("table"), table: { capacity: 4, seats: [] } },
  tableMine: { capabilities: on("table"), table: { capacity: 4, seats: [seat("Player", true)] } },
  climate: { capabilities: on("climate"), climate },
  climateOnSite: { capabilities: on("climate"), climate, geo: { checkin: false, machine: true } },
  climateUnknown: { capabilities: on("climate") },
  powerOff: { capabilities: on("power"), power: "off" },
  powerOn: { capabilities: on("power"), power: "on" },
};

const shopCart = [{ productId: "water", quantity: 2 }, { productId: "coupon", quantity: 1 }];
scenes.shopPicked = { ...scenes.shop, shopCart };
scenes.shopCart = { ...scenes.shop, shopView: "cart", shopCart, shopQuote: "fixture-quote" };
scenes.shopCartGone = { ...scenes.shop, shopView: "cart", shopCart: [{ productId: "gone", quantity: 1 }] };
scenes.shopReceipt = { ...scenes.shop, shopView: "receipt", shopOrder: [
  { quantity: 2, product: { id: "water", name: "水", costs: [{ assetType: "item", assetCode: "ticket", quantity: 2 }], delivery: { kind: "physical", instructions: "请从右侧冰箱自行取走" } } },
  { quantity: 1, product: { id: "coupon", name: "优惠券", costs: [{ assetType: "currency", assetCode: "paid", quantity: 10 }], delivery: { kind: "virtual", assets: [{ assetType: "item", assetCode: "coupon", quantity: 1 }] } } },
] };
const pages = Object.fromEntries(Object.entries(scenes).map(([name, input]) => [name, renderPage({ ...base, ...input })]));

// No page of the platform's own uses every component yet, so this one does.
pages.components = {
  ...renderPage(base),
  offerPasskeySetup: true,
  blocks: [
    pageUi.banner("banner", "请确认时段后提交", { level: "warning", title: "提示" }),
    pageUi.section("section", [
      pageUi.kv("kv", [{ label: "当前状态", value: "可预约", tone: "success" }]),
      pageUi.divider("divider"),
      pageUi.image("image", "/assets/event.png", { alt: "活动", aspectRatio: 1.78 }),
      pageUi.text("caption", "小字说明", { style: "caption" }),
      pageUi.select("slot", [{ value: "a", label: "14:00" }, { value: "full", label: "15:00", disabled: true }], { required: true }),
      pageUi.input("pin", { name: "code", inputType: "number", maxLength: 4, required: true }),
      pageUi.toggle("remind", "到期提醒", { defaultValue: true }),
      pageUi.consent("agree", "我已阅读说明"),
    ], { title: "预约", style: "card" }),
    pageUi.row("row", [
      pageUi.button("cancel", "释放", "booking.cancel", { style: "destructive" }),
      pageUi.button("submit", "确认预约", "booking.create", {
        style: "primary", requires: "agree", collect: ["slot", "pin", "remind"], payload: { remind: false, plan: "vip" },
        confirm: { title: "确认预约", body: "提交后将锁定名额", confirmLabel: "确认", cancelLabel: "取消" },
      }),
    ]),
  ],
};

const shopHead: ShopPageHead = {
  shop: "Store",
  shopCode: "store",
  heroUrl: "/api/v1/shops/store/hero?v=abc123",
  timeZone: "Asia/Tokyo",
};

const sampleReceipt = {
  playerSettlement: { total: 24, settledAt: "2026-10-02T03:00:00.000Z" },
  timeline: {
    tracks: [{ id: "fee", name: "入场费", lane: 0, color: 0, startedAt: "2026-10-02T02:00:00.000Z", endedAt: "2026-10-02T03:00:00.000Z" }],
    events: [],
    totals: [{ name: "入场费", amount: 24 }],
  },
  wallet: { balanceAfter: 76 },
  chargeItems: [{ id: "c1", label: "入场费", amount: 24 }],
  adjustments: [],
};

const rechargeOffers = [
  { id: "p50", name: "50 元余额", price: 5000, section: "余额充值", limit: 99 },
  { id: "p100", name: "100 元余额", price: 10000, section: "余额充值", limit: 99 },
  { id: "pass", name: "月卡", price: 19900, section: "通行证", limit: 0 },
];
const paymentQrLinks = ["wxp://f2f0example", "https://qr.alipay.com/example"];
const rechargeCart = [{ offer: rechargeOffers[0]!, quantity: 2 }, { offer: rechargeOffers[1]!, quantity: 1 }];
const rechargeItems = [{ assetType: "currency", assetCode: "paid", name: "充值余额", quantity: 50, owned: 150 }];
const rechargeSheet = (recharge: NonNullable<Parameters<typeof renderAccountSheetPage>[0]["recharge"]>) =>
  renderAccountSheetPage({ locale: "zh", view: "redeem", head: shopHead, checkoutGeo: false, recharge });

const shopPages = {
  shopSignIn: renderShopPage({ locale: "zh", head: shopHead, signedIn: false, needsBinding: false, shopBills: true, checkoutGeo: false, liveBill: null, settledReceipt: null }),
  shopBinding: renderShopPage({ locale: "zh", head: shopHead, signedIn: true, needsBinding: true, shopBills: true, identityBindingRequired: true, checkoutGeo: false, liveBill: null, settledReceipt: null }),
  shopLive: renderShopPage({ locale: "zh", head: shopHead, signedIn: true, needsBinding: false, shopBills: true, checkoutGeo: true, liveBill: { billingInputs: { playerId: "p1", billingSnapshot: { version: 1, players: [] } } }, settledReceipt: null }),
  shopLivePreview: renderShopPage({ locale: "zh", head: shopHead, signedIn: true, needsBinding: false, shopBills: true, checkoutGeo: false, liveBill: { preview: { settlementPreview: { total: 12 }, chargeItems: [{ id: "c1", label: "入场费", amount: 12 }], adjustments: [] } }, settledReceipt: null }),
  shopSettled: renderShopPage({ locale: "zh", head: shopHead, signedIn: true, needsBinding: false, shopBills: true, checkoutGeo: false, liveBill: null, settledReceipt: sampleReceipt }),
  shopEmpty: renderShopPage({ locale: "zh", head: shopHead, signedIn: true, needsBinding: false, shopBills: true, checkoutGeo: false, liveBill: null, settledReceipt: null }),
  billSheet: renderAccountSheetPage({ locale: "zh", view: "bill", head: shopHead, checkoutGeo: true, liveBill: { preview: { settlementPreview: { total: 12 }, chargeItems: [{ id: "c1", label: "入场费", amount: 12 }], adjustments: [] } } }),
  redeemForm: renderAccountSheetPage({ locale: "zh", view: "redeem", head: shopHead, checkoutGeo: false }),
  redeemDone: rechargeSheet({ receipt: { source: "redeem", presentName: "50 元余额", items: rechargeItems } }),
  rechargeCode: rechargeSheet({ offers: rechargeOffers, paymentQrLinks, channels: [{ label: "店家商城", url: "https://example.com/store" }] }),
  rechargeStore: rechargeSheet({ item: "store", offers: rechargeOffers, paymentQrLinks }),
  rechargePicked: rechargeSheet({ item: "store", offers: rechargeOffers, paymentQrLinks, cart: rechargeCart }),
  rechargeCheckout: rechargeSheet({ item: "checkout", offers: rechargeOffers, paymentQrLinks, cart: rechargeCart, quote: "fixture-quote" }),
  rechargeDone: rechargeSheet({ receipt: { source: "purchase", presentName: "50 元余额", price: 5000, orderId: "6f1c2e0a-0000-4000-8000-000000000001", items: rechargeItems } }),
  historyList: renderAccountSheetPage({
    locale: "zh",
    view: "history",
    head: shopHead,
    checkoutGeo: false,
    now: new Date("2026-10-02T12:00:00.000Z"),
    history: {
      records: [
        {
          id: "co-1",
          subtotal: 30,
          total: 24,
          settledAt: "2026-10-02T03:00:00.000Z",
          startedAt: "2026-10-02T02:00:00.000Z",
          endedAt: "2026-10-02T03:00:00.000Z",
          sessionCount: 1,
          paymentMethod: null,
        },
        {
          id: "co-2",
          subtotal: 36,
          total: 36,
          settledAt: "2026-10-01T12:00:00.000Z",
          startedAt: "2026-10-01T10:30:00.000Z",
          endedAt: "2026-10-01T12:00:00.000Z",
          sessionCount: 2,
          paymentMethod: "wechat",
        },
      ],
      nextOffset: 20,
    },
  }),
  historyDetail: renderAccountSheetPage({ locale: "zh", view: "history", head: shopHead, checkoutGeo: false, detailReceipt: sampleReceipt }),
  wallet: renderAccountSheetPage({
    locale: "zh",
    view: "wallet",
    head: shopHead,
    checkoutGeo: false,
    holdings: [
      { id: "h-coupon", assetType: "coupon", assetName: "免费畅玩券", assetCode: "free-play", quantity: 2 },
      { id: "h-free", assetType: "currency", assetName: "赠送余额", assetCode: "free", quantity: 20 },
      { id: "h-paid", assetType: "currency", assetName: "储值余额", assetCode: "paid", quantity: 76 },
      { id: "h-pass", assetType: "pass", assetName: "月度通行证", assetCode: "monthly-pass", quantity: 1 },
      { id: "h-ticket", assetType: "ticket", assetName: "活动票券", assetCode: "event-ticket", quantity: 3 },
    ],
  }),
  bindings: renderAccountSheetPage({ locale: "zh", view: "bindings", head: shopHead, checkoutGeo: false, bindings: [{ playerId: "p1", provider: "onebot", subject: "123456", displayName: "Player", verifiedAt: "2026-10-02T01:00:00.000Z" }] }),
};

mkdirSync(resolve(outDir), { recursive: true });
const binding = { code: "ABC12345", expiresAt: new Date(Date.now() + 3_600_000).toISOString(), lines: renderBindingPromptLines("zh", null, "ABC12345") };
const code = pageCode("zh", { temporaryPassword: "12345678", expiresAt: "2999-01-01T00:00:00Z" });
const celebration = checkoutCelebration(translator("zh"));
const notices = Object.fromEntries(noticeCodes().map((code) => [code, notice(code, "zh")]));
const noticesEn = Object.fromEntries(noticeCodes().map((code) => [code, notice(code, "en")]));
const staffOnly = new Set(["REDEEM_CODE_ALREADY_EXISTS", "INVALID_REDEEM_CODE_PREFIX", "INVALID_REDEEM_CODE_WINDOW", "INVALID_REDEEM_CODE_MAX_USE_COUNT", "PLAYER_OPTION_FORBIDDEN"]);
const screenshots = noticeCodes().filter(code => !staffOnly.has(code)).map((code) => {
  const item = notice(code, "zh");
  const card = code.startsWith("CARD_") || ["COIN_FAILED", "COIN_UNKNOWN", "COIN_SKIPPED"].includes(code);
  const flowPages: Record<string, string> = {
    PLATFORM_BINDING_REQUIRED: "binding", CHECKIN_REQUIRED: "entryDoor",
    AUTHENTICATION_REQUIRED: "signin", UNAUTHORIZED: "signin",
  };
  const redeem = /^(REDEEM_CODE_|PRESENT_|INVALID_REDEEM_CODE$)/.test(code);
  const pricing = code.startsWith("PRICING_");
  if (pricing) pages[code] = renderPage({ ...base, capabilities: on("door"), gate: "entry", billing: { error: { message: item.body } } });
  return {
    code, body: item.body, display: item.display, presentation: item.presentation ?? "flow",
    page: pricing ? code : code === "CHECKIN_CONSENT_REQUIRED" ? "entryDoor" : redeem ? "redeemForm" : card ? "cardsCapture" : flowPages[code] ?? (item.presentation === "field" ? "redeemForm" : item.presentation === "control" ? "cardsCapture" : "door"),
    action: pricing || flowPages[code] ? "none" : code === "CHECKIN_CONSENT_REQUIRED" ? "consent" : redeem ? "redeem" : card ? "card" : item.presentation === "field" ? "redeem" : item.presentation === "control" ? "coin" : "door",
    notices: card && code.startsWith("COIN_") ? ["CARD_SENT", code] : [code],
  };
});
const captureBlock = pages.cardsCapture.blocks.find((block) => block.kind === "cards")!;
if (captureBlock.kind !== "cards" || !captureBlock.captureUi) throw new Error("Capture fixture is missing");
const captureUi = captureBlock.captureUi;
const captureScreenshots = [
  ["CAPTURE_STARTING", captureUi.startingText, "starting"],
  ["CAPTURE_WAITING", captureUi.waitingText, "waiting"],
  ["CAPTURE_ADDED", captureUi.outcomes.added, "added"],
  ["CAPTURE_TAKEN", captureUi.outcomes.taken, "taken"],
  ["CAPTURE_UNSUPPORTED", captureUi.outcomes.unsupported, "unsupported"],
  ["CAPTURE_EXPIRED", captureUi.outcomes.expired, "expired"],
  ["CAPTURE_LEFT_PAGE", captureUi.leftPageText, "left"],
].map(([code, body, captureStatus]) => ({
  code, body, captureStatus, page: "cardsCapture", action: "capture",
  display: "inline", presentation: "capture", notices: [],
}));
const stateScreenshots = [
  ["STATE_EMPTY", "empty"], ["STATE_DISABLED", "disabled"], ["STATE_ENTRY", "entryDoor"],
  ["STATE_ENTRY_ERROR", "entryError"], ["STATE_IO_WAITING", "ioWaiting"], ["STATE_POWER_OFF", "powerOff"],
  ["STATE_NO_CARDS", "cardsCapture"], ["STATE_CARDS_LOADING", "cardsCapture"], ["STATE_CARDS_ERROR", "cardsCapture"],
].map(([code, page]) => ({
  code, page, action: "none", display: "none", presentation: "page", notices: [],
  body: code === "STATE_NO_CARDS" ? captureBlock.empty.text : code === "STATE_CARDS_LOADING" ? captureBlock.loadingLabel
    : code === "STATE_CARDS_ERROR" ? captureBlock.loadError.title : "",
}));
const allScreenshots = [...screenshots, ...captureScreenshots, ...stateScreenshots];
writeFileSync(join(resolve(outDir), "pages.json"), `${JSON.stringify({ pages, shopPages, code, celebration, notices, noticesEn, screenshots: allScreenshots, binding }, null, 2)}\n`);
console.log(`wrote ${Object.keys(pages).length} pages and ${Object.keys(shopPages).length} shop pages to ${join(outDir, "pages.json")}`);
