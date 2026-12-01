import type { Env } from "../bindings.js";
/**
 * Adding a card at a shop's reader.
 *
 * A player opens a short window on a cabinet's page, then puts their card on
 * that cabinet's reader. The first card the reader reports in the window, other
 * than one the platform itself sent, is held and the page told. It is added to the
 * player's PRiSM account and bound to them at the shop only when the page then asks
 * for it, so a card put down after the player left goes nowhere. A page stops asking
 * once it has been hidden. Only a cabinet connected directly (whose IO reports cards
 * back) can do this.
 */
import { createCardStore, type ReportedCard } from "./cards.js";

/** How long a reader waits for the card. */
export const CARD_CAPTURE_MS = 15_000;

export type CardCapture = {
  id: string;
  shopId: string;
  userId: string;
  playerId: string;
  expiresAt: number;
  result?: CardCaptureResult;
  /** The card the reader reported, until its player asks for it. Null for a kind that cannot be added. */
  card?: ReportedCard | null;
};

/**
 * `added`: new to the account and bound here. `bound`: already on the account,
 * now bound here. `exists`: already bound to this player here. `taken`: bound to
 * another player here; nothing changes. `unsupported`: a card without a number
 * games log in with.
 */
export type CardCaptureResult = { status: "added" | "bound" | "exists" | "taken" | "unsupported"; cardType?: string };

export async function bindReaderCard(
  env: Env,
  capture: CardCapture,
  card: ReportedCard | null,
  /** The reader it was added at. */
  resourceId?: string | null,
): Promise<CardCaptureResult> {
  if (!card) return { status: "unsupported" };
  const db = env.DB;
  const cards = createCardStore(env, capture.shopId);
  const binding = await cards.bind({ playerId: capture.playerId, card, source: "reader", resourceId });
  if (binding === "taken") return { status: "taken", cardType: card.type };
  const account = await db.prepare("SELECT id FROM cards WHERE user_id = ? AND access_code = ?")
    .bind(capture.userId, card.accessCode).first<{ id: string }>();
  if (!account) {
    await db.prepare(
      "INSERT INTO cards(id, user_id, label, card_type, access_code, source) VALUES (?, ?, ?, ?, ?, 'reader')",
    ).bind(crypto.randomUUID(), capture.userId, "读卡器添加", card.type, card.accessCode).run();
  }
  return { status: account ? (binding === "exists" ? "exists" : "bound") : "added", cardType: card.type };
}
