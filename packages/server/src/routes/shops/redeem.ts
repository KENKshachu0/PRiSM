import { readGiftOrderProofs, readStorePaymentQrLinks, STORE_PAYMENT_QR_KEY } from "../../resources/self-service-gifts.js";
import { proofVerificationEnabled, PROOF_VERIFICATION_KEY } from "../../resources/proof-verification.js";
import { readShopModel } from "../../resources/shop-model.js";
import { readRechargeChannels, rechargeChannelsSchema, RECHARGE_CHANNELS_KEY } from "../../resources/recharge-channels.js";
import { z } from "zod";
import { Hono } from "hono";
import type { D1DatabaseLike } from "@prism/adapter-d1";
import { PrismDomainError, type ConfigRow } from "@prism/core";
import { commitConfig, configEffect, settingEffect } from "../../events/config-events.js";
import type { StaffRedeemCodeUsageFilter, StaffRedeemCodeValidityFilter } from "@prism/application";
import type { AppBindings } from "../../bindings.js";
import { jsonError } from "../../http.js";
import { requireShopPermission } from "../../middleware/auth.js";
import { getShop, getShopDeps } from "../../middleware/tenant.js";
import {
  toPresentManagementView,
  toRedeemCodeManagementView,
} from "./views.js";

const REDEEM_CODE_USAGES = new Set<StaffRedeemCodeUsageFilter>(["unused", "partial", "exhausted", "revoked"]);
const REDEEM_CODE_VALIDITIES = new Set<StaffRedeemCodeValidityFilter>(["valid", "pending", "expired"]);

function parseOptionalRedeemDate(value: unknown): Date | null {
  if (value == null || value === "") return null;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    throw new PrismDomainError("Invalid redeem code date.", "INVALID_REDEEM_CODE_WINDOW");
  }
  return date;
}

type Offer = { presentId: string; enabled: boolean; price: number; section: string; sortOrder: number };

/** The effects making what the store sells exactly `offers`: each one added or edited, and the rest taken off. */
async function offerEffects(db: D1DatabaseLike, shopId: string, offers: readonly Offer[], names: ReadonlyMap<string, string>) {
  const stored = new Map((await db.prepare("SELECT present_id, enabled, price, section, sort_order FROM self_service_gift_offers WHERE shop_id = ?")
    .bind(shopId).all<{ present_id: string; enabled: number; price: number; section: string; sort_order: number }>())
    .results.map(({ present_id, ...row }) => [present_id, row]));
  const effect = (presentId: string, after: ConfigRow | null) =>
    configEffect("gift_offer", { present_id: presentId }, names.get(presentId) ?? presentId, stored.get(presentId) ?? null, after);
  const kept = new Set(offers.map((offer) => offer.presentId));
  return [
    ...[...stored.keys()].filter((presentId) => !kept.has(presentId)).map((presentId) => effect(presentId, null)),
    ...offers.map((offer) => effect(offer.presentId, {
      enabled: offer.enabled ? 1 : 0, price: offer.price, section: offer.section, sort_order: offer.sortOrder,
    })),
  ];
}

export function createRedeemRouter(redeemCodesBase = "/codes") {
  const redeemRouter = new Hono<AppBindings>();

// List Presents
redeemRouter.get("/presents", async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "assets.read", "没有查看资产与礼物的权限");
  const deps = getShopDeps(c);
  const presents = await deps.staffRedeemCommands.listPresents();
  return c.json({ presents: presents.map(toPresentManagementView) });
});

redeemRouter.get("/gift-store", async (c) => {
 const shop = getShop(c); await requireShopPermission(c, shop, "assets.read", "没有查看充值商店的权限");
 const config = await readShopModel(c.env.DB, shop.id);
 const offers = await c.env.DB.prepare("SELECT present_id AS presentId,enabled,price,section,sort_order AS sortOrder FROM self_service_gift_offers WHERE shop_id=? ORDER BY sort_order,present_id")
 .bind(shop.id).all<{ presentId: string; enabled: number; price: number; section: string; sortOrder: number }>();
 return c.json({ modelConfigured: Boolean(config), proofVerificationEnabled: await proofVerificationEnabled(c.env.DB, shop.id, Boolean(config)), offers: offers.results ?? [], paymentQrLinks: await readStorePaymentQrLinks(c.env.DB, shop.id), purchaseChannels: await readRechargeChannels(c.env.DB, shop.id) });
});
redeemRouter.get("/gift-store/orders/:orderId/proofs", async (c) => {
 const shop = getShop(c); await requireShopPermission(c, shop, "orders.read", "没有查看订单凭证的权限");
 return c.json({ proofs: await readGiftOrderProofs(c.env.DB, shop.id, c.req.param("orderId")) });
});
const paymentQrLinksSchema = z.array(z.string().trim().url().max(2048).regex(/^(?:https?|wxp|weixin|alipay|alipays):\/\//i).refine(value => new TextEncoder().encode(value).length <= 2048)).max(4);
redeemRouter.post("/gift-store", async (c) => {
 const shop = getShop(c); const { staffId } = await requireShopPermission(c, shop, "assets.manage", "没有管理充值商店的权限");
 const body = z.object({ proofVerificationEnabled: z.boolean().optional(), purchaseChannels: rechargeChannelsSchema.optional(), paymentQrLinks: paymentQrLinksSchema.optional(), offers: z.array(z.object({ presentId: z.string().min(1).max(200), enabled: z.boolean(), price: z.number().int().positive().max(100000000), section: z.string().max(100), sortOrder: z.number().int().min(0).max(10000) })).max(100).optional() }).refine(body => body.offers !== undefined || body.purchaseChannels !== undefined || body.paymentQrLinks !== undefined || body.proofVerificationEnabled !== undefined, "缺少要保存的商店配置").parse(await c.req.json());
 const presents = await getShopDeps(c).staffRedeemCommands.listPresents();
 if (new Set(body.offers?.map(o => o.presentId)).size !== (body.offers?.length ?? 0) || body.offers?.some(o => !presents.some(p => p.id === o.presentId))) jsonError(400,"礼物不存在或重复上架");
 const modelConfigured = Boolean(await readShopModel(c.env.DB, shop.id));
 if (body.proofVerificationEnabled && !modelConfigured) jsonError(400, "请先在店铺设置中配置大模型", "MODEL_NOT_CONFIGURED");
 const setting = (key: string, value: unknown, unset?: unknown) => settingEffect(c.env.DB, shop.id, key, value, unset);
 await commitConfig({
   db: c.env.DB, env: c.env, shopId: shop.id, editor: { staffId }, event: "gift_store.updated", name: "充值商店",
   effects: [
     body.proofVerificationEnabled === undefined ? null : await setting(PROOF_VERIFICATION_KEY, body.proofVerificationEnabled, modelConfigured || undefined),
     body.purchaseChannels === undefined ? null : await setting(RECHARGE_CHANNELS_KEY, body.purchaseChannels),
     body.paymentQrLinks === undefined ? null : await setting(STORE_PAYMENT_QR_KEY, [...new Set(body.paymentQrLinks)]),
     ...(body.offers === undefined ? [] : await offerEffects(c.env.DB, shop.id, body.offers, new Map(presents.map(p => [p.id, p.name])))),
   ],
 });
 return c.json({ ok: true });
});

// Create Present
redeemRouter.post("/presents", async (c) => {
  const shop = getShop(c);
  const { staffId } = await requireShopPermission(c, shop, "assets.manage", "没有管理资产与礼物的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<any>();
  const present = await deps.staffRedeemCommands.createPresent({
    name: body.name,
    oncePerPlayer: body.oncePerPlayer ?? false,
    activeAt: body.activeAt ? new Date(body.activeAt) : null,
    expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
    grants: (body.grants ?? []).map((grant: any) => ({
      ...grant,
      activeAt: grant.activeAt ? new Date(grant.activeAt) : null,
      expiresAt: grant.expiresAt ? new Date(grant.expiresAt) : null,
    })),
    staffId,
  });
  return c.json({ present: toPresentManagementView(present) }, 201);
});

// Archive Present
redeemRouter.post("/presents/:presentId/archive", async (c) => {
  const shop = getShop(c);
  const { staffId } = await requireShopPermission(c, shop, "assets.manage", "没有管理资产与礼物的权限");
  const deps = getShopDeps(c);
  const present = await deps.staffRedeemCommands.archivePresent({
    presentId: c.req.param("presentId"),
    staffId,
  });
  return c.json({ present: toPresentManagementView(present) });
});

// Restore Present
redeemRouter.post("/presents/:presentId/restore", async (c) => {
  const shop = getShop(c);
  const { staffId } = await requireShopPermission(c, shop, "assets.manage", "没有管理资产与礼物的权限");
  const deps = getShopDeps(c);
  const present = await deps.staffRedeemCommands.restorePresent({
    presentId: c.req.param("presentId"),
    staffId,
  });
  return c.json({ present: toPresentManagementView(present) });
});

// List Redeem Codes
redeemRouter.get(`${redeemCodesBase}`, async (c) => {
  const shop = getShop(c);
  await requireShopPermission(c, shop, "assets.read", "没有查看兑换码的权限");
  const deps = getShopDeps(c);

  const limitRaw = c.req.query("limit");
  const offsetRaw = c.req.query("offset");
  const presentIdRaw = c.req.query("presentId");
  const usageRaw = c.req.query("usage");
  const validityRaw = c.req.query("validity");
  const searchRaw = c.req.query("search");

  const hasPaginationOrFilter = [limitRaw, offsetRaw, presentIdRaw, usageRaw, validityRaw, searchRaw].some(
    (value) => value !== undefined,
  );
  if (hasPaginationOrFilter && deps.staffRedeemQueries?.listRedeemCodesPage) {
    const limit = limitRaw !== undefined && limitRaw !== "" ? Number(limitRaw) : 30;
    const offset = offsetRaw !== undefined && offsetRaw !== "" ? Number(offsetRaw) : 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0) {
      jsonError(400, "无效的兑换码筛选参数", "INVALID_REDEEM_CODE_FILTER");
    }
    const usageText = usageRaw?.trim();
    if (usageText && !REDEEM_CODE_USAGES.has(usageText as StaffRedeemCodeUsageFilter)) {
      jsonError(400, "无效的兑换码筛选参数", "INVALID_REDEEM_CODE_FILTER");
    }
    const validityText = validityRaw?.trim();
    if (validityText && !REDEEM_CODE_VALIDITIES.has(validityText as StaffRedeemCodeValidityFilter)) {
      jsonError(400, "无效的兑换码筛选参数", "INVALID_REDEEM_CODE_FILTER");
    }
    const page = await deps.staffRedeemQueries.listRedeemCodesPage({
      limit,
      offset,
      ...(presentIdRaw?.trim() ? { presentId: presentIdRaw.trim() } : {}),
      ...(usageText ? { usage: usageText as StaffRedeemCodeUsageFilter } : {}),
      ...(validityText ? { validity: validityText as StaffRedeemCodeValidityFilter } : {}),
      ...(searchRaw?.trim() ? { search: searchRaw.trim() } : {}),
    });
    const redemptionsByCodeId = new Map<string, typeof page.redemptions>();
    for (const redemption of page.redemptions) {
      const items = redemptionsByCodeId.get(redemption.codeId) ?? [];
      items.push(redemption);
      redemptionsByCodeId.set(redemption.codeId, items);
    }
    return c.json({
      redeemCodes: page.codes.map((code) =>
        toRedeemCodeManagementView(code, redemptionsByCodeId.get(code.id) ?? []),
      ),
      page: { limit, offset, total: page.total, hasMore: page.hasMore },
    });
  }

  const [codes, redemptions] = await Promise.all([
    deps.staffRedeemCommands.listRedeemCodes(),
    deps.staffRedeemQueries?.listRedeemCodeRedemptions?.() ?? Promise.resolve([]),
  ]);
  const redemptionsByCodeId = new Map<string, typeof redemptions>();
  for (const redemption of redemptions) {
    const items = redemptionsByCodeId.get(redemption.codeId) ?? [];
    redemptionsByCodeId.set(redemption.codeId, [...items, redemption]);
  }
  return c.json({
    redeemCodes: codes.map((code) =>
      toRedeemCodeManagementView(code, redemptionsByCodeId.get(code.id) ?? []),
    ),
  });
});

// Create Redeem Code
redeemRouter.post(`${redeemCodesBase}`, async (c) => {
  const shop = getShop(c);
  const { staffId } = await requireShopPermission(c, shop, "assets.manage", "没有管理资产与礼物的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<any>();
  const code = await deps.staffRedeemCommands.createRedeemCode({
    code: typeof body.code === "string" ? body.code : "",
    presentId: typeof body.presentId === "string" ? body.presentId : "",
    activeAt: parseOptionalRedeemDate(body.activeAt),
    expiresAt: parseOptionalRedeemDate(body.expiresAt),
    maxUseCount: Number(body.maxUseCount),
    staffId,
  });
  return c.json({ redeemCode: toRedeemCodeManagementView(code) }, 201);
});

// Create Batch Redeem Codes
redeemRouter.post(`${redeemCodesBase}/batch`, async (c) => {
  const shop = getShop(c);
  const { staffId } = await requireShopPermission(c, shop, "assets.manage", "没有管理资产与礼物的权限");
  const deps = getShopDeps(c);
  const body = await c.req.json<any>();
  const codes = await deps.staffRedeemCommands.createRedeemCodeBatch({
    prefix: typeof body.prefix === "string" ? body.prefix : "",
    presentId: typeof body.presentId === "string" ? body.presentId : "",
    activeAt: parseOptionalRedeemDate(body.activeAt),
    expiresAt: parseOptionalRedeemDate(body.expiresAt),
    maxUseCount: Number(body.maxUseCount),
    count: Number(body.count),
    staffId,
  });
  return c.json({
    redeemCodes: codes.map((code) => toRedeemCodeManagementView(code)),
  });
});

// Revoke Redeem Code
redeemRouter.post(`${redeemCodesBase}/:codeId/revoke`, async (c) => {
  const shop = getShop(c);
  const { staffId } = await requireShopPermission(c, shop, "assets.manage", "没有管理资产与礼物的权限");
  const deps = getShopDeps(c);
  const code = await deps.staffRedeemCommands.revokeRedeemCode({ codeId: c.req.param("codeId"), staffId });
  return c.json({ redeemCode: toRedeemCodeManagementView(code) });
});

  return redeemRouter;
}

export const redeemRouter = createRedeemRouter();
export const staffRedeemCompatRouter = createRedeemRouter("/redeem-codes");
