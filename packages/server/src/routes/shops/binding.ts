import { shopReads } from "../../events/shop-repositories.js";
import { type Context } from "hono";
import { z } from "zod";
import {
  chatName,
  formatPlatformProviderLabel,
  isBindingProviderAllowedForConfirmation,
  type EventEffect,
} from "@prism/core";
import { withOperationLease } from "@prism/application";
import type { AppBindings, TenantShop } from "../../bindings.js";
import { sha256 } from "../../crypto.js";
import { jsonError } from "../../http.js";
import { notifyUserPages } from "../../durable-objects/shop-hub-client.js";
import { enforceRateLimits } from "../../middleware/rate-limit.js";
import { getShopDeps } from "../../middleware/tenant.js";
import type { PrismAppDependencies } from "../../bindings.js";
import { recordChatNames } from "../../resources/player-names.js";
import { accountPlayerId, profileAccountId, WEB_ACCOUNT_PROVIDER } from "../../resources/account-profiles.js";
import { accountBindingProgress, shopBindingPolicy } from "../../resources/platform-identities.js";
import { QQ_BOT_PROVIDER } from "../../resources/qq-bot/client.js";
import { scheduleShopQqPanelSync } from "../../resources/qq-bot/panels.js";

/** What binding needs of where it runs: a route's context, or the shop hub for a bot's command. */
export type BindingRuntime = Pick<Context<AppBindings>, "env"> & { executionCtx: { waitUntil(promise: Promise<unknown>): void } };

export const confirmBindingSchema = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/),
  provider: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z][a-z0-9_-]{0,63}$/)
    .refine((value) => value !== "web-account", "网页账号身份不可由 Bot 绑定"),
  subject: z.string().trim().min(1).max(256),
  displayName: z.string().optional(),
});

export async function confirmPlatformBinding(
  c: Context<AppBindings>,
  shop: TenantShop,
  channel: "staff" | "integration",
) {
  const body = await c.req.json();
  const player = await confirmBinding(c, shop, getShopDeps(c), body, channel);
  if (player.provider === QQ_BOT_PROVIDER) {
    scheduleShopQqPanelSync(c, shop.id, { scopes: ["c2c"] });
  }
  return c.json({ playerId: player.id, provider: player.provider, subject: player.subject });
}

/** Bind a chat identity to the web account whose code it gives. */
export async function confirmBinding(
  c: BindingRuntime,
  shop: TenantShop,
  deps: PrismAppDependencies,
  input: unknown,
  channel: "staff" | "integration",
) {
  await enforceRateLimits(c, [{ key: `bind-confirm:${shop.id}`, limit: 20, windowSeconds: 60 }]);
  const body = confirmBindingSchema.parse(input);
  const displayName = chatName(body.displayName);

  const codeHash = await sha256(body.code);
  const nowIso = new Date().toISOString();

  const code = await c.env.DB.prepare(
    "SELECT user_id FROM platform_binding_codes WHERE shop_id = ? AND code_hash = ? AND expires_at > ?",
  )
    .bind(shop.id, codeHash, nowIso)
    .first<{ user_id: string }>();

  if (!code) {
    jsonError(410, "验证码已失效，请重新生成", "BINDING_CODE_EXPIRED");
  }

  const policy = shopBindingPolicy(shop);
  if (
    channel === "integration" &&
    shop.identity_binding_required &&
    policy.providers.length > 0 &&
    !isBindingProviderAllowedForConfirmation(body.provider, policy)
  ) {
    const requiredLabels = policy.providers
      .map((provider) => formatPlatformProviderLabel(provider, "zh"))
      .join(policy.mode === "all" ? "、" : " / ");
    jsonError(
      403,
      `当前店铺要求绑定 ${requiredLabels} 身份，请使用对应平台的机器人发送绑定码`,
      "BINDING_PROVIDER_NOT_ALLOWED",
    );
  }

  const repos = shopReads({
    db: c.env.DB,
    shopId: shop.id,
    id: crypto.randomUUID,
    now: () => new Date(),
  });

  const player = await withOperationLease(
    { repository: repos.operationLocks, scope: "platform.identities", resourceId: shop.id, now: () => new Date() },
    () =>
      withOperationLease(
        { repository: repos.operationLocks, scope: "platform.membership", resourceId: code.user_id, now: () => new Date() },
        () =>
          withOperationLease(
            { repository: repos.operationLocks, scope: "platform.binding", resourceId: `${body.provider}:${body.subject}`, now: () => new Date() },
            async () => {
              const currentCode = await c.env.DB.prepare(
                "SELECT 1 FROM platform_binding_codes WHERE shop_id = ? AND user_id = ? AND code_hash = ? AND expires_at > ?",
              )
                .bind(shop.id, code.user_id, codeHash, new Date().toISOString())
                .first();

              if (!currentCode) {
                jsonError(410, "验证码已失效，请重新生成", "BINDING_CODE_EXPIRED");
              }

              const membershipPlayerId = await accountPlayerId(c.env.DB, shop.id, code.user_id);
              const membership = membershipPlayerId ? { player_id: membershipPlayerId } : null;

              if (
                channel === "integration" &&
                shop.identity_binding_required &&
                policy.mode === "all" &&
                policy.providers.length > 1 &&
                membership
              ) {
                const progress = await accountBindingProgress(c.env.DB, shop.id, code.user_id, policy);
                if (!progress.satisfied && !progress.missingProviders.includes(body.provider)) {
                  const remainingLabels = progress.missingProviders
                    .map((provider) => formatPlatformProviderLabel(provider, "zh"))
                    .join("、");
                  jsonError(
                    409,
                    `已绑定 ${formatPlatformProviderLabel(body.provider, "zh")} 身份，请前往以下平台发送绑定码完成剩余绑定：${remainingLabels}`,
                    "BINDING_PROVIDER_ALREADY_BOUND",
                  );
                }
              }

              const existing = await repos.playerIdentities.findPlayerByIdentity(body.provider, body.subject);
              if (membership && existing && existing.id !== membership.player_id) {
                jsonError(409, "该身份属于另一个玩家档案，请联系店员处理", "PLATFORM_BINDING_CONFLICT");
              }

              let player = membership ? await repos.players.findById(membership.player_id) : existing;
              if (!player) {
                if (channel !== "staff" && !shop.auto_register) {
                  jsonError(403, "未找到你的店内记录，请联系店员登记后再绑定", "PLAYER_IDENTITY_NOT_FOUND");
                }
                player = await deps.integrationCommands.resolveOrRegisterPlayerByIdentity({
                  identity: { provider: body.provider, subject: body.subject },
                  autoRegister: true,
                  ...(displayName ? { displayName } : {}),
                });
              }

              if (player.status !== "active") {
                jsonError(403, "店铺玩家资格已停用", "PLAYER_DISABLED");
              }

              const occupiedBy = await profileAccountId(c.env.DB, shop.id, player.id);
              if (occupiedBy && occupiedBy !== code.user_id) {
                jsonError(409, "玩家档案已绑定其他账号", "PLATFORM_BINDING_CONFLICT");
              }

              // The account's link to the profile, the identity and the used code: all or none.
              const bind = (provider: string, subject: string): EventEffect => ({ kind: "player_identity", action: "bind", provider, subject });
              await deps.repositories.events.commit({
                id: crypto.randomUUID(),
                name: "player.changed",
                playerId: player.id,
                occurredAt: new Date(),
                payload: { provider: body.provider, subject: body.subject, source: "binding" },
              }, [
                ...(occupiedBy ? [] : [bind(WEB_ACCOUNT_PROVIDER, code.user_id)]),
                bind(body.provider, body.subject),
                { kind: "binding_code", userId: code.user_id, codeHash },
              ]);
              if (displayName) {
                await recordChatNames(c.env, shop.id, [
                  { provider: body.provider, subject: body.subject, name: displayName },
                ]);
              }

              return player;
            },
          ),
      ),
  );

  // The player's open device page learns of it now instead of on its next poll.
  try {
    notifyUserPages(c.env, shop.id, code.user_id, { type: "refresh", reason: "binding" }, c.executionCtx);
  } catch {
    // Local server and tests: no execution context to keep the call alive.
  }
  return { id: player.id, provider: body.provider, subject: body.subject };
}
