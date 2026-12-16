/**
 * QQ Official Bot webhook `op = 0` event dispatcher.
 * Routes callback button interactions, lifecycle events (`lifecycle.ts`), and chat commands (`commands.ts`)
 * directly inside the Worker without invoking `ShopHub` Durable Object.
 */
import { resolveBotV2ChatPolicy } from "@prism/core";
import type { Env } from "../../bindings.js";
import { logger } from "../../log.js";
import { readTenantShop } from "../../middleware/tenant.js";
import { QQ_BOT_PROVIDER, QqBotOpenApiClient, type QqFetchFn } from "./client.js";
import {
  executeQqCommandAndReply,
  parseQqCommandText,
  type QqEventAuthor,
  type QqEventMention,
} from "./commands.js";
import {
  QQ_C2C_LIFECYCLE_EVENTS,
  QQ_GROUP_LIFECYCLE_EVENTS,
  handleQqC2cLifecycle,
  handleQqGroupLifecycle,
  recordObservedGroupIfMissing,
} from "./lifecycle.js";
import { buildQqC2cAutoReply } from "./render.js";
import {
  claimQqWebhookEvent,
  recordQqBotWebhookActivity,
  type LoadedQqOfficialBot,
} from "./store.js";

const log = logger("qq-bot");

export type QqWebhookPayload = {
  op: number;
  id?: string;
  s?: number;
  t?: string;
  d?: Record<string, unknown>;
};

export type HandleQqDispatchOptions = {
  env: Env;
  loaded: LoadedQqOfficialBot;
  payload: QqWebhookPayload;
  waitUntil?: (promise: Promise<unknown>) => void;
  fetch?: QqFetchFn;
};

async function handleInteractionEvent(options: {
  env: Env;
  loaded: LoadedQqOfficialBot;
  client: QqBotOpenApiClient;
  payload: QqWebhookPayload;
  data: Record<string, unknown>;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<void> {
  const { env, loaded, client, payload, data, waitUntil } = options;
  const rawInteractionId = typeof data.id === "string" ? data.id : "";
  const eventKey = `interaction:${rawInteractionId || payload.id || ""}`;
  if ((rawInteractionId || payload.id) && !(await claimQqWebhookEvent(env.DB, loaded.bot.id, eventKey))) return;

  const ackPromise = rawInteractionId
    ? client.respondInteraction(rawInteractionId, 0).catch((error) => {
        log.warn("failed to acknowledge QQ Bot interaction", {
          event: "qq_bot_interaction_ack_failed",
          botId: loaded.bot.id,
          interactionId: rawInteractionId,
          error,
        });
      })
    : Promise.resolve();

  const innerData = data.data && typeof data.data === "object" ? (data.data as Record<string, unknown>) : {};
  const resolved = innerData.resolved && typeof innerData.resolved === "object" ? (innerData.resolved as Record<string, unknown>) : {};
  const rawButtonData =
    (typeof resolved.button_data === "string" ? resolved.button_data : "") ||
    (typeof innerData.button_data === "string" ? innerData.button_data : "") ||
    (typeof data.button_data === "string" ? data.button_data : "");
  const commandText = rawButtonData.startsWith("cmd:") ? rawButtonData.slice(4).trim() : rawButtonData.trim();
  const parsed = commandText ? parseQqCommandText(commandText, undefined, loaded.bot.config.commands.aliases) : null;
  if (!parsed) {
    await ackPromise;
    return;
  }

  const scene = typeof data.scene === "string" ? data.scene : "";
  const chatType = typeof data.chat_type === "number" ? data.chat_type : undefined;
  const isPrivate = scene === "c2c" || chatType === 2 || (!data.group_openid && typeof data.user_openid === "string");
  const groupOpenId = !isPrivate && typeof data.group_openid === "string" ? data.group_openid : "";
  const userOpenId = isPrivate
    ? (typeof data.user_openid === "string" ? data.user_openid : "")
    : (typeof data.group_member_openid === "string"
        ? data.group_member_openid
        : typeof data.user_openid === "string"
          ? data.user_openid
          : "");
  if (!userOpenId || (!isPrivate && !groupOpenId)) {
    await ackPromise;
    return;
  }

  if (!isPrivate && groupOpenId) {
    const recordGroup = recordObservedGroupIfMissing(env, loaded, client, groupOpenId).catch((error) =>
      log.warn("failed to record observed QQ group on interaction", { event: "qq_bot_observed_group_failed", groupOpenId, error }),
    );
    if (waitUntil) waitUntil(recordGroup);
    else await recordGroup;
  }

  await Promise.all([
    ackPromise,
    executeQqCommandAndReply({ env, loaded, client, parsed, isPrivate, userOpenId, groupOpenId, eventId: payload.id, waitUntil }),
  ]);
}

async function handleMessageCommandEvent(options: {
  env: Env;
  loaded: LoadedQqOfficialBot;
  client: QqBotOpenApiClient;
  eventType: string;
  payload: QqWebhookPayload;
  data: Record<string, unknown>;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<void> {
  const { env, loaded, client, eventType, payload, data, waitUntil } = options;
  const defer = waitUntil ?? ((p: Promise<unknown>) => { void p; });
  const msgId = typeof data.id === "string" ? data.id : "";
  const eventKey = `msg:${msgId || payload.id || ""}`;
  if ((msgId || payload.id) && !(await claimQqWebhookEvent(env.DB, loaded.bot.id, eventKey))) return;

  const content = typeof data.content === "string" ? data.content : "";
  const mentions = Array.isArray(data.mentions) ? (data.mentions as QqEventMention[]) : undefined;
  const author = (data.author && typeof data.author === "object" ? data.author : {}) as QqEventAuthor;
  const isPrivate = eventType === "C2C_MESSAGE_CREATE";
  const userOpenId = isPrivate ? (author.user_openid || author.id || "") : (author.member_openid || author.id || "");
  const groupOpenId = !isPrivate && typeof data.group_openid === "string" ? data.group_openid : "";
  if (!userOpenId || (!isPrivate && !groupOpenId)) return;

  const parsed = parseQqCommandText(content, mentions, loaded.bot.config.commands.aliases);
  if (!parsed) {
    if (isPrivate && content.trim()) {
      const c2cPolicy = resolveBotV2ChatPolicy(loaded.bot.config, `${QQ_BOT_PROVIDER}:private:${userOpenId}`, QQ_BOT_PROVIDER);
      if (!c2cPolicy.allowed) return;
      const shopRow = await readTenantShop(env.DB, loaded.shopId).catch(() => null);
      const reply = buildQqC2cAutoReply({
        shopName: shopRow?.name || loaded.bot.name || "PRiSM",
        shopCode: shopRow?.public_id,
        appOrigin: env.APP_ORIGIN,
        commandAccess: c2cPolicy.commandAccess,
        commandAliases: loaded.bot.config.commands.aliases,
      });
      if (loaded.qqOfficial.richMessages !== false) {
        let seq = 1;
        await client
          .sendRichPrivateMessage(userOpenId, {
            text: reply.text,
            markdown: reply.markdown,
            ...(reply.keyboard ? { keyboard: reply.keyboard } : {}),
            ...(msgId ? { msgId, nextSeq: () => seq++ } : {}),
          })
          .catch((error) =>
            log.warn("failed to send QQ Bot C2C rich auto-reply", { event: "qq_bot_c2c_autoreply_failed", userOpenId, error }),
          );
      } else {
        await client
          .sendPrivateMessage(userOpenId, {
            content: reply.text,
            ...(msgId ? { msgId, msgSeq: 1 } : {}),
          })
          .catch((error) =>
            log.warn("failed to send QQ Bot C2C plain auto-reply", { event: "qq_bot_c2c_autoreply_failed", userOpenId, error }),
          );
      }
    }
    return;
  }

  if (!isPrivate && groupOpenId) {
    const recordGroup = recordObservedGroupIfMissing(env, loaded, client, groupOpenId).catch((error) =>
      log.warn("failed to record observed QQ group on message", { event: "qq_bot_observed_group_failed", groupOpenId, error }),
    );
    if (waitUntil) defer(recordGroup);
    else await recordGroup;
  }

  const rawGroupCard = !isPrivate ? author.member_nickname?.trim() || undefined : undefined;
  const rawNickname = author.username?.trim() || undefined;
  await executeQqCommandAndReply({
    env,
    loaded,
    client,
    parsed,
    isPrivate,
    userOpenId,
    groupOpenId,
    authorNickname: rawNickname,
    authorGroupCard: rawGroupCard,
    msgId,
    waitUntil,
    sendTypingIndicator: isPrivate,
  });
}

/**
 * Handle a verified QQ Official Bot `op = 0` Dispatch event directly inside the Worker
 * without invoking `ShopHub` Durable Object.
 */
export async function handleQqWebhookDispatch(options: HandleQqDispatchOptions): Promise<void> {
  const { env, loaded, payload } = options;
  if (!loaded.bot.enabled) return;

  const eventType = payload.t;
  const data = payload.d;
  if (!eventType || !data || typeof data !== "object") return;

  const recordActivity = recordQqBotWebhookActivity(env.DB, loaded.shopId, loaded.bot.id).catch(() => {});
  if (options.waitUntil) options.waitUntil(recordActivity);
  else await recordActivity;

  const client = new QqBotOpenApiClient({
    appId: loaded.qqOfficial.appId,
    clientSecret: loaded.clientSecret,
    sandbox: loaded.qqOfficial.sandbox,
    fetch: options.fetch,
  });

  if (eventType === "INTERACTION_CREATE") {
    return handleInteractionEvent({ env, loaded, client, payload, data, waitUntil: options.waitUntil });
  }
  if (QQ_GROUP_LIFECYCLE_EVENTS.has(eventType)) {
    return handleQqGroupLifecycle({ env, loaded, client, eventType, eventId: payload.id, data, waitUntil: options.waitUntil });
  }
  if (QQ_C2C_LIFECYCLE_EVENTS.has(eventType)) {
    return handleQqC2cLifecycle({ env, loaded, client, eventType, eventId: payload.id, data });
  }
  if (eventType === "GROUP_AT_MESSAGE_CREATE" || eventType === "GROUP_MESSAGE_CREATE" || eventType === "C2C_MESSAGE_CREATE") {
    return handleMessageCommandEvent({ env, loaded, client, eventType, payload, data, waitUntil: options.waitUntil });
  }
}
