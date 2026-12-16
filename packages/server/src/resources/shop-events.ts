/**
 * Shop events that bots can announce.
 *
 * The catalog of what can be announced lives in `@prism/core`
 * (`announcementCatalog`), keyed by the events themselves; which of them a bot
 * hears is stored in its `bot` capability's `announceGroups`.
 *
 * An announcement carries its key and what its words need (`values`); each
 * bot renders it with its own wording, because the platform writes no copy a
 * shop's template would only replace.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import {
  announcementEntry,
  announcementWhere,
  attemptReason,
  botMessage,
  parseIdentityNames,
  renderBotReplyTemplate,
  resolveIdentityName,
  resolvePlayerDefaultName,
  type BotMessage,
  type IdentityNames,
} from "@prism/core";
import type { Env } from "../bindings.js";
import { sendShopEvent, type HubCalls } from "../durable-objects/shop-hub-client.js";
import { readPlayerDisplayNameRule } from "./player-names.js";
import { deliverQqOfficialAnnouncements } from "./qq-bot/index.js";
import type { MaintenanceNotice } from "../deployment-gate.js";

export type EventPlayer = {
  playerId: string;
  displayName: string | null;
  /** `name`: derived default name for external plugins; `names`: flat scoped names map. */
  identities: Array<{ provider: string; subject: string; name?: string; names?: IdentityNames }>;
  privacyMode?: boolean;
};

/** Something that happened at the shop, carried to its bots to announce. */
export type Announcement = {
  /** Key in `announcementCatalog` (e.g. `power.on.sent`, `card.consumed`, `checkout.settled`). */
  key: string;
  resourceId: string;
  resourceName: string;
  player: EventPlayer | null;
  /** Where the action entered the platform: `page`, `merchant`, `bot`, `api`, `relay`, `ha`, `system`. */
  via?: string | null;
  botId?: string;
  botChannel?: string;
  botChannelName?: string;
  values?: Record<string, string | BotMessage>;
};

/** Who a fact without a known player is about: an unbound card, an unlinked scan-page user ("玩家"), or staff ("店员"). */
const NOBODY: Record<string, string> = { "card.consumed": "未绑定的卡" };

/** The player an event happened to, as a bot needs to name them. */
export async function eventPlayer(db: D1DatabaseLike, shopId: string, playerId: string | null | undefined): Promise<EventPlayer | null> {
  if (!playerId) return null;
  const [player, identities, rule] = await Promise.all([
    db.prepare("SELECT privacy_mode FROM players WHERE shop_id = ? AND id = ?").bind(shopId, playerId).first<{ privacy_mode: number }>(),
    db.prepare("SELECT provider, subject, names_json FROM player_identities WHERE shop_id = ? AND player_id = ? AND provider NOT IN ('web-account', 'aime')")
      .bind(shopId, playerId).all<{ provider: string; subject: string; names_json: string | null }>(),
    readPlayerDisplayNameRule(db, shopId),
  ]);
  const mappedIdentities = identities.results.map((row) => {
    const names = parseIdentityNames(row.names_json);
    const defaultName = resolveIdentityName(names, { preferScope: false });
    return {
      provider: row.provider,
      subject: row.subject,
      ...(defaultName ? { name: defaultName } : {}),
      ...(Object.keys(names).length ? { names } : {}),
    };
  });
  return {
    playerId,
    displayName: resolvePlayerDefaultName({ playerId, identities: mappedIdentities }, rule),
    identities: mappedIdentities,
    privacyMode: Boolean(player?.privacy_mode),
  };
}

/**
 * Whether player privacy masking applies to an announcement in this shop.
 * Shared by both `ShopHub` (WebSocket bots) and stateless QQ Official Bot delivery.
 */
export async function isPrivacyActiveForAnnouncement(
  db: D1DatabaseLike,
  shopId: string,
  announcement: Announcement,
): Promise<boolean> {
  const playerId = announcement.player?.playerId;
  if (!shopId || !playerId) return false;
  const setting = await db
    .prepare("SELECT json_extract(value_json, '$.enabled') AS enabled FROM app_settings WHERE shop_id = ? AND key = 'player.privacy'")
    .bind(shopId)
    .first<{ enabled: number | boolean | null }>();
  if (!setting || (setting.enabled !== 1 && setting.enabled !== true)) return false;
  if (announcement.player?.privacyMode !== undefined) return !!announcement.player.privacyMode;
  const row = await db
    .prepare("SELECT privacy_mode FROM players WHERE shop_id = ? AND id = ?")
    .bind(shopId, playerId)
    .first<{ privacy_mode: number }>();
  return Boolean(row?.privacy_mode);
}

export { attemptReason };

/**
 * An announcement in a bot's words: the shop's own for its key when it wrote
 * one, otherwise the catalog's default. Unknown placeholders in a shop template
 * fall back to the default, never to an empty message.
 */
export function announcementMessage(announcement: Announcement, templates?: Record<string, string>): BotMessage {
  const entry = announcementEntry(announcement.key);
  const template = `announce.${announcement.key}.message`;
  const values = {
    player: announcement.player ?? NOBODY[announcement.key] ?? (announcement.via === "page" ? "玩家" : "店员"),
    device: announcement.resourceName || announcement.resourceId,
    where: announcementWhere(announcement.via, announcement.botChannelName),
    ...announcement.values,
  };
  const fallback = renderBotReplyTemplate(template, { [template]: entry?.text ?? announcement.key }, botMessage(entry?.text ?? announcement.key), values);
  return renderBotReplyTemplate(template, templates, fallback, values);
}

/** The frame a bot's hub is handed: the announcement and when it happened. */
export function announcementFrame(announcement: Announcement, at = new Date()): Record<string, unknown> {
  return { ...announcement, at: at.toISOString() };
}

/** What a bot says ahead of an idle power-off, `at` the power-off time. */
export type IdleNotice = { reason: "shop_empty" | "device_idle"; at: number; devices: Array<{ name: string }> };

export function idleReminderText(notice: IdleNotice, now = Date.now()): string {
  const minutes = Math.max(1, Math.round((notice.at - now) / 60_000));
  if (notice.reason === "shop_empty") return `店里没人，${minutes} 分钟后全部关机`;
  const names = notice.devices.map((device) => device.name).join("、");
  return `${names} 闲置中，${minutes} 分钟后关机。已入场的玩家发送 keep 设备名 可以延迟`;
}

/** Idle warnings use the same per-bot templates as the shop's other news. */
export function idleReminderMessage(notice: IdleNotice, templates?: Record<string, string>, now = Date.now()): BotMessage {
  return renderBotReplyTemplate(`announce.idle.reminder.${notice.reason}`, templates, botMessage(idleReminderText(notice, now)), {
    devices: notice.devices.map((device) => device.name).join("、"),
    minutes: String(Math.max(1, Math.round((notice.at - now) / 60_000))),
  });
}

/** What a bot says around a deployment, in the shop's own words when it has any. */
export function maintenanceMessage(notice: MaintenanceNotice, templates?: Record<string, string>): BotMessage {
  if (notice.stage === "done") {
    return renderBotReplyTemplate("announce.platform.maintenance.done", templates, botMessage("✅ 后端维护完成，服务已恢复"));
  }
  const minutes = String(notice.minutes);
  const expected = String(notice.expectedMinutes);
  // A deployment without lead time still says so, as starting now rather than "in 0 minutes".
  const when = notice.minutes > 0 ? `${minutes} 分钟后开始` : "即将开始";
  return renderBotReplyTemplate("announce.platform.maintenance.ahead", templates,
    botMessage(`🛠 ${when}后端维护，预计 ${expected} 分钟内完成，期间暂停服务`), { minutes, expected });
}

/** Tell the shop's bots. Best effort: an event that cannot be sent is logged and dropped. */
export async function announce(env: Env, shopId: string, announcement: Announcement, hub?: HubCalls, at?: Date): Promise<void> {
  await Promise.all([
    sendShopEvent(env, shopId, announcementFrame(announcement, at), hub),
    deliverQqOfficialAnnouncements(env, shopId, announcement),
  ]);
}
