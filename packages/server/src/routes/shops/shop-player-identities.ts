import type { D1DatabaseLike } from "@prism/adapter-d1";
import { resolvePlayerDefaultName } from "@prism/core";
import { ACCOUNT_PROFILES_SQL } from "../../resources/account-profiles.js";
import { readPlayerDisplayNameRule } from "../../resources/player-names.js";

type PlayerWithIdentities = {
  id?: string;
  playerId?: string;
  displayName?: string | null;
  defaultName?: string;
  identities?: Array<{
    provider: string;
    subject: string;
    displayName?: string;
    names?: Record<string, string>;
  }>;
};

/**
 * Enrich merchant player lists with authoritative `web-account` identities and
 * dynamically resolved `defaultName` (live reference according to the shop's
 * `player.display_name_rule`, without storing copied strings).
 */
export async function withPrismAccountIdentities(
  db: D1DatabaseLike,
  shopId: string,
  data: unknown,
): Promise<unknown> {
  if (
    !data ||
    typeof data !== "object" ||
    !("players" in data) ||
    !Array.isArray(data.players)
  )
    return data;
  const players = data.players as PlayerWithIdentities[];
  const ids = players
    .map((player) => player.id ?? player.playerId)
    .filter((id): id is string => !!id);
  if (!ids.length) return data;
  const [accounts, displayNameRule] = await Promise.all([
    db
      .prepare(
        `SELECT a.player_id, a.user_id, i.display_name, i.username
       FROM ${ACCOUNT_PROFILES_SQL} a
       LEFT JOIN auth_identities i ON i.user_id=a.user_id AND i.provider='munet'
       WHERE a.shop_id=? AND a.player_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(shopId, JSON.stringify(ids))
      .all<{
        player_id: string;
        user_id: string;
        display_name: string | null;
        username: string | null;
      }>(),
    readPlayerDisplayNameRule(db, shopId),
  ]);
  const byPlayer = new Map(
    accounts.results.map((account) => [account.player_id, account]),
  );
  return {
    ...data,
    players: players.map((player) => {
      const playerId = player.id ?? player.playerId ?? "";
      const account = byPlayer.get(playerId);
      const identities = account
        ? [
            ...(player.identities ?? []).filter(
              (existing) => existing.provider !== "web-account",
            ),
            {
              provider: "web-account",
              subject: account.user_id,
              displayName: account.display_name || account.username || undefined,
            },
          ]
        : player.identities;
      const defaultName = resolvePlayerDefaultName(
        { playerId, identities },
        displayNameRule,
      );
      return {
        ...player,
        ...(identities ? { identities } : {}),
        defaultName,
        displayName: defaultName,
      };
    }),
  };
}
