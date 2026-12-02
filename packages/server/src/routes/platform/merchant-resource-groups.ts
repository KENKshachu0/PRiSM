import { Hono, type Context } from "hono";
import { z } from "zod";
import { isStartablePricingKind, type PricingConfigKind } from "@prism/core";
import type { AppBindings } from "../../bindings.js";
import { commitConfig, configEffect, configRemoval, configUpsert } from "../../events/config-events.js";
import { jsonError } from "../../http.js";
import { requireShopAnyPermission, requireUser } from "../../middleware/auth.js";
import { DEFAULT_RESOURCE_GROUP_ID } from "../../resources/billing.js";
import { findResourceGroup, listResourceGroups } from "../../resources/repository.js";
import { assertResourceShop, canConfigureResource } from "./merchant-resources.js";
import { notifyBotsChangedAfter } from "../../durable-objects/shop-hub-client.js";
import { recordBindingEdit } from "../../pricing-changes.js";

/**
 * Resource groups: a name and the plan the resources in them bill. The shop's
 * default group is stored like any other and holds every resource without a
 * group of its own; it can be renamed, priced and paused, but not deleted.
 */
export const merchantResourceGroupRouter = new Hono<AppBindings>();
type C = Context<AppBindings>;

const planInput = z.string().min(1).nullable();
const identityPricingRulesInput = z.array(z.object({
  identityGroupIds: z.array(z.string().min(1)).min(1).max(50).refine((ids) => new Set(ids).size === ids.length, "身份组不能重复"),
  pricingConfigId: planInput,
}).strict()).max(50);
const createInput = z.object({
  shopId: z.string().min(1),
  name: z.string().trim().min(1).max(40),
  enabled: z.boolean().default(true),
  defaultPricingConfigId: planInput.default(null),
  identityPricingRules: identityPricingRulesInput.default([]),
}).strict();
const patchInput = z.object({
  shopId: z.string().min(1),
  name: z.string().trim().min(1).max(40).optional(),
  enabled: z.boolean().optional(),
  defaultPricingConfigId: planInput.optional(),
  identityPricingRules: identityPricingRulesInput.optional(),
}).strict();

async function configurable(c: C, shopId: string) {
  const user = requireUser(c);
  await assertResourceShop(c, user, shopId);
  if (!await canConfigureResource(c, user, shopId)) jsonError(403, "只读账号不能配置资源组", "FORBIDDEN");
}

/**
 * A plan a resource may bill: a plan of this shop a session can run (a time
 * plan, or a fixed charge billed once per session) that is not archived. A plan
 * given to a group or resource starts billing it, so players also need a
 * balance to pay from. Clearing the plan (null) makes it free.
 */
export async function assertBillablePlan(c: C, shopId: string, planId: string | null | undefined, timeOnly = false) {
  if (!planId) return;
  const [plan, currency] = await Promise.all([
    c.env.DB.prepare("SELECT kind, status FROM pricing_configs WHERE shop_id = ? AND id = ?")
      .bind(shopId, planId).first<{ kind: PricingConfigKind; status: string }>(),
    c.env.DB.prepare("SELECT 1 FROM asset_definitions WHERE shop_id = ? AND type = 'currency' AND status = 'active' LIMIT 1")
      .bind(shopId).first(),
  ]);
  if (!plan || plan.status !== "active" || !isStartablePricingKind(plan.kind) || (timeOnly && plan.kind !== "time.priority"))
    jsonError(400, timeOnly ? "请选择有效的按时计费规则" : "请选择有效的计费规则", "RESOURCE_PRICING_INVALID");
  if (!currency) jsonError(409, "请先配置有效的余额资产", "BILLING_CONFIGURATION_REQUIRED");
}

async function assertIdentityPricingRules(c: C, shopId: string, rules: z.infer<typeof identityPricingRulesInput> | undefined) {
  if (!rules) return;
  const known = await c.env.DB.prepare("SELECT id FROM identity_groups WHERE shop_id = ?").bind(shopId).all<{ id: string }>();
  const ids = new Set(known.results.map((row) => row.id));
  for (const rule of rules) {
    if (rule.identityGroupIds.some((id) => !ids.has(id)))
      jsonError(422, "所选身份组不存在", "IDENTITY_GROUP_NOT_FOUND");
  }
  for (const planId of new Set(rules.map((rule) => rule.pricingConfigId)))
    await assertBillablePlan(c, shopId, planId);
}

async function view(c: C, shopId: string) {
  const [groups, counts] = await Promise.all([
    listResourceGroups(c.env.DB, shopId),
    c.env.DB.prepare("SELECT COALESCE(resource_group_id, ?) AS id, COUNT(*) AS n FROM machines WHERE shop_id = ? GROUP BY 1")
      .bind(DEFAULT_RESOURCE_GROUP_ID, shopId).all<{ id: string; n: number }>(),
  ]);
  const count = new Map(counts.results.map((row) => [row.id, row.n]));
  return groups.map((group) => ({
    id: group.id,
    name: group.name,
    enabled: group.enabled,
    isDefault: group.isDefault,
    defaultPricingConfigId: group.defaultPricingConfigId,
    identityPricingRules: group.identityPricingRules ?? [],
    resourceCount: count.get(group.id) ?? 0,
  }));
}

merchantResourceGroupRouter.get("/resource-groups", async (c) => {
  requireUser(c);
  const shopId = c.req.query("shopId");
  if (!shopId) jsonError(400, "请选择店铺", "SHOP_REQUIRED");
  await requireShopAnyPermission(c, shopId, ["resources.read", "pricing.read"], "没有查看资源组的权限");
  return c.json({ resourceGroups: await view(c, shopId) });
});

merchantResourceGroupRouter.post("/resource-groups", async (c) => {
  const body = createInput.parse(await c.req.json());
  await configurable(c, body.shopId);
  await assertBillablePlan(c, body.shopId, body.defaultPricingConfigId);
  await assertIdentityPricingRules(c, body.shopId, body.identityPricingRules);
  const id = crypto.randomUUID();
  await commitConfig({
    db: c.env.DB, env: c.env, shopId: body.shopId, editor: requireUser(c), event: "resource_group.created", name: body.name,
    effects: [configEffect("resource_group", { id }, body.name, null, {
      name: body.name, enabled: +body.enabled, default_pricing_config_id: body.defaultPricingConfigId,
      identity_pricing_rules_json: JSON.stringify(body.identityPricingRules),
    })],
  });
  return c.json({ resourceGroup: (await view(c, body.shopId)).find((group) => group.id === id) }, 201);
});

merchantResourceGroupRouter.patch("/resource-groups/:id", async (c) => {
  const body = patchInput.parse(await c.req.json());
  const id = c.req.param("id");
  await configurable(c, body.shopId);
  await assertBillablePlan(c, body.shopId, body.defaultPricingConfigId);
  await assertIdentityPricingRules(c, body.shopId, body.identityPricingRules);
  const group = await findResourceGroup(c.env.DB, body.shopId, id);
  if (!group) jsonError(404, "没有找到这个资源组", "RESOURCE_GROUP_NOT_FOUND");
  const name = body.name ?? group.name;
  // The default group is edited like any other; a shop missing its row gets one.
  const effect = await configUpsert(c.env.DB, body.shopId, "resource_group", { id }, name, {
    name,
    enabled: +(body.enabled ?? group.enabled),
    default_pricing_config_id: body.defaultPricingConfigId === undefined ? group.defaultPricingConfigId : body.defaultPricingConfigId,
    identity_pricing_rules_json: JSON.stringify(body.identityPricingRules ?? group.identityPricingRules ?? []),
  });
  const write = () => commitConfig({
    db: c.env.DB, env: c.env, shopId: body.shopId, editor: requireUser(c), event: "resource_group.updated", name, effects: [effect],
  });
  // A change of plan is a price change: it goes into the history.
  if (body.defaultPricingConfigId !== undefined || body.identityPricingRules !== undefined) await recordBindingEdit({ db: c.env.DB, env: c.env, shopId: body.shopId }, requireUser(c), write);
  else await write();
  // A bot in this group may now bill on entry, or no longer.
  notifyBotsChangedAfter(c, body.shopId);
  return c.json({ resourceGroup: (await view(c, body.shopId)).find((group) => group.id === id) });
});

merchantResourceGroupRouter.delete("/resource-groups/:id", async (c) => {
  const shopId = c.req.query("shopId");
  if (!shopId) jsonError(400, "请选择店铺", "SHOP_REQUIRED");
  const id = c.req.param("id");
  await configurable(c, shopId);
  if (id === DEFAULT_RESOURCE_GROUP_ID) jsonError(400, "默认资源组不能删除", "RESOURCE_GROUP_DEFAULT_FIXED");
  const group = await findResourceGroup(c.env.DB, shopId, id);
  if (!group) jsonError(404, "没有找到这个资源组", "RESOURCE_GROUP_NOT_FOUND");
  const used = await c.env.DB.prepare("SELECT 1 FROM machines WHERE shop_id = ? AND resource_group_id = ? LIMIT 1")
    .bind(shopId, id).first();
  if (used) jsonError(409, "请先把组内资源移到其他资源组", "RESOURCE_GROUP_IN_USE");
  await commitConfig({
    db: c.env.DB, env: c.env, shopId, editor: requireUser(c), event: "resource_group.deleted", name: group.name,
    effects: [await configRemoval(c.env.DB, shopId, "resource_group", { id }, group.name)],
  });
  return c.json({ ok: true });
});
