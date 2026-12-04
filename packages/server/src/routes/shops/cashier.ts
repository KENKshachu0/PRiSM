import { Hono, type Context } from "hono";
import { z } from "zod";
import { PLAYER_BILLING_LOCK_SCOPE, withOperationLease } from "@prism/application";
import {
  CASHIER_IDENTITY_PROVIDER,
  DEFAULT_IDENTITY_NAME_SCOPE,
  parseIdentityNames,
  resolveIdentityName,
  serializeIdentityNames,
} from "@prism/core";
import type { AppBindings, TenantShop } from "../../bindings.js";
import { jsonError } from "../../http.js";
import { requireShopPermission } from "../../middleware/auth.js";
import { getShop, getShopDeps, requestOrigin } from "../../middleware/tenant.js";
import { publishShopErrorFact, publishShopFacts } from "../../events/shop-facts.js";
import {
  toPlayerCheckoutPreviewView,
  toPlayerCheckoutResultView,
} from "./views.js";

/** The resource a front-desk check-in bills through, as the cashier settings name it. */
export async function cashierResourceId(db: Context<AppBindings>["env"]["DB"], shopId: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT json_extract(value_json, '$.resourceId') AS id FROM app_settings WHERE shop_id = ? AND key = 'cashier.settings'")
    .bind(shopId)
    .first<{ id: string | null }>();
  return typeof row?.id === "string" ? row.id : null;
}

const cardSchema = z
  .object({
    kind: z.enum(["type-a", "felica"]),
    uid: z
      .string()
      .trim()
      .transform((val) => val.toUpperCase())
      .pipe(z.string().regex(/^(?:[0-9A-F]{2}){4,10}$/)),
  })
  .refine(
    (val) => val.kind !== "felica" || val.uid.length === 16,
    "FeliCa IDm 必须为 8 字节",
  );

async function getCashierProfile(
  c: Context<AppBindings>,
  shop: TenantShop,
  playerId: string,
) {
  const found = await c.env.DB.prepare(
    `SELECT p.id, p.status,
            cp.card_kind AS kind, cp.card_uid AS uid,
            pi.names_json AS cashierNamesJson
     FROM cashier_profiles cp
     JOIN players p ON p.shop_id = cp.shop_id AND p.id = cp.player_id
     LEFT JOIN player_identities pi
       ON pi.shop_id = cp.shop_id AND pi.player_id = cp.player_id AND pi.provider = '${CASHIER_IDENTITY_PROVIDER}'
     WHERE cp.shop_id = ? AND cp.player_id = ?`,
  )
    .bind(shop.id, playerId)
    .first<{
      id: string;
      status: string;
      kind: string;
      uid: string;
      cashierNamesJson: string | null;
    }>();

  if (!found) {
    jsonError(404, "没有找到前台卡片档案", "CASHIER_PROFILE_NOT_FOUND");
  }

  const cashierName = resolveIdentityName(parseIdentityNames(found.cashierNamesJson), { preferScope: false });
  const deps = getShopDeps(c);
  const activeSessions = await deps.repositories.sessions.findActiveByPlayerId(playerId);
  const unpaidSessions =
    (await deps.repositories.sessions.findUnpaidClosedByPlayerId?.(playerId)) ?? [];
  const sessions = [...activeSessions, ...unpaidSessions];

  const { cashierNamesJson: _ignore, ...profile } = found;
  return { ...profile, displayName: cashierName ?? profile.id, paymentMode: "cashier" as const, sessions };
}

export const cashierRouter = new Hono<AppBindings>();

cashierRouter.use("*", async (c, next) => {
  const shop = getShop(c);
  const isRead = c.req.method === "GET" || c.req.path.endsWith("/lookup") || c.req.path.endsWith("/checkout/preview");
  await requireShopPermission(
    c,
    shop,
    isRead ? "sessions.read" : "sessions.operate",
    isRead ? "没有查看前台收银的权限" : "没有操作前台收银的权限",
  );
  if (!shop.cashier_enabled) {
    jsonError(409, "店铺未启用前台收银", "CASHIER_DISABLED");
  }
  await next();
});

// Card Lookup
cashierRouter.post("/lookup", async (c) => {
  const shop = getShop(c);
  const body = cardSchema.parse(await c.req.json());
  const found = await c.env.DB.prepare(
    "SELECT player_id FROM cashier_profiles WHERE shop_id = ? AND card_kind = ? AND card_uid = ?",
  )
    .bind(shop.id, body.kind, body.uid)
    .first<{ player_id: string }>();

  return c.json({
    profile: found ? await getCashierProfile(c, shop, found.player_id) : null,
  });
});

// Profile by Player ID
cashierRouter.get("/profiles/:playerId", async (c) => {
  const shop = getShop(c);
  const playerId = c.req.param("playerId");
  return c.json({ profile: await getCashierProfile(c, shop, playerId) });
});

// Browser-side preview input for a cashier-associated player.
cashierRouter.get("/profiles/:playerId/billing-inputs", async (c) => {
  const shop = getShop(c);
  const playerId = c.req.param("playerId");
  await getCashierProfile(c, shop, playerId);
  const billingInputs = getShopDeps(c).staffLiveBillingSnapshot;
  if (!billingInputs) jsonError(503, "Client billing is unavailable for this runtime.", "CLIENT_BILLING_UNAVAILABLE");
  return c.json({ playerId, billingSnapshot: await billingInputs([playerId]) });
});

// Register Card Profile
cashierRouter.post("/register", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "sessions.operate", "没有操作前台收银的权限");
  const deps = getShopDeps(c);
  const body = z
    .object({
      card: cardSchema,
      displayName: z.string().trim().min(1, "姓名不能为空").max(80),
    })
    .parse(await c.req.json());

  return withOperationLease(
    {
      repository: deps.repositories.operationLocks,
      scope: "cashier.card",
      resourceId: `${body.card.kind}:${body.card.uid}`,
      now: () => new Date(),
    },
    async () => {
      const exists = await c.env.DB.prepare(
        "SELECT player_id FROM cashier_profiles WHERE shop_id = ? AND card_kind = ? AND card_uid = ?",
      )
        .bind(shop.id, body.card.kind, body.card.uid)
        .first();

      if (exists) {
        jsonError(409, "此卡已绑定档案，请重新刷卡", "CASHIER_CARD_BOUND");
      }

      const id = crypto.randomUUID();
      const now = new Date();
      const cashierNamesJson = serializeIdentityNames({ [DEFAULT_IDENTITY_NAME_SCOPE]: body.displayName });
      // The player, card lookup row, and special `cashier` identity (holding the front-desk name for dynamic `defaultName` resolution): all or none.
      await getShopDeps(c).repositories.events.commit({
        id: `player.created:${id}`, name: "player.changed", playerId: id, staffId: staff.staffId, occurredAt: now,
        payload: { action: "cashier.register", cardKind: body.card.kind },
      }, [
        { kind: "player", player: { id, displayName: body.displayName, status: "active", createdAt: now } },
        { kind: "cashier_card", cardKind: body.card.kind, cardUid: body.card.uid },
        { kind: "player_identity", action: "bind", provider: CASHIER_IDENTITY_PROVIDER, subject: id, createdAt: now },
        ...(cashierNamesJson
          ? [{ kind: "player_identity" as const, action: "rename" as const, provider: CASHIER_IDENTITY_PROVIDER, subject: id, namesJson: cashierNamesJson, displayName: body.displayName }]
          : []),
      ]);

      return c.json({ profile: await getCashierProfile(c, shop, id) }, 201);
    },
  );
});

// Entry Session
cashierRouter.post("/profiles/:playerId/entry", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "sessions.operate", "没有操作前台收银的权限");
  const deps = getShopDeps(c);
  const playerId = c.req.param("playerId");

  return withOperationLease(
    {
      repository: deps.repositories.operationLocks,
      scope: PLAYER_BILLING_LOCK_SCOPE,
      resourceId: playerId,
      now: () => new Date(),
    },
    async () => {
      const profile = await getCashierProfile(c, shop, playerId);
      const origin = c.get("factOrigin") ?? requestOrigin(c, "merchant");
      if (profile.status !== "active") {
        await publishShopErrorFact(
          { db: c.env.DB, env: c.env, shopId: shop.id },
          origin,
          { name: "entry.refused", playerId, staffId: staff.staffId, code: "PLAYER_DISABLED", message: "店铺玩家资格已停用" },
        );
        jsonError(403, "店铺玩家资格已停用", "PLAYER_DISABLED");
      }
      if (profile.sessions.some((session) => session.status === "closed")) {
        await publishShopErrorFact(
          { db: c.env.DB, env: c.env, shopId: shop.id },
          origin,
          { name: "entry.refused", playerId, staffId: staff.staffId, code: "CASHIER_UNPAID_VISIT", message: "请先结清上次账单" },
        );
        jsonError(409, "请先结清上次账单", "CASHIER_UNPAID_VISIT");
      }

      // The front desk is a resource: its check-in bills its group's plan, or its own.
      const resourceId = await cashierResourceId(c.env.DB, shop.id);
      if (!resourceId) {
        await publishShopErrorFact(
          { db: c.env.DB, env: c.env, shopId: shop.id },
          origin,
          { name: "entry.refused", playerId, staffId: staff.staffId, code: "CASHIER_RESOURCE_REQUIRED", message: "请先选择前台资源" },
        );
        jsonError(409, "请先选择前台资源", "CASHIER_RESOURCE_REQUIRED");
      }
      const { session } = await deps.resourceBilling.activate({
        playerId,
        resourceId,
        metadata: { createdBy: "cashier", staffId: staff.staffId },
      });

      return c.json({ session, profile: await getCashierProfile(c, shop, playerId) });
    },
  );
});

// Checkout Preview
cashierRouter.post("/profiles/:playerId/checkout/preview", async (c) => {
  const shop = getShop(c);
  const deps = getShopDeps(c);
  const playerId = c.req.param("playerId");
  await getCashierProfile(c, shop, playerId);

  const preview = await deps.staffCheckoutCommands.previewCheckout({ playerId });
  return c.json(toPlayerCheckoutPreviewView(preview));
});

// Checkout Confirm (External Payment Settle)
cashierRouter.post("/profiles/:playerId/checkout/confirm", async (c) => {
  const shop = getShop(c);
  const staff = await requireShopPermission(c, shop, "sessions.operate", "没有操作前台收银的权限");
  const deps = getShopDeps(c);
  const playerId = c.req.param("playerId");
  await getCashierProfile(c, shop, playerId);

  const body = z
    .object({
      method: z.enum(["wechat", "alipay", "cash", "other"]),
      previewedAt: z.string().datetime({ offset: true }),
      expectedTotal: z.number().finite().nonnegative(),
      sessionIds: z.array(z.string().min(1)).min(1).max(100),
    })
    .parse(await c.req.json());

  const result = await deps.staffCheckoutCommands.checkoutExternal({
    playerId,
    staffId: staff.staffId,
    previewedAt: new Date(body.previewedAt),
    expectedTotal: body.expectedTotal,
    method: body.method,
    sessionIds: body.sessionIds,
  });

  return c.json({
    ...toPlayerCheckoutResultView(result),
    payment: {
      method: body.method,
      staffId: staff.staffId,
      collected: true,
    },
  });
});
