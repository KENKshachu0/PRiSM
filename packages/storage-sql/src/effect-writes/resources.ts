import type { SqlStatement } from "../repositories";
import type { CustomWrites } from "./types";

export const resourceWrites: CustomWrites<"stock" | "occupancy"> = {
  stock: {
    statements: ({ resourceId, changes }, { shop }) => changes.map((change): SqlStatement => {
      const where = `shop_id = ${shop} AND resource_id = ? AND product_id = ?`;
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
    refusals: [{ when: "resource_shop_stock_not_negative", code: "SHOP_OUT_OF_STOCK", message: "库存不足，请重新选购" }],
  },
  occupancy: {
    statements: ({ resourceId, source, at, close, refresh, start }, { shop }) => {
      const atIso = at.toISOString();
      return [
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
    },
  },
};
