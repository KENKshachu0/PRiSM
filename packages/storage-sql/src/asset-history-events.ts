/**
 * Turns the asset transactions and ledger lines of before events carried their
 * effects into events, one per transaction, under the transaction's id: that id
 * is what still keeps the same happening from being committed twice. A line
 * that belonged to no transaction becomes an event of its own.
 *
 * `transactions` and `ledger` are relations with the old tables' columns (and
 * `shop_id`). Migration `20261130041402_asset_changes_into_events.sql` runs
 * these statements over the tables themselves (a test holds the two together);
 * a backup file written before then runs them over its staged rows.
 */
export function assetHistoryEventStatements(transactions: string, ledger: string, target = "shop_events"): string[] {
  const columns = "shop_id,id,device_id,capability,kind,name,origin,player_id,payload_json,occurred_at,effects_json";
  const change = "json_object('kind','asset','assetType',l.asset_type,'assetCode',l.asset_code,'delta',l.delta,'reason',l.reason)";
  return [
    `INSERT INTO ${target} (${columns})
WITH changes AS (
  SELECT l.shop_id, l.transaction_id, json_group_array(${change}) AS effects
  FROM ${ledger} l WHERE l.transaction_id IS NOT NULL GROUP BY l.shop_id, l.transaction_id
)
SELECT t.shop_id, t.id, NULL, 'shop', 'signal', 'assets.recorded', 'platform', t.player_id,
  json_set(COALESCE(t.metadata_json, '{}'), '$.kind', t.kind, '$.refId', t.ref_id), t.created_at, c.effects
FROM ${transactions} t LEFT JOIN changes c ON c.shop_id = t.shop_id AND c.transaction_id = t.id
WHERE true ON CONFLICT(shop_id, id) DO NOTHING`,
    `INSERT INTO ${target} (${columns})
SELECT l.shop_id, 'ledger:' || l.id, NULL, 'shop', 'signal', 'assets.recorded', 'platform', l.player_id,
  json_object('kind', l.reason, 'refId', l.ref_id), l.created_at, json_array(${change})
FROM ${ledger} l
WHERE l.transaction_id IS NULL OR NOT EXISTS (SELECT 1 FROM ${transactions} t WHERE t.shop_id = l.shop_id AND t.id = l.transaction_id)
ON CONFLICT(shop_id, id) DO NOTHING`,
  ];
}

/** History carried over from the old tables: it explains holdings, and what it says happened has its own events. */
export const RECORDED_HISTORY_EVENT = "assets.recorded";
