/**
 * What a shop's bot answers its commands with, written here so new wording
 * needs no bot release. Each reply is a `BotMessage` built from the same view
 * the route returns; the bot only names the players in it as its chat knows
 * them. A bot that predates `message` formats the view itself.
 *
 * Times are shown at the shop's clock: the views carry UTC instants, which
 * the API boundary would otherwise convert only in the JSON, not in the words.
 */
import {
  botMessage,
  renderBotReplyTemplate,
  formatOffsetTimestamp,
  normalizeBotReplyChannel,
  resolveBotReplyTarget,
  type BotMessage,
  type BotMessagePlayer,
  type BotReplyGroup,
  type ResolvedBotReplyTarget,
} from "@prism/core";

export { normalizeBotReplyChannel, resolveBotReplyTarget, type BotReplyGroup, type ResolvedBotReplyTarget };

type R = Record<string, any>;

/**
 * Who a command was for: the player, and the chat identity it named. An
 * announcement has no such identity and names the player alone.
 */
export type Addressee = { player: BotMessagePlayer | null; provider?: string; subject?: string };

/** `玩家名（provider:subject）`, as a bot names whom it acted for. */
function reference(who: Addressee): Array<string | BotMessagePlayer> {
  const name = who.player ?? "未知昵称";
  return who.provider && who.subject ? [name, `（${who.provider}:${who.subject}）`] : [name];
}

/* ------------------------------- numbers --------------------------------- */

function toNumber(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value;
  const parsed = Number.parseFloat(String(value).trim());
  return Number.isNaN(parsed) ? 0 : parsed;
}

const amount = (value: unknown) => String(toNumber(value));

function duration(minutes: number): string {
  const total = Math.floor(minutes);
  return total >= 60 ? `${Math.floor(total / 60)}小时${total % 60}分钟` : `${total}分钟`;
}

/* -------------------------------- times ---------------------------------- */

function clock(timeZone: string) {
  const local = (value: unknown): string | null => {
    if (typeof value !== "string" || !value || Number.isNaN(Date.parse(value))) return null;
    return formatOffsetTimestamp(value, timeZone);
  };
  const offset = (value: unknown) => `UTC${local(value)?.match(/[+-]\d{2}:\d{2}$/)?.[0] ?? "+00:00"}`;
  return {
    hm: (value: unknown) => local(value)?.slice(11, 16) ?? "—",
    md: (value: unknown) => local(value)?.slice(5, 10) ?? "—",
    offset,
    dateTime: (value: unknown) => {
      const text = local(value);
      return text ? `${text.slice(0, 10).replaceAll("-", "/")} ${text.slice(11, 19)}（${offset(value)}）` : value ? "时间无效" : "永不过期";
    },
  };
}

/* ------------------------------- receipts -------------------------------- */

/** What the shop's default plan is called when a session names no plan. */
const DEFAULT_PLAN_LABEL = "入场计费";

const adjustmentKey = (adjustment: R) => (adjustment?.id ? `id:${adjustment.id}` : JSON.stringify([adjustment?.source ?? "", adjustment?.label ?? "", toNumber(adjustment?.amount)]));

const isPricingCap = (adjustment: R) =>
  adjustment?.pricingCapHistory != null || String(adjustment?.source ?? "").startsWith("time.cap:") || String(adjustment?.id ?? "").startsWith("time-cap:");

/** A settled checkout (`toPlayerCheckoutResultView`) in the shape of a preview, to word both alike. */
export function settledAsPreview(result: R): R {
  const checkoutKeys = new Set((result.checkoutAdjustments as R[]).map(adjustmentKey));
  const capKeys = new Set((result.pricingCapAdjustments as R[]).map(adjustmentKey));
  return {
    settlementPreview: { playerId: result.playerSettlement.playerId, subtotal: result.playerSettlement.subtotal, total: result.playerSettlement.total },
    sessionPreviews: (result.settlements as R[]).map((record) => {
      const s = record.settlement;
      const adjustments = (record.adjustments as R[]).filter((adjustment) => {
        const key = adjustmentKey(adjustment);
        return !checkoutKeys.has(key) && !capKeys.has(key) && !isPricingCap(adjustment);
      });
      const subtotal = toNumber(s.subtotal);
      return {
        label: s.label, startedAt: s.startedAt, endedAt: s.endedAt, status: "closed",
        total: subtotal + adjustments.reduce((sum, adjustment) => sum + toNumber(adjustment.amount), 0),
        adjustments,
      };
    }),
    checkoutAdjustments: result.checkoutAdjustments,
    pricingCapAdjustments: result.pricingCapAdjustments,
    globalCapWindows: result.globalCapWindows,
    wallet: result.wallet,
  };
}

/**
 * A bill: `preview` is what checking out now would charge, otherwise what was
 * charged (`settledAsPreview`).
 */
export function receiptMessage(view: R, options: { title: string; preview: boolean; currency: string; who: Addressee; timeZone: string; now?: Date }): BotMessage {
  const { currency, preview: isPreview } = options;
  const time = clock(options.timeZone);
  const preview = view.settlementPreview;
  const sessions = (view.sessionPreviews ?? []) as R[];
  const checkoutAdjustments = (view.checkoutAdjustments ?? []) as R[];
  const capAdjustments = (view.pricingCapAdjustments ?? []) as R[];
  const balanceBefore = toNumber(view.wallet?.balanceBefore);
  const balanceAfter = toNumber(view.wallet?.balanceAfter);
  const nowIso = (options.now ?? new Date()).toISOString();
  const lines: string[] = [];
  const head = [`${options.title}\n玩家：`, ...reference(options.who)];
  const done = () => botMessage(...head, lines.length ? `\n${lines.join("\n")}` : "");

  const charged = sessions.some((session) => toNumber(session.total) !== 0);
  const adjusted = checkoutAdjustments.some((adjustment) => toNumber(adjustment.amount) !== 0)
    || sessions.some((session) => ((session.adjustments ?? []) as R[]).some((adjustment) => toNumber(adjustment.amount) !== 0));
  if (!charged && !adjusted) {
    lines.push("", "本次未产生费用", `余额：${amount(isPreview ? balanceBefore : balanceAfter)}${currency}`);
    return done();
  }

  const valid = (value: unknown) => typeof value === "string" && !Number.isNaN(Date.parse(value));
  const ends = (session: R) => session.endedAt || (session.status === "active" ? preview.previewedAt : null);
  const starts = sessions.map((session) => session.startedAt).filter(valid) as string[];
  const endings = sessions.map(ends).filter(valid) as string[];
  if (starts.length) {
    const start = starts.reduce((a, b) => (Date.parse(a) < Date.parse(b) ? a : b));
    const end = endings.length ? endings.reduce((a, b) => (Date.parse(a) > Date.parse(b) ? a : b)) : nowIso;
    lines.push(`⏰ 游玩时间：${time.hm(start)}–${time.hm(end)}（${[...new Set([time.offset(start), time.offset(end)])].join(" / ")}）`);
  }

  for (const session of sessions) {
    const label = session.label === "entry" ? DEFAULT_PLAN_LABEL : session.label || "计时区间";
    const end = valid(session.endedAt) ? session.endedAt : session.status === "active" ? (preview.previewedAt ?? nowIso) : null;
    lines.push("", label);
    if (valid(session.startedAt) && end) {
      const minutes = Math.floor((Date.parse(end) - Date.parse(session.startedAt)) / 60_000);
      lines.push(`游玩时段：${time.hm(session.startedAt)}-${time.hm(end)}`);
      lines.push(`游玩时长：${duration(minutes)}｜计价：${amount(session.total)}${currency}`);
    } else if (valid(session.startedAt)) {
      lines.push(`入场：${time.hm(session.startedAt)}  （${(session.status ?? "active") === "active" ? "计费中" : "已关闭"}）`);
    }
    for (const adjustment of (session.adjustments ?? []) as R[]) {
      if (toNumber(adjustment.amount) === 0) continue;
      lines.push(`  └ ${adjustment.label || adjustment.source || "优惠"}：${amount(adjustment.amount)}${currency}`);
    }
  }

  const capped = ((view.globalCapWindows ?? []) as R[]).filter((window) => toNumber(window.currentAmount) !== toNumber(window.amountApplied));
  if (capped.length) {
    lines.push("", "封顶：");
    for (const window of capped) {
      const label = window.ruleLabel || "封顶时段";
      const dated = valid(window.windowStartedAt) ? `${time.md(window.windowStartedAt)} ${label}` : label;
      const details = [`上限${amount(window.priceCap)}`, ...(toNumber(window.paidBefore) > 0 ? [`已计${amount(window.paidBefore)}`] : [])];
      lines.push(`- ${dated}：${amount(window.currentAmount)} → ${amount(window.amountApplied)}${currency}（${details.join("，")}）`);
    }
  }

  const isOverride = (adjustment: R) => String(adjustment?.source ?? "").startsWith("staff.override:");
  const shown = checkoutAdjustments.filter((adjustment) => toNumber(adjustment.amount) !== 0 && !isOverride(adjustment));
  const cappedTotal = Math.max(0, toNumber(preview.subtotal) + capAdjustments.reduce((sum, adjustment) => sum + toNumber(adjustment.amount), 0));
  lines.push("", `计费总价：${amount(cappedTotal)}${currency}`);
  if (shown.length) {
    lines.push("");
    for (const adjustment of shown) lines.push(`${adjustment.label || adjustment.source || "优惠"}：${amount(adjustment.amount)}${currency}`);
  }
  if (adjusted) {
    if (shown.length) lines.push("");
    lines.push(`${checkoutAdjustments.some(isOverride) ? "调整后价格" : "优惠后价格"}：${amount(preview.total)}${currency}`);
  }
  if (isPreview) {
    lines.push(`当前余额：${amount(balanceBefore)}${currency}`);
    lines.push(balanceAfter >= 0
      ? `预计结账后余额：${amount(balanceAfter)}${currency}`
      : `预计结账后余额：余额不足（还差 ${amount(-balanceAfter)}${currency}）`);
  } else {
    lines.push(`扣款后余额：${amount(balanceAfter)}${currency}`);
  }
  return done();
}

/**
 * Rich Markdown version of `receiptMessage` as a structured `BotMessage` (embedding the
 * subject player as a `BotMessagePlayer` segment so each adapter formats their name cleanly).
 */
export function receiptMarkdown(
  view: R,
  options: { shopName: string; title: string; preview: boolean; currency: string; timeZone: string; who?: Addressee; now?: Date },
): BotMessage {
  const { currency, preview: isPreview } = options;
  const time = clock(options.timeZone);
  const preview = view.settlementPreview ?? {};
  const sessions = (view.sessionPreviews ?? []) as R[];
  const checkoutAdjustments = (view.checkoutAdjustments ?? []) as R[];
  const capAdjustments = (view.pricingCapAdjustments ?? []) as R[];
  const balanceBefore = toNumber(view.wallet?.balanceBefore);
  const balanceAfter = toNumber(view.wallet?.balanceAfter);
  const nowIso = (options.now ?? new Date()).toISOString();

  const header = `### ${isPreview ? "🧾" : "✅"} ${options.title} · ${options.shopName}`;
  const playerParts: Array<string | BotMessagePlayer> = options.who?.player
    ? ["\n> 玩家：", options.who.player]
    : options.who?.subject
      ? [`\n> 玩家：\`${options.who.subject}\``]
      : [];
  const charged = sessions.some((session) => toNumber(session.total) !== 0);
  const adjusted = checkoutAdjustments.some((adjustment) => toNumber(adjustment.amount) !== 0)
    || sessions.some((session) => ((session.adjustments ?? []) as R[]).some((adjustment) => toNumber(adjustment.amount) !== 0));

  if (!charged && !adjusted) {
    return botMessage(
      header,
      ...playerParts,
      `\n> 本次未产生费用\n> 当前余额：**\`${amount(isPreview ? balanceBefore : balanceAfter)} ${currency}\`**`,
    );
  }

  const valid = (value: unknown) => typeof value === "string" && !Number.isNaN(Date.parse(value));
  const ends = (session: R) => session.endedAt || (session.status === "active" ? preview.previewedAt : null);
  const starts = sessions.map((session) => session.startedAt).filter(valid) as string[];
  const endings = sessions.map(ends).filter(valid) as string[];

  const isOverride = (adjustment: R) => String(adjustment?.source ?? "").startsWith("staff.override:");
  const shown = checkoutAdjustments.filter((adjustment) => toNumber(adjustment.amount) !== 0 && !isOverride(adjustment));
  const cappedTotal = Math.max(0, toNumber(preview.subtotal) + capAdjustments.reduce((sum, adjustment) => sum + toNumber(adjustment.amount), 0));
  const finalPrice = adjusted ? toNumber(preview.total) : cappedTotal;

  const summaryLines: string[] = [
    `> ${isPreview ? "预计合计" : "本次实付"}：**\`${amount(finalPrice)} ${currency}\`**` +
      (cappedTotal !== finalPrice ? `（原价 \`${amount(cappedTotal)} ${currency}\`）` : ""),
  ];
  if (starts.length) {
    const start = starts.reduce((a, b) => (Date.parse(a) < Date.parse(b) ? a : b));
    const end = endings.length ? endings.reduce((a, b) => (Date.parse(a) > Date.parse(b) ? a : b)) : nowIso;
    summaryLines.push(`> 游玩时段：\`${time.hm(start)}–${time.hm(end)}\``);
  }
  if (isPreview && balanceAfter < 0) {
    summaryLines.push(`> ⚠️ **余额不足**，还差 **\`${amount(-balanceAfter)} ${currency}\`**，请先充值或联系店员`);
  }

  const bodyLines: string[] = ["***"];

  if (sessions.length) {
    bodyLines.push("**计费明细**");
    for (const session of sessions) {
      const label = session.label === "entry" ? DEFAULT_PLAN_LABEL : session.label || "计时区间";
      const end = valid(session.endedAt) ? session.endedAt : session.status === "active" ? (preview.previewedAt ?? nowIso) : null;
      if (valid(session.startedAt) && end) {
        const minutes = Math.floor((Date.parse(end) - Date.parse(session.startedAt)) / 60_000);
        bodyLines.push(`- **${label}** · \`${time.hm(session.startedAt)}–${time.hm(end)}\`（${duration(minutes)}）· **\`${amount(session.total)} ${currency}\`**`);
      } else if (valid(session.startedAt)) {
        bodyLines.push(`- **${label}** · 入场 \`${time.hm(session.startedAt)}\`（${(session.status ?? "active") === "active" ? "计费中" : "已关闭"}）`);
      } else {
        bodyLines.push(`- **${label}** · **\`${amount(session.total)} ${currency}\`**`);
      }
      for (const adjustment of (session.adjustments ?? []) as R[]) {
        if (toNumber(adjustment.amount) === 0) continue;
        bodyLines.push(`  · ${adjustment.label || adjustment.source || "优惠"}：\`${amount(adjustment.amount)} ${currency}\``);
      }
    }
  }

  const capped = ((view.globalCapWindows ?? []) as R[]).filter((window) => toNumber(window.currentAmount) !== toNumber(window.amountApplied));
  if (capped.length) {
    bodyLines.push("", "**封顶优惠**");
    for (const window of capped) {
      const label = window.ruleLabel || "封顶时段";
      const dated = valid(window.windowStartedAt) ? `${time.md(window.windowStartedAt)} ${label}` : label;
      const details = [`上限 ${amount(window.priceCap)}`, ...(toNumber(window.paidBefore) > 0 ? [`已计 ${amount(window.paidBefore)}`] : [])];
      bodyLines.push(`- ${dated}：\`${amount(window.currentAmount)}\` → **\`${amount(window.amountApplied)} ${currency}\`**（${details.join("，")}）`);
    }
  }

  if (shown.length) {
    bodyLines.push("", "**优惠与调整**");
    for (const adjustment of shown) {
      bodyLines.push(`- ${adjustment.label || adjustment.source || "优惠"}：\`${amount(adjustment.amount)} ${currency}\``);
    }
  }

  bodyLines.push("", "**余额变动**");
  if (isPreview) {
    bodyLines.push(`- 当前余额：\`${amount(balanceBefore)} ${currency}\``);
    bodyLines.push(balanceAfter >= 0
      ? `- 预计结账后：**\`${amount(balanceAfter)} ${currency}\`**`
      : `- 预计结账后：⚠️ **余额不足（差 \`${amount(-balanceAfter)} ${currency}\`）**`);
  } else {
    bodyLines.push(`- 扣款前余额：\`${amount(balanceBefore)} ${currency}\``);
    bodyLines.push(`- 扣款后余额：**\`${amount(balanceAfter)} ${currency}\`**`);
  }

  return botMessage(header, ...playerParts, `\n${summaryLines.join("\n")}\n\n${bodyLines.join("\n")}`);
}

/** Sums paid, free, other, and total currency balances from wallet asset rows. */
export function summarizeWalletRows(rows: R[]): { paid: number; free: number; other: number; total: number } {
  const sum = (test: (code: string) => boolean) =>
    rows
      .filter((row) => test(String(row.assetCode ?? row.type ?? "").toLowerCase()))
      .reduce((acc, row) => acc + toNumber(row.quantity), 0);
  const paid = Math.round(sum((code) => code.includes("paid")) * 100) / 100;
  const free = Math.round(sum((code) => code.includes("free")) * 100) / 100;
  const other = Math.round(sum((code) => !code.includes("paid") && !code.includes("free")) * 100) / 100;
  const total = Math.round((paid + free + other) * 100) / 100;
  return { paid, free, other, total };
}

/**
 * Rich Markdown card for wallet balance (`wallet`).
 */
export function walletMarkdown(
  rows: R[],
  options: { shopName: string; currency: string; who?: Addressee },
): BotMessage {
  const { paid, free, other, total } = summarizeWalletRows(rows);
  const playerParts: Array<string | BotMessagePlayer> = options.who?.player ? ["\n> 玩家：", options.who.player] : [];
  const lines = [
    `- 💳 付费余额：**\`${amount(paid)} ${options.currency}\`**`,
    `- 🎁 赠送余额：**\`${amount(free)} ${options.currency}\`**`,
    ...(other > 0 ? [`- 🪙 其他余额：**\`${amount(other)} ${options.currency}\`**`] : []),
  ];
  return botMessage(
    `### 💰 钱包余额 · ${options.shopName}`,
    ...playerParts,
    `\n> 可用总额：**\`${amount(total)} ${options.currency}\`**\n\n***\n${lines.join("\n")}`,
  );
}

/**
 * Rich Markdown card for player items & coupons (`items`).
 */
export function itemsMarkdown(
  holdings: R[],
  options: { shopName: string; timeZone: string; who?: Addressee },
): BotMessage {
  const time = clock(options.timeZone);
  const playerParts: Array<string | BotMessagePlayer> = options.who?.player ? ["\n> 玩家：", options.who.player] : [];
  if (!holdings.length) {
    return botMessage(
      `### 🎒 拥有物品 · ${options.shopName}`,
      ...playerParts,
      "\n> 当前没有任何物品或卡券",
    );
  }
  const lines = holdings.map((row) => {
    const name = row.assetName || row.assetCode || "资产";
    const expiry = row.expiresAt ? `\n  · 到期：\`${time.dateTime(row.expiresAt)}\`` : "";
    return `- **${name}** · **\`×${amount(row.quantity)}\`**${expiry}`;
  });
  return botMessage(
    `### 🎒 拥有物品 · ${options.shopName}`,
    ...playerParts,
    `\n> 共持有 **${holdings.length}** 项物品与卡券\n\n***\n${lines.join("\n")}`,
  );
}

/**
 * Rich Markdown card for player session history (`history`).
 */
export function historyMarkdown(
  sessions: R[],
  options: { shopName: string; currency: string; timeZone: string; who?: Addressee },
): BotMessage {
  const time = clock(options.timeZone);
  const playerParts: Array<string | BotMessagePlayer> = options.who?.player ? ["\n> 玩家：", options.who.player] : [];
  if (!sessions.length) {
    return botMessage(
      `### 📜 游玩记录 · ${options.shopName}`,
      ...playerParts,
      "\n> 暂无历史游玩记录",
    );
  }
  const lines = sessions.map((session) => {
    const date = time.md(session.startedAt);
    const startHm = time.hm(session.startedAt);
    const endHm = session.endedAt ? time.hm(session.endedAt) : "进行中";
    const cost = session.total == null ? "未结算" : `**\`${amount(session.total)} ${options.currency}\`**`;
    return `- \`${date} ${startHm}–${endHm}\` · ${cost}`;
  });
  return botMessage(
    `### 📜 游玩记录 · ${options.shopName}`,
    ...playerParts,
    `\n> 最近 **${sessions.length}** 条场次记录\n\n***\n${lines.join("\n")}`,
  );
}

/**
 * Rich Markdown card for redeem gift success (`redeem`).
 */
export function redeemMarkdown(granted: R[], options: { shopName: string }): BotMessage {
  if (!granted.length) {
    return botMessage(`### 🎁 兑换完成 · ${options.shopName}\n> 兑换成功，但本次未包含发放物品`);
  }
  const lines = granted.map((row) => `- **${row.assetName || row.assetCode || "资产"}** · **\`×${amount(row.quantity)}\`**`);
  return botMessage(`### 🎁 兑换成功 · ${options.shopName}\n> 已发放以下物品到您的账户：\n\n***\n${lines.join("\n")}`);
}

/**
 * Rich Markdown card for staff wallet adjustments (`add` / `addx` / `del`).
 */
export function walletAdjustedMarkdown(
  who: Addressee,
  delta: number | { free?: number; paid?: number },
  options: { shopName: string; currency: string },
): BotMessage {
  const playerParts: Array<string | BotMessagePlayer> = who.player
    ? ["\n> 玩家：", who.player]
    : who.subject
      ? [`\n> 玩家：\`${who.subject}\``]
      : [];
  let changeSummary: string;
  if (typeof delta === "number") {
    const sign = delta >= 0 ? "+" : "-";
    changeSummary = `**\`${sign}${amount(Math.abs(delta))} ${options.currency}\`**`;
  } else {
    const free = toNumber(delta.free);
    const paid = toNumber(delta.paid);
    const total = Math.round((free + paid) * 100) / 100;
    const breakdown = [
      ...(paid > 0 ? [`付费 \`${amount(paid)}\``] : []),
      ...(free > 0 ? [`赠送 \`${amount(free)}\``] : []),
    ];
    changeSummary = `**\`+${amount(total)} ${options.currency}\`**${breakdown.length ? `（${breakdown.join(" · ")}）` : ""}`;
  }
  return botMessage(
    `### 💰 余额已更新 · ${options.shopName}`,
    ...playerParts,
    `\n> 变动金额：${changeSummary}`,
  );
}

/**
 * Unified Staff Player Overview Card shown when staff queries an offline/checked-out player via `/billing <id>`.
 */
export function staffPlayerOverviewMarkdown(options: {
  shopName: string;
  currency: string;
  timeZone: string;
  who: Addressee;
  walletRows: R[];
  lastSession?: R | null;
  itemCount?: number;
}): BotMessage {
  const { shopName, currency, timeZone, who, walletRows, lastSession, itemCount } = options;
  const time = clock(timeZone);
  const sum = (test: (code: string) => boolean) =>
    walletRows.filter((row) => test(String(row.assetCode ?? row.type ?? "").toLowerCase())).reduce((total, row) => total + toNumber(row.quantity), 0);
  const paid = Math.round(sum((code) => code.includes("paid")) * 100) / 100;
  const free = Math.round(sum((code) => code.includes("free")) * 100) / 100;
  const other = Math.round(sum((code) => !code.includes("paid") && !code.includes("free")) * 100) / 100;
  const total = Math.round((paid + free + other) * 100) / 100;

  const playerParts: Array<string | BotMessagePlayer> = who.player ? ["\n> 玩家：", who.player] : [];
  const details: string[] = [
    `- 💳 付费 \`${amount(paid)} ${currency}\` · 🎁 赠送 \`${amount(free)} ${currency}\``,
  ];
  if (typeof itemCount === "number" && itemCount > 0) {
    details.push(`- 🎒 持有物品 / 卡券：**${itemCount}** 项`);
  }
  if (lastSession) {
    const date = time.md(lastSession.endedAt || lastSession.startedAt);
    const startHm = time.hm(lastSession.startedAt);
    const endHm = lastSession.endedAt ? time.hm(lastSession.endedAt) : "已结束";
    const cost = lastSession.total == null ? "未结算" : `**\`${amount(lastSession.total)} ${currency}\`**`;
    details.push(`- 🧾 最近离店：\`${date} ${startHm}–${endHm}\` · 实付 ${cost}`);
  } else {
    details.push("- 🧾 暂无历史结账记录");
  }

  return botMessage(
    `### 👤 玩家概览 · ${shopName}`,
    ...playerParts,
    `\n> 当前状态：**⚪ 不在店**\n> 可用余额：**\`${amount(total)} ${currency}\`**\n\n***\n${details.join("\n")}`,
  );
}

/**
 * Rich Markdown card for entry (`/login`).
 */
export function entryMarkdown(
  result: { created: boolean; planName: string | null; stopped: string[] },
  options: { shopName: string; who?: Addressee },
): BotMessage {
  const playerParts: Array<string | BotMessagePlayer> = options.who?.player ? ["\n> 玩家：", options.who.player] : [];
  const statusLine = result.created
    ? `> 状态：**🟢 入场成功**${result.planName ? ` · 方案：**${result.planName}**` : ""}`
    : `> 状态：**ℹ️ 已在${result.planName ? `「${result.planName}」` : "场"}中**，无需重复入场`;
  const extraLines = [
    ...(result.stopped.length ? [`- 已自动结束旧方案：${result.stopped.join("、")}`] : []),
    ...(result.created ? ["- 已开始计时计费，可随时通过下方按钮查账或退场"] : []),
  ];
  return botMessage(
    `### ${result.created ? "🟢" : "ℹ️"} 入场打卡 · ${options.shopName}`,
    ...playerParts,
    `\n${statusLine}${extraLines.length ? `\n\n***\n${extraLines.join("\n")}` : ""}`,
  );
}

/**
 * Rich Markdown card for device list (`/show`).
 */
export function devicesMarkdown(
  states: Array<{ deviceId: string; label?: string; state?: string; status?: string }>,
  options: { shopName: string; filterName?: string },
): BotMessage {
  const header = options.filterName
    ? `### 🕹️ 设备状态 · ${options.filterName}`
    : `### 🕹️ 设备状态 · ${options.shopName}`;
  if (!states.length) {
    return botMessage(`${header}\n> ${options.filterName ? `未找到名为「${options.filterName}」的设备` : "当前没有已绑定电源的设备"}`);
  }
  let onCount = 0;
  let offCount = 0;
  let offlineCount = 0;
  const rows: string[] = [];
  for (const d of states) {
    const name = d.label || d.deviceId;
    const isOffline = d.status === "offline" || d.state === "unknown";
    const isOn = !isOffline && d.state === "on";
    if (isOffline) offlineCount++;
    else if (isOn) onCount++;
    else offCount++;
    const badge = isOffline ? "🟡 离线" : isOn ? "🟢 运行中" : "⚪ 已关机";
    rows.push(`- **${name}** · ${badge}`);
  }
  const summaryParts = [
    `共 **${states.length}** 台`,
    ...(onCount ? [`🟢 运行 **${onCount}**`] : []),
    ...(offCount ? [`⚪ 关机 **${offCount}**`] : []),
    ...(offlineCount ? [`🟡 离线 **${offlineCount}**`] : []),
  ];
  return botMessage(`${header}\n> ${summaryParts.join(" · ")}\n\n***\n${rows.join("\n")}`);
}

/**
 * Rich Markdown card for board/mahjong tables (`/table.list`).
 */
export function tablesMarkdown(
  tables: Array<{ name: string; aliases?: string[]; capacity: number; seats: Array<{ name?: string; playing?: boolean }> }>,
  options: { shopName: string },
): BotMessage {
  const header = `### 🀄 桌游桌状态 · ${options.shopName}`;
  if (!tables.length) {
    return botMessage(`${header}\n> 当前没有可用的桌游桌`);
  }
  let freeCount = 0;
  let playingCount = 0;
  let waitingCount = 0;
  const rows: string[] = [];
  for (const t of tables) {
    const count = t.seats.length;
    const cap = t.capacity || 4;
    const playing = t.seats.some((s) => s.playing);
    let status: string;
    if (count === 0) {
      freeCount++;
      status = "🟢 空闲";
    } else if (playing) {
      playingCount++;
      status = "🔴 对局中";
    } else if (count >= cap) {
      playingCount++;
      status = "🟠 已满员";
    } else {
      waitingCount++;
      status = "🟡 等位中";
    }
    const names = t.seats.map((s) => s.name || "玩家").join("、");
    rows.push(`- **${t.name}**（\`${count}/${cap}\`）· ${status}${names ? ` · ${names}` : ""}`);
  }
  const summaryParts = [
    `共 **${tables.length}** 桌`,
    ...(freeCount ? [`🟢 空闲 **${freeCount}**`] : []),
    ...(waitingCount ? [`🟡 等位 **${waitingCount}**`] : []),
    ...(playingCount ? [`🔴 对局 **${playingCount}**`] : []),
  ];
  return botMessage(`${header}\n> ${summaryParts.join(" · ")}\n\n***\n${rows.join("\n")}`);
}

/**
 * Rich Markdown card for joining or leaving a table.
 */
export function tableMovedMarkdown(
  options: {
    shopName: string;
    joined: boolean;
    tableName: string;
    seated: number;
    capacity: number;
    playing: boolean;
    remaining?: string[];
    who?: Addressee;
    onBehalf?: boolean;
  },
): BotMessage {
  const playerParts: Array<string | BotMessagePlayer> = options.onBehalf && options.who?.player
    ? ["\n> 玩家：", options.who.player]
    : [];
  if (options.joined) {
    const note = options.playing
      ? `桌游计费已开始（\`${options.seated}/${options.capacity}\` 人）`
      : `当前 \`${options.seated}/${options.capacity}\` 人，满 \`${options.capacity}\` 人开始计费`;
    return botMessage(
      `### 🀄 已加入 ${options.tableName} · ${options.shopName}`,
      ...playerParts,
      `\n> ${note}`,
    );
  }
  const lines = [
    `> ${options.playing ? "桌游计费已停止，" : ""}当前剩余 \`${options.seated}/${options.capacity}\` 人`,
    ...(options.remaining?.length ? [`\n- 仍在计费：${options.remaining.join("、")}`] : []),
  ];
  return botMessage(
    `### 🀄 已离开 ${options.tableName} · ${options.shopName}`,
    ...playerParts,
    `\n${lines.join("\n")}`,
  );
}

/**
 * Rich Markdown card for device commands (`door.open`, `power.on`, `power.off`, `power.keep`, `coin`, `aime.scan`).
 */
export function deviceActionMarkdown(
  action: R,
  request: { type: string; ref: string; count?: number; onEntry?: boolean },
  options: { shopName: string },
): BotMessage {
  const failed = action.status === "expired" || action.status === "rejected" || action.status === "pending";
  const label = String(action.payload?.deviceLabel ?? "").trim() || request.ref;
  if (request.type === "door.open") {
    if (failed) {
      const reason = request.onEntry ? ENTRY_DOOR_FAILED : `${FAILED["door.open"]}${deviceReason(action)}`;
      return botMessage(`### 🔑 门锁提示 · ${options.shopName}\n> ${reason}`);
    }
    if (action.executorKind && action.executorKind !== "ttlock") {
      return botMessage(`### 🔑 开门指令已发送 · ${options.shopName}\n> 门锁已响应，请推门进入`);
    }
    const password = String(action.payload?.temporaryPassword ?? "").trim();
    if (!password) {
      return botMessage(`### 🔑 门锁提示 · ${options.shopName}\n> ${request.onEntry ? ENTRY_DOOR_FAILED : "临时门锁密码生成失败，请稍后再试"}`);
    }
    return botMessage(`### 🔑 临时门锁密码 · ${options.shopName}\n> 开门密码：**\`${password}\`**\n> 有效期：**3 分钟**，请尽快开门`);
  }
  if (failed) {
    return botMessage(`### ⚠️ 操作未完成 · ${options.shopName}\n> **${label}** · ${FAILED[request.type] ?? "操作失败，"}${deviceReason(action)}`);
  }
  switch (request.type) {
    case "power.on":
      return botMessage(`### 🟢 设备已开启 · ${options.shopName}\n> **${label}** 电源启动成功`);
    case "power.off":
      return botMessage(`### 🛑 设备已关闭 · ${options.shopName}\n> **${label}** 电源已关闭`);
    case "power.keep":
      return botMessage(`### ⏱️ 已延迟关机 · ${options.shopName}\n> **${label}** 闲置自动关机计时已重置`);
    case "coin":
      return botMessage(`### 🪙 投币成功 · ${options.shopName}\n> **${label}** 已投入 **\`${request.count ?? 1} 币\`**`);
    case "aime.scan":
      return botMessage(`### 💳 刷卡成功 · ${options.shopName}\n> 已向 **${label}** 发送虚拟卡刷卡信号`);
    default:
      return botMessage(`### ✅ 操作完成 · ${options.shopName}\n> **${label}** 已完成`);
  }
}

/**
 * Rich Markdown card for command errors / refusals.
 */
export function errorMarkdown(
  command: string,
  args: string[],
  error: Refusal,
  checkInUrl: string,
  options: { shopName: string },
): BotMessage {
  const plain = errorReply(command, args, error, checkInUrl);
  const text = plain.map((seg) => ("text" in seg ? seg.text : "")).join("").trim();
  const icon = error.status >= 500 ? "❌" : error.code === "INSUFFICIENT_BALANCE" || error.code === "PLAYER_IDENTITY_NOT_FOUND" ? "💡" : "⚠️";
  const title =
    error.code === "PLAYER_IDENTITY_NOT_FOUND"
      ? "账号尚未绑定"
      : error.code === "INSUFFICIENT_BALANCE"
        ? "余额不足"
        : error.code.startsWith("LOCATION_")
          ? "需要到店定位校验"
          : "无法完成操作";
  return botMessage(`### ${icon} ${title} · ${options.shopName}\n> ${text}`);
}

/* ------------------------------ the player -------------------------------- */

/** Paid and free money together, then each. */
export function walletMessage(
  rows: R[],
  currency: string,
  templates?: Record<string, string>,
  extras?: { shop?: string; player?: string | BotMessagePlayer },
): BotMessage {
  const { paid, free, total } = summarizeWalletRows(rows);
  return renderBotReplyTemplate(
    "wallet.success",
    templates,
    botMessage(["💰 --- 钱包余额 ---", `可用: ${amount(total)} ${currency} (共 ${amount(total)})`, `  - 付费: ${amount(paid)}`, `  - 免费: ${amount(free)}`].join("\n")),
    {
      balance: amount(total),
      currency,
      paid: amount(paid),
      free: amount(free),
      shop: extras?.shop ?? "",
      player: extras?.player ?? "",
    },
  );
}

export function itemsMessage(holdings: R[], timeZone: string): BotMessage {
  if (!holdings.length) return botMessage("您当前没有任何物品。");
  const time = clock(timeZone);
  return botMessage(["🎒 --- 您拥有的物品 ---", ...holdings.map((row) =>
    `- ${row.assetName || row.assetCode || "资产"} (x${amount(row.quantity)})${row.expiresAt ? `\n  到期: ${time.dateTime(row.expiresAt)}` : ""}`)].join("\n"));
}

export function historyMessage(sessions: R[], currency: string, timeZone: string): BotMessage {
  if (!sessions.length) return botMessage("暂无历史记录");
  const time = clock(timeZone);
  return botMessage([`📜 最近 ${sessions.length} 条记录:`, ...sessions.map((session) => {
    const end = session.endedAt ? time.dateTime(session.endedAt) : "进行中";
    const cost = session.total == null ? "未结算" : `${amount(session.total)} ${currency}`;
    return `- [${session.sessionId}] ${time.dateTime(session.startedAt)} -> ${end} (${cost})`;
  })].join("\n"));
}

export function redeemMessage(granted: R[]): BotMessage {
  if (!granted.length) return botMessage("兑换成功，但没有获得任何物品。");
  return botMessage(["✅ 兑换成功！您获得了以下物品：", ...granted.map((row) => `- ${row.assetName || row.assetCode || "资产"} x${amount(row.quantity)}`)].join("\n"));
}

/** Money a staff member added or took through the bot. */
export function walletAdjustedMessage(who: Addressee, delta: number | { free?: number; paid?: number }, currency: string): BotMessage {
  if (typeof delta === "number") {
    return botMessage("✅ 已为用户 ", ...reference(who), `${delta >= 0 ? "增加" : "扣除"} ${amount(Math.abs(delta))} ${currency}`);
  }
  const free = toNumber(delta.free);
  const paid = toNumber(delta.paid);
  const parts = [
    ...(free > 0 ? [`免费 ${amount(free)} ${currency}`] : []),
    ...(paid > 0 ? [`付费 ${amount(paid)} ${currency}`] : []),
  ];
  return botMessage("✅ 已为用户 ", ...reference(who), `增加 ${parts.join("、")}`);
}

/**
 * Entering through the bot. `onBehalf`: a staff member entered someone else.
 * `created: false` is a player already in, the plan naming where.
 */
export function entryMessage(result: { created: boolean; planName: string | null; stopped: string[] }, who: Addressee, onBehalf: boolean): BotMessage {
  if (!result.created) {
    const where = result.planName ? `「${result.planName}」` : "场";
    return onBehalf ? botMessage("用户 ", ...reference(who), ` 已在${where}中，无需重复入场`) : botMessage(`您已在${where}中，无需重复入场`);
  }
  const ended = result.stopped.length ? `\n结束方案：${result.stopped.join("、")}` : "";
  return onBehalf ? botMessage("✅ 已为用户 ", ...reference(who), ` 入场成功${ended}`) : botMessage(`✅ 入场成功${ended}`);
}

/* -------------------------------- table ---------------------------------- */

type Table = { name: string; aliases?: string[]; capacity: number; seats: Array<{ playing: boolean; mine?: boolean }> };

export function tableListMessage(tables: Table[]): BotMessage {
  if (!tables.length) return botMessage("当前没有配置任何桌游桌。");
  return botMessage([`🎲 桌游桌列表（${tables.length} 桌）`, ...tables.map((table) => {
    const playing = table.seats.filter((seat) => seat.playing).length;
    const waiting = table.seats.length - playing;
    const status = [...(playing ? [`游玩中 ${playing}/${table.capacity}`] : []), ...(waiting ? [`等位 ${waiting}/${table.capacity}`] : [])].join("；") || "空闲";
    return `- ${table.name}｜别名：${table.aliases?.length ? table.aliases.join("、") : "无"}｜${status}`;
  })].join("\n"));
}

/** What a staff member did for someone says who that was. */
export function forPlayer(who: Addressee, message: BotMessage): BotMessage {
  return botMessage("玩家 ", ...reference(who), "\n", message);
}

export function tableJoinedMessage(table: Table): BotMessage {
  const seated = table.seats.length;
  if (table.seats.find((seat) => seat.mine)?.playing) return botMessage(`已加入 ${table.name}，桌游计费已开始。当前 ${seated}/${table.capacity} 人。`);
  return botMessage(`已加入 ${table.name}，当前 ${seated}/${table.capacity} 人，满 ${table.capacity} 人开始计费。`);
}

/** Getting up does not check out: what still bills is said, so leaving the shop means /logout. */
export function tableLeftMessage(table: Table, wasPlaying: boolean, remaining: string[]): BotMessage {
  return botMessage(`已离开 ${table.name}${wasPlaying ? "，桌游计费已停止" : ""}。当前还剩 ${table.seats.length}/${table.capacity} 人。`
    + (remaining.length ? `\n仍在计费：${remaining.join("、")}` : ""));
}

/* ------------------------------- devices --------------------------------- */

/** The line that rides along with an entry when the door code could not be had. */
const ENTRY_DOOR_FAILED = "🔑 门锁临时密码没有生成，可以在入场后用 lock 再取一次";

/**
 * What a player may be told about a device that would not act. Only facts about
 * the device itself — whether it exists, is connected, is off, answered — never
 * how the shop configured it or what went wrong inside the platform.
 */
const DEVICE_REASONS: Array<[RegExp, string]> = [
  [/设备不存在|没有找到这个资源/, "没有这个设备"],
  [/机台未在线|没有在线客户端|设备未连接|直连中继尚未配置/, "设备未连接"],
  [/设备已关机/, "设备已关机"],
  [/设备未响应|机台未响应/, "设备没有响应"],
];

const FAILED: Record<string, string> = {
  "power.on": "启动失败，",
  "power.off": "关闭失败，",
  "power.keep": "延迟失败，",
  coin: "投币失败，",
  "aime.scan": "刷卡失败，",
  "door.open": "🔑 开门失败，",
};

/**
 * A device action the bot asked for: done, or why not. `onEntry` marks the
 * door code that rides along with an entry, whose failure is one soft line.
 */
export function deviceActionMessage(action: R, request: { type: string; ref: string; count?: number; onEntry?: boolean }, templates?: Record<string, string>): BotMessage {
  const failed = action.status === "expired" || action.status === "rejected" || action.status === "pending";
  const label = String(action.payload?.deviceLabel ?? "").trim() || request.ref;
  const command = ({ "power.on": "on", "power.off": "off", "power.keep": "keep", "door.open": "lock", "aime.scan": "scan", coin: "coin" } as Record<string, string>)[request.type];
  const reply = (text: string, failure = false) => {
    const message = botMessage(text);
    return renderBotReplyTemplate(`${command}.${failure ? "error" : "success"}`, templates, message, {
      result: message, reason: message, device: label, count: String(request.count ?? 1),
    });
  };
  if (request.type === "door.open") {
    if (failed) return reply(request.onEntry ? ENTRY_DOOR_FAILED : `${FAILED["door.open"]}${deviceReason(action)}`, true);
    if (action.executorKind && action.executorKind !== "ttlock") return reply("🔑 门锁指令已发送");
    const password = String(action.payload?.temporaryPassword ?? "").trim();
    if (!password) return reply(request.onEntry ? ENTRY_DOOR_FAILED : "🔑 临时门锁密码生成失败，请稍后再试", true);
    return reply(`🔑 临时门锁密码：${password}\n有效期：3 分钟`);
  }
  if (failed) return reply(`${FAILED[request.type] ?? "操作失败，"}${deviceReason(action)}`, true);
  switch (request.type) {
    case "power.on": return reply(`✅ ${label} 启动成功`);
    case "power.off": return reply(`🛑 ${label} 关闭成功`);
    case "power.keep": return reply(`✅ ${label} 已延迟关机`);
    case "coin": return reply(`🪙 ${label} 投币成功（${request.count ?? 1} 币）`);
    case "aime.scan": return reply(`💳 ${label} 刷卡成功`);
    default: return reply(`✅ ${label} 已完成`);
  }
}

function deviceReason(action: R): string {
  const message = String(action.payload?.executorFailure?.message ?? "");
  return DEVICE_REASONS.find(([pattern]) => pattern.test(message))?.[1] ?? "操作没有完成，请找店员";
}

/* -------------------------------- errors --------------------------------- */

const BILLING_DISABLED = "本店未启用计费";

/** What any command says for these, whichever command it was. */
const ERRORS: Record<string, string> = {
  BOT_DISABLED: "Bot 已被店铺停用",
  BILLING_DISABLED,
  RESOURCE_NOT_BILLED: "这里不计费，无需入场",
  PLAYER_HAS_NO_UNSETTLED_SESSIONS: "您当前没有未结算的账单，无需结账。",
  ACTIVE_SESSION_NOT_FOUND: "您当前没有进行中的计费场次。",
  DEVICE_COMMAND_REQUIRES_ACTIVE_SESSION: "操作失败，玩家未入场",
  PLAYER_IDENTITY_NOT_FOUND: "未找到您的玩家身份，请先注册或绑定账号。",
  INSUFFICIENT_BALANCE: "余额不足，暂时不能结账。请先充值，或由店员在后台改价后再结账。",
};

/** Why a device action was refused, after its command's 「…失败，」. */
const POWER_REASONS: Record<string, string> = {
  DEVICE_COMMAND_REQUIRES_ACTIVE_SESSION: "玩家未入场",
  PLAYER_IDENTITY_NOT_FOUND: "玩家未注册",
  BILLING_DISABLED,
  DEVICE_NOT_FOUND: "没有这个设备",
};
const ACTION_REASONS: Record<string, string> = {
  DEVICE_COMMAND_REQUIRES_ACTIVE_SESSION: "玩家未入场",
  DEVICE_NOT_FOUND: "设备不存在",
  SCAN_IDENTITY_NOT_BOUND_TO_PLAYER: "玩家未绑定 Aime 卡",
  COIN_COMMAND_COOLDOWN_ACTIVE: "投币冷却中，请稍后再试",
  COIN_CABINET_FULL: "达到机台投币上限",
  BILLING_DISABLED,
  OPERATION_IN_PROGRESS: "其他操作正在处理中，请稍后再试。",
  REDEEM_CODE_NOT_FOUND: "兑换码无效，请检查后再试。",
  REDEEM_CODE_NOT_ACTIVE: "兑换码尚未生效。",
  REDEEM_CODE_EXPIRED: "兑换码已过期。",
  PRESENT_EXPIRED: "兑换码已过期。",
  PRESENT_NOT_ACTIVE: "这份礼物当前无法兑换。",
  PRESENT_ARCHIVED: "这份礼物当前无法兑换。",
  REDEEM_CODE_MAX_USE_REACHED: "兑换码已被领完。",
  PRESENT_ONCE_PER_PLAYER_REDEEMED: "您已经领取过这份礼物，无需重复兑换。",
  PRESENT_GRANT_LIMIT_REACHED: "您已达到这份礼物的领取上限。",
};

const GENERIC = "操作失败，请稍后再试。";

/** The device action a command asks for, whose refusal is said after its 「…失败，」. */
const DEVICE_COMMANDS: Record<string, string> = { on: "power.on", off: "power.off", keep: "power.keep", coin: "coin", scan: "aime.scan", lock: "door.open" };

/** A refusal as the platform knows it: the code it was raised with, its own words, an HTTP-like status. */
export type Refusal = { code: string; message: string; status: number };

/**
 * What the bot says when a command was refused, by the command and what it
 * named (`args`). `checkInUrl` is where a player proves they are at the shop.
 */
export function errorReply(command: string, args: string[], error: Refusal, checkInUrl: string): BotMessage {
  const said = (text: string) => botMessage(text);
  if (error.code.startsWith("LOCATION_")) return said(`请在网页完成到店校验：${checkInUrl}`);
  const platformSaid = error.status >= 400 && error.status < 500 && error.message.trim() ? error.message.trim() : null;
  const type = DEVICE_COMMANDS[command];
  if (type) {
    const reason = (type.startsWith("power.") ? POWER_REASONS : ACTION_REASONS)[error.code] ?? "请稍后再试";
    return said(`${FAILED[type]}${reason}`);
  }
  if (command === "table" || command === "mahjong" || command === "上桌" || command === "下桌") {
    const ref = args[0] ?? "";
    const joining = command !== "下桌";
    if (error.code === "TABLE_NOT_FOUND") return said(joining || ref ? `未找到桌游桌「${ref}」。可先使用 /桌游列表 查看可用桌位。` : "你当前未在任何桌游桌上。");
    if (error.code === "TABLE_FULL") return said(`「${ref}」已满桌，请等待本局结束后再上桌。`);
    if (error.code === "TABLE_ALREADY_SEATED") return said("你已经在另一张桌游桌上，请先 /下桌。");
    if (error.code === "TABLE_NOT_SEATED") return said(error.message);
    if (platformSaid) return said(`${joining ? "上桌" : "下桌"}失败，${platformSaid}`);
  }
  if (command === "bind" || command === "prism.bind") {
    return said(error.code === "VALIDATION_FAILED" ? "绑定失败，请重新生成验证码" : platformSaid ?? "绑定失败，请重新生成验证码");
  }
  if (error.code === "ROSTER_TARGET_NOT_FOUND" || error.code === "INVALID_PLATFORM_IDENTITY") return said(error.message);
  return said(ERRORS[error.code] ?? GENERIC);
}

/** The line that rides along with an entry when the door code could not be had. */
export { ENTRY_DOOR_FAILED };

/* ------------------------------ device power ------------------------------ */

const POWER_WORDS: Record<string, string> = { on: "🟢 开机", off: "⚫ 关机" };

/** Formats a device power/state value into a human-readable status label. */
export function formatDevicePowerLabel(state: unknown): string {
  if (typeof state === "string") return POWER_WORDS[state] ?? (state.trim() || "❔ 未知");
  if (state && typeof state === "object") {
    const obj = state as Record<string, unknown>;
    const raw = obj.power ?? obj.mode;
    if (typeof raw === "string") return POWER_WORDS[raw] ?? (raw.trim() || "❔ 未知");
  }
  return "❔ 未知";
}

/**
 * `show`: every device with power, or the one named by id, name or alias
 * (`named`; null when nothing has that name).
 */
export function deviceStatesMessage(states: Array<{ label?: string; deviceId: string; state: unknown }>, named?: string): BotMessage {
  if (named !== undefined && !states.length) return botMessage(`找不到设备: ${named}`);
  if (!states.length) return botMessage("没有找到任何设备状态。");
  return botMessage(states.map((device) =>
    `${device.label || device.deviceId}：${POWER_WORDS[String(device.state)] ?? "❔ 未知"}`).join("\n"));
}
