/**
 * QQ Official Bot group & C2C lifecycle handlers (join/leave/reject/receive + welcome replies).
 * Observed runtime group state is stored in `shop_bot_state` (`qq_groups` / `observed_chats`), never mutating config.
 */
import { resolveBotV2ChatPolicy } from "@prism/core";
import type { Env } from "../../bindings.js";
import { logger } from "../../log.js";
import { readTenantShop } from "../../middleware/tenant.js";
import { QQ_BOT_PROVIDER, type QqBotOpenApiClient } from "./client.js";
import { recordObservedBotChat, removeObservedBotChat } from "../bot-chats.js";
import { syncQqBotPanelsForShop } from "./panels.js";
import { buildQqWelcomeReply } from "./render.js";
import {
  claimQqWebhookEvent,
  readQqBotGroupsState,
  updateQqBotC2cState,
  updateQqBotGroupsState,
  type LoadedQqOfficialBot,
} from "./store.js";

const log = logger("qq-bot");
const infoBackfillAttempted = new Set<string>();

export const QQ_GROUP_LIFECYCLE_EVENTS = new Set([
  "GROUP_ADD_ROBOT",
  "GROUP_DEL_ROBOT",
  "GROUP_MSG_REJECT",
  "GROUP_MSG_RECEIVE",
]);

export const QQ_C2C_LIFECYCLE_EVENTS = new Set([
  "FRIEND_ADD",
  "FRIEND_DEL",
  "C2C_MSG_REJECT",
  "C2C_MSG_RECEIVE",
]);

async function sendWelcomeReply(options: {
  env: Env;
  loaded: LoadedQqOfficialBot;
  client: QqBotOpenApiClient;
  isPrivate: boolean;
  targetOpenId: string;
  eventId?: string;
}): Promise<void> {
  const { env, loaded, client, isPrivate, targetOpenId, eventId } = options;
  if (loaded.qqOfficial.welcomeEnabled === false) return;
  const channel = isPrivate
    ? `${QQ_BOT_PROVIDER}:private:${targetOpenId}`
    : `${QQ_BOT_PROVIDER}:${targetOpenId}`;
  const policy = resolveBotV2ChatPolicy(loaded.bot.config, channel, QQ_BOT_PROVIDER);
  if (!policy.allowed) return;
  const shopRow = await readTenantShop(env.DB, loaded.shopId);
  const shopName = shopRow?.name || loaded.bot.name || "PRiSM";
  const welcome = buildQqWelcomeReply({
    shopName,
    shopCode: shopRow?.public_id,
    appOrigin: env.APP_ORIGIN,
    isPrivate,
    playerCommands: policy.playerCommands,
    commandAccess: policy.commandAccess,
    commandAliases: loaded.bot.config.commands.aliases,
    quickActions: loaded.qqOfficial.quickActions,
  });
  let seq = 1;
  try {
    if (loaded.qqOfficial.richMessages !== false) {
      const rich = {
        text: welcome.text,
        markdown: welcome.markdown,
        keyboard: welcome.keyboard,
        ...(eventId ? { eventId, nextSeq: () => seq++ } : {}),
      };
      if (isPrivate) await client.sendRichPrivateMessage(targetOpenId, rich);
      else await client.sendRichGroupMessage(targetOpenId, rich);
    } else {
      const plain = {
        content: welcome.text,
        ...(eventId ? { eventId, msgSeq: seq++ } : {}),
      };
      if (isPrivate) await client.sendPrivateMessage(targetOpenId, plain);
      else await client.sendGroupMessage(targetOpenId, plain);
    }
  } catch (error) {
    log.warn(`failed to send QQ Bot ${isPrivate ? "friend" : "group"} welcome`, {
      event: "qq_bot_welcome_failed",
      ...(isPrivate ? {} : { groupOpenId: targetOpenId }),
      error,
    });
  }
}

export async function handleQqGroupLifecycle(options: {
  env: Env;
  loaded: LoadedQqOfficialBot;
  client: QqBotOpenApiClient;
  eventType: string;
  eventId?: string;
  data: Record<string, unknown>;
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<void> {
  const { env, loaded, client, eventType, eventId, data, waitUntil } = options;
  const groupOpenId = typeof data.group_openid === "string" ? data.group_openid.trim() : "";
  if (!groupOpenId) return;
  const eventKey = `lifecycle:${eventId || `${eventType}:${groupOpenId}:${String(data.timestamp ?? "")}`}`;
  if (!(await claimQqWebhookEvent(env.DB, loaded.bot.id, eventKey))) return;

  const scheduleGroupPanelSync = () => {
    const work = syncQqBotPanelsForShop(env, loaded, client, { scopes: ["group"] }).catch((error) =>
      log.warn("failed to auto-sync group panels after group lifecycle", {
        event: "qq_bot_group_panel_autosync_failed",
        groupOpenId,
        eventType,
        error,
      }),
    );
    if (waitUntil) waitUntil(work);
    else return work;
    return Promise.resolve();
  };

  const nowIso = new Date().toISOString();
  if (eventType === "GROUP_ADD_ROBOT") {
    const groupInfo = await client.getGroupInfo(groupOpenId);
    const fetchedName = groupInfo?.group_name?.trim() || undefined;
    await updateQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id, (groups) => {
      const prev = groups.find((g) => g.groupOpenId === groupOpenId);
      const rest = groups.filter((g) => g.groupOpenId !== groupOpenId);
      return [
        {
          groupOpenId,
          ...(fetchedName || prev?.fetchedName ? { fetchedName: fetchedName || prev?.fetchedName } : {}),
          joinedAt: nowIso,
          rejectProactive: false,
        },
        ...rest,
      ];
    }).catch((error) =>
      log.warn("failed to record known QQ group", { event: "qq_bot_known_group_failed", groupOpenId, error }),
    );
    await recordObservedBotChat(env.DB, loaded.shopId, loaded.bot.id, {
      channel: `qqbot:${groupOpenId}`,
      ...(fetchedName ? { fetchedName } : {}),
      rejectProactive: false,
    });
    await sendWelcomeReply({ env, loaded, client, isPrivate: false, targetOpenId: groupOpenId, eventId });
    await scheduleGroupPanelSync();
    return;
  }

  if (eventType === "GROUP_DEL_ROBOT") {
    await updateQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id, (groups) =>
      groups.filter((g) => g.groupOpenId !== groupOpenId),
    ).catch((error) =>
      log.warn("failed to remove QQ group from qq_groups state", { event: "qq_bot_group_del_failed", groupOpenId, error }),
    );
    await removeObservedBotChat(env.DB, loaded.shopId, loaded.bot.id, `${QQ_BOT_PROVIDER}:${groupOpenId}`);
    await scheduleGroupPanelSync();
    return;
  }

  const rejectProactive = eventType === "GROUP_MSG_REJECT";
  await updateQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id, (groups) => {
    const exists = groups.some((g) => g.groupOpenId === groupOpenId);
    if (exists) return groups.map((g) => (g.groupOpenId === groupOpenId ? { ...g, rejectProactive } : g));
    return [{ groupOpenId, joinedAt: nowIso, rejectProactive }, ...groups];
  }).catch((error) =>
    log.warn("failed to update QQ group proactive flag", { event: "qq_bot_group_proactive_failed", groupOpenId, error }),
  );
  await recordObservedBotChat(env.DB, loaded.shopId, loaded.bot.id, {
    channel: `qqbot:${groupOpenId}`,
    rejectProactive,
  });
}

export async function handleQqC2cLifecycle(options: {
  env: Env;
  loaded: LoadedQqOfficialBot;
  client: QqBotOpenApiClient;
  eventType: string;
  eventId?: string;
  data: Record<string, unknown>;
}): Promise<void> {
  const { env, loaded, client, eventType, eventId, data } = options;
  const userOpenId =
    typeof data.openid === "string"
      ? data.openid.trim()
      : typeof data.user_openid === "string"
        ? data.user_openid.trim()
        : "";
  if (!userOpenId) return;
  const eventKey = `lifecycle:${eventId || `${eventType}:${userOpenId}:${String(data.timestamp ?? "")}`}`;
  if (!(await claimQqWebhookEvent(env.DB, loaded.bot.id, eventKey))) return;

  log.info(`QQ Bot C2C lifecycle event: ${eventType}`, {
    event: "qq_bot_c2c_lifecycle",
    botId: loaded.bot.id,
    eventType,
  });

  const rejectProactive = eventType === "C2C_MSG_REJECT" || eventType === "FRIEND_DEL";
  const nowIso = new Date().toISOString();
  await updateQqBotC2cState(env.DB, loaded.shopId, loaded.bot.id, (users) => {
    const rest = users.filter((u) => u.userOpenId !== userOpenId);
    return rejectProactive ? [{ userOpenId, rejectProactive: true, updatedAt: nowIso }, ...rest] : rest;
  }).catch((error) =>
    log.warn("failed to update QQ C2C proactive state", {
      event: "qq_bot_c2c_state_failed",
      botId: loaded.bot.id,
      error,
    }),
  );

  if (eventType === "FRIEND_ADD") {
    await sendWelcomeReply({ env, loaded, client, isPrivate: true, targetOpenId: userOpenId, eventId });
  }
}

/** Opportunistically record a group in `shop_bot_state` (`qq_groups` + `observed_chats`) if unseen or unnamed. */
export async function recordObservedGroupIfMissing(
  env: Env,
  loaded: LoadedQqOfficialBot,
  client: QqBotOpenApiClient,
  groupOpenId: string,
): Promise<void> {
  const existing = await readQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id);
  const existingGroup = existing.find((g) => g.groupOpenId === groupOpenId);
  const attemptKey = `${loaded.bot.id}:${groupOpenId}`;
  if (existingGroup && (existingGroup.fetchedName || infoBackfillAttempted.has(attemptKey))) {
    await recordObservedBotChat(env.DB, loaded.shopId, loaded.bot.id, {
      channel: `qqbot:${groupOpenId}`,
      ...(existingGroup.fetchedName ? { fetchedName: existingGroup.fetchedName } : {}),
      ...(existingGroup.rejectProactive !== undefined ? { rejectProactive: existingGroup.rejectProactive } : {}),
    });
    return;
  }
  if (infoBackfillAttempted.size > 2000) infoBackfillAttempted.clear();
  infoBackfillAttempted.add(attemptKey);
  const groupInfo = await client.getGroupInfo(groupOpenId);
  const fetchedName = groupInfo?.group_name?.trim() || undefined;
  if (!existingGroup || fetchedName) {
    await updateQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id, (groups) => {
      const current = groups.find((g) => g.groupOpenId === groupOpenId);
      if (current) {
        if (!fetchedName || current.fetchedName) return groups;
        return groups.map((g) => (g.groupOpenId === groupOpenId ? { ...g, fetchedName } : g));
      }
      return [
        {
          groupOpenId,
          ...(fetchedName ? { fetchedName } : {}),
          joinedAt: new Date().toISOString(),
          rejectProactive: false,
        },
        ...groups,
      ];
    });
  }
  await recordObservedBotChat(env.DB, loaded.shopId, loaded.bot.id, {
    channel: `qqbot:${groupOpenId}`,
    ...(fetchedName ? { fetchedName } : {}),
    ...(existingGroup?.rejectProactive !== undefined ? { rejectProactive: existingGroup.rejectProactive } : {}),
  });
}
