/**
 * QQ Official Bot group & C2C lifecycle handlers (join/leave/reject/receive + welcome replies).
 * Observed runtime group state is stored in `device_state` (`bot/qq_groups`), never mutating config.
 */
import type { Env } from "../../bindings.js";
import { logger } from "../../log.js";
import { readTenantShop } from "../../middleware/tenant.js";
import type { QqBotOpenApiClient } from "./client.js";
import { buildQqWelcomeReply } from "./render.js";
import {
  claimQqWebhookEvent,
  readQqBotGroupsState,
  updateQqBotGroupsState,
  type LoadedQqOfficialBot,
} from "./store.js";

const log = logger("qq-bot");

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
  const shopRow = await readTenantShop(env.DB, loaded.shopId);
  const shopName = shopRow?.name || loaded.bot.name || "PRiSM";
  const welcome = buildQqWelcomeReply({
    shopName,
    shopCode: shopRow?.public_id,
    appOrigin: env.APP_ORIGIN,
    isPrivate,
    playerCommands: loaded.bot.config.playerCommands,
    commandAliases: loaded.bot.config.commandAliases,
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
}): Promise<void> {
  const { env, loaded, client, eventType, eventId, data } = options;
  const groupOpenId = typeof data.group_openid === "string" ? data.group_openid.trim() : "";
  if (!groupOpenId) return;
  const eventKey = `lifecycle:${eventId || `${eventType}:${groupOpenId}:${String(data.timestamp ?? "")}`}`;
  if (!(await claimQqWebhookEvent(env.DB, loaded.bot.id, eventKey))) return;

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
    await sendWelcomeReply({ env, loaded, client, isPrivate: false, targetOpenId: groupOpenId, eventId });
    return;
  }

  if (eventType === "GROUP_DEL_ROBOT") {
    await updateQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id, (groups) =>
      groups.filter((g) => g.groupOpenId !== groupOpenId),
    ).catch(() => {});
    return;
  }

  const rejectProactive = eventType === "GROUP_MSG_REJECT";
  await updateQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id, (groups) => {
    const exists = groups.some((g) => g.groupOpenId === groupOpenId);
    if (exists) return groups.map((g) => (g.groupOpenId === groupOpenId ? { ...g, rejectProactive } : g));
    return [{ groupOpenId, joinedAt: nowIso, rejectProactive }, ...groups];
  }).catch(() => {});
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

  if (eventType === "FRIEND_ADD") {
    await sendWelcomeReply({ env, loaded, client, isPrivate: true, targetOpenId: userOpenId, eventId });
  }
}

/** Opportunistically record a group in `device_state` (`bot/qq_groups`) if unseen before. */
export async function recordObservedGroupIfMissing(
  env: Env,
  loaded: LoadedQqOfficialBot,
  client: QqBotOpenApiClient,
  groupOpenId: string,
): Promise<void> {
  const existing = await readQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id);
  if (existing.some((g) => g.groupOpenId === groupOpenId)) return;
  const groupInfo = await client.getGroupInfo(groupOpenId);
  const fetchedName = groupInfo?.group_name?.trim() || undefined;
  await updateQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id, (groups) => {
    if (groups.some((g) => g.groupOpenId === groupOpenId)) return groups;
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
