import type { D1DatabaseLike } from "@prism/adapter-d1";
import type { AuthUser, StaffPrincipal } from "./bindings.js";
import { jsonError } from "./http.js";
import {
  ALL_MCP_PERMISSIONS,
  hasWritePermission,
  MCP_READ_PERMISSIONS,
  normalizePermissions,
  parseScopes,
  parseStoredPermissions,
  deriveEffectiveScope,
  type McpPermission,
} from "./mcp-permissions.js";

export type McpAuthorizationStatus =
  | "active"
  | "renewable"
  | "expired"
  | "revoked";

export type McpStaffRoleResult = {
  staffRole: StaffPrincipal["staffRole"] | null;
  canWrite: boolean;
};

export type AccessibleMcpShop = {
  id: string;
  publicId: string;
  name: string;
  timeZone: string;
  staffRole: StaffPrincipal["staffRole"];
  canWrite: boolean;
};

export type McpAuthorizedShopView = {
  id: string;
  publicId: string;
  name: string;
  staffRole: StaffPrincipal["staffRole"] | null;
  canWrite: boolean;
};

export type UserMcpAuthorizationView = {
  id: string;
  clientId: string;
  clientName: string;
  shopIds: string[];
  shops: McpAuthorizedShopView[];
  redirectUri: string;
  requestedScope: string;
  scope: string;
  permissions: McpPermission[];
  offlineAccessRequested: boolean;
  offlineAccessEnabled: boolean;
  status: McpAuthorizationStatus;
  accessActive: boolean;
  refreshActive: boolean;
  accessExpiresAt: string | null;
  refreshExpiresAt: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  lastRefreshedAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  userAgent: string | null;
  canWrite: boolean;
  hasAccessibleShop: boolean;
};

type AuthorizationRow = {
  id: string;
  clientId: string;
  clientName: string;
  shopIdsJson: string | null;
  redirectUri: string;
  requestedScope: string;
  scope: string;
  permissionsJson: string | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  lastRefreshedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
  userAgent: string | null;
  accessExpiresAt: string | null;
  refreshExpiresAt: string | null;
};

export function computeEffectiveStaffRole(
  userRole: AuthUser["role"],
  memberRole: string | null | undefined,
  staffRole: StaffPrincipal["staffRole"] | null | undefined,
  staffStatus: string | null | undefined,
): McpStaffRoleResult {
  if (!memberRole && userRole !== "admin") {
    return { staffRole: null, canWrite: false };
  }
  if (staffStatus === "active" && staffRole) {
    const effectiveRole: StaffPrincipal["staffRole"] =
      staffRole === "owner" &&
      memberRole !== "owner" &&
      userRole !== "admin"
        ? "manager"
        : staffRole;
    return {
      staffRole: effectiveRole,
      canWrite: effectiveRole !== "viewer",
    };
  }
  if (memberRole !== "owner" && userRole !== "admin") {
    return { staffRole: null, canWrite: false };
  }
  return { staffRole: "owner", canWrite: true };
}

export function parseStoredShopIds(
  shopIdsJson: string | null | undefined,
  fallbackShopId?: string | null,
): string[] {
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed && !seen.has(trimmed)) seen.add(trimmed);
  };
  if (shopIdsJson) {
    try {
      const parsed = JSON.parse(shopIdsJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed) add(item);
      }
    } catch {
      // Fall back to legacy single shop_id column if malformed.
    }
  }
  if (seen.size === 0 && fallbackShopId) {
    add(fallbackShopId);
  }
  return [...seen];
}

function computeStatus(input: {
  revokedAt: string | null;
  accessActive: boolean;
  refreshActive: boolean;
}): McpAuthorizationStatus {
  if (input.revokedAt) return "revoked";
  if (input.accessActive) return "active";
  if (input.refreshActive) return "renewable";
  return "expired";
}

export async function resolveUserShopStaffRole(
  db: D1DatabaseLike,
  user: Pick<AuthUser, "id" | "role">,
  shopId: string,
): Promise<McpStaffRoleResult> {
  const [mapping, member] = await Promise.all([
    db
      .prepare(
        `SELECT s.id, s.role, s.status FROM shop_staff_accounts a
         JOIN staff_users s ON s.shop_id = a.shop_id AND s.id = a.staff_id
         WHERE a.shop_id = ? AND a.user_id = ?`,
      )
      .bind(shopId, user.id)
      .first<{
        id: string;
        role: StaffPrincipal["staffRole"];
        status: string;
      }>(),
    db
      .prepare("SELECT role FROM shop_members WHERE shop_id = ? AND user_id = ?")
      .bind(shopId, user.id)
      .first<{ role: string }>(),
  ]);

  return computeEffectiveStaffRole(
    user.role,
    member?.role,
    mapping?.role,
    mapping?.status,
  );
}

export async function listAccessibleShopsForUser(
  db: D1DatabaseLike,
  user: Pick<AuthUser, "id" | "role">,
): Promise<AccessibleMcpShop[]> {
  const joinMembers =
    user.role === "admin"
      ? "LEFT JOIN shop_members m ON m.shop_id = s.id AND m.user_id = ?"
      : "JOIN shop_members m ON m.shop_id = s.id AND m.user_id = ?";
  const rows = await db
    .prepare(
      `SELECT
         s.id AS id,
         s.public_id AS publicId,
         s.name AS name,
         COALESCE((SELECT json_extract(value_json, '$.timeZone') FROM app_settings WHERE shop_id = s.id AND key = 'store.profile'), 'Asia/Shanghai') AS timeZone,
         m.role AS memberRole,
         st.role AS staffRole,
         st.status AS staffStatus
       FROM shops s
       ${joinMembers}
       LEFT JOIN shop_staff_accounts a ON a.shop_id = s.id AND a.user_id = ?
       LEFT JOIN staff_users st ON st.shop_id = a.shop_id AND st.id = a.staff_id
       ORDER BY s.created_at DESC, s.id ASC`,
    )
    .bind(user.id, user.id)
    .all<{
      id: string;
      publicId: string | null;
      name: string;
      timeZone: string | null;
      memberRole: string | null;
      staffRole: StaffPrincipal["staffRole"] | null;
      staffStatus: string | null;
    }>();

  const accessible: AccessibleMcpShop[] = [];
  for (const row of rows.results) {
    const effective = computeEffectiveStaffRole(
      user.role,
      row.memberRole,
      row.staffRole,
      row.staffStatus,
    );
    if (!effective.staffRole) continue;
    accessible.push({
      id: row.id,
      publicId: row.publicId || row.id,
      name: row.name,
      timeZone: row.timeZone || "Asia/Shanghai",
      staffRole: effective.staffRole,
      canWrite: effective.canWrite,
    });
  }
  return accessible;
}

async function hydrateAuthorizationViews(
  db: D1DatabaseLike,
  user: Pick<AuthUser, "id" | "role">,
  rows: readonly AuthorizationRow[],
): Promise<UserMcpAuthorizationView[]> {
  if (rows.length === 0) return [];
  const accessible = await listAccessibleShopsForUser(db, user);
  const accessibleById = new Map(accessible.map((shop) => [shop.id, shop]));

  const parsedRows = rows.map((row) => ({
    row,
    shopIds: parseStoredShopIds(row.shopIdsJson),
  }));

  const missingIds = new Set<string>();
  for (const item of parsedRows) {
    for (const shopId of item.shopIds) {
      if (!accessibleById.has(shopId)) missingIds.add(shopId);
    }
  }

  const missingShopsById = new Map<
    string,
    { id: string; publicId: string; name: string }
  >();
  if (missingIds.size > 0) {
    const basicRows = await db
      .prepare(
        "SELECT id, public_id AS publicId, name FROM shops WHERE id IN (SELECT value FROM json_each(?))",
      )
      .bind(JSON.stringify([...missingIds]))
      .all<{ id: string; publicId: string | null; name: string }>();
    for (const basic of basicRows.results) {
      missingShopsById.set(basic.id, {
        id: basic.id,
        publicId: basic.publicId || basic.id,
        name: basic.name,
      });
    }
  }

  const now = new Date().toISOString();
  return parsedRows.map(({ row, shopIds }) => {
    const accessActive =
      row.revokedAt === null &&
      row.accessExpiresAt !== null &&
      row.accessExpiresAt > now;
    const refreshActive =
      row.revokedAt === null &&
      row.refreshExpiresAt !== null &&
      row.refreshExpiresAt > now;
    const requestedScopes = parseScopes(row.requestedScope);
    const currentScopes = parseScopes(row.scope);
    const shops: McpAuthorizedShopView[] = shopIds.map((shopId) => {
      const live = accessibleById.get(shopId);
      if (live) {
        return {
          id: live.id,
          publicId: live.publicId,
          name: live.name,
          staffRole: live.staffRole,
          canWrite: live.canWrite,
        };
      }
      const basic = missingShopsById.get(shopId);
      return {
        id: shopId,
        publicId: basic?.publicId ?? shopId,
        name: basic?.name ?? "",
        staffRole: null,
        canWrite: false,
      };
    });
    return {
      id: row.id,
      clientId: row.clientId,
      clientName: row.clientName,
      shopIds,
      shops,
      redirectUri: row.redirectUri,
      requestedScope: row.requestedScope,
      scope: row.scope,
      permissions: parseStoredPermissions(row.permissionsJson, row.scope),
      offlineAccessRequested: requestedScopes.has("offline_access"),
      offlineAccessEnabled:
        currentScopes.has("offline_access") &&
        row.revokedAt === null &&
        row.refreshExpiresAt !== null &&
        row.refreshExpiresAt > now,
      status: computeStatus({
        revokedAt: row.revokedAt,
        accessActive,
        refreshActive,
      }),
      accessActive,
      refreshActive,
      accessExpiresAt: row.accessExpiresAt,
      refreshExpiresAt: row.refreshExpiresAt,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastUsedAt: row.lastUsedAt,
      lastRefreshedAt: row.lastRefreshedAt,
      revokedAt: row.revokedAt,
      revokedReason: row.revokedReason,
      userAgent: row.userAgent,
      canWrite: shops.some((shop) => shop.canWrite),
      hasAccessibleShop: shops.some((shop) => shop.staffRole !== null),
    };
  });
}

const AUTHORIZATION_SELECT = `
  SELECT
    a.id,
    a.client_id AS clientId,
    COALESCE(c.name, 'MCP client') AS clientName,
    a.shop_ids_json AS shopIdsJson,
    a.redirect_uri AS redirectUri,
    a.requested_scope AS requestedScope,
    a.scope AS scope,
    a.permissions_json AS permissionsJson,
    a.created_at AS createdAt,
    a.updated_at AS updatedAt,
    a.last_used_at AS lastUsedAt,
    a.last_refreshed_at AS lastRefreshedAt,
    a.expires_at AS expiresAt,
    a.revoked_at AS revokedAt,
    a.revoked_reason AS revokedReason,
    a.user_agent AS userAgent,
    (SELECT MAX(t.expires_at) FROM mcp_tokens t WHERE t.family_id = a.id AND t.user_id = a.user_id) AS accessExpiresAt,
    (SELECT MAX(r.expires_at) FROM mcp_refresh_tokens r WHERE r.family_id = a.id AND r.user_id = a.user_id AND r.consumed_by IS NULL) AS refreshExpiresAt
  FROM mcp_authorizations a
  LEFT JOIN mcp_clients c ON c.id = a.client_id
`;

export async function listUserMcpAuthorizations(
  db: D1DatabaseLike,
  user: Pick<AuthUser, "id" | "role">,
  options: { includeInactive?: boolean } = {},
): Promise<UserMcpAuthorizationView[]> {
  const includeInactive = options.includeInactive ?? true;
  const rows = await db
    .prepare(
      `
      ${AUTHORIZATION_SELECT}
      WHERE a.user_id = ?
      ORDER BY
        CASE WHEN a.revoked_at IS NULL THEN 0 ELSE 1 END,
        COALESCE(a.last_used_at, a.created_at) DESC,
        a.created_at DESC
    `,
    )
    .bind(user.id)
    .all<AuthorizationRow>();

  const hydrated = await hydrateAuthorizationViews(db, user, rows.results);
  const filtered = includeInactive
    ? hydrated
    : hydrated.filter(
        (view) => view.status === "active" || view.status === "renewable",
      );

  filtered.sort((a, b) => {
    const rank = (status: McpAuthorizationStatus) =>
      status === "active" || status === "renewable" ? 0 : 1;
    const rankDiff = rank(a.status) - rank(b.status);
    if (rankDiff !== 0) return rankDiff;
    if (rank(a.status) === 0) {
      const aTime = a.lastUsedAt ?? a.createdAt;
      const bTime = b.lastUsedAt ?? b.createdAt;
      return bTime.localeCompare(aTime) || b.createdAt.localeCompare(a.createdAt);
    }
    const aEnd = a.revokedAt ?? a.expiresAt;
    const bEnd = b.revokedAt ?? b.expiresAt;
    return bEnd.localeCompare(aEnd);
  });

  return filtered;
}

export async function getUserMcpAuthorization(
  db: D1DatabaseLike,
  user: Pick<AuthUser, "id" | "role">,
  authorizationId: string,
): Promise<UserMcpAuthorizationView | null> {
  const row = await db
    .prepare(
      `
      ${AUTHORIZATION_SELECT}
      WHERE a.id = ? AND a.user_id = ?
    `,
    )
    .bind(authorizationId, user.id)
    .first<AuthorizationRow>();
  if (!row) return null;
  const views = await hydrateAuthorizationViews(db, user, [row]);
  return views[0] ?? null;
}

export async function updateMcpAuthorizationPermissions(
  db: D1DatabaseLike,
  user: Pick<AuthUser, "id" | "role">,
  authorizationId: string,
  input: {
    permissions: readonly McpPermission[];
    shopIds?: readonly string[];
    offlineAccess?: boolean;
  },
): Promise<UserMcpAuthorizationView> {
  const current = await getUserMcpAuthorization(db, user, authorizationId);
  if (!current) {
    jsonError(
      404,
      "没有找到这个 OAuth 授权会话",
      "OAUTH_AUTHORIZATION_NOT_FOUND",
    );
  }
  if (current.status === "revoked" || current.status === "expired") {
    jsonError(409, "该 OAuth 会话已失效，无法修改权限", "OAUTH_SESSION_INACTIVE");
  }
  if (input.permissions.length === 0) {
    jsonError(400, "至少需要保留一项权限", "OAUTH_PERMISSION_REQUIRED");
  }

  const ceilingAllowed = new Set(
    normalizePermissions(ALL_MCP_PERMISSIONS, current.requestedScope, true),
  );
  for (const permission of input.permissions) {
    if (!ceilingAllowed.has(permission)) {
      jsonError(
        400,
        "所选权限超出了该应用的原始授权范围",
        "OAUTH_PERMISSION_EXCEEDS_GRANT",
      );
    }
  }

  const normalized = normalizePermissions(
    input.permissions,
    current.requestedScope,
    true,
  );
  if (normalized.length === 0) {
    jsonError(400, "至少需要保留一项权限", "OAUTH_PERMISSION_REQUIRED");
  }

  const availableShops = await listAccessibleShopsForUser(db, user);
  const availableById = new Map(availableShops.map((shop) => [shop.id, shop]));

  let nextShopIds: string[];
  if (input.shopIds !== undefined) {
    const deduped = [...new Set(input.shopIds.map((item) => item.trim()).filter(Boolean))];
    if (deduped.length === 0) {
      jsonError(400, "至少需要保留一个授权店铺", "OAUTH_SHOP_REQUIRED");
    }
    for (const shopId of deduped) {
      if (!availableById.has(shopId)) {
        jsonError(403, "包含无权管理的店铺，无法授权", "OAUTH_SHOP_FORBIDDEN");
      }
    }
    nextShopIds = deduped;
  } else {
    nextShopIds = current.shopIds;
  }

  const nextCanWrite = nextShopIds.some(
    (shopId) => availableById.get(shopId)?.canWrite === true,
  );
  if (hasWritePermission(normalized) && !nextCanWrite) {
    jsonError(
      403,
      "所选店铺中均无写入权限，无法授予写权限",
      "OAUTH_WRITE_ROLE_REQUIRED",
    );
  }

  const currentOfflineEnabled = current.offlineAccessEnabled;
  if (input.offlineAccess === true && !currentOfflineEnabled) {
    jsonError(
      400,
      "无法为未开启或已关闭续期的会话重新开启后台续期，请重新授权",
      "OAUTH_OFFLINE_ACCESS_CANNOT_REENABLE",
    );
  }

  const nextOffline =
    input.offlineAccess === false ? false : currentOfflineEnabled;
  const nextScope = deriveEffectiveScope(
    current.requestedScope,
    normalized,
    nextOffline,
  );
  const now = new Date().toISOString();
  const nextExpiresAt = nextOffline
    ? current.expiresAt
    : current.accessActive && current.accessExpiresAt
      ? current.accessExpiresAt
      : now;
  const permissionsJson = JSON.stringify(normalized);
  const shopIdsJson = JSON.stringify(nextShopIds);

  const statements = [
    db
      .prepare(
        "UPDATE mcp_authorizations SET permissions_json=?, shop_ids_json=?, scope=?, updated_at=?, expires_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL",
      )
      .bind(
        permissionsJson,
        shopIdsJson,
        nextScope,
        now,
        nextExpiresAt,
        current.id,
        user.id,
      ),
    db
      .prepare(
        "UPDATE mcp_tokens SET scope=? WHERE family_id=? AND user_id=?",
      )
      .bind(nextScope, current.id, user.id),
    nextOffline
      ? db
          .prepare(
            "UPDATE mcp_refresh_tokens SET scope=? WHERE family_id=? AND user_id=? AND consumed_by IS NULL",
          )
          .bind(nextScope, current.id, user.id)
      : db
          .prepare(
            "DELETE FROM mcp_refresh_tokens WHERE family_id=? AND user_id=?",
          )
          .bind(current.id, user.id),
  ];

  await db.batch(statements);
  const updated = await getUserMcpAuthorization(db, user, authorizationId);
  if (!updated) {
    jsonError(
      404,
      "没有找到这个 OAuth 授权会话",
      "OAUTH_AUTHORIZATION_NOT_FOUND",
    );
  }
  return updated;
}

export async function revokeMcpAuthorizationById(
  db: D1DatabaseLike,
  userId: string,
  authorizationId: string,
  reason = "user_revoked",
): Promise<void> {
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        "UPDATE mcp_authorizations SET revoked_at=?, revoked_reason=?, updated_at=? WHERE id=? AND user_id=? AND revoked_at IS NULL",
      )
      .bind(now, reason, now, authorizationId, userId),
    db
      .prepare("DELETE FROM mcp_tokens WHERE family_id=? AND user_id=?")
      .bind(authorizationId, userId),
    db
      .prepare(
        "DELETE FROM mcp_refresh_tokens WHERE family_id=? AND user_id=?",
      )
      .bind(authorizationId, userId),
  ]);
}

export async function revokeAllUserMcpAuthorizations(
  db: D1DatabaseLike,
  userId: string,
  shopId?: string,
  reason = "user_revoked_all",
): Promise<{ revokedCount: number }> {
  const now = new Date().toISOString();
  if (shopId) {
    const matching = await db
      .prepare(
        `SELECT id FROM mcp_authorizations
         WHERE user_id = ? AND revoked_at IS NULL
           AND EXISTS (SELECT 1 FROM json_each(shop_ids_json) WHERE value = ?)`,
      )
      .bind(userId, shopId)
      .all<{ id: string }>();
    const ids = matching.results.map((row) => row.id);
    if (ids.length === 0) return { revokedCount: 0 };
    const idsJson = JSON.stringify(ids);
    await db.batch([
      db
        .prepare(
          `UPDATE mcp_authorizations
           SET revoked_at=?, revoked_reason=?, updated_at=?
           WHERE user_id=? AND revoked_at IS NULL AND id IN (SELECT value FROM json_each(?))`,
        )
        .bind(now, reason, now, userId, idsJson),
      db
        .prepare(
          "DELETE FROM mcp_tokens WHERE user_id=? AND family_id IN (SELECT value FROM json_each(?))",
        )
        .bind(userId, idsJson),
      db
        .prepare(
          "DELETE FROM mcp_refresh_tokens WHERE user_id=? AND family_id IN (SELECT value FROM json_each(?))",
        )
        .bind(userId, idsJson),
    ]);
    return { revokedCount: ids.length };
  }

  const countRow = await db
    .prepare(
      "SELECT COUNT(*) AS count FROM mcp_authorizations WHERE user_id=? AND revoked_at IS NULL",
    )
    .bind(userId)
    .first<{ count: number }>();

  await db.batch([
    db
      .prepare(
        "UPDATE mcp_authorizations SET revoked_at=?, revoked_reason=?, updated_at=? WHERE user_id=? AND revoked_at IS NULL",
      )
      .bind(now, reason, now, userId),
    db.prepare("DELETE FROM mcp_tokens WHERE user_id=?").bind(userId),
    db
      .prepare("DELETE FROM mcp_refresh_tokens WHERE user_id=?")
      .bind(userId),
  ]);
  return { revokedCount: Number(countRow?.count ?? 0) };
}

export async function clearInactiveUserMcpAuthorizations(
  db: D1DatabaseLike,
  userId: string,
): Promise<{ deletedCount: number }> {
  const now = new Date().toISOString();
  const result = (await db
    .prepare(
      `DELETE FROM mcp_authorizations
       WHERE user_id = ?
         AND (revoked_at IS NOT NULL OR expires_at <= ?)
         AND NOT EXISTS (
           SELECT 1 FROM mcp_tokens t
           WHERE t.family_id = mcp_authorizations.id AND t.user_id = mcp_authorizations.user_id AND t.expires_at > ?
         )
         AND NOT EXISTS (
           SELECT 1 FROM mcp_refresh_tokens r
           WHERE r.family_id = mcp_authorizations.id AND r.user_id = mcp_authorizations.user_id AND r.consumed_by IS NULL AND r.expires_at > ?
         )`,
    )
    .bind(userId, now, now, now)
    .run()) as { meta?: { changes?: number } } | undefined;
  return { deletedCount: Number(result?.meta?.changes ?? 0) };
}

export async function touchMcpAuthorizationLastUsed(
  db: D1DatabaseLike,
  authorizationId: string,
  now = new Date(),
): Promise<void> {
  const nowStr = now.toISOString();
  const threshold = new Date(now.getTime() - 60_000).toISOString();
  await db
    .prepare(
      "UPDATE mcp_authorizations SET last_used_at=? WHERE id=? AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at < ?)",
    )
    .bind(nowStr, authorizationId, threshold)
    .run();
}

export { MCP_READ_PERMISSIONS };
