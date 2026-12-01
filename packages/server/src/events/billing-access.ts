/**
 * A member's right to change the shop's billing, kept beside their membership. It goes with the membership: leaving a shop
 * takes it back, so that being added again grants only what is then given.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import type { BillingRole, EventEffect } from "@prism/core";

export async function readBillingAccess(db: D1DatabaseLike, shopId: string, userId: string): Promise<{ staffId: string | null; role: BillingRole }> {
  const row = await db.prepare(
    `SELECT a.staff_id AS staffId, CASE WHEN s.status='active' THEN s.role ELSE 'none' END AS role
     FROM shop_staff_accounts a LEFT JOIN staff_users s ON s.shop_id=a.shop_id AND s.id=a.staff_id
     WHERE a.shop_id=? AND a.user_id=?`,
  ).bind(shopId, userId).first<{ staffId: string; role: BillingRole | null }>();
  return { staffId: row?.staffId ?? null, role: row?.role ?? "none" };
}

/** The effect taking away whatever billing access the account holds at the shop, or `null` when it holds none. */
export async function billingAccessRevocation(db: D1DatabaseLike, shopId: string, userId: string, name: string): Promise<EventEffect | null> {
  const { staffId, role } = await readBillingAccess(db, shopId, userId);
  return staffId && role !== "none" ? { kind: "staff_access", userId, staffId, name, from: role, to: "none" } : null;
}
