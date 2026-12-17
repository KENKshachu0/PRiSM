/**
 * QQ Official Bot message rendering, rich Markdown card formatting, and inline keyboard builders.
 */
import {
  BOT_QUICK_ACTION_CATALOG,
  DEFAULT_BOT_QUICK_ACTIONS,
  botCommandCatalogEntryByRuntimeKey,
  botCommandDisplayLabel,
  groupIdentityNameScope,
  renderBotButtonText,
  resolveBotCommand,
  resolveIdentityName,
  type BotCommandAccess,
  type BotCommandAliasMap,
  type BotCommandId,
  type BotCustomButton,
  type BotMessage,
  type BotQuickActionId,
  type BotReplyAction,
  type BotSceneButtonConfig,
} from "@prism/core";
import type { StaffPlayerRef } from "../bot-commands.js";
import {
  QQ_BOT_PROVIDER,
  type QqKeyboardButton,
  type QqKeyboardPayload,
  type QqKeyboardRow,
} from "./client.js";

export type QqNameDisplayMode = "group_card" | "nickname";

export function isHttpsUrl(url?: string | null): url is string {
  return typeof url === "string" && /^https:\/\/\S+/i.test(url.trim());
}

/** Format an unbound QQ user OpenID as a compact short label instead of leaking a 32-char OpenID. */
export function shortQqOpenIdLabel(openId: string): string {
  const clean = openId.trim();
  const tail = clean.length > 4 ? clean.slice(-4).toUpperCase() : clean.toUpperCase();
  return tail ? `未绑定QQ用户 (…${tail})` : "未绑定QQ用户";
}

export function merchantPlayerDeepLink(appOrigin: string | undefined, shopCode: string, playerId: string): string | null {
  const origin = (appOrigin ?? "").trim().replace(/\/+$/, "");
  if (!isHttpsUrl(origin) || !shopCode.trim()) return null;
  return `${origin}/merchant/${encodeURIComponent(shopCode)}/players?player=${encodeURIComponent(playerId)}`;
}

export function merchantPlayersListDeepLink(appOrigin: string | undefined, shopCode: string): string | null {
  const origin = (appOrigin ?? "").trim().replace(/\/+$/, "");
  if (!isHttpsUrl(origin) || !shopCode.trim()) return null;
  return `${origin}/merchant/${encodeURIComponent(shopCode)}/players`;
}

export function shopPlayerWebDeepLink(appOrigin: string | undefined, shopCode: string): string | null {
  const origin = (appOrigin ?? "").trim().replace(/\/+$/, "");
  if (!isHttpsUrl(origin) || !shopCode.trim()) return null;
  return `${origin}/t/${encodeURIComponent(shopCode)}`;
}

/**
 * Render a PRiSM `BotMessage` (plain text or Markdown with embedded player segments) for QQ Official Bot.
 *
 * Resolves the player's per-group card (`group:<groupOpenId>`) or global QQ nickname from their
 * `qqbot` identity (falling back to `displayName`), and ALWAYS keeps their canonical `playerId`
 * visible for unambiguous cross-group staff lookup:
 * - plain text: `群A名片 (p_1)`
 * - markdown (`markdown: true`): `**群A名片** (<qqbot-cmd-input text="p_1" show="p_1" />)`
 *   so tapping the ID in any group/C2C immediately inserts it into the input box for easy copy.
 */
export function renderQqBotMessage(
  message: BotMessage,
  options: { nameDisplayMode?: QqNameDisplayMode; groupOpenId?: string; markdown?: boolean; includePlayerId?: boolean } = {},
): string {
  const mode = options.nameDisplayMode ?? "group_card";
  const scope = options.groupOpenId?.trim() ? groupIdentityNameScope(options.groupOpenId) : undefined;
  const asMarkdown = Boolean(options.markdown);
  const includePlayerId = Boolean(options.includePlayerId);

  return message
    .map((segment) => {
      if ("text" in segment) return segment.text;
      if ("image" in segment) return "[图片]";
      const canonicalId = segment.player.playerId;
      const qqIdentity = segment.player.identities?.find((id) => id.provider === QQ_BOT_PROVIDER);
      const qqNames = qqIdentity?.names ?? (qqIdentity?.name ? { default: qqIdentity.name } : undefined);
      const qqLabel = resolveIdentityName(qqNames, { scope, preferScope: mode !== "nickname" });
      const fallbackDisplay = segment.player.displayName?.trim() || undefined;
      const label = qqLabel || (fallbackDisplay && fallbackDisplay !== canonicalId ? fallbackDisplay : undefined);
      if (asMarkdown) {
        if (!includePlayerId && label && label !== canonicalId) {
          return `**${label}**`;
        }
        const idTag = qqInlineInputTag(canonicalId, canonicalId);
        return label && label !== canonicalId ? `**${label}** (${idTag})` : idTag;
      }
      if (label && label !== canonicalId) {
        return includePlayerId ? `${label} (${canonicalId})` : label;
      }
      return canonicalId;
    })
    .join("");
}

/** Extract image references (`https://...` or `data:image/...;base64,...`) from a PRiSM `BotMessage`. */
export function extractQqBotImages(message: BotMessage): Array<{ url?: string; fileData?: string }> {
  const images: Array<{ url?: string; fileData?: string }> = [];
  for (const segment of message) {
    if (!("image" in segment)) continue;
    const raw = segment.image.trim();
    if (!raw) continue;
    if (/^https?:\/\//i.test(raw)) {
      images.push({ url: raw });
    } else {
      const match = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/i.exec(raw);
      if (match?.[1]) {
        images.push({ fileData: match[1] });
      }
    }
  }
  return images;
}

function qqInlineCmdTag(commandText: string, showLabel: string, isPrivate: boolean): string {
  if (isPrivate) {
    return `<qqbot-cmd-enter text="${encodeURIComponent(commandText)}" />`;
  }
  return `<qqbot-cmd-input text="${encodeURIComponent(commandText)}" show="${encodeURIComponent(showLabel)}" />`;
}

function qqInlineInputTag(commandText: string, showLabel: string): string {
  return `<qqbot-cmd-input text="${encodeURIComponent(commandText)}" show="${encodeURIComponent(showLabel)}" />`;
}

function eventKindIcon(kind?: StaffPlayerRef["eventKind"]): string {
  switch (kind) {
    case "enter":
      return "🚪";
    case "leave":
      return "🧾";
    case "refused":
      return "⛔";
    case "wallet":
      return "💰";
    case "bind":
      return "🪪";
    default:
      return "•";
  }
}

function formatStaffPlayerActionFooter(
  player: StaffPlayerRef,
  options: {
    shopCode: string;
    appOrigin?: string;
    isPrivate: boolean;
    commandAliases?: BotCommandAliasMap | null;
  },
): string {
  const addCmd = `/${botCommandDisplayLabel("add", options.commandAliases)}`;
  const addxCmd = `/${botCommandDisplayLabel("addx", options.commandAliases)}`;
  const delCmd = `/${botCommandDisplayLabel("del", options.commandAliases)}`;
  const overwriteCmd = `/${botCommandDisplayLabel("overwrite", options.commandAliases)}`;
  const tableJoinCmd = `/${botCommandDisplayLabel("table.join", options.commandAliases)}`;
  const tableLeaveCmd = `/${botCommandDisplayLabel("table.leave", options.commandAliases)}`;
  const billingCmd = `/${botCommandDisplayLabel("billing", options.commandAliases)}`;
  const targetId = player.playerId;
  const idTag = qqInlineInputTag(targetId, targetId);
  const label = player.displayName && player.displayName !== targetId
    ? `**${player.displayName}** (${idTag})`
    : idTag;

  const billingActions = [
    qqInlineInputTag(`${addCmd} ${targetId} `, "加赠送"),
    qqInlineInputTag(`${addxCmd} ${targetId} `, "加付费"),
    qqInlineInputTag(`${delCmd} ${targetId} `, "扣余额"),
    ...(player.inShop !== false ? [qqInlineInputTag(`${overwriteCmd} ${targetId} `, "调价结账")] : []),
  ];
  const opsActions = [
    qqInlineInputTag(`${tableJoinCmd} ${targetId} `, "代上桌"),
    qqInlineCmdTag(`${tableLeaveCmd} ${targetId}`, "代下桌", options.isPrivate),
    qqInlineCmdTag(`${billingCmd} ${targetId}`, "刷新概览", options.isPrivate),
  ];
  const link = merchantPlayerDeepLink(options.appOrigin, options.shopCode, targetId);
  if (link) opsActions.push(`[打开后台](${link})`);
  return `🛠️ **店员快捷**（${label}）：${billingActions.join(" · ")}\n🎯 **代办与后台**：${opsActions.join(" · ")}`;
}

function formatStaffWorkbenchFooter(options: {
  commandName: string;
  shopCode: string;
  appOrigin?: string;
  commandAliases?: BotCommandAliasMap | null;
}): string {
  const c = (id: Parameters<typeof botCommandDisplayLabel>[0]) =>
    `/${botCommandDisplayLabel(id, options.commandAliases)}`;
  const link = merchantPlayersListDeepLink(options.appOrigin, options.shopCode);
  if (options.commandName === "库存") {
    const items = [
      qqInlineInputTag(`${c("shop.restock")} `, "快速补货"),
      ...(link ? [`[商家后台](${link})`] : []),
    ];
    return `🛠️ **店员快捷**：${items.join(" · ")}`;
  }
  const items = [
    qqInlineInputTag(`${c("billing")} `, "查玩家"),
    qqInlineInputTag(`${c("add")} `, "加赠送"),
    qqInlineInputTag(`${c("addx")} `, "加付费"),
    qqInlineInputTag(`${c("del")} `, "扣余额"),
    qqInlineInputTag(`${c("shop.restock")} `, "补货"),
    ...(link ? [`[商家后台](${link})`] : []),
  ];
  return `🛠️ **店员常用**：${items.join(" · ")}`;
}

/**
 * Enrich Markdown replies for staff with clickable player tags (`playerId`-based, never ambiguous display names),
 * pre-filled `<qqbot-cmd-input>` quick operations, and `[后台]` deep links.
 */
export function formatQqStaffEnrichedMarkdown(options: {
  baseMarkdown: string;
  commandName: string;
  shopName: string;
  shopCode: string;
  appOrigin?: string;
  isPrivate: boolean;
  commandAliases?: BotCommandAliasMap | null;
  staffPlayer?: StaffPlayerRef;
  staffPlayers?: StaffPlayerRef[];
  staffListHint?: string;
}): string {
  const billingCmd = `/${botCommandDisplayLabel("billing", options.commandAliases)}`;

  if (options.staffPlayers?.length) {
    const isEvents = options.commandName === "events";
    const isList = options.commandName === "list";
    const title = isEvents
      ? `### 📋 近期动态`
      : isList
        ? `### 👥 在店玩家`
        : `### 👥 请选择目标玩家`;
    const hintLine = options.staffListHint
      ? options.staffListHint
      : isEvents
        ? `最近 **${options.staffPlayers.length}** 条动态（点击玩家查看概览与操作）`
        : isList
          ? `当前共 **${options.staffPlayers.length}** 人在店（点击玩家查看账单与操作）`
          : "请点击下方对应玩家 ID 继续操作";

    const lines = [title, hintLine, ""];
    for (const p of options.staffPlayers) {
      const targetId = p.playerId;
      const showLabel = p.displayName && p.displayName !== targetId ? p.displayName : targetId;
      const cmdTag = qqInlineCmdTag(`${billingCmd} ${targetId}`, showLabel, options.isPrivate);
      const idChip = p.displayName && p.displayName !== targetId ? ` (${qqInlineInputTag(targetId, targetId)})` : "";
      const link = merchantPlayerDeepLink(options.appOrigin, options.shopCode, targetId);
      const linkPart = link ? ` · [后台](${link})` : "";
      const detailPart = p.detail ? ` · ${p.detail}` : "";
      const prefix = isEvents ? `- ${eventKindIcon(p.eventKind)} ` : "- ";
      lines.push(`${prefix}${cmdTag}${idChip}${detailPart}${linkPart}`);
    }
    if (isEvents || isList) {
      lines.push(
        "",
        formatStaffWorkbenchFooter({
          commandName: options.commandName,
          shopCode: options.shopCode,
          appOrigin: options.appOrigin,
          commandAliases: options.commandAliases,
        }),
      );
    }
    return lines.join("\n");
  }

  if (options.staffPlayer) {
    const footer = formatStaffPlayerActionFooter(options.staffPlayer, {
      shopCode: options.shopCode,
      appOrigin: options.appOrigin,
      isPrivate: options.isPrivate,
      commandAliases: options.commandAliases,
    });
    return `${options.baseMarkdown}\n\n${footer}`;
  }

  if (options.commandName === "list" || options.commandName === "events" || options.commandName === "库存") {
    const footer = formatStaffWorkbenchFooter({
      commandName: options.commandName,
      shopCode: options.shopCode,
      appOrigin: options.appOrigin,
      commandAliases: options.commandAliases,
    });
    return `${options.baseMarkdown}\n\n${footer}`;
  }

  return options.baseMarkdown;
}

/**
 * Append lightweight inline quick-input hints & web automation links for non-staff players on key replies.
 */
export function formatQqPlayerEnrichedMarkdown(options: {
  baseMarkdown: string;
  commandName: string;
  shopCode: string;
  appOrigin?: string;
  isPrivate: boolean;
  readonly?: boolean;
  outcomeCode?: string;
  commandAliases?: BotCommandAliasMap | null;
}): string {
  const webUrl = shopPlayerWebDeepLink(options.appOrigin, options.shopCode);
  const webLink = webUrl ? `[打开店铺网页](${webUrl})` : "";

  if (options.outcomeCode === "PLAYER_IDENTITY_NOT_FOUND") {
    const bindCmd = `/${botCommandDisplayLabel("bind", options.commandAliases)}`;
    const hints = [
      ...(!options.isPrivate ? [qqInlineInputTag(`${bindCmd} `, "输入绑定码")] : []),
      ...(webUrl ? [`[前往网页获取绑定码](${webUrl})`] : []),
    ];
    if (hints.length) {
      const privateTip = options.isPrivate
        ? `\n💡 获取绑定码后，请在店铺 QQ 群内 @我 发送 \`${bindCmd} 绑定码\` 完成绑定`
        : "";
      return `${options.baseMarkdown}\n\n🔗 **快速绑定**：${hints.join(" · ")}${privateTip}`;
    }
    return options.baseMarkdown;
  }

  if (options.commandName === "wallet") {
    const redeemCmd = `/${botCommandDisplayLabel("redeem", options.commandAliases)}`;
    const hints = [
      ...(!options.isPrivate ? [qqInlineInputTag(`${redeemCmd} `, "使用兑换码")] : []),
      ...(webLink ? [webLink] : []),
    ];
    if (hints.length) {
      return `${options.baseMarkdown}\n\n⚡ **快捷入口**：${hints.join(" · ")}`;
    }
  }

  if (options.commandName === "show" && !options.readonly && !options.isPrivate) {
    const coinCmd = `/${botCommandDisplayLabel("coin", options.commandAliases)}`;
    const scanCmd = `/${botCommandDisplayLabel("scan", options.commandAliases)}`;
    const keepCmd = `/${botCommandDisplayLabel("keep", options.commandAliases)}`;
    const hints = [
      qqInlineInputTag(`${coinCmd} `, "投币"),
      qqInlineInputTag(`${scanCmd} `, "刷卡"),
      qqInlineInputTag(`${keepCmd} `, "延迟关机"),
      ...(webLink ? [webLink] : []),
    ];
    return `${options.baseMarkdown}\n\n🎮 **机台微操**：${hints.join(" · ")}`;
  }

  return options.baseMarkdown;
}

/**
 * Format a plain-text PRiSM reply as a clean QQ Official Bot Markdown card (`msg_type = 2`),
 * deriving command titles from the unified `BOT_COMMAND_CATALOG`.
 */
export function formatQqMarkdownReply(
  plainText: string,
  options: { title?: string; shopName?: string; commandName?: string } = {},
): string {
  const trimmed = plainText.trim();
  if (!trimmed) return "";

  const cmdTitle = options.commandName
    ? botCommandCatalogEntryByRuntimeKey(options.commandName)?.shortDesc
    : undefined;
  const headerTitle = options.title ?? cmdTitle ?? undefined;

  const rawLines = trimmed.split(/\r?\n/).map((line) => line.trimEnd());
  if (!headerTitle) {
    return rawLines.join("\n");
  }
  return `### ${headerTitle}\n${rawLines.join("\n")}`;
}

/** Map a shop announcement key to a semantic QQ Markdown card title. */
export function announcementCardTitle(key: string, shopName?: string): string {
  let label = "📢 店铺播报";
  if (key === "session.started") label = "🚪 玩家入场";
  else if (key === "session.stopped") label = "⏹️ 计费结束";
  else if (key === "checkout.settled") label = "🧾 结账完成";
  else if (key === "checkout.refused") label = "⛔ 结账受阻";
  else if (key === "entry.refused") label = "⛔ 入场受阻";
  else if (key === "wallet.adjusted") label = "💰 余额变动";
  else if (key === "gift.purchased") label = "💳 充值购买";
  else if (key === "gift.purchase.refused") label = "⛔ 充值被拒";
  else if (key === "gift.redeemed") label = "🎁 兑换成功";
  else if (key === "kiosk.exchanged") label = "🛒 小卖铺兑换";
  else if (key.startsWith("power.")) label = "⚡ 电源动态";
  else if (key.startsWith("door.")) label = "🔑 门禁动态";
  else if (key.startsWith("coin.") || key.startsWith("cabinet.") || key.startsWith("card.")) label = "🕹️ 机台动态";
  else if (key === "node.offline" || key === "reader.disconnected" || key.endsWith(".failed")) label = "🚨 设备告警";
  else if (key === "node.online" || key === "reader.connected") label = "🟢 设备恢复";
  return label;
}

const LEADING_EMOJI_RE = /^(?:[\p{Extended_Pictographic}\uFE0F\u200D]+\s*)/u;

/** Format a proactive shop announcement as a crisp QQ Markdown card, with optional staff quick actions. */
export function formatQqAnnouncementMarkdown(options: {
  content: string;
  announcementKey: string;
  shopName?: string;
  shopCode?: string;
  appOrigin?: string;
  isPrivate: boolean;
  commandAliases?: BotCommandAliasMap | null;
  staffPlayer?: StaffPlayerRef;
}): string {
  // Strip redundant leading emoji on the first line since the card header already carries a semantic icon.
  const cleanedContent = options.content.trim().replace(LEADING_EMOJI_RE, "");
  const card = formatQqMarkdownReply(cleanedContent || options.content, {
    title: announcementCardTitle(options.announcementKey, options.shopName),
  });
  if (!options.staffPlayer || !options.shopCode) return card;
  const footer = formatStaffPlayerActionFooter(options.staffPlayer, {
    shopCode: options.shopCode,
    appOrigin: options.appOrigin,
    isPrivate: options.isPrivate,
    commandAliases: options.commandAliases,
  });
  return `${card}\n\n${footer}`;
}

function callbackButton(
  id: string,
  label: string,
  command: string,
  options: {
    style?: 0 | 1 | 3 | 4;
    visitedLabel?: string;
    adminOnly?: boolean;
    modal?: { content: string; confirm_text?: string; cancel_text?: string };
  } = {},
): QqKeyboardButton {
  return {
    id,
    render_data: {
      label: label.slice(0, 10),
      visited_label: (options.visitedLabel ?? label).slice(0, 10),
      style: options.style ?? 0,
    },
    action: {
      type: 1,
      permission: { type: options.adminOnly ? 1 : 2 },
      data: `cmd:${command}`,
      unsupport_tips: "当前 QQ 版本暂不支持按钮交互，请直接发送指令",
      ...(options.modal ? { modal: options.modal } : {}),
    },
  };
}

export function urlButton(
  id: string,
  label: string,
  url: string,
  options: { style?: 0 | 1 | 3 | 4; adminOnly?: boolean } = {},
): QqKeyboardButton {
  return {
    id,
    render_data: {
      label: label.slice(0, 10),
      visited_label: label.slice(0, 10),
      style: options.style ?? 1,
    },
    action: {
      type: 0,
      permission: { type: options.adminOnly ? 1 : 2 },
      data: url.trim(),
      unsupport_tips: "当前 QQ 版本暂不支持跳转链接",
    },
  };
}

/** Convert platform-agnostic `BotReplyAction[]` (commands & HTTPS URL jumps) into QQ buttons (capped at 5). */
export function buildQqEntityButtons(actions: readonly BotReplyAction[]): QqKeyboardButton[] {
  const buttons: QqKeyboardButton[] = [];
  for (const action of actions) {
    if (buttons.length >= 5) break;
    const style: 0 | 1 | 3 | 4 =
      action.style === "primary" ? 1 : action.style === "danger" ? 3 : 0;
    if (action.url && isHttpsUrl(action.url)) {
      buttons.push(urlButton(action.id, action.label, action.url, { style, adminOnly: action.adminOnly }));
      continue;
    }
    if (!action.command) continue;
    buttons.push(
      callbackButton(action.id, action.label, action.command, {
        style,
        adminOnly: action.adminOnly,
        ...(action.confirm
          ? {
              modal: {
                content: action.confirm.content.slice(0, 40),
                confirm_text: (action.confirm.confirmText ?? "确认").slice(0, 4),
                cancel_text: (action.confirm.cancelText ?? "取消").slice(0, 4),
              },
            }
          : {}),
      }),
    );
  }
  return buttons;
}

/**
 * Build 1–2 organized contextual button rows for staff inspecting or receiving a broadcast about a specific player.
 * Every command uses canonical `player.playerId` to avoid nickname collisions or spaces.
 */
export function buildQqStaffPlayerRows(
  player: StaffPlayerRef,
  options: {
    shopCode: string;
    appOrigin?: string;
    commandAliases?: BotCommandAliasMap | null;
    mode?: "reply" | "broadcast";
    announcementKey?: string;
  },
): QqKeyboardRow[] {
  const c = (id: Parameters<typeof botCommandDisplayLabel>[0]) =>
    `/${botCommandDisplayLabel(id, options.commandAliases)}`;
  const id = player.playerId;
  const link = merchantPlayerDeepLink(options.appOrigin, options.shopCode, id);
  const shortName = (player.displayName || id).slice(0, 12);
  const freeCheckoutBtn = callbackButton("stf_free", "免单结账", `${c("overwrite")} ${id} 0 店员免单`, {
    style: 3,
    modal: { content: `确认免单(0元)为「${shortName}」结账吗？`, confirm_text: "免单", cancel_text: "取消" },
  });
  const logoutBtn = callbackButton("stf_out", "代为退场", `${c("logout")} ${id}`, {
    style: 3,
    modal: { content: `确认代「${shortName}」退场结账吗？`, confirm_text: "退场", cancel_text: "取消" },
  });
  const webBtn = link ? urlButton("stf_web", "打开后台", link, { style: 1 }) : null;

  if (options.mode === "broadcast") {
    const row0: QqKeyboardButton[] = [
      callbackButton("stf_view", "玩家概览", `${c("billing")} ${id}`, { style: 1 }),
      callbackButton("stf_wal", "查钱包", `${c("wallet")} ${id}`),
    ];
    if (player.inShop === true) {
      row0.push(logoutBtn, freeCheckoutBtn);
    } else if (player.inShop === false) {
      row0.push(
        callbackButton("stf_in", "代为入场", `${c("login")} ${id}`, { style: 1 }),
        callbackButton("stf_his", "游玩记录", `${c("history")} ${id}`),
      );
    } else if (options.announcementKey === "checkout.refused") {
      row0.push(freeCheckoutBtn, callbackButton("stf_his", "游玩记录", `${c("history")} ${id}`));
    } else {
      row0.push(callbackButton("stf_his", "游玩记录", `${c("history")} ${id}`));
    }
    const rows: QqKeyboardRow[] = [{ buttons: row0.slice(0, 5) }];
    if (webBtn) {
      rows.push({
        buttons: [
          callbackButton("stf_ev", "近期动态", c("events")),
          callbackButton("stf_lst", "在店名单", c("list")),
          webBtn,
        ],
      });
    }
    return rows;
  }

  if (player.inShop === true) {
    const row0: QqKeyboardButton[] = [
      callbackButton("stf_bill", "刷新账单", `${c("billing")} ${id}`, { style: 1 }),
      logoutBtn,
      freeCheckoutBtn,
      callbackButton("stf_tl", "代下桌", `${c("table.leave")} ${id}`),
    ];
    const row1: QqKeyboardButton[] = [
      callbackButton("stf_wal", "查钱包", `${c("wallet")} ${id}`),
      callbackButton("stf_itm", "拥有物品", `${c("items")} ${id}`),
      callbackButton("stf_his", "游玩记录", `${c("history")} ${id}`),
      ...(webBtn ? [webBtn] : []),
    ];
    return [{ buttons: row0 }, { buttons: row1 }];
  }

  if (player.inShop === false) {
    const row0: QqKeyboardButton[] = [
      callbackButton("stf_in", "代为入场", `${c("login")} ${id}`, { style: 1 }),
      callbackButton("stf_wal", "查钱包", `${c("wallet")} ${id}`),
      callbackButton("stf_itm", "拥有物品", `${c("items")} ${id}`),
      callbackButton("stf_his", "游玩记录", `${c("history")} ${id}`),
    ];
    const row1: QqKeyboardButton[] = [
      callbackButton("stf_ev", "近期动态", c("events")),
      callbackButton("stf_lst", "在店名单", c("list")),
      ...(webBtn ? [webBtn] : []),
    ];
    return [{ buttons: row0 }, { buttons: row1 }];
  }

  const row0: QqKeyboardButton[] = [
    callbackButton("stf_view", "玩家概览", `${c("billing")} ${id}`, { style: 1 }),
    callbackButton("stf_wal", "查钱包", `${c("wallet")} ${id}`),
    callbackButton("stf_itm", "拥有物品", `${c("items")} ${id}`),
    callbackButton("stf_his", "游玩记录", `${c("history")} ${id}`),
  ];
  const row1: QqKeyboardButton[] = [
    callbackButton("stf_in", "代为入场", `${c("login")} ${id}`),
    logoutBtn,
    ...(webBtn ? [webBtn] : []),
  ];
  return [{ buttons: row0 }, { buttons: row1 }];
}

const BOT_QUICK_ACTION_BY_ID = new Map(BOT_QUICK_ACTION_CATALOG.map((item) => [item.id, item]));

/**
 * Estimate visual width units of a QQ keyboard button (`render_data.label` + link icon badge)
 * so wide link buttons automatically flow onto wider rows instead of truncating (`打... 🔗`).
 */
export function buttonVisualUnits(btn: QqKeyboardButton): number {
  const label = (btn.render_data?.label ?? "").trim();
  let units = 0;
  for (const ch of label) {
    const code = ch.codePointAt(0) ?? 0;
    units += code > 0x2e7f ? 2 : 1;
  }
  if (btn.action?.type === 0) units += 4;
  return units;
}

function rowUnitBudget(cols: number): number {
  if (cols <= 1) return 26;
  if (cols === 2) return 14;
  if (cols === 3) return 10;
  return 8;
}

/**
 * Pack flat QQ keyboard buttons into width-aware rows (1–4 buttons per row)
 * so link buttons with long labels never get squeezed into narrow 3–4 column rows.
 */
export function packQqButtonsIntoRows(
  buttons: readonly QqKeyboardButton[],
  options: { maxRows?: number } = {},
): QqKeyboardRow[] {
  const maxRows = Math.max(0, options.maxRows ?? 5);
  if (maxRows === 0 || buttons.length === 0) return [];
  const rows: QqKeyboardRow[] = [];
  let current: QqKeyboardButton[] = [];

  for (const btn of buttons) {
    if (rows.length >= maxRows) break;
    const nextCols = current.length + 1;
    const budget = rowUnitBudget(nextCols);
    const fitsExisting =
      current.length > 0 &&
      nextCols <= 4 &&
      buttonVisualUnits(btn) <= budget &&
      current.every((existing) => buttonVisualUnits(existing) <= budget);
    if (fitsExisting) {
      current.push(btn);
    } else {
      if (current.length > 0) {
        rows.push({ buttons: current });
        if (rows.length >= maxRows) {
          current = [];
          break;
        }
      }
      current = [btn];
    }
  }
  if (current.length > 0 && rows.length < maxRows) {
    rows.push({ buttons: current });
  }
  return rows;
}

/** Canonical semantic deduplication key for a QQ keyboard button across aliases & trailing slashes. */
export function qqButtonDedupKey(btn: QqKeyboardButton, commandAliases?: BotCommandAliasMap | null): string {
  if (btn.action.type === 0) {
    const normalizedUrl = btn.action.data.trim().replace(/\/+$/, "").toLowerCase();
    return `url:${normalizedUrl}`;
  }
  const raw = btn.action.data.startsWith("cmd:") ? btn.action.data.slice(4).trim() : btn.action.data.trim();
  const normalizedSpace = raw.replace(/\s+/g, " ");
  const firstSpace = normalizedSpace.indexOf(" ");
  const rawToken = (firstSpace >= 0 ? normalizedSpace.slice(0, firstSpace) : normalizedSpace).replace(/^\/+/, "");
  const restArgs = firstSpace >= 0 ? normalizedSpace.slice(firstSpace + 1).trim().toLowerCase() : "";
  const resolved = rawToken ? resolveBotCommand(rawToken, commandAliases) : null;
  if (resolved) {
    return restArgs ? `cmd:${resolved.id} ${restArgs}` : `cmd:${resolved.id}`;
  }
  return `raw:${normalizedSpace.toLowerCase()}`;
}

/**
 * Build a QQ inline `keyboard` from the merchant's ordered `quickActions` list
 * (defaulting to `DEFAULT_BOT_QUICK_ACTIONS` when omitted; empty array disables quick buttons).
 * Deduplicates across entity buttons, quick actions, and current command, and packs rows cleanly.
 */
export function buildQqQuickActionsKeyboard(options: {
  quickActions?: readonly BotQuickActionId[] | null;
  isPrivate: boolean;
  playerCommands?: "all" | "readonly";
  isStaff?: boolean;
  isAdminGroup?: boolean;
  commandAccess?: Readonly<Record<BotCommandId, BotCommandAccess>>;
  commandAliases?: BotCommandAliasMap | null;
  currentCommandId?: string;
  prefixButtons?: readonly QqKeyboardButton[];
  prefixRows?: readonly QqKeyboardRow[];
}): QqKeyboardPayload | undefined {
  const readonly = options.playerCommands === "readonly";
  const allowStaffButtons = Boolean(options.isStaff || options.isAdminGroup);
  const allowEffectButtons = (!readonly || allowStaffButtons) && (!options.isPrivate || Boolean(options.isStaff));

  const configured =
    options.quickActions === undefined || options.quickActions === null
      ? DEFAULT_BOT_QUICK_ACTIONS
      : options.quickActions;

  const seenKeys = new Set<string>();
  const rows: QqKeyboardRow[] = [];

  if (options.prefixRows && options.prefixRows.length > 0) {
    for (const row of options.prefixRows) {
      const dedupedRow: QqKeyboardButton[] = [];
      for (const btn of row.buttons) {
        const key = qqButtonDedupKey(btn, options.commandAliases);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        dedupedRow.push(btn);
      }
      if (!dedupedRow.length) continue;
      for (const packedRow of packQqButtonsIntoRows(dedupedRow, { maxRows: 5 - rows.length })) {
        rows.push(packedRow);
      }
      if (rows.length >= 5) break;
    }
  } else if (options.prefixButtons && options.prefixButtons.length > 0) {
    const dedupedPrefix: QqKeyboardButton[] = [];
    for (const btn of options.prefixButtons) {
      const key = qqButtonDedupKey(btn, options.commandAliases);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      dedupedPrefix.push(btn);
    }
    rows.push(...packQqButtonsIntoRows(dedupedPrefix, { maxRows: 5 }));
  }

  const seenQuickIds = new Set<string>();
  const actionButtons: QqKeyboardButton[] = [];
  for (const id of configured) {
    if (seenQuickIds.has(id)) continue;
    const spec = BOT_QUICK_ACTION_BY_ID.get(id);
    if (!spec) continue;
    if (options.currentCommandId && spec.commandId === options.currentCommandId) continue;
    const access = options.commandAccess?.[spec.commandId];
    if (access === "disabled") continue;
    if (access === "staff" && !allowStaffButtons) continue;
    if (spec.staffOnly && !allowStaffButtons) continue;
    if (spec.requiresEffect && !allowEffectButtons) continue;
    seenQuickIds.add(id);
    const style: 0 | 1 | 3 | 4 =
      spec.style === "primary" ? 1 : spec.style === "danger" ? 3 : 0;
    const cmdText = `/${botCommandDisplayLabel(spec.commandId, options.commandAliases)}`;
    const btn = callbackButton(spec.id, spec.label, cmdText, {
      style,
      ...(spec.confirm
        ? {
            modal: {
              content: spec.confirm.content.slice(0, 40),
              confirm_text: (spec.confirm.confirmText ?? "确认").slice(0, 4),
              cancel_text: (spec.confirm.cancelText ?? "取消").slice(0, 4),
            },
          }
        : {}),
    });
    const key = qqButtonDedupKey(btn, options.commandAliases);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    actionButtons.push(btn);
    if (actionButtons.length >= 10) break;
  }

  rows.push(...packQqButtonsIntoRows(actionButtons, { maxRows: 5 - rows.length }));
  if (!rows.length) return undefined;
  return { content: { rows } };
}

function mapCustomButtonStyle(style?: BotCustomButton["style"]): 0 | 1 | 3 | 4 {
  switch (style) {
    case "blue": return 1;
    case "danger": return 3;
    case "primary_solid": return 4;
    default: return 0;
  }
}

const UNRESOLVED_BUTTON_VAR_RE = /\{[^{}]*\}/;

/** Converts merchant-defined custom buttons into QQ inline keyboard rows, substituting `{var}` context placeholders. */
export function buildQqCustomButtonRows(
  buttons: readonly BotCustomButton[],
  context: Readonly<Record<string, string | undefined>> = {},
): QqKeyboardRow[] {
  const rowMap = new Map<number, QqKeyboardButton[]>();
  const autoButtons: QqKeyboardButton[] = [];

  for (const btn of buttons) {
    const renderedLabel = renderBotButtonText(btn.label, context).trim();
    const data = renderBotButtonText(btn.data, context).trim();
    if (!renderedLabel || !data || UNRESOLVED_BUTTON_VAR_RE.test(renderedLabel) || UNRESOLVED_BUTTON_VAR_RE.test(data)) {
      continue;
    }
    const label = renderedLabel.slice(0, 10);
    const renderedVisited = btn.visitedLabel ? renderBotButtonText(btn.visitedLabel, context).trim() : "";
    const visitedLabel = (
      renderedVisited && !UNRESOLVED_BUTTON_VAR_RE.test(renderedVisited) ? renderedVisited : label
    ).slice(0, 10) || label;
    const style = mapCustomButtonStyle(btn.style);
    const permissionType: 1 | 2 = btn.permission === "admin_only" ? 1 : 2;
    let modal: { content: string; confirm_text: string; cancel_text: string } | undefined;
    if (btn.confirm) {
      const renderedConfirm = renderBotButtonText(btn.confirm.content, context).trim();
      if (!renderedConfirm || UNRESOLVED_BUTTON_VAR_RE.test(renderedConfirm)) continue;
      modal = {
        content: renderedConfirm.slice(0, 40),
        confirm_text: (btn.confirm.confirmText?.trim() || "确认").slice(0, 4),
        cancel_text: (btn.confirm.cancelText?.trim() || "取消").slice(0, 4),
      };
    }

    let qqBtn: QqKeyboardButton | null = null;
    if (btn.actionType === "link") {
      if (!isHttpsUrl(data)) continue;
      qqBtn = {
        id: btn.id,
        render_data: { label, visited_label: visitedLabel, style },
        action: {
          type: 0,
          permission: { type: permissionType },
          data,
          unsupport_tips: "当前 QQ 版本暂不支持跳转链接",
        },
      };
    } else if (btn.actionType === "callback") {
      qqBtn = {
        id: btn.id,
        render_data: { label, visited_label: visitedLabel, style },
        action: {
          type: 1,
          permission: { type: permissionType },
          data: data.startsWith("cmd:") ? data : `cmd:${data}`,
          unsupport_tips: "请升级最新版 QQ 使用交互按钮",
          ...(modal && modal.content ? { modal } : {}),
        },
      };
    } else {
      // `command` (enter: true) or `input` (enter: false)
      qqBtn = {
        id: btn.id,
        render_data: { label, visited_label: visitedLabel, style },
        action: {
          type: 2,
          permission: { type: permissionType },
          data,
          enter: btn.actionType === "command",
          unsupport_tips: "请升级最新版 QQ 使用快捷指令按钮",
        },
      };
    }

    if (btn.row !== undefined && Number.isInteger(btn.row) && btn.row >= 0 && btn.row <= 4) {
      const list = rowMap.get(btn.row) ?? [];
      if (list.length < 5) list.push(qqBtn);
      rowMap.set(btn.row, list);
    } else {
      autoButtons.push(qqBtn);
    }
  }

  const rows: QqKeyboardRow[] = [];
  for (const rowIndex of [...rowMap.keys()].sort((a, b) => a - b)) {
    const btns = rowMap.get(rowIndex);
    if (btns?.length && rows.length < 5) {
      rows.push(...packQqButtonsIntoRows(btns.slice(0, 5), { maxRows: 5 - rows.length }));
    }
  }
  rows.push(...packQqButtonsIntoRows(autoButtons, { maxRows: 5 - rows.length }));
  return rows;
}

/** Merges a per-scene or per-event `BotSceneButtonConfig` with the default QQ inline keyboard, deduplicating identical targets. */
export function applyQqSceneButtonConfig(
  defaultKeyboard: QqKeyboardPayload | undefined,
  config: BotSceneButtonConfig | undefined,
  context: Readonly<Record<string, string | undefined>> = {},
  commandAliases?: BotCommandAliasMap | null,
): QqKeyboardPayload | undefined {
  if (!config || config.mode === "default") return defaultKeyboard;
  if (config.mode === "none") return undefined;
  const customRows = buildQqCustomButtonRows(config.buttons ?? [], context);
  if (config.mode === "replace") {
    return customRows.length > 0 ? { content: { rows: customRows.slice(0, 5) } } : undefined;
  }
  // `append`: preserve existing rows and append custom rows (deduplicated) up to QQ's 5-row limit.
  const baseRows = defaultKeyboard && "content" in defaultKeyboard ? defaultKeyboard.content.rows : [];
  const seenKeys = new Set<string>();
  for (const row of baseRows) {
    for (const btn of row.buttons) {
      seenKeys.add(qqButtonDedupKey(btn, commandAliases));
    }
  }
  const dedupedCustomRows: QqKeyboardRow[] = [];
  for (const row of customRows) {
    const kept = row.buttons.filter((btn) => {
      const key = qqButtonDedupKey(btn, commandAliases);
      if (seenKeys.has(key)) return false;
      seenKeys.add(key);
      return true;
    });
    if (kept.length > 0) dedupedCustomRows.push({ buttons: kept });
  }
  const merged = [...baseRows, ...dedupedCustomRows].slice(0, 5);
  return merged.length > 0 ? { content: { rows: merged } } : undefined;
}

/** Build the welcome Markdown + plain text message for `GROUP_ADD_ROBOT` / `FRIEND_ADD`. */
export function buildQqWelcomeReply(options: {
  shopName: string;
  shopCode?: string;
  appOrigin?: string;
  isPrivate: boolean;
  playerCommands?: "all" | "readonly";
  commandAccess?: Readonly<Record<BotCommandId, BotCommandAccess>>;
  commandAliases?: BotCommandAliasMap | null;
  quickActions?: readonly BotQuickActionId[] | null;
}): {
  text: string;
  markdown: string;
  keyboard?: QqKeyboardPayload;
} {
  const readonly = options.playerCommands === "readonly";
  const prefix = options.isPrivate ? "" : "@我 并";
  const c = (id: Parameters<typeof botCommandDisplayLabel>[0]) => `/${botCommandDisplayLabel(id, options.commandAliases)}`;
  const webUrl = options.shopCode ? shopPlayerWebDeepLink(options.appOrigin, options.shopCode) : null;
  const text = options.isPrivate
    ? `欢迎使用 ${options.shopName} 店铺助手！私聊支持发送 ${c("list")}、${c("show")}、${c("wallet")}、${c("billing")} 查询信息；入场、结账、绑定或操作设备请前往店铺 QQ 群${webUrl ? `或店铺网页：${webUrl}` : ""}。`
    : readonly
      ? `欢迎使用 ${options.shopName} 店铺助手！你可以直接点击下方按钮，或${prefix}输入 ${c("list")}、${c("show")}、${c("wallet")}、${c("billing")} 查看店内信息${webUrl ? `，前往店铺网页自助入场：${webUrl}` : ""}。`
      : `欢迎使用 ${options.shopName} 店铺助手！你可以直接点击下方按钮，或${prefix}输入 ${c("login")} 入场、${c("logout")} 结账、${c("list")} 看在店名单、${c("show")} 看设备状态。`;

  const bindHint = !options.isPrivate ? qqInlineInputTag(`${c("bind")} `, "输入绑定码") : "";
  const webHint = webUrl ? `[打开店铺网页](${webUrl})` : "";
  const footerParts = [bindHint, webHint].filter(Boolean);

  const markdown = [
    `### 👋 欢迎使用 ${options.shopName} 店铺助手`,
    `输入 \`/\` 呼出指令面板，或直接点击下方按钮：`,
    ...(options.isPrivate
      ? [
          `- **店内动态**：\`${c("list")}\` 在店名单 · \`${c("show")}\` 设备状态 · \`${c("table.list")}\` 桌游桌位`,
          `- **个人账户**：\`${c("wallet")}\` 钱包余额 · \`${c("billing")}\` 账单预览`,
          `- **入离场与绑定**：入场、结账、账号绑定或控制设备请前往店铺 QQ 群${webUrl ? "或点击下方「打开店铺网页」" : ""}`,
        ]
      : readonly
        ? [
            `- **店内动态**：\`${c("list")}\` 在店名单 · \`${c("show")}\` 设备状态 · \`${c("table.list")}\` 桌游桌位`,
            `- **个人账户**：\`${c("wallet")}\` 钱包余额 · \`${c("billing")}\` 账单预览`,
            `- **自助入离场**：请扫描店内二维码或点击下方「打开店铺网页」`,
          ]
        : [
            `- **自助入离场**：\`${c("login")}\` 入场打卡 · \`${c("logout")}\` 退场结账`,
            `- **店内动态**：\`${c("list")}\` 在店名单 · \`${c("show")}\` 设备状态 · \`${c("table.list")}\` 桌游桌位`,
            `- **个人账户**：\`${c("wallet")}\` 钱包余额 · \`${c("billing")}\` 账单预览`,
          ]),
    ...(footerParts.length ? ["", `🌐 ${footerParts.join(" · ")}`] : []),
  ].join("\n");

  const prefixButtons: QqKeyboardButton[] = webUrl
    ? [urlButton("welcome_web", "打开店铺网页", webUrl, { style: 1 })]
    : [];

  return {
    text,
    markdown,
    keyboard: buildQqQuickActionsKeyboard({
      quickActions: options.quickActions,
      isPrivate: options.isPrivate,
      playerCommands: options.playerCommands,
      commandAccess: options.commandAccess,
      commandAliases: options.commandAliases,
      ...(prefixButtons.length ? { prefixButtons } : {}),
    }),
  };
}

/** Build a rich auto-reply for unrecognized non-command C2C messages, guiding players to queries or the web app. */
export function buildQqC2cAutoReply(options: {
  shopName: string;
  shopCode?: string;
  appOrigin?: string;
  commandAccess?: Readonly<Record<BotCommandId, BotCommandAccess>>;
  commandAliases?: BotCommandAliasMap | null;
}): {
  text: string;
  markdown: string;
  keyboard?: QqKeyboardPayload;
} {
  const c = (id: Parameters<typeof botCommandDisplayLabel>[0]) => `/${botCommandDisplayLabel(id, options.commandAliases)}`;
  const canQueryCmd = (id: BotCommandId) =>
    !options.commandAccess || options.commandAccess[id] === "all";
  const webUrl = options.shopCode ? shopPlayerWebDeepLink(options.appOrigin, options.shopCode) : null;
  const text = "我是自动服务机器人，私聊仅支持查询指令（发送 / 查看）；入场、绑定或联系店员请前往店铺 QQ 群或店铺网页。";
  const markdown = [
    `### 🤖 ${options.shopName} · 自动服务助手`,
    `私聊仅支持查询类指令（输入 \`/\` 查看菜单）；入场、绑定、充值或联系店员请前往店铺群或店铺网页。`,
    ...(webUrl ? ["", `🌐 [打开店铺网页自助办理](${webUrl})`] : []),
  ].join("\n");
  const buttons: QqKeyboardButton[] = [
    ...(canQueryCmd("list") ? [callbackButton("c2c_list", "在店名单", c("list"), { style: 1 })] : []),
    ...(canQueryCmd("show") ? [callbackButton("c2c_show", "设备状态", c("show"))] : []),
    ...(canQueryCmd("wallet") ? [callbackButton("c2c_wallet", "钱包余额", c("wallet"))] : []),
    ...(webUrl ? [urlButton("c2c_web", "打开店铺网页", webUrl, { style: 1 })] : []),
  ];
  return {
    text,
    markdown,
    ...(buttons.length ? { keyboard: { content: { rows: packQqButtonsIntoRows(buttons) } } } : {}),
  };
}
