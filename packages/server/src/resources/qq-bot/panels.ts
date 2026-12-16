/**
 * QQ Official Bot `/v2/panels` 6-tier command panel builder & synchronizer.
 */
import {
  BOT_COMMAND_CATALOG,
  botCommandDisplayLabel,
  listBotV2QqGroupOpenIds,
  resolveBotV2ChatPolicy,
  type BotCommandAccess,
  type BotCommandAliasMap,
  type BotCommandCatalogEntry,
  type BotCommandId,
  type BotConfigV2,
  type BotReplyGroupRole,
} from "@prism/core";
import type { Env } from "../../bindings.js";
import { logger } from "../../log.js";
import { botConfigView } from "../bot.js";
import { listShopBotChats } from "../bot-chats.js";
import {
  QQ_BOT_PROVIDER,
  QqBotOpenApiClient,
  type QqFetchFn,
  type QqPanelConfig,
  type QqPanelItem,
  type QqPanelRecord,
  type QqPanelScope,
} from "./client.js";
import { isHttpsUrl, merchantPlayersListDeepLink, shopPlayerWebDeepLink } from "./render.js";
import {
  listShopQqOfficialBots,
  readQqBotGroupsState,
  type LoadedQqOfficialBot,
} from "./store.js";

const log = logger("qq-bot");

export type QqPanelTier =
  | "group_player"
  | "group_admin"
  | "group_disabled"
  | "c2c_unbound"
  | "c2c_player"
  | "c2c_staff";

export type QqPanelSyncEntry = {
  scope: QqPanelScope;
  targetType: "all" | "specific";
  tier: QqPanelTier;
  panelId: string;
  action: "created" | "updated" | "deleted";
  targetCount?: number;
};

export const PRISM_QQ_PANEL_REMARK = "PRiSM 指令面板";
export const PRISM_QQ_CUSTOM_GROUP_PANEL_PREFIX = "PRiSM 自定义面板:";

export type QqCustomGroupPanelSpec = {
  key: string;
  role: "player" | "admin";
  playerCommands: "all" | "readonly";
  disabledCommands: readonly BotCommandId[];
  commandAccess?: Readonly<Record<BotCommandId, BotCommandAccess>>;
  groupOpenIds: readonly string[];
};

function customPanelSignatureKey(
  role: "player" | "admin",
  playerCommands: "all" | "readonly",
  disabledCommands: readonly string[],
  commandAccess?: Readonly<Record<BotCommandId, BotCommandAccess>>,
): string {
  const input = commandAccess
    ? `${role}:${BOT_COMMAND_CATALOG.map((e) => `${e.id}:${commandAccess[e.id] ?? "all"}`).join(",")}`
    : `${role}:${playerCommands}:${[...new Set(disabledCommands)].sort().join(",")}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `pr-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export const PRISM_QQ_PANEL_REMARKS: Record<QqPanelTier, string> = {
  group_player: "PRiSM 群聊指令（玩家）",
  group_admin: "PRiSM 群聊指令（含管理）",
  group_disabled: "PRiSM 群聊停用面板",
  c2c_unbound: "PRiSM 私聊指令（未绑定）",
  c2c_player: "PRiSM 私聊指令（玩家）",
  c2c_staff: "PRiSM 私聊指令（店员）",
};

const C2C_UNBOUND_PANEL_COMMAND_IDS = new Set(["list", "show", "table.list"]);
const C2C_PLAYER_QUERY_PANEL_COMMAND_IDS = new Set([
  "billing",
  "wallet",
  "items",
  "history",
  "list",
  "show",
  "table.list",
  "shop.stock",
]);
const ADMIN_PANEL_PRIORITY_ORDER: readonly string[] = [
  "add",
  "addx",
  "del",
  "overwrite",
  "events",
  "shop.restock",
  "shop.stock",
  "login",
  "logout",
  "billing",
  "wallet",
  "list",
  "show",
  "on",
  "off",
  "keep",
  "coin",
  "scan",
  "lock",
  "items",
  "history",
  "table.list",
  "bind",
  "table.join",
  "table.leave",
  "redeem",
];

const QQ_PANEL_TARGET_BATCH_SIZE = 20;
const QQ_PANEL_MAX_TARGETS = 1000;

/** Display width matching QQ `/v2/panels` limit (CJK / non-ASCII = 2 units, ASCII = 1 unit). */
function qqPanelDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  }
  return width;
}

function truncateQqPanelText(text: string, maxUnits: number): string {
  let width = 0;
  let out = "";
  for (const ch of text) {
    const w = ch.charCodeAt(0) > 0x7f ? 2 : 1;
    if (width + w > maxUnits) break;
    width += w;
    out += ch;
  }
  return out;
}

/**
 * Build the QQ `/` command panel description (<= 30 display units, ~15 Chinese chars)
 * by combining `shortDesc` and `args.zh`, falling back to `shortDesc` if combined exceeds 30 units.
 */
export function botCommandPanelDesc(entry: BotCommandCatalogEntry): string {
  const combined = entry.args?.zh ? `${entry.shortDesc} ${entry.args.zh}` : entry.shortDesc;
  if (qqPanelDisplayWidth(combined) <= 30) return combined;
  return truncateQqPanelText(entry.shortDesc, 30);
}

/**
 * Build PRiSM command panel items (<= 20 items) for a target audience.
 * Never sets `only_admin` on QQ panel items; authorization is enforced by PRiSM backend.
 */
export type QqGroupPanelRouting = {
  defaultRole: BotReplyGroupRole;
  roleForGroup: (groupOpenId: string) => BotReplyGroupRole;
  playerGroupOpenIds: string[];
  adminGroupOpenIds: string[];
  disabledGroupOpenIds: string[];
};

/**
 * Derive QQ Official Bot group panel tiers from `BotConfigV2.access`.
 */
export function resolveQqGroupPanelRouting(
  config: BotConfigV2,
  allQqGroupOpenIds: readonly string[],
): QqGroupPanelRouting {
  const defaultRole: BotReplyGroupRole = config.access.defaultRole;

  const roleForGroup = (groupOpenId: string): BotReplyGroupRole =>
    resolveBotV2ChatPolicy(config, `${QQ_BOT_PROVIDER}:${groupOpenId.trim()}`, QQ_BOT_PROVIDER).role;

  const allIds = uniqueOpenIds([...allQqGroupOpenIds, ...listBotV2QqGroupOpenIds(config)]);
  const playerGroupOpenIds: string[] = [];
  const adminGroupOpenIds: string[] = [];
  const disabledGroupOpenIds: string[] = [];

  for (const openId of allIds) {
    const role = roleForGroup(openId);
    if (role === "admin") adminGroupOpenIds.push(openId);
    else if (role === "disabled") disabledGroupOpenIds.push(openId);
    else playerGroupOpenIds.push(openId);
  }

  return {
    defaultRole,
    roleForGroup,
    playerGroupOpenIds,
    adminGroupOpenIds,
    disabledGroupOpenIds,
  };
}

export function buildPrismQqPanelItems(
  options: {
    audience?: "unbound" | "c2c_player" | "player" | "admin" | "disabled";
    includeBind?: boolean;
    playerCommands?: "all" | "readonly";
    disabledCommands?: ReadonlySet<BotCommandId>;
    powerOffStaffOnly?: boolean;
    commandAccess?: Readonly<Record<BotCommandId, BotCommandAccess>>;
    commandAliases?: BotCommandAliasMap | null;
    linkItem?: { name: string; desc: string; url: string } | null;
  } = {},
): QqPanelItem[] {
  const audience = options.audience ?? "player";
  const includeBind = options.includeBind ?? true;
  const readonly = options.playerCommands === "readonly";
  const disabledSet = options.disabledCommands;
  const offStaffOnly = readonly || !!options.powerOffStaffOnly;
  const accessMap = options.commandAccess;
  const hasLink = !!options.linkItem && isHttpsUrl(options.linkItem.url);
  if (audience === "disabled" && hasLink && options.linkItem) {
    return [
      {
        type: "link",
        name: options.linkItem.name.slice(0, 14),
        desc: options.linkItem.desc.slice(0, 30),
        link: options.linkItem.url.trim(),
      },
    ];
  }
  const maxCmdItems = hasLink ? 19 : 20;

  let entries = [...BOT_COMMAND_CATALOG];
  if (audience === "disabled") {
    entries = entries.filter((entry) => entry.id === "list");
  } else if (audience === "unbound") {
    entries = entries.filter((entry) => {
      if (!C2C_UNBOUND_PANEL_COMMAND_IDS.has(entry.id)) return false;
      if (accessMap) return accessMap[entry.id] === "all";
      return !disabledSet?.has(entry.id);
    });
  } else if (audience === "c2c_player") {
    entries = entries.filter((entry) => {
      if (!C2C_PLAYER_QUERY_PANEL_COMMAND_IDS.has(entry.id)) return false;
      if (accessMap) return accessMap[entry.id] === "all";
      return !disabledSet?.has(entry.id);
    });
  } else if (audience === "player") {
    entries = entries.filter((entry) => {
      if (!entry.playerMenu) return false;
      if (!includeBind && entry.id === "bind") return false;
      if (accessMap) return accessMap[entry.id] === "all";
      if (disabledSet?.has(entry.id)) return false;
      if (readonly && entry.requiresEffect) return false;
      if (offStaffOnly && entry.powerOff) return false;
      return true;
    });
  } else {
    const byId = new Map(entries.map((entry) => [entry.id as string, entry]));
    entries = ADMIN_PANEL_PRIORITY_ORDER
      .filter((id) => {
        if (!includeBind && id === "bind") return false;
        const cmdId = id as BotCommandId;
        if (accessMap) return accessMap[cmdId] !== "disabled";
        return !disabledSet?.has(cmdId);
      })
      .map((id) => byId.get(id))
      .filter((entry): entry is (typeof BOT_COMMAND_CATALOG)[number] => !!entry);
  }

  const items: QqPanelItem[] = entries.slice(0, maxCmdItems).map((entry) => {
    const label = botCommandDisplayLabel(entry.id, options.commandAliases).slice(0, 12);
    return {
      type: "command" as const,
      name: `/${label}`,
      desc: botCommandPanelDesc(entry),
    };
  });

  if (hasLink && options.linkItem) {
    items.push({
      type: "link",
      name: options.linkItem.name.slice(0, 14),
      desc: options.linkItem.desc.slice(0, 30),
      link: options.linkItem.url.trim(),
    });
  }
  return items;
}

function uniqueOpenIds(ids?: readonly string[]): string[] {
  if (!ids?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= QQ_PANEL_MAX_TARGETS) break;
  }
  return out;
}

function chunkList<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

type DesiredSpecificPanelSpec = {
  tier: QqPanelTier;
  remark: string;
  items: QqPanelItem[];
  targetIds: readonly string[];
};

/**
 * Sync all `specific` panels in a scope in two strict phases:
 * 1) Delete obsolete/empty specific panels and run all `op: "del"` target removals.
 * 2) Run panel updates, `op: "add"` target additions, and new panel creations.
 * This prevents QQ OpenAPI conflicts when a target moves from one tier panel to another.
 */
async function syncSpecificQqPanelGroup(
  client: QqBotOpenApiClient,
  existingPanels: readonly QqPanelRecord[],
  scope: "c2c" | "group",
  specs: readonly DesiredSpecificPanelSpec[],
  options: { deleteCustomOrphans?: boolean } = {},
): Promise<QqPanelSyncEntry[]> {
  const targetField = scope === "c2c" ? "user_openids" : "group_openids";
  const results: QqPanelSyncEntry[] = [];
  const desiredRemarkSet = new Set(specs.map((spec) => spec.remark));

  if (options.deleteCustomOrphans) {
    for (const record of existingPanels) {
      if (record.target_type !== "specific" || !record.panel_id) continue;
      const remark = record.panel?.remark;
      if (!remark?.startsWith(PRISM_QQ_CUSTOM_GROUP_PANEL_PREFIX)) continue;
      if (desiredRemarkSet.has(remark)) continue;
      await client.deleteCommandPanel(record.panel_id);
      results.push({
        scope,
        targetType: "specific",
        tier: "group_player",
        panelId: record.panel_id,
        action: "deleted",
        targetCount: 0,
      });
    }
  }

  const pendingUpdates: Array<{
    spec: DesiredSpecificPanelSpec;
    panel: QqPanelConfig;
    desiredCount: number;
    existingPanelId?: string;
    toAdd: string[];
  }> = [];

  for (const spec of specs) {
    const desired = uniqueOpenIds(spec.targetIds);
    const existing = existingPanels.find(
      (record) => record.target_type === "specific" && record.panel?.remark === spec.remark,
    );
    if (desired.length === 0) {
      if (existing?.panel_id) {
        await client.deleteCommandPanel(existing.panel_id);
        results.push({
          scope,
          targetType: "specific",
          tier: spec.tier,
          panelId: existing.panel_id,
          action: "deleted",
          targetCount: 0,
        });
      }
      continue;
    }

    const panel: QqPanelConfig = { items: spec.items, remark: spec.remark };
    if (existing?.panel_id) {
      const detail = await client.getCommandPanel(existing.panel_id);
      const current = uniqueOpenIds(scope === "c2c" ? detail.user_openids : detail.group_openids);
      const currentSet = new Set(current);
      const desiredSet = new Set(desired);
      const toDel = current.filter((id) => !desiredSet.has(id));
      const toAdd = desired.filter((id) => !currentSet.has(id));
      for (const batch of chunkList(toDel, QQ_PANEL_TARGET_BATCH_SIZE)) {
        await client.updateCommandPanelTargets(existing.panel_id, { op: "del", [targetField]: batch });
      }
      pendingUpdates.push({
        spec,
        panel,
        desiredCount: desired.length,
        existingPanelId: existing.panel_id,
        toAdd,
      });
    } else {
      pendingUpdates.push({
        spec,
        panel,
        desiredCount: desired.length,
        toAdd: desired,
      });
    }
  }

  for (const entry of pendingUpdates) {
    if (entry.existingPanelId) {
      await client.updateCommandPanel(entry.existingPanelId, entry.panel);
      for (const batch of chunkList(entry.toAdd, QQ_PANEL_TARGET_BATCH_SIZE)) {
        await client.updateCommandPanelTargets(entry.existingPanelId, { op: "add", [targetField]: batch });
      }
      results.push({
        scope,
        targetType: "specific",
        tier: entry.spec.tier,
        panelId: entry.existingPanelId,
        action: "updated",
        targetCount: entry.desiredCount,
      });
    } else {
      const firstBatch = entry.toAdd.slice(0, QQ_PANEL_TARGET_BATCH_SIZE);
      const created = await client.createCommandPanel({
        scope,
        target_type: "specific",
        [targetField]: firstBatch,
        panel: entry.panel,
      });
      for (const batch of chunkList(entry.toAdd.slice(QQ_PANEL_TARGET_BATCH_SIZE), QQ_PANEL_TARGET_BATCH_SIZE)) {
        await client.updateCommandPanelTargets(created.panel_id, { op: "add", [targetField]: batch });
      }
      results.push({
        scope,
        targetType: "specific",
        tier: entry.spec.tier,
        panelId: created.panel_id,
        action: "created",
        targetCount: entry.desiredCount,
      });
    }
  }

  return results;
}

/**
 * Sync PRiSM commands to QQ Official Bot command panels (`/v2/panels`) with 6-tier granularity.
 */
export async function syncQqBotCommandPanels(
  client: QqBotOpenApiClient,
  options: {
    playerCommands?: "all" | "readonly";
    staffCommands?: boolean;
    powerOffStaffOnly?: boolean;
    commandAliases?: BotCommandAliasMap | null;
    scopes?: readonly QqPanelScope[];
    defaultGroupRole?: BotReplyGroupRole;
    defaultGroupPlayerCommands?: "all" | "readonly";
    defaultGroupDisabledCommands?: ReadonlySet<BotCommandId>;
    defaultGroupCommandAccess?: Readonly<Record<BotCommandId, BotCommandAccess>>;
    playerGroupOpenIds?: readonly string[];
    adminGroupOpenIds?: readonly string[];
    disabledGroupOpenIds?: readonly string[];
    customGroupPanels?: readonly QqCustomGroupPanelSpec[];
    c2cPlayerOpenIds?: readonly string[];
    c2cStaffOpenIds?: readonly string[];
    shopWebUrl?: string | null;
    merchantWebUrl?: string | null;
  } = {},
): Promise<QqPanelSyncEntry[]> {
  const scopes = options.scopes ?? (["c2c", "group"] as const);
  const staffEnabled = options.staffCommands !== false;
  const shopLink = isHttpsUrl(options.shopWebUrl)
    ? { name: "打开店铺网页", desc: "在网页自助入场、控机与查账", url: options.shopWebUrl.trim() }
    : null;
  const merchantLink = isHttpsUrl(options.merchantWebUrl)
    ? { name: "打开商家后台", desc: "前往 PRiSM 网页管理玩家与账单", url: options.merchantWebUrl.trim() }
    : null;
  const results: QqPanelSyncEntry[] = [];

  for (const scope of scopes) {
    const existing = await client.listCommandPanels(scope);

    if (scope === "group") {
      const requestedDefaultRole: BotReplyGroupRole = options.defaultGroupRole ?? "player";
      const effectiveDefaultRole: BotReplyGroupRole =
        requestedDefaultRole === "admin" && !staffEnabled ? "player" : requestedDefaultRole;

      const defaultAudience =
        effectiveDefaultRole === "admin"
          ? "admin"
          : effectiveDefaultRole === "disabled"
            ? "disabled"
            : "player";
      const defaultTier: QqPanelTier =
        effectiveDefaultRole === "admin"
          ? "group_admin"
          : effectiveDefaultRole === "disabled"
            ? "group_disabled"
            : "group_player";
      const defaultPanel: QqPanelConfig = {
        items: buildPrismQqPanelItems({
          audience: defaultAudience,
          includeBind: true,
          playerCommands: options.defaultGroupPlayerCommands ?? options.playerCommands,
          disabledCommands: options.defaultGroupDisabledCommands,
          powerOffStaffOnly: options.powerOffStaffOnly,
          commandAccess: options.defaultGroupCommandAccess,
          commandAliases: options.commandAliases,
          linkItem: effectiveDefaultRole === "admin" ? merchantLink : shopLink,
        }),
        remark: PRISM_QQ_PANEL_REMARKS[defaultTier],
      };
      const globalTarget =
        existing.find(
          (record) =>
            record.target_type === "all" &&
            (record.panel?.remark === PRISM_QQ_PANEL_REMARKS.group_player ||
              record.panel?.remark === PRISM_QQ_PANEL_REMARKS.group_admin ||
              record.panel?.remark === PRISM_QQ_PANEL_REMARKS.group_disabled ||
              record.panel?.remark === "PRiSM 群聊指令（待初始化）" ||
              record.panel?.remark === PRISM_QQ_PANEL_REMARK),
        ) ?? existing.find((record) => record.target_type === "all");

      if (globalTarget?.panel_id) {
        await client.updateCommandPanel(globalTarget.panel_id, defaultPanel);
        results.push({
          scope: "group",
          targetType: "all",
          tier: defaultTier,
          panelId: globalTarget.panel_id,
          action: "updated",
        });
      } else {
        const created = await client.createCommandPanel({ scope: "group", target_type: "all", panel: defaultPanel });
        results.push({
          scope: "group",
          targetType: "all",
          tier: defaultTier,
          panelId: created.panel_id,
          action: "created",
        });
      }

      const disabledGroupIds = uniqueOpenIds(options.disabledGroupOpenIds);
      const disabledGroupSet = new Set(disabledGroupIds);
      const customGroupSet = new Set<string>();
      const customPanelSpecs: Array<{
        remark: string;
        role: "player" | "admin";
        playerCommands: "all" | "readonly";
        disabledCommands: BotCommandId[];
        commandAccess?: Readonly<Record<BotCommandId, BotCommandAccess>>;
        groupOpenIds: string[];
      }> = [];
      for (const spec of options.customGroupPanels ?? []) {
        const filteredIds = uniqueOpenIds(spec.groupOpenIds).filter(
          (id) => !disabledGroupSet.has(id) && !customGroupSet.has(id),
        );
        if (!filteredIds.length) continue;
        for (const id of filteredIds) customGroupSet.add(id);
        const effRole: "player" | "admin" = spec.role === "admin" && !staffEnabled ? "player" : spec.role;
        customPanelSpecs.push({
          remark: `${PRISM_QQ_CUSTOM_GROUP_PANEL_PREFIX}${spec.key}`,
          role: effRole,
          playerCommands: spec.playerCommands,
          disabledCommands: [...new Set(spec.disabledCommands)],
          ...(spec.commandAccess ? { commandAccess: spec.commandAccess } : {}),
          groupOpenIds: filteredIds,
        });
      }
      const adminGroupIds = staffEnabled
        ? uniqueOpenIds(options.adminGroupOpenIds).filter(
            (id) => !disabledGroupSet.has(id) && !customGroupSet.has(id),
          )
        : [];
      const adminGroupSet = new Set(adminGroupIds);
      const rawPlayerGroupIds = staffEnabled
        ? (options.playerGroupOpenIds ?? [])
        : [...(options.playerGroupOpenIds ?? []), ...(options.adminGroupOpenIds ?? [])];
      const playerGroupIds = uniqueOpenIds(rawPlayerGroupIds).filter(
        (id) => !adminGroupSet.has(id) && !disabledGroupSet.has(id) && !customGroupSet.has(id),
      );

      const groupSpecificSpecs: DesiredSpecificPanelSpec[] = [
        {
          tier: "group_player",
          remark: PRISM_QQ_PANEL_REMARKS.group_player,
          items: buildPrismQqPanelItems({
            audience: "player",
            includeBind: true,
            playerCommands: options.playerCommands,
            disabledCommands: options.defaultGroupDisabledCommands,
            powerOffStaffOnly: options.powerOffStaffOnly,
            commandAccess: options.defaultGroupCommandAccess,
            commandAliases: options.commandAliases,
            linkItem: shopLink,
          }),
          targetIds: effectiveDefaultRole === "player" ? [] : playerGroupIds,
        },
        {
          tier: "group_admin",
          remark: PRISM_QQ_PANEL_REMARKS.group_admin,
          items: buildPrismQqPanelItems({
            audience: "admin",
            includeBind: true,
            playerCommands: options.playerCommands,
            disabledCommands: options.defaultGroupDisabledCommands,
            powerOffStaffOnly: options.powerOffStaffOnly,
            commandAccess: options.defaultGroupCommandAccess,
            commandAliases: options.commandAliases,
            linkItem: merchantLink,
          }),
          targetIds: effectiveDefaultRole === "admin" ? [] : adminGroupIds,
        },
        {
          tier: "group_disabled",
          remark: PRISM_QQ_PANEL_REMARKS.group_disabled,
          items: buildPrismQqPanelItems({
            audience: "disabled",
            commandAliases: options.commandAliases,
            linkItem: shopLink,
          }),
          targetIds: effectiveDefaultRole === "disabled" ? [] : disabledGroupIds,
        },
        ...customPanelSpecs.map((spec) => ({
          tier: (spec.role === "admin" ? "group_admin" : "group_player") as QqPanelTier,
          remark: spec.remark,
          items: buildPrismQqPanelItems({
            audience: spec.role,
            includeBind: true,
            playerCommands: spec.playerCommands,
            disabledCommands: new Set(spec.disabledCommands),
            powerOffStaffOnly: options.powerOffStaffOnly,
            commandAccess: spec.commandAccess,
            commandAliases: options.commandAliases,
            linkItem: spec.role === "admin" ? merchantLink : shopLink,
          }),
          targetIds: spec.groupOpenIds,
        })),
      ];
      results.push(
        ...(await syncSpecificQqPanelGroup(client, existing, "group", groupSpecificSpecs, {
          deleteCustomOrphans: true,
        })),
      );
      continue;
    }

    if (scope === "c2c") {
      const requestedDefaultRole: BotReplyGroupRole = options.defaultGroupRole ?? "player";
      const effectiveDefaultRole: BotReplyGroupRole =
        requestedDefaultRole === "admin" && !staffEnabled ? "player" : requestedDefaultRole;
      const unboundPanel: QqPanelConfig = {
        items: buildPrismQqPanelItems({
          audience: effectiveDefaultRole === "disabled" ? "disabled" : "unbound",
          includeBind: false,
          playerCommands: options.playerCommands,
          disabledCommands: options.defaultGroupDisabledCommands,
          powerOffStaffOnly: options.powerOffStaffOnly,
          commandAccess: options.defaultGroupCommandAccess,
          commandAliases: options.commandAliases,
          linkItem: shopLink,
        }),
        remark: PRISM_QQ_PANEL_REMARKS.c2c_unbound,
      };
      const globalTarget =
        existing.find(
          (record) =>
            record.target_type === "all" &&
            (record.panel?.remark === PRISM_QQ_PANEL_REMARKS.c2c_unbound ||
              record.panel?.remark === PRISM_QQ_PANEL_REMARK),
        ) ?? existing.find((record) => record.target_type === "all");

      if (globalTarget?.panel_id) {
        await client.updateCommandPanel(globalTarget.panel_id, unboundPanel);
        results.push({
          scope: "c2c",
          targetType: "all",
          tier: "c2c_unbound",
          panelId: globalTarget.panel_id,
          action: "updated",
        });
      } else {
        const created = await client.createCommandPanel({ scope: "c2c", target_type: "all", panel: unboundPanel });
        results.push({
          scope: "c2c",
          targetType: "all",
          tier: "c2c_unbound",
          panelId: created.panel_id,
          action: "created",
        });
      }

      const staffIds = staffEnabled ? uniqueOpenIds(options.c2cStaffOpenIds) : [];
      const staffSet = new Set(staffIds);
      const rawPlayerIds = staffEnabled
        ? (options.c2cPlayerOpenIds ?? [])
        : [...(options.c2cPlayerOpenIds ?? []), ...(options.c2cStaffOpenIds ?? [])];
      const playerIds = uniqueOpenIds(rawPlayerIds).filter((id) => !staffSet.has(id));

      results.push(
        ...(await syncSpecificQqPanelGroup(client, existing, "c2c", [
          {
            tier: "c2c_player",
            remark: PRISM_QQ_PANEL_REMARKS.c2c_player,
            items: buildPrismQqPanelItems({
              audience: "c2c_player",
              includeBind: false,
              playerCommands: options.playerCommands,
              disabledCommands: options.defaultGroupDisabledCommands,
              powerOffStaffOnly: options.powerOffStaffOnly,
              commandAccess: options.defaultGroupCommandAccess,
              commandAliases: options.commandAliases,
              linkItem: shopLink,
            }),
            targetIds: playerIds,
          },
          {
            tier: "c2c_staff",
            remark: PRISM_QQ_PANEL_REMARKS.c2c_staff,
            items: buildPrismQqPanelItems({
              audience: "admin",
              includeBind: false,
              playerCommands: options.playerCommands,
              disabledCommands: options.defaultGroupDisabledCommands,
              powerOffStaffOnly: options.powerOffStaffOnly,
              commandAccess: options.defaultGroupCommandAccess,
              commandAliases: options.commandAliases,
              linkItem: merchantLink,
            }),
            targetIds: staffIds,
          },
        ])),
      );
      continue;
    }

    const fallbackPanel: QqPanelConfig = {
      items: buildPrismQqPanelItems({
        audience: "player",
        includeBind: true,
        playerCommands: options.playerCommands,
        powerOffStaffOnly: options.powerOffStaffOnly,
        commandAliases: options.commandAliases,
        linkItem: shopLink,
      }),
      remark: PRISM_QQ_PANEL_REMARK,
    };
    const globalTarget = existing.find((record) => record.target_type === "all");
    if (globalTarget?.panel_id) {
      await client.updateCommandPanel(globalTarget.panel_id, fallbackPanel);
      results.push({
        scope,
        targetType: "all",
        tier: "group_player",
        panelId: globalTarget.panel_id,
        action: "updated",
      });
    } else {
      const created = await client.createCommandPanel({ scope, target_type: "all", panel: fallbackPanel });
      results.push({
        scope,
        targetType: "all",
        tier: "group_player",
        panelId: created.panel_id,
        action: "created",
      });
    }
  }
  return results;
}

/**
 * Resolve all current shop targets (named player/admin groups, bound C2C players/staff, web links)
 * from D1 + `shop_bot_state` and sync the requested QQ `/v2/panels` scopes.
 */
export async function syncQqBotPanelsForShop(
  env: Env,
  loaded: LoadedQqOfficialBot,
  client: QqBotOpenApiClient,
  options: {
    scopes?: readonly QqPanelScope[];
    appOriginOverride?: string;
  } = {},
): Promise<QqPanelSyncEntry[]> {
  const scopes = options.scopes ?? (["c2c", "group"] as const);
  const needsC2c = scopes.includes("c2c");
  const needsGroup = scopes.includes("group");
  const [view, boundPlayers, shopRow, observedGroups, chatDirectory] = await Promise.all([
    needsC2c ? botConfigView(env.DB, loaded.shopId, loaded.bot) : Promise.resolve(null),
    needsC2c
      ? env.DB.prepare(
          "SELECT DISTINCT subject FROM player_identities WHERE shop_id=? AND provider=? ORDER BY subject",
        )
          .bind(loaded.shopId, QQ_BOT_PROVIDER)
          .all<{ subject: string }>()
      : Promise.resolve({ results: [] as { subject: string }[] }),
    env.DB.prepare("SELECT public_id FROM shops WHERE id=?")
      .bind(loaded.shopId)
      .first<{ public_id: string }>(),
    needsGroup
      ? readQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id)
      : Promise.resolve([]),
    needsGroup
      ? listShopBotChats(env.DB, loaded.shopId, { botId: loaded.bot.id }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const rawStaffOpenIds = view
    ? view.staff.filter((s) => s.provider === QQ_BOT_PROVIDER).map((s) => s.subject)
    : [];
  const staffSet = new Set(rawStaffOpenIds);
  const c2cStaffOpenIds = rawStaffOpenIds.filter(
    (subject) => resolveBotV2ChatPolicy(loaded.bot.config, `${QQ_BOT_PROVIDER}:private:${subject}`, QQ_BOT_PROVIDER).role !== "disabled",
  );
  const c2cPlayerOpenIds = boundPlayers.results
    .map((row) => row.subject)
    .filter(
      (subject) =>
        !staffSet.has(subject) &&
        resolveBotV2ChatPolicy(loaded.bot.config, `${QQ_BOT_PROVIDER}:private:${subject}`, QQ_BOT_PROVIDER).role !== "disabled",
    );

  const directoryQqIds = (chatDirectory?.chats ?? [])
    .filter((chat) => chat.provider === QQ_BOT_PROVIDER && chat.kind === "group")
    .map((chat) => chat.targetId);
  const allQqGroupOpenIds = uniqueOpenIds([
    ...observedGroups.map((g) => g.groupOpenId),
    ...directoryQqIds,
  ]);
  const routing = resolveQqGroupPanelRouting(loaded.bot.config, allQqGroupOpenIds);

  const origin = options.appOriginOverride ?? env.APP_ORIGIN;
  const shopWebUrl = shopRow?.public_id ? shopPlayerWebDeepLink(origin, shopRow.public_id) : null;
  const merchantWebUrl = shopRow?.public_id ? merchantPlayersListDeepLink(origin, shopRow.public_id) : null;

  const defaultPolicy = resolveBotV2ChatPolicy(loaded.bot.config, undefined);
  const defaultPlayerCommands = defaultPolicy.playerCommands;
  const defaultGroupDisabledCommands = defaultPolicy.disabledCommands.size
    ? defaultPolicy.disabledCommands
    : undefined;
  const defaultGroupCommandAccess = defaultPolicy.commandAccess;

  const staffEnabled = loaded.bot.config.access.staffCommands !== false;
  const customMap = new Map<
    string,
    {
      key: string;
      role: "player" | "admin";
      playerCommands: "all" | "readonly";
      disabledCommands: BotCommandId[];
      commandAccess: Record<BotCommandId, BotCommandAccess>;
      groupOpenIds: string[];
    }
  >();
  const customGroupOpenIdSet = new Set<string>();
  const prefix = `${QQ_BOT_PROVIDER}:`;
  const accessEqualsDefault = (policyAccess: Record<BotCommandId, BotCommandAccess>) =>
    BOT_COMMAND_CATALOG.every((entry) => policyAccess[entry.id] === defaultGroupCommandAccess[entry.id]);

  for (const channel of Object.keys(loaded.bot.config.access.chats)) {
    if (!channel.startsWith(prefix) || channel.startsWith(`${prefix}private:`)) continue;
    const groupOpenId = channel.slice(prefix.length).trim();
    if (!groupOpenId) continue;
    const policy = resolveBotV2ChatPolicy(loaded.bot.config, channel, QQ_BOT_PROVIDER);
    if (policy.role === "disabled") continue;
    if (accessEqualsDefault(policy.commandAccess)) continue;

    const effectiveRole: "player" | "admin" = policy.role === "admin" && staffEnabled ? "admin" : "player";
    const ruleCmdMode = policy.playerCommands;
    const ruleDisabled = [...policy.disabledCommands].sort() as BotCommandId[];

    customGroupOpenIdSet.add(groupOpenId);
    const key = customPanelSignatureKey(effectiveRole, ruleCmdMode, ruleDisabled, policy.commandAccess);
    const existingEntry = customMap.get(key);
    if (existingEntry) {
      existingEntry.groupOpenIds.push(groupOpenId);
    } else {
      customMap.set(key, {
        key,
        role: effectiveRole,
        playerCommands: ruleCmdMode,
        disabledCommands: ruleDisabled,
        commandAccess: policy.commandAccess,
        groupOpenIds: [groupOpenId],
      });
    }
  }

  return syncQqBotCommandPanels(client, {
    scopes,
    playerCommands: defaultPlayerCommands,
    defaultGroupPlayerCommands: defaultPlayerCommands,
    defaultGroupDisabledCommands,
    defaultGroupCommandAccess,
    staffCommands: loaded.bot.config.access.staffCommands,
    powerOffStaffOnly: defaultGroupCommandAccess.off === "staff",
    commandAliases: loaded.bot.config.commands.aliases,
    defaultGroupRole: routing.defaultRole,
    playerGroupOpenIds: routing.playerGroupOpenIds.filter((id) => !customGroupOpenIdSet.has(id)),
    adminGroupOpenIds: routing.adminGroupOpenIds.filter((id) => !customGroupOpenIdSet.has(id)),
    disabledGroupOpenIds: routing.disabledGroupOpenIds,
    customGroupPanels: [...customMap.values()],
    c2cPlayerOpenIds,
    c2cStaffOpenIds,
    shopWebUrl,
    merchantWebUrl,
  });
}

/** Best-effort `/v2/panels` sync across all enabled QQ Official Bots of a shop. */
export async function syncShopQqBotPanels(
  env: Env,
  shopId: string,
  options: {
    scopes?: readonly QqPanelScope[];
    appOriginOverride?: string;
    fetch?: QqFetchFn;
  } = {},
): Promise<void> {
  if (!env.DB || !env.URL_ENCRYPTION_KEY) return;
  const bots = await listShopQqOfficialBots(env.DB, shopId, env.URL_ENCRYPTION_KEY);
  for (const loaded of bots) {
    if (!loaded.bot.enabled) continue;
    const client = new QqBotOpenApiClient({
      appId: loaded.qqOfficial.appId,
      clientSecret: loaded.clientSecret,
      sandbox: loaded.qqOfficial.sandbox,
      fetch: options.fetch,
    });
    try {
      await syncQqBotPanelsForShop(env, loaded, client, {
        ...(options.scopes ? { scopes: options.scopes } : {}),
        ...(options.appOriginOverride ? { appOriginOverride: options.appOriginOverride } : {}),
      });
    } catch (error) {
      log.warn("best-effort QQ panel sync failed", {
        event: "qq_bot_panel_autosync_failed",
        shopId,
        botId: loaded.bot.id,
        error,
      });
    }
  }
}

/** Schedule best-effort `/v2/panels` sync via `executionCtx.waitUntil` when running inside Workers. */
export function scheduleShopQqPanelSync(
  c: {
    env: Env;
    executionCtx: { waitUntil(promise: Promise<unknown>): void };
    req?: { url: string };
  },
  shopId: string,
  options: {
    scopes?: readonly QqPanelScope[];
    appOriginOverride?: string;
  } = {},
): void {
  let ctx: { waitUntil(promise: Promise<unknown>): void } | null = null;
  try {
    ctx = c.executionCtx;
  } catch {
    return;
  }
  let appOriginOverride = options.appOriginOverride ?? c.env.APP_ORIGIN?.trim();
  if (!appOriginOverride && c.req) {
    try {
      appOriginOverride = new URL(c.req.url).origin;
    } catch {
      // Ignore synthetic request URLs without an origin.
    }
  }
  ctx.waitUntil(
    syncShopQqBotPanels(c.env, shopId, {
      ...options,
      ...(appOriginOverride ? { appOriginOverride } : {}),
    }),
  );
}
