/**
 * What a shop bot's commands do. The bot forwards a player's command as it was
 * typed (`command` frames, `durable-objects/shop-hub-bot.ts`); the shop hub
 * runs it here and sends what it returns as `say` frames. Who may run what is
 * decided here too: read-only mode, staff acting for someone else, whether
 * entering through this bot bills.
 *
 * Like `MachineRelay`, nothing here goes through the platform's HTTP routes:
 * the commands use the shop's services directly, and `bot-replies.ts` words
 * the result. The routes stay for bots that predate commands.
 */
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  DEFAULT_IDENTITY_NAME_SCOPE,
  PrismDomainError,
  addCents,
  attemptReason,
  botCommandDisplayLabel,
  botMessage,
  botMessageText,
  botReplyTemplates,
  botV2UsesMarkdownDefaults,
  canonicalBotCommand,
  centsOf,
  chatName,
  defaultBotTemplateText,
  evaluatePlatformBinding,
  formatOffsetTimestamp,
  formatPlatformProviderLabel,
  groupIdentityNameScope,
  isZeroCents,
  renderBotReplyTemplate,
  resolveBotCommand,
  resolveBotV2ChatPolicy,
  substituteBotTemplateText,
  yuanOf,
  baseCommandAccessForPreset,
  type BotCommandAccess,
  type BotCommandAliasMap,
  type BotCommandId,
  type BotEntryPricingRef,
  type BotMessage,
  type BotReplyAction,
  type BotSceneButtonConfig,
  type Cents,
} from "@prism/core";
import { shopPlayerWebDeepLink } from "./qq-bot/render.js";
import type { Env, PrismAppDependencies, TenantShop } from "../bindings.js";
import { jsonError } from "../http.js";
import { domainErrorStatus } from "../http-errors.js";
import type { ChatIdentity } from "../durable-objects/shop-hub-bot.js";
import { recordChatNames, resolveShopPlayerDisplayNames, type ChatName } from "./player-names.js";
import { platformIdentitySql, shopBindingPolicy } from "./platform-identities.js";
import { confirmBinding } from "../routes/shops/binding.js";
import { tableState, moveTable } from "../routes/platform/table.js";
import { loadScannedResource } from "../routes/platform/resource-ticket.js";
import { assertNotBanned } from "../routes/platform/machine-login.js";
import {
  toBillingChangeView,
  toDeviceCommandView,
  toPlayerCheckoutPreviewView,
  toPlayerCheckoutResultView,
  toRedeemGiftView,
} from "../routes/shops/views.js";
import { resolveBotEntryPlanId, type BotResource, type botConfigView } from "./bot.js";
import {
  ENTRY_DOOR_FAILED,
  deviceActionMarkdown,
  deviceActionMessage,
  deviceStatesMessage,
  devicesMarkdown,
  entryMarkdown,
  entryMessage,
  errorMarkdown,
  errorReply,
  historyMarkdown,
  historyMessage,
  itemsMarkdown,
  itemsMessage,
  forPlayer,
  formatDevicePowerLabel,
  staffPlayerOverviewMarkdown,
  summarizeWalletRows,
  tableJoinedMessage,
  tableLeftMessage,
  tableListMessage,
  tableMovedMarkdown,
  tablesMarkdown,
  receiptMarkdown,
  receiptMessage,
  redeemMarkdown,
  redeemMessage,
  settledAsPreview,
  walletAdjustedMarkdown,
  walletAdjustedMessage,
  walletMarkdown,
  walletMessage,
  type Addressee,
  type Refusal,
} from "./bot-replies.js";
import { loadResources, matchesRef } from "./resource.js";
import { rosterMarkdown, rosterMessage } from "./roster.js";
import { listKiosks, parseRestock, stockMarkdown, stockMessage } from "./bot-stock.js";
import { commitStockAdjustment, readShopStock, SHOP_STOCK_LIMIT } from "./shop-stock.js";
import { ACCOUNT_PROFILES_SQL } from "./account-profiles.js";
import type { ShopPermission } from "@prism/core";
import { writableStaffOfAccount } from "../middleware/auth.js";
import { eventPlayer } from "./shop-events.js";
import { listShopOperationEvents } from "../events/operation-history.js";
import { notifyBotsChanged } from "../durable-objects/shop-hub-client.js";
import { QQ_BOT_PROVIDER } from "./qq-bot/client.js";
import { logger } from "../log.js";

const log = logger("bot");

/** What the bot is told, as `GET integration/bot` reads it; the hub keeps it until the bot's settings change. */
export type BotView = Awaited<ReturnType<typeof botConfigView>>;

export type BotCommandContext = {
  name: string;
  env: Env;
  waitUntil(promise: Promise<unknown>): void;
  shop: TenantShop;
  deps: PrismAppDependencies;
  bot: BotResource;
  view: BotView;
  from: ChatIdentity;
  /** Whom the command is for: the person it named, otherwise who sent it. */
  who: ChatIdentity;
  /** Someone else was named: only staff come this far. */
  onBehalf: boolean;
  channel: string;
  /** Explicit direct-message (private chat) flag from the adapter. */
  isDirect?: boolean;
  /** Resolved per-group (or bot-level) reply templates for this channel. */
  replyTemplates?: Record<string, string>;
  /** Resolved per-group (or bot-level) per-scene custom button configs for this channel. */
  replyButtons?: Record<string, BotSceneButtonConfig>;
  /** Whether the matched reply group / chat rule ignores player privacy mode in this channel. */
  ignorePrivacyMode?: boolean;
  /** Effective per-chat player commands permission mode (`all` | `readonly`). */
  effectivePlayerCommands?: "all" | "readonly";
  /** Resolved per-command 3-state access map (`all` | `staff` | `disabled`) for this channel. */
  effectiveCommandAccess?: Readonly<Record<BotCommandId, BotCommandAccess>>;
  /** Effective per-chat (or bot default) `/login` entry pricing reference. */
  entryPricing?: BotEntryPricingRef;
};

const isReadonlyForCtx = (ctx: Pick<BotCommandContext, "effectivePlayerCommands" | "view">) =>
  (ctx.effectivePlayerCommands ?? ctx.view.settings.playerCommands) === "readonly";

const cmdAccessForCtx = (
  ctx: Pick<BotCommandContext, "effectiveCommandAccess" | "view" | "effectivePlayerCommands">,
  cmdId: BotCommandId,
): BotCommandAccess => {
  if (ctx.effectiveCommandAccess?.[cmdId]) return ctx.effectiveCommandAccess[cmdId];
  const readonly = isReadonlyForCtx(ctx);
  if (cmdId === "off" && ctx.view.settings.powerOffStaffOnly) return "staff";
  return baseCommandAccessForPreset(cmdId, readonly ? "readonly" : "all");
};

export type StaffPlayerRef = {
  playerId: string;
  displayName: string;
  detail?: string;
  /** Whether the player currently has an active in-shop session (when known). */
  inShop?: boolean;
  /** Semantic category for `/events` items so rich adapters can render distinct badges. */
  eventKind?: "enter" | "leave" | "refused" | "wallet" | "bind" | "other";
};

/** Something to say: where (by default where the command was said) and what. */
export type Say = {
  to?: string;
  message: BotMessage;
  /** Optional rich Markdown rendering as a `BotMessage` (for Markdown-capable channels). */
  markdown?: BotMessage;
  /** True when `markdown` came directly from a merchant-customized template (do not wrap in default card frame). */
  customMarkdown?: boolean;
  /** Optional entity-specific contextual actions (e.g. device power on/off, table join/leave, web deep links). */
  actions?: BotReplyAction[];
  /** Optional merchant-configured per-scene button override (`default`/`append`/`replace`/`none`). */
  buttonConfig?: BotSceneButtonConfig;
  /** Contextual variable values available for substituting into custom button labels/commands. */
  buttonContext?: Record<string, string>;
  /** Single target player referenced by a staff command/query (for adapter quick actions & deep links). */
  staffPlayer?: StaffPlayerRef;
  /** Ordered player list for staff `/list`, `/events`, or ambiguous-target replies. */
  staffPlayers?: StaffPlayerRef[];
  /** Optional subtitle/filter hint for staff list rendering (e.g. active `/events` filter label). */
  staffListHint?: string;
};

type BotCommand = {
  /** Starts billing, settles a bill or drives a device: read-only mode leaves it to staff. */
  effect?: boolean;
  /** Starts this bot's plan, which there is none of when its resource group is free. */
  entry?: boolean;
  /** May be run for someone else, by staff; `required` when it must be. */
  target?: "optional" | "required";
  /** A staff command: only staff run it, and only while the bot's staff commands are on. */
  staffOnly?: boolean;
  run(ctx: BotCommandContext, args: string[]): Promise<Say[]>;
};

const DEFAULT_READ_ONLY_NOTICE = "请扫描店内二维码或碰 NFC，在网页或 App Clip 里入场、结账和操作设备。";
const RESOURCE_NOT_BILLED_NOTICE = "这里不计费，无需入场";
const GENERIC_FAILURE = "操作失败，请稍后再试。";

const saying = (
  message: BotMessage,
  extras?: {
    markdown?: BotMessage;
    customMarkdown?: boolean;
    actions?: BotReplyAction[];
    buttonConfig?: BotSceneButtonConfig;
    buttonContext?: Record<string, string>;
    staffPlayer?: StaffPlayerRef;
    staffPlayers?: StaffPlayerRef[];
    staffListHint?: string;
  },
): Say[] => [
  {
    message,
    ...(extras?.markdown ? { markdown: extras.markdown } : {}),
    ...(extras?.customMarkdown ? { customMarkdown: true } : {}),
    ...(extras?.actions?.length ? { actions: extras.actions } : {}),
    ...(extras?.buttonConfig ? { buttonConfig: extras.buttonConfig } : {}),
    ...(extras?.buttonContext ? { buttonContext: extras.buttonContext } : {}),
    ...(extras?.staffPlayer ? { staffPlayer: extras.staffPlayer } : {}),
    ...(extras?.staffPlayers?.length ? { staffPlayers: extras.staffPlayers } : {}),
    ...(extras?.staffListHint ? { staffListHint: extras.staffListHint } : {}),
  },
];

function hasCustomTemplate(ctx: BotCommandContext, scene: string): boolean {
  const key = `${canonicalBotCommand(ctx.name)}.${scene}`;
  const templates = ctx.replyTemplates ?? ctx.bot.config.commands.defaultTemplates;
  return typeof templates?.[key] === "string" && templates[key]!.trim().length > 0;
}

/** True when a command's `success` scene has at least one customized repeating row sub-template (e.g. `billing.item`). */
function hasCustomSubTemplate(ctx: BotCommandContext, scene: string): boolean {
  if (scene !== "success") return false;
  const prefix = `${canonicalBotCommand(ctx.name)}.`;
  const templates = ctx.replyTemplates ?? ctx.bot.config.commands.defaultTemplates;
  if (!templates) return false;
  return botReplyTemplates.some(
    (item) => item.isSubTemplate && item.key.startsWith(prefix) && typeof templates[item.key] === "string" && templates[item.key]!.trim().length > 0,
  );
}

/** Renders a repeating list of rows using a merchant-customized row sub-template or adapter-appropriate default. */
function renderRowList(
  ctx: BotCommandContext,
  subKey: string,
  rows: ReadonlyArray<Record<string, string | BotMessage>>,
): BotMessage {
  if (!rows.length) return botMessage("");
  const templates = ctx.replyTemplates ?? ctx.bot.config.commands.defaultTemplates;
  const def = botReplyTemplates.find((item) => item.key === subKey);
  const custom = templates?.[subKey]?.trim();
  const tpl = custom || (def ? defaultBotTemplateText(def, botV2UsesMarkdownDefaults(ctx.bot.config)) : "");
  if (!tpl) return botMessage("");
  const parts: Array<string | BotMessage> = [];
  rows.forEach((row, idx) => {
    if (idx > 0) parts.push("\n");
    parts.push(substituteBotTemplateText(tpl, row));
  });
  return botMessage(...parts);
}

function buildButtonContext(
  ctx: BotCommandContext,
  values: Parameters<typeof renderBotReplyTemplate>[3] = {},
  staffPlayer?: StaffPlayerRef,
): Record<string, string> {
  const out: Record<string, string> = {
    shop: ctx.shop.name,
  };
  for (const [key, val] of Object.entries(values)) {
    if (typeof val === "string") {
      out[key] = val;
    } else if (Array.isArray(val)) {
      out[key] = botMessageText(val);
    } else if (val && typeof val === "object" && "playerId" in val) {
      out[key] = val.displayName || val.playerId;
      if (!out.playerId) out.playerId = val.playerId;
    }
  }
  if (staffPlayer) {
    out.playerId = staffPlayer.playerId;
    if (!out.player) out.player = staffPlayer.displayName || staffPlayer.playerId;
  }
  return out;
}

function sceneButtonsFor(
  ctx: BotCommandContext,
  sceneKey: string,
  values: Parameters<typeof renderBotReplyTemplate>[3] = {},
  staffPlayer?: StaffPlayerRef,
): { buttonConfig: BotSceneButtonConfig; buttonContext: Record<string, string> } | Record<string, never> {
  const buttonConfig = (ctx.replyButtons ?? ctx.bot.config.commands.defaultButtons)?.[sceneKey];
  if (!buttonConfig) return {};
  return { buttonConfig, buttonContext: buildButtonContext(ctx, values, staffPlayer) };
}

function receiptTemplateValues(
  ctx: BotCommandContext,
  cmd: "billing" | "logout" | "overwrite",
  view: Record<string, any>,
  title: string,
  who: Addressee,
  ledgerEntries: ReadonlyArray<Record<string, any>> = [],
): Parameters<typeof renderBotReplyTemplate>[3] {
  const currency = ctx.view.currencyName;
  const timeZone = ctx.shop.time_zone || "UTC";
  const nowIso = new Date().toISOString();
  const validIso = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));
  const localHm = (iso: string) => formatOffsetTimestamp(iso, timeZone).slice(11, 16);
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const preview = (view.settlementPreview ?? {}) as Record<string, any>;
  const playerLabel = who.player?.displayName || who.player?.playerId || who.subject || "";
  const playerId = who.player?.playerId || "";

  const sessions: Array<Record<string, any>> = Array.isArray(view.sessionPreviews) ? view.sessionPreviews : [];
  const resolveEnd = (s: Record<string, any>): string | null =>
    validIso(s.endedAt) ? s.endedAt : s.status === "active" ? (validIso(preview.previewedAt) ? preview.previewedAt : nowIso) : null;

  const items = renderRowList(
    ctx,
    `${cmd}.item`,
    sessions.map((s) => {
      const end = resolveEnd(s);
      const minutes =
        validIso(s.startedAt) && end
          ? Math.max(0, Math.floor((Date.parse(end) - Date.parse(s.startedAt)) / 60_000))
          : null;
      const planRaw = s.label || s.planName || "计时区间";
      const plan = planRaw === "entry" ? "入场计费" : String(planRaw);
      const period = validIso(s.startedAt) && end ? `${localHm(s.startedAt)}-${localHm(end)}` : "";
      return {
        plan,
        period,
        duration: minutes !== null ? `${minutes} 分钟` : "",
        amount: String(s.total ?? 0),
        currency,
      };
    }),
  );

  const rawCaps: Array<Record<string, any>> = Array.isArray(view.globalCapWindows)
    ? view.globalCapWindows.filter((w: Record<string, any>) => Number(w.currentAmount ?? 0) !== Number(w.amountApplied ?? 0))
    : [];
  const caps = renderRowList(
    ctx,
    `${cmd}.cap`,
    rawCaps.map((cap) => ({
      rule: String(cap.ruleLabel ?? "封顶时段"),
      saved: String(round2(Number(cap.currentAmount ?? 0) - Number(cap.amountApplied ?? 0))),
      cap: String(cap.priceCap ?? 0),
      currency,
    })),
  );

  const starts = sessions.map((s) => s.startedAt).filter(validIso);
  const endings = sessions.map(resolveEnd).filter(validIso);
  const earliestStart = starts.length ? starts.reduce((a, b) => (Date.parse(a) < Date.parse(b) ? a : b)) : null;
  const latestEnd = endings.length ? endings.reduce((a, b) => (Date.parse(a) > Date.parse(b) ? a : b)) : null;
  const totalMinutes =
    earliestStart && latestEnd
      ? Math.max(0, Math.floor((Date.parse(latestEnd) - Date.parse(earliestStart)) / 60_000))
      : null;

  let paidDelta = 0;
  let freeDelta = 0;
  for (const entry of ledgerEntries) {
    if (entry.assetType !== "currency" || entry.reason !== "session.settlement") continue;
    const delta = Number(entry.delta);
    if (!Number.isFinite(delta) || delta >= 0) continue;
    const spent = -delta;
    const code = String(entry.assetCode ?? "").toLowerCase();
    if (code.includes("paid")) paidDelta += spent;
    else if (code.includes("free")) freeDelta += spent;
  }

  return {
    title,
    shop: ctx.shop.name,
    player: who.player ?? playerLabel,
    playerId,
    total: String(preview.total ?? 0),
    currency,
    balanceBefore: String(view.wallet?.balanceBefore ?? ""),
    balanceAfter: String(view.wallet?.balanceAfter ?? ""),
    ...(cmd !== "billing" ? { paidDelta: String(round2(paidDelta)), freeDelta: String(round2(freeDelta)) } : {}),
    duration: totalMinutes !== null ? `${totalMinutes} 分钟` : "",
    startedAt: earliestStart ? localHm(earliestStart) : "",
    endedAt: latestEnd ? localHm(latestEnd) : "",
    items,
    caps,
  };
}

function cmdSlash(ctx: BotCommandContext, id: Parameters<typeof botCommandDisplayLabel>[0]): string {
  return `/${botCommandDisplayLabel(id, ctx.bot.config.commands.aliases)}`;
}

function shopWebUrl(env: Env, shop: TenantShop): string | null {
  return shopPlayerWebDeepLink(env.APP_ORIGIN, shop.public_id);
}

function messageFor(ctx: BotCommandContext, scene: string, message: BotMessage, values: Parameters<typeof renderBotReplyTemplate>[3] = {}): BotMessage {
  return renderBotReplyTemplate(`${canonicalBotCommand(ctx.name)}.${scene}`, ctx.replyTemplates ?? ctx.bot.config.commands.defaultTemplates, message, {
    result: message, receipt: message, reason: message, ...values,
  });
}

const answer = (
  ctx: BotCommandContext,
  scene: string,
  message: BotMessage,
  values: Parameters<typeof renderBotReplyTemplate>[3] = {},
  extras?: {
    markdown?: BotMessage;
    customMarkdown?: boolean;
    actions?: BotReplyAction[];
    staffPlayer?: StaffPlayerRef;
    staffPlayers?: StaffPlayerRef[];
    staffListHint?: string;
  },
) => {
  const sceneKey = `${canonicalBotCommand(ctx.name)}.${scene}`;
  const enrichedValues = { shop: ctx.shop.name, ...values };
  const custom = hasCustomTemplate(ctx, scene);
  const subCustom = !custom && hasCustomSubTemplate(ctx, scene);
  let rendered = messageFor(ctx, scene, message, enrichedValues);
  let useCustomMarkdown = custom;
  if (subCustom) {
    const parentDef = botReplyTemplates.find((item) => item.key === sceneKey);
    const usesMd = botV2UsesMarkdownDefaults(ctx.bot.config);
    const parentTpl = usesMd ? parentDef?.markdownText : (parentDef?.plainListText ?? parentDef?.text);
    if (parentTpl) {
      const mergedValues: Record<string, string | BotMessage> = { result: message, receipt: message, reason: message, ...(enrichedValues as Record<string, any>) };
      const composed = substituteBotTemplateText(parentTpl, mergedValues, message);
      const capsMsg = mergedValues.caps;
      const capsText = capsMsg ? (typeof capsMsg === "string" ? capsMsg : Array.isArray(capsMsg) ? botMessageText(capsMsg) : "") : "";
      rendered = capsText && !parentTpl.includes("{caps}") ? botMessage(composed, "\n", capsMsg!) : composed;
      useCustomMarkdown = usesMd;
    }
  }
  return saying(rendered, {
    ...(useCustomMarkdown
      ? { markdown: rendered, customMarkdown: true }
      : extras?.markdown
        ? { markdown: extras.markdown, ...(extras.customMarkdown ? { customMarkdown: true } : {}) }
        : {}),
    ...(extras?.actions?.length ? { actions: extras.actions } : {}),
    ...sceneButtonsFor(ctx, sceneKey, enrichedValues, extras?.staffPlayer),
    ...(extras?.staffPlayer ? { staffPlayer: extras.staffPlayer } : {}),
    ...(extras?.staffPlayers?.length ? { staffPlayers: extras.staffPlayers } : {}),
    ...(extras?.staffListHint ? { staffListHint: extras.staffListHint } : {}),
  });
};
const notice = (
  ctx: BotCommandContext,
  text: string,
  extras?: { markdown?: BotMessage; actions?: BotReplyAction[]; staffPlayers?: StaffPlayerRef[]; staffListHint?: string },
) => answer(ctx, "notice", botMessage(text), {}, extras);

/* ------------------------------- who ------------------------------------- */

function isQqBotContext(ctx: Pick<BotCommandContext, "who" | "bot">): boolean {
  return ctx.who.provider === QQ_BOT_PROVIDER || ctx.bot.adapter === "qq_official";
}

function identityInput(ctx: BotCommandContext) {
  return {
    identity: { provider: ctx.who.provider, subject: ctx.who.subject },
    autoRegister: !isQqBotContext(ctx) && !!ctx.shop.auto_register,
    ...(ctx.who.name ? { displayName: ctx.who.name } : {}),
  };
}

async function addressee(ctx: BotCommandContext, playerId: string | null): Promise<Addressee> {
  return { player: await eventPlayer(ctx.env.DB, ctx.shop.id, playerId), provider: ctx.who.provider, subject: ctx.who.subject };
}

const isStaff = (view: BotView, identity: ChatIdentity) =>
  view.staff.some((staff) => staff.provider === identity.provider && staff.subject === identity.subject);

/** The staff the sender's chat account may change the shop as. */
export async function botStaffId(ctx: Pick<BotCommandContext, "env" | "shop" | "from">, permission?: ShopPermission): Promise<string | null> {
  const account = await ctx.env.DB.prepare(
    `SELECT a.user_id AS id, p.id AS playerId
     FROM player_identities i
     JOIN ${ACCOUNT_PROFILES_SQL} a ON a.shop_id = i.shop_id AND a.player_id = i.player_id
     JOIN players p ON p.shop_id = i.shop_id AND p.id = i.player_id
     WHERE i.shop_id = ? AND i.provider = ? AND i.subject = ?`,
  ).bind(ctx.shop.id, ctx.from.provider, ctx.from.subject).first<{ id: string; playerId: string }>();
  if (!account) return null;
  const names = await resolveShopPlayerDisplayNames(ctx.env.DB, ctx.shop.id, [account.playerId]);
  return writableStaffOfAccount(ctx.env.DB, ctx.shop.id, { id: account.id, displayName: names.get(account.playerId) ?? account.playerId }, permission);
}

const runtime = (ctx: BotCommandContext) => ({ env: ctx.env, executionCtx: { waitUntil: ctx.waitUntil } });
/** Where what a command does comes from, for the facts it publishes: this bot. */
const botOrigin = (ctx: BotCommandContext) => ({ via: { channel: "bot" as const, resourceId: ctx.bot.id }, defer: ctx.waitUntil });

/* ------------------------------ commands --------------------------------- */

async function settled(ctx: BotCommandContext, result: Parameters<typeof toPlayerCheckoutResultView>[0], title: string): Promise<Say[]> {
  const view = toPlayerCheckoutResultView(result) as Record<string, any>;
  const previewShape = settledAsPreview(view);
  const playerId: string | null = view.playerSettlement?.playerId ?? null;
  const who = await addressee(ctx, playerId);
  const selfActions: BotReplyAction[] = !ctx.onBehalf
    ? [
        { id: "after_wallet", label: "钱包余额", command: cmdSlash(ctx, "wallet") },
        { id: "after_history", label: "游玩记录", command: cmdSlash(ctx, "history") },
        { id: "after_items", label: "拥有物品", command: cmdSlash(ctx, "items") },
      ]
    : [];
  const staffPlayer: StaffPlayerRef | undefined = ctx.onBehalf && playerId
    ? { playerId, displayName: who.player?.displayName || playerId, inShop: false }
    : undefined;
  return answer(
    ctx,
    "success",
    receiptMessage(previewShape, { title, preview: false, who, currency: ctx.view.currencyName, timeZone: ctx.shop.time_zone || "UTC" }),
    receiptTemplateValues(
      ctx,
      canonicalBotCommand(ctx.name) === "overwrite" ? "overwrite" : "logout",
      previewShape,
      title,
      who,
      Array.isArray(view.assetLedgerEntries) ? view.assetLedgerEntries : [],
    ),
    {
      markdown: receiptMarkdown(previewShape, {
        shopName: ctx.shop.name,
        title: "退场结算",
        preview: false,
        who,
        currency: ctx.view.currencyName,
        timeZone: ctx.shop.time_zone || "UTC",
      }),
      ...(selfActions.length ? { actions: selfActions } : {}),
      ...(staffPlayer ? { staffPlayer } : {}),
    },
  );
}

async function deviceActionSay(
  ctx: BotCommandContext,
  type: string,
  target: { kind: "facility" | "game_machine"; ref: string },
  payload: Record<string, unknown> = {},
  options: { staffOverride?: boolean; onEntry?: boolean; count?: number } = {},
): Promise<Say> {
  const action = await ctx.deps.integrationCommands.requestDeviceActionByIdentity({
    ...identityInput(ctx),
    ...(options.staffOverride ? { staffOverride: true } : {}),
    target,
    // The request says which bot it came through: it belongs to that bot's
    // history, and that bot does not announce it again after answering the
    // command itself (resources/shop-events.ts).
    action: { type: type as never, payload },
    via: { channel: "bot", resourceId: ctx.bot.id },
  });
  const view = toDeviceCommandView(action);
  const failed = view.status === "expired" || view.status === "rejected" || view.status === "pending";
  if (failed) {
    log.warn(`bot ${ctx.bot.id} could not ${type} ${target.ref}: ${view.status}`, { event: "bot_device_command_failed", shopId: ctx.shop.id, botId: ctx.bot.id, type, target: target.ref, status: view.status, failure: (view.payload as Record<string, unknown> | null)?.executorFailure ?? null });
  }
  const req = { type, ref: target.ref, count: options.count, onEntry: options.onEntry };
  const templates = ctx.replyTemplates ?? ctx.bot.config.commands.defaultTemplates;
  const message = deviceActionMessage(view, req, templates);
  const cmdKey = (
    { "power.on": "on", "power.off": "off", "power.keep": "keep", "door.open": "lock", "aime.scan": "scan", coin: "coin" } as Record<string, string>
  )[type] ?? canonicalBotCommand(ctx.name);
  const scene = failed ? "error" : "success";
  const sceneKey = `${cmdKey}.${scene}`;
  const custom = typeof templates?.[sceneKey] === "string" && templates[sceneKey]!.trim().length > 0;
  const markdown = custom ? message : deviceActionMarkdown(view, req, { shopName: ctx.shop.name });
  const label = String((view.payload as Record<string, unknown> | null)?.deviceLabel ?? "").trim() || target.ref;
  return {
    message,
    ...(markdown ? { markdown } : {}),
    ...(custom ? { customMarkdown: true } : {}),
    ...sceneButtonsFor(ctx, sceneKey, {
      device: label,
      count: String(options.count ?? 1),
      result: message,
      reason: message,
    }),
  };
}

async function doorCodeSay(ctx: BotCommandContext, onEntry: boolean): Promise<Say> {
  const door = ctx.view.door!;
  try {
    return await deviceActionSay(ctx, "door.open", { kind: "facility", ref: door.id }, {}, { onEntry });
  } catch (error) {
    if (onEntry) {
      return {
        message: messageFor({ ...ctx, name: "lock" }, "error", botMessage(ENTRY_DOOR_FAILED)),
        markdown: botMessage(`### 🔑 门锁提示\n${ENTRY_DOOR_FAILED}`),
      };
    }
    throw error;
  }
}

function power(state: "on" | "off"): BotCommand {
  return {
    effect: true,
    async run(ctx, args) {
      const ref = args.join(" ").trim();
      if (!ref) return notice(ctx, "请指定设备");
      // Switching off may be staff's alone; staff then act as staff, not as a player.
      const staffOnly = state === "off" && cmdAccessForCtx(ctx, "off") === "staff";
      if (staffOnly && !isStaff(ctx.view, ctx.from)) return notice(ctx, "关闭失败，权限不足");
      return [await deviceActionSay(ctx, `power.${state}`, { kind: "facility", ref }, { state }, { staffOverride: staffOnly })];
    },
  };
}

function parseAmount(raw: string | undefined): number | null {
  const text = raw?.trim();
  if (!text) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

async function addBalance(ctx: BotCommandContext, freeAmount: number, paidAmount: number, reason: string): Promise<Say[]> {
  const freeCents = centsOf(freeAmount);
  const paidCents = centsOf(paidAmount);
  const totalCents = addCents(freeCents, paidCents);
  if (isZeroCents(totalCents)) return notice(ctx, "金额必须大于 0");
  const free = yuanOf(freeCents);
  const paid = yuanOf(paidCents);
  await ctx.deps.integrationCommands.adjustWalletByIdentity({
    ...identityInput(ctx),
    amount: yuanOf(totalCents),
    freeAmount: free,
    paidAmount: paid,
    reason,
  });
  const player = await ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx));
  const who = await addressee(ctx, player.id);
  return answer(
    ctx,
    "success",
    walletAdjustedMessage(who, { free, paid }, ctx.view.currencyName),
    {},
    {
      markdown: walletAdjustedMarkdown(who, { free, paid }, { shopName: ctx.shop.name, currency: ctx.view.currencyName }),
      staffPlayer: { playerId: player.id, displayName: who.player?.displayName || player.id },
    },
  );
}

async function listTables(ctx: BotCommandContext) {
  return (await loadResources(ctx.env.DB, ctx.shop.id, ctx.env.URL_ENCRYPTION_KEY))
    .filter((resource) => resource.capabilities.has("table") && resource.enabled);
}

async function findTable(ctx: BotCommandContext, ref: string) {
  const table = (await listTables(ctx)).find((resource) => matchesRef(resource, ref));
  if (!table) jsonError(404, "没有找到这张桌游桌", "TABLE_NOT_FOUND");
  return (await loadScannedResource(runtime(ctx), ctx.shop.id, table.id))!;
}

/** The player a bot seats, as the platform knows them: refused while banned from the table or disabled. */
async function seatedPlayer(ctx: BotCommandContext, machineId: string, register: boolean) {
  await assertNotBanned(runtime(ctx), [["machine", machineId]]);
  const player = register
    ? await ctx.deps.integrationCommands.resolveOrRegisterPlayerByIdentity(identityInput(ctx))
    : await ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx));
  if (player.status !== "active") jsonError(403, "店铺玩家资格已停用", "PLAYER_DISABLED");
  return player;
}

const join: BotCommand = {
  effect: true,
  target: "optional",
  async run(ctx, args) {
    const ref = args.join(" ").trim();
    if (!ref) return notice(ctx, "请指定桌游桌，例如 /上桌 a；可先使用 /桌游列表 查看可用桌位。");
    const table = await findTable(ctx, ref);
    const player = await seatedPlayer(ctx, table.id, true);
    const moved = await moveTable(runtime(ctx), ctx.shop, table, player, { joining: true, onBehalf: true, body: {}, viewer: { playerId: player.id }, origin: botOrigin(ctx) });
    const who = await addressee(ctx, player.id);
    const message = tableJoinedMessage({ name: table.name, ...moved.table! });
    const playing = Boolean(moved.table!.seats.find((seat) => seat.mine)?.playing);
    return answer(
      ctx,
      "success",
      ctx.onBehalf ? forPlayer(who, message) : message,
      {},
      {
        markdown: tableMovedMarkdown({
          shopName: ctx.shop.name,
          joined: true,
          tableName: table.name,
          seated: moved.table!.seats.length,
          capacity: moved.table!.capacity,
          playing,
          who,
          onBehalf: ctx.onBehalf,
        }),
        ...(!ctx.onBehalf
          ? {
              actions: [
                { id: "tbl_list_after", label: "桌游桌位", command: cmdSlash(ctx, "table.list") },
                { id: "tbl_leave_after", label: "离开桌位", command: `${cmdSlash(ctx, "table.leave")} ${table.name}`, style: "danger" },
              ],
            }
          : {}),
      },
    );
  },
};

const entry = async (ctx: BotCommandContext): Promise<Say[]> => {
  const planId = await resolveBotEntryPlanId(
    ctx.env.DB,
    ctx.shop.id,
    ctx.entryPricing ?? ctx.bot.config.entryPricing,
    { throwOnDisabledGroup: true },
  );
  if (!planId) return answer(ctx, "free", botMessage(RESOURCE_NOT_BILLED_NOTICE));
  const player = await ctx.deps.integrationCommands.resolveOrRegisterPlayerByIdentity(identityInput(ctx));
  const result = await ctx.deps.resourceBilling.activate({
    playerId: player.id,
    pricingConfigId: planId,
    // Audit trail only: records which bot started this session.
    metadata: { createdBy: "integration", botResourceId: ctx.bot.id },
  });
  const planName = result.session.pricingConfigId
    ? (await ctx.deps.repositories.pricingConfigs.findById(result.session.pricingConfigId))?.name ?? null
    : null;
  const billing = toBillingChangeView(result);
  const created = result.created !== false;
  const stopped = billing.stopped as string[];
  const who = await addressee(ctx, player.id);
  const canLock = cmdAccessForCtx(ctx, "lock") === "all";
  const canLogout = cmdAccessForCtx(ctx, "logout") === "all";
  // Entering and getting the door code as one command, when the shop asks for it.
  // A door that fails must not undo an entry that succeeded.
  const autoDoorSay = created && ctx.view.settings.doorPasswordOnEntry && ctx.view.door ? await doorCodeSay(ctx, true) : null;
  const doorAutoSucceeded = Boolean(
    autoDoorSay &&
    !botMessageText(autoDoorSay.message).includes("没有生成") &&
    !botMessageText(autoDoorSay.message).includes("失败"),
  );
  const selfActions: BotReplyAction[] = !ctx.onBehalf
    ? [
        { id: "entry_billing", label: "预览账单", command: cmdSlash(ctx, "billing"), style: "primary" },
        ...(ctx.view.door && canLock && !doorAutoSucceeded
          ? [{ id: "entry_lock", label: "门锁密码", command: cmdSlash(ctx, "lock") }]
          : []),
        ...(canLogout
          ? [
              {
                id: "entry_logout",
                label: "退场结账",
                command: cmdSlash(ctx, "logout"),
                style: "danger" as const,
                confirm: { content: "确认要退场并结账吗？", confirmText: "确认", cancelText: "取消" },
              },
            ]
          : []),
      ]
    : [];
  const staffPlayer: StaffPlayerRef | undefined = ctx.onBehalf
    ? { playerId: player.id, displayName: who.player?.displayName || player.id, inShop: true }
    : undefined;
  const says = answer(
    ctx,
    ctx.onBehalf ? (created ? "behalf" : "behalfAlready") : (created ? "success" : "already"),
    entryMessage({ created, planName, stopped }, who, ctx.onBehalf),
    {
      plan: planName ? `「${planName}」` : "场",
      stopped: stopped.length ? `\n结束方案：${stopped.join("、")}` : "",
      player: who.player ?? player.id,
    },
    {
      markdown: entryMarkdown({ created, planName, stopped }, { shopName: ctx.shop.name, who: ctx.onBehalf ? who : undefined }),
      ...(selfActions.length ? { actions: selfActions } : {}),
      ...(staffPlayer ? { staffPlayer } : {}),
    },
  );
  if (autoDoorSay) says.push(autoDoorSay);
  return says;
};

const EVENTS_FILTER_PRESETS: ReadonlyArray<{
  key: "all" | "leave" | "refused" | "enter" | "wallet";
  label: string;
  tokens: readonly string[];
  names: readonly string[];
}> = [
  {
    key: "all",
    label: "全部动态",
    tokens: ["all", "全部"],
    names: [
      "session.started",
      "session.stopped",
      "checkout.settled",
      "entry.refused",
      "checkout.refused",
      "gift.purchase.refused",
      "wallet.adjusted",
      "gift.purchased",
      "gift.redeemed",
      "assets.adjusted",
      "kiosk.exchanged",
      "signup.granted",
      "player.changed",
      "seat.changed",
      "card.linked",
      "resource.visited",
    ],
  },
  {
    key: "leave",
    label: "刚离店 / 结账",
    tokens: ["leave", "checkout", "离店", "结账", "刚离店", "退场"],
    names: ["checkout.settled", "session.stopped"],
  },
  {
    key: "refused",
    label: "异常 / 被拒绝",
    tokens: ["refused", "error", "异常", "被拒", "失败", "拒绝"],
    names: ["entry.refused", "checkout.refused", "gift.purchase.refused"],
  },
  {
    key: "enter",
    label: "入场 / 到来",
    tokens: ["enter", "entry", "in", "入场", "到来", "绑定", "报到"],
    names: ["session.started", "seat.changed", "player.changed", "card.linked", "resource.visited"],
  },
  {
    key: "wallet",
    label: "账务 / 礼包",
    tokens: ["wallet", "money", "账务", "余额", "充值", "礼包"],
    names: ["wallet.adjusted", "gift.purchased", "gift.redeemed", "assets.adjusted", "kiosk.exchanged", "signup.granted"],
  },
];

function classifyEventKind(name: string): StaffPlayerRef["eventKind"] {
  if (name.endsWith(".refused")) return "refused";
  if (name === "checkout.settled" || name === "session.stopped") return "leave";
  if (name === "session.started" || name === "seat.changed" || name === "resource.visited") return "enter";
  if (name === "card.linked" || name === "player.changed") return "bind";
  if (name === "wallet.adjusted" || name === "gift.purchased" || name === "gift.redeemed" || name === "assets.adjusted" || name === "kiosk.exchanged" || name === "signup.granted") {
    return "wallet";
  }
  return "other";
}

function parseEventsArgs(args: readonly string[]): {
  filter: (typeof EVENTS_FILTER_PRESETS)[number];
  limit: number;
} {
  let filter = EVENTS_FILTER_PRESETS[0]!;
  let limit = 8;
  for (const raw of args) {
    const token = raw.trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    const matched = EVENTS_FILTER_PRESETS.find((preset) => preset.tokens.includes(lower));
    if (matched) {
      filter = matched;
      continue;
    }
    const num = Number.parseInt(token, 10);
    if (Number.isInteger(num) && num > 0) {
      limit = Math.min(num, 15);
    }
  }
  return { filter, limit };
}

export const botCommands: Record<string, BotCommand> = {
  bind: {
    async run(ctx, [code]) {
      const bindDisplayName = ctx.from.nickname || ctx.from.name;
      const bound = await confirmBinding(
        runtime(ctx),
        ctx.shop,
        ctx.deps,
        {
          code,
          provider: ctx.from.provider,
          subject: ctx.from.subject,
          ...(bindDisplayName ? { displayName: bindDisplayName } : {}),
        },
        "integration",
      );
      // A staff member binding an identity changes who the bots treat as staff.
      notifyBotsChanged(ctx.env, ctx.shop.id, { waitUntil: ctx.waitUntil });
      const webUrl = shopWebUrl(ctx.env, ctx.shop);

      if (ctx.shop.identity_binding_required) {
        const policy = shopBindingPolicy(ctx.shop);
        if (policy.mode === "all" && policy.providers.length > 1) {
          const rows = await ctx.env.DB.prepare(
            `SELECT DISTINCT provider FROM player_identities
             WHERE shop_id = ? AND player_id = ? AND ${platformIdentitySql("player_identities")}`,
          )
            .bind(ctx.shop.id, bound.id)
            .all<{ provider: string }>();
          const progress = evaluatePlatformBinding(
            rows.results.map((row) => row.provider),
            policy,
          );
          if (!progress.satisfied && progress.missingProviders.length > 0) {
            const currentLabel = formatPlatformProviderLabel(ctx.from.provider, "zh");
            const remainingLabels = progress.missingProviders
              .map((provider) => formatPlatformProviderLabel(provider, "zh"))
              .join("、");
            return answer(
              ctx,
              "success",
              botMessage(`已绑定 ${currentLabel} 身份，请返回网页刷新获取新绑定码，继续绑定：${remainingLabels}`),
              {},
              {
                markdown: botMessage(
                  `### ✅ 已绑定 ${currentLabel}\n请返回网页继续绑定以下剩余必绑平台：**${remainingLabels}**`,
                ),
                actions: [
                  ...(webUrl ? [{ id: "bind_web", label: "返回网页继续绑定", url: webUrl, style: "primary" as const }] : []),
                ],
              },
            );
          }
        }
      }

      return answer(
        ctx,
        "success",
        botMessage("绑定成功，请返回网页继续操作"),
        {},
        {
          markdown: botMessage(`### ✅ 账号绑定成功\n您的账号已与店铺网页档案关联，现在可使用全部自助查询与快捷功能。`),
          actions: [
            { id: "bind_list", label: "在店名单", command: cmdSlash(ctx, "list"), style: "primary" },
            { id: "bind_wallet", label: "钱包余额", command: cmdSlash(ctx, "wallet") },
            ...(webUrl ? [{ id: "bind_web", label: "打开店铺网页", url: webUrl, style: "primary" as const }] : []),
          ],
        },
      );
    },
  },
  login: { effect: true, entry: true, target: "optional", run: entry },
  入场: { effect: true, entry: true, target: "optional", run: entry },
  logout: {
    effect: true,
    target: "optional",
    async run(ctx) {
      const result = await ctx.deps.integrationCommands.confirmCheckoutByIdentity(identityInput(ctx));
      return settled(ctx, result, "✅ 退场成功 · 结算账单");
    },
  },
  billing: {
    target: "optional",
    async run(ctx) {
      try {
        const result = await ctx.deps.integrationCommands.previewCheckoutByIdentity(identityInput(ctx));
        const view = toPlayerCheckoutPreviewView(result) as Record<string, any>;
        const playerId = result.settlementPreview.playerId;
        const who = await addressee(ctx, playerId);
        const balanceAfter = Number(view.wallet?.balanceAfter ?? 0);
        const canLogout = cmdAccessForCtx(ctx, "logout") === "all";
        const webUrl = shopWebUrl(ctx.env, ctx.shop);
        const selfActions: BotReplyAction[] = !ctx.onBehalf
          ? balanceAfter < 0
            ? [
                ...(webUrl ? [{ id: "bill_recharge", label: "前往网页充值", url: webUrl, style: "primary" as const }] : []),
                { id: "bill_wallet", label: "钱包余额", command: cmdSlash(ctx, "wallet") },
                { id: "bill_refresh", label: "刷新账单", command: cmdSlash(ctx, "billing") },
              ]
            : [
                { id: "bill_refresh", label: "刷新账单", command: cmdSlash(ctx, "billing"), style: "primary" },
                ...(canLogout
                  ? [
                      {
                        id: "bill_logout",
                        label: "确认退场",
                        command: cmdSlash(ctx, "logout"),
                        style: "danger" as const,
                        confirm: { content: "确认按当前账单退场结账吗？", confirmText: "结账", cancelText: "取消" },
                      },
                    ]
                  : webUrl
                    ? [{ id: "bill_web_checkout", label: "网页结账", url: webUrl, style: "primary" as const }]
                    : []),
                { id: "bill_wallet", label: "钱包余额", command: cmdSlash(ctx, "wallet") },
              ]
          : [];
        const staffPlayer: StaffPlayerRef | undefined = ctx.onBehalf
          ? { playerId, displayName: who.player?.displayName || playerId, inShop: true }
          : undefined;
        return answer(
          ctx,
          "success",
          receiptMessage(view, { title: "【结算账单】", preview: true, who, currency: ctx.view.currencyName, timeZone: ctx.shop.time_zone || "UTC" }),
          receiptTemplateValues(ctx, "billing", view, "【结算账单】", who),
          {
            markdown: receiptMarkdown(view, {
              shopName: ctx.shop.name,
              title: "账单预览",
              preview: true,
              who,
              currency: ctx.view.currencyName,
              timeZone: ctx.shop.time_zone || "UTC",
            }),
            ...(selfActions.length ? { actions: selfActions } : {}),
            ...(staffPlayer ? { staffPlayer } : {}),
          },
        );
      } catch (error) {
        if (
          ctx.onBehalf &&
          error instanceof PrismDomainError &&
          (error.code === "PLAYER_HAS_NO_UNSETTLED_SESSIONS" || error.code === "ACTIVE_SESSION_NOT_FOUND")
        ) {
          const [player, wallet, historyRaw, assetsRaw] = await Promise.all([
            ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx)),
            ctx.deps.integrationCommands.getWalletByIdentity(identityInput(ctx)).catch(() => []),
            ctx.deps.integrationCommands.getHistoryByIdentity(identityInput(ctx)).catch(() => ({ sessions: [] })),
            ctx.deps.integrationCommands.getAssetsByIdentity(identityInput(ctx)).catch(() => ({ holdings: [] })),
          ]);
          const who = await addressee(ctx, player.id);
          const walletRows = (wallet ?? []).map((entry: any) => ({ ...entry, quantity: yuanOf(entry.quantity) }));
          const history = JSON.parse(JSON.stringify(historyRaw)) as { sessions?: Record<string, any>[] };
          const assets = JSON.parse(JSON.stringify(assetsRaw)) as { holdings?: Record<string, any>[] };
          const lastSession = history.sessions?.[0] ?? null;
          const total = walletRows.reduce((sum: number, row: any) => sum + Number(row.quantity ?? 0), 0);
          const roundedTotal = Math.round(total * 100) / 100;
          const plainLines = [
            `👤 玩家概览 · ${who.player?.displayName || player.id} (${player.id})`,
            "当前状态：不在店",
            `可用余额：${roundedTotal} ${ctx.view.currencyName}`,
            ...(lastSession?.total != null ? [`最近离店实付：${lastSession.total} ${ctx.view.currencyName}`] : []),
          ];
          return saying(botMessage(plainLines.join("\n")), {
            markdown: staffPlayerOverviewMarkdown({
              shopName: ctx.shop.name,
              currency: ctx.view.currencyName,
              timeZone: ctx.shop.time_zone || "UTC",
              who,
              walletRows,
              lastSession,
              itemCount: assets.holdings?.length ?? 0,
            }),
            staffPlayer: {
              playerId: player.id,
              displayName: who.player?.displayName || player.id,
              inShop: false,
            },
          });
        }
        throw error;
      }
    },
  },
  wallet: {
    target: "optional",
    async run(ctx) {
      const [wallet, resolvedPlayer] = await Promise.all([
        ctx.deps.integrationCommands.getWalletByIdentity(identityInput(ctx)),
        ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx)).catch(() => null),
      ]);
      const who = resolvedPlayer ? await addressee(ctx, resolvedPlayer.id) : undefined;
      const rows = (wallet ?? []).map((entry: any) => ({ ...entry, quantity: yuanOf(entry.quantity) }));
      const webUrl = shopWebUrl(ctx.env, ctx.shop);
      const selfActions: BotReplyAction[] = !ctx.onBehalf
        ? [
            { id: "wal_billing", label: "预览账单", command: cmdSlash(ctx, "billing"), style: "primary" },
            { id: "wal_items", label: "拥有物品", command: cmdSlash(ctx, "items") },
            ...(webUrl ? [{ id: "wal_web", label: "网页充值", url: webUrl }] : []),
          ]
        : [];
      const customWallet = hasCustomTemplate(ctx, "success");
      const renderedWallet = walletMessage(
        rows,
        ctx.view.currencyName,
        ctx.replyTemplates ?? ctx.bot.config.commands.defaultTemplates,
        { shop: ctx.shop.name, player: who?.player ?? who?.subject ?? "" },
      );
      const { paid, free, total } = summarizeWalletRows(rows);
      return saying(renderedWallet, {
        ...(customWallet
          ? { markdown: renderedWallet, customMarkdown: true }
          : {
              markdown: walletMarkdown(rows, {
                shopName: ctx.shop.name,
                currency: ctx.view.currencyName,
                who: ctx.onBehalf ? who : undefined,
              }),
            }),
        ...(selfActions.length ? { actions: selfActions } : {}),
        ...sceneButtonsFor(ctx, "wallet.success", {
          shop: ctx.shop.name,
          balance: String(total),
          currency: ctx.view.currencyName,
          paid: String(paid),
          free: String(free),
          ...(who?.player?.displayName ? { player: who.player.displayName } : {}),
          ...(who?.player?.playerId ? { playerId: who.player.playerId } : {}),
        }),
      });
    },
  },
  items: {
    target: "optional",
    async run(ctx) {
      const [assetsRaw, resolvedPlayer] = await Promise.all([
        ctx.deps.integrationCommands.getAssetsByIdentity(identityInput(ctx)),
        ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx)).catch(() => null),
      ]);
      const assets = JSON.parse(JSON.stringify(assetsRaw));
      const who = resolvedPlayer ? await addressee(ctx, resolvedPlayer.id) : undefined;
      const holdings = assets.holdings ?? [];
      const webUrl = shopWebUrl(ctx.env, ctx.shop);
      const selfActions: BotReplyAction[] = !ctx.onBehalf
        ? [
            { id: "itm_wallet", label: "钱包余额", command: cmdSlash(ctx, "wallet") },
            { id: "itm_billing", label: "预览账单", command: cmdSlash(ctx, "billing") },
            ...(webUrl ? [{ id: "itm_web", label: "打开店铺网页", url: webUrl }] : []),
          ]
        : [];
      return answer(
        ctx,
        holdings.length ? "success" : "empty",
        itemsMessage(holdings, ctx.shop.time_zone || "UTC"),
        {
          count: String(holdings.length),
          items: renderRowList(
            ctx,
            "items.item",
            holdings.map((h: Record<string, any>) => ({
              name: String(h.assetName || h.name || h.assetCode || "物品"),
              quantity: String(h.quantity ?? 0),
              expiresAt: h.expiresAt ? `（${formatOffsetTimestamp(String(h.expiresAt), ctx.shop.time_zone || "UTC")} 过期）` : "",
            })),
          ),
        },
        {
          markdown: itemsMarkdown(holdings, { shopName: ctx.shop.name, timeZone: ctx.shop.time_zone || "UTC", who: ctx.onBehalf ? who : undefined }),
          ...(selfActions.length ? { actions: selfActions } : {}),
        },
      );
    },
  },
  history: {
    target: "optional",
    async run(ctx) {
      const [historyRaw, resolvedPlayer] = await Promise.all([
        ctx.deps.integrationCommands.getHistoryByIdentity(identityInput(ctx)),
        ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx)).catch(() => null),
      ]);
      const history = JSON.parse(JSON.stringify(historyRaw));
      const who = resolvedPlayer ? await addressee(ctx, resolvedPlayer.id) : undefined;
      const sessions = history.sessions ?? [];
      const selfActions: BotReplyAction[] = !ctx.onBehalf
        ? [
            { id: "his_wallet", label: "钱包余额", command: cmdSlash(ctx, "wallet") },
            { id: "his_billing", label: "预览账单", command: cmdSlash(ctx, "billing") },
            { id: "his_items", label: "拥有物品", command: cmdSlash(ctx, "items") },
          ]
        : [];
      return answer(
        ctx,
        sessions.length ? "success" : "empty",
        historyMessage(sessions, ctx.view.currencyName, ctx.shop.time_zone || "UTC"),
        {
          count: String(sessions.length),
          currency: ctx.view.currencyName,
          items: renderRowList(
            ctx,
            "history.item",
            sessions.map((s: Record<string, any>) => ({
              startedAt: s.startedAt ? formatOffsetTimestamp(String(s.startedAt), ctx.shop.time_zone || "UTC") : "",
              endedAt: s.endedAt ? formatOffsetTimestamp(String(s.endedAt), ctx.shop.time_zone || "UTC") : "进行中",
              duration: s.durationMinutes != null ? `${s.durationMinutes} 分钟` : "",
              total: String(s.total ?? s.totalCharge ?? "未结算"),
              currency: ctx.view.currencyName,
            })),
          ),
        },
        {
          markdown: historyMarkdown(sessions, {
            shopName: ctx.shop.name,
            currency: ctx.view.currencyName,
            timeZone: ctx.shop.time_zone || "UTC",
            who: ctx.onBehalf ? who : undefined,
          }),
          ...(selfActions.length ? { actions: selfActions } : {}),
        },
      );
    },
  },
  redeem: {
    async run(ctx, [code]) {
      if (!code?.trim()) return notice(ctx, "请输入兑换码");
      const result = await ctx.deps.integrationCommands.redeemByIdentity({ ...identityInput(ctx), code: code.trim() });
      const granted = toRedeemGiftView(result).grantedAssets as Record<string, any>[];
      return answer(
        ctx,
        granted.length ? "success" : "empty",
        redeemMessage(granted),
        {
          count: String(granted.length),
          items: renderRowList(
            ctx,
            "redeem.item",
            granted.map((g) => ({
              name: String(g.assetName ?? g.name ?? g.assetCode ?? "物品"),
              amount: String(g.amount ?? g.quantity ?? 1),
            })),
          ),
        },
        {
          markdown: redeemMarkdown(granted, { shopName: ctx.shop.name }),
          actions: [
            { id: "rdm_wallet", label: "钱包余额", command: cmdSlash(ctx, "wallet"), style: "primary" },
            { id: "rdm_items", label: "拥有物品", command: cmdSlash(ctx, "items") },
          ],
        },
      );
    },
  },
  add: {
    target: "required",
    async run(ctx, [rawFree, rawPaid]) {
      const free = parseAmount(rawFree);
      if (free === null || free < 0) return notice(ctx, free !== null && free < 0 ? "金额不能为负数" : "金额必须大于 0");
      const hasPaid = rawPaid !== undefined && rawPaid.trim() !== "";
      const paid = hasPaid ? parseAmount(rawPaid) : 0;
      if (paid === null || paid < 0) return notice(ctx, paid !== null && paid < 0 ? "金额不能为负数" : "金额格式无效");
      return addBalance(ctx, free, paid, "Bot 管理员增加余额");
    },
  },
  addx: {
    target: "required",
    async run(ctx, [rawPaid]) {
      const paid = parseAmount(rawPaid);
      if (paid === null || paid <= 0) return notice(ctx, "金额必须大于 0");
      return addBalance(ctx, 0, paid, "Bot 管理员增加付费余额");
    },
  },
  del: {
    target: "required",
    async run(ctx, [raw]) {
      const amount = parseAmount(raw);
      if (amount === null || amount <= 0 || isZeroCents(centsOf(amount))) return notice(ctx, "金额必须大于 0");
      await ctx.deps.integrationCommands.adjustWalletByIdentity({
        ...identityInput(ctx),
        amount: -amount,
        reason: "Bot 管理员扣除余额",
      });
      const player = await ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx));
      const who = await addressee(ctx, player.id);
      return answer(
        ctx,
        "success",
        walletAdjustedMessage(who, -amount, ctx.view.currencyName),
        {},
        {
          markdown: walletAdjustedMarkdown(who, -amount, { shopName: ctx.shop.name, currency: ctx.view.currencyName }),
          staffPlayer: { playerId: player.id, displayName: who.player?.displayName || player.id },
        },
      );
    },
  },
  overwrite: {
    target: "required",
    async run(ctx, [raw, ...reason]) {
      const total = Number(raw);
      if (!Number.isFinite(total) || total < 0) return notice(ctx, "金额必须为非负数");
      const result = await ctx.deps.integrationCommands.checkoutWithOverrideByIdentity({
        ...identityInput(ctx),
        total,
        reason: reason.join(" ").trim() || "管理员调价",
      });
      return settled(ctx, result, "✅ 覆盖结账成功 · 结算账单");
    },
  },
  list: {
    async run(ctx, args) {
      const name = args.join(" ").trim();
      const staff = isStaff(ctx.view, ctx.from);
      const isPrivateChat = ctx.isDirect === true || (ctx.isDirect === undefined && (ctx.channel.startsWith("private:") || ctx.channel.includes(":private:")));
      const hidePrivate = !!ctx.shop.privacy_mode_enabled && !ctx.ignorePrivacyMode && !(staff && isPrivateChat);
      const roster = name ? await ctx.deps.roster.only(name) : await ctx.deps.roster.list();
      if (name && !roster) jsonError(404, `找不到「${name}」`, "ROSTER_TARGET_NOT_FOUND");
      const readonly = isReadonlyForCtx(ctx);
      const staffPlayers: StaffPlayerRef[] | undefined = staff && roster
        ? (() => {
            const seen = new Set<string>();
            const list: StaffPlayerRef[] = [];
            const nowMs = Date.now();
            for (const group of roster.groups) {
              for (const member of group.members) {
                if (seen.has(member.playerId)) continue;
                seen.add(member.playerId);
                const mins = Math.max(0, Math.floor((nowMs - member.since.getTime()) / 60_000));
                const dur = mins >= 60 ? `${Math.floor(mins / 60)}h${mins % 60}m` : `${mins}m`;
                list.push({
                  playerId: member.playerId,
                  displayName: member.displayName || member.playerId,
                  detail: `${group.name} · ${dur}`,
                  inShop: true,
                });
              }
            }
            return list;
          })()
        : undefined;
      const listActions: BotReplyAction[] = staff
        ? [
            { id: "list_refresh", label: "刷新名单", command: name ? `${cmdSlash(ctx, "list")} ${name}` : cmdSlash(ctx, "list"), style: "primary" },
            { id: "list_events", label: "近期动态", command: cmdSlash(ctx, "events") },
            { id: "list_events_leave", label: "刚离店", command: `${cmdSlash(ctx, "events")} 离店` },
            { id: "list_events_refused", label: "异常/被拒", command: `${cmdSlash(ctx, "events")} 异常` },
          ]
        : [
            { id: "list_refresh", label: "刷新名单", command: name ? `${cmdSlash(ctx, "list")} ${name}` : cmdSlash(ctx, "list"), style: "primary" },
            { id: "list_show", label: "设备状态", command: cmdSlash(ctx, "show") },
            { id: "list_table", label: "桌游桌位", command: cmdSlash(ctx, "table.list") },
            ...(!readonly ? [{ id: "list_login", label: "入场打卡", command: cmdSlash(ctx, "login"), style: "primary" as const }] : []),
          ];
      return answer(
        ctx,
        "success",
        rosterMessage(roster!, !!name, { hidePrivate }),
        {
          count: String(roster!.total),
          items: renderRowList(
            ctx,
            "list.item",
            roster!.groups.map((g) => ({
              group: g.name,
              count: String(g.members.length),
              players: g.members.map((m) => (hidePrivate && m.privacyMode ? "匿名玩家" : m.displayName || m.playerId)).join("、"),
            })),
          ),
        },
        {
          markdown: rosterMarkdown(roster!, !!name, { shopName: ctx.shop.name, hidePrivate }),
          actions: listActions,
          ...(staffPlayers?.length ? { staffPlayers } : {}),
        },
      );
    },
  },
  events: {
    staffOnly: true,
    async run(ctx, args) {
      const { filter, limit } = parseEventsArgs(args);
      const { events } = await listShopOperationEvents(ctx.env.DB, ctx.shop.id, {
        names: filter.names,
        limit,
      });
      const eventsCmd = cmdSlash(ctx, "events");
      const filterActions: BotReplyAction[] = [
        { id: "ev_all", label: "全部动态", command: eventsCmd, style: filter.key === "all" ? "primary" : "secondary" },
        { id: "ev_leave", label: "刚离店", command: `${eventsCmd} 离店`, style: filter.key === "leave" ? "primary" : "secondary" },
        { id: "ev_refused", label: "异常/被拒", command: `${eventsCmd} 异常`, style: filter.key === "refused" ? "primary" : "secondary" },
        { id: "ev_list", label: "在店名单", command: cmdSlash(ctx, "list") },
      ];
      if (!events.length) {
        const emptyText = filter.key === "all" ? "近期暂无店铺动态。" : `近期暂无「${filter.label}」动态。`;
        return saying(botMessage(emptyText), {
          markdown: botMessage(`### 📋 近期动态\n筛选：**${filter.label}** · ${emptyText}`),
          actions: filterActions,
        });
      }
      const timeZone = ctx.shop.time_zone || "UTC";
      const fmtTime = (iso: string) => {
        try {
          return new Intl.DateTimeFormat("zh-CN", {
            timeZone,
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          }).format(new Date(iso));
        } catch {
          return iso.slice(11, 16);
        }
      };
      const lines: string[] = [`📋 ${ctx.shop.name} · 近期动态（${filter.label} · 最近 ${events.length} 条）`];
      const eventRows: Array<{ time: string; title: string; summary: string }> = [];
      const staffPlayers: StaffPlayerRef[] = [];
      for (const ev of events) {
        const time = fmtTime(ev.at);
        const label = ev.display?.title || ev.name;
        const playerName = ev.player?.name || ev.player?.id || "";
        const eventKind = classifyEventKind(ev.name);
        let extra = "";
        if (ev.name === "checkout.settled" && typeof ev.payload?.total === "number") {
          extra = ` · ${yuanOf(ev.payload.total as Cents)} ${ctx.view.currencyName}`;
        } else if (ev.name === "wallet.adjusted" && typeof ev.payload?.amount === "number") {
          const sign = ev.payload.amount >= 0 ? "+" : "";
          extra = ` · ${sign}${ev.payload.amount} ${ctx.view.currencyName}`;
        } else if (ev.name.endsWith(".refused")) {
          const reason = attemptReason(ev.payload ?? {});
          if (reason) extra = ` · ${reason}`;
        } else if (ev.name === "session.started") {
          const planName = typeof ev.payload?.planName === "string" ? ev.payload.planName.trim() : "";
          if (planName) extra = ` · ${planName}`;
        }
        lines.push(`${time} ${label}${playerName ? ` · ${playerName}` : ""}${extra}`);
        eventRows.push({
          time,
          title: label,
          summary: [playerName, extra.replace(/^ · /, "")].filter(Boolean).join(" · ") || "-",
        });
        if (ev.player?.id) {
          staffPlayers.push({
            playerId: ev.player.id,
            displayName: ev.player.name || ev.player.id,
            detail: `${time} ${label}${extra}`,
            eventKind,
            ...(eventKind === "leave" ? { inShop: false } : eventKind === "enter" ? { inShop: true } : {}),
          });
        }
      }
      return answer(
        ctx,
        "success",
        botMessage(lines.join("\n")),
        {
          count: String(events.length),
          items: renderRowList(ctx, "events.item", eventRows),
        },
        {
          actions: filterActions,
          staffListHint: `筛选：**${filter.label}** · 最近 **${events.length}** 条`,
          ...(staffPlayers.length ? { staffPlayers } : {}),
        },
      );
    },
  },
  show: {
    async run(ctx, args) {
      const states = ctx.deps.staffQueries.listDeviceStates ? await ctx.deps.staffQueries.listDeviceStates() : [];
      const name = args.join(" ").trim();
      const aliases = (device: (typeof states)[number]) => ((device.metadata as { aliases?: string[] } | null)?.aliases ?? []);
      const shown = name
        ? states.filter((device) => device.deviceId === name || device.label === name
            || aliases(device).some((alias) => alias.trim().toLowerCase() === name.toLowerCase()))
        : states;

      const staff = isStaff(ctx.view, ctx.from);
      const canOn = cmdAccessForCtx(ctx, "on") === "all";
      const offAccess = cmdAccessForCtx(ctx, "off");
      const canOffButton = offAccess === "all" || (offAccess === "staff" && staff);
      const actions: BotReplyAction[] = [];
      if (canOn || canOffButton) {
        const actionable = shown.filter((d) => d.status !== "offline" && (d.state === "on" || d.state === "off")).slice(0, 3);
        for (let idx = 0; idx < actionable.length; idx++) {
          const d = actionable[idx]!;
          const refName = d.label || d.deviceId;
          if (d.state === "off" && canOn) {
            actions.push({
              id: `dev_on_${idx}`,
              label: `开 ${refName}`,
              command: `${cmdSlash(ctx, "on")} ${refName}`,
              style: "primary",
            });
          } else if (d.state === "on" && canOffButton) {
            actions.push({
              id: `dev_off_${idx}`,
              label: `关 ${refName}`,
              command: `${cmdSlash(ctx, "off")} ${refName}`,
              style: "danger",
              adminOnly: offAccess === "staff",
              confirm: { content: `确认关闭「${refName.slice(0, 20)}」电源吗？`, confirmText: "关闭", cancelText: "取消" },
            });
          }
        }
      }
      actions.push({
        id: "dev_refresh",
        label: "刷新状态",
        command: name ? `${cmdSlash(ctx, "show")} ${name}` : cmdSlash(ctx, "show"),
      });
      return answer(
        ctx,
        "success",
        deviceStatesMessage(shown, name),
        {
          count: String(shown.length),
          items: renderRowList(
            ctx,
            "show.item",
            shown.map((d: any) => ({
              device: String(d.label ?? d.deviceId ?? "设备"),
              status: formatDevicePowerLabel(d.state),
              detail: d.state && typeof d.state === "object" && d.state.temperature !== undefined ? `（${d.state.temperature}°C）` : "",
            })),
          ),
        },
        {
          markdown: devicesMarkdown(shown, { shopName: ctx.shop.name, filterName: name }),
          actions,
        },
      );
    },
  },
  库存: {
    async run(ctx, args) {
      const kiosks = await listKiosks(ctx.env.DB, ctx.shop.id, ctx.env.URL_ENCRYPTION_KEY);
      const name = args.join(" ").trim();
      const wanted = name ? kiosks.filter((kiosk) => matchesRef(kiosk.resource, name)) : kiosks;
      if (!wanted.length) return answer(ctx, "empty", botMessage(name ? `没有找到小卖铺「${name}」` : "本店还没有小卖铺"));
      const stockRows = wanted.flatMap((kiosk) =>
        kiosk.products.map((p) => {
          const qty = kiosk.stock[p.id];
          return {
            kiosk: kiosk.resource.name,
            product: p.name,
            stock: qty === undefined ? "不限量" : qty <= 0 ? "已售罄" : String(qty),
          };
        }),
      );
      return answer(
        ctx,
        "success",
        stockMessage(wanted),
        {
          count: String(stockRows.length),
          items: renderRowList(ctx, "库存.item", stockRows),
        },
        {
          markdown: stockMarkdown(wanted, { shopName: ctx.shop.name }),
          actions: [
            { id: "stock_refresh", label: "刷新库存", command: name ? `${cmdSlash(ctx, "shop.stock")} ${name}` : cmdSlash(ctx, "shop.stock"), style: "primary" },
          ],
        },
      );
    },
  },
  补货: {
    staffOnly: true,
    async run(ctx, args) {
      // The chat account is staff; what it may change is what its web account may.
      const staffId = await botStaffId(ctx, "orders.manage");
      if (!staffId) return notice(ctx, "权限不足：没有商品补货权限");
      const kiosks = await listKiosks(ctx.env.DB, ctx.shop.id, ctx.env.URL_ENCRYPTION_KEY);
      const asked = parseRestock(kiosks, args.join(" "));
      if ("problem" in asked) return notice(ctx, asked.problem);
      const { kiosk, product, count } = asked;
      const held = kiosk.stock[product.id];
      // Starting to count limits what can be sold, which is not what adding to it means.
      if (held === undefined) return notice(ctx, `「${product.name}」目前不限量，请先在商家后台给它设置库存数量。`);
      if (held + count > SHOP_STOCK_LIMIT) return notice(ctx, `库存最多记到 ${SHOP_STOCK_LIMIT} 件`);
      await commitStockAdjustment(ctx.deps.repositories.events, {
        operationId: crypto.randomUUID(), resourceId: kiosk.resource.id, resourceName: kiosk.resource.name, staffId, product, adjustment: { add: count },
      });
      const now = (await readShopStock(ctx.env.DB, ctx.shop.id, kiosk.resource.id))[product.id] ?? 0;
      return answer(
        ctx,
        "success",
        botMessage(`✅ ${kiosk.resource.name}「${product.name}」补货 +${count}，现有 ${now} 件`),
        {},
        {
          markdown: botMessage(
            `### 📦 补货完成\n**${kiosk.resource.name}** · ${product.name}\n本次补货 **\`+${count}\`** · 当前剩余 **\`${now} 件\`**`,
          ),
          actions: [{ id: "restock_view", label: "查看库存", command: cmdSlash(ctx, "shop.stock") }],
        },
      );
    },
  },
  麻将列表: {
    async run(ctx) {
      const tables = await Promise.all((await listTables(ctx)).map(async (resource) => {
        const state = await tableState(runtime(ctx), (await loadScannedResource(runtime(ctx), ctx.shop.id, resource.id))!, { playerId: "" });
        return { name: resource.name, aliases: resource.aliases, capacity: state?.capacity ?? 0, seats: state?.seats ?? [] };
      }));
      const canJoin = cmdAccessForCtx(ctx, "table.join") === "all";
      const canLeave = cmdAccessForCtx(ctx, "table.leave") === "all";
      const actions: BotReplyAction[] = [];
      if (tables.length > 0 && (canJoin || canLeave)) {
        if (canJoin) {
          const openTables = tables.filter((t) => t.seats.length < (t.capacity || 4)).slice(0, 3);
          for (let idx = 0; idx < openTables.length; idx++) {
            const t = openTables[idx]!;
            actions.push({
              id: `tbl_join_${idx}`,
              label: `上 ${t.name}`,
              command: `${cmdSlash(ctx, "table.join")} ${t.name}`,
              style: "primary",
            });
          }
        }
        if (canLeave) {
          actions.push({ id: "tbl_leave", label: "离开桌位", command: cmdSlash(ctx, "table.leave"), style: "danger" });
        }
      }
      return answer(
        ctx,
        "success",
        tableListMessage(tables),
        {
          count: String(tables.length),
          items: renderRowList(
            ctx,
            "麻将列表.item",
            tables.map((t: any) => ({
              table: String(t.name ?? "桌游桌"),
              status: t.seats?.length ? (t.seats.some((s: any) => s.playing) ? "游戏中" : "等位中") : "空闲",
              seated: String(t.seats?.length ?? 0),
              capacity: String(t.capacity ?? 4),
              players: t.seats?.length ? `：${t.seats.map((s: any) => s.name || s.playerId).join("、")}` : "",
            })),
          ),
        },
        {
          markdown: tablesMarkdown(tables, { shopName: ctx.shop.name }),
          actions,
        },
      );
    },
  },
  table: join,
  mahjong: join,
  上桌: join,
  下桌: {
    effect: true,
    target: "optional",
    async run(ctx, args) {
      const ref = args.join(" ").trim();
      const named = ref ? await findTable(ctx, ref) : null;
      const player = await ctx.deps.integrationCommands.resolvePlayerByIdentity(identityInput(ctx));
      // The table the player sits at: the one named, or any.
      const candidates = named ? [named] : await Promise.all((await listTables(ctx)).map(async (resource) => (await loadScannedResource(runtime(ctx), ctx.shop.id, resource.id))!));
      for (const table of candidates) {
        const seat = (await tableState(runtime(ctx), table, { playerId: player.id }))?.seats.find((candidate) => candidate.playerId === player.id);
        if (!seat) continue;
        await seatedPlayer(ctx, table.id, false);
        const moved = await moveTable(runtime(ctx), ctx.shop, table, player, { joining: false, onBehalf: true, body: {}, origin: botOrigin(ctx), viewer: { playerId: player.id } });
        const who = await addressee(ctx, player.id);
        const remaining = moved.billing?.remaining ?? [];
        const message = tableLeftMessage({ name: table.name, ...moved.table! }, seat.playing, remaining);
        return answer(
          ctx,
          "success",
          ctx.onBehalf ? forPlayer(who, message) : message,
          {},
          {
            markdown: tableMovedMarkdown({
              shopName: ctx.shop.name,
              joined: false,
              tableName: table.name,
              seated: moved.table!.seats.length,
              capacity: moved.table!.capacity,
              playing: seat.playing,
              remaining,
              who,
              onBehalf: ctx.onBehalf,
            }),
            ...(!ctx.onBehalf
              ? {
                  actions: [
                    { id: "tbl_left_list", label: "桌游桌位", command: cmdSlash(ctx, "table.list") },
                    { id: "tbl_left_bill", label: "预览账单", command: cmdSlash(ctx, "billing") },
                  ],
                }
              : {}),
          },
        );
      }
      return notice(ctx, named ? `你当前不在 ${named.name}。` : "你当前未在任何桌游桌上。");
    },
  },
  lock: {
    effect: true,
    async run(ctx) {
      if (!ctx.view.door) return notice(ctx, "🔑 本店暂不支持通过机器人开门");
      return [await doorCodeSay(ctx, false)];
    },
  },
  on: power("on"),
  off: power("off"),
  // Not limited by read-only mode: it never switches anything on, and the
  // platform only accepts it from an entered player for a device that is on.
  keep: {
    async run(ctx, args) {
      const ref = args.join(" ").trim();
      if (!ref) return notice(ctx, "请指定设备");
      return [await deviceActionSay(ctx, "power.keep", { kind: "facility", ref })];
    },
  },
  coin: {
    effect: true,
    async run(ctx, [ref, rawCount]) {
      if (!ref?.trim()) return notice(ctx, "请指定设备");
      const count = rawCount?.trim() ? Number.parseInt(rawCount, 10) : 1;
      if (!Number.isInteger(count) || count <= 0) return notice(ctx, "数量必须是正整数");
      return [await deviceActionSay(ctx, "coin", { kind: "game_machine", ref: ref.trim() }, { count }, { count })];
    },
  },
  scan: {
    effect: true,
    async run(ctx, args) {
      const ref = args.join(" ").trim();
      if (!ref) return notice(ctx, "请指定设备");
      return [await deviceActionSay(ctx, "aime.scan", { kind: "game_machine", ref }, { provider: "aime" })];
    },
  },
};
botCommands["prism.bind"] = botCommands.bind!;
botCommands["桌游列表"] = botCommands["麻将列表"]!;

/* ------------------------------ running ---------------------------------- */

/** A thrown refusal as the bot is told it: domain errors, route errors and invalid input alike. */
async function refusalOf(error: unknown): Promise<Refusal | null> {
  if (error instanceof PrismDomainError) return { code: error.code, message: error.message, status: domainErrorStatus(error.code) };
  if (error instanceof HTTPException) {
    const body = await error.getResponse().json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    return { code: body?.error?.code ?? "INTERNAL_ERROR", message: body?.error?.message ?? error.message, status: error.status };
  }
  if (error instanceof z.ZodError) return { code: "VALIDATION_FAILED", message: error.issues[0]?.message ?? "", status: 422 };
  return null;
}

/**
 * Run one command: the gates first, then the command, then its words. A
 * refusal is said like any answer; anything else is logged and said as a
 * generic failure, so internal wording never reaches a chat.
 */
export async function runBotCommand(input: BotCommandInput): Promise<Say[]> {
  return (await judgeBotCommand(input)).says;
}

export type BotCommandInput = Omit<BotCommandContext, "who" | "onBehalf"> & { name: string; args: string[]; target?: ChatIdentity };

/**
 * How a command ended, for the bot's history: it ran and was answered, it was
 * refused (by the bot's settings, or by the platform with `code`), or it broke.
 */
export type BotCommandOutcome = { status: "answered" | "refused" | "failed"; code?: string };

/** Commands with `target: "optional"` that take no positional arguments of their own. */
const ZERO_ARG_TARGET_COMMANDS = new Set(["login", "logout", "billing", "wallet", "items", "history"]);

type StaffTargetResolution =
  | { kind: "matched"; identity: ChatIdentity; player: StaffPlayerRef }
  | { kind: "ambiguous"; matches: Array<{ id: string; displayName: string }> }
  | { kind: "not_found" };

/**
 * Resolve a player by exact `players.id` or unique identity name (from `player_identities.names_json`)
 * for staff cross-group/C2C operations when `@mention` is unavailable.
 * Refuses ambiguous duplicate names rather than silently targeting the wrong player.
 */
async function resolveStaffTargetByPrismId(
  db: BotCommandContext["env"]["DB"],
  shopId: string,
  rawRef: string,
  preferredProvider: string,
): Promise<StaffTargetResolution> {
  const ref = rawRef.trim().replace(/^@+/, "").trim();
  if (!ref) return { kind: "not_found" };
  let player = await db
    .prepare(
      `SELECT id
       FROM players
       WHERE shop_id = ? AND id = ?
       LIMIT 1`,
    )
    .bind(shopId, ref)
    .first<{ id: string }>();
  if (!player) {
    const byName = (
      await db
        .prepare(
          `SELECT DISTINCT i.player_id AS id
           FROM player_identities i, json_each(i.names_json) je
           WHERE i.shop_id = ? AND i.names_json IS NOT NULL AND LOWER(CAST(je.value AS TEXT)) = LOWER(?)
           LIMIT 5`,
        )
        .bind(shopId, ref)
        .all<{ id: string }>()
    ).results;
    if (byName.length > 1) {
      const resolvedNames = await resolveShopPlayerDisplayNames(db, shopId, byName.map((r) => r.id));
      return {
        kind: "ambiguous",
        matches: byName.map((row) => ({ id: row.id, displayName: resolvedNames.get(row.id) ?? row.id })),
      };
    }
    player = byName[0] ?? null;
  }
  if (!player) return { kind: "not_found" };
  const [identities, resolvedNames] = await Promise.all([
    db
      .prepare(
        `SELECT provider, subject
         FROM player_identities
         WHERE shop_id = ? AND player_id = ?`,
      )
      .bind(shopId, player.id)
      .all<{ provider: string; subject: string }>(),
    resolveShopPlayerDisplayNames(db, shopId, [player.id]),
  ]);
  const picked =
    identities.results.find((i) => i.provider === preferredProvider) ??
    identities.results.find((i) => i.provider === "web-account") ??
    identities.results[0];
  if (!picked) return { kind: "not_found" };
  const displayName = resolvedNames.get(player.id) ?? player.id;
  return {
    kind: "matched",
    identity: { provider: picked.provider, subject: picked.subject, name: displayName },
    player: { playerId: player.id, displayName },
  };
}

/** Resolve the `StaffPlayerRef` for a target `ChatIdentity` (used to attach deep-link metadata for staff). */
async function resolveStaffPlayerRef(
  db: BotCommandContext["env"]["DB"],
  shopId: string,
  who: ChatIdentity,
): Promise<StaffPlayerRef | null> {
  const row = await db
    .prepare(
      `SELECT p.id
       FROM player_identities i
       JOIN players p ON p.shop_id = i.shop_id AND p.id = i.player_id
       WHERE i.shop_id = ? AND i.provider = ? AND i.subject = ?
       LIMIT 1`,
    )
    .bind(shopId, who.provider, who.subject)
    .first<{ id: string }>();
  if (!row) return null;
  const resolvedNames = await resolveShopPlayerDisplayNames(db, shopId, [row.id]);
  return { playerId: row.id, displayName: resolvedNames.get(row.id) ?? row.id };
}

function extractChannelGroupId(channel: string, provider: string): string | null {
  const trimmed = channel.trim();
  if (!trimmed || trimmed.startsWith("private:")) return null;
  const prefix = `${provider}:`;
  const rest = trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
  if (!rest || rest.startsWith("private:")) return null;
  return rest;
}

/**
 * Extract observed chat names from an incoming bot command's sender (`from`) and
 * optional mentioned target (`target`) for the current channel.
 *
 * - `nickname` (or legacy `name` when distinct from `subject`) -> `default` scope
 * - `groupCard` (when in a group channel) -> `group:<groupId>` scope
 */
export function extractCommandChatNames(
  channel: string,
  from: ChatIdentity,
  target?: ChatIdentity | null,
  isDirect?: boolean,
): ChatName[] {
  const out: ChatName[] = [];
  const collect = (identity: ChatIdentity | null | undefined) => {
    if (!identity) return;
    const names: Record<string, string> = {};
    const explicitNick = chatName(identity.nickname);
    const legacyName = chatName(identity.name);
    const defaultNick = explicitNick ?? (legacyName && legacyName !== identity.subject ? legacyName : null);
    if (defaultNick) names[DEFAULT_IDENTITY_NAME_SCOPE] = defaultNick;
    const card = chatName(identity.groupCard);
    const groupId = card && isDirect !== true ? extractChannelGroupId(channel, identity.provider) : null;
    if (card && groupId) names[groupIdentityNameScope(groupId)] = card;
    if (Object.keys(names).length) {
      out.push({ provider: identity.provider, subject: identity.subject, names });
    }
  };
  collect(from);
  collect(target);
  return out;
}

/** Persist any sender/target names observed on a bot command without blocking Worker replies when `waitUntil` is provided. */
export async function recordCommandChatNames(
  env: Env,
  shopId: string,
  channel: string,
  from: ChatIdentity,
  target?: ChatIdentity | null,
  waitUntil?: (promise: Promise<unknown>) => void,
  isDirect?: boolean,
): Promise<void> {
  const entries = extractCommandChatNames(channel, from, target, isDirect);
  if (!entries.length) return;
  const work = recordChatNames(env, shopId, entries).catch((error) => {
    log.warn("failed to persist observed bot command chat names", {
      event: "bot_command_names_persist_failed",
      shopId,
      channel,
      error,
    });
  });
  if (waitUntil) waitUntil(work);
  else await work;
}

/** `runBotCommand`, also saying how the command ended. */
export async function judgeBotCommand(input: BotCommandInput): Promise<{ says: Say[]; outcome: BotCommandOutcome }> {
  const chatPolicy = resolveBotV2ChatPolicy(input.bot.config, input.channel, input.from.provider);
  if (!chatPolicy.allowed) {
    return { says: [], outcome: { status: "refused", code: "BOT_CHANNEL_FILTERED" } };
  }
  const resolved = resolveBotCommand(input.name, input.bot.config.commands.aliases);
  const runtimeName = resolved?.runtimeKey ?? input.name;
  const ctx: BotCommandContext = {
    ...input,
    name: runtimeName,
    who: input.from,
    onBehalf: false,
    replyTemplates: chatPolicy.templates,
    ...(Object.keys(chatPolicy.buttons).length ? { replyButtons: chatPolicy.buttons } : {}),
    ignorePrivacyMode: chatPolicy.ignorePrivacy,
    effectivePlayerCommands: chatPolicy.playerCommands,
    effectiveCommandAccess: chatPolicy.commandAccess,
    entryPricing: chatPolicy.entryPricing,
  };
  const refused = (says: Say[], code: string) => ({ says, outcome: { status: "refused" as const, code } });
  const command = botCommands[runtimeName];
  if (!command) return refused(notice(ctx, "不支持这个命令"), "BOT_COMMAND_UNKNOWN");

  const cmdAccess: BotCommandAccess = resolved
    ? (chatPolicy.commandAccess[resolved.id] ?? (command.staffOnly ? "staff" : "all"))
    : (command.staffOnly ? "staff" : "all");

  if (cmdAccess === "disabled") {
    return refused(
      notice(ctx, "管理员已在本群停用此命令。", {
        markdown: botMessage("### ℹ️ 本群未开放此命令\n管理员已在本群关闭该命令，如需使用请在店铺网页或前往其他群聊操作。"),
      }),
      "BOT_COMMAND_DISABLED_IN_CHAT",
    );
  }
  const { view, from } = input;
  const staff = isStaff(view, from);
  if (command.staffOnly) {
    if (!view.settings.staffCommands) return refused(notice(ctx, "员工命令未启用"), "BOT_STAFF_COMMANDS_OFF");
    if (!staff) return refused(notice(ctx, "权限不足"), "FORBIDDEN");
  } else if (cmdAccess === "staff" && !staff) {
    if (command.effect) {
      if (resolved?.id === "off" && chatPolicy.commandPreset !== "readonly") {
        return refused(notice(ctx, "关闭失败，权限不足"), "FORBIDDEN");
      }
      const readOnlyText = view.settings.readOnlyNotice || DEFAULT_READ_ONLY_NOTICE;
      const webUrl = shopWebUrl(input.env, input.shop);
      return refused(
        notice(ctx, readOnlyText, {
          markdown: botMessage(`### ℹ️ 当前仅支持查询\n${readOnlyText}`),
          actions: [
            ...(webUrl ? [{ id: "ro_web", label: "打开店铺网页", url: webUrl, style: "primary" as const }] : []),
          ],
        }),
        "BOT_READ_ONLY",
      );
    }
    return refused(notice(ctx, "权限不足，此命令仅限店员使用"), "FORBIDDEN");
  }
  if (command.entry) {
    try {
      const effectivePlanId = await resolveBotEntryPlanId(input.env.DB, input.shop.id, chatPolicy.entryPricing, {
        throwOnDisabledGroup: true,
      });
      if (!effectivePlanId) return refused(answer(ctx, "free", botMessage(RESOURCE_NOT_BILLED_NOTICE)), "RESOURCE_NOT_BILLED");
    } catch (error) {
      if (error instanceof PrismDomainError && error.code === "RESOURCE_GROUP_DISABLED") {
        return refused(answer(ctx, "error", botMessage(error.message)), "RESOURCE_GROUP_DISABLED");
      }
      throw error;
    }
  }
  let who = from;
  let effectiveArgs = input.args;
  let resolvedTargetPlayer: StaffPlayerRef | null = null;
  if (input.target) {
    if (!command.target) return refused(notice(ctx, "这个命令不能代他人操作"), "BOT_TARGET_NOT_ALLOWED");
    // Acting for another player is for staff, and only when the bot's settings allow it.
    if (input.target.provider !== from.provider) return refused(notice(ctx, "请在目标平台使用该命令"), "BOT_TARGET_OTHER_PLATFORM");
    if (!view.settings.staffCommands) return refused(notice(ctx, "员工命令未启用"), "BOT_STAFF_COMMANDS_OFF");
    if (!staff) return refused(notice(ctx, "权限不足"), "FORBIDDEN");
    who = input.target;
  } else if (command.target && staff && view.settings.staffCommands && effectiveArgs.length > 0) {
    // Allow staff in admin groups / C2C to specify target by PRiSM English ID (or @id) when @mention is unavailable.
    const rawFirst = effectiveArgs[0] ?? "";
    const isTableLeaveTargetLookup = runtimeName === "下桌";
    const shouldResolveFirstArg =
      command.target === "required" ||
      ZERO_ARG_TARGET_COMMANDS.has(runtimeName) ||
      rawFirst.startsWith("@") ||
      (runtimeName === "上桌" && effectiveArgs.length >= 2) ||
      isTableLeaveTargetLookup;
    if (shouldResolveFirstArg) {
      const matched = await resolveStaffTargetByPrismId(input.env.DB, input.shop.id, rawFirst, from.provider);
      if (matched.kind === "matched") {
        who = matched.identity;
        resolvedTargetPlayer = matched.player;
        effectiveArgs = effectiveArgs.slice(1);
      } else if (matched.kind === "ambiguous") {
        const cleanRef = rawFirst.replace(/^@+/, "");
        const ids = matched.matches.map((m) => m.id).join(" / ");
        return refused(
          notice(
            ctx,
            `存在多位同名玩家「${cleanRef}」，请改用玩家 ID（如 ${ids}）或在群内 @ 指定`,
            {
              staffPlayers: matched.matches.map((m) => ({
                playerId: m.id,
                displayName: m.displayName,
              })),
              staffListHint: `存在多位同名玩家「${cleanRef}」，请点击下方具体玩家 ID 继续操作`,
            },
          ),
          "PLAYER_AMBIGUOUS",
        );
      } else if (command.target === "required" || ZERO_ARG_TARGET_COMMANDS.has(runtimeName) || rawFirst.startsWith("@")) {
        return refused(notice(ctx, `找不到玩家「${rawFirst.replace(/^@+/, "")}」`), "PLAYER_NOT_FOUND");
      }
    }
  } else if (command.target === "required") {
    return refused(notice(ctx, "请指定玩家"), "BOT_TARGET_REQUIRED");
  }
  ctx.who = who;
  ctx.onBehalf = who !== from;
  try {
    const says = await command.run(ctx, effectiveArgs);
    if (staff && ctx.onBehalf && says.length > 0 && !says[says.length - 1]!.staffPlayer) {
      const targetRef = resolvedTargetPlayer ?? await resolveStaffPlayerRef(input.env.DB, input.shop.id, who);
      if (targetRef) {
        says[says.length - 1] = { ...says[says.length - 1]!, staffPlayer: targetRef };
      }
    }
    return { says, outcome: { status: "answered" } };
  } catch (error) {
    const refusal = await refusalOf(error);
    if (!refusal || refusal.status >= 500) {
      log.error(`bot command ${input.name} failed`, { event: "bot_command_failed", shopId: input.shop.id, botId: input.bot.id, command: input.name, error });
      if (!refusal) return { says: answer(ctx, "error", botMessage(GENERIC_FAILURE)), outcome: { status: "failed" } };
    }
    const checkInUrl = `${(input.env.APP_ORIGIN ?? "").replace(/\/+$/, "")}/t/${encodeURIComponent(input.shop.public_id)}`;
    const webUrl = shopWebUrl(input.env, input.shop);
    const errorActions: BotReplyAction[] = [];
    if (refusal.code === "PLAYER_IDENTITY_NOT_FOUND") {
      if (ctx.onBehalf) {
        return {
          says: answer(
            ctx,
            "error",
            botMessage("该玩家尚未绑定账号，请先让对方前往店铺网页绑定。"),
            {},
            {
              markdown: botMessage(`### 💡 对方尚未绑定账号\n该玩家尚未绑定账号，请先让对方前往店铺网页绑定。`),
              customMarkdown: true,
            },
          ),
          outcome: { status: "refused", code: refusal.code },
        };
      }
      if (webUrl) errorActions.push({ id: "err_bind_web", label: "网页自助绑定", url: webUrl, style: "primary" });
      errorActions.push({ id: "err_list", label: "在店名单", command: cmdSlash(ctx, "list") });
    } else if (refusal.code === "INSUFFICIENT_BALANCE") {
      if (webUrl) errorActions.push({ id: "err_recharge", label: "前往网页充值", url: webUrl, style: "primary" });
      errorActions.push({ id: "err_wallet", label: "钱包余额", command: cmdSlash(ctx, "wallet") });
    } else if (refusal.code.startsWith("LOCATION_")) {
      if (webUrl) errorActions.push({ id: "err_checkin", label: "前往网页校验", url: webUrl, style: "primary" });
    }
    return {
      says: answer(
        ctx,
        "error",
        errorReply(input.name, effectiveArgs, refusal, checkInUrl),
        {},
        {
          markdown: errorMarkdown(input.name, effectiveArgs, refusal, checkInUrl, { shopName: input.shop.name }),
          ...(errorActions.length ? { actions: errorActions } : {}),
        },
      ),
      outcome: refusal.status >= 500 ? { status: "failed", code: refusal.code } : { status: "refused", code: refusal.code },
    };
  } finally {
    await recordCommandChatNames(input.env, input.shop.id, input.channel, input.from, input.target, input.waitUntil, input.isDirect);
  }
}

/** Commands whose argument is a secret someone could use again: never kept. */
const SECRET_ARGUMENTS = new Set(["bind", "prism.bind", "redeem"]);

/**
 * What the bot's history keeps of a command: what was said, by whom, for whom,
 * where, and how it ended. A binding or gift code is not kept.
 */
export function botCommandRecord(
  frame: { name: string; args: readonly string[]; from: ChatIdentity; target?: ChatIdentity; channel: string; groupName?: string },
  outcome: BotCommandOutcome,
  options?: { aliases?: BotCommandAliasMap | null },
): Record<string, unknown> {
  const identity = (who: ChatIdentity) => ({ provider: who.provider, subject: who.subject, ...(who.name ? { name: who.name } : {}) });
  const args = frame.args.filter((arg) => arg.trim());
  const canonicalId = resolveBotCommand(frame.name, options?.aliases)?.id;
  const isSecret = SECRET_ARGUMENTS.has(frame.name) || (canonicalId !== undefined && SECRET_ARGUMENTS.has(canonicalId));
  return {
    command: frame.name,
    args: isSecret ? args.map(() => "***") : args,
    from: identity(frame.from),
    ...(frame.target ? { target: identity(frame.target) } : {}),
    channel: frame.channel,
    ...(frame.groupName ? { groupName: frame.groupName } : {}),
    outcome: outcome.status,
    ...(outcome.code ? { code: outcome.code } : {}),
  };
}
