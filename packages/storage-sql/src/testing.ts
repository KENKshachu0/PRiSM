/** Puts what a test wants stored there the way the platform does: as the effects of events. */
import {
  centsOfInteger,
  type AssetDefinition,
  type EventEffect,
  type Present,
  type RedeemCode,
  type Player,
  type PlayerCheckout,
  type PlayerIdentity,
  type PlayerStatus,
  type PricingConfig,
  type PricingEffect,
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
export const seedIdentity = (repositories: SqlRepositories, { playerId, provider, subject, createdAt, namesJson, displayName }: PlayerIdentity & { namesJson?: string; displayName?: string }) =>
  seed(repositories, [{ kind: "player_identity", action: "bind", provider, subject, createdAt, ...(namesJson ? { namesJson } : {}), ...(displayName ? { displayName } : {}) }], playerId);

/** A plan as saving it leaves it: added, or edited into this. */
export const seedPricingConfig = async (repositories: SqlRepositories, config: PricingConfig) =>
  seed(repositories, [{ kind: "pricing_plan", before: await repositories.pricingConfigs.findById(config.id), after: config }]);
export const seedPricingEffect = async (repositories: SqlRepositories, effect: PricingEffect) =>
  seed(repositories, [{ kind: "pricing_effect", before: await repositories.pricingEffects.findById(effect.id), after: effect }]);

export const seedAssetDefinition = async (repositories: SqlRepositories, definition: AssetDefinition) =>
  seed(repositories, [{ kind: "asset_definition", before: await repositories.assetDefinitions.findByCode(definition.type, definition.code), after: definition }]);
export const seedPresent = async (repositories: SqlRepositories, present: Present) =>
  seed(repositories, [{ kind: "present", before: await repositories.redeems.findPresentById(present.id), after: present }]);
export const seedRedeemCode = async (repositories: SqlRepositories, code: RedeemCode) => {
  const before = await repositories.redeems.findRedeemCodeById(code.id);
  return seed(repositories, [before ? { kind: "redeem_code", before, after: code } : { kind: "redeem_codes", presentName: code.presentId, codes: [code] }]);
};

export const seedAppSetting = async (repositories: SqlRepositories, key: string, value: unknown) =>
  seed(repositories, [{
    kind: "app_setting", key, after: value,
    ...(await repositories.system.listAppSettings()).filter((setting) => setting.key === key).map((setting) => ({ before: setting.value }))[0],
  }]);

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
