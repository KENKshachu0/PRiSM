import {
  ALL_STAFF_PERMISSIONS,
  SHOP_PERMISSIONS,
  normalizeShopPermissions,
  parseShopPermissionsJson,
  type ShopPermission,
} from "@prism/core";
import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../../bindings.js";
import { jsonError } from "../../http.js";
import { requireShopOwner, requireUser } from "../../middleware/auth.js";
import { notifyBotsChangedAfter } from "../../durable-objects/shop-hub-client.js";
import { commitConfig, configEffect, configRemoval, configUpsert } from "../../events/config-events.js";
import { billingAccessRevocation, syncDerivedStaffAccess } from "../../events/billing-access.js";
import { accountName } from "../../resources/account-name.js";
import { scheduleShopQqPanelSync } from "../../resources/qq-bot/index.js";

export const merchantMembersRouter = new Hono<AppBindings>();

const permissionListSchema = z.array(z.enum(SHOP_PERMISSIONS)).max(SHOP_PERMISSIONS.length);

const memberInput = z.object({
  shopId: z.string().min(1),
  user: z.string().trim().min(1).max(80),
  role: z.enum(["owner", "staff"]).default("staff"),
  permissions: permissionListSchema.optional(),
});

const memberPermissionsInput = z.object({
  permissions: permissionListSchema,
});

merchantMembersRouter.get("/shop-members", async (c) => {
  const shopId = c.req.query("shopId");
  if (!shopId) jsonError(400, "请选择店铺", "SHOP_REQUIRED");
  await requireShopOwner(c, shopId, "只有店铺负责人可以查看和管理成员");
  const members = await c.env.DB.prepare(
    `SELECT m.id,m.role,m.permissions_json AS permissionsJson,m.created_at AS createdAt,
            i.username,i.display_name AS displayName,u.id AS userId
    FROM shop_members m JOIN users u ON u.id=m.user_id
    LEFT JOIN auth_identities i ON i.id=(
      SELECT id FROM auth_identities WHERE user_id=u.id
      ORDER BY CASE WHEN provider='munet' THEN 0 ELSE 1 END, created_at LIMIT 1)
    WHERE m.shop_id=? ORDER BY m.created_at ASC`,
  ).bind(shopId).all<{
    id: string;
    role: "owner" | "staff";
    permissionsJson: string | null;
    createdAt: string;
    username: string | null;
    displayName: string | null;
    userId: string;
  }>();
  return c.json({
    members: members.results.map(({ permissionsJson, ...member }) => ({
      ...member,
      permissions: member.role === "owner"
        ? [...ALL_STAFF_PERMISSIONS]
        : parseShopPermissionsJson(permissionsJson),
    })),
  });
});

merchantMembersRouter.post("/shop-members", async (c) => {
  const user = requireUser(c);
  const body = memberInput.parse(await c.req.json());
  await requireShopOwner(c, body.shopId, "只有店铺负责人可以管理成员");
  const target = await c.env.DB.prepare(
    `SELECT u.id FROM users u LEFT JOIN auth_identities i ON i.user_id=u.id
    WHERE u.id=? OR lower(i.username)=lower(?) LIMIT 1`,
  ).bind(body.user, body.user).first<{ id: string }>();
  if (!target) jsonError(404, "没有找到这个用户", "USER_NOT_FOUND");
  const existing = await c.env.DB.prepare(
    "SELECT id, role, permissions_json FROM shop_members WHERE shop_id=? AND user_id=?",
  )
    .bind(body.shopId, target.id)
    .first<{ id: string; role: string; permissions_json: string | null }>();
  const name = await accountName(c.env.DB, target.id);

  let nextPermissions: ShopPermission[];
  if (body.role === "owner") {
    nextPermissions = [];
  } else if (existing?.role === "owner") {
    // Demoting an owner to staff always starts clean with zero permissions.
    nextPermissions = [];
  } else if (body.permissions !== undefined) {
    nextPermissions = normalizeShopPermissions(body.permissions);
  } else if (existing) {
    nextPermissions = parseShopPermissionsJson(existing.permissions_json);
  } else {
    nextPermissions = [];
  }

  const row = {
    user_id: target.id,
    role: body.role,
    permissions_json: JSON.stringify(nextPermissions),
  };

  // Taking the last owner's ownership away is refused by the commit itself.
  const staffSync = body.role === "owner"
    ? await billingAccessRevocation(c.env.DB, body.shopId, target.id, name)
    : existing?.role === "owner"
      ? await billingAccessRevocation(c.env.DB, body.shopId, target.id, name)
      : nextPermissions.length > 0
        ? await syncDerivedStaffAccess(c.env.DB, body.shopId, target.id, name, false, nextPermissions)
        : !existing
          ? await billingAccessRevocation(c.env.DB, body.shopId, target.id, name)
          : await syncDerivedStaffAccess(c.env.DB, body.shopId, target.id, name, false, []);

  const changed = await commitConfig({
    db: c.env.DB, env: c.env, shopId: body.shopId, editor: user, event: existing ? "member.updated" : "member.added", name,
    effects: existing
      ? [await configUpsert(c.env.DB, body.shopId, "member", { id: existing.id }, name, row), staffSync]
      : [configEffect("member", { id: crypto.randomUUID() }, name, null, row), staffSync],
  });
  if (changed) {
    notifyBotsChangedAfter(c, body.shopId);
    scheduleShopQqPanelSync(c, body.shopId, { scopes: ["c2c"] });
  }
  return c.json({ ok: true });
});

merchantMembersRouter.put("/shop-members/:id/permissions", async (c) => {
  const user = requireUser(c);
  const body = memberPermissionsInput.parse(await c.req.json());
  const member = await c.env.DB.prepare(
    "SELECT id, shop_id, user_id, role, permissions_json FROM shop_members WHERE id=?",
  ).bind(c.req.param("id")).first<{
    id: string;
    shop_id: string;
    user_id: string;
    role: string;
    permissions_json: string | null;
  }>();
  if (!member) jsonError(404, "没有找到这个成员", "MEMBER_NOT_FOUND");
  await requireShopOwner(c, member.shop_id, "只有店铺负责人可以管理成员权限");
  if (member.role === "owner") {
    jsonError(409, "店铺负责人天然拥有全部权限，无需单独配置", "OWNER_ROLE_IMMUTABLE");
  }

  const normalized = normalizeShopPermissions(body.permissions);
  const name = await accountName(c.env.DB, member.user_id);
  const row = {
    user_id: member.user_id,
    role: member.role,
    permissions_json: JSON.stringify(normalized),
  };
  const changed = await commitConfig({
    db: c.env.DB,
    env: c.env,
    shopId: member.shop_id,
    editor: user,
    event: "member.permissions_updated",
    name,
    effects: [
      await configUpsert(c.env.DB, member.shop_id, "member", { id: member.id }, name, row),
      await syncDerivedStaffAccess(c.env.DB, member.shop_id, member.user_id, name, false, normalized),
    ],
  });
  if (changed) {
    notifyBotsChangedAfter(c, member.shop_id);
    scheduleShopQqPanelSync(c, member.shop_id, { scopes: ["c2c"] });
  }
  return c.json({ permissions: normalized });
});

merchantMembersRouter.delete("/shop-members/:id", async (c) => {
  const user = requireUser(c);
  const member = await c.env.DB.prepare(
    "SELECT id,shop_id,user_id FROM shop_members WHERE id=?",
  ).bind(c.req.param("id")).first<{ id: string; shop_id: string; user_id: string }>();
  if (!member) jsonError(404, "没有找到这个成员", "MEMBER_NOT_FOUND");
  await requireShopOwner(c, member.shop_id, "只有店铺负责人可以管理成员");
  const name = await accountName(c.env.DB, member.user_id);
  await commitConfig({
    db: c.env.DB, env: c.env, shopId: member.shop_id, editor: user, event: "member.removed", name,
    effects: [
      await configRemoval(c.env.DB, member.shop_id, "member", { id: member.id }, name),
      await billingAccessRevocation(c.env.DB, member.shop_id, member.user_id, name),
    ],
  });
  notifyBotsChangedAfter(c, member.shop_id);
  scheduleShopQqPanelSync(c, member.shop_id, { scopes: ["c2c"] });
  return c.json({ ok: true });
});
