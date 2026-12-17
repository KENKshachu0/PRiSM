/**
 * Unified inbound Bot command channel (`dispatchBotCommand`).
 *
 * Every chat-platform adapter (WebSocket/Koishi, QQ Official Bot webhook, future
 * Telegram/Discord/Lark bots) translates its native incoming message into a
 * platform-neutral `IncomingBotCommand` and hands it here together with a thin
 * `BotChannelAdapter` (`deliver`, plus optional platform hooks).
 *
 * All shared orchestration lives here once:
 * - loading the tenant shop and `BotView`
 * - checking whether the bot is enabled
 * - binding `FactOrigin` / `withOrigin` / `fromOrigin`
 * - running `judgeBotCommand` (permissions, aliases, target resolution, business logic)
 * - persisting observed `from` / `target` `nickname` & `groupCard` to `player_identities.names_json`
 * - delivering replies through the adapter before recording the `bot.command` audit event
 */
import { botMessage } from "@prism/core";
import type { Env, TenantShop } from "../bindings.js";
import type { ChatIdentity } from "../durable-objects/shop-hub-bot.js";
import type { HubCalls } from "../durable-objects/shop-hub-client.js";
import { fromOrigin, type FactOrigin } from "../events/event-origin.js";
import { withOrigin } from "../events/shop-facts.js";
import { logger } from "../log.js";
import { getOrCreateShopDependencies, readTenantShop, tenantShop } from "../middleware/tenant.js";
import { botConfigView, type BotResource } from "./bot.js";
import {
  botCommandRecord,
  judgeBotCommand,
  recordCommandChatNames,
  type BotCommandOutcome,
  type BotView,
  type Say,
} from "./bot-commands.js";
import { createRuntimeBus } from "./capabilities/runtime.js";

const log = logger("bot-channel");

/** Platform-neutral incoming bot command envelope produced by any chat adapter. */
export type IncomingBotCommand = {
  /** Command name as received (canonical name or shop-configured alias, without leading `/`). */
  command: string;
  /** Positional command arguments. */
  args: string[];
  /** Who sent the command (with optional global `nickname` and current-channel `groupCard`). */
  from: ChatIdentity;
  /** Optional mentioned/targeted user on the same platform (with optional `nickname` and `groupCard`). */
  target?: ChatIdentity;
  /** Channel address where the command was sent (e.g. `qqbot:<group>`, `onebot:<group>`, `telegram:<chat>`, or `<provider>:private:<user>`). */
  channel: string;
  /** Explicit direct-message (private chat) flag supplied by the transport/adapter. */
  isDirect?: boolean;
  /** Human-readable group/channel name (e.g. `"音游主群"` or `"私聊"`) for audit logs and broadcasts. */
  channelName?: string | null;
};

/** Runtime context supplied by the hosting transport (Worker webhook or ShopHub DO). */
export type BotChannelContext = {
  env: Env;
  shopId: string;
  bot: BotResource;
  /** Optional cached `BotView`; loaded via `botConfigView` when omitted. */
  view?: BotView;
  /** Present when running inside `ShopHub` Durable Object; omitted for stateless Worker webhooks. */
  hub?: HubCalls;
  /** Worker `ctx.waitUntil`; when omitted, deferred work is awaited before `dispatchBotCommand` resolves. */
  waitUntil?: (promise: Promise<unknown>) => void;
};

/** Resolved shop/bot context passed to optional adapter hooks and `deliver`. */
export type BotChannelHookContext = {
  env: Env;
  shop: TenantShop;
  bot: BotResource;
  view: BotView;
  incoming: IncomingBotCommand;
  isStaff: boolean;
  defer: (promise: Promise<unknown>) => void;
};

/** Final reply payload handed to `adapter.deliver`. */
export type BotChannelReply = {
  shop: TenantShop;
  view: BotView;
  isStaff: boolean;
  says: Say[];
  outcome: BotCommandOutcome;
};

/** Thin platform adapter interface implemented by each Bot transport/provider. */
export type BotChannelAdapter = {
  /** Deliver the command's replies back to the platform. */
  deliver(reply: BotChannelReply): Promise<void> | void;
  /**
   * Optional platform-specific pre-execution hook (e.g. QQ C2C query-only guard).
   * Return `null` to run standard `judgeBotCommand`.
   */
  beforeExecute?(ctx: BotChannelHookContext): Promise<{ says: Say[]; outcome: BotCommandOutcome } | null>;
  /** Optional hook run after `judgeBotCommand` returns (e.g. refreshing QQ panels after `/bind`). */
  afterExecute?(
    ctx: BotChannelHookContext,
    result: { says: Say[]; outcome: BotCommandOutcome },
  ): Promise<void> | void;
  /** Optional override for `from` in the `bot.command` audit record (e.g. short OpenID label). */
  auditFrom?(from: ChatIdentity): ChatIdentity;
};

export type BotChannelDispatchResult =
  | { kind: "shop_not_found" }
  | {
      kind: "dispatched";
      shop: TenantShop;
      view: BotView;
      isStaff: boolean;
      says: Say[];
      outcome: BotCommandOutcome;
    };

function normalizeBotChannel(channel: string, provider: string): string {
  return channel.startsWith("private:") ? `${provider}:${channel}` : channel;
}

/**
 * Execute an incoming bot command through the unified channel pipeline:
 * load shop/view -> check enabled -> execute (or adapter pre-hook) -> sync observed names
 * -> deliver replies -> record `bot.command` audit event -> flush deferred tasks.
 */
export async function dispatchBotCommand(
  ctx: BotChannelContext,
  incoming: IncomingBotCommand,
  adapter: BotChannelAdapter,
): Promise<BotChannelDispatchResult> {
  const shopRow = await readTenantShop(ctx.env.DB, ctx.shopId);
  if (!shopRow) return { kind: "shop_not_found" };
  const shop = tenantShop(shopRow);
  const view = ctx.view ?? await botConfigView(ctx.env.DB, ctx.shopId, ctx.bot);
  const isStaff = view.staff.some(
    (s) => s.provider === incoming.from.provider && s.subject === incoming.from.subject,
  );

  const pending: Promise<unknown>[] = [];
  const defer = ctx.waitUntil ?? ((work: Promise<unknown>) => { pending.push(work); });
  const botChannel = normalizeBotChannel(incoming.channel, incoming.from.provider);
  const origin: FactOrigin = {
    via: { channel: "bot", resourceId: ctx.bot.id },
    botChannel,
    ...(incoming.channelName !== undefined ? { botChannelName: incoming.channelName } : {}),
    defer,
    ...(ctx.hub ? { hub: ctx.hub } : {}),
  };

  const hookCtx: BotChannelHookContext = {
    env: ctx.env,
    shop,
    bot: ctx.bot,
    view,
    incoming,
    isStaff,
    defer,
  };

  let says: Say[] = [];
  let outcome: BotCommandOutcome = { status: "failed" };

  if (!ctx.bot.enabled) {
    says = [{ message: botMessage("Bot 已被店铺停用") }];
    outcome = { status: "refused", code: "BOT_DISABLED" };
  } else {
    try {
      const intercepted = adapter.beforeExecute ? await adapter.beforeExecute(hookCtx) : null;
      if (intercepted) {
        says = intercepted.says;
        outcome = intercepted.outcome;
        await recordCommandChatNames(
          ctx.env,
          ctx.shopId,
          incoming.channel,
          incoming.from,
          incoming.target,
          defer,
          incoming.isDirect,
        );
      } else {
        const result = await fromOrigin(origin, () =>
          judgeBotCommand({
            env: ctx.env,
            waitUntil: defer,
            shop,
            deps: withOrigin(
              getOrCreateShopDependencies(ctx.env.DB, shop, ctx.env.URL_ENCRYPTION_KEY, ctx.env),
              { db: ctx.env.DB, env: ctx.env, shopId: ctx.shopId, ...(ctx.hub ? { hub: ctx.hub } : {}) },
              origin,
            ),
            bot: ctx.bot,
            view,
            from: incoming.from,
            channel: incoming.channel,
            ...(incoming.isDirect !== undefined ? { isDirect: incoming.isDirect } : {}),
            name: incoming.command,
            args: incoming.args,
            ...(incoming.target ? { target: incoming.target } : {}),
          }),
        );
        says = result.says;
        outcome = result.outcome;
        if (adapter.afterExecute) {
          await adapter.afterExecute(hookCtx, result);
        }
      }
    } catch (error) {
      log.error(`bot command ${incoming.command} failed`, {
        event: "bot_command_failed",
        shopId: ctx.shopId,
        botId: ctx.bot.id,
        command: incoming.command,
        error,
      });
      says = [{ message: botMessage("操作失败，请稍后再试。") }];
      outcome = { status: "failed" };
    }
  }

  await adapter.deliver({ shop, view, isStaff, says, outcome });

  const auditFrom = adapter.auditFrom ? adapter.auditFrom(incoming.from) : incoming.from;
  await createRuntimeBus({
    db: ctx.env.DB,
    env: ctx.env,
    shopId: ctx.shopId,
    ...(ctx.hub ? { hub: ctx.hub } : {}),
    via: { channel: "bot", resourceId: ctx.bot.id },
  })
    .signal({
      device: { id: ctx.bot.id },
      capability: "bot",
      name: "bot.command",
      payload: botCommandRecord(
        {
          name: incoming.command,
          args: incoming.args,
          from: auditFrom,
          ...(incoming.target ? { target: incoming.target } : {}),
          channel: incoming.channel,
          ...(incoming.channelName ? { groupName: incoming.channelName } : {}),
        },
        outcome,
        { aliases: view.settings.commandAliases },
      ),
    })
    .catch((error) =>
      log.error(`could not record bot command ${incoming.command}`, {
        event: "bot_command_record_failed",
        shopId: ctx.shopId,
        botId: ctx.bot.id,
        command: incoming.command,
        error,
      }),
    );

  if (pending.length) await Promise.allSettled(pending);

  return { kind: "dispatched", shop, view, isStaff, says, outcome };
}
