import type { D1DatabaseLike } from "@prism/adapter-d1";
import {
  ALL_STAFF_PERMISSIONS,
  deriveLegacyBillingRole,
  hasAnyShopPermission,
  hasShopPermission,
  parseShopPermissionsJson,
  permissionsForLegacyBillingRole,
  type ShopPermission,
} from "@prism/core";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Context, MiddlewareHandler } from "hono";
import type { AppBindings, AuthUser, StaffPrincipal, TenantShop } from "../bindings.js";
import { addDays, jsonError, nowIso } from "../http.js";
import { randomToken, sha256, sha256Hex } from "../crypto.js";

const cookieName = "arcadelink_session";
const sessionDays = 30;
const OWNER_PERMISSION_SET: ReadonlySet<ShopPermission> = new Set(ALL_STAFF_PERMISSIONS);

export const attachUser: MiddlewareHandler<AppBindings> = async (c, next) => {
  const authHeader = c.req.header("authorization");
  const bearerToken = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1];
  const token = bearerToken || getCookie(c, cookieName);

  // MCP access tokens are validated against their resource and current membership by the MCP route.
  if (bearerToken?.startsWith("prism_mcp_")) {
    c.set("user", null);
    c.set("sessionId", null);
    await next();
    return;
  }

  if (!token) {
    c.set("user", null);
    c.set("sessionId", null);
    await next();
    return;
  }

  const tokenHash = await sha256(token);
  const row = await c.env.DB.prepare(
    `SELECT sessions.id AS session_id, users.id, identities.username, identities.display_name,
            users.role, users.banned_at
     FROM auth_sessions AS sessions
     JOIN users ON users.id = sessions.user_id
     LEFT JOIN auth_identities AS identities ON identities.id = (
       SELECT id FROM auth_identities
       WHERE user_id = users.id
       ORDER BY CASE WHEN provider = 'munet' THEN 0 ELSE 1 END, created_at ASC
       LIMIT 1
     )
     WHERE sessions.token_hash = ? AND sessions.expires_at > ?`,
  )
    .bind(tokenHash, nowIso())
    .first<{
      session_id: string;
      id: string;
      username: string | null;
      display_name: string | null;
      role: AuthUser["role"];
      banned_at: string | null;
    }>();

  if (!row) {
    // Only clear the browser session cookie when the cookie itself was looked up
    // and found missing/expired — never when an unrelated Bearer token failed.
    if (!bearerToken) {
      deleteSessionCookie(c);
    }
    c.set("user", null);
    c.set("sessionId", null);
    await next();
    return;
  }

  c.set("sessionId", row.session_id);
  c.set("user", {
    id: row.id,
    username: row.username ?? "",
    displayName: row.display_name ?? row.username ?? "用户",
    role: row.role,
    bannedAt: row.banned_at,
  });
  await next();
};

export function requireUser(c: Context<AppBindings>): AuthUser {
  const user = c.get("user");
  if (!user) jsonError(401, "请先登录", "AUTHENTICATION_REQUIRED");
  if (user.bannedAt) jsonError(403, "这个账号暂时无法使用", "ACCOUNT_BANNED");
  return user;
}

export function optionalUser(c: Context<AppBindings>): AuthUser | null {
  const user = c.get("user");
  if (user?.bannedAt) return null;
  return user ?? null;
}

export function requireAdmin(c: Context<AppBindings>): AuthUser {
  const user = requireUser(c);
  if (user.role !== "admin") jsonError(403, "你没有管理权限", "FORBIDDEN");
  return user;
}

/** An acting account gets the staff row its events and billing changes are recorded under. */
async function ensureAccountStaff(
  db: D1DatabaseLike,
  shopId: string,
  user: { id: string; displayName: string },
  role: "owner" | "manager" | "viewer",
): Promise<string> {
  const staffId = `account:${user.id}`;
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(
      "INSERT INTO staff_users (shop_id, id, username, display_name, password_hash, password_salt, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?) ON CONFLICT(shop_id, id) DO NOTHING",
    ).bind(shopId, staffId, `account:${user.id}`, user.displayName, crypto.randomUUID(), crypto.randomUUID(), role, now, now),
    db.prepare(
      "INSERT INTO shop_staff_accounts (shop_id, user_id, staff_id) VALUES (?, ?, ?) ON CONFLICT(shop_id, user_id) DO NOTHING",
    ).bind(shopId, user.id, staffId),
  ]);
  return staffId;
}

export async function resolveUserShopAccess(
  db: D1DatabaseLike,
  shopId: string,
  user: Pick<AuthUser, "id" | "role" | "displayName">,
): Promise<{
  isMember: boolean;
  isOwner: boolean;
  staffId: string;
  hasStaffRow: boolean;
  staffRole: "owner" | "manager" | "viewer" | "none";
  permissions: ReadonlySet<ShopPermission>;
}> {
  const [mapping, member] = await Promise.all([
    db.prepare(
      `SELECT s.id FROM shop_staff_accounts a
       JOIN staff_users s ON s.shop_id = a.shop_id AND s.id = a.staff_id
       WHERE a.shop_id = ? AND a.user_id = ?`,
    ).bind(shopId, user.id).first<{ id: string }>(),
    db.prepare("SELECT role, permissions_json FROM shop_members WHERE shop_id = ? AND user_id = ?")
      .bind(shopId, user.id)
      .first<{ role: string; permissions_json: string | null }>(),
  ]);

  const isOwner = user.role === "admin" || member?.role === "owner";
  const isMember = isOwner || Boolean(member);
  const staffId = mapping?.id ?? `account:${user.id}`;

  if (isOwner) {
    return {
      isMember: true,
      isOwner: true,
      staffId,
      hasStaffRow: Boolean(mapping?.id),
      staffRole: "owner",
      permissions: OWNER_PERMISSION_SET,
    };
  }

  if (!member) {
    return {
      isMember: false,
      isOwner: false,
      staffId,
      hasStaffRow: Boolean(mapping?.id),
      staffRole: "none",
      permissions: new Set<ShopPermission>(),
    };
  }

  const permissions = new Set(parseShopPermissionsJson(member.permissions_json));
  const staffRole = deriveLegacyBillingRole(false, permissions);
  return {
    isMember: true,
    isOwner: false,
    staffId,
    hasStaffRow: Boolean(mapping?.id),
    staffRole,
    permissions,
  };
}

/**
 * The staff id an account may change a shop as, for callers without the account's own
 * HTTP request, such as a bot command. `null` when the account lacks the required permission.
 */
export async function writableStaffOfAccount(
  db: D1DatabaseLike,
  shopId: string,
  user: { id: string; displayName: string; role?: AuthUser["role"] },
  requiredPermission?: ShopPermission,
): Promise<string | null> {
  const member = await db
    .prepare("SELECT role, permissions_json FROM shop_members WHERE shop_id = ? AND user_id = ?")
    .bind(shopId, user.id)
    .first<{ role: string; permissions_json: string | null }>();
  if (!member) return null;
  const isOwner = member.role === "owner";
  const permissions = isOwner ? OWNER_PERMISSION_SET : new Set(parseShopPermissionsJson(member.permissions_json));
  if (requiredPermission) {
    if (!isOwner && !permissions.has(requiredPermission)) return null;
  } else if (!isOwner && deriveLegacyBillingRole(false, permissions) !== "manager") {
    return null;
  }
  const mapping = await db
    .prepare(
      `SELECT s.id FROM shop_staff_accounts a
       JOIN staff_users s ON s.shop_id = a.shop_id AND s.id = a.staff_id
       WHERE a.shop_id = ? AND a.user_id = ?`,
    )
    .bind(shopId, user.id)
    .first<{ id: string }>();
  if (mapping?.id) return mapping.id;
  return ensureAccountStaff(db, shopId, user, isOwner ? "owner" : "manager");
}

function resolveShopId(shopOrId: TenantShop | string): string {
  return typeof shopOrId === "string" ? shopOrId : shopOrId.id;
}

export async function resolveShopAccess(
  c: Context<AppBindings>,
  shopOrId: TenantShop | string,
  options?: { ensureStaffRow?: boolean },
): Promise<StaffPrincipal> {
  const shopId = resolveShopId(shopOrId);

  // The standalone runtime issues per-shop admin-session bearer tokens.
  // Resolve those before platform cookies, always against the selected tenant.
  if (!c.get("user")) {
    const token = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
    const deps = c.get("deps");
    if (token && deps) {
      const session = await deps.repositories.system.findAdminSessionByTokenHash(await sha256Hex(token));
      if (session && session.expiresAt.getTime() > Date.now()) {
        const staff = await deps.repositories.system.findStaffUserById(session.staffUserId);
        if (staff?.status === "active") {
          const isOwner = staff.role === "owner";
          const permissions = isOwner
            ? OWNER_PERMISSION_SET
            : new Set(permissionsForLegacyBillingRole(staff.role));
          return {
            role: "staff",
            staffId: staff.id,
            staffRole: staff.role,
            isOwner,
            permissions,
          };
        }
      }
    }
  }

  const user = requireUser(c);
  const access = await resolveUserShopAccess(c.env.DB, shopId, user);
  if (!access.isMember) {
    jsonError(403, "你没有这个店铺的管理权限", "FORBIDDEN");
  }

  let staffId = access.staffId;
  if (options?.ensureStaffRow && !access.hasStaffRow) {
    const rowRole = access.isOwner
      ? "owner"
      : access.staffRole === "manager"
        ? "manager"
        : "viewer";
    staffId = await ensureAccountStaff(c.env.DB, shopId, user, rowRole);
  }

  return {
    role: "staff",
    staffId,
    staffRole: access.staffRole,
    isOwner: access.isOwner,
    permissions: access.permissions,
  };
}

/** Any member of the shop (including a staff member with zero permissions), platform admin, or standalone session. */
export async function requireShopMember(
  c: Context<AppBindings>,
  shopOrId: TenantShop | string,
): Promise<StaffPrincipal> {
  return resolveShopAccess(c, shopOrId);
}

/** Requires shop owner (or platform admin / standalone owner session). */
export async function requireShopOwner(
  c: Context<AppBindings>,
  shopOrId: TenantShop | string,
  message = "只有店铺负责人可以执行此操作",
  options?: { ensureStaffRow?: boolean },
): Promise<StaffPrincipal> {
  const principal = await resolveShopAccess(c, shopOrId, options);
  if (!principal.isOwner) jsonError(403, message, "FORBIDDEN");
  return principal;
}

/** Requires a specific fine-grained shop permission (owners always pass). */
export async function requireShopPermission(
  c: Context<AppBindings>,
  shopOrId: TenantShop | string,
  permission: ShopPermission,
  message = "你没有执行此操作的权限",
  options?: { ensureStaffRow?: boolean },
): Promise<StaffPrincipal> {
  const principal = await resolveShopAccess(c, shopOrId, {
    ensureStaffRow: options?.ensureStaffRow ?? !permission.endsWith(".read"),
  });
  if (!hasShopPermission(principal, permission)) {
    jsonError(403, message, "FORBIDDEN");
  }
  return principal;
}

/** Requires at least one of the listed fine-grained shop permissions (owners always pass). */
export async function requireShopAnyPermission(
  c: Context<AppBindings>,
  shopOrId: TenantShop | string,
  permissions: readonly ShopPermission[],
  message = "你没有执行此操作的权限",
  options?: { ensureStaffRow?: boolean },
): Promise<StaffPrincipal> {
  const principal = await resolveShopAccess(c, shopOrId, options);
  if (!hasAnyShopPermission(principal, permissions)) {
    jsonError(403, message, "FORBIDDEN");
  }
  return principal;
}

/** Legacy compatibility wrapper: checks any permission when readOnly, or any write permission otherwise. */
export async function staffPrincipal(
  c: Context<AppBindings>,
  shop: TenantShop,
  readOnly = false,
): Promise<StaffPrincipal> {
  const principal = await resolveShopAccess(c, shop, { ensureStaffRow: !readOnly });
  if (!principal.isOwner && principal.staffRole === "none") {
    jsonError(403, "没有店铺账务管理权限", "FORBIDDEN");
  }
  if (!readOnly && !principal.isOwner && principal.staffRole === "viewer") {
    jsonError(403, "只读账号不能执行此操作", "FORBIDDEN");
  }
  return principal;
}

export async function createSession(
  c: Context<AppBindings>,
  userId: string,
): Promise<string> {
  const token = randomToken();
  const tokenHash = await sha256(token);
  const expiresAt = addDays(new Date(), sessionDays).toISOString();

  await c.env.DB.prepare(
    "INSERT INTO auth_sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)",
  )
    .bind(crypto.randomUUID(), userId, tokenHash, expiresAt)
    .run();

  setCookie(c, cookieName, token, {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Lax",
    path: "/",
    maxAge: sessionDays * 24 * 60 * 60,
  });

  return token;
}

export async function destroySession(c: Context<AppBindings>): Promise<void> {
  const sessionId = c.get("sessionId");
  if (sessionId) {
    await c.env.DB.prepare("DELETE FROM auth_sessions WHERE id = ?")
      .bind(sessionId)
      .run();
  }
  deleteSessionCookie(c);
}

export function deleteSessionCookie(c: Context<AppBindings>): void {
  deleteCookie(c, cookieName, { path: "/" });
}
