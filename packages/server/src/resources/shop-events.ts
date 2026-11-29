/**
 * Telling a shop's bots what happened. What may be said, and the words it is
 * said in unless a shop wrote its own, are the catalog in `@prism/core`
 * (`announcementCatalog`), keyed by the events themselves; which of them a bot
 * says, and where, are its rules.
 *
 * An announcement carries its key and what its words need (`values`); each
 * bot renders it in its own words, so the platform never writes text that a
 * shop's template would only replace.
 */
import type { D1DatabaseLike } from "@prism/adapter-d1";
import { announcementEntry, announcementWhere, attemptReason, botMessage, renderBotReplyTemplate, type BotMessage } from "@prism/core";
import type { Env } from "../bindings.js";
import { sendShopEvent, type HubCalls } from "../durable-objects/shop-hub-client.js";
import type { MaintenanceNotice } from "../deployment-gate.js";

export type EventPlayer = {
  playerId: string;
  displayName: string | null;
  /** `name`: what that platform calls them, for a bot there to say. */
  identities: Array<{ provider: string; subject: string; name?: string }>;
  privacyMode?: boolean;
};

/**
 * One thing a bot may say. `key` is its entry in the catalog; `values` fills
 * the words' `{…}` beyond the player, the device and where it came from.
 * `botId`: the bot whose command this was, which has answered it already.
 * `botChannel`: the destination where `botId` answered that command, so it is
 * not announced again in that chat while other destinations still hear it.
 */
export type Announcement = {
  key: string;
  resourceId: string;
  resourceName: string;
  player: EventPlayer | null;
  /** Where what it tells came into the platform (`DeviceEventChannel`); a bot's rules may ask. */
  via?: string | null;
  botId?: string;
  botChannel?: string;
  values?: Record<string, string | BotMessage>;
};

/** Who a player is, as a bot names them: display name and platform identities. */
export async function eventPlayer(db: D1DatabaseLike, shopId: string, playerId: string | null): Promise<EventPlayer | null> {
  if (!playerId) return null;
  const [player, identities] = await Promise.all([
    db.prepare("SELECT display_name, privacy_mode FROM players WHERE shop_id = ? AND id = ?").bind(shopId, playerId)
      .first<{ display_name: string | null; privacy_mode: number }>(),
    db.prepare("SELECT provider, subject, display_name FROM player_identities WHERE shop_id = ? AND player_id = ? AND provider NOT IN ('web-account', 'aime')")
      .bind(shopId, playerId).all<{ provider: string; subject: string; display_name: string | null }>(),
  ]);
  return {
    playerId,
    displayName: player?.display_name ?? null,
    identities: identities.results.map((row) => ({ provider: row.provider, subject: row.subject, ...(row.display_name ? { name: row.display_name } : {}) })),
    privacyMode: Boolean(player?.privacy_mode),
  };
}

export { attemptReason };

/** Who a fact without a known player is about: a card nobody here owns. Anything else was staff. */
const NOBODY: Record<string, string> = { "card.consumed": "未绑定的卡" };

/**
 * An announcement in a bot's words: the shop's own for its key when it wrote
 * some, otherwise the catalog's. The player is a segment the bot names as its
 * chat knows them.
 */
export function announcementMessage(announcement: Announcement, templates?: Record<string, string>): BotMessage {
  const entry = announcementEntry(announcement.key);
  const template = `announce.${announcement.key}.message`;
  const values = {
    player: announcement.player ?? NOBODY[announcement.key] ?? "店员",
    device: announcement.resourceName || announcement.resourceId,
    where: announcementWhere(announcement.via),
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
export function idleReminderText(
  notice: { reason: "shop_empty" | "device_idle"; at: number; devices: Array<{ name: string }> },
  now = Date.now(),
): string {
  const minutes = Math.max(1, Math.round((notice.at - now) / 60_000));
  if (notice.reason === "shop_empty") return `店里没人，${minutes} 分钟后全部关机`;
  const names = notice.devices.map((device) => device.name).join("、");
  return `${names} 闲置中，${minutes} 分钟后关机。已入场的玩家发送 keep 设备名 可以延迟`;
}

/** Idle warnings use the same per-bot templates as the shop's other news. */
export function idleReminderMessage(notice: Parameters<typeof idleReminderText>[0], templates?: Record<string, string>, now = Date.now()): BotMessage {
  return renderBotReplyTemplate(`announce.idle.reminder.${notice.reason}`, templates, botMessage(idleReminderText(notice, now)), {
    devices: notice.devices.map(device => device.name).join("、"),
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
  await sendShopEvent(env, shopId, announcementFrame(announcement, at), hub);
}
