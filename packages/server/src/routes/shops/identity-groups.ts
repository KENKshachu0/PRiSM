import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings } from "../../bindings.js";
import { pagesChangedAfter } from "../../durable-objects/shop-hub-client.js";
import { jsonError, nowIso } from "../../http.js";
import { staffPrincipal } from "../../middleware/auth.js";
import { getShop } from "../../middleware/tenant.js";
import { listIdentityGroups, resourcesUsingIdentityGroup } from "../../resources/identity-groups.js";

export const identityGroupsRouter = new Hono<AppBindings>();

const groupSchema = z.object({
  name: z.string().trim().min(1).max(40),
  assets: z.array(z.object({ type: z.string().min(1).max(64), code: z.string().min(1).max(200) })).min(1).max(50),
});

identityGroupsRouter.get("/identity-groups", async (c) => {
  const shop = getShop(c);
  await staffPrincipal(c, shop, true);
  return c.json({ identityGroups: await listIdentityGroups(c.env.DB, shop.id) });
});

identityGroupsRouter.put("/identity-groups/:groupId", async (c) => {
  const shop = getShop(c);
  await staffPrincipal(c, shop);
  const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).safeParse(c.req.param("groupId"));
  const body = groupSchema.safeParse(await c.req.json().catch(() => null));
  if (!id.success || !body.success) jsonError(422, "请填写名称并至少选择一个资产", "INVALID_IDENTITY_GROUP");
  const assets = [...new Map(body.data.assets.map((asset) => [`${asset.type}\u0000${asset.code}`, asset])).values()];
  const defined = await c.env.DB.prepare("SELECT type,code FROM asset_definitions WHERE shop_id=?").bind(shop.id).all<{ type: string; code: string }>();
  if (assets.some((asset) => !defined.results.some((one) => one.type === asset.type && one.code === asset.code)))
    jsonError(422, "所选资产不存在", "ASSET_DEFINITION_NOT_FOUND");
  const sameName = await c.env.DB.prepare("SELECT 1 AS present FROM identity_groups WHERE shop_id=? AND name=? AND id<>?")
    .bind(shop.id, body.data.name, id.data).first();
  if (sameName) jsonError(409, "已有同名的身份组", "IDENTITY_GROUP_NAME_TAKEN");
  const now = nowIso();
  await c.env.DB.prepare(
    `INSERT INTO identity_groups(shop_id,id,name,assets_json,created_at,updated_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(shop_id,id) DO UPDATE SET name=excluded.name,assets_json=excluded.assets_json,updated_at=excluded.updated_at`,
  ).bind(shop.id, id.data, body.data.name, JSON.stringify(assets), now, now).run();
  // Who may start a game may just have changed.
  pagesChangedAfter(c, shop.id, { shop: true }, "shop");
  return c.json({ identityGroup: { id: id.data, name: body.data.name, assets } });
});

identityGroupsRouter.delete("/identity-groups/:groupId", async (c) => {
  const shop = getShop(c);
  await staffPrincipal(c, shop);
  const id = c.req.param("groupId");
  const used = await resourcesUsingIdentityGroup(c.env.DB, shop.id, id);
  if (used.length) jsonError(409, `身份组正在被这些资源使用：${used.join("、")}`, "IDENTITY_GROUP_IN_USE");
  await c.env.DB.prepare("DELETE FROM identity_groups WHERE shop_id=? AND id=?").bind(shop.id, id).run();
  return c.json({ ok: true });
});
