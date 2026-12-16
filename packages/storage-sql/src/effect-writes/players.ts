import type { CustomWrites } from "./types";

export const playerWrites: CustomWrites<"player_card" | "player_identity" | "identity_conversion" | "player_delete"> = {
  player_card: {
    statements: (effect, { shop, event, playerId }) => {
      // Someone binding the same card meanwhile breaks its uniqueness here, and with it the whole commit.
      return [{
        sql: `INSERT INTO player_cards(shop_id, id, player_id, card_hash, card_encrypted, card_type, source, created_at, last_used_at)
              VALUES (${shop}, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [effect.cardId, playerId(), effect.cardHash, effect.cardEncrypted, effect.cardType, effect.source,
          event.occurredAt.toISOString(), event.occurredAt.toISOString()],
      }];
    },
  },
  player_identity: {
    statements: (effect, { shop, event, playerId }) => {
      const { provider, subject } = effect;
      const where = `shop_id = ${shop} AND player_id = ? AND provider = ? AND subject = ?`;
      if (effect.action === "rename") {
        return [{ sql: `UPDATE player_identities SET names_json = ? WHERE ${where}`, params: [effect.namesJson, playerId(), provider, subject] }];
      }
      if (effect.action === "unbind")
        return [{ sql: `DELETE FROM player_identities WHERE ${where}`, params: [playerId(), provider, subject] }];
      const initialNamesJson = effect.namesJson ?? (effect.displayName?.trim() ? JSON.stringify({ default: effect.displayName.trim() }) : null);
      return [{
        // Bound to this player already, nothing changes. Someone else's, the row is made
        // impossible and the whole commit fails: an event never says a binding that is not there.
        sql: `INSERT INTO player_identities (shop_id, player_id, provider, subject, created_at, names_json)
              VALUES (${shop}, ?, ?, ?, ?, ?)
              ON CONFLICT(shop_id, provider, subject) DO UPDATE SET
                player_id = CASE WHEN player_identities.player_id = excluded.player_id THEN player_identities.player_id END,
                names_json = COALESCE(player_identities.names_json, excluded.names_json)`,
        params: [playerId(), provider, subject, (effect.createdAt ?? event.occurredAt).toISOString(), initialNamesJson],
      }];
    },
    refusals: [{
      when: "NOT NULL constraint failed: player_identities.player_id",
      code: "IDENTITY_ALREADY_BOUND",
      message: "Identity is already bound to another player.",
    }],
  },
  identity_conversion: {
    // Where the same player already holds both, the old one goes; the table's uniqueness
    // refuses the whole commit if someone else took a target meanwhile.
    statements: ({ sourceProvider, targetProvider }, { shop }) => [
      {
        sql: `DELETE FROM player_identities AS old WHERE shop_id = ${shop} AND provider = ?
              AND EXISTS(SELECT 1 FROM player_identities destination WHERE destination.shop_id = old.shop_id
                AND destination.provider = ? AND destination.subject = old.subject AND destination.player_id = old.player_id)`,
        params: [sourceProvider, targetProvider],
      },
      { sql: `UPDATE player_identities SET provider = ? WHERE shop_id = ${shop} AND provider = ?`, params: [targetProvider, sourceProvider] },
    ],
  },
  player_delete: {
    statements: (_effect, { shop, playerId }) => {
      const id = playerId();
      return [
        { sql: `DELETE FROM player_identities WHERE shop_id = ${shop} AND player_id = ?`, params: [id] },
        { sql: `DELETE FROM player_cards WHERE shop_id = ${shop} AND player_id = ?`, params: [id] },
        { sql: `DELETE FROM cashier_profiles WHERE shop_id = ${shop} AND player_id = ?`, params: [id] },
        { sql: `DELETE FROM player_sessions WHERE shop_id = ${shop} AND player_id = ?`, params: [id] },
        { sql: `DELETE FROM resource_occupancies WHERE shop_id = ${shop} AND player_id = ? AND ended_at IS NOT NULL`, params: [id] },
        { sql: `DELETE FROM payment_proof_uploads WHERE shop_id = ${shop} AND player_id = ?`, params: [id] },
        { sql: `DELETE FROM players WHERE shop_id = ${shop} AND id = ?`, params: [id] },
      ];
    },
    refusals: [{
      when: "FOREIGN KEY constraint failed",
      code: "PLAYER_HAS_RECORDS",
      message: "该玩家存在关联业务记录，无法删除。",
    }],
  },
};
