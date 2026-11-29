/**
 * The recharge sheet (`view=redeem`): redeeming a code, and buying from the shop's self-service
 * store with a transfer receipt. Both end on the same receipt. Composed from preset blocks only, so the web and the App Clip show
 * the same thing and a change here reaches both.
 *
 * `item` says where in the sheet the player is: nothing for the code tab, `store` or
 * `store:<section>` for the items and their quantities, `checkout` for paying what is in the cart.
 */
import type { PageBlock, PageSegments } from "@prism/page-protocol";
import type { RechargeChannel } from "../recharge-channels.js";
import type { RechargeReceipt } from "../recharge-receipt.js";
import { giftCartTotal, PROOF_MAX_FILES, type GiftCartLine, type SelfServiceGiftOffer } from "../self-service-gifts.js";
import type { Translate } from "../page-text.js";
import { pageUi } from "../page-ui.js";
import { walletAssetVisual } from "./wallet.js";
import { quantityControl } from "./quantity-control.js";

/** The largest receipt picture a purchase takes. */
export const PROOF_MAX_BYTES = 2 * 1024 * 1024;

export type RechargeInput = {
  item?: string;
  offers?: SelfServiceGiftOffer[];
  /** The cart as it can be bought now, and the quote a purchase of it has to name. */
  cart?: GiftCartLine[];
  quote?: string;
  /** The shop's receiving codes; without one nothing is sold. */
  paymentQrLinks?: string[];
  channels?: RechargeChannel[];
  /** A code was just redeemed or a purchase just granted. */
  receipt?: RechargeReceipt;
};

export type RechargeSheet = { title: string; backLabel?: string; hidesBack?: boolean; blocks: PageBlock[]; footer?: PageBlock[] };

const price = (cents: number) => `¥${(cents / 100).toFixed(2)}`;

const tabs = (t: Translate, selected: "code" | "store"): PageSegments =>
  pageUi.segments("recharge-tabs", selected, [
    { id: "code", label: t("兑换码"), open: { view: "redeem" } },
    { id: "store", label: t("自助购买"), open: { view: "redeem", item: "store" } },
  ]);

/** The store is there once there is something to sell and a code to be paid with. */
const sellable = (input: RechargeInput) => (input.paymentQrLinks?.length ? input.offers ?? [] : []);

function codeTab(t: Translate, input: RechargeInput): PageBlock[] {
  const channels = input.channels ?? [];
  return [
    ...(sellable(input).length ? [tabs(t, "code")] : []),
    pageUi.input("code", { name: "code", placeholder: t("兑换码"), required: true }),
    pageUi.button("redeem-submit", t("兑换"), "redeem.submit", { style: "primary", collect: ["code"] }),
    ...(channels.length
      ? [pageUi.links("recharge-channels", channels.map((channel, index) => ({ id: `channel-${index}`, ...channel })), { title: t("购买兑换码") })]
      : []),
  ];
}

/** One item as a tile: what it is, its price, and how many of it are in the cart. */
function tile(t: Translate, offer: SelfServiceGiftOffer, quantity: number, from: string): PageBlock {
  return pageUi.section(`offer:${offer.id}`, [
    quantityControl(t, {
      id: offer.id, name: offer.name, quantity, limit: offer.limit,
      actions: { add: "gift.cart.add", remove: "gift.cart.remove" },
      // `item` keeps the player on the section they are adding from.
      payload: { presentId: offer.id, item: from },
    }),
  ], { style: "tile", title: offer.name, subtitle: offer.limit ? price(offer.price) : `${price(offer.price)} · ${t("已领取过")}` });
}

/** Two items to a row. */
const grid = (t: Translate, offers: SelfServiceGiftOffer[], cart: GiftCartLine[], from: string): PageBlock[] =>
  offers.flatMap((offer, index) => index % 2 ? [] : [pageUi.row(`store-row:${offer.id}`, offers.slice(index, index + 2).map((one) =>
    tile(t, one, cart.find((line) => line.offer.id === one.id)?.quantity ?? 0, from)), "grid")]);

function storeScreen(t: Translate, input: RechargeInput, section: string | undefined): RechargeSheet {
  const offers = sellable(input);
  if (!offers.length) {
    return { title: t("充值"), blocks: [tabs(t, "store"), pageUi.status("store-empty", "empty", t("暂无可选项目"), { level: "muted" })] };
  }
  // Sections in the order their first item appears; items keep their order within one.
  const sections = [...new Set(offers.map((offer) => offer.section.trim()))];
  const current = section !== undefined && sections.includes(section) ? section : undefined;
  const from = current === undefined ? "store" : `store:${current}`;
  const cart = input.cart ?? [];
  const inSection = (name: string) => offers.filter((offer) => offer.section.trim() === name);
  const products = current !== undefined ? grid(t, inSection(current), cart, from)
    : sections.length === 1 ? grid(t, offers, cart, from)
    : sections.map((name) => pageUi.section(`store-section:${name}`, grid(t, inSection(name), cart, from), { title: name || t("其他") }));
  const count = cart.reduce((sum, line) => sum + line.quantity, 0);
  return {
    title: t("充值"),
    blocks: [
      tabs(t, "store"),
      ...(sections.length > 1
        ? [pageUi.segments("store-sections", current === undefined ? "all" : `section:${current}`, [
            { id: "all", label: t("全部"), open: { view: "redeem", item: "store" } },
            ...sections.map((name) => ({ id: `section:${name}`, label: name || t("其他"), open: { view: "redeem", item: `store:${name}` } })),
          ])]
        : []),
      ...products,
    ],
    // The cart counts every section's items, not only the ones on screen.
    ...(count ? { footer: [pageUi.section("gift-cart-bar", [
      pageUi.row("gift-cart-bar-row", [
        pageUi.section("gift-cart-total", [], { style: "item", title: price(giftCartTotal(cart)), subtitle: t("已选 {count} 件").replace("{count}", String(count)) }),
        pageUi.button("gift-checkout", t("去结算"), "page.open", { style: "primary", size: "compact", open: { view: "redeem", item: "checkout" } }),
      ], "trailing"),
    ], { style: "card" })] } : {}),
  };
}

/** Which app a receiving link is paid with, when the link itself says so. */
function paymentApp(link: string): "微信" | "支付宝" | null {
  const url = new URL(link);
  const on = (domain: string) => url.hostname === domain || url.hostname.endsWith(`.${domain}`);
  if (["wxp:", "weixin:"].includes(url.protocol) || on("weixin.qq.com") || on("tenpay.com")) return "微信";
  if (["alipay:", "alipays:"].includes(url.protocol) || on("alipay.com")) return "支付宝";
  return null;
}

const PAYMENT_APP_COLOR = { 微信: "#07c160", 支付宝: "#1677ff" } as const;

/** The tabs over the receiving codes, in the app's colour when it is known: the app's name, numbered when two share one or the link names none. */
function paymentCodes(t: Translate, links: string[]) {
  const apps = links.map(paymentApp);
  return links.map((value, index) => {
    const app = apps[index];
    const same = apps.filter((other) => other === app).length;
    const label = app
      ? `${t(app)}${same > 1 ? ` ${apps.slice(0, index + 1).filter((other) => other === app).length}` : ""}`
      : links.length > 1 ? `${t("收款码")} ${index + 1}` : t("收款码");
    return { id: `code-${index}`, label, value, ...(app && { color: PAYMENT_APP_COLOR[app] }) };
  });
}

/** What is in the cart, where to pay its total, and the receipts that show it was paid. */
function checkoutStep(t: Translate, input: RechargeInput): RechargeSheet {
  const cart = sellable(input).length ? input.cart ?? [] : [];
  const frame = { title: t("确认购买"), backLabel: t("返回选择项目") };
  if (!cart.length) return { ...frame, blocks: [pageUi.status("gift-cart-empty", "empty", t("购物车还是空的"), { level: "muted" })] };
  return {
    ...frame,
    blocks: [
      pageUi.kv("order-summary", [
        ...cart.map(({ offer, quantity }) => ({ id: offer.id, label: `${offer.name} × ${quantity}`, value: price(offer.price * quantity) })),
        { id: "total", label: t("合计"), value: price(giftCartTotal(cart)), tone: "accent" as const },
      ]),
      pageUi.qr("payment-qr", paymentCodes(t, input.paymentQrLinks!), {
        caption: t("截图保存收款码，扫码付款后上传支付详情"),
      }),
      pageUi.upload("proofs", {
        name: "proofs",
        label: t("转账凭证"),
        hint: t("需含金额、完整订单号和支付时间；分几笔付款时每笔传一张"),
        required: true,
        maxFiles: PROOF_MAX_FILES,
        maxBytes: PROOF_MAX_BYTES,
        addLabel: t("上传转账凭证"),
        previewLabel: t("转账凭证预览"),
        removeLabel: t("移除"),
        closeLabel: t("关闭"),
        errors: {
          unsupported: t("仅支持 PNG、JPEG 或 WebP 格式图片"),
          tooLarge: t("图片过大，无法压缩上传，请换一张截图"),
          unreadable: t("读取图片失败，请重新选择"),
          tooMany: t("最多上传 {count} 张").replace("{count}", String(PROOF_MAX_FILES)),
        },
      }),
    ],
    footer: [
      pageUi.button("gift-purchase", t("提交凭证并领取"), "gift.purchase", {
        style: "primary", collect: ["proofs"], payload: { quote: input.quote },
      }),
    ],
  };
}

/** What came in and how much of it the player has now, then what it was. */
function receiptPage(t: Translate, done: RechargeReceipt): RechargeSheet {
  return {
    title: t("充值"),
    // It is done: nothing behind it has anything left to do.
    hidesBack: true,
    blocks: [
      pageUi.status("receipt-status", "success", t(done.source === "redeem" ? "兑换成功" : "充值成功"), {
        detail: t("已发放至你的账户"),
      }),
      ...(done.items.length
        ? [pageUi.section("receipt-grants", [
            pageUi.kv("receipt-items", done.items.map((item) => ({
              id: `${item.assetType}:${item.assetCode}`,
              label: item.name,
              value: `+${item.quantity}`,
              tone: "success" as const,
              icon: walletAssetVisual(item, t).icon,
              // The wallet's own figure. Nothing of it there yet means it is not usable yet.
              badge: item.owned === null ? t("尚未生效") : `${t("现有")} ${item.owned}`,
              badgeTone: "muted" as const,
            }))),
          ], { title: t("本次到账") })]
        : []),
      pageUi.kv("receipt-details", [
        { id: "item", label: t("项目"), value: done.presentName },
        ...(done.price === undefined ? [] : [{ id: "price", label: t("金额"), value: price(done.price) }]),
        ...(done.orderId === undefined ? [] : [{ id: "order", label: t("订单号"), value: done.orderId }]),
      ]),
    ],
    footer: [pageUi.button("receipt-close", t("完成"), "sheet.close", { style: "primary" })],
  };
}

export function rechargeSheet(t: Translate, input: RechargeInput): RechargeSheet {
  if (input.receipt) return receiptPage(t, input.receipt);
  const item = input.item ?? "";
  if (item === "checkout") return checkoutStep(t, input);
  if (item === "store") return storeScreen(t, input, undefined);
  if (item.startsWith("store:")) return storeScreen(t, input, item.slice("store:".length));
  return { title: t("充值"), blocks: codeTab(t, input) };
}
