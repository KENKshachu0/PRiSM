import type { EventEffect, PricingCapHistoryEntry, PricingHistoryEntry, SettlementRecord } from "@prism/core";
import { maxSqlParametersPerStatement, runSqlValuesInBatches, type CreateSqlRepositoriesInput, type SqlExecutor, type SqlStatement } from "./repositories";
import { sqlShop, shopValues } from "./shop-scope";

type Bill = Extract<EventEffect, { kind: "bill" }>;

/** Every row a bill is: the checkout, each visit's settlement, and what it counts towards later prices. */
export async function billStatements(input: CreateSqlRepositoriesInput, bill: Bill): Promise<SqlStatement[]> {
  const statements: SqlStatement[] = [];
  const collect: SqlExecutor = {
    shopId: input.executor.shopId,
    async first() { throw new Error("A bill is written without reading"); },
    async all() { throw new Error("A bill is written without reading"); },
    async run(sql, params) { statements.push({ sql, params }); },
    async batch(batch) { statements.push(...batch); },
  };
  await writePlayerCheckout(collect, bill.checkout);
  await writeSettlements({ ...input, executor: collect }, bill.settlements, bill.checkout.id);
  await writePricingHistory(collect, bill.pricingHistory);
  await writePricingCapHistory(collect, bill.pricingCapHistory);
  return statements;
}

async function writePlayerCheckout(
  executor: SqlExecutor,
  checkout: Bill["checkout"],
): Promise<void> {
  await executor.run(
    `INSERT INTO player_checkouts (shop_id, id, player_id, subtotal, total, status, settled_at, cashier_staff_id, cashier_method, cashier_collected_at)
     VALUES (${sqlShop(executor)}, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(shop_id, id) DO UPDATE SET
       player_id = excluded.player_id,
       subtotal = excluded.subtotal,
       total = excluded.total,
       status = excluded.status,
       settled_at = excluded.settled_at,
       cashier_staff_id = COALESCE(excluded.cashier_staff_id, player_checkouts.cashier_staff_id),
       cashier_method = COALESCE(excluded.cashier_method, player_checkouts.cashier_method),
       cashier_collected_at = COALESCE(excluded.cashier_collected_at, player_checkouts.cashier_collected_at)`,
    [
      checkout.id,
      checkout.playerId,
      checkout.subtotal,
      checkout.total,
      checkout.status,
      checkout.settledAt.toISOString(),
      checkout.externalPayment?.staffId ?? null,
      checkout.externalPayment?.method ?? null,
      checkout.externalPayment?.collectedAt.toISOString() ?? null,
    ],
  );
  if (checkout.timeline) {
    await executor.run(
      `INSERT INTO checkout_timelines (shop_id, checkout_id, timeline_json) VALUES (${sqlShop(executor)}, ?, ?)
       ON CONFLICT(shop_id, checkout_id) DO UPDATE SET timeline_json = excluded.timeline_json`,
      [checkout.id, JSON.stringify(checkout.timeline)],
    );
  }
}

async function writeSettlements(
  input: CreateSqlRepositoriesInput,
  records: readonly SettlementRecord[],
  checkoutId: string,
): Promise<void> {
  if (records.length === 0) return;
  await runSqlValuesInBatches(
    input.executor,
    records.map(({ settlement }) => [
      input.id(),
      settlement.sessionId,
      checkoutId,
      settlement.subtotal,
      settlement.total,
      settlement.status,
      settlement.settledAt.toISOString(),
    ]),
    (values) => `INSERT INTO settlements (shop_id, id, session_id, checkout_id, subtotal, total, status, settled_at)
                 VALUES ${shopValues(input.executor, values)}
                 ON CONFLICT(shop_id, session_id) DO UPDATE SET
                   checkout_id = excluded.checkout_id,
                   subtotal = excluded.subtotal,
                   total = excluded.total,
                   status = excluded.status,
                   settled_at = excluded.settled_at`,
  );
  const sessionIds = records.map(({ settlement }) => settlement.sessionId);
  await runDeleteByValues(input.executor, "settlement_charge_items", "session_id", sessionIds);
  await runDeleteByValues(input.executor, "settlement_adjustments", "session_id", sessionIds);
  await runSqlValuesInBatches(
    input.executor,
    records.flatMap((record) => record.chargeItems.map((item, index) => [
      item.id,
      record.settlement.sessionId,
      index,
      item.source,
      item.label,
      item.amount,
    ])),
    (values) => `INSERT INTO settlement_charge_items (shop_id, id, session_id, item_order, source, label, amount)
                 VALUES ${shopValues(input.executor, values)}`,
  );
  await runSqlValuesInBatches(
    input.executor,
    records.flatMap((record) => record.adjustments.map((adjustment, index) => [
      adjustment.id,
      record.settlement.sessionId,
      index,
      adjustment.source,
      adjustment.label,
      adjustment.amount,
    ])),
    (values) => `INSERT INTO settlement_adjustments (shop_id, id, session_id, adjustment_order, source, label, amount)
                 VALUES ${shopValues(input.executor, values)}`,
  );
}

async function runDeleteByValues(
  executor: SqlExecutor,
  table: string,
  column: string,
  values: readonly string[],
): Promise<void> {
  const uniqueValues = [...new Set(values)];
  for (let offset = 0; offset < uniqueValues.length; offset += maxSqlParametersPerStatement) {
    const chunk = uniqueValues.slice(offset, offset + maxSqlParametersPerStatement);
    await executor.run(
      `DELETE FROM ${table} WHERE shop_id = ${sqlShop(executor)} AND ${column} IN (${chunk.map(() => "?").join(", ")})`,
      chunk,
    );
  }
}

async function writePricingHistory(executor: SqlExecutor, entries: readonly PricingHistoryEntry[]): Promise<void> {
  await runSqlValuesInBatches(
    executor,
    entries.map((entry) => [
        entry.id,
        entry.playerId,
        entry.pricingConfigId,
        entry.providerId,
        entry.ruleId,
        entry.ruleAnchorAt.toISOString(),
        entry.sessionId,
        entry.amount,
        entry.createdAt.toISOString(),
        entry.metadata ? JSON.stringify(entry.metadata) : null,
    ]),
    (values) => `INSERT INTO pricing_history_entries (shop_id, id, player_id, pricing_config_id, provider_id, rule_id, rule_anchor_at, session_id, amount, created_at, metadata_json)
                 VALUES ${shopValues(executor, values)}
                 ON CONFLICT(shop_id, id) DO UPDATE SET
                   player_id = excluded.player_id,
                   pricing_config_id = excluded.pricing_config_id,
                   provider_id = excluded.provider_id,
                   rule_id = excluded.rule_id,
                   rule_anchor_at = excluded.rule_anchor_at,
                   session_id = excluded.session_id,
                   amount = excluded.amount,
                   created_at = excluded.created_at,
                   metadata_json = excluded.metadata_json`,
  );
}

async function writePricingCapHistory(executor: SqlExecutor, entries: readonly PricingCapHistoryEntry[]): Promise<void> {
  await runSqlValuesInBatches(
    executor,
    entries.map((entry) => [
        entry.id,
        entry.playerId,
        entry.capConfigId,
        entry.capRuleId,
        entry.capAnchorAt.toISOString(),
        JSON.stringify(entry.includedPricingConfigIds),
        JSON.stringify(entry.sessionIds),
        entry.amount,
        entry.createdAt.toISOString(),
        entry.metadata ? JSON.stringify(entry.metadata) : null,
    ]),
    (values) => `INSERT INTO pricing_cap_history_entries (shop_id, id, player_id, cap_config_id, cap_rule_id, cap_anchor_at, included_pricing_config_ids_json, session_ids_json, amount, created_at, metadata_json)
                 VALUES ${shopValues(executor, values)}
                 ON CONFLICT(shop_id, id) DO UPDATE SET
                   player_id = excluded.player_id,
                   cap_config_id = excluded.cap_config_id,
                   cap_rule_id = excluded.cap_rule_id,
                   cap_anchor_at = excluded.cap_anchor_at,
                   included_pricing_config_ids_json = excluded.included_pricing_config_ids_json,
                   session_ids_json = excluded.session_ids_json,
                   amount = excluded.amount,
                   created_at = excluded.created_at,
                   metadata_json = excluded.metadata_json`,
  );
}
