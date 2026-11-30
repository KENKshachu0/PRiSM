import type { AssetHolding } from "@prism/core";
import { sqlShop, shopValues } from "./shop-scope";
import { insertStatements, maxSqlParametersPerStatement, type CreateSqlRepositoriesInput, type SqlExecutor, type SqlStatement } from "./repositories";

export function assetHoldingUpsertStatements(
  input: CreateSqlRepositoriesInput,
  playerId: string,
  holdings: readonly AssetHolding[],
): SqlStatement[] {
  return insertStatements(
    holdings.map((holding) => [
      holding.id ?? input.id(),
      playerId,
      holding.assetType,
      holding.assetCode,
      holding.quantity,
      holding.activeAt?.toISOString() ?? null,
      holding.expiresAt?.toISOString() ?? null,
    ]),
    (values) => `INSERT INTO asset_holdings (shop_id, id, player_id, asset_type, asset_code, quantity, active_at, expires_at)
                 VALUES ${shopValues(input.executor, values)}
                 ON CONFLICT(shop_id, id) DO UPDATE SET
                   asset_type = excluded.asset_type,
                   asset_code = excluded.asset_code,
                   quantity = excluded.quantity,
                   active_at = excluded.active_at,
                   expires_at = excluded.expires_at
                 WHERE asset_holdings.player_id = excluded.player_id`,
  );
}

export function assetHoldingDeleteStatements(executor: SqlExecutor, playerId: string, deleteIds: readonly string[]): SqlStatement[] {
  const ids = [...new Set(deleteIds)];
  const statements: SqlStatement[] = [];
  for (let offset = 0; offset < ids.length; offset += maxSqlParametersPerStatement - 1) {
    const chunk = ids.slice(offset, offset + maxSqlParametersPerStatement - 1);
    statements.push({
      sql: `DELETE FROM asset_holdings
            WHERE shop_id = ${sqlShop(executor)} AND player_id = ? AND id IN (${chunk.map(() => "?").join(", ")})`,
      params: [playerId, ...chunk],
    });
  }
  return statements;
}
