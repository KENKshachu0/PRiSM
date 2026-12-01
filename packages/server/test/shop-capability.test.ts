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
    expect(page.blocks[0]).toMatchObject({ kind: "segments", style: "screens", selected: "catalog" });
    // The same tiles two to a row as the recharge store's.
    expect(walkPageBlocks(page.blocks).find(b => b.id === "shop-catalog")).toMatchObject({ blocks: [{ kind: "row", layout: "grid", blocks: [{ id: "product-water", style: "tile", title: "水", subtitle: "2 兑换券" }] }] });
    const exchange = walkPageBlocks(page.blocks).find(b => b.kind === "stepper");
    expect(JSON.stringify(page.blocks)).toContain("2 兑换券");
    expect(exchange).toMatchObject({ id: "qty:water", value: 0, addLabel: "添加 水", amounts: [{ unit: '["item","ticket"]', value: 2 }] });
  });
});
