/** Puts what a test wants stored there the way the platform does: as the effects of events. */
import {
  centsOfInteger,
  type EventEffect,
  type Player,
  type PlayerCheckout,
  type PlayerIdentity,
  type PlayerStatus,
  type PricingCapHistoryEntry,
  type PricingHistoryEntry,
  type Session,
  type SessionTransitionWrite,
  type SettlementRecord,
} from "@prism/core";
import type { SqlRepositories } from "./repositories";

let seeded = 0;
const seed = (repositories: SqlRepositories, effects: EventEffect[], playerId = "player-1") => repositories.events.commit(
  { id: `seed-${++seeded}`, name: "test.seeded", playerId, occurredAt: new Date("2026-06-07T10:00:00.000Z"), payload: {} }, effects);

export const seedPlayer = (repositories: SqlRepositories, player: Player) => seed(repositories, [{ kind: "player", player }], player.id);
export const seedPlayerStatus = (repositories: SqlRepositories, playerId: string, status: PlayerStatus) =>
  seed(repositories, [{ kind: "player_update", status }], playerId);
export const seedIdentity = (repositories: SqlRepositories, { playerId, provider, subject, createdAt }: PlayerIdentity) =>
  seed(repositories, [{ kind: "player_identity", action: "bind", provider, subject, createdAt }], playerId);

/** A transition as the orchestrator commits one. */
export const commitTransition = (repositories: SqlRepositories, { close, create }: SessionTransitionWrite) =>
  seed(repositories, [{ kind: "visit", close, open: create }]);

/** A session as it ends up: started, then stopped if closed. */
export const seedSession = (repositories: SqlRepositories, session: Session) => seed(repositories, [
  { kind: "visit", open: [session] },
  ...(session.status === "closed" ? [{ kind: "visit" as const, close: [session] }] : []),
]);

const blankCheckout = (name: string): PlayerCheckout => ({
  id: `checkout:${name}`, playerId: "player-1", subtotal: centsOfInteger(0), total: centsOfInteger(0),
  status: "settled", settledAt: new Date("2026-06-07T11:00:00.000Z"),
});

const bill = (checkout: PlayerCheckout, parts: Partial<Extract<EventEffect, { kind: "bill" }>> = {}): EventEffect =>
  ({ kind: "bill", checkout, settlements: [], pricingHistory: [], pricingCapHistory: [], ...parts });

export const seedCheckout = (repositories: SqlRepositories, checkout: PlayerCheckout, settlements: readonly SettlementRecord[] = []) =>
  seed(repositories, [bill(checkout, { settlements })]);

export const seedSettlement = (repositories: SqlRepositories, record: SettlementRecord) =>
  seedCheckout(repositories, blankCheckout(record.settlement.sessionId), [record]);

export const seedPricingHistory = (repositories: SqlRepositories, pricingHistory: PricingHistoryEntry[]) =>
  seed(repositories, [bill(blankCheckout(pricingHistory[0]!.id), { pricingHistory })]);

export const seedCapHistory = (repositories: SqlRepositories, pricingCapHistory: PricingCapHistoryEntry[]) =>
  seed(repositories, [bill(blankCheckout(pricingCapHistory[0]!.id), { pricingCapHistory })]);
