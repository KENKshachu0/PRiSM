import type { DeviceEvent, EventEffect, EventEffectRecord, ShopEvent } from "@prism/core";
import { insertEvent } from "./device-event-repository";
import { assetHoldingDeleteStatements, assetHoldingUpsertStatements } from "./asset-holding-statements";
import { sqlShop } from "./shop-scope";
import type { CreateSqlRepositoriesInput, SqlStatement } from "./repositories";

/** A `ShopEventStore` that other SQL writes can join. */
export type SqlShopEventStore = {
  /** `alongside`: records of the same happening, written first in the same batch. */
  commit(event: ShopEvent, effects: readonly EventEffect[], alongside?: readonly SqlStatement[]): Promise<DeviceEvent>;
};

/** How one kind of effect is carried out, and what its event keeps saying of it. */
type EffectWriter<Kind extends EventEffect["kind"]> = (
  effect: Extract<EventEffect, { kind: Kind }>,
  event: ShopEvent,
  input: CreateSqlRepositoriesInput,
) => { records: EventEffectRecord[]; statements: SqlStatement[] };

const effectWriters: { [Kind in EventEffect["kind"]]: EffectWriter<Kind> } = {
  asset: (effect, event, input) => ({
    records: effect.changes.map(({ assetType, assetCode, delta, reason }) => {
      // The column this replaced refused anything but whole stored units.
      if (!Number.isInteger(delta)) throw new Error(`Asset change of ${assetType}/${assetCode} is not a whole number of stored units.`);
      return { kind: "asset", assetType, assetCode, delta, reason };
    }),
    statements: [
      ...assetHoldingUpsertStatements(input, event.playerId, effect.holdings.upserts),
      ...assetHoldingDeleteStatements(input.executor, event.playerId, effect.holdings.deleteIds),
    ],
  }),
  redemption: ({ record }, _event, input) => ({
    records: [{ kind: "redemption", codeId: record.codeId, presentId: record.presentId }],
    statements: [{
      sql: `INSERT INTO redeem_records (shop_id, id, player_id, code_id, present_id, redeemed_at) VALUES (${sqlShop(input.executor)}, ?, ?, ?, ?, ?)`,
      params: [input.id(), record.playerId, record.codeId, record.presentId, record.redeemedAt.toISOString()],
    }],
  }),
  player: ({ player }, _event, input) => ({
    records: [{ kind: "player" }],
    statements: [{
      sql: `INSERT INTO players (shop_id, id, display_name, status, created_at) VALUES (${sqlShop(input.executor)}, ?, ?, ?, ?)`,
      params: [player.id, player.displayName, player.status, player.createdAt.toISOString()],
    }],
  }),
  // Its primary key is the transfer: a second use of it fails the whole commit.
  payment: ({ receipt }, event, input) => ({
    records: [{ kind: "payment", platform: receipt.platform, orderNumber: receipt.orderNumber }],
    statements: [{
      sql: `INSERT INTO verified_payment_receipts (shop_id, platform, order_number, purchase_id, amount_cents, payment_time, time_zone, created_at)
            VALUES (${sqlShop(input.executor)}, ?, ?, ?, ?, ?, ?, ?)`,
      params: [receipt.platform, receipt.orderNumber, event.id, receipt.amountCents, receipt.paymentTime, receipt.timeZone, event.occurredAt.toISOString()],
    }],
  }),
};

const write = (effect: EventEffect, event: ShopEvent, input: CreateSqlRepositoriesInput) =>
  (effectWriters[effect.kind] as EffectWriter<EventEffect["kind"]>)(effect, event, input);

export function createShopEventStore(input: CreateSqlRepositoriesInput): SqlShopEventStore {
  return {
    async commit(event, effects, alongside = []) {
      const written = effects.map((effect) => write(effect, event, input));
      const row: DeviceEvent = {
        id: event.id,
        deviceId: event.resourceId ?? null,
        capability: "shop",
        kind: "signal",
        name: event.name,
        operationId: null,
        parentOperationId: null,
        origin: "platform",
        playerId: event.playerId,
        staffId: event.staffId ?? null,
        payload: event.payload,
        occurredAt: event.occurredAt,
        via: event.via ?? null,
        effects: written.flatMap((effect) => effect.records),
      };
      // The event goes in before its effects: a second commit of the same happening fails on it.
      await input.executor.batch([
        ...alongside,
        insertEvent(sqlShop(input.executor), row),
        ...written.flatMap((effect) => effect.statements),
      ]);
      return row;
    },
  };
}
