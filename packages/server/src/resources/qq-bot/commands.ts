/**
 * QQ Official Bot command parsing, execution, and rich reply delivery.
 */
import {
  resolveBotCommand,
  resolveBotV2ChatPolicy,
  type BotCommandAliasMap,
  type BotMessage,
  type BotReplyAction,
  type BotSceneButtonConfig,
} from "@prism/core";
import type { Env, TenantShop } from "../../bindings.js";
import type { ChatIdentity } from "../../durable-objects/shop-hub-bot.js";
import { logger } from "../../log.js";
import { dispatchBotCommand } from "../bot-channel.js";
import { listShopBotChats } from "../bot-chats.js";
import {
  botCommands,
  type BotCommandOutcome,
  type StaffPlayerRef,
} from "../bot-commands.js";
import {
  QQ_BOT_PROVIDER,
  QqBotOpenApiClient,
  parseQqDestination,
  sendQqBotMediaImages,
  type QqRichMessageInput,
  type QqSendMessageInput,
} from "./client.js";
import { resolveQqGroupPanelRouting, syncQqBotPanelsForShop } from "./panels.js";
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
  readQqBotGroupsState,
  type LoadedQqOfficialBot,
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
  const policy = resolveBotV2ChatPolicy(loaded.bot.config, channel, QQ_BOT_PROVIDER);
  const readonly = policy.playerCommands === "readonly";
  const aliases = loaded.bot.config.commands.aliases;
  const currentCommandId = resolveBotCommand(commandName, aliases)?.id;
  // Never expose internal player IDs or staff quick actions in public player groups even when invoked by a staff member.
  const allowStaffDecorations = isStaffUser && (isPrivate || isAdminGroup);
  const includePlayerId = isAdminGroup || (isStaffUser && isPrivate);
  const defaultQuickKeyboard = useRich
    ? buildQqQuickActionsKeyboard({
        quickActions: loaded.qqOfficial.quickActions,
        isPrivate,
        playerCommands: policy.playerCommands,
        isStaff: isStaffUser,
        isAdminGroup,
        commandAccess: policy.commandAccess,
        commandAliases: aliases,
        currentCommandId,
      })
    : undefined;

  for (let i = 0; i < says.length; i++) {
    const say = says[i]!;
    const targetDest = say.to ? parseQqDestination(say.to) : null;
    const renderGroupOpenId = targetDest
      ? (targetDest.kind === "group" ? targetDest.openId : undefined)
      : (!isPrivate ? groupOpenId : undefined);
    const text = renderQqBotMessage(say.message, { nameDisplayMode, groupOpenId: renderGroupOpenId, includePlayerId }).trim();
    const images = extractQqBotImages(say.message);
    const isLastSay = i === says.length - 1;
    const sameChannel = !say.to || say.to === channel;
    const passiveMsgId = sameChannel ? msgId : undefined;
    const passiveEventId = sameChannel && !passiveMsgId ? eventId : undefined;

    const entityButtons = useRich && say.actions?.length ? buildQqEntityButtons(say.actions) : [];
    const staffRows = useRich && allowStaffDecorations && say.staffPlayer
      ? buildQqStaffPlayerRows(say.staffPlayer, {
          shopCode: shop.public_id,
          appOrigin: env.APP_ORIGIN,
          commandAliases: aliases,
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
            playerCommands: policy.playerCommands,
            isStaff: isStaffUser,
            isAdminGroup,
            commandAccess: policy.commandAccess,
            commandAliases: aliases,
            currentCommandId,
            prefixRows,
          })
        : isLastSay
          ? defaultQuickKeyboard
          : undefined;

    const keyboard = !useRich || !sameChannel
      ? undefined
      : applyQqSceneButtonConfig(baseKeyboard, say.buttonConfig, say.buttonContext, aliases);

    if (text) {
      try {
        if (useRich) {
          const renderedSayMarkdown = say.markdown
            ? renderQqBotMessage(say.markdown, { nameDisplayMode, groupOpenId: renderGroupOpenId, markdown: true, includePlayerId }).trim()
            : "";
          const baseMarkdown = renderedSayMarkdown || formatQqMarkdownReply(
            renderQqBotMessage(say.message, { nameDisplayMode, groupOpenId: renderGroupOpenId, markdown: true, includePlayerId }).trim() || text,
            { shopName: shop.name, commandName },
          );
          const hasStaffContext = !say.customMarkdown && allowStaffDecorations && (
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
                commandAliases: aliases,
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
                commandAliases: aliases,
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
      const dest = say.to ? parseQqDestination(say.to) : null;
      const isPrivateImg = dest ? dest.kind === "private" : isPrivate;
      const openIdImg = dest ? dest.openId : (isPrivateImg ? userOpenId : groupOpenId);
      await sendQqBotMediaImages(client, { isPrivate: isPrivateImg, openId: openIdImg }, images, {
        passive: { msgId: passiveMsgId, eventId: passiveEventId, nextSeq },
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
  const currentObserved = !isPrivate ? observedGroups.find((g) => g.groupOpenId === groupOpenId) : undefined;
  const chatDirectory = !isPrivate ? await listShopBotChats(env.DB, loaded.shopId, { botId: loaded.bot.id }).catch(() => null) : null;
  const directoryGroup = !isPrivate
    ? chatDirectory?.chats.find((chat) => chat.channel === `${QQ_BOT_PROVIDER}:${groupOpenId}`)
    : undefined;
  const groupName =
    directoryGroup && directoryGroup.displayName !== directoryGroup.channel
      ? directoryGroup.displayName
      : currentObserved?.fetchedName?.trim() || undefined;
  const isAdminGroup =
    !isPrivate &&
    resolveQqGroupPanelRouting(loaded.bot.config, observedGroups.map((g) => g.groupOpenId)).roleForGroup(groupOpenId) === "admin";

  const authorFallbackName = authorNickname || authorGroupCard;
  const from: ChatIdentity = {
    provider: QQ_BOT_PROVIDER,
    subject: userOpenId,
    ...(authorFallbackName ? { name: authorFallbackName } : {}),
    ...(authorNickname ? { nickname: authorNickname } : {}),
    ...(authorGroupCard ? { groupCard: authorGroupCard } : {}),
  };
  const channel = isPrivate ? `${QQ_BOT_PROVIDER}:private:${userOpenId}` : `${QQ_BOT_PROVIDER}:${groupOpenId}`;
  const chatPolicy = resolveBotV2ChatPolicy(loaded.bot.config, channel, QQ_BOT_PROVIDER);

  let seq = 1;
  const nextSeq = () => seq++;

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
      isDirect: isPrivate,
      channelName: isPrivate ? "私聊" : (groupName ?? null),
    },
    {
      beforeExecute: async ({ shop, isStaff, defer }) => {
        if (!chatPolicy.allowed) {
          return { says: [], outcome: { status: "refused", code: "BOT_CHANNEL_FILTERED" } };
        }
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
                text: `### 💡 请前往店铺群或网页操作\n${msgText}${webUrl ? `\n\n🌐 [打开店铺网页自助办理](${webUrl})` : ""}`,
              }],
              ...(webUrl ? { actions: [{ id: "c2c_web_go", label: "打开店铺网页", url: webUrl, style: "primary" as const }] } : {}),
            }],
            outcome: { status: "refused", code: "QQ_C2C_QUERY_ONLY" },
          };
        }
        if (isPrivate && input.sendTypingIndicator && msgId) {
          defer(
            client
              .sendPrivateInputNotify(userOpenId, { msgId, msgSeq: nextSeq(), inputSecond: 15 })
              .catch((error) =>
                log.warn("failed to send QQ C2C typing indicator", {
                  event: "qq_bot_typing_notify_failed",
                  userOpenId,
                  error,
                }),
              ),
          );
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
          isAdminGroup,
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
