import { PrismDomainError, appSettingName, configAction, configChanges, type DeviceEvent, type EventEffect, type EventEffectRecord, type ShopEvent } from "@prism/core";
import { billStatements } from "./bill-writes";
import { assetDefinitionRow, maskedRedeemCode, presentRow, redeemCodeInserts, redeemCodeRow } from "./catalog-writes";
import { configStatements } from "./config-writes";
import { pricingEffectRow, pricingPlanRow, pricingScheduleStatements } from "./pricing-writes";
import { insertEvent } from "./device-event-repository";
import { assetHoldingDeleteStatements, assetHoldingUpsertStatements } from "./asset-holding-statements";
import { proofStatements } from "./proof-writes";
import { sqlShop } from "./shop-scope";
import { sessionWriteError, visitStatements } from "./visit-writes";
import type { CreateSqlRepositoriesInput, SqlStatement, SqlValue } from "./repositories";

/** An event and what it changes. */
export type ShopEventCommit = { event: ShopEvent; effects: readonly EventEffect[] };

/** A `ShopEventStore` that can also commit what happened to several players at once. */
export type SqlShopEventStore = {
  commit(event: ShopEvent, effects: readonly EventEffect[]): Promise<DeviceEvent>;
  /** All of the events with all of their effects, or none. */
  commitAll(commits: readonly ShopEventCommit[]): Promise<DeviceEvent[]>;
};

type Written = { records: EventEffectRecord[]; statements: SqlStatement[] };

/** The player an effect on a player is about; such an effect cannot go with an event about nobody. */
function playerOf(event: ShopEvent): string {
  if (!event.playerId) throw new Error(`Event ${event.name} changes a player but names none.`);
  return event.playerId;
}

/** A row of the shop's setup added, edited or removed. */
function writeConfig(effect: Extract<EventEffect, { kind: "config" }>, event: ShopEvent, input: CreateSqlRepositoriesInput): Written {
  const { entity, key, name, before, after } = effect;
  const changes = configChanges(entity, before, after);
  const action = configAction(before, after);
  // A row left as it was is not written, and the event says nothing of it.
  if (action === "updated" && !changes.length) return { records: [], statements: [] };
  return {
    records: [{ kind: "config", entity, id: Object.values(key).join("/"), name, action, changes }],
    statements: configStatements(sqlShop(input.executor), effect, event.occurredAt),
  };
}

/** How one kind of effect is carried out, and what its event keeps saying of it. */
type EffectWriter<Kind extends EventEffect["kind"]> = (
  effect: Extract<EventEffect, { kind: Kind }>,
  event: ShopEvent,
  input: CreateSqlRepositoriesInput,
) => Written | Promise<Written>;

const effectWriters: { [Kind in EventEffect["kind"]]: EffectWriter<Kind> } = {
  asset: (effect, event, input) => ({
    records: effect.changes.map(({ assetType, assetCode, delta, reason }) => {
      // The column this replaced refused anything but whole stored units.
      if (!Number.isInteger(delta)) throw new Error(`Asset change of ${assetType}/${assetCode} is not a whole number of stored units.`);
      return { kind: "asset", assetType, assetCode, delta, reason };
    }),
    statements: [
      ...assetHoldingUpsertStatements(input, playerOf(event), effect.holdings.upserts),
      ...assetHoldingDeleteStatements(input.executor, playerOf(event), effect.holdings.deleteIds),
    ],
  }),
  claim: ({ claim }, _event, input) => ({
    records: [{ kind: "claim", presentId: claim.presentId, codeId: claim.codeId }],
    statements: [{
      sql: `INSERT INTO present_claims (shop_id, id, player_id, present_id, code_id, claimed_at) VALUES (${sqlShop(input.executor)}, ?, ?, ?, ?, ?)`,
      params: [input.id(), claim.playerId, claim.presentId, claim.codeId, claim.claimedAt.toISOString()],
    }],
  }),
  player: ({ player }, _event, input) => ({
    records: [{ kind: "player" }],
    statements: [{
      sql: `INSERT INTO players (shop_id, id, display_name, status, created_at) VALUES (${sqlShop(input.executor)}, ?, ?, ?, ?)`,
      params: [player.id, player.displayName, player.status, player.createdAt.toISOString()],
    }],
  }),
  player_update: (effect, event, input) => {
    const sets: string[] = [];
    const params: SqlValue[] = [];
    const record: Extract<EventEffectRecord, { kind: "player_update" }> = { kind: "player_update" };
    if (effect.status !== undefined) {
      sets.push("status = ?");
      params.push(effect.status);
      record.status = effect.status;
    }
    if (effect.displayName !== undefined) {
      sets.push("display_name = ?");
      params.push(effect.displayName);
      record.displayName = effect.displayName;
    }
    if (effect.reportExcluded !== undefined) {
      sets.push("report_excluded = ?");
      params.push(effect.reportExcluded ? 1 : 0);
      record.reportExcluded = effect.reportExcluded;
    }
    if (effect.privacyMode !== undefined) {
      sets.push("privacy_mode = ?");
      params.push(effect.privacyMode ? 1 : 0);
      record.privacyMode = effect.privacyMode;
    }
    if (!sets.length) return { records: [], statements: [] };
    params.push(playerOf(event));
    return {
      records: [record],
      statements: [{
        sql: `UPDATE players SET ${sets.join(", ")} WHERE shop_id = ${sqlShop(input.executor)} AND id = ?`,
        params,
      }],
    };
  },
  player_card: (effect, event, input) => {
    const shop = sqlShop(input.executor);
    const record = { kind: "player_card" as const, action: effect.action, cardId: effect.cardId, cardType: effect.cardType };
    if (effect.action === "unbind") return {
      records: [record],
      statements: [{ sql: `DELETE FROM player_cards WHERE shop_id = ${shop} AND player_id = ? AND id = ?`, params: [playerOf(event), effect.cardId] }],
    };
    return {
      records: [record],
      // Someone binding the same card meanwhile breaks its uniqueness here, and with it the whole commit.
      statements: [{
        sql: `INSERT INTO player_cards(shop_id, id, player_id, card_hash, card_encrypted, card_type, source, created_at, last_used_at)
              VALUES (${shop}, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [effect.cardId, playerOf(event), effect.cardHash, effect.cardEncrypted, effect.cardType, effect.source,
          event.occurredAt.toISOString(), event.occurredAt.toISOString()],
      }],
    };
  },
  cashier_card: ({ cardKind, cardUid }, event, input) => ({
    records: [{ kind: "cashier_card", cardKind }],
    statements: [{
      sql: `INSERT INTO cashier_profiles (shop_id, player_id, card_kind, card_uid, created_at) VALUES (${sqlShop(input.executor)}, ?, ?, ?, ?)`,
      params: [playerOf(event), cardKind, cardUid, event.occurredAt.toISOString()],
    }],
  }),
  player_identity: (effect, event, input) => {
    const shop = sqlShop(input.executor);
    const { provider, subject } = effect;
    if (effect.action === "rename") return {
      records: [{ kind: "player_identity", action: "rename", provider, subject, displayName: effect.displayName }],
      statements: [{
        sql: `UPDATE player_identities SET display_name = ? WHERE shop_id = ${shop} AND player_id = ? AND provider = ? AND subject = ?`,
        params: [effect.displayName, playerOf(event), provider, subject],
      }],
    };
    const { action, createdAt } = effect;
    return action === "bind"
      ? {
          records: [{ kind: "player_identity", action, provider, subject }],
          statements: [{
            // Bound to this player already, nothing changes. Someone else's, the row is made
            // impossible and the whole commit fails: an event never says a binding that is not there.
            sql: `INSERT INTO player_identities (shop_id, player_id, provider, subject, created_at)
                  VALUES (${shop}, ?, ?, ?, ?)
                  ON CONFLICT(shop_id, provider, subject) DO UPDATE SET
                    player_id = CASE WHEN player_identities.player_id = excluded.player_id THEN player_identities.player_id END`,
            params: [playerOf(event), provider, subject, (createdAt ?? event.occurredAt).toISOString()],
          }],
        }
      : {
          records: [{ kind: "player_identity", action, provider, subject }],
          statements: [{
            sql: `DELETE FROM player_identities WHERE shop_id = ${shop} AND player_id = ? AND provider = ? AND subject = ?`,
            params: [playerOf(event), provider, subject],
          }],
        };
  },
  // Its primary key is the transfer: a second use of it fails the whole commit.
  payment: ({ receipt }, event, input) => ({
    records: [{ kind: "payment", platform: receipt.platform, orderNumber: receipt.orderNumber }],
    statements: [{
      sql: `INSERT INTO verified_payment_receipts (shop_id, platform, order_number, purchase_id, amount_cents, payment_time, time_zone, created_at)
            VALUES (${sqlShop(input.executor)}, ?, ?, ?, ?, ?, ?, ?)`,
      params: [receipt.platform, receipt.orderNumber, event.id, receipt.amountCents, receipt.paymentTime, receipt.timeZone, event.occurredAt.toISOString()],
    }],
  }),
  visit: (effect, _event, input) => ({
    records: ([["closed", effect.close], ["opened", effect.open], ["paid", effect.pay]] as const).flatMap(([change, sessions]) =>
      (sessions ?? []).map((session) => ({ kind: "visit" as const, change, sessionId: session.id, planId: session.pricingConfigId ?? null }))),
    statements: visitStatements(sqlShop(input.executor), effect),
  }),
  // The table is the platform's (`table_seats`): a shop has one place per player.
  seat: ({ seat, leftResourceId }, event, input) => {
    const shop = sqlShop(input.executor);
    return {
      records: [{ kind: "seat", resourceId: seat?.resourceId ?? null, leftResourceId: leftResourceId ?? null }],
      statements: [
        { sql: `DELETE FROM table_seats WHERE shop_id = ${shop} AND player_id = ?`, params: [playerOf(event)] },
        ...(seat ? [{
          sql: `INSERT INTO table_seats(shop_id, player_id, machine_id, session_id, entry_session_id, entry_owned, joined_at)
                VALUES (${shop}, ?, ?, ?, ?, ?, ?)`,
          params: [playerOf(event), seat.resourceId, seat.sessionId, seat.entrySessionId, seat.entryOwned ? 1 : 0, seat.joinedAt],
        }] : []),
      ],
    };
  },
  bill: async (effect, _event, input) => ({
    records: [{ kind: "bill", checkoutId: effect.checkout.id }],
    statements: await billStatements(input, effect),
  }),
  proofs: ({ orderId, proofs }, _event, input) => ({
    records: [{ kind: "proofs", orderId, count: proofs.length }],
    statements: proofStatements(sqlShop(input.executor), orderId, proofs),
  }),
  binding_code: ({ userId, codeHash }, _event, input) => ({
    records: [{ kind: "binding_code" }],
    statements: [{
      sql: `DELETE FROM platform_binding_codes WHERE shop_id = ${sqlShop(input.executor)} AND user_id = ? AND code_hash = ?`,
      params: [userId, codeHash],
    }],
  }),
  identity_conversion: ({ sourceProvider, targetProvider }, _event, input) => {
    const shop = sqlShop(input.executor);
    return {
      records: [{ kind: "identity_conversion", sourceProvider, targetProvider }],
      statements: [
        // Where the same player already holds both, the old one goes; the table's uniqueness
        // refuses the whole commit if someone else took a target meanwhile.
        {
          sql: `DELETE FROM player_identities AS old WHERE shop_id = ${shop} AND provider = ?
                AND EXISTS(SELECT 1 FROM player_identities destination WHERE destination.shop_id = old.shop_id
                  AND destination.provider = ? AND destination.subject = old.subject AND destination.player_id = old.player_id)`,
          params: [sourceProvider, targetProvider],
        },
        { sql: `UPDATE player_identities SET provider = ? WHERE shop_id = ${shop} AND provider = ?`, params: [targetProvider, sourceProvider] },
      ],
    };
  },
  stock: ({ resourceId, changes }, _event, input) => {
    const shop = sqlShop(input.executor);
    const where = `shop_id = ${shop} AND resource_id = ? AND product_id = ?`;
    return {
      records: changes.map((change) => ({ kind: "stock" as const, resourceId, ...change })),
      statements: changes.map((change): SqlStatement => {
        const key = [resourceId, change.productId];
        // Taking more than is left breaks the table's constraint, and with it the whole commit.
        if ("delta" in change) return { sql: `UPDATE resource_shop_stock SET quantity = quantity + ? WHERE ${where}`, params: [change.delta, ...key] };
        if (change.quantity === null) return { sql: `DELETE FROM resource_shop_stock WHERE ${where}`, params: key };
        return {
          sql: `INSERT INTO resource_shop_stock(shop_id, resource_id, product_id, quantity) VALUES (${shop}, ?, ?, ?)
                ON CONFLICT(shop_id, resource_id, product_id) DO UPDATE SET quantity = excluded.quantity`,
          params: [...key, change.quantity],
        };
      }),
    };
  },
  config: (effect, event, input) => writeConfig(effect, event, input),
  pricing_plan: ({ before, after }, event, input) => writeConfig({
    kind: "config", entity: "pricing_plan", key: { id: after.id }, name: after.name,
    before: before && pricingPlanRow(before), after: pricingPlanRow(after),
  }, event, input),
  pricing_effect: ({ before, after }, event, input) => writeConfig({
    kind: "config", entity: "pricing_effect", key: { id: after.id }, name: after.name,
    before: before && pricingEffectRow(before), after: pricingEffectRow(after),
  }, event, input),
  asset_definition: ({ before, after }, event, input) => writeConfig({
    kind: "config", entity: "asset_definition", key: { type: after.type, code: after.code }, name: after.name,
    before: before && assetDefinitionRow(before), after: assetDefinitionRow(after),
  }, event, input),
  present: ({ before, after }, event, input) => writeConfig({
    kind: "config", entity: "present", key: { id: after.id }, name: after.name,
    before: before && presentRow(before), after: presentRow(after),
  }, event, input),
  redeem_code: ({ before, after }, event, input) => writeConfig({
    kind: "config", entity: "redeem_code", key: { id: after.id }, name: maskedRedeemCode(after.code),
    before: redeemCodeRow(before), after: redeemCodeRow(after),
  }, event, input),
  redeem_codes: ({ presentName, codes }, _event, input) => ({
    records: codes.length
      ? [{ kind: "redeem_codes", presentId: codes[0]!.presentId, presentName, codeIds: codes.map((code) => code.id) }]
      : [],
    statements: redeemCodeInserts(sqlShop(input.executor), codes),
  }),
  app_setting: ({ key, before, after }, event, input) => writeConfig({
    kind: "config", entity: "shop_setting", key: { key }, name: appSettingName(key),
    before: before === undefined ? null : { value_json: JSON.stringify(before) }, after: { value_json: JSON.stringify(after) },
  }, event, input),
  pricing_schedule: (effect, event, input) => ({
    records: [{ kind: "pricing_schedule", changeId: effect.changeId, name: effect.name, action: effect.step.action }],
    statements: pricingScheduleStatements(sqlShop(input.executor), effect, event.occurredAt),
  }),
  receipt_closed: ({ resourceId, userId }, _event, input) => ({
    records: [{ kind: "receipt_closed", resourceId }],
    statements: [{
      sql: `DELETE FROM resource_shop_receipts WHERE shop_id = ${sqlShop(input.executor)} AND resource_id = ? AND user_id = ?`,
      params: [resourceId, userId],
    }],
  }),
  kiosk_cart: ({ resourceId, userId, receipt, receiptExpiresAt }, _event, input) => {
    const shop = sqlShop(input.executor);
    return {
      records: [{ kind: "kiosk_cart", resourceId }],
      statements: [
        {
          sql: `INSERT INTO resource_shop_receipts(shop_id, resource_id, user_id, receipt_json, expires_at) VALUES (${shop}, ?, ?, ?, ?)
                ON CONFLICT(shop_id, resource_id, user_id) DO UPDATE SET receipt_json = excluded.receipt_json, expires_at = excluded.expires_at`,
          params: [resourceId, userId, JSON.stringify(receipt), receiptExpiresAt.toISOString()],
        },
      ],
    };
  },
  occupancy: ({ resourceId, source, at, close, refresh, start }, _event, input) => {
    const shop = sqlShop(input.executor);
    const atIso = at.toISOString();
    const statements: SqlStatement[] = [
      ...(close ?? []).map((item) => ({
        sql: `UPDATE resource_occupancies SET ended_at = ?, end_reason = ? WHERE shop_id = ${shop} AND id = ? AND ended_at IS NULL`,
        params: [atIso, item.reason, item.id],
      })),
      ...(refresh ?? []).map((item) => ({
        sql: `UPDATE resource_occupancies SET last_seen_at = ?, expires_at = ? WHERE shop_id = ${shop} AND id = ? AND ended_at IS NULL`,
        params: [atIso, item.expiresAt.toISOString(), item.id],
      })),
      ...(start ? [{
        sql: `INSERT INTO resource_occupancies(shop_id, id, resource_id, player_id, source, started_at, last_seen_at, expires_at, session_ids_json)
              VALUES (${shop}, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          start.id,
          resourceId,
          start.playerId,
          source,
          atIso,
          atIso,
          start.expiresAt ? start.expiresAt.toISOString() : null,
          JSON.stringify(start.sessionIds ?? []),
        ],
      }] : []),
    ];
    const records: EventEffectRecord[] = start
      ? [{ kind: "occupancy", resourceId, action: "started", ...(close?.length ? { replacedCount: close.length } : {}) }]
      : close?.length
        ? [{ kind: "occupancy", resourceId, action: "ended" }]
        : refresh?.length
          ? [{ kind: "occupancy", resourceId, action: "refreshed" }]
          : [];
    return { records, statements };
  },
};

const write = (effect: EventEffect, event: ShopEvent, input: CreateSqlRepositoriesInput) =>
  (effectWriters[effect.kind] as EffectWriter<EventEffect["kind"]>)(effect, event, input);

/** The effects that edit a row someone else may have changed meanwhile. */
const ROW_EDITS: ReadonlySet<EventEffect["kind"]> = new Set(["config", "pricing_plan", "pricing_effect", "asset_definition", "present", "redeem_code", "app_setting"]);

export function createShopEventStore(input: CreateSqlRepositoriesInput): SqlShopEventStore {
  async function commitAll(commits: readonly ShopEventCommit[]): Promise<DeviceEvent[]> {
    const rows: DeviceEvent[] = [];
    const statements: SqlStatement[] = [];
    for (const { event, effects } of commits) {
      const written: Written[] = [];
      for (const effect of effects) written.push(await write(effect, event, input));
      const records = written.flatMap((effect) => effect.records);
      const row: DeviceEvent = {
        id: event.id,
        deviceId: event.resourceId ?? null,
        capability: event.capability ?? "shop",
        kind: "signal",
        name: event.name,
        operationId: event.operationId ?? null,
        parentOperationId: event.parentOperationId ?? null,
        origin: event.origin ?? "platform",
        playerId: event.playerId,
        staffId: event.staffId ?? null,
        payload: event.payload,
        occurredAt: event.occurredAt,
        via: event.via ?? null,
        ...(records.length ? { effects: records } : {}),
      };
      rows.push(row);
      // The event goes in before its effects: a second commit of the same happening fails on it.
      statements.push(insertEvent(sqlShop(input.executor), row), ...written.flatMap((effect) => effect.statements));
    }
    if (!statements.length) return rows;
    try {
      await input.executor.batch(statements);
    } catch (error) {
      if (String((error as Error)?.message ?? error).includes("NOT NULL constraint failed: player_identities.player_id"))
        throw new PrismDomainError("Identity is already bound to another player.", "IDENTITY_ALREADY_BOUND");
      if (String((error as Error)?.message ?? error).includes("resource_shop_stock_not_negative"))
        throw new PrismDomainError("库存不足，请重新选购", "SHOP_OUT_OF_STOCK");
      if (commits.some(({ effects }) => effects.some((effect) => ROW_EDITS.has(effect.kind)))
        && String((error as Error)?.message ?? error).includes("UNIQUE constraint failed"))
        throw new PrismDomainError("刚刚有人改过这项设置，请刷新后重试", "CONFIG_CHANGED_MEANWHILE");
      throw sessionWriteError(error);
    }
    return rows;
  }
  return {
    commitAll,
    async commit(event, effects) {
      return (await commitAll([{ event, effects }]))[0]!;
    },
  };
}
