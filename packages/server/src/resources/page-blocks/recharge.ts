/**
 * The recharge sheet (`view=redeem`): redeeming a code, and buying from the shop's self-service
 * store with a transfer receipt. Both end on the same receipt. Composed from preset blocks only, so the web and the App Clip show
 * the same thing and a change here reaches both.
 *
 * The tabs and the store's sections all come with one page, and the quantities are the client's: the
 * server is asked again only for `checkout`, which pays what the page sends. `item` is that, or which
 * tab to start on: `store`, or nothing for the code tab.
 */
import type { PageBlock, PageSegments } from "@prism/page-protocol";
import type { RechargeChannel } from "../recharge-channels.js";
import type { RechargeReceipt } from "../recharge-receipt.js";
import { giftCartTotal, GIFT_CART_LIMIT, PROOF_MAX_FILES, QUANTITY_PREFIX, type GiftCartLine, type SelfServiceGiftOffer } from "../self-service-gifts.js";
import type { Translate } from "../page-text.js";
import { pageUi } from "../page-ui.js";
import { cartBar, productGrid, productTile } from "./cart-store.js";
import { walletAssetVisual } from "./wallet.js";

/** The largest receipt picture a purchase takes. */
export const PROOF_MAX_BYTES = 2 * 1024 * 1024;

export type RechargeInput = {
  uploadUrl?: string;
  item?: string;
  offers?: SelfServiceGiftOffer[];
  /** At checkout: what the page sent, as it can be bought now, and the quote a purchase of it has to name. */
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

/** The store is there once there is something to sell and a code to be paid with. */
const sellable = (input: RechargeInput) => (input.paymentQrLinks?.length ? input.offers ?? [] : []);

function codeBlocks(t: Translate, input: RechargeInput): PageBlock[] {
  const channels = input.channels ?? [];
  return [
    pageUi.input("code", { name: "code", placeholder: t("兑换码"), required: true }),
    pageUi.button("redeem-submit", t("兑换"), "redeem.submit", { style: "primary", collect: ["code"] }),
    ...(channels.length
      ? [pageUi.links("recharge-channels", channels.map((channel, index) => ({ id: `channel-${index}`, ...channel })), { title: t("购买兑换码") })]
      : []),
  ];
}

const quantityId = (offer: SelfServiceGiftOffer) => `${QUANTITY_PREFIX}${offer.id}`;

function tile(t: Translate, offer: SelfServiceGiftOffer) {
  const labelled = (template: string) => t(template).replace("{name}", offer.name);
  return productTile(`offer:${offer.id}`, offer.name, offer.limit ? price(offer.price) : `${price(offer.price)} · ${t("已领取过")}`,
    pageUi.stepper(quantityId(offer), {
      name: quantityId(offer), value: 0, max: Math.min(offer.limit, GIFT_CART_LIMIT),
      addLabel: labelled("添加 {name}"), removeLabel: labelled("减少 {name}"),
      amounts: [{ unit: "cny", value: offer.price }],
    }));
}

const grid = (t: Translate, offers: SelfServiceGiftOffer[]) => productGrid(offers.map((offer) => tile(t, offer)));

/** The store's items under their sections, and the cart's total in a bar once it holds something. */
function storeTab(t: Translate, offers: SelfServiceGiftOffer[]): { blocks: PageBlock[]; footer: PageBlock[] } {
  // Sections in the order their first item appears; items keep their order within one.
  const sections = [...new Set(offers.map((offer) => offer.section.trim()))];
  const inSection = (name: string) => offers.filter((offer) => offer.section.trim() === name);
  const quantities = offers.map(quantityId);
  const blocks = sections.length === 1 ? grid(t, offers) : [pageUi.segments("store-sections", "all", [
    { id: "all", label: t("全部"), blocks: sections.map((name) =>
      pageUi.section(`store-section:${name}`, grid(t, inSection(name)), { title: name || t("其他") })) },
    ...sections.map((name) => ({ id: `section:${name}`, label: name || t("其他"), blocks: grid(t, inSection(name)) })),
  ])];
  return {
    blocks,
    // The cart counts every section's items, not only the ones on screen.
    footer: [cartBar("gift-cart-bar",
      pageUi.tally("gift-cart-total", {
        units: [{ id: "cny", template: "¥{amount}", scale: 100, decimals: 2 }], separator: " + ",
        emptyTitle: price(0), subtitle: t("已选 {count} 件"),
      }),
      pageUi.button("gift-checkout", t("去结算"), "page.open", {
        style: "primary", size: "compact", collect: quantities, open: { view: "redeem", item: "checkout" },
      }),
      { any: quantities })],
  };
}

/** The code tab, and beside it the store when the shop sells something. */
function entryPage(t: Translate, input: RechargeInput): RechargeSheet {
  const offers = sellable(input);
  if (!offers.length) return { title: t("充值"), blocks: codeBlocks(t, input) };
  return {
    title: t("充值"),
    blocks: [pageUi.segments("recharge-tabs", input.item?.startsWith("store") ? "store" : "code", [
      { id: "code", label: t("兑换码"), blocks: codeBlocks(t, input) },
      { id: "store", label: t("自助购买"), ...storeTab(t, offers) },
    ])],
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
        uploadUrl: input.uploadUrl,
        processingLabel: t("处理中…"),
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
        // What is being paid for goes with the receipts that pay for it.
        style: "primary", collect: ["proofs"],
        payload: { quote: input.quote, ...Object.fromEntries(cart.map(({ offer, quantity }) => [quantityId(offer), quantity])) },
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
  return input.item === "checkout" ? checkoutStep(t, input) : entryPage(t, input);
}
