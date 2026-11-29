import { readShopModel } from "./shop-model.js";
import { proofVerificationEnabled, reviewPaymentProof, invalidProof, incompleteProof } from "./proof-verification.js";
import { createD1Executor, type D1DatabaseLike } from "@prism/adapter-d1";
import { createSqlRepositories, type SqlStatement } from "@prism/storage-sql";
import { assetQuantityToNatural, diffAssetHoldings, redeemGift, PrismDomainError } from "@prism/core";
import { assertPresentGrantAssetDefinitionsActive, withOperationLease } from "@prism/application";
import type { RechargeGrant } from "./recharge-receipt.js";

export type SelfServiceGiftOffer = { id: string; name: string; price: number; paymentQrLinks: string[]; section: string };
export type SelfServiceGiftOrder = { orderId: string; presentName: string; price: number; status: "granted"; grants: RechargeGrant[] };

/** What the shop sells now, in the shop's order. */
export async function listSelfServiceGiftOffers(db: D1DatabaseLike, shopId: string, now = new Date()) {
  const rows = await db.prepare(`SELECT o.present_id AS id,p.name,o.price,o.payment_qr_links_json AS paymentQrLinksJson,o.section
    FROM self_service_gift_offers o JOIN presents p ON p.shop_id=o.shop_id AND p.id=o.present_id
    WHERE o.shop_id=? AND o.enabled=1 AND p.status='active'
    AND (p.active_at IS NULL OR p.active_at<=?) AND (p.expires_at IS NULL OR p.expires_at>?) ORDER BY o.sort_order,o.present_id`)
    .bind(shopId, now.toISOString(), now.toISOString()).all<Omit<SelfServiceGiftOffer, "paymentQrLinks"> & { paymentQrLinksJson: string }>();
  return (rows.results ?? []).map(({ paymentQrLinksJson, ...offer }) => ({ ...offer, paymentQrLinks: JSON.parse(paymentQrLinksJson) as string[] }));
}

const notAvailable = (message: string) => new PrismDomainError(message, "PRESENT_NOT_AVAILABLE");

/** The order, receipt, redemption and asset ledger commit in one database batch. */
export async function purchaseSelfServiceGift(db: D1DatabaseLike, shop: { id: string; time_zone: string }, playerId: string,
  input: { operationId: string; presentId: string; proof: string }): Promise<SelfServiceGiftOrder> {
  const shopId = shop.id;
  const executor = createD1Executor(db, shopId);
  const repos = createSqlRepositories({ executor, id: () => crypto.randomUUID(), now: () => new Date() });
  return withOperationLease({ repository: repos.operationLocks, scope: "player.assets", resourceId: playerId,
    id: () => crypto.randomUUID(), now: () => new Date() }, async () => {
    const offer = await executor.first<{ price: number }>(
      "SELECT price FROM self_service_gift_offers WHERE shop_id=? AND present_id=? AND enabled=1", [shopId, input.presentId]);
    const present = await repos.redeems.findPresentById(input.presentId);
    if (!offer || !present || present.status === "archived") throw notAvailable("项目未开放自助购买");
    const config = await readShopModel(db, shopId);
    const verify = await proofVerificationEnabled(db, shopId, Boolean(config));
    if (verify && !config) throw invalidProof();
    // The shop's zone, never one the player sends: whoever names the zone can make an old payment look recent.
    const review = verify ? await reviewPaymentProof(db, shopId, config!, input.proof, offer.price, shop.time_zone) : undefined;
    if (review && !review.passed) throw review.code === "PAYMENT_PROOF_INCOMPLETE" ? incompleteProof() : invalidProof();
    const receipt = review?.passed ? review.receipt : undefined;
    const now = new Date();
    await assertPresentGrantAssetDefinitionsActive({ assetDefinitions: repos.assetDefinitions }, present.grants, now);
    const code = { id: `self:${input.operationId}`, code: `self:${input.operationId}`, presentId: present.id,
      activeAt: null, expiresAt: null, maxUseCount: 1 };
    const existingHoldings = await repos.assets.listAssetHoldings(playerId);
    const redemptionCounts = await repos.redeems.getRedemptionCounts(code.id, playerId, present.id);
    let result: ReturnType<typeof redeemGift>;
    try {
      result = redeemGift({ playerId, present, code, existingHoldings, now, idFactory: () => crypto.randomUUID(), redemptionCounts });
    } catch (error) {
      // Said as a product being unavailable: the player is buying one, not redeeming a code.
      if (error instanceof PrismDomainError && ["PRESENT_NOT_ACTIVE", "PRESENT_EXPIRED"].includes(error.code)) {
        throw notAvailable("项目当前不可购买");
      }
      throw error;
    }
    if (!result.assetLedgerEntries.length) throw notAvailable("项目当前没有可发放内容");
    const statements: SqlStatement[] = [];
    const staged = createSqlRepositories({ executor: { ...executor,
      run: async (sql, params) => { statements.push({ sql, params }); },
      batch: async (batch) => { statements.push(...batch); } }, id: () => crypto.randomUUID(), now: () => now });
    await staged.redeems.saveRedeemCode(code);
    await staged.redeems.saveRedeemRecord(result.redeemRecord);
    await staged.assets.commitAssetTransaction({ transaction: { id: code.id, playerId, kind: "gift.purchase", refId: input.operationId,
      createdAt: now, metadata: { presentId: present.id, presentName: present.name, price: offer.price } },
      holdingChanges: diffAssetHoldings(existingHoldings, result.holdings), assetLedgerEntries: result.assetLedgerEntries });
    statements.push({ sql: `INSERT INTO self_service_gift_orders
      (shop_id,id,player_id,present_id,present_name,price,grants_json,proof,created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      params: [shopId, input.operationId, playerId, present.id, present.name, offer.price, JSON.stringify(present.grants), input.proof, now.toISOString()] });
    if (receipt) statements.unshift({ sql: `INSERT INTO verified_payment_receipts
      (shop_id,platform,order_number,purchase_id,amount_cents,payment_time,time_zone,created_at) VALUES (?,?,?,?,?,?,?,?)`,
      params: [shopId, receipt.platform, receipt.orderNumber, input.operationId, receipt.amountCents, receipt.paymentTime, shop.time_zone, now.toISOString()] });
    try { await executor.batch(statements); } catch (error) {
      if (receipt && String(error).includes("verified_payment_receipts")) throw invalidProof();
      throw error;
    }
    return {
      orderId: input.operationId, presentName: present.name, price: offer.price, status: "granted" as const,
      grants: result.assetLedgerEntries.filter((entry) => entry.delta > 0).map(({ assetType, assetCode, delta }) =>
        ({ assetType, assetCode, quantity: assetQuantityToNatural(assetType, delta) })),
    };
  });
}
