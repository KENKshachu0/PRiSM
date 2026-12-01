import { assetQuantityOf, assetQuantityToNatural } from "@prism/core";
import type { PageBlock, PageButton } from "@prism/page-protocol";
import type { Locale } from "../../notices.js";
import type { PageInput } from "../page.js";
import { translator, type Translate } from "../page-text.js";
import { pageUi as ui } from "../page-ui.js";
import { cartBar, productGrid, productTile } from "./cart-store.js";
import { SHOP_CART_LIMIT, SHOP_QUANTITY_PREFIX, type ShopOrder } from "../shop-cart.js";
import type { ShopConfig } from "../capabilities/catalog.js";

type Product = ShopConfig["products"][number];
type Asset = Product["costs"][number];

/** The name a quantity is sent under, before the product's id. */
const quantityId = (productId: string) => `${SHOP_QUANTITY_PREFIX}${productId}`;
const assetKey = (asset: Asset) => JSON.stringify([asset.assetType, asset.assetCode]);

/** Stock is said once this few or fewer are left. */
const SHOP_STOCK_SHOWN = 5;
/**
 * The two screens a player moves between before redeeming, and the one bar both of them show. The bar,
 * its total and its button go by the same ids on both, so a client carries them across as it grows.
 */
const SCREENS = "shop-screens";
const BAR = "shop-bar";
const BAR_TOTAL = `${BAR}-total`;
const BAR_ACTION = `${BAR}-action`;

/**
 * The shop is the products and the cart that pays for them, then what was just redeemed. Choosing is
 * the client's alone: both screens come with the page, it counts the quantities, adds up what they
 * cost and drops the lines that reach nothing, and only redeeming sends them. How a product reaches the
 * player is said once, on the receipt, where it is what to do next.
 */
export function shopBlocks(input: PageInput): { blocks: PageBlock[]; footer: PageBlock[] } {
  const t = translator(input.locale);
  const products = input.shop!.products;
  const nameOf = (asset: Asset) => input.shopAssetNames?.[assetKey(asset)] ?? asset.assetCode;
  /** Assets as text, each taken `times` over and added up by kind. */
  const amounts = (lines: Array<{ assets: Asset[]; times: number }>) => {
    const totals = new Map<string, Asset>();
    for (const { assets, times } of lines) for (const asset of assets) {
      const total = totals.get(assetKey(asset)) ?? { ...asset, quantity: 0 };
      total.quantity += assetQuantityOf(asset.assetType, asset.quantity) * times;
      totals.set(assetKey(asset), total);
    }
    return [...totals.values()].map((a) => `${assetQuantityToNatural(a.assetType, a.quantity)} ${nameOf(a)}`).join(" + ");
  };
  const priceOf = (product: Product) => amounts([{ assets: product.costs, times: 1 }]);
  /** The price, and what is left once that is worth saying. */
  const offerOf = (product: Product) => {
    const left = input.shopStock?.[product.id];
    if (left === undefined || left > SHOP_STOCK_SHOWN) return priceOf(product);
    return `${priceOf(product)} · ${left ? t("仅剩 {count} 件").replace("{count}", String(left)) : t("已售罄")}`;
  };
  // In the order the products are listed.
  const listed = (id: string) => products.findIndex((p) => p.id === id);

  if (input.shopOrder) {
    const order = [...input.shopOrder].sort((a, b) => listed(a.product.id) - listed(b.product.id));
    return receipt(order, { t, amounts, nameOf });
  }

  /** The units a cart is added up in: each asset any product costs, in the order the products are listed. */
  const units = [...new Map(products.flatMap((p) => p.costs).map((a) => [assetKey(a), a])).values()]
    .map((asset) => ({ id: assetKey(asset), template: `{amount} ${nameOf(asset)}`, scale: assetQuantityOf(asset.assetType, 1) }));
  const tally = (id: string, subtitle: string) =>
    ui.tally(id, { units, separator: " + ", emptyTitle: t("购物车"), subtitle: t(subtitle) });
  const stepper = (product: Product): PageBlock => {
    const labelled = (template: string) => t(template).replace("{name}", product.name);
    return ui.stepper(quantityId(product.id), {
      name: quantityId(product.id), value: 0,
      // No more than is left; at none the add button is off.
      max: Math.min(SHOP_CART_LIMIT, input.shopStock?.[product.id] ?? SHOP_CART_LIMIT), addLabel: labelled("添加 {name}"), removeLabel: labelled("减少 {name}"),
      amounts: product.costs.map((asset) => ({ unit: assetKey(asset), value: assetQuantityOf(asset.assetType, asset.quantity) })),
    });
  };
  const productRow = (id: string, product: Product, swipe?: PageButton) => ui.row(id, [
    ui.section(`${id}-summary`, [], { style: "item", title: product.name, subtitle: offerOf(product) }),
    stepper(product),
  ], "trailing", swipe);

  if (!products.length) return { blocks: [ui.status("shop-empty", "waiting", t("商品准备中"))], footer: [] };
  const all = products.map((product) => quantityId(product.id));
  const show = (id: string, label: string, screen: "catalog" | "cart", opts: { style?: "primary"; size?: "compact"; icon?: "back" }) =>
    ui.button(id, label, "page.set", { ...opts, set: { field: SCREENS, value: screen } });
  const emptyStatus = ui.status("shop-cart-empty", "empty", t("购物车还是空的"));
  // Every product has its line, there while the cart holds some of it.
  const rows = products.map((product, index): PageBlock => ui.section(`cart-line-${product.id}`, [
    // The line over a row is there only while some row above it is.
    ...(index ? [ui.section(`cart-rule-${product.id}`, [ui.divider(`cart-divider-${product.id}`)], { when: { any: all.slice(0, index) } })] : []),
    productRow(`cart-row-${product.id}`, product, ui.button(`swipe-${product.id}`, t("删除"), "page.set", {
      icon: "trash", style: "destructive", set: { field: quantityId(product.id), value: 0 },
    })),
  ], { when: { any: [quantityId(product.id)] } }));

  return {
    blocks: [ui.segments(SCREENS, "catalog", [
      {
        id: "catalog", label: t("选购"),
        blocks: [ui.section("shop-catalog", productGrid(products.map((product) =>
          productTile(`product-${product.id}`, product.name, offerOf(product), stepper(product)))))],
        footer: [cartBar(BAR, tally(BAR_TOTAL, "已选 {count} 件"),
          show(BAR_ACTION, t("去结算"), "cart", { style: "primary", size: "compact" }), { any: all })],
      },
      {
        id: "cart", label: t("购物车"),
        blocks: [
          // The way back sits above the cart and at the start, where going back is looked for.
          ui.section("shop-cart-screen", [
            ui.row("shop-cart-nav", [show("shop-back", t("继续选购"), "catalog", { size: "compact", icon: "back" })], "inline"),
            ui.section("shop-basket", rows, { style: "card", title: t("购物车"), titleSize: "large" }),
          ], { when: { any: all } }),
          // Every line removed: what an empty cart shows.
          ui.section("shop-cart-emptied", [emptyStatus, show("shop-back-empty", t("继续选购"), "catalog", { style: "primary" })], { when: { none: all } }),
        ],
        // The same bar as the catalog's, grown to hold the redeem button.
        footer: [ui.section(BAR, [
          tally(BAR_TOTAL, "合计 · 共 {count} 件"),
          ui.button(BAR_ACTION, t("确认兑换"), "shop.checkout", {
            style: "primary", needsLocation: input.geo.machine, collect: all, payload: { quote: input.shopQuote },
            confirm: { title: t("确认兑换这份订单？"), body: t("将从背包扣除 {total}。"), tally: BAR_TOTAL, confirmLabel: t("确认兑换"), cancelLabel: t("再想想") },
          }),
        ], { style: "card", when: { any: all } })],
      },
    ], "screens")],
    footer: [],
  };
}

/** What was paid, then what to go and take, then what is already in the backpack. */
function receipt(order: ShopOrder, { t, amounts, nameOf }: {
  t: Translate; amounts: (lines: Array<{ assets: Asset[]; times: number }>) => string; nameOf: (asset: Asset) => string;
}): { blocks: PageBlock[]; footer: PageBlock[] } {
  /** One line of a receipt group: what it is, and how many at the end. */
  const line = (id: string, title: string, subtitle: string | undefined, quantity: string) => ui.row(`receipt-${id}`, [
    ui.section(`receipt-summary-${id}`, [], { style: "item", title, ...(subtitle ? { subtitle } : {}) }),
    ui.text(`receipt-quantity-${id}`, quantity, { style: "body" }),
  ], "trailing");
  const group = (id: string, title: string, rows: PageBlock[]) => rows.length ? [ui.section(id, rows.flatMap(
    (row, index) => [...(index ? [ui.divider(`${id}-divider-${row.id}`)] : []), row],
  ), { style: "card", subtitle: title })] : [];

  const pickup = order.flatMap(({ product, quantity }) => product.delivery.kind === "physical"
    ? [line(`pickup-${product.id}`, product.name, product.delivery.instructions || undefined, `× ${quantity}`)] : []);
  // The backpack gets assets, not products: two products may grant the same one.
  const granted = new Map<string, Asset>();
  for (const { product, quantity } of order) if (product.delivery.kind === "virtual") for (const asset of product.delivery.assets) {
    const key = JSON.stringify([asset.assetType, asset.assetCode]);
    const sum = granted.get(key) ?? { ...asset, quantity: 0 };
    sum.quantity += assetQuantityOf(asset.assetType, asset.quantity) * quantity;
    granted.set(key, sum);
  }
  const received = [...granted.values()].map((asset, index) =>
    line(`granted-${index}`, nameOf(asset), undefined, `+${assetQuantityToNatural(asset.assetType, asset.quantity)}`));
  const paid = amounts(order.map(({ product, quantity }) => ({ assets: product.costs, times: quantity })));

  return {
    blocks: [
      ui.status("shop-receipt", "success", t("兑换成功"), { detail: t("已扣除 {assets}").replace("{assets}", paid) }),
      ...group("shop-receipt-pickup", t("请自取"), pickup),
      ...group("shop-receipt-granted", t("已放入背包"), received),
      // At the end rather than pinned: a bar would cover the list of what to take.
      ui.button("shop-done", t("完成"), "shop.catalog", { style: "primary" }),
    ],
    footer: [],
  };
}
