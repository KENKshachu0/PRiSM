import { walkPageBlocks } from "@prism/page-protocol";
import { describe, expect, test } from "bun:test";
import { shopConfig, hasResourceLink } from "../src/resources/capabilities/catalog.js";
import { renderPage, type PageInput } from "../src/resources/page.js";

describe("shop capability", () => {
  const product = { id: "water", name: "水", costs: [{ assetType: "item", assetCode: "ticket", quantity: 2 }], delivery: { kind: "physical", instructions: "冰箱自取" } };
  test("requires a price and unique product ids", () => {
    expect(shopConfig.safeParse({ products: [product] }).success).toBe(true);
    expect(shopConfig.safeParse({ products: [product, product] }).success).toBe(false);
    expect(shopConfig.safeParse({ products: [{ ...product, costs: [] }] }).success).toBe(false);
    expect(hasResourceLink(["shop"])).toBe(true);
  });
  test("renders with existing primitives", () => {
    const page = renderPage({ head: { shop: "店", shopCode: "store", resource: "小卖铺", publicId: "shop", heroUrl: null }, locale: "zh", signedIn: true, gate: "ready", capabilities: { shop: true }, shop: { products: [product] }, shopAssetNames: { '["item","ticket"]': "兑换券" }, geo: {}, billingActive: false } as unknown as PageInput);
    expect(page.blocks[0]?.kind).toBe("section");
    const section = page.blocks[0];
    expect(section?.kind === "section" && section.style).toBe("card");
    const exchange = walkPageBlocks(page.blocks).find(b => b.kind === "button" && b.action === "shop.cart.add");
    expect(JSON.stringify(page.blocks)).toContain("2 兑换券");
    expect(exchange?.kind === "button" && exchange.payload).toEqual({ productId: "water" });
    expect(exchange).toMatchObject({ size: "icon", icon: "plus", label: "添加 水" });
  });
});
