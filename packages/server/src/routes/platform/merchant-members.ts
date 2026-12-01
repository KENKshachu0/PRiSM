import { Hono } from "hono";
import { z } from "zod";
import type { AppBindings, AuthUser } from "../../bindings.js";
import { jsonError } from "../../http.js";
import { requireUser } from "../../middleware/auth.js";
import { canAccessShop } from "./shops.js";
import { notifyBotsChangedAfter } from "../../durable-objects/shop-hub-client.js";
import { commitConfig, configEffect, configRemoval, configUpsert } from "../../events/config-events.js";

export const merchantMembersRouter = new Hono<AppBindings>();
const memberInput = z.object({
  shopId: z.string().min(1),
  user: z.string().trim().min(1).max(80),
  role: z.enum(["owner", "staff"]).default("staff"),
});

async function assertShopMemberAccess(c: import("hono").Context<AppBindings>, user: AuthUser, shopId: string) {
  if (!(await canAccessShop(c, user, shopId))) {
    jsonError(403, "你没有这个店铺的管理权限", "FORBIDDEN");
  }
}

async function assertShopOwner(c: import("hono").Context<AppBindings>, user: AuthUser, shopId: string) {
  if (user.role === "admin") return;
  const owner = await c.env.DB.prepare(
    "SELECT 1 FROM shop_members WHERE shop_id=? AND user_id=? AND role='owner'",
  ).bind(shopId, user.id).first();
  if (!owner) jsonError(403, "只有店铺负责人可以管理成员", "FORBIDDEN");
}

/** What the log calls an account: its name on the platform it signs in with. */
async function accountName(db: AppBindings["Bindings"]["DB"], userId: string): Promise<string> {
  const identity = await db.prepare(
    `SELECT display_name AS displayName, username FROM auth_identities WHERE user_id=?
     ORDER BY CASE WHEN provider='munet' THEN 0 ELSE 1 END, created_at LIMIT 1`,
  ).bind(userId).first<{ displayName: string | null; username: string | null }>();
  return identity?.displayName || identity?.username || userId;
}

merchantMembersRouter.get("/shop-members", async (c) => {
  const user = requireUser(c);
  const shopId = c.req.query("shopId");
  if (!shopId) jsonError(400, "请选择店铺", "SHOP_REQUIRED");
  await assertShopMemberAccess(c, user, shopId);
  const members = await c.env.DB.prepare(
    `SELECT m.id,m.role,m.created_at AS createdAt,i.username,i.display_name AS displayName,u.id AS userId
    FROM shop_members m JOIN users u ON u.id=m.user_id
    LEFT JOIN auth_identities i ON i.id=(
      SELECT id FROM auth_identities WHERE user_id=u.id
      ORDER BY CASE WHEN provider='munet' THEN 0 ELSE 1 END, created_at LIMIT 1)
    WHERE m.shop_id=? ORDER BY m.created_at ASC`,
  ).bind(shopId).all();
  return c.json({ members: members.results });
});

merchantMembersRouter.post("/shop-members", async (c) => {
  const user = requireUser(c);
  const body = memberInput.parse(await c.req.json());
  await assertShopOwner(c, user, body.shopId);
  const target = await c.env.DB.prepare(
    `SELECT u.id FROM users u LEFT JOIN auth_identities i ON i.user_id=u.id
    WHERE u.id=? OR lower(i.username)=lower(?) LIMIT 1`,
  ).bind(body.user, body.user).first<{ id: string }>();
  if (!target) jsonError(404, "没有找到这个用户", "USER_NOT_FOUND");
  const existing = await c.env.DB.prepare("SELECT id FROM shop_members WHERE shop_id=? AND user_id=?")
    .bind(body.shopId, target.id).first<{ id: string }>();
  const name = await accountName(c.env.DB, target.id);
  const row = { user_id: target.id, role: body.role };
  // Taking the last owner's ownership away is refused by the commit itself.
  const changed = await commitConfig({
    db: c.env.DB, env: c.env, shopId: body.shopId, editor: user, event: existing ? "member.updated" : "member.added", name,
    effects: [existing
      ? await configUpsert(c.env.DB, body.shopId, "member", { id: existing.id }, name, row)
      : configEffect("member", { id: crypto.randomUUID() }, name, null, row)],
  });
  if (changed) notifyBotsChangedAfter(c, body.shopId);
  return c.json({ ok: true });
});

merchantMembersRouter.delete("/shop-members/:id", async (c) => {
  const user = requireUser(c);
  const member = await c.env.DB.prepare(
    "SELECT id,shop_id,user_id FROM shop_members WHERE id=?",
  ).bind(c.req.param("id")).first<{ id: string; shop_id: string; user_id: string }>();
  if (!member) jsonError(404, "没有找到这个成员", "MEMBER_NOT_FOUND");
  await assertShopOwner(c, user, member.shop_id);
  const name = await accountName(c.env.DB, member.user_id);
  await commitConfig({
    db: c.env.DB, env: c.env, shopId: member.shop_id, editor: user, event: "member.removed", name,
    effects: [await configRemoval(c.env.DB, member.shop_id, "member", { id: member.id }, name)],
  });
  notifyBotsChangedAfter(c, member.shop_id);
  return c.json({ ok:true });
});
