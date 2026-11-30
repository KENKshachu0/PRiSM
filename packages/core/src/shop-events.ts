import type { AssetHoldingChanges, AssetLedgerEntry } from "./assets";
import type { DeviceEvent, DeviceEventVia } from "./device-events";
import type { RedeemRecord } from "./redeem";
import type { Player } from "./storage-ports";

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
  /** A gift was taken: what use limits of codes and once-per-player gifts count. */
  | { kind: "redemption"; record: RedeemRecord }
  /** The player the event is about was created. */
  | { kind: "player"; player: Player }
  /** A transfer paid for this and can pay for nothing else. */
  | { kind: "payment"; receipt: PaymentReceipt };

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
  | { kind: "redemption"; codeId: string; presentId: string }
  | { kind: "player" }
  | { kind: "payment"; platform: PaymentReceipt["platform"]; orderNumber: string };

export type ShopEventStore = {
  /** Writes the event and applies its effects, all or none. Answers the event as it was written. */
  commit(event: ShopEvent, effects: readonly EventEffect[]): Promise<DeviceEvent>;
};

/** The effect of a player's holdings moving. */
export const assetEffect = (holdings: AssetHoldingChanges, changes: readonly AssetLedgerEntry[]): EventEffect =>
  ({ kind: "asset", holdings, changes });
