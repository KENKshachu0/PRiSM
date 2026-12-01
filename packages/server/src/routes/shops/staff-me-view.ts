import { ALL_STAFF_PERMISSIONS, type StaffMeView } from "@prism/core";
import type { Context } from "hono";
import type { AppBindings, StaffPrincipal, TenantShop } from "../../bindings.js";

/** Public staff/me DTO from before the server consolidation.
 * Internal principal.role ("staff") must not leak.
 */
export async function staffMeView(
  c: Context<AppBindings>,
  shop: TenantShop,
  principal: StaffPrincipal,
): Promise<StaffMeView> {
  const row = await c.env.DB.prepare(
    "SELECT display_name AS displayName FROM staff_users WHERE shop_id=? AND id=?",
  ).bind(shop.id, principal.staffId).first<{ displayName: string }>();

  const permissions = principal.isOwner
    ? [...ALL_STAFF_PERMISSIONS]
    : [...principal.permissions];

  return {
    id: principal.staffId,
    displayName: row?.displayName || c.get("user")?.displayName || principal.staffId,
    role: principal.staffRole,
    isOwner: principal.isOwner,
    canWrite: principal.isOwner || principal.staffRole === "manager",
    permissions,
  };
}
