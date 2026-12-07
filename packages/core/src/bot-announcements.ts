/**
 * Bot announcement delivery & group routing rules.
 *
 * Event definitions, templates, parameter extractors, and log descriptors live
 * in `shop-events.ts`; state-changing effect primitives live in `shop-event-effects.ts`.
 */
import type { BotSceneButtonConfig } from "./bot-adapter-capabilities.js";

/** How where something came from reads before its verb: 小明 在扫码页开启了 舞萌. */
export function announcementWhere(
  via: string | null | undefined,
  botChannelName?: string | null,
): string {
  switch (via) {
    case "page": return "在扫码页";
    case "merchant": return "在后台";
    case "bot": {
      const label = botChannelName?.trim();
      if (!label) return "通过 Bot ";
      if (label === "私聊") return "通过 Bot 私聊";
      return `在群「${label}」通过 Bot `;
    }
    case "api": return "通过接口";
    default: return "";
  }
}

/**
 * Where what an announcement tells came into the platform, as a shop names it.
 * The same channels a device event records (`DeviceEventChannel`).
 */
export const shopAnnouncementSources = [
  { channel: "page", label: "扫码页" },
  { channel: "merchant", label: "后台" },
  { channel: "bot", label: "Bot" },
  { channel: "api", label: "接口" },
  { channel: "relay", label: "机台" },
  { channel: "ha", label: "Home Assistant" },
  { channel: "system", label: "自动" },
] as const;

export type ShopAnnouncementSource = (typeof shopAnnouncementSources)[number]["channel"];

const sources = new Set<string>(shopAnnouncementSources.map((entry) => entry.channel));

export function isShopAnnouncementSource(value: string): value is ShopAnnouncementSource {
  return sources.has(value);
}

export type AnnouncementSchedule = {
  id: string;
  enabled: boolean;
  time: string;
  additionalTimes?: string[];
  text: string;
  date?: string;
  weekdays?: number[];
};

export type AnnouncementGroup = {
  schedules?: AnnouncementSchedule[];
  id: string;
  name: string;
  to: readonly string[];
  events: Readonly<Record<string, { on: boolean; sources: readonly string[] }>>;
  templates: Readonly<Record<string, string>>;
  /** Optional per-event custom button configs keyed by announcement event key (e.g. `checkout.settled`). */
  buttons?: Readonly<Record<string, BotSceneButtonConfig>>;
  /** When true, announcements to this group do not hide players with privacy mode enabled. */
  ignorePrivacyMode?: boolean;
};

/** Whether a group says an announcement from where it came. */
export function groupHears(group: AnnouncementGroup, event: { key: string; via?: string | null }): boolean {
  const setting = group.events[event.key];
  if (!setting?.on) return false;
  return !setting.sources.length || (!!event.via && setting.sources.includes(event.via));
}

/**
 * How a bot says an announcement: once per group that hears it, in that
 * group's words, at that group's destinations. A destination two groups name
 * hears it once, in the words of the group listed first. Empty when no group
 * hears it.
 */
export function announcementDeliveries(
  groups: readonly AnnouncementGroup[],
  event: { key: string; via?: string | null },
): Array<{
  to: string[];
  templates: Readonly<Record<string, string>>;
  buttons?: BotSceneButtonConfig;
  ignorePrivacyMode: boolean;
}> {
  const said = new Set<string>();
  const deliveries: Array<{
    to: string[];
    templates: Readonly<Record<string, string>>;
    buttons?: BotSceneButtonConfig;
    ignorePrivacyMode: boolean;
  }> = [];
  for (const group of groups) {
    if (!groupHears(group, event)) continue;
    const to = group.to.filter((one) => !said.has(one));
    for (const one of to) said.add(one);
    if (to.length) {
      deliveries.push({
        to: [...new Set(to)],
        templates: group.templates,
        ...(group.buttons?.[event.key] ? { buttons: group.buttons[event.key] } : {}),
        ignorePrivacyMode: !!group.ignorePrivacyMode,
      });
    }
  }
  return deliveries;
}
