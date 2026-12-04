/**
 * Kiosk stock through a shop's bot: what every kiosk has left, and restocking
 * one product. The change itself is the same event staff make on the web
 * (`shop-stock.ts`).
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import { botMessage, type BotMessage } from "@prism/core";
import type { ShopConfig } from "./capabilities/catalog.js";
import { loadResources, matchesRef, type Resource } from "./resource.js";
import { readShopStocks, SHOP_STOCK_LIMIT, type ShopStock } from "./shop-stock.js";

type Product = ShopConfig["products"][number];
export type Kiosk = { resource: Resource; products: Product[]; stock: ShopStock };

/** Every resource that sells something, disabled ones too: they are restocked before they are switched on. */
export async function listKiosks(db: D1DatabaseLike, shopId: string, encryptionKey: string | undefined): Promise<Kiosk[]> {
  const [resources, stocks] = await Promise.all([loadResources(db, shopId, encryptionKey), readShopStocks(db, shopId)]);
  return resources.flatMap((resource) => {
    const config = resource.capabilities.get("shop")?.config as ShopConfig | undefined;
    return config ? [{ resource, products: config.products, stock: stocks.get(resource.id) ?? {} }] : [];
  });
}

const left = (quantity: number | undefined) => (quantity === undefined ? "不限量" : quantity ? `${quantity}` : "已售罄");

export function stockMessage(kiosks: Kiosk[]): BotMessage {
  const sections = kiosks.map(({ resource, products, stock }) => [
    `【${resource.name}${resource.enabled ? "" : "（已停用）"}】`,
    ...(products.length ? products.map((product) => `- ${product.name}：${left(stock[product.id])}`) : ["- 还没有商品"]),
  ].join("\n"));
  return botMessage(["📦 小卖铺库存", ...sections].join("\n"));
}

export function stockMarkdown(kiosks: Kiosk[], options: { shopName: string }): BotMessage {
  const sections = kiosks.map(({ resource, products, stock }) => {
    const title = `**🏪 ${resource.name}${resource.enabled ? "" : "（已停用）"}**`;
    const rows = products.length
      ? products.map((product) => {
          const qty = stock[product.id];
          const badge = qty === undefined ? "`不限量`" : qty > 0 ? `**\`${qty} 件\`**` : "⚠️ **已售罄**";
          return `- ${product.name} · ${badge}`;
        })
      : ["- 还没有商品"];
    return [title, ...rows].join("\n");
  });
  return botMessage(`### 📦 小卖铺库存 · ${options.shopName}\n\n***\n${sections.join("\n\n")}`);
}

export const RESTOCK_USAGE = "用法：/补货 [小卖铺] 商品 数量，例如 /补货 可乐 12。商品名用 /库存 查看。";

export type RestockRequest = { kiosk: Kiosk; product: Product; count: number } | { problem: string };

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Reads `[kiosk] product count`. Names may hold spaces, so the count is the
 * last word and what is before it is first taken whole as a product, then split
 * everywhere it could be a kiosk's name followed by a product's.
 */
export function parseRestock(kiosks: Kiosk[], text: string): RestockRequest {
  const words = text.trim().split(/\s+/);
  const amount = words.pop() ?? "";
  if (!words.length || !/^\+?\d+$/.test(amount)) return { problem: RESTOCK_USAGE };
  const count = Number(amount);
  if (!count || count > SHOP_STOCK_LIMIT) return { problem: `数量要在 1 到 ${SHOP_STOCK_LIMIT} 之间` };

  const sold = (among: Kiosk[], name: string) => among.flatMap((kiosk) =>
    kiosk.products.filter((product) => same(product.name, name)).map((product) => ({ kiosk, product })));
  const whole = words.join(" ");
  let found = sold(kiosks, whole);
  for (let split = 1; !found.length && split < words.length; split++) {
    const ref = words.slice(0, split).join(" ");
    found = sold(kiosks.filter((kiosk) => matchesRef(kiosk.resource, ref)), words.slice(split).join(" "));
  }
  if (!found.length) return { problem: `没有找到商品「${whole}」。用 /库存 查看小卖铺和商品名。` };
  if (found.length === 1) return { ...found[0]!, count };
  const names = [...new Set(found.map(({ kiosk }) => kiosk.resource.name))];
  return names.length > 1
    ? { problem: `${names.join("、")} 都有「${found[0]!.product.name}」，请指明小卖铺，例如 /补货 ${names[0]} ${found[0]!.product.name} ${count}` }
    : { problem: `${names[0]} 里有重名的「${found[0]!.product.name}」，请在商家后台补货。` };
}
