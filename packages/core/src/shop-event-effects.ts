import type { AssetDefinition, AssetHoldingChanges, AssetLedgerEntry, PricingEffect } from "./assets";
import type { ConfigEntity, ConfigRow } from "./config-changes";
import type { DeviceEvent, DeviceEventVia } from "./device-events";
import type { PricingConfig } from "./pricing-config";
import type { Present, PresentClaim, RedeemCode } from "./redeem";
import type { Session } from "./session";
import type { PlayerCheckout, SettlementRecord } from "./settlement";
import type { Player, PlayerStatus, PricingCapHistoryEntry, PricingHistoryEntry } from "./storage-ports";

/**
 * Something that happened at a shop and changes what it keeps. The event is the
 * reason and its effects are the changes: committing them together is the only
 * way those things change, so every change can be read back off the event log
 * with why it happened.
 *
 * A new kind of change is a member of `EventEffect` and its declaration in
 * `effects/`, which says everything about it. Neither the commit nor the event
 * log changes.
 */
export type ShopEvent = {
  /** The same for the same happening wherever it may happen only once: committing it again fails. */
  id: string;
  name: string;
  /** Whom it happened to; `null` for what happens to the shop alone, such as restocking. */
  playerId: string | null;
  staffId?: string | null;
  /** The resource it happened at, when there is one. */
  resourceId?: string | null;
  /** Capability namespace for the event; defaults to `"shop"`. */
  capability?: string;
  /** Event origin; defaults to `"platform"`. */
  origin?: DeviceEvent["origin"];
  operationId?: string | null;
  parentOperationId?: string | null;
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
  /**
   * A physical card becomes the event's player's at this shop, or stops being theirs. The shop
   * keeps a keyed hash of it and the card encrypted, never the number.
   */
  | { kind: "player_card"; cardId: string; cardHash: string; cardEncrypted: string; cardType: string; source: "scan" | "reader" }
  /** The counter's card that finds this player's cashier profile. */
  | { kind: "cashier_card"; cardKind: string; cardUid: string }
  /** The player the event is about was created. */
  | { kind: "player"; player: Player }
  /** The player's profile or shop-level options changed. */
  | { kind: "player_update"; status?: PlayerStatus; reportExcluded?: boolean; privacyMode?: boolean }
  /** The player's empty profile and its remaining shop-scoped bindings were deleted. */
  | { kind: "player_delete"; displayName?: string; identityCount?: number }
  /** An external identity was bound to or removed from the player. */
  | { kind: "player_identity"; action: "bind"; provider: string; subject: string; createdAt?: Date; namesJson?: string; displayName?: string }
  | { kind: "player_identity"; action: "unbind"; provider: string; subject: string; createdAt?: Date }
  /** What an identity's platform now calls the player (global nickname and/or per-group cards). */
  | { kind: "player_identity"; action: "rename"; provider: string; subject: string; namesJson: string; displayName?: string }
  /** A platform account's code was used to bind an identity, and binds nothing again. */
  | { kind: "binding_code"; userId: string; codeHash: string }
  /** Every identity of one provider becomes the other's, keeping whose it is and what the chat calls them. */
  | { kind: "identity_conversion"; sourceProvider: string; targetProvider: string }
  /**
   * What a member may do with the shop's billing changes, from `from` to `to`. The shop keeps it as the staff member the
   * account acts as, which is added with it the first time.
   */
  | { kind: "staff_access"; userId: string; staffId: string; name: string; from: BillingRole; to: BillingRole }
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
  /** What a kiosk has left of the products it counts moves: by what left it, or to what staff counted. */
  | { kind: "stock"; resourceId: string; changes: readonly StockChange[] }
  /** A pricing plan is added (`before` is `null`) or edited. Plans are archived, never removed. */
  | { kind: "pricing_plan"; before: PricingConfig | null; after: PricingConfig }
  | { kind: "pricing_effect"; before: PricingEffect | null; after: PricingEffect }
  /** An asset definition or a present is added (`before` is `null`) or edited. Both are archived, never removed. */
  | { kind: "asset_definition"; before: AssetDefinition | null; after: AssetDefinition }
  | { kind: "present"; before: Present | null; after: Present }
  /** New redeem codes for a present. Codes are only ever added, and revoked by editing them. */
  | { kind: "redeem_codes"; presentName: string; codes: readonly RedeemCode[] }
  /** A redeem code is edited, as when it is revoked. */
  | { kind: "redeem_code"; before: RedeemCode; after: RedeemCode }
  /** One of the settings a shop keeps under a key is written. `before` is left out when it had never been set. */
  | { kind: "app_setting"; key: string; before?: unknown; after: unknown }
  /** A scheduled price change moves on: see `PricingScheduleStep`. `name` is what the log calls it. */
  | { kind: "pricing_schedule"; changeId: string; name: string; step: PricingScheduleStep }
  /**
   * One row of the shop's setup is added (`before` is `null`), edited or removed (`after` is `null`). `key` names the row,
   * `name` is what the log calls the thing. A row that does not differ changes nothing and leaves no record.
   */
  | { kind: "config"; entity: ConfigEntity; key: Readonly<Record<string, string>>; name: string; before: ConfigRow | null; after: ConfigRow | null }
  /** The account is done with the receipt a kiosk's screen showed it. */
  | { kind: "receipt_closed"; resourceId: string; userId: string }
  /** A kiosk exchange leaves the account the receipt that kiosk's screen shows. */
  | { kind: "kiosk_cart"; resourceId: string; userId: string; receipt: unknown; receiptExpiresAt: Date }
  /** A resource occupancy stay started, refreshed, or ended atomically with its event. */
  | {
    kind: "occupancy";
    resourceId: string;
    source: string;
    at: Date;
    close?: readonly { id: string; reason: "timeout" | "replaced" | "left" | "billing_ended" }[];
    refresh?: readonly { id: string; expiresAt: Date }[];
    start?: { id: string; playerId: string; expiresAt: Date | null; sessionIds?: readonly string[] } | null;
  };

/** What an account may do with a shop's billing. `none` is a staff member switched off, or no staff member at all. */
export type BillingRole = "owner" | "manager" | "viewer" | "none";

/** A scheduled price change that is new, as it is first written. */
export type PricingScheduleOrigin = {
  source: "edit" | "schedule" | "restore";
  restoredFrom: string | null;
  note: string | null;
  actorId: string | null;
  actorName: string | null;
};

/**
 * What happens to a scheduled price change. `target` is the price list it will put in place, as stored. A change applied or
 * refused the moment it is made was never scheduled: `created` writes it as it ends up.
 */
export type PricingScheduleStep =
  | ({ action: "scheduled"; effectiveAt: string; target: string } & PricingScheduleOrigin)
  | { action: "edited"; effectiveAt: string; target: string; note: string | null }
  /** An edit made before it takes effect is taken into what it will put in place. */
  | { action: "carried"; target: string }
  | { action: "cancelled" }
  | { action: "applied"; effectiveAt: string; bindings: string; notes: string | null; created?: PricingScheduleOrigin }
  | { action: "failed"; effectiveAt: string; code: string; notes: string; created?: PricingScheduleOrigin & { target: string } };

/** One product's stock: moved by `delta`, or counted as `quantity` (`null` stops counting it). */
export type StockChange =
  | { productId: string; productName: string; delta: number }
  | { productId: string; productName: string; quantity: number | null };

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

export type ShopEventStore = {
  /** Writes the event and applies its effects, all or none. Answers the event as it was written. */
  commit(event: ShopEvent, effects: readonly EventEffect[]): Promise<DeviceEvent>;
};

/** The effect of a player's holdings moving. */
export const assetEffect = (holdings: AssetHoldingChanges, changes: readonly AssetLedgerEntry[]): EventEffect =>
  ({ kind: "asset", holdings, changes });
