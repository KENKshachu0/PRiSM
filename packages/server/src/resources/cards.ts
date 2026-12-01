/**
 * A player's cards at one shop.
 *
 * A card number works like a password on the games, so the shop never holds
 * it in the clear. Each binding keeps a keyed hash of the card, which is how a
 * card a machine reports is recognised, and the card encrypted, which is how
 * the platform sends it to a machine for the player. Both use the platform's
 * key, so neither the shop's data nor its backups map a card to a player.
 *
 * A card is bound when its player swipes it through one of the shop's QR pages
 * or adds it at one of the shop's readers. A player may have several cards; a
 * card belongs to at most one player per shop. Binding one is an event
 * (`card.bound` for a card its player added at a reader, `card.linked` for one
 * the shop learned from a swipe); when a card was last used is read off its
 * swipes and is not an event. A shop has no way to remove one: cards are
 * managed on the platform, and deleting an account's card takes it off every
 * shop.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import type { Env } from "../bindings.js";
import { shopRepositories } from "../events/shop-repositories.js";
import { decryptSecret, encryptSecret, toBase64Url } from "../crypto.js";
import { ACCOUNT_PROFILES_SQL } from "./account-profiles.js";

/** A card as a reader reported it: its type and the number games log in with. */
export type ReportedCard = { type: string; accessCode: string };

/**
 * The card in an IO card snapshot (`{ source, card: { type, ... } }`), or null
 * when it carries no number a game logs in with (a bare FeliCa, an empty slot).
 */
export function reportedCard(snapshot: unknown): ReportedCard | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const card = (snapshot as { card?: unknown }).card;
  if (!card || typeof card !== "object") return null;
  const { type, accessCode, cardNumber } = card as { type?: unknown; accessCode?: unknown; cardNumber?: unknown };
  if (typeof type !== "string") return null;
  const value = typeof accessCode === "string" && accessCode ? accessCode : typeof cardNumber === "string" ? cardNumber : "";
  return /^\d{20}$/.test(value) ? { type, accessCode: value } : null;
}

/** What of an IO's card snapshot says nothing of the card's numbers. */
const KEPT_CARD_FIELDS = ["source", "duration", "disposable"] as const;

/**
 * An IO card snapshot without its numbers: what may be kept in the device log. Only what is named here is kept, whatever
 * shape a device reports: its type, and what says where it came from.
 */
export function withoutCardNumber(snapshot: unknown): unknown {
  if (snapshot === null || snapshot === undefined) return snapshot;
  if (typeof snapshot !== "object") return {};
  const told = snapshot as Record<string, unknown>;
  const inner = told.card && typeof told.card === "object" ? told.card as Record<string, unknown> : told;
  return {
    ...Object.fromEntries(KEPT_CARD_FIELDS.filter((field) => told[field] !== undefined).map((field) => [field, told[field]])),
    ...(typeof inner.type === "string" ? { type: inner.type } : {}),
  };
}

const encoder = new TextEncoder();

async function hashOf(key: string, shopId: string, accessCode: string): Promise<string> {
  const hmac = await crypto.subtle.importKey(
    "raw",
    encoder.encode(`prism.card.v1:${key}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toBase64Url(await crypto.subtle.sign("HMAC", hmac, encoder.encode(`${shopId}:${accessCode}`)));
}

/**
 * Revoke an account card and its bindings in the account's own shop profiles. This takes back a
 * credential across every shop at once, all or nothing, so it is not an event: events belong to one
 * shop.
 */
export async function deleteAccountCard(db: D1DatabaseLike, userId: string, cardId: string, key: string | undefined): Promise<void> {
  const card = await db.prepare("SELECT access_code FROM cards WHERE id = ? AND user_id = ?")
    .bind(cardId, userId).first<{ access_code: string }>();
  if (!card) return;
  const profiles = await db.prepare("SELECT shop_id, player_id FROM player_identities WHERE provider = 'web-account' AND subject = ?")
    .bind(userId).all<{ shop_id: string; player_id: string }>();
  if (profiles.results.length && !key) throw new Error("URL_ENCRYPTION_KEY is required to revoke shop cards.");
  const statements = [];
  for (const profile of profiles.results) {
    // The same number can be on another account; only revoke our own profiles.
    const ownsProfile = `EXISTS (SELECT 1 FROM ${ACCOUNT_PROFILES_SQL} WHERE shop_id = ? AND player_id = ? AND user_id = ?)
      AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND user_id = ? AND access_code = ?)`;
    const scope = [profile.shop_id, profile.player_id, userId, cardId, userId, card.access_code];
    statements.push(
      db.prepare(`DELETE FROM player_cards WHERE shop_id = ? AND player_id = ? AND card_hash = ? AND ${ownsProfile}`)
        .bind(profile.shop_id, profile.player_id, await hashOf(key!, profile.shop_id, card.access_code), ...scope),
    );
  }
  statements.push(db.prepare("DELETE FROM cards WHERE id = ? AND user_id = ?").bind(cardId, userId));
  await db.batch(statements);
}

export type CardStore = {
  /** The player a card belongs to at this shop, or null. */
  playerOf(accessCode: string): Promise<string | null>;
  /** The card hash a reported card has here, to tell unknown cards apart without keeping them. */
  hashOf(accessCode: string): Promise<string>;
  /**
   * Bind a card to a player. `taken` when it belongs to another player here;
   * a card already theirs is marked used.
   */
  bind(input: { playerId: string; card: ReportedCard; source: "scan" | "reader"; resourceId?: string | null }): Promise<"bound" | "exists" | "taken">;
  /** The card most recently used by a player here, decrypted, for sending to a machine. */
  latestOf(playerId: string): Promise<string | null>;
};

export function createCardStore(env: Env, shopId: string, key = env.URL_ENCRYPTION_KEY): CardStore {
  const db: D1DatabaseLike = env.DB;
  const requireKey = () => {
    if (!key) throw new Error("URL_ENCRYPTION_KEY is required to keep cards.");
    return key;
  };

  return {
    async playerOf(accessCode) {
      if (!key) return null;
      const row = await db.prepare("SELECT player_id FROM player_cards WHERE shop_id = ? AND card_hash = ?")
        .bind(shopId, await hashOf(key, shopId, accessCode)).first<{ player_id: string }>();
      return row?.player_id ?? null;
    },

    hashOf: (accessCode) => hashOf(requireKey(), shopId, accessCode),

    async bind(input) {
      const secret = requireKey();
      const hash = await hashOf(secret, shopId, input.card.accessCode);
      const now = new Date().toISOString();
      const ownerOf = () => db.prepare("SELECT player_id FROM player_cards WHERE shop_id = ? AND card_hash = ?")
        .bind(shopId, hash).first<{ player_id: string }>();
      const held = async (owner: { player_id: string }) => {
        if (owner.player_id !== input.playerId) return "taken" as const;
        await db.prepare("UPDATE player_cards SET last_used_at = ? WHERE shop_id = ? AND card_hash = ?").bind(now, shopId, hash).run();
        return "exists" as const;
      };
      const owner = await ownerOf();
      if (owner) return held(owner);
      try {
        await shopRepositories({ db, env, shopId }).events.commit({
          id: crypto.randomUUID(),
          // Adding a card is news the player made; learning whose card swiped is not announced.
          name: input.source === "reader" ? "card.bound" : "card.linked",
          playerId: input.playerId,
          ...(input.resourceId ? { resourceId: input.resourceId } : {}),
          occurredAt: new Date(now),
          payload: { type: input.card.type },
        }, [{ kind: "player_card", cardId: crypto.randomUUID(), cardHash: hash,
          cardEncrypted: await encryptSecret(input.card.accessCode, secret), cardType: input.card.type, source: input.source }]);
      } catch (error) {
        // Someone bound the same card while this was being written.
        const winner = await ownerOf();
        if (winner) return held(winner);
        throw error;
      }
      return "bound";
    },

    async latestOf(playerId) {
      if (!key) return null;
      const row = await db.prepare(
        `SELECT card_encrypted FROM player_cards WHERE shop_id = ? AND player_id = ?
         ORDER BY COALESCE(last_used_at, created_at) DESC LIMIT 1`,
      ).bind(shopId, playerId).first<{ card_encrypted: string }>();
      return row ? decryptSecret(row.card_encrypted, key) : null;
    },
  };
}
