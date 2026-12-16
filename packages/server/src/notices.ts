/**
 * What a player is told, and how. One table keyed by error or outcome code, so
 * the wording, its language and whether it interrupts are decided here rather
 * than in each client: a new case needs a server change, not an App Clip review.
 *
 * `display` is the important choice:
 * - `dialog` requires acknowledgement, a decision, or permission.
 * - `inline` uses `presentation` to distinguish status, field, control and toast.
 *   Older clients can continue showing it beside the action.
 * - `none` shows nothing; the client only runs `flow`.
 *
 * `level` is what kind of news it is, and there are only two kinds:
 * - `info` (and `success`, the same kind with a tick): the state of things or
 *   what to do next. Nothing went wrong. Its lifetime follows its presentation.
 * - `error`: what the player asked for did not happen. When attached to a field or status, it stays until
 *   the player acts again. Presentation and severity are independent.
 *
 * `flow` names one of a few behaviours every client has built in.
 */
import type { PageNotice } from "@prism/page-protocol";

export type NoticeLevel = "success" | "info" | "error";
export type NoticePresentation = "page" | "status" | "field" | "control" | "toast";
export type NoticeDisplay = "dialog" | "inline" | "none";
/** expired: the QR session is gone, scan again. refresh: reload the page state. signin: sign in again. */
export type NoticeFlow = "none" | "expired" | "refresh" | "signin";
export type NoticeAction = { kind: "dismiss" | "retry"; label: string };

export type Notice = PageNotice;

export type Locale = "zh" | "en";
export type NoticeAudience = "player" | "merchant" | "shared";

type Text = { zh: string; en: string };
type Entry = {
  body: Text;
  title?: Text;
  level?: NoticeLevel;
  display?: NoticeDisplay;
  presentation?: NoticePresentation;
  flow?: NoticeFlow;
  /** Offer a retry; a client without a way to retry shows only the dismiss button. */
  retry?: boolean;
  fieldId?: string;
  action?: "refresh" | "settings";
};

const t = (zh: string, en: string): Text => ({ zh, en });

/**
 * 面向所有用户（玩家端与商家后台共用）的通用提示：
 * 登录态、账号状态、限流、网络/操作冲突等。
 */
const SHARED_NOTICES: Record<string, Entry> = {
  CLIENT_NETWORK_ERROR: { presentation: "toast", body: t("网络连接失败", "Network connection failed."), level: "error" },
  CLIENT_OPERATION_FAILED: { presentation: "toast", body: t("操作失败", "Something went wrong."), level: "error" },
  AUTHENTICATION_REQUIRED: { body: t("请先登录", "Please sign in."), display: "none", flow: "signin" },
  UNAUTHORIZED: { body: t("请先登录", "Please sign in."), display: "none", flow: "signin" },
  ACCOUNT_BANNED: { presentation: "page", title: t("账号已停用", "Account suspended"), body: t("这个账号暂时无法使用，如有疑问请联系店员", "This account cannot be used for now. Please ask the staff.") },
  ACCESS_RESTRICTED: { presentation: "status", body: t("当前无法进行此操作，如有疑问请联系店员", "This cannot be done right now. Please ask the staff.") },
  RATE_LIMITED: { display: "dialog", title: t("操作过于频繁", "Too many attempts"), body: t("操作过于频繁，请稍后再试", "Too many attempts. Please wait a moment."), level: "info" },
  OPERATION_PENDING: { display: "none", flow: "none", body: t("", ""), level: "info" },
  OPERATION_IN_PROGRESS: { display: "none", flow: "none", body: t("", ""), level: "info" },
  OPERATION_CONFLICT: { presentation: "toast", body: t("操作已失效，请刷新页面后重试", "This action is no longer valid. Refresh and try again."), level: "error", display: "inline" },
};

/**
 * 面向玩家（Player-facing）的提示：
 * 严禁出现后台配置项、系统架构、开发/接口术语（如“配置”“校验”“后台”“入场版本”“请求编号”“资源”等）。
 */
const PLAYER_NOTICES: Record<string, Entry> = {
  // Location & session lifecycle
  LOCATION_UNAVAILABLE: { presentation: "toast", body: t("定位获取失败，请重试", "Could not get location. Retry."), level: "error" },
  LOCATION_REQUIRED: { display: "dialog", action: "settings", title: t("需要定位", "Location needed"), body: t("此操作需要获取当前位置，请允许定位", "This needs your location. Please allow location access."), level: "error", retry: true },
  LOCATION_LOW_ACCURACY: { presentation: "toast", body: t("定位精度不足，请重试", "Location not precise enough. Retry."), level: "error", display: "inline" },
  LOCATION_OUT_OF_RANGE: { presentation: "status", body: t("不在店铺范围内", "Not within the shop area."), level: "error", display: "inline" },
  LOCATION_STILL_INSIDE: { presentation: "status", body: t("请离开店铺定位范围后再结账", "Please leave the shop before checking out."), level: "info", display: "inline" },
  TICKET_EXPIRED: { title: t("本次会话已失效", "This session has expired"), body: t("请重新碰一下 NFC 或重新扫描二维码。", "Tap the NFC tag or scan the QR code again."), display: "none", flow: "expired" },
  PLATFORM_BINDING_REQUIRED: { body: t("请先绑定平台身份", "Please link your platform account first."), display: "none", flow: "refresh" },
  BINDING_PROVIDER_NOT_ALLOWED: {
    presentation: "status",
    body: t("当前店铺要求绑定指定平台身份，请使用指定平台机器人发送绑定码", "This shop requires linking a specific platform identity. Send the code to the designated bot."),
    level: "error",
    display: "inline",
  },
  BINDING_PROVIDER_ALREADY_BOUND: {
    presentation: "status",
    body: t("该平台身份已绑定，请在网页查看仍需绑定的其他平台", "This platform identity is already linked. Check the web page for the remaining required platform."),
    level: "info",
    display: "inline",
  },
  PLAYER_IDENTITY_NOT_FOUND: { presentation: "status", body: t("未找到你的店内记录，请联系店员登记后再绑定", "No shop record found for your account. Please ask the staff to register you before linking."), level: "error", display: "inline" },
  CHECKIN_REQUIRED: { body: t("请先确认入场", "Please check in first."), display: "none", flow: "refresh" },
  CHECKIN_CONSENT_REQUIRED: { presentation: "field", fieldId: "consent", body: t("请确认入场计费规则", "Please accept the billing rules first."), level: "info", display: "inline" },

  // Membership, balance & checkout
  PLAYER_DISABLED: { presentation: "page", title: t("无法使用", "Not available"), body: t("你在本店的玩家资格已停用，请联系店员", "Your membership at this shop is suspended. Please ask the staff.") },
  PLAYER_NOT_ACTIVE: { presentation: "page", title: t("无法使用", "Not available"), body: t("你在本店的玩家资格已停用，请联系店员", "Your membership at this shop is suspended. Please ask the staff.") },
  INSUFFICIENT_BALANCE: { display: "dialog", title: t("余额不足", "Insufficient balance"), body: t("余额不足，请充值后再结账，计费会继续", "Not enough balance. Top up and check out again; billing continues."), level: "error" },
  PLAYER_HAS_NO_UNSETTLED_SESSIONS: { presentation: "toast", flow: "refresh", body: t("没有需要结账的场次", "Nothing to check out."), level: "info", display: "inline" },
  ACTIVE_SESSION_NOT_FOUND: { presentation: "toast", flow: "refresh", body: t("没有进行中的场次", "No visit in progress."), level: "info", display: "inline" },
  PRICING_STATE_REVISION_MISMATCH: { presentation: "toast", flow: "refresh", body: t("计费信息已变化，请查看最新价格后重新确认。", "Pricing has changed. Review the updated price and confirm again."), level: "info", display: "inline" },
  SESSION_NOT_ACTIVE: { presentation: "toast", flow: "refresh", body: t("这个场次已经结束", "This visit has ended."), level: "info", display: "inline" },
  // Why a scanned device cannot bill now: shown in place of its pricing rules. Each is the shop's to fix.
  PRICING_PLAN_NOT_FOUND: { presentation: "status", body: t("暂时无法开始计费，请联系店员", "Billing cannot start right now. Please ask the staff."), level: "error", display: "inline" },
  PRICING_PLAN_NOT_STARTABLE: { presentation: "status", body: t("暂时无法开始计费，请联系店员", "Billing cannot start right now. Please ask the staff."), level: "error", display: "inline" },
  PRICING_REQUIREMENT_UNAVAILABLE: { presentation: "status", body: t("暂时无法开始计费，请联系店员", "Billing cannot start right now. Please ask the staff."), level: "error", display: "inline" },
  PRICING_RELATION_UNKNOWN_TARGET: { presentation: "status", body: t("暂时无法开始计费，请联系店员", "Billing cannot start right now. Please ask the staff."), level: "error", display: "inline" },
  PRICING_RELATION_CONTRADICTION: { presentation: "status", body: t("暂时无法开始计费，请联系店员", "Billing cannot start right now. Please ask the staff."), level: "error", display: "inline" },
  PRICING_RELATION_CYCLE: { presentation: "status", body: t("暂时无法开始计费，请联系店员", "Billing cannot start right now. Please ask the staff."), level: "error", display: "inline" },
  DEVICE_CONFIGURATION_REQUIRED: { presentation: "status", body: t("桌游计费暂未开放，请联系店员", "Tabletop billing is not available yet. Please ask the staff."), level: "error", display: "inline" },
  PRICING_CONFIG_NOT_IN_RELEASE: { presentation: "status", body: t("店铺计费规则已更新，请先结账后再重新入场", "The shop's pricing rules have been updated. Please check out and check in again."), level: "error", display: "inline" },

  // Self-service top-up, receipts & redeem codes
  PAYMENT_PROOF_INCOMPLETE: { display: "dialog", title: t("请重新上传凭证", "Please upload another receipt"), body: t("请上传清晰完整的支付详情截图，需同时显示金额、收款方、完整订单号及支付日期和时间", "Upload a clear, complete payment details screenshot showing the amount, recipient, full order number, and payment date and time."), level: "info" },
  PAYMENT_PROOF_AMOUNT_MISMATCH: { display: "dialog", title: t("付款金额对不上", "Payment amounts don't add up"), body: t("各张凭证的金额相加需等于应付合计。分几笔付款时请上传每一笔的支付详情截图，同一笔付款只需上传一次；金额付错请联系店铺 staff", "The receipts must add up to the total. Upload one payment details screenshot for each transfer, each only once. If you paid the wrong amount, contact the shop staff."), level: "info" },
  INVALID_PAYMENT_PROOF: { display: "dialog", title: t("凭证审核未通过", "Receipt verification failed"), body: t("请联系店铺 staff", "Please contact the shop staff."), level: "error" },
  GIFT_CART_CHANGED: { display: "dialog", body: t("购物车或价格已变化，请核对合计后重新提交", "Your cart or its prices changed. Check the total and submit again."), level: "info" },
  GIFT_CART_EMPTY: { display: "dialog", body: t("购物车是空的", "Your cart is empty."), level: "info" },
  REDEEM_CODE_NOT_FOUND: { body: t("兑换码无效", "This code is not valid."), level: "error", display: "dialog" },
  REDEEM_CODE_EXPIRED: { display: "dialog", body: t("兑换码已过期", "This code has expired."), level: "error" },
  REDEEM_CODE_NOT_ACTIVE: { display: "dialog", body: t("兑换码尚未生效", "This code is not active yet."), level: "info" },
  REDEEM_CODE_MAX_USE_REACHED: { display: "dialog", body: t("兑换码已被领完", "This code has reached its redemption limit."), level: "info" },
  INVALID_REDEEM_CODE: { body: t("兑换码无效", "This code is not valid."), level: "error", display: "dialog" },
  PRESENT_ONCE_PER_PLAYER_REDEEMED: { display: "dialog", body: t("您已经领取过了", "You have already claimed this."), level: "info" },
  PRESENT_GRANT_LIMIT_REACHED: { display: "dialog", body: t("您已达到领取上限", "You have reached the per-player limit."), level: "info" },
  PRESENT_NOT_AVAILABLE: { display: "dialog", body: t("该项目暂时无法使用", "This item is not available right now."), level: "info" },
  PRESENT_NOT_ACTIVE: { display: "dialog", body: t("兑换码已失效", "This code is no longer valid."), level: "error" },
  PRESENT_EXPIRED: { display: "dialog", body: t("兑换码已过期", "This code has expired."), level: "error" },

  // Devices, cards, coins, games & door
  POWER_WAIT_TIMEOUT: { presentation: "toast", body: t("未检测到开机，请重试", "Power-on was not detected. Please try again."), level: "error" },
  DEVICE_UNAVAILABLE: { presentation: "page", body: t("设备连接失败，请联系店员", "Could not reach the device. Please ask the staff."), retry: true },
  DEVICE_DISABLED: { presentation: "page", body: t("当前设备已停用", "This device is disabled.") },
  DEVICE_NOT_FOUND: { presentation: "page", body: t("没有找到对应设备", "Device not found.") },
  DEVICE_ACTION_UNSUPPORTED: { presentation: "status", body: t("这里不支持此操作", "This cannot be done here.") },
  RESOURCE_NOT_BILLED: { display: "none", flow: "refresh", level: "info", body: t("这里不计费，无需确认", "This is free to use; there is nothing to confirm.") },
  DEVICE_RESULT_UNKNOWN: { display: "none", flow: "refresh", body: t("", ""), level: "info" },
  DEVICE_POWER_OFF: { presentation: "control", body: t("请先开机", "Turn the machine on first."), level: "info", display: "inline" },
  COIN_COOLDOWN: { presentation: "control", body: t("请稍后再投币", "Please wait before adding another coin."), level: "info", display: "inline" },
  COIN_CABINET_FULL: { presentation: "control", body: t("达到机台投币上限", "Coin limit reached"), level: "info", display: "inline" },
  CARD_NOT_FOUND: { presentation: "control", body: t("卡片不可用", "Card unavailable."), level: "error", display: "inline" },
  MANUAL_CARD_ADD_DISABLED: { presentation: "status",
    body: t(
      "已关闭手动输入卡号添加卡片，请去 MuNET 添加卡片或在店铺内使用读卡器添加卡片",
      "Manual card entry is disabled. Add a card in MuNET or tap a card on a store card reader.",
    ),
    level: "info",
    display: "inline",
  },
  // Outcomes of a swipe, sent with a successful response and shown on the card
  // row, one short part each. The coin after a swipe is a side effect: whatever
  // happens to it, it never interrupts the swipe.
  CARD_NOT_READ: { presentation: "control", body: t("登录失败", "Sign-in failed"), level: "error", display: "inline" },
  CARD_SENT: { presentation: "control", body: t("已刷卡", "Card sent"), level: "success", display: "inline" },
  COIN_SENT: { presentation: "control", body: t("已投币", "Coin added"), level: "success", display: "inline" },
  COIN_SKIPPED: { presentation: "control", body: t("投币冷却中", "Coin cooling down"), level: "info", display: "inline" },
  COIN_FAILED: { presentation: "control", body: t("投币失败", "Coin failed"), level: "error", display: "inline" },
  COIN_UNKNOWN: { display: "none", flow: "none", body: t("", ""), level: "info" },
  GAME_SWITCHING: { presentation: "toast", body: t("正在切换游戏", "Switching games"), level: "success", display: "inline" },
  GAME_TEXT_SENT: { presentation: "toast", body: t("已发送到机台", "Sent to the machine"), level: "success", display: "inline" },
  GAME_CHANGED: { presentation: "toast", flow: "refresh", body: t("机台上的游戏已经变了，请重新操作", "The game on the machine has changed. Please try again."), level: "info", display: "inline" },
  GAME_NOT_AVAILABLE: { presentation: "toast", flow: "refresh", body: t("现在无法启动这个游戏", "This game cannot be started right now."), level: "info", display: "inline" },
  GAME_CONTROL_UNAVAILABLE: { presentation: "toast", flow: "refresh", body: t("机台暂时无法操作，请稍后再试", "The machine cannot be controlled right now."), level: "info", display: "inline" },
  DOOR_CODE_FAILED: { presentation: "toast", body: t("开门密码获取失败，请重试", "Could not get the door code. Retry."), level: "error", display: "inline" },
  PLAYER_OPTIONS_SAVED: { presentation: "toast", body: t("已保存选项", "Options saved"), level: "success", display: "inline" },
  PLAYER_OPTION_FORBIDDEN: { presentation: "status", body: t("无权修改该选项", "You cannot access or change that option."), level: "error", display: "inline" },
  PRIVACY_MODE_DISABLED: { presentation: "status", body: t("店铺未启用隐私模式", "Privacy mode is disabled for this shop."), level: "error", display: "inline" },
};

/**
 * 面向店主 / 店员（Merchant / Staff-facing）的提示：
 * 后台表单校验、兑换码管理、OAuth 店铺授权管理等。
 */
const MERCHANT_NOTICES: Record<string, Entry> = {
  REDEEM_CODE_ALREADY_EXISTS: { presentation: "field", body: t("该兑换码已存在，请换一个", "This redeem code already exists."), level: "error", display: "inline" },
  INVALID_REDEEM_CODE_PREFIX: { presentation: "field", body: t("前缀最多 24 个字符且不能包含空格", "Prefix must be up to 24 characters with no spaces."), level: "error", display: "inline" },
  INVALID_REDEEM_CODE_WINDOW: { presentation: "field", body: t("到期时间必须晚于生效时间", "Expiry time must be after activation time."), level: "error", display: "inline" },
  INVALID_REDEEM_CODE_MAX_USE_COUNT: { presentation: "field", body: t("可用次数必须是大于 0 的整数", "Max uses must be a positive integer."), level: "error", display: "inline" },
  OAUTH_AUTHORIZATION_NOT_FOUND: { presentation: "status", body: t("没有找到这个 OAuth 授权会话", "OAuth authorization session not found."), level: "error", display: "inline" },
  OAUTH_SESSION_INACTIVE: { presentation: "status", body: t("该 OAuth 会话已失效，无法修改权限", "This OAuth session is inactive and cannot be modified."), level: "error", display: "inline" },
  OAUTH_PERMISSION_EXCEEDS_GRANT: { presentation: "status", body: t("所选权限超出了该应用的原始授权范围", "Selected permissions exceed the original grant scope."), level: "error", display: "inline" },
  OAUTH_OFFLINE_ACCESS_CANNOT_REENABLE: { presentation: "status", body: t("无法为未开启或已关闭续期的会话重新开启后台续期，请重新授权", "Background renewal cannot be re-enabled on this session; authorize the client again."), level: "error", display: "inline" },
  OAUTH_PERMISSION_REQUIRED: { presentation: "status", body: t("至少需要保留一项权限", "At least one permission must stay selected."), level: "error", display: "inline" },
  OAUTH_WRITE_ROLE_REQUIRED: { presentation: "status", body: t("所选店铺中均无写入权限，无法授予写权限", "None of the selected shops allow write permissions for your account."), level: "error", display: "inline" },
  OAUTH_SHOP_REQUIRED: { presentation: "status", body: t("至少需要保留一个授权店铺", "At least one shop must remain authorized."), level: "error", display: "inline" },
  OAUTH_SHOP_FORBIDDEN: { presentation: "status", body: t("包含无权管理的店铺，无法授权", "One or more selected shops cannot be authorized by your account."), level: "error", display: "inline" },
};

const AUDIENCE_TABLES: Record<NoticeAudience, Record<string, Entry>> = {
  shared: SHARED_NOTICES,
  player: PLAYER_NOTICES,
  merchant: MERCHANT_NOTICES,
};

const CATALOG: Record<string, Entry> = {
  ...SHARED_NOTICES,
  ...PLAYER_NOTICES,
  ...MERCHANT_NOTICES,
};

export function noticeCodes(): string[] { return Object.keys(CATALOG); }

export function noticeCodesByAudience(audience: NoticeAudience): string[] {
  return Object.keys(AUDIENCE_TABLES[audience]);
}

export function noticeAudience(code: string): NoticeAudience | undefined {
  if (Object.hasOwn(PLAYER_NOTICES, code)) return "player";
  if (Object.hasOwn(MERCHANT_NOTICES, code)) return "merchant";
  if (Object.hasOwn(SHARED_NOTICES, code)) return "shared";
  return undefined;
}

const GENERIC: Entry = { presentation: "toast", body: t("操作失败", "Something went wrong."), retry: true };
const DISMISS: Text = t("知道了", "OK");
const RETRY: Text = t("重试", "Retry");
const CJK = /[\u3400-\u9fff]/;

/** The player's language from `Accept-Language`; Chinese unless English comes first. */
export function requestLocale(header: string | null | undefined): Locale {
  const first = (header ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  return first.startsWith("en") ? "en" : "zh";
}

export function hasNotice(code: string): boolean {
  return Object.hasOwn(CATALOG, code);
}

function build(code: string, entry: Entry, locale: Locale, body?: string): Notice {
  const display = entry.display ?? (entry.presentation ? "inline" : "dialog");
  const level = entry.level ?? "error";
  const duration = level === "success" ? 3000 : level === "info" ? 4000 : 5000;
  const persistent = display !== "inline" || entry.presentation === "page" || entry.presentation === "status" || entry.presentation === "field"
    || entry.presentation === "control" && level === "error";
  return {
    code,
    level,
    durationMs: persistent ? null : duration,
    controlDurationMs: duration,
    display,
    ...(display === "inline" ? { presentation: entry.presentation ?? "status" as const } : {}),
    flow: entry.flow ?? "none",
    title: entry.title?.[locale] ?? null,
    body: body ?? entry.body[locale],
    ...(entry.fieldId ? { fieldId: entry.fieldId } : {}),
    actions: display === "dialog"
      ? [{ kind: "dismiss", label: DISMISS[locale] }, ...(entry.action ? [{ kind: entry.action, label: entry.action === "refresh" ? t("刷新状态", "Refresh status")[locale] : t("前往设置", "Open settings")[locale] }] : entry.retry ? [{ kind: "retry" as const, label: RETRY[locale] }] : [])]
      : entry.presentation === "page" ? [{ kind: "refresh", label: t("刷新", "Refresh")[locale] }] : [],
  };
}

/** A notice for a known code, e.g. a swipe outcome. */
export function notice(code: string, locale: Locale): Notice {
  return build(code, CATALOG[code] ?? GENERIC, locale);
}

/**
 * The notice for an error response. A known code uses the table. Otherwise a
 * message already written for players (Chinese text from a route) is kept and
 * shown inline, since a route rejects what the player just tried by rule; a
 * case that must interrupt goes in the table. Anything else — a developer
 * message, a server fault — becomes the generic text, so internal wording
 * never reaches a player.
 */
export function errorNotice(input: { code: string; message: string; status: number }, locale: Locale): Notice {
  const entry = CATALOG[input.code];
  if (entry) return build(input.code, entry, locale);
  if (input.status < 500 && CJK.test(input.message)) return build(input.code, { body: t(input.message, input.message), level: "error", display: "inline", presentation: "status" }, locale);
  return build(input.code, GENERIC, locale);
}

/** Preloaded instructions remain available when location or the network fails on the client. */
export function clientNotices(locale: Locale): Record<string, Notice> {
  return Object.fromEntries([
    "TICKET_EXPIRED", "LOCATION_REQUIRED", "LOCATION_UNAVAILABLE", "CLIENT_NETWORK_ERROR", "CLIENT_OPERATION_FAILED",
    "DEVICE_RESULT_UNKNOWN", "OPERATION_PENDING", "OPERATION_IN_PROGRESS", "INSUFFICIENT_BALANCE", "RATE_LIMITED", "POWER_WAIT_TIMEOUT",
  ].map((code) => [code, notice(code, locale)]));
}
