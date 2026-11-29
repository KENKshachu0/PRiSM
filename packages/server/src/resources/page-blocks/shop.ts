import { assetQuantityOf, assetQuantityToNatural } from "@prism/core";
import type { PageBlock } from "@prism/page-protocol";
import type { Locale } from "../../notices.js";
import type { PageInput } from "../page.js";
import { translator, type Translate } from "../page-text.js";
import { pageUi as ui } from "../page-ui.js";
import { SHOP_CART_LIMIT, type ShopOrder } from "../shop-cart.js";
import type { ShopConfig } from "../capabilities/catalog.js";

type Product = ShopConfig["products"][number];
type Asset = Product["costs"][number];

/**
 * The shop is the products, the cart that pays for them, and what was just redeemed. The first two
 * change quantities in place and keep what it costs in a bar at the bottom. How a product reaches
 * the player is said once, on the receipt, where it is what to do next.
 */
export function shopBlocks(input: PageInput): { blocks: PageBlock[]; footer: PageBlock[] } {
  const t = translator(input.locale);
  const products = input.shop!.products;
  const cart = input.shopCart ?? [];
  const count = cart.reduce((sum, item) => sum + item.quantity, 0);
  const quantityOf = (id: string) => cart.find((item) => item.productId === id)?.quantity ?? 0;
  const nameOf = (asset: Asset) => input.shopAssetNames?.[JSON.stringify([asset.assetType, asset.assetCode])] ?? asset.assetCode;
  /** Assets as text, each taken `times` over and added up by kind. */
  const amounts = (lines: Array<{ assets: Asset[]; times: number }>) => {
    const totals = new Map<string, Asset>();
    for (const { assets, times } of lines) for (const asset of assets) {
      const key = JSON.stringify([asset.assetType, asset.assetCode]);
      const total = totals.get(key) ?? { ...asset, quantity: 0 };
      total.quantity += assetQuantityOf(asset.assetType, asset.quantity) * times;
      totals.set(key, total);
    }
    return [...totals.values()].map((a) => `${assetQuantityToNatural(a.assetType, a.quantity)} ${nameOf(a)}`).join(" + ");
  };
  const priceOf = (product: Product, times = 1) => amounts([{ assets: product.costs, times }]);
  // In the order the products are listed; what is no longer on sale comes last.
  const listed = (id: string) => { const at = products.findIndex((p) => p.id === id); return at < 0 ? products.length : at; };
  const ordered = [...cart].sort((a, b) => listed(a.productId) - listed(b.productId));
  const lines = ordered.flatMap((item) => {
    const product = products.find((p) => p.id === item.productId);
    return product ? [{ product, quantity: item.quantity }] : [];
  });
  const total = amounts(lines.map(({ product, quantity }) => ({ assets: product.costs, times: quantity })));
  const countText = (template: string) => t(template).replace("{count}", String(count));

  if (input.shopView === "receipt" && input.shopOrder) {
    const order = [...input.shopOrder].sort((a, b) => listed(a.product.id) - listed(b.product.id));
    return receipt(order, { t, amounts, nameOf });
  }

  if ((input.shopView ?? "catalog") === "catalog") {
    const rows = products.flatMap((product, index): PageBlock[] => [
      ...(index ? [ui.divider(`divider-${product.id}`)] : []),
      ui.row(`product-${product.id}`, [
        ui.section(`summary-${product.id}`, [], { style: "item", title: product.name, subtitle: priceOf(product) }),
        quantityControl(product.id, product.name, quantityOf(product.id), t),
      ], "trailing"),
    ]);
    return {
      blocks: rows.length ? [ui.section("shop-catalog", rows, { style: "card" })] : [ui.status("shop-empty", "waiting", t("商品准备中"))],
      footer: count ? [ui.section("shop-cart-bar", [
        ui.row("shop-cart-bar-row", [
          // Nothing left on sale in the cart costs nothing to name; the cart is where it is removed.
          ui.section("shop-cart-total", [], { style: "item", title: total || t("购物车"), subtitle: countText("已选 {count} 件") }),
          ui.button("view-cart", t("去结算"), "shop.cart", { style: "primary", size: "compact", answerAsToast: true }),
        ], "trailing"),
      ], { style: "card" })] : [],
    };
  }

  const back = (opts: { style?: "primary"; size?: "compact"; icon?: "back"; answerAsToast?: boolean }) => ui.button("shop-back", t("继续选购"), "shop.catalog", opts);
  if (!cart.length) return { blocks: [ui.status("shop-cart-empty", "empty", t("购物车还是空的"))], footer: [back({ style: "primary" })] };

  const rows = ordered.flatMap((item, index): PageBlock[] => {
    const product = products.find((p) => p.id === item.productId);
    const divider = index ? [ui.divider(`cart-divider-${item.productId}`)] : [];
    const swipe = ui.button(`swipe-${item.productId}`, t("删除"), "shop.cart.remove", {
      icon: "trash", style: "destructive", payload: { productId: item.productId, all: true },
    });
    if (!product) return [...divider, ui.row(`cart-row-${item.productId}`, [
      ui.section(`cart-summary-${item.productId}`, [], { style: "item", title: t("已下架商品"), subtitle: t("移除后才能兑换") }),
      ui.button(`drop-${item.productId}`, t("移除"), "shop.cart.remove", { size: "compact", answerAsToast: true, payload: { productId: item.productId, all: true } }),
    ], "trailing", swipe)];
    return [...divider, ui.row(`cart-row-${item.productId}`, [
      ui.section(`cart-summary-${item.productId}`, [], { style: "item", title: product.name, subtitle: priceOf(product) }),
      quantityControl(product.id, product.name, item.quantity, t),
    ], "trailing", swipe)];
  });
  return {
    // The way back sits above the cart and at the start, where going back is looked for.
    blocks: [ui.section("shop-cart-screen", [
      ui.row("shop-cart-nav", [back({ size: "compact", icon: "back", answerAsToast: true })], "inline"),
      ui.section("shop-basket", rows, { style: "card", title: t("购物车"), titleSize: "large" }),
    ])],
    footer: [ui.section("shop-checkout-bar", [
      ui.button("checkout-cart", t("确认兑换"), "shop.checkout", {
        style: "primary", enabled: lines.length === cart.length, needsLocation: input.geo.machine, payload: { quote: input.shopQuote },
        confirm: { title: t("确认兑换这份订单？"), body: t("将从背包扣除 {assets}。").replace("{assets}", total), confirmLabel: t("确认兑换"), cancelLabel: t("再想想") },
      }),
    ], { style: "card", title: total || t("购物车"), subtitle: countText("合计 · 共 {count} 件") })],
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

/** A round add button which grows into "− count +" once the product is in the cart. */
function quantityControl(productId: string, name: string, quantity: number, t: Translate): PageBlock {
  const labelled = (template: string) => t(template).replace("{name}", name);
  return ui.row(`quantity-${productId}`, [
    ...(quantity ? [
      ui.button(`remove-${productId}`, labelled("减少 {name}"), "shop.cart.remove", { icon: "minus", size: "icon", answerAsToast: true, payload: { productId } }),
      ui.text(`count-${productId}`, String(quantity), { style: "count" }),
    ] : []),
    ui.button(`add-${productId}`, labelled("添加 {name}"), "shop.cart.add", {
      icon: "plus", size: "icon", style: "primary", enabled: quantity < SHOP_CART_LIMIT, answerAsToast: true, payload: { productId },
    }),
  ], "inline");
}
