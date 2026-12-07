/**
 * QQ Official Bot command parsing, execution, rich reply delivery, and `/group.name` config update.
 */
import {
  botCommandDisplayLabel,
  resolveBotCommand,
  type BotCommandAliasMap,
  type BotMessage,
  type BotReplyAction,
  type BotSceneButtonConfig,
} from "@prism/core";
import type { Env, TenantShop } from "../../bindings.js";
import type { ChatIdentity } from "../../durable-objects/shop-hub-bot.js";
import { commitConfig, configEffect, readConfigRow } from "../../events/config-events.js";
import { logger } from "../../log.js";
import { dispatchBotCommand } from "../bot-channel.js";
import {
  botCommands,
  botStaffId,
  type BotCommandOutcome,
  type StaffPlayerRef,
} from "../bot-commands.js";
import {
  QQ_BOT_PROVIDER,
  QqBotOpenApiClient,
  parseQqDestination,
  type QqRichMessageInput,
  type QqSendMessageInput,
} from "./client.js";
import { syncQqBotPanelsForShop } from "./panels.js";
import {
  applyQqSceneButtonConfig,
  buildQqEntityButtons,
  buildQqQuickActionsKeyboard,
  buildQqStaffPlayerRows,
  extractQqBotImages,
  formatQqMarkdownReply,
  formatQqPlayerEnrichedMarkdown,
  formatQqStaffEnrichedMarkdown,
  renderQqBotMessage,
  shopPlayerWebDeepLink,
  shortQqOpenIdLabel,
} from "./render.js";
import {
  mergeQqKnownGroups,
  readQqBotGroupsState,
  type LoadedQqOfficialBot,
  type QqObservedGroup,
} from "./store.js";

const log = logger("qq-bot");

/** Commands allowed for non-staff users in QQ C2C private chat (strictly read-only queries; `/bind` & write ops require group chat). */
export const QQ_C2C_QUERY_ONLY_COMMANDS = new Set([
  "billing",
  "wallet",
  "items",
  "history",
  "list",
  "show",
  "table.list",
  "麻将列表",
  "桌游列表",
  "库存",
]);

export type QqEventAuthor = {
  id?: string;
  user_openid?: string;
  member_openid?: string;
  username?: string;
  member_nickname?: string;
  bot?: boolean;
};

export type QqEventMention = {
  id?: string;
  member_openid?: string;
  username?: string;
  member_nickname?: string;
  is_you?: boolean;
  bot?: boolean;
};

export type ParsedQqCommand = {
  name: string;
  args: string[];
  target?: ChatIdentity;
};

type QqSayItem = {
  to?: string;
  message: BotMessage;
  markdown?: BotMessage;
  customMarkdown?: boolean;
  actions?: BotReplyAction[];
  buttonConfig?: BotSceneButtonConfig;
  buttonContext?: Record<string, string>;
  staffPlayer?: StaffPlayerRef;
  staffPlayers?: StaffPlayerRef[];
  staffListHint?: string;
};

const LOWERCASE_COMMANDS = new Map<string, string>(
  Object.keys(botCommands).map((key) => [key.toLowerCase(), key]),
);

/**
 * Parse a QQ message's text content (and optional mentions) into a PRiSM bot command.
 * Resolves shop-configured aliases, default Chinese labels, canonical English IDs, and built-in aliases.
 */
export function parseQqCommandText(
  rawContent: string,
  mentions?: readonly QqEventMention[],
  commandAliases?: BotCommandAliasMap | null,
): ParsedQqCommand | null {
  const cleaned = rawContent
    .replace(/^(?:\s*<@!?[^>]+>)+/g, "")
    .trim();
  if (!cleaned) return null;

  const withoutSlash = cleaned.startsWith("/") ? cleaned.slice(1).trim() : cleaned;
  if (!withoutSlash) return null;

  const tokens = withoutSlash.split(/\s+/);
  const rawName = tokens[0] ?? "";
  const resolved = resolveBotCommand(rawName, commandAliases);
  const commandName =
    resolved?.runtimeKey ??
    (Object.hasOwn(botCommands, rawName) ? rawName : LOWERCASE_COMMANDS.get(rawName.toLowerCase())) ??
    null;
  if (!commandName) return null;

  const args = tokens.slice(1).filter((token) => !/^<@!?[^>]+>$/.test(token));
  const targetMention = mentions?.find((m) => !m.is_you && !m.bot && (m.member_openid || m.id));
  const targetSubject = targetMention?.member_openid || targetMention?.id;
  const targetNickname = targetMention?.username?.trim() || undefined;
  const targetGroupCard = targetMention?.member_nickname?.trim() || undefined;
  const targetName = targetNickname || targetGroupCard;
  const target: ChatIdentity | undefined = targetSubject
    ? {
        provider: QQ_BOT_PROVIDER,
        subject: targetSubject,
        ...(targetName ? { name: targetName } : {}),
        ...(targetNickname ? { nickname: targetNickname } : {}),
        ...(targetGroupCard ? { groupCard: targetGroupCard } : {}),
      }
    : undefined;

  return { name: commandName, args, ...(target ? { target } : {}) };
}

/** Update merchant-configured group remark name via `commitConfig` so config changes remain event-audited. */
async function commitQqGroupRemarkName(input: {
  env: Env;
  loaded: LoadedQqOfficialBot;
  staffId: string;
  groupOpenId: string;
  nextName: string;
}): Promise<Array<{ groupOpenId: string; name?: string; showAdminCommands: boolean }>> {
  const { env, loaded, staffId, groupOpenId, nextName } = input;
  const key = { device_id: loaded.bot.id, capability: "bot" };
  const before = await readConfigRow(env.DB, loaded.shopId, "capability", key);
  if (!before) return loaded.qqOfficial.knownGroups ?? [];

  let rawConfig: Record<string, unknown>;
  try {
    rawConfig = JSON.parse(String(before.config_json ?? "{}")) as Record<string, unknown>;
  } catch {
    return loaded.qqOfficial.knownGroups ?? [];
  }
  const qqRaw =
    rawConfig.qqOfficial && typeof rawConfig.qqOfficial === "object" && !Array.isArray(rawConfig.qqOfficial)
      ? (rawConfig.qqOfficial as Record<string, unknown>)
      : null;
  if (!qqRaw) return loaded.qqOfficial.knownGroups ?? [];

  const existing = loaded.qqOfficial.knownGroups ?? [];
  const prev = existing.find((g) => g.groupOpenId === groupOpenId);
  const rest = existing.filter((g) => g.groupOpenId !== groupOpenId);
  const nextGroups = [
    { groupOpenId, name: nextName, showAdminCommands: prev?.showAdminCommands ?? false },
    ...rest,
  ].slice(0, 100);

  const nextConfig = { ...rawConfig, qqOfficial: { ...qqRaw, knownGroups: nextGroups } };
  const after = { ...before, config_json: JSON.stringify(nextConfig), updated_at: new Date().toISOString() };
  const effect = configEffect("capability", key, loaded.bot.name, before, after);
  if (effect) {
    await commitConfig({
      db: env.DB,
      env,
      shopId: loaded.shopId,
      editor: { staffId },
      event: "resource.updated",
      name: loaded.bot.name,
      resourceId: loaded.bot.id,
      effects: [effect],
    });
  }
  return nextGroups;
}

async function handleGroupNameCommand(input: {
  env: Env;
  loaded: LoadedQqOfficialBot;
  client: QqBotOpenApiClient;
  shop: TenantShop;
  from: ChatIdentity;
  parsed: ParsedQqCommand;
  isPrivate: boolean;
  isStaffUser: boolean;
  staffCommandsEnabled: boolean;
  groupOpenId: string;
  groupName?: string;
  observedGroups: readonly QqObservedGroup[];
  defer: (promise: Promise<unknown>) => void;
}): Promise<{ says: QqSayItem[]; outcome: BotCommandOutcome }> {
  const { env, loaded, client, shop, from, parsed, isPrivate, isStaffUser, staffCommandsEnabled, groupOpenId, groupName, observedGroups, defer } = input;
  if (!staffCommandsEnabled) return { says: [{ message: [{ text: "员工命令未启用" }] }], outcome: { status: "refused", code: "BOT_STAFF_COMMANDS_OFF" } };
  if (!isStaffUser) return { says: [{ message: [{ text: "权限不足" }] }], outcome: { status: "refused", code: "FORBIDDEN" } };
  if (isPrivate || !groupOpenId) return { says: [{ message: [{ text: "该命令仅支持在 QQ 群内使用。" }] }], outcome: { status: "refused", code: "QQ_GROUP_ONLY" } };

  const nextName = parsed.args.join(" ").trim().slice(0, 64);
  if (!nextName) {
    const currentName = groupName || "未设置";
    return {
      says: [{ message: [{ text: `当前群备注：${currentName}\n群地址：qqbot:${groupOpenId}\n发送 /${botCommandDisplayLabel("group.name", loaded.bot.config.commandAliases)} <群备注名> 即可修改。` }] }],
      outcome: { status: "answered" },
    };
  }

  const staffId = (await botStaffId({ env, shop, from })) ?? `bot:${loaded.bot.id}`;
  const updatedConfigGroups = await commitQqGroupRemarkName({ env, loaded, staffId, groupOpenId, nextName });
  const updatedMerged = mergeQqKnownGroups(updatedConfigGroups, observedGroups);
  defer(
    syncQqBotPanelsForShop(env, loaded, client, { scopes: ["group"], knownGroupsOverride: updatedMerged }).catch((error) =>
      log.warn("failed to auto-sync group panels after /group.name", { event: "qq_bot_group_panel_autosync_failed", groupOpenId, error }),
    ),
  );
  return {
    says: [{ message: [{ text: `已将当前群备注设为「${nextName}」，并已自动刷新本群的指令面板。` }] }],
    outcome: { status: "answered" },
  };
}

async function sendQqBotImages(
  client: QqBotOpenApiClient,
  target: { isPrivate: boolean; userOpenId: string; groupOpenId: string; to?: string },
  images: Array<{ url?: string; fileData?: string }>,
  passive: { msgId?: string; eventId?: string; nextSeq: () => number },
): Promise<void> {
  for (const img of images) {
    try {
      const dest = target.to ? parseQqDestination(target.to) : null;
      const isPrivateDest = dest ? dest.kind === "private" : target.isPrivate;
      const openId = dest ? dest.openId : (isPrivateDest ? target.userOpenId : target.groupOpenId);
      if (!openId) continue;
      const uploadInput = { fileType: 1 as const, url: img.url, fileData: img.fileData, srvSendMsg: false };
      const uploaded = isPrivateDest
        ? await client.uploadPrivateFile(openId, uploadInput)
        : await client.uploadGroupFile(openId, uploadInput);
      const sendInput: QqSendMessageInput = {
        msgType: 7,
        media: { file_info: uploaded.file_info },
        ...(passive.msgId
          ? { msgId: passive.msgId, msgSeq: passive.nextSeq() }
          : passive.eventId
            ? { eventId: passive.eventId, msgSeq: passive.nextSeq() }
            : {}),
      };
      if (isPrivateDest) await client.sendPrivateMessage(openId, sendInput);
      else await client.sendGroupMessage(openId, sendInput);
    } catch (error) {
      log.warn("failed to send QQ Bot rich media image", { event: "qq_bot_media_failed", error });
    }
  }
}

async function deliverQqCommandSays(input: {
  env: Env;
  loaded: LoadedQqOfficialBot;
  client: QqBotOpenApiClient;
  shop: TenantShop;
  commandName: string;
  outcomeCode?: string;
  says: readonly QqSayItem[];
  channel: string;
  isPrivate: boolean;
  isStaffUser: boolean;
  isAdminGroup: boolean;
  userOpenId: string;
  groupOpenId: string;
  msgId?: string;
  eventId?: string;
  nextSeq: () => number;
}): Promise<void> {
  const { env, loaded, client, shop, commandName, outcomeCode, says, channel, isPrivate, isStaffUser, isAdminGroup, userOpenId, groupOpenId, msgId, eventId, nextSeq } = input;
  const useRich = loaded.qqOfficial.richMessages !== false;
  const nameDisplayMode = loaded.qqOfficial.nameDisplayMode ?? "group_card";
  const readonly = loaded.bot.config.playerCommands === "readonly";
  const defaultQuickKeyboard = useRich
    ? buildQqQuickActionsKeyboard({
        quickActions: loaded.qqOfficial.quickActions,
        isPrivate,
        playerCommands: loaded.bot.config.playerCommands,
        isStaff: isStaffUser,
        isAdminGroup,
        commandAliases: loaded.bot.config.commandAliases,
      })
    : undefined;

  for (let i = 0; i < says.length; i++) {
    const say = says[i]!;
    const targetDest = say.to ? parseQqDestination(say.to) : null;
    const renderGroupOpenId = targetDest
      ? (targetDest.kind === "group" ? targetDest.openId : undefined)
      : (!isPrivate ? groupOpenId : undefined);
    const text = renderQqBotMessage(say.message, { nameDisplayMode, groupOpenId: renderGroupOpenId }).trim();
    const images = extractQqBotImages(say.message);
    const isLastSay = i === says.length - 1;
    const sameChannel = !say.to || say.to === channel;
    const passiveMsgId = sameChannel ? msgId : undefined;
    const passiveEventId = sameChannel && !passiveMsgId ? eventId : undefined;

    const entityButtons = useRich && say.actions?.length ? buildQqEntityButtons(say.actions) : [];
    const staffRows = useRich && isStaffUser && say.staffPlayer
      ? buildQqStaffPlayerRows(say.staffPlayer, {
          shopCode: shop.public_id,
          appOrigin: env.APP_ORIGIN,
          commandAliases: loaded.bot.config.commandAliases,
          mode: "reply",
        })
      : [];
    const prefixRows = staffRows.length > 0 ? staffRows : entityButtons.length > 0 ? [{ buttons: entityButtons }] : [];

    const baseKeyboard = !useRich || !sameChannel
      ? undefined
      : prefixRows.length > 0
        ? buildQqQuickActionsKeyboard({
            quickActions: loaded.qqOfficial.quickActions,
            isPrivate,
            playerCommands: loaded.bot.config.playerCommands,
            isStaff: isStaffUser,
            isAdminGroup,
            commandAliases: loaded.bot.config.commandAliases,
            prefixRows,
          })
        : isLastSay
          ? defaultQuickKeyboard
          : undefined;

    const keyboard = !useRich || !sameChannel
      ? undefined
      : applyQqSceneButtonConfig(baseKeyboard, say.buttonConfig, say.buttonContext);

    if (text) {
      try {
        if (useRich) {
          const renderedSayMarkdown = say.markdown
            ? renderQqBotMessage(say.markdown, { nameDisplayMode, groupOpenId: renderGroupOpenId, markdown: true }).trim()
            : "";
          const baseMarkdown = renderedSayMarkdown || formatQqMarkdownReply(
            renderQqBotMessage(say.message, { nameDisplayMode, groupOpenId: renderGroupOpenId, markdown: true }).trim() || text,
            { shopName: shop.name, commandName },
          );
          const hasStaffContext = !say.customMarkdown && isStaffUser && (
            say.staffPlayer ||
            say.staffPlayers?.length ||
            commandName === "list" ||
            commandName === "events" ||
            commandName === "库存"
          );
          const markdown = say.customMarkdown
            ? baseMarkdown
            : hasStaffContext
            ? formatQqStaffEnrichedMarkdown({
                baseMarkdown,
                commandName,
                shopName: shop.name,
                shopCode: shop.public_id,
                appOrigin: env.APP_ORIGIN,
                isPrivate,
                commandAliases: loaded.bot.config.commandAliases,
                staffPlayer: say.staffPlayer,
                staffPlayers: say.staffPlayers,
                staffListHint: say.staffListHint,
              })
            : formatQqPlayerEnrichedMarkdown({
                baseMarkdown,
                commandName,
                shopCode: shop.public_id,
                appOrigin: env.APP_ORIGIN,
                isPrivate,
                readonly,
                outcomeCode,
                commandAliases: loaded.bot.config.commandAliases,
              });
          const richInput: QqRichMessageInput = {
            text,
            markdown,
            ...(sameChannel && keyboard ? { keyboard } : {}),
            ...(passiveMsgId ? { msgId: passiveMsgId } : {}),
            ...(passiveEventId ? { eventId: passiveEventId } : {}),
            ...(passiveMsgId || passiveEventId ? { nextSeq } : {}),
          };
          if (say.to) await client.sendRichToDestination(say.to, richInput);
          else if (isPrivate) await client.sendRichPrivateMessage(userOpenId, richInput);
          else await client.sendRichGroupMessage(groupOpenId, richInput);
        } else {
          const plainInput: QqSendMessageInput = {
            content: text,
            ...(passiveMsgId
              ? { msgId: passiveMsgId, msgSeq: nextSeq() }
              : passiveEventId
                ? { eventId: passiveEventId, msgSeq: nextSeq() }
                : {}),
          };
          if (say.to) await client.sendToDestination(say.to, plainInput);
          else if (isPrivate) await client.sendPrivateMessage(userOpenId, plainInput);
          else await client.sendGroupMessage(groupOpenId, plainInput);
        }
      } catch (error) {
        log.error("failed to send QQ Bot reply", { event: "qq_bot_reply_failed", shopId: loaded.shopId, botId: loaded.bot.id, channel, error });
      }
    }

    if (images.length > 0) {
      await sendQqBotImages(client, { isPrivate, userOpenId, groupOpenId, to: say.to }, images, {
        msgId: passiveMsgId,
        eventId: passiveEventId,
        nextSeq,
      });
    }
  }
}

export async function executeQqCommandAndReply(input: {
  env: Env;
  loaded: LoadedQqOfficialBot;
  client: QqBotOpenApiClient;
  parsed: ParsedQqCommand;
  isPrivate: boolean;
  userOpenId: string;
  groupOpenId: string;
  authorNickname?: string;
  authorGroupCard?: string;
  msgId?: string;
  eventId?: string;
  waitUntil?: (promise: Promise<unknown>) => void;
  sendTypingIndicator?: boolean;
}): Promise<void> {
  const { env, loaded, client, parsed, isPrivate, userOpenId, groupOpenId, authorNickname, authorGroupCard, msgId, eventId } = input;
  const observedGroups = !isPrivate ? await readQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id) : [];
  const mergedGroups = !isPrivate ? mergeQqKnownGroups(loaded.qqOfficial.knownGroups, observedGroups) : [];
  const currentGroup = !isPrivate ? mergedGroups.find((g) => g.groupOpenId === groupOpenId) : undefined;
  const groupName = currentGroup?.name?.trim() || undefined;

  const authorFallbackName = authorNickname || authorGroupCard;
  const from: ChatIdentity = {
    provider: QQ_BOT_PROVIDER,
    subject: userOpenId,
    ...(authorFallbackName ? { name: authorFallbackName } : {}),
    ...(authorNickname ? { nickname: authorNickname } : {}),
    ...(authorGroupCard ? { groupCard: authorGroupCard } : {}),
  };
  const channel = isPrivate ? `${QQ_BOT_PROVIDER}:private:${userOpenId}` : `${QQ_BOT_PROVIDER}:${groupOpenId}`;

  let seq = 1;
  const nextSeq = () => seq++;
  if (isPrivate && input.sendTypingIndicator && msgId) {
    void client.sendPrivateInputNotify(userOpenId, { msgId, msgSeq: nextSeq(), inputSecond: 15 }).catch(() => {});
  }

  await dispatchBotCommand(
    {
      env,
      shopId: loaded.shopId,
      bot: loaded.bot,
      ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
    },
    {
      command: parsed.name,
      args: parsed.args,
      from,
      ...(parsed.target ? { target: parsed.target } : {}),
      channel,
      channelName: isPrivate ? "私聊" : (groupName ?? null),
    },
    {
      beforeExecute: async ({ shop, view, isStaff, defer }) => {
        if (isPrivate && !isStaff && !QQ_C2C_QUERY_ONLY_COMMANDS.has(parsed.name)) {
          const isBind = parsed.name === "bind" || parsed.name === "prism.bind";
          const webUrl = shopPlayerWebDeepLink(env.APP_ORIGIN, shop.public_id);
          const msgText = isBind
            ? "账号绑定仅支持在店铺 QQ 群内使用，请在店铺群里 @我 发送绑定命令。"
            : "私聊仅支持查询类指令；入场、结账、绑定或操作设备请前往店铺 QQ 群或店铺网页。";
          return {
            says: [{
              message: [{ text: msgText }],
              markdown: [{
                text: `### 💡 请前往店铺群或网页操作 · ${shop.name}\n> ${msgText}${webUrl ? `\n\n***\n> 🌐 [打开店铺网页自助办理](${webUrl})` : ""}`,
              }],
              ...(webUrl ? { actions: [{ id: "c2c_web_go", label: "打开店铺网页", url: webUrl, style: "primary" as const }] } : {}),
            }],
            outcome: { status: "refused", code: "QQ_C2C_QUERY_ONLY" },
          };
        }
        if (parsed.name === "group.name") {
          return handleGroupNameCommand({
            env,
            loaded,
            client,
            shop,
            from,
            parsed,
            isPrivate,
            isStaffUser: isStaff,
            staffCommandsEnabled: view.settings.staffCommands,
            groupOpenId,
            groupName,
            observedGroups,
            defer,
          });
        }
        return null;
      },
      afterExecute: ({ defer }, result) => {
        if (result.outcome.status === "answered" && (parsed.name === "bind" || parsed.name === "prism.bind")) {
          defer(
            syncQqBotPanelsForShop(env, loaded, client, { scopes: ["c2c"] }).catch((error) =>
              log.warn("failed to auto-sync c2c panels after /bind", { event: "qq_bot_c2c_panel_autosync_failed", userOpenId, error }),
            ),
          );
        }
      },
      deliver: async ({ shop, isStaff, says, outcome }) => {
        await deliverQqCommandSays({
          env,
          loaded,
          client,
          shop,
          commandName: parsed.name,
          outcomeCode: outcome.code,
          says,
          channel,
          isPrivate,
          isStaffUser: isStaff,
          isAdminGroup: Boolean(currentGroup?.showAdminCommands),
          userOpenId,
          groupOpenId,
          msgId,
          eventId,
          nextSeq,
        });
      },
      auditFrom: (who) => ({ ...who, ...(who.name ? {} : { name: shortQqOpenIdLabel(userOpenId) }) }),
    },
  );
}
