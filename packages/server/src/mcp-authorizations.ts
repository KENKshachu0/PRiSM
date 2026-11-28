import type { D1DatabaseLike } from "@prism/adapter-d1";

/** Public authorization metadata, without token material or token hashes. */
export async function listMcpAuthorizations(
  db: D1DatabaseLike,
  userId: string,
  shopId: string,
) {
  const rows = await db
    .prepare(
      `
    SELECT t.family_id AS id,c.name AS clientName,MAX(t.scope) AS scope,
      MAX(t.access_expires_at) AS accessExpiresAt,MAX(t.refresh_expires_at) AS refreshExpiresAt
    FROM (
      SELECT family_id,client_id,scope,expires_at AS access_expires_at,NULL AS refresh_expires_at
      FROM mcp_tokens WHERE user_id=? AND shop_id=? AND family_id IS NOT NULL
      UNION ALL
      SELECT family_id,client_id,scope,NULL,expires_at FROM mcp_refresh_tokens
      WHERE user_id=? AND shop_id=? AND consumed_by IS NULL
    ) t JOIN mcp_clients c ON c.id=t.client_id
    GROUP BY t.family_id,c.id,c.name ORDER BY c.name,t.family_id
  `,
    )
    .bind(userId, shopId, userId, shopId)
    .all<{
      id: string;
      clientName: string;
      scope: string;
      accessExpiresAt: string | null;
      refreshExpiresAt: string | null;
    }>();
  const now = new Date().toISOString();
  return rows.results.map((row) => ({
    ...row,
    accessActive: row.accessExpiresAt !== null && row.accessExpiresAt > now,
    refreshActive: row.refreshExpiresAt !== null && row.refreshExpiresAt > now,
  }));
}

export async function revokeMcpAuthorization(
  db: D1DatabaseLike,
  userId: string,
  shopId: string,
  authorizationId: string,
): Promise<void> {
  await db.batch([
    db
      .prepare(
        "DELETE FROM mcp_tokens WHERE family_id=? AND user_id=? AND shop_id=?",
      )
      .bind(authorizationId, userId, shopId),
    db
      .prepare(
        "DELETE FROM mcp_refresh_tokens WHERE family_id=? AND user_id=? AND shop_id=?",
      )
      .bind(authorizationId, userId, shopId),
  ]);
}
