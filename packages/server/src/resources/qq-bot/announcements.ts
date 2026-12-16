/**
 * Proactive announcement, idle reminder, and maintenance notice delivery for QQ Official Bots.
 * Shares privacy checks (`isPrivacyActiveForAnnouncement`) and template rendering with `ShopHub`.
 */
import {
  maskBotMessagePlayers,
  resolveBotV2AnnouncementDeliveries,
  resolveBotV2ChatPolicy,
  type BotMessage,
  type BotSceneButtonConfig,
} from "@prism/core";
import type { Env } from "../../bindings.js";
import type { MaintenanceNotice } from "../../deployment-gate.js";
import { logger } from "../../log.js";
import { readTenantShop } from "../../middleware/tenant.js";
import { botConfigView } from "../bot.js";
import type { StaffPlayerRef } from "../bot-commands.js";
import {
  announcementMessage,
  idleReminderMessage,
  isPrivacyActiveForAnnouncement,
  maintenanceMessage,
  type Announcement,
  type IdleNotice,
} from "../shop-events.js";
import {
  QQ_BOT_PROVIDER,
  QqBotOpenApiClient,
  parseQqDestination,
  sendQqBotMediaImages,
  type QqFetchFn,
} from "./client.js";
import { resolveQqGroupPanelRouting } from "./panels.js";
import {
  applyQqSceneButtonConfig,
  buildQqQuickActionsKeyboard,
  buildQqStaffPlayerRows,
  extractQqBotImages,
  formatQqAnnouncementMarkdown,
  formatQqMarkdownReply,
  renderQqBotMessage,
} from "./render.js";
import {
  listShopQqOfficialBots,
  readQqBotC2cState,
  readQqBotGroupsState,
  type LoadedQqOfficialBot,
} from "./store.js";

const log = logger("qq-bot");

async function deliverMessageToDestinations(options: {
  env: Env;
  shopId: string;
  shopName?: string;
  shopCode?: string;
  loaded: LoadedQqOfficialBot;
  client: QqBotOpenApiClient;
  destinations: readonly string[];
  message: BotMessage;
  title?: string;
  announcementKey?: string;
  logKey: string;
  staffOpenIds: ReadonlySet<string> | null;
  adminGroupIds: ReadonlySet<string>;
  staffPlayer?: StaffPlayerRef;
  customMarkdown?: boolean;
  buttonConfig?: BotSceneButtonConfig;
  buttonContext?: Record<string, string>;
}): Promise<void> {
  const { env, loaded, client, destinations, message, title, announcementKey, logKey, staffOpenIds, adminGroupIds, shopName, shopCode, staffPlayer, customMarkdown, buttonConfig, buttonContext } = options;
  const useRich = loaded.qqOfficial.richMessages !== false;
  const attachQuickActions = useRich && loaded.qqOfficial.broadcastQuickActions !== false;

  for (const destination of destinations) {
    const parsedDest = parseQqDestination(destination);
    if (!parsedDest) continue;
    const isPrivate = parsedDest.kind === "private";
    const isStaffDest = isPrivate && Boolean(staffOpenIds?.has(parsedDest.openId));
    const isAdminGroup = parsedDest.kind === "group" && adminGroupIds.has(parsedDest.openId);
    const isStaffChannel = isStaffDest || isAdminGroup;
    const renderOpts = {
      nameDisplayMode: loaded.qqOfficial.nameDisplayMode,
      groupOpenId: parsedDest.kind === "group" ? parsedDest.openId : undefined,
      includePlayerId: isStaffChannel,
    };
    const content = renderQqBotMessage(message, renderOpts).trim();
    const images = extractQqBotImages(message);
    if (!content && images.length === 0) continue;

    if (content) {
      const mdContent = renderQqBotMessage(message, { ...renderOpts, markdown: true }).trim() || content;
      const activeStaffPlayer = isStaffChannel ? staffPlayer : undefined;

      const prefixRows = useRich && activeStaffPlayer && shopCode
        ? buildQqStaffPlayerRows(activeStaffPlayer, {
            shopCode,
            appOrigin: env.APP_ORIGIN,
            commandAliases: loaded.bot.config.commands.aliases,
            mode: "broadcast",
            announcementKey,
          })
        : undefined;

      const chatPolicy = resolveBotV2ChatPolicy(loaded.bot.config, destination, QQ_BOT_PROVIDER);
      const baseKeyboard = attachQuickActions || (prefixRows && prefixRows.length > 0)
        ? buildQqQuickActionsKeyboard({
            quickActions: attachQuickActions ? loaded.qqOfficial.quickActions : [],
            isPrivate,
            playerCommands: chatPolicy.playerCommands,
            isStaff: isStaffDest,
            isAdminGroup,
            commandAccess: chatPolicy.commandAccess,
            commandAliases: loaded.bot.config.commands.aliases,
            ...(prefixRows && prefixRows.length > 0 ? { prefixRows } : {}),
          })
        : undefined;

      const keyboard = useRich
        ? applyQqSceneButtonConfig(baseKeyboard, buttonConfig, buttonContext, loaded.bot.config.commands.aliases)
        : undefined;

      const markdown = customMarkdown
        ? mdContent
        : announcementKey
          ? formatQqAnnouncementMarkdown({
              content: mdContent,
              announcementKey,
              shopName,
              shopCode,
              appOrigin: env.APP_ORIGIN,
              isPrivate,
              commandAliases: loaded.bot.config.commands.aliases,
              ...(activeStaffPlayer ? { staffPlayer: activeStaffPlayer } : {}),
            })
          : formatQqMarkdownReply(mdContent, { title });

      try {
        if (useRich) {
          await client.sendRichToDestination(destination, {
            text: content,
            markdown,
            ...(keyboard ? { keyboard } : {}),
          });
        } else {
          await client.sendToDestination(destination, { content });
        }
      } catch (error) {
        log.error("failed to deliver QQ Bot announcement", {
          event: "qq_bot_announcement_failed",
          shopId: options.shopId,
          botId: loaded.bot.id,
          destination,
          key: logKey,
          error,
        });
      }
    }

    await sendQqBotMediaImages(client, { isPrivate, openId: parsedDest.openId }, images, {
      onError: (error) => {
        log.error("failed to deliver QQ Bot announcement image", {
          event: "qq_bot_announcement_media_failed",
          shopId: options.shopId,
          botId: loaded.bot.id,
          destination,
          key: logKey,
          error,
        });
      },
    });
  }
}

async function botDeliveryContext(env: Env, shopId: string, loaded: LoadedQqOfficialBot) {
  const [observed, c2cUsers, view] = await Promise.all([
    readQqBotGroupsState(env.DB, shopId, loaded.bot.id),
    readQqBotC2cState(env.DB, shopId, loaded.bot.id),
    botConfigView(env.DB, shopId, loaded.bot).catch(() => null),
  ]);
  const rejectedGroupIds = new Set(
    observed.filter((g) => g.rejectProactive).map((g) => g.groupOpenId),
  );
  const rejectedPrivateIds = new Set(
    c2cUsers.filter((u) => u.rejectProactive).map((u) => u.userOpenId),
  );
  const adminGroupIds = new Set(
    resolveQqGroupPanelRouting(loaded.bot.config, observed.map((g) => g.groupOpenId)).adminGroupOpenIds,
  );
  const staffOpenIds = new Set(
    (view?.staff ?? [])
      .filter((s) => s.provider === QQ_BOT_PROVIDER)
      .map((s) => s.subject),
  );
  return { rejectedGroupIds, rejectedPrivateIds, adminGroupIds, staffOpenIds };
}

function filterQqDestinations(
  to: readonly string[],
  rejectedGroupIds: ReadonlySet<string>,
  rejectedPrivateIds: ReadonlySet<string>,
  skip?: string,
): string[] {
  return to.filter((dest) => {
    if (skip && dest === skip) return false;
    const parsed = parseQqDestination(dest);
    if (!parsed) return false;
    if (parsed.kind === "group" && rejectedGroupIds.has(parsed.openId)) return false;
    if (parsed.kind === "private" && rejectedPrivateIds.has(parsed.openId)) return false;
    return true;
  });
}

function hasCustomAnnouncementTemplate(
  templates: Readonly<Record<string, string>>,
  announcementKey: string,
): boolean {
  const value = templates[`announce.${announcementKey}.message`];
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Deliver a shop announcement directly to all enabled QQ Official Bots in the shop
 * via HTTPS OpenAPI, without invoking `ShopHub` Durable Object.
 */
export async function deliverQqOfficialAnnouncements(
  env: Env,
  shopId: string,
  announcement: Announcement,
  fetchImpl?: QqFetchFn,
): Promise<void> {
  if (!env.DB || !env.URL_ENCRYPTION_KEY) return;
  const bots = await listShopQqOfficialBots(env.DB, shopId, env.URL_ENCRYPTION_KEY);
  if (!bots.length) return;

  const [privacyActive, shopRow] = await Promise.all([
    isPrivacyActiveForAnnouncement(env.DB, shopId, announcement),
    readTenantShop(env.DB, shopId).catch(() => null),
  ]);
  const inShopHint =
    announcement.key === "session.started"
      ? true
      : announcement.key === "checkout.settled" || announcement.key === "session.stopped"
        ? false
        : undefined;

  for (const loaded of bots) {
    const sameBot = announcement.botId === loaded.bot.id;
    if (sameBot && !announcement.botChannel) continue;
    const skip = sameBot ? announcement.botChannel : undefined;

    const deliveries = resolveBotV2AnnouncementDeliveries(loaded.bot.config, {
      key: announcement.key,
      via: announcement.via ?? null,
    });
    if (!deliveries.length) continue;

    const { rejectedGroupIds, rejectedPrivateIds, adminGroupIds, staffOpenIds } = await botDeliveryContext(env, shopId, loaded);
    const client = new QqBotOpenApiClient({
      appId: loaded.qqOfficial.appId,
      clientSecret: loaded.clientSecret,
      sandbox: loaded.qqOfficial.sandbox,
      fetch: fetchImpl,
    });

    for (const { to, templates, buttons, ignorePrivacyMode } of deliveries) {
      const destinations = filterQqDestinations(to, rejectedGroupIds, rejectedPrivateIds, skip);
      if (!destinations.length) continue;

      const rawMessage = announcementMessage(announcement, templates);
      const masked = privacyActive && !ignorePrivacyMode && Boolean(announcement.player);
      const message = masked && announcement.player
        ? maskBotMessagePlayers(rawMessage, (player) => player.playerId === announcement.player!.playerId)
        : rawMessage;
      const staffPlayer: StaffPlayerRef | undefined = !masked && announcement.player
        ? {
            playerId: announcement.player.playerId,
            displayName: announcement.player.displayName || announcement.player.playerId,
            ...(inShopHint !== undefined ? { inShop: inShopHint } : {}),
          }
        : undefined;
      const hasCustomTemplate = hasCustomAnnouncementTemplate(templates, announcement.key);
      const buttonContext: Record<string, string> = {
        shop: shopRow?.name || loaded.bot.name,
        ...(announcement.resourceName ? { device: announcement.resourceName } : {}),
        ...(announcement.player && !masked
          ? { player: announcement.player.displayName || announcement.player.playerId, playerId: announcement.player.playerId }
          : {}),
        ...Object.fromEntries(
          Object.entries(announcement.values ?? {})
            .filter(([, v]) => v !== undefined && v !== null)
            .map(([k, v]) => [k, String(v)]),
        ),
      };

      await deliverMessageToDestinations({
        env,
        shopId,
        shopName: shopRow?.name || loaded.bot.name,
        shopCode: shopRow?.public_id,
        loaded,
        client,
        destinations,
        message,
        announcementKey: announcement.key,
        logKey: announcement.key,
        staffOpenIds,
        adminGroupIds,
        customMarkdown: hasCustomTemplate,
        ...(buttons ? { buttonConfig: buttons, buttonContext } : {}),
        ...(staffPlayer ? { staffPlayer } : {}),
      });
    }
  }
}

/** Deliver idle power-off reminder notices (`idle.reminder`) to enabled QQ Official Bots. */
export async function deliverQqOfficialIdleReminders(
  env: Env,
  shopId: string,
  notices: readonly IdleNotice[],
  fetchImpl?: QqFetchFn,
): Promise<void> {
  if (!notices.length || !env.DB || !env.URL_ENCRYPTION_KEY) return;
  const bots = await listShopQqOfficialBots(env.DB, shopId, env.URL_ENCRYPTION_KEY);
  if (!bots.length) return;
  const shopRow = await readTenantShop(env.DB, shopId).catch(() => null);

  for (const loaded of bots) {
    const deliveries = resolveBotV2AnnouncementDeliveries(loaded.bot.config, {
      key: "idle.reminder",
      via: "system",
    });
    if (!deliveries.length) continue;

    const { rejectedGroupIds, rejectedPrivateIds, adminGroupIds, staffOpenIds } = await botDeliveryContext(env, shopId, loaded);
    const client = new QqBotOpenApiClient({
      appId: loaded.qqOfficial.appId,
      clientSecret: loaded.clientSecret,
      sandbox: loaded.qqOfficial.sandbox,
      fetch: fetchImpl,
    });
    const shopName = shopRow?.name || loaded.bot.name;
    const shopCode = shopRow?.public_id;

    for (const notice of notices) {
      for (const { to, templates, buttons } of deliveries) {
        const destinations = filterQqDestinations(to, rejectedGroupIds, rejectedPrivateIds);
        if (!destinations.length) continue;
        const variantKey = `announce.idle.reminder.${notice.reason}`;
        const hasCustomTemplate = typeof templates[variantKey] === "string" && templates[variantKey]!.trim().length > 0;
        const buttonContext: Record<string, string> = {
          shop: shopName,
          devices: notice.devices.map((d) => d.name).join("、"),
          minutes: String(Math.max(1, Math.round((notice.at - Date.now()) / 60_000))),
        };
        await deliverMessageToDestinations({
          env,
          shopId,
          shopName,
          ...(shopCode ? { shopCode } : {}),
          loaded,
          client,
          destinations,
          message: idleReminderMessage(notice, templates),
          title: "⏰ 闲置关机提醒",
          logKey: "idle.reminder",
          staffOpenIds,
          adminGroupIds,
          customMarkdown: hasCustomTemplate,
          ...(buttons ? { buttonConfig: buttons, buttonContext } : {}),
        });
      }
    }
  }
}

/** Deliver platform maintenance notices (`platform.maintenance`) to enabled QQ Official Bots. */
export async function deliverQqOfficialMaintenance(
  env: Env,
  shopId: string,
  notice: MaintenanceNotice,
  fetchImpl?: QqFetchFn,
): Promise<void> {
  if (!env.DB || !env.URL_ENCRYPTION_KEY) return;
  const bots = await listShopQqOfficialBots(env.DB, shopId, env.URL_ENCRYPTION_KEY);
  if (!bots.length) return;
  const shopRow = await readTenantShop(env.DB, shopId).catch(() => null);

  for (const loaded of bots) {
    const deliveries = resolveBotV2AnnouncementDeliveries(loaded.bot.config, {
      key: "platform.maintenance",
      via: "system",
    });
    if (!deliveries.length) continue;

    const { rejectedGroupIds, rejectedPrivateIds, adminGroupIds, staffOpenIds } = await botDeliveryContext(env, shopId, loaded);
    const client = new QqBotOpenApiClient({
      appId: loaded.qqOfficial.appId,
      clientSecret: loaded.clientSecret,
      sandbox: loaded.qqOfficial.sandbox,
      fetch: fetchImpl,
    });
    const shopName = shopRow?.name || loaded.bot.name;
    const shopCode = shopRow?.public_id;

    for (const { to, templates, buttons } of deliveries) {
      const destinations = filterQqDestinations(to, rejectedGroupIds, rejectedPrivateIds);
      if (!destinations.length) continue;
      const variantKey = `announce.platform.maintenance.${notice.stage}`;
      const hasCustomTemplate = typeof templates[variantKey] === "string" && templates[variantKey]!.trim().length > 0;
      const buttonContext: Record<string, string> = {
        shop: shopName,
        ...(notice.stage === "ahead"
          ? { minutes: String(notice.minutes), expected: String(notice.expectedMinutes) }
          : {}),
      };
      await deliverMessageToDestinations({
        env,
        shopId,
        shopName,
        ...(shopCode ? { shopCode } : {}),
        loaded,
        client,
        destinations,
        message: maintenanceMessage(notice, templates),
        title: "🔧 系统维护通知",
        logKey: "platform.maintenance",
        staffOpenIds,
        adminGroupIds,
        customMarkdown: hasCustomTemplate,
        ...(buttons ? { buttonConfig: buttons, buttonContext } : {}),
      });
    }
  }
}
