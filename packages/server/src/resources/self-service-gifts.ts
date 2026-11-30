import { readShopModel } from "./shop-model.js";
import { proofVerificationEnabled, reviewPaymentProofs, invalidProof, incompleteProof, mismatchedProofs, recognizedPayments, PROOF_MODEL_TIMEOUT_MS, type RecognizedPayment } from "./proof-verification.js";
import { createD1Executor, type D1DatabaseLike } from "@prism/adapter-d1";
import { createSqlRepositories, type SqlStatement } from "@prism/storage-sql";
import { assetEffect, assetQuantityToNatural, diffAssetHoldings, redeemGift, PrismDomainError, type AssetHolding, type AssetLedgerEntry, type EventEffect } from "@prism/core";
import { assertPresentGrantAssetDefinitionsActive, withOperationLease } from "@prism/application";
import { sha256 } from "../crypto.js";
import type { RechargeGrant } from "./recharge-receipt.js";
import { journaled } from "../events/event-scope.js";
import { logger } from "../log.js";

const log = logger("self-service-gifts");

/** `limit` is how many of it this player may put in the cart: none once a once-only present is theirs. */
export type SelfServiceGiftOffer = { id: string; name: string; price: number; section: string; limit: number };
export type GiftCartItem = { presentId: string; quantity: number };
export type GiftCartLine = { offer: SelfServiceGiftOffer; quantity: number };
/** The name a quantity is sent under, before the present's id. */
export const QUANTITY_PREFIX = "qty:";
export type SelfServiceGiftOrderItem = { presentId: string; presentName: string; price: number; quantity: number };
/** `presentName` and `price` sum the order up: what was bought and what it cost, in cents. */
export type SelfServiceGiftOrder = {
  orderId: string; presentName: string; price: number; items: SelfServiceGiftOrderItem[];
  status: "granted"; grants: RechargeGrant[];
};

/** The most of one item a cart holds. */
export const GIFT_CART_LIMIT = 99;
/** The most transfer receipts one order takes. */
export const PROOF_MAX_FILES = 4;
/** A receipt's data URL is stored in parts this long: whole, it can outgrow a D1 row. */
const PROOF_PART_CHARS = 900_000;
/** The shop's receiving codes. A cart is paid in one sum, so they belong to the shop, not to an item. */
export const STORE_PAYMENT_QR_KEY = "store.payment_qr_links";

export async function readStorePaymentQrLinks(db: D1DatabaseLike, shopId: string): Promise<string[]> {
  const row = await db.prepare("SELECT value_json FROM app_settings WHERE shop_id=? AND key=?")
    .bind(shopId, STORE_PAYMENT_QR_KEY).first<{ value_json: string }>();
  return row ? JSON.parse(row.value_json) as string[] : [];
}

/** What the shop sells this player now, in the shop's order. */
export async function listSelfServiceGiftOffers(db: D1DatabaseLike, shopId: string, playerId: string, now = new Date()): Promise<SelfServiceGiftOffer[]> {
  const rows = await db.prepare(`SELECT o.present_id AS id,p.name,o.price,o.section,
    (p.once_per_player=1 AND EXISTS(SELECT 1 FROM redeem_records r WHERE r.shop_id=o.shop_id AND r.player_id=? AND r.present_id=o.present_id)) AS owned,
    p.once_per_player AS once
    FROM self_service_gift_offers o JOIN presents p ON p.shop_id=o.shop_id AND p.id=o.present_id
    WHERE o.shop_id=? AND o.enabled=1 AND p.status='active'
    AND (p.active_at IS NULL OR p.active_at<=?) AND (p.expires_at IS NULL OR p.expires_at>?) ORDER BY o.sort_order,o.present_id`)
    .bind(playerId, shopId, now.toISOString(), now.toISOString())
    .all<Omit<SelfServiceGiftOffer, "limit"> & { owned: number; once: number }>();
  return (rows.results ?? []).map(({ owned, once, ...offer }) => ({ ...offer, limit: owned ? 0 : once ? 1 : GIFT_CART_LIMIT }));
}

/** What a page sends for its quantities: `qty:<presentId>` and how many, the ones holding none left out. */
export function giftCartFrom(values: Record<string, unknown>): GiftCartItem[] {
  return Object.entries(values).flatMap(([key, quantity]) =>
    key.startsWith(QUANTITY_PREFIX) && typeof quantity === "number" && Number.isInteger(quantity) && quantity > 0
      ? [{ presentId: key.slice(QUANTITY_PREFIX.length), quantity }] : []);
}

/** The cart as it can be bought now, in the shop's order: what is no longer on sale to this player is left out. */
export function giftCartLines(offers: SelfServiceGiftOffer[], cart: GiftCartItem[]): GiftCartLine[] {
  return offers.flatMap((offer) => {
    const quantity = Math.min(offer.limit, cart.find((item) => item.presentId === offer.id)?.quantity ?? 0);
    return quantity > 0 ? [{ offer, quantity }] : [];
  });
}

export const giftCartTotal = (lines: GiftCartLine[]) => lines.reduce((sum, line) => sum + line.offer.price * line.quantity, 0);

/** Names what the player agreed to pay for. A purchase with another quote is refused. */
export const giftCartQuote = (lines: GiftCartLine[]) =>
  sha256(JSON.stringify(lines.map(({ offer, quantity }) => [offer.id, quantity, offer.price])));

const notAvailable = (message: string) => new PrismDomainError(message, "PRESENT_NOT_AVAILABLE");

function playerAssetLock(db: D1DatabaseLike, shopId: string) {
  const executor = createD1Executor(db, shopId);
  const repos = createSqlRepositories({ executor, id: () => crypto.randomUUID(), now: () => new Date() });
  const lock = <T>(playerId: string, work: () => Promise<T>) => withOperationLease({ repository: repos.operationLocks,
    scope: "player.assets", resourceId: playerId, id: () => crypto.randomUUID(), now: () => new Date(),
    // A purchase holds it while the receipts are reviewed, which must not outlast it.
    ttlMs: PROOF_MODEL_TIMEOUT_MS + 60_000 }, work);
  return { executor, repos, lock };
}

/** An order's items as they were priced, and the words that sum them up. */
function orderSummary(lines: GiftCartLine[]) {
  const items: SelfServiceGiftOrderItem[] = lines.map(({ offer, quantity }) =>
    ({ presentId: offer.id, presentName: offer.name, price: offer.price, quantity }));
  const presentName = items.map((item) => item.quantity > 1 ? `${item.presentName} ×${item.quantity}` : item.presentName).join("、");
  return { items, presentName };
}

const proofStatements = (shopId: string, orderId: string, proofs: string[]): SqlStatement[] => proofs.flatMap((proof, position) =>
  Array.from({ length: Math.ceil(proof.length / PROOF_PART_CHARS) }, (_, part) => ({
    sql: "INSERT INTO self_service_gift_order_proofs(shop_id,order_id,position,part,data) VALUES (?,?,?,?,?)",
    params: [shopId, orderId, position, part, proof.slice(part * PROOF_PART_CHARS, (part + 1) * PROOF_PART_CHARS)],
  })));

/** Not news: the cart on screen went stale and is shown again, or the player's last purchase is still being reviewed. */
const NOT_REFUSALS = new Set(["GIFT_CART_EMPTY", "GIFT_CART_CHANGED", "OPERATION_IN_PROGRESS"]);

/** How long the receipts of a refused purchase are kept; the refusal's event stays. */
export const REFUSED_PROOF_DAYS = 30;
/** Dated, so that the old ones can be told by their names. */
const REFUSED_PROOFS = "refused-at:";

/** Drops the receipts of purchases refused too long ago. A shop being exported keeps them until it is done. */
export function purgeRefusedProofsStatement(db: D1DatabaseLike, now: Date) {
  const cutoff = new Date(now.getTime() - REFUSED_PROOF_DAYS * 86_400_000).toISOString().slice(0, 10);
  return db.prepare(`DELETE FROM self_service_gift_order_proofs WHERE rowid IN (SELECT rowid FROM self_service_gift_order_proofs p
    WHERE p.order_id >= ?1 AND p.order_id < ?2 AND NOT EXISTS(SELECT 1 FROM shop_data_exports e
      WHERE e.shop_id = p.shop_id AND e.status = 'active' AND e.expires_at > ?3) LIMIT 200)`)
    .bind(REFUSED_PROOFS, REFUSED_PROOFS + cutoff, now.toISOString());
}

/** Carried by a purchase's error for the record of its refusal. */
type Refused = { reason?: string; payments?: RecognizedPayment[] };

/** What the shop is told of a purchase it turned away. */
export type RefusedGiftPurchase = {
  code: string; message: string; items: SelfServiceGiftOrderItem[]; presentName: string; price: number;
  /** What the model read off the receipts, in the shop's time zone; none when they were not reviewed. */
  payments: RecognizedPayment[];
  /** What the receipts are kept under, as an order's are under its number; absent when they could not be kept. */
  proofsId?: string;
};

/**
 * Words a turned-away purchase for the shop's record and keeps its receipts, for staff to judge.
 * Nothing for an error that is no refusal.
 */
export async function keepRefusedGiftPurchase(db: D1DatabaseLike, shopId: string, playerId: string,
  input: { items: GiftCartItem[]; proofs: string[] }, error: unknown): Promise<RefusedGiftPurchase | null> {
  if (!(error instanceof PrismDomainError) || NOT_REFUSALS.has(error.code)) return null;
  const lines = giftCartLines(await listSelfServiceGiftOffers(db, shopId, playerId), input.items);
  const { reason, payments = [] } = error as PrismDomainError & Refused;
  const refusal = { code: error.code, message: reason ?? error.message, ...orderSummary(lines), price: giftCartTotal(lines), payments };
  // Never the operation's id, which the player names: no refusal may take the place of an order's receipts.
  const proofsId = `${REFUSED_PROOFS}${new Date().toISOString().slice(0, 10)}:${crypto.randomUUID()}`;
  try {
    await createD1Executor(db, shopId).batch(proofStatements(shopId, proofsId, input.proofs));
  } catch (failure) {
    log.error("keeping the receipts of a refused purchase failed", { event: "refused_proofs_unkept", shopId, playerId, error: failure });
    return refusal;
  }
  return { ...refusal, proofsId };
}

/** The purchase's event, the transfers that paid, every redemption, the assets and the receipts commit in one database batch. */
export async function purchaseGiftCart(db: D1DatabaseLike, shop: { id: string; time_zone: string }, playerId: string,
  input: { operationId: string; quote: string; items: GiftCartItem[]; proofs: string[] }): Promise<SelfServiceGiftOrder> {
  const shopId = shop.id;
  const { executor, repos, lock } = playerAssetLock(db, shopId);
  return lock(playerId, async () => {
    const lines = giftCartLines(await listSelfServiceGiftOffers(db, shopId, playerId), input.items);
    if (!lines.length) throw new PrismDomainError("购物车是空的", "GIFT_CART_EMPTY");
    if (await giftCartQuote(lines) !== input.quote) throw new PrismDomainError("购物车或价格已变化", "GIFT_CART_CHANGED");
    if (!(await readStorePaymentQrLinks(db, shopId)).length) throw notAvailable("项目未开放自助购买");
    const presents = await Promise.all(lines.map(async ({ offer }) => {
      const present = await repos.redeems.findPresentById(offer.id);
      if (!present || present.status === "archived") throw notAvailable("项目未开放自助购买");
      return present;
    }));
    const total = giftCartTotal(lines);
    const config = await readShopModel(db, shopId);
    const verify = await proofVerificationEnabled(db, shopId, Boolean(config));
    if (verify && !config) throw invalidProof("店铺开启了凭证审核，但没有配置审核模型");
    // The shop's zone, never one the player sends: whoever names the zone can make an old payment look recent.
    const review = verify ? await reviewPaymentProofs(db, shopId, config!, input.proofs, total, shop.time_zone) : undefined;
    const payments = review ? recognizedPayments(review.extracted) : [];
    if (review && !review.passed) {
      // The player reads a general sentence; the shop's record of the refusal keeps why.
      const reason = review.reasons.join("；");
      throw Object.assign(review.code === "PAYMENT_PROOF_INCOMPLETE" ? incompleteProof(reason)
        : review.code === "PAYMENT_PROOF_AMOUNT_MISMATCH" ? mismatchedProofs(reason) : invalidProof(reason), { payments });
    }
    const receipts: EventEffect[] = (review?.passed ? review.receipts : []).map(({ platform, orderNumber, amountCents, paymentTime }) =>
      ({ kind: "payment", receipt: { platform, orderNumber, amountCents, paymentTime, timeZone: shop.time_zone } }));
    const now = new Date();
    const existingHoldings = await repos.assets.listAssetHoldings(playerId);
    let holdings: AssetHolding[] = [...existingHoldings];
    const ledger: AssetLedgerEntry[] = [];
    const redemptions: EventEffect[] = [];
    const statements: SqlStatement[] = [];
    const staged = createSqlRepositories({ executor: { ...executor,
      run: async (sql, params) => { statements.push({ sql, params }); },
      batch: async (batch) => { statements.push(...batch); } }, id: () => crypto.randomUUID(), now: () => now });
    for (const [index, { offer, quantity }] of lines.entries()) {
      const present = presents[index]!;
      await assertPresentGrantAssetDefinitionsActive({ assetDefinitions: repos.assetDefinitions }, present.grants, now);
      const { playerPresentUses } = await repos.redeems.getRedemptionCounts(`self:${input.operationId}`, playerId, present.id);
      // Each unit is a redemption of its own, so per-player limits count them one by one.
      for (let unit = 0; unit < quantity; unit++) {
        const id = `self:${input.operationId}:${offer.id}:${unit + 1}`;
        const code = { id, code: id, presentId: present.id, activeAt: null, expiresAt: null, maxUseCount: 1 };
        let result: ReturnType<typeof redeemGift>;
        try {
          result = redeemGift({ playerId, present, code, existingHoldings: holdings, now, idFactory: () => crypto.randomUUID(),
            redemptionCounts: { codeUses: 0, playerPresentUses: playerPresentUses + unit } });
        } catch (error) {
          // Said as an item being unavailable: the player is buying one, not redeeming a code.
          if (error instanceof PrismDomainError && ["PRESENT_NOT_ACTIVE", "PRESENT_EXPIRED"].includes(error.code)) {
            throw notAvailable("项目当前不可购买");
          }
          throw error;
        }
        if (!result.assetLedgerEntries.length) throw notAvailable("项目当前没有可发放内容");
        holdings = [...result.holdings];
        ledger.push(...result.assetLedgerEntries);
        await staged.redeems.saveRedeemCode(code);
        redemptions.push({ kind: "redemption", record: result.redeemRecord });
      }
    }
    const { items, presentName } = orderSummary(lines);
    statements.push(...proofStatements(shopId, input.operationId, input.proofs));
    const order: SelfServiceGiftOrder = {
      orderId: input.operationId, presentName, price: total, items, status: "granted",
      grants: ledger.filter((entry) => entry.delta > 0).map(({ assetType, assetCode, delta }) =>
        ({ assetType, assetCode, quantity: assetQuantityToNatural(assetType, delta) })),
    };
    try {
      await journaled(repos.events).commit({ id: `self:${input.operationId}`, name: "gift.purchased", playerId, occurredAt: now,
        payload: { ...order, ...(payments.length ? { payments, timeZone: shop.time_zone } : {}) } },
        [...receipts, assetEffect(diffAssetHoldings(existingHoldings, holdings), ledger), ...redemptions], statements);
    } catch (error) {
      if (review && String(error).includes("verified_payment_receipts")) throw Object.assign(invalidProof("该平台订单号已用于领取商品"), { payments });
      throw error;
    }
    return order;
  });
}

/** An order's or a refusal's transfer receipts, as the player uploaded them. */
export async function readGiftOrderProofs(db: D1DatabaseLike, shopId: string, orderId: string): Promise<string[]> {
  const rows = await db.prepare("SELECT position,data FROM self_service_gift_order_proofs WHERE shop_id=? AND order_id=? ORDER BY position,part")
    .bind(shopId, orderId).all<{ position: number; data: string }>();
  const proofs: string[] = [];
  for (const { position, data } of rows.results ?? []) proofs[position] = (proofs[position] ?? "") + data;
  return proofs;
}
