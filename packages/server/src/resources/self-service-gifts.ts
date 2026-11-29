import { readShopModel } from "./shop-model.js";
import { proofVerificationEnabled, reviewPaymentProofs, invalidProof, incompleteProof, mismatchedProofs, PROOF_MODEL_TIMEOUT_MS } from "./proof-verification.js";
import { createD1Executor, type D1DatabaseLike } from "@prism/adapter-d1";
import { createSqlRepositories, type SqlStatement } from "@prism/storage-sql";
import { assetQuantityToNatural, diffAssetHoldings, redeemGift, PrismDomainError, type AssetHolding, type AssetLedgerEntry } from "@prism/core";
import { assertPresentGrantAssetDefinitionsActive, withOperationLease } from "@prism/application";
import { sha256 } from "../crypto.js";
import type { RechargeGrant } from "./recharge-receipt.js";

/** `limit` is how many of it this player may put in the cart: none once a once-only present is theirs. */
export type SelfServiceGiftOffer = { id: string; name: string; price: number; section: string; limit: number };
export type GiftCartLine = { offer: SelfServiceGiftOffer; quantity: number };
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

export async function readGiftCart(db: D1DatabaseLike, shopId: string, playerId: string) {
  const rows = await db.prepare("SELECT present_id AS presentId,quantity FROM self_service_gift_cart_items WHERE shop_id=? AND player_id=?")
    .bind(shopId, playerId).all<{ presentId: string; quantity: number }>();
  return rows.results ?? [];
}

/** The cart as it can be bought now, in the shop's order: what is no longer on sale to this player is left out. */
export function giftCartLines(offers: SelfServiceGiftOffer[], cart: Array<{ presentId: string; quantity: number }>): GiftCartLine[] {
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

/** Adds one of an item to the cart, or takes one out. */
export async function changeGiftCart(db: D1DatabaseLike, shopId: string, playerId: string, presentId: string, delta: 1 | -1) {
  return playerAssetLock(db, shopId).lock(playerId, async () => {
    const held = (await readGiftCart(db, shopId, playerId)).find((item) => item.presentId === presentId)?.quantity ?? 0;
    const offer = (await listSelfServiceGiftOffers(db, shopId, playerId)).find((candidate) => candidate.id === presentId);
    if (delta > 0) {
      if (!offer || offer.limit === 0) throw notAvailable("项目当前不可购买");
      if (held + delta > offer.limit) throw new PrismDomainError(`该项目最多购买 ${offer.limit} 份`, "GIFT_CART_LIMIT");
    }
    // Counted down from what the page shows: a cart kept from before a limit shrank holds no more than it.
    const quantity = delta > 0 ? held + delta : Math.min(held, offer?.limit ?? 0) - 1;
    const statement = quantity <= 0
      ? db.prepare("DELETE FROM self_service_gift_cart_items WHERE shop_id=? AND player_id=? AND present_id=?").bind(shopId, playerId, presentId)
      : db.prepare(`INSERT INTO self_service_gift_cart_items(shop_id,player_id,present_id,quantity) VALUES (?,?,?,?)
          ON CONFLICT(shop_id,player_id,present_id) DO UPDATE SET quantity=excluded.quantity`).bind(shopId, playerId, presentId, quantity);
    await statement.run();
  });
}

/** The order, its receipts, every redemption, the asset ledger and the emptied cart commit in one database batch. */
export async function purchaseGiftCart(db: D1DatabaseLike, shop: { id: string; time_zone: string }, playerId: string,
  input: { operationId: string; quote: string; proofs: string[] }): Promise<SelfServiceGiftOrder> {
  const shopId = shop.id;
  const { executor, repos, lock } = playerAssetLock(db, shopId);
  return lock(playerId, async () => {
    const lines = giftCartLines(await listSelfServiceGiftOffers(db, shopId, playerId), await readGiftCart(db, shopId, playerId));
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
    if (verify && !config) throw invalidProof();
    // The shop's zone, never one the player sends: whoever names the zone can make an old payment look recent.
    const review = verify ? await reviewPaymentProofs(db, shopId, config!, input.proofs, total, shop.time_zone) : undefined;
    if (review && !review.passed) {
      if (review.code === "PAYMENT_PROOF_INCOMPLETE") throw incompleteProof();
      throw review.code === "PAYMENT_PROOF_AMOUNT_MISMATCH" ? mismatchedProofs() : invalidProof();
    }
    const now = new Date();
    const existingHoldings = await repos.assets.listAssetHoldings(playerId);
    let holdings: AssetHolding[] = [...existingHoldings];
    const ledger: AssetLedgerEntry[] = [];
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
        await staged.redeems.saveRedeemRecord(result.redeemRecord);
      }
    }
    const items = lines.map(({ offer, quantity }) => ({ presentId: offer.id, presentName: offer.name, price: offer.price, quantity }));
    const presentName = items.map((item) => item.quantity > 1 ? `${item.presentName} ×${item.quantity}` : item.presentName).join("、");
    await staged.assets.commitAssetTransaction({ transaction: { id: `self:${input.operationId}`, playerId, kind: "gift.purchase",
      refId: input.operationId, createdAt: now, metadata: { items, presentName, price: total } },
      holdingChanges: diffAssetHoldings(existingHoldings, holdings), assetLedgerEntries: ledger });
    statements.push({ sql: "INSERT INTO self_service_gift_orders(shop_id,id,player_id,items_json,price,created_at) VALUES (?,?,?,?,?,?)",
      params: [shopId, input.operationId, playerId, JSON.stringify(items), total, now.toISOString()] });
    for (const [position, proof] of input.proofs.entries()) {
      for (let part = 0; part * PROOF_PART_CHARS < proof.length; part++) {
        statements.push({ sql: "INSERT INTO self_service_gift_order_proofs(shop_id,order_id,position,part,data) VALUES (?,?,?,?,?)",
          params: [shopId, input.operationId, position, part, proof.slice(part * PROOF_PART_CHARS, (part + 1) * PROOF_PART_CHARS)] });
      }
    }
    statements.push({ sql: "DELETE FROM self_service_gift_cart_items WHERE shop_id=? AND player_id=?", params: [shopId, playerId] });
    for (const receipt of review?.passed ? review.receipts : []) statements.unshift({ sql: `INSERT INTO verified_payment_receipts
      (shop_id,platform,order_number,purchase_id,amount_cents,payment_time,time_zone,created_at) VALUES (?,?,?,?,?,?,?,?)`,
      params: [shopId, receipt.platform, receipt.orderNumber, input.operationId, receipt.amountCents, receipt.paymentTime, shop.time_zone, now.toISOString()] });
    try { await executor.batch(statements); } catch (error) {
      if (review && String(error).includes("verified_payment_receipts")) throw invalidProof();
      throw error;
    }
    return {
      orderId: input.operationId, presentName, price: total, items, status: "granted" as const,
      grants: ledger.filter((entry) => entry.delta > 0).map(({ assetType, assetCode, delta }) =>
        ({ assetType, assetCode, quantity: assetQuantityToNatural(assetType, delta) })),
    };
  });
}

/** An order's transfer receipts, as the player uploaded them. */
export async function readGiftOrderProofs(db: D1DatabaseLike, shopId: string, orderId: string): Promise<string[]> {
  const rows = await db.prepare("SELECT position,data FROM self_service_gift_order_proofs WHERE shop_id=? AND order_id=? ORDER BY position,part")
    .bind(shopId, orderId).all<{ position: number; data: string }>();
  const proofs: string[] = [];
  for (const { position, data } of rows.results ?? []) proofs[position] = (proofs[position] ?? "") + data;
  return proofs;
}
