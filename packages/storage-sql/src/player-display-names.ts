import {
  PLAYER_DISPLAY_NAME_RULE_KEY,
  normalizePlayerDisplayNameRule,
  parseIdentityNames,
  resolvePlayerDefaultName,
  type PlayerDisplayNameRule,
} from "@prism/core";
import type { SqlExecutor } from "./repositories";

const shopLiteral = (executor: SqlExecutor): string =>
  `'${(executor.shopId ?? "legacy").replaceAll("'", "''")}'`;

type IdentityRow = {
  player_id: string;
  provider: string;
  names_json: string | null;
};

type SettingRow = {
  value_json: string;
};

/**
 * Dynamically resolve display names for a batch of players in the current shop
 * using `player_identities.names_json` and `app_settings['player.display_name_rule']`.
 * Never reads a static `players.display_name` column.
 */
export async function resolveSqlPlayerDisplayNames(
  executor: SqlExecutor,
  playerIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(playerIds.filter((id) => Boolean(id)))];
  const result = new Map<string, string>();
  if (!uniqueIds.length) return result;

  const shopLit = shopLiteral(executor);
  const placeholders = uniqueIds.map(() => "?").join(", ");
  const [ruleRow, identityRows] = await Promise.all([
    executor.first<SettingRow>(
      `SELECT value_json FROM app_settings WHERE shop_id = ${shopLit} AND key = ? LIMIT 1`,
      [PLAYER_DISPLAY_NAME_RULE_KEY],
    ),
    executor.all<IdentityRow>(
      `SELECT player_id, provider, names_json
       FROM player_identities
       WHERE shop_id = ${shopLit}
         AND player_id IN (${placeholders})
       ORDER BY created_at ASC`,
      uniqueIds,
    ),
  ]);

  let rule: PlayerDisplayNameRule;
  try {
    rule = normalizePlayerDisplayNameRule(ruleRow?.value_json ? JSON.parse(ruleRow.value_json) : null);
  } catch {
    rule = normalizePlayerDisplayNameRule(null);
  }

  const byPlayer = new Map<string, Array<{ provider: string; names: Record<string, string> }>>();
  for (const row of identityRows) {
    const names = parseIdentityNames(row.names_json);
    const list = byPlayer.get(row.player_id) ?? [];
    list.push({ provider: row.provider, names });
    byPlayer.set(row.player_id, list);
  }

  for (const playerId of uniqueIds) {
    result.set(
      playerId,
      resolvePlayerDefaultName({ playerId, identities: byPlayer.get(playerId) ?? [] }, rule),
    );
  }
  return result;
}
