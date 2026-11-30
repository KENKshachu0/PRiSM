import type { AssetHoldingChanges, AssetLedgerEntry } from "./assets";
import type { DeviceEvent, DeviceEventVia } from "./device-events";
import type { PresentClaim } from "./redeem";
import type { Session } from "./session";
import type { PlayerCheckout, SettlementRecord } from "./settlement";
import type { Player, PlayerStatus, PricingCapHistoryEntry, PricingHistoryEntry } from "./storage-ports";

/**
 * Something that happened at a shop and changes what it keeps. The event is the
 * reason and its effects are the changes: committing them together is the only
 * way those things change, so every change can be read back off the event log
 * with why it happened.
 *
 * A new kind of change is a member of `EventEffect`, what the event keeps saying
 * of it (`EventEffectRecord`), and its writer in the storage adapter. Neither
 * the commit nor the event log changes.
 */
export type ShopEvent = {
  /** The same for the same happening wherever it may happen only once: committing it again fails. */
  id: string;
  name: string;
  playerId: string;
  staffId?: string | null;
  /** The resource it happened at, when there is one. */
  resourceId?: string | null;
  /** Why, in full: what was bought, redeemed or settled, and what staff said. */
  payload: Record<string, unknown>;
  occurredAt: Date;
  via?: DeviceEventVia | null;
};

export type EventEffect =
  /** The player's holdings move. `changes` is what moved, `holdings` how the stored rows end up. */
  | { kind: "asset"; holdings: AssetHoldingChanges; changes: readonly AssetLedgerEntry[] }
  /** A present was had: what use limits of codes and per-player limits count. */
  | { kind: "claim"; claim: PresentClaim }
  /** The player the event is about was created. */
  | { kind: "player"; player: Player }
  /** The player's profile or shop-level options changed. */
  | { kind: "player_update"; status?: PlayerStatus; displayName?: string; reportExcluded?: boolean; privacyMode?: boolean }
  /** An external identity was bound to or removed from the player. */
  | { kind: "player_identity"; action: "bind" | "unbind"; provider: string; subject: string; createdAt?: Date }
  /** A transfer paid for this and can pay for nothing else. */
  | { kind: "payment"; receipt: PaymentReceipt }
  /**
   * The player's visits change. `close` stops what is still running and ends the
   * table seat on it, `open` starts new ones, `pay` marks what a bill settled.
   * One switch is one effect with both a close and an open.
   */
  | { kind: "visit"; close?: readonly Session[]; open?: readonly Session[]; pay?: readonly Session[] }
  /** Where the player sits now: `null` for no longer seated. `leftResourceId` is the table they got up from. */
  | { kind: "seat"; seat: TableSeat | null; leftResourceId?: string | null }
  /** A bill is written, with what it counts towards caps and once-per-period rules. */
  | {
    kind: "bill";
    checkout: PlayerCheckout;
    settlements: readonly SettlementRecord[];
    pricingHistory: readonly PricingHistoryEntry[];
    pricingCapHistory: readonly PricingCapHistoryEntry[];
  }
  /** A purchase's transfer screenshots are kept under `orderId`, outside the event: they are too big for it. */
  | { kind: "proofs"; orderId: string; proofs: readonly string[] }
  /** A kiosk exchange empties the account's cart there and leaves the receipt its screen shows. */
  | { kind: "kiosk_cart"; resourceId: string; userId: string; receipt: unknown; receiptExpiresAt: Date };

/** A player's place at a table. `sessionId` is the game's visit, or a placeholder while waiting. */
export type TableSeat = {
  resourceId: string;
  sessionId: string;
  entrySessionId: string | null;
  /** Whether sitting down started the waiting visit, so getting up may stop it. */
  entryOwned: boolean;
  joinedAt: string;
};

/** A transfer as read off its screenshot. `paymentTime` is the local time it shows, in `timeZone`. */
export type PaymentReceipt = {
  platform: "wechat" | "alipay";
  orderNumber: string;
  amountCents: number;
  paymentTime: string;
  timeZone: string;
};

/** What an event keeps saying one of its effects did. One asset effect leaves a record per change. */
export type EventEffectRecord =
  /** `delta` is in stored units; `reason` tells the changes of one event apart, such as a coupon from the payment. */
  | { kind: "asset"; assetType: string; assetCode: string; delta: number; reason: string }
  | { kind: "claim"; presentId: string; codeId: string | null }
  | { kind: "player" }
  | { kind: "player_update"; status?: PlayerStatus; displayName?: string; reportExcluded?: boolean; privacyMode?: boolean }
  | { kind: "player_identity"; action: "bind" | "unbind"; provider: string; subject: string }
  | { kind: "payment"; platform: PaymentReceipt["platform"]; orderNumber: string }
  /** One visit effect leaves a record per change. */
  | { kind: "visit"; change: "closed" | "opened" | "paid"; sessionId: string; planId: string | null }
  | { kind: "seat"; resourceId: string | null; leftResourceId: string | null }
  | { kind: "bill"; checkoutId: string }
  | { kind: "proofs"; orderId: string; count: number }
  | { kind: "kiosk_cart"; resourceId: string };

export type ShopEventStore = {
  /** Writes the event and applies its effects, all or none. Answers the event as it was written. */
  commit(event: ShopEvent, effects: readonly EventEffect[]): Promise<DeviceEvent>;
};

/** The effect of a player's holdings moving. */
export const assetEffect = (holdings: AssetHoldingChanges, changes: readonly AssetLedgerEntry[]): EventEffect =>
  ({ kind: "asset", holdings, changes });
