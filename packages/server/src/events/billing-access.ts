/**
 * A member's staff actor row is derived from their membership and fine-grained permissions.
 * Leaving a shop or being demoted from owner revokes it, so nothing stale survives.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import { deriveLegacyBillingRole, type BillingRole, type EventEffect, type ShopPermission } from "@prism/core";

export async function readBillingAccess(db: D1DatabaseLike, shopId: string, userId: string): Promise<{ staffId: string | null; role: BillingRole }> {
  const row = await db.prepare(
    `SELECT a.staff_id AS staffId, CASE WHEN s.status='active' THEN s.role ELSE 'none' END AS role
     FROM shop_staff_accounts a LEFT JOIN staff_users s ON s.shop_id=a.shop_id AND s.id=a.staff_id
     WHERE a.shop_id=? AND a.user_id=?`,
  ).bind(shopId, userId).first<{ staffId: string; role: BillingRole | null }>();
  return { staffId: row?.staffId ?? null, role: row?.role ?? "none" };
}

/** The effect taking away whatever staff access the account holds at the shop, or `null` when it holds none. */
export async function billingAccessRevocation(db: D1DatabaseLike, shopId: string, userId: string, name: string): Promise<EventEffect | null> {
  const { staffId, role } = await readBillingAccess(db, shopId, userId);
  return staffId && role !== "none" ? { kind: "staff_access", userId, staffId, name, from: role, to: "none" } : null;
}

/** Keeps the derived `staff_users` row synchronized with a member's effective permission set. */
export async function syncDerivedStaffAccess(
  db: D1DatabaseLike,
  shopId: string,
  userId: string,
  name: string,
  isOwner: boolean,
  permissions: readonly ShopPermission[],
): Promise<EventEffect | null> {
  const access = await readBillingAccess(db, shopId, userId);
  const target: BillingRole = deriveLegacyBillingRole(isOwner, permissions);
  if (access.role === target) return null;
  if (target === "none" && !access.staffId) return null;
  return {
    kind: "staff_access",
    userId,
    staffId: access.staffId ?? `account:${userId}`,
    name,
    from: access.role,
    to: target,
  };
}
