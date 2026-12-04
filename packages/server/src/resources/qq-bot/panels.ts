/**
 * QQ Official Bot `/v2/panels` 6-tier command panel builder & synchronizer.
 */
import {
  BOT_COMMAND_CATALOG,
  botCommandDisplayLabel,
  type BotCommandAliasMap,
  type BotCommandCatalogEntry,
} from "@prism/core";
import type { Env } from "../../bindings.js";
import { botConfigView } from "../bot.js";
import {
  QQ_BOT_PROVIDER,
  type QqBotOpenApiClient,
  type QqPanelConfig,
  type QqPanelItem,
  type QqPanelRecord,
  type QqPanelScope,
} from "./client.js";
import { isHttpsUrl } from "./render.js";
import {
  mergeQqKnownGroups,
  readQqBotGroupsState,
  type LoadedQqOfficialBot,
  type QqMergedKnownGroup,
} from "./store.js";

export type QqPanelTier =
  | "group_uninitialized"
  | "group_player"
  | "group_admin"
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

export const PRISM_QQ_PANEL_REMARKS: Record<QqPanelTier, string> = {
  group_uninitialized: "PRiSM 群聊指令（待初始化）",
  group_player: "PRiSM 群聊指令（玩家）",
  group_admin: "PRiSM 群聊指令（含管理）",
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
]);
const ADMIN_PANEL_PRIORITY_ORDER: readonly string[] = [
  "add",
  "addx",
  "del",
  "overwrite",
  "events",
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
export function buildPrismQqPanelItems(
  options: {
    audience?: "group_init" | "unbound" | "c2c_player" | "player" | "admin";
    includeBind?: boolean;
    playerCommands?: "all" | "readonly";
    powerOffStaffOnly?: boolean;
    commandAliases?: BotCommandAliasMap | null;
    linkItem?: { name: string; desc: string; url: string } | null;
  } = {},
): QqPanelItem[] {
  const audience = options.audience ?? "player";
  const includeBind = options.includeBind ?? true;
  const readonly = options.playerCommands === "readonly";
  const offStaffOnly = readonly || !!options.powerOffStaffOnly;
  const hasLink = !!options.linkItem && isHttpsUrl(options.linkItem.url);
  const maxCmdItems = hasLink ? 19 : 20;

  let entries = [...BOT_COMMAND_CATALOG];
  if (audience === "group_init") {
    entries = entries.filter((entry) => entry.id === "group.name");
  } else if (audience === "unbound") {
    entries = entries.filter((entry) => C2C_UNBOUND_PANEL_COMMAND_IDS.has(entry.id));
  } else if (audience === "c2c_player") {
    entries = entries.filter((entry) => C2C_PLAYER_QUERY_PANEL_COMMAND_IDS.has(entry.id));
  } else if (audience === "player") {
    entries = entries.filter((entry) => {
      if (!entry.playerMenu) return false;
      if (!includeBind && entry.id === "bind") return false;
      if (readonly && entry.requiresEffect) return false;
      if (offStaffOnly && entry.powerOff) return false;
      return true;
    });
  } else {
    const byId = new Map(entries.map((entry) => [entry.id as string, entry]));
    entries = ADMIN_PANEL_PRIORITY_ORDER
      .filter((id) => includeBind || id !== "bind")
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

async function syncSpecificQqPanel(
  client: QqBotOpenApiClient,
  existingPanels: readonly QqPanelRecord[],
  options: {
    scope: "c2c" | "group";
    tier: QqPanelTier;
    remark: string;
    items: QqPanelItem[];
    targetIds: readonly string[];
  },
): Promise<QqPanelSyncEntry | null> {
  const { scope, tier, remark, items } = options;
  const desired = uniqueOpenIds(options.targetIds);
  const existing = existingPanels.find(
    (record) => record.target_type === "specific" && record.panel?.remark === remark,
  );

  if (desired.length === 0) {
    if (existing?.panel_id) {
      await client.deleteCommandPanel(existing.panel_id);
      return { scope, targetType: "specific", tier, panelId: existing.panel_id, action: "deleted", targetCount: 0 };
    }
    return null;
  }

  const targetField = scope === "c2c" ? "user_openids" : "group_openids";
  const panel: QqPanelConfig = { items, remark };

  if (existing?.panel_id) {
    await client.updateCommandPanel(existing.panel_id, panel);
    const detail = await client.getCommandPanel(existing.panel_id);
    const current = uniqueOpenIds(scope === "c2c" ? detail.user_openids : detail.group_openids);
    const currentSet = new Set(current);
    const desiredSet = new Set(desired);
    const toAdd = desired.filter((id) => !currentSet.has(id));
    const toDel = current.filter((id) => !desiredSet.has(id));
    for (const batch of chunkList(toAdd, QQ_PANEL_TARGET_BATCH_SIZE)) {
      await client.updateCommandPanelTargets(existing.panel_id, { op: "add", [targetField]: batch });
    }
    for (const batch of chunkList(toDel, QQ_PANEL_TARGET_BATCH_SIZE)) {
      await client.updateCommandPanelTargets(existing.panel_id, { op: "del", [targetField]: batch });
    }
    return {
      scope,
      targetType: "specific",
      tier,
      panelId: existing.panel_id,
      action: "updated",
      targetCount: desired.length,
    };
  }

  const firstBatch = desired.slice(0, QQ_PANEL_TARGET_BATCH_SIZE);
  const created = await client.createCommandPanel({
    scope,
    target_type: "specific",
    [targetField]: firstBatch,
    panel,
  });
  for (const batch of chunkList(desired.slice(QQ_PANEL_TARGET_BATCH_SIZE), QQ_PANEL_TARGET_BATCH_SIZE)) {
    await client.updateCommandPanelTargets(created.panel_id, { op: "add", [targetField]: batch });
  }
  return {
    scope,
    targetType: "specific",
    tier,
    panelId: created.panel_id,
    action: "created",
    targetCount: desired.length,
  };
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
    playerGroupOpenIds?: readonly string[];
    adminGroupOpenIds?: readonly string[];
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
      const initPanel: QqPanelConfig = {
        items: buildPrismQqPanelItems({
          audience: "group_init",
          commandAliases: options.commandAliases,
        }),
        remark: PRISM_QQ_PANEL_REMARKS.group_uninitialized,
      };
      const globalTarget =
        existing.find(
          (record) =>
            record.target_type === "all" &&
            (record.panel?.remark === PRISM_QQ_PANEL_REMARKS.group_uninitialized ||
              record.panel?.remark === PRISM_QQ_PANEL_REMARKS.group_player ||
              record.panel?.remark === PRISM_QQ_PANEL_REMARK),
        ) ?? existing.find((record) => record.target_type === "all");

      if (globalTarget?.panel_id) {
        await client.updateCommandPanel(globalTarget.panel_id, initPanel);
        results.push({
          scope: "group",
          targetType: "all",
          tier: "group_uninitialized",
          panelId: globalTarget.panel_id,
          action: "updated",
        });
      } else {
        const created = await client.createCommandPanel({ scope: "group", target_type: "all", panel: initPanel });
        results.push({
          scope: "group",
          targetType: "all",
          tier: "group_uninitialized",
          panelId: created.panel_id,
          action: "created",
        });
      }

      const adminGroupIds = staffEnabled ? uniqueOpenIds(options.adminGroupOpenIds) : [];
      const adminGroupSet = new Set(adminGroupIds);
      const rawPlayerGroupIds = staffEnabled
        ? (options.playerGroupOpenIds ?? [])
        : [...(options.playerGroupOpenIds ?? []), ...(options.adminGroupOpenIds ?? [])];
      const playerGroupIds = uniqueOpenIds(rawPlayerGroupIds).filter((id) => !adminGroupSet.has(id));

      const playerGroupEntry = await syncSpecificQqPanel(client, existing, {
        scope: "group",
        tier: "group_player",
        remark: PRISM_QQ_PANEL_REMARKS.group_player,
        items: buildPrismQqPanelItems({
          audience: "player",
          includeBind: true,
          playerCommands: options.playerCommands,
          powerOffStaffOnly: options.powerOffStaffOnly,
          commandAliases: options.commandAliases,
          linkItem: shopLink,
        }),
        targetIds: playerGroupIds,
      });
      if (playerGroupEntry) results.push(playerGroupEntry);

      const adminGroupEntry = await syncSpecificQqPanel(client, existing, {
        scope: "group",
        tier: "group_admin",
        remark: PRISM_QQ_PANEL_REMARKS.group_admin,
        items: buildPrismQqPanelItems({
          audience: "admin",
          includeBind: true,
          playerCommands: options.playerCommands,
          powerOffStaffOnly: options.powerOffStaffOnly,
          commandAliases: options.commandAliases,
          linkItem: merchantLink,
        }),
        targetIds: adminGroupIds,
      });
      if (adminGroupEntry) results.push(adminGroupEntry);
      continue;
    }

    if (scope === "c2c") {
      const unboundPanel: QqPanelConfig = {
        items: buildPrismQqPanelItems({
          audience: "unbound",
          includeBind: false,
          playerCommands: options.playerCommands,
          powerOffStaffOnly: options.powerOffStaffOnly,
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

      const c2cPlayerEntry = await syncSpecificQqPanel(client, existing, {
        scope: "c2c",
        tier: "c2c_player",
        remark: PRISM_QQ_PANEL_REMARKS.c2c_player,
        items: buildPrismQqPanelItems({
          audience: "c2c_player",
          includeBind: false,
          playerCommands: options.playerCommands,
          powerOffStaffOnly: options.powerOffStaffOnly,
          commandAliases: options.commandAliases,
          linkItem: shopLink,
        }),
        targetIds: playerIds,
      });
      if (c2cPlayerEntry) results.push(c2cPlayerEntry);

      const c2cStaffEntry = await syncSpecificQqPanel(client, existing, {
        scope: "c2c",
        tier: "c2c_staff",
        remark: PRISM_QQ_PANEL_REMARKS.c2c_staff,
        items: buildPrismQqPanelItems({
          audience: "admin",
          includeBind: false,
          playerCommands: options.playerCommands,
          powerOffStaffOnly: options.powerOffStaffOnly,
          commandAliases: options.commandAliases,
          linkItem: merchantLink,
        }),
        targetIds: staffIds,
      });
      if (c2cStaffEntry) results.push(c2cStaffEntry);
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
 * from D1 + `device_state` and sync the requested QQ `/v2/panels` scopes.
 */
export async function syncQqBotPanelsForShop(
  env: Env,
  loaded: LoadedQqOfficialBot,
  client: QqBotOpenApiClient,
  options: {
    scopes?: readonly QqPanelScope[];
    knownGroupsOverride?: readonly Pick<QqMergedKnownGroup, "groupOpenId" | "name" | "showAdminCommands">[];
    appOriginOverride?: string;
  } = {},
): Promise<QqPanelSyncEntry[]> {
  const scopes = options.scopes ?? (["c2c", "group"] as const);
  const needsC2c = scopes.includes("c2c");
  const needsGroup = scopes.includes("group");
  const [view, boundPlayers, shopRow, observedGroups] = await Promise.all([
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
    needsGroup && !options.knownGroupsOverride
      ? readQqBotGroupsState(env.DB, loaded.shopId, loaded.bot.id)
      : Promise.resolve([]),
  ]);

  const c2cStaffOpenIds = view
    ? view.staff.filter((s) => s.provider === QQ_BOT_PROVIDER).map((s) => s.subject)
    : [];
  const staffSet = new Set(c2cStaffOpenIds);
  const c2cPlayerOpenIds = boundPlayers.results
    .map((row) => row.subject)
    .filter((subject) => !staffSet.has(subject));

  const groups = options.knownGroupsOverride ?? mergeQqKnownGroups(loaded.qqOfficial.knownGroups, observedGroups);
  const namedGroups = groups.filter((g) => !!g.name?.trim());
  const adminGroupOpenIds = namedGroups.filter((g) => g.showAdminCommands).map((g) => g.groupOpenId);
  const playerGroupOpenIds = namedGroups.filter((g) => !g.showAdminCommands).map((g) => g.groupOpenId);

  const origin = (options.appOriginOverride ?? env.APP_ORIGIN ?? "").trim().replace(/\/+$/, "");
  const shopWebUrl = shopRow?.public_id && isHttpsUrl(origin)
    ? `${origin}/t/${encodeURIComponent(shopRow.public_id)}`
    : null;
  const merchantWebUrl = shopRow?.public_id && isHttpsUrl(origin)
    ? `${origin}/merchant/${encodeURIComponent(shopRow.public_id)}/players`
    : null;

  return syncQqBotCommandPanels(client, {
    scopes,
    playerCommands: loaded.bot.config.playerCommands,
    staffCommands: loaded.bot.config.staffCommands,
    powerOffStaffOnly: loaded.bot.config.powerOffStaffOnly,
    commandAliases: loaded.bot.config.commandAliases,
    playerGroupOpenIds,
    adminGroupOpenIds,
    c2cPlayerOpenIds,
    c2cStaffOpenIds,
    shopWebUrl,
    merchantWebUrl,
  });
}
