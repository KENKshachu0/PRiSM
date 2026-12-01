import { Hono } from "hono";
import { z } from "zod";
import { withOperationLease } from "@prism/application";
import {
  ALL_STAFF_PERMISSIONS,
  SHOP_PERMISSIONS,
  deriveLegacyBillingRole,
  normalizeShopPermissions,
  parseShopPermissionsJson,
  permissionsForLegacyBillingRole,
} from "@prism/core";
import type { AppBindings } from "../../bindings.js";
import { sha256 } from "../../crypto.js";
import { notifyBotsChangedAfter } from "../../durable-objects/shop-hub-client.js";
import { jsonError } from "../../http.js";
import { requireShopOwner, requireUser } from "../../middleware/auth.js";
import { getShop, getShopDeps } from "../../middleware/tenant.js";
import { commitConfig, configUpsert } from "../../events/config-events.js";
import { syncDerivedStaffAccess } from "../../events/billing-access.js";
import { accountName } from "../../resources/account-name.js";
import { billingSetupEffects, billingSetupSchema } from "../platform/shops.js";
import { DEFAULT_RESOURCE_GROUP_ID } from "../../resources/billing.js";
import { publicSettings } from "./index.js";

/** Shop billing setup, membership permissions and operation results. */
export const billingRouter = new Hono<AppBindings>();

billingRouter.get("/operations/:operationId", async (c) => {
  const user = requireUser(c);
  const shop = getShop(c);
  const operation = await c.env.DB.prepare(
    "SELECT id,kind,status,result_json,created_at AS createdAt FROM player_operations WHERE shop_id=? AND user_id=? AND id=?",
  ).bind(shop.id, user.id, c.req.param("operationId")).first();
  if (!operation) jsonError(404, "没有找到这个操作", "OPERATION_NOT_FOUND");
  return c.json({ operation });
});

billingRouter.get("/billing-members", async (c) => {
  const shop = getShop(c);
  await requireShopOwner(c, shop, "此操作需要店主权限");
  const members = await c.env.DB.prepare(
    `SELECT m.id, m.user_id AS userId, i.display_name AS name, m.role AS shopRole,
            m.permissions_json AS permissionsJson
     FROM shop_members m
     LEFT JOIN auth_identities i ON i.user_id=m.user_id AND i.provider='munet'
     WHERE m.shop_id=?`,
  ).bind(shop.id).all<{
    id: string;
    userId: string;
    name: string | null;
    shopRole: "owner" | "staff";
    permissionsJson: string | null;
  }>();
  return c.json({
    members: members.results.map((m) => {
      const permissions = m.shopRole === "owner"
        ? [...ALL_STAFF_PERMISSIONS]
        : parseShopPermissionsJson(m.permissionsJson);
      return {
        userId: m.userId,
        name: m.name,
        shopRole: m.shopRole,
        billingRole: deriveLegacyBillingRole(m.shopRole === "owner", permissions),
        permissions,
      };
    }),
  });
});

billingRouter.put("/billing-members/:userId", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopOwner(c, shop, "此操作需要店主权限", { ensureStaffRow: true });
  const userId = c.req.param("userId");
  const body = z.object({
    role: z.enum(["manager", "viewer", "none"]).optional(),
    permissions: z.array(z.enum(SHOP_PERMISSIONS)).max(SHOP_PERMISSIONS.length).optional(),
  }).refine((val) => val.role !== undefined || val.permissions !== undefined, "请提供权限或角色")
    .parse(await c.req.json());

  const member = await c.env.DB.prepare(
    "SELECT id, role, permissions_json FROM shop_members WHERE shop_id=? AND user_id=?",
  ).bind(shop.id, userId).first<{ id: string; role: string; permissions_json: string | null }>();
  if (!member) jsonError(404, "请先把账号添加为店铺成员", "MEMBER_NOT_FOUND");
  if (member.role === "owner") jsonError(409, "店主的账务权限由店铺身份决定", "OWNER_ROLE_IMMUTABLE");

  const nextPermissions = body.permissions !== undefined
    ? normalizeShopPermissions(body.permissions)
    : permissionsForLegacyBillingRole(body.role!);
  const derivedRole = deriveLegacyBillingRole(false, nextPermissions);
  const name = await accountName(c.env.DB, userId);

  const changed = await commitConfig({
    db: c.env.DB,
    env: c.env,
    shopId: shop.id,
    editor: { staffId: principal.staffId },
    event: body.permissions !== undefined ? "member.permissions_updated" : "member.billing_access_changed",
    name,
    effects: [
      await configUpsert(c.env.DB, shop.id, "member", { id: member.id }, name, {
        user_id: userId,
        role: member.role,
        permissions_json: JSON.stringify(nextPermissions),
      }),
      await syncDerivedStaffAccess(c.env.DB, shop.id, userId, name, false, nextPermissions),
    ],
  });
  if (changed) notifyBotsChangedAfter(c, shop.id);
  return c.json({ role: derivedRole, permissions: nextPermissions });
});

billingRouter.post("/billing/setup", async (c) => {
  const shop = getShop(c);
  const principal = await requireShopOwner(c, shop, "只有店铺负责人可以启用计费", { ensureStaffRow: true });
  const body = billingSetupSchema.omit({ autoRegister: true, botContact: true }).extend({
    operationId: z.string().uuid(),
    cashierEnabled: z.boolean().default(false),
  }).parse(await c.req.json());
  const user = requireUser(c);
  const { operationId, ...payload } = body;
  const requestHash = await sha256(JSON.stringify(payload));
  const deps = getShopDeps(c);
  return withOperationLease(
    { repository: deps.repositories.operationLocks, scope: "shop.cashier", resourceId: shop.id, now: () => new Date() },
    async () => {
      const operation = await c.env.DB.prepare(
        "SELECT kind,request_hash,result_json FROM player_operations WHERE shop_id=? AND user_id=? AND id=?",
      ).bind(shop.id, user.id, operationId).first<{ kind: string; request_hash: string; result_json: string | null }>();
      if (operation && (operation.kind !== "billing/setup" || operation.request_hash !== requestHash)) {
        jsonError(409, "请求编号已用于其他操作", "OPERATION_CONFLICT");
      }
      if (operation?.result_json) {
        const result = JSON.parse(operation.result_json) as { status: number; body: unknown };
        return Response.json(result.body, { status: result.status });
      }
      /** Keeps the answer for this operation id, so that asking again gets it again. */
      const remember = async (result: unknown) => {
        const now = new Date().toISOString();
        await c.env.DB.prepare(
          `INSERT INTO player_operations(shop_id,user_id,id,kind,status,request_hash,result_json,created_at)
           SELECT ?,?,?,'billing/setup','completed',?,?,? WHERE NOT EXISTS (
             SELECT 1 FROM player_operations WHERE shop_id=? AND user_id=? AND id=?
           )`,
        ).bind(shop.id, user.id, operationId, requestHash, JSON.stringify({ status: 200, body: result }), now, shop.id, user.id, operationId).run();
        return c.json(result as never);
      };
      // Done already, with its answer not kept yet: the event kept it.
      const eventId = `billing.setup:${operationId}`;
      const done = await c.env.DB.prepare("SELECT payload_json FROM shop_events WHERE shop_id=? AND id=?")
        .bind(shop.id, eventId).first<{ payload_json: string }>();
      if (done) {
        const kept = JSON.parse(done.payload_json) as { requestHash: string; result: unknown };
        if (kept.requestHash !== requestHash) jsonError(409, "请求编号已用于其他操作", "OPERATION_CONFLICT");
        return remember(kept.result);
      }
      const current = await c.env.DB.prepare(
        `SELECT (SELECT g.default_pricing_config_id FROM resource_groups g WHERE g.shop_id=s.id AND g.id=?) AS default_group_plan,
        COALESCE(b.auto_register,0) AS auto_register, COALESCE(b.bot_contact,'') AS bot_contact
        FROM shops s LEFT JOIN shop_billing_settings b ON b.shop_id=s.id WHERE s.id=?`,
      ).bind(DEFAULT_RESOURCE_GROUP_ID, shop.id).first<{ default_group_plan: string | null; auto_register: number; bot_contact: string }>();
      if (!current) jsonError(404, "店铺不存在", "SHOP_NOT_FOUND");
      // Quick setup prices the default group; one that has a plan is adjusted on the resources page.
      if (current.default_group_plan) jsonError(409, "默认资源组已有计费方案，请在资源页调整", "BILLING_ALREADY_ENABLED");
      const archived = await c.env.DB.prepare(
        "SELECT 1 FROM asset_definitions WHERE shop_id=? AND type='currency' AND code IN ('paid','free') AND status='archived' LIMIT 1",
      ).bind(shop.id).first();
      if (archived) jsonError(409, "基础余额资产已归档，请先恢复后再转换", "BILLING_ASSETS_ARCHIVED");
      // Turning the front desk on also makes it a resource.
      const setup = await billingSetupEffects(c.env.DB, shop.id, {
        ...body, autoRegister: !!current.auto_register, botContact: current.bot_contact,
      }, shop.time_zone);
      const result = {
        ...publicSettings(shop), cashierEnabled: body.cashierEnabled || !!shop.cashier_enabled,
        ...(body.cashierEnabled ? { cashierResourceId: `desk-${shop.id}` } : {}),
        pricingConfigId: setup.ruleId,
        billingConfiguration: { ready: true, balanceAssetsReady: true },
      };
      await commitConfig({
        db: c.env.DB, env: c.env, shopId: shop.id, editor: { staffId: principal.staffId }, id: eventId,
        event: "billing.enabled", name: "标准入场", effects: setup.effects, payload: { requestHash, result },
      });
      // The default group bills now, and so do its bots.
      notifyBotsChangedAfter(c, shop.id);
      return remember(result);
    },
  );
});
