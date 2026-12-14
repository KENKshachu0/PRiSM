import { useState } from "react";
import { ArrowLeft, ChevronRight, Plus, RefreshCw, Search } from "lucide-react";
import {
  BOT_COMMAND_CATALOG,
  MAX_BOT_CHAT_RULES,
  botCommandDisplayLabel,
  countBotChatActiveEvents,
  countBotChatSchedules,
  normalizeBotChatRuleChannel,
  parseBotChatChannel,
  type BotAdapterCapabilities,
  type BotAdapterId,
  type BotChatAnnouncementConfig,
  type BotChatCommandMode,
  type BotChatRole,
  type BotChatRule,
  type BotCommandAliasMap,
  type BotCommandId,
  type BotSceneButtonConfig,
} from "@prism/core";
import {
  api,
  type ShopBotChat,
  type ShopBotChatConfig,
  type ShopBotChatDirectory,
} from "../../api";
import { useI18n } from "../../i18n";
import { BotAnnouncementEventPanel } from "./BotAnnouncementGroups";
import { BotReplyEditor } from "./BotReplyEditor";
import { button, buttonQuiet, input } from "./shared";

function providerLabel(provider: string, t: (key: string) => string): string {
  if (provider === "qqbot") return t("QQ 官方");
  if (provider === "onebot") return "OneBot";
  return provider;
}

function roleLabel(role: BotChatRole, t: (key: string) => string): string {
  if (role === "admin") return t("管理群");
  if (role === "disabled") return t("停用");
  return t("玩家群");
}

function roleBadgeClass(role: BotChatRole): string {
  if (role === "admin") return "bg-mint/15 text-[#23815d] dark:text-emerald-400";
  if (role === "disabled") return "bg-coral/15 text-coral";
  return "bg-ink/[0.06] text-ink/70";
}

function isChannelForAdapter(channel: string, adapterId: BotAdapterId): boolean {
  const provider = parseBotChatChannel(channel)?.provider;
  return adapterId === "qq_official" ? provider === "qqbot" : provider !== "qqbot";
}

function emptyAnnouncements(): BotChatAnnouncementConfig {
  return { events: {}, templates: {} };
}

function CopyChannelBtn({ value }: { value: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={`${buttonQuiet} !min-h-7 !px-2 !text-xs`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        } catch {
          // Clipboard access can be denied; value remains selectable.
        }
      }}
    >
      {t(copied ? "已复制" : "复制")}
    </button>
  );
}

/**
 * Unified Chat-First workspace (`bot.chatRules`):
 * List view shows shop chats + current default policy strip; clicking any chat opens
 * a full-width drill-down with `角色与命令`, `主动播报`, and `自定义回复`.
 */
export function BotChatsWorkspace({
  shopId,
  rules,
  onChangeRules,
  defaultPlayerCommands,
  defaultTemplates,
  defaultButtons,
  commandAliases = {},
  adapterId = "koishi",
  adapterCaps,
  privacyModeEnabled = false,
  shopChats,
  bots,
  chatsLoading,
  chatsError,
  onReloadChats,
  onDirectoryUpdated,
  onOpenDefaultsTab,
}: {
  shopId: string;
  rules: BotChatRule[];
  onChangeRules: (next: BotChatRule[]) => void;
  defaultPlayerCommands: "all" | "readonly";
  defaultTemplates: Record<string, string>;
  defaultButtons: Record<string, BotSceneButtonConfig>;
  commandAliases?: BotCommandAliasMap;
  adapterId?: BotAdapterId;
  adapterCaps: BotAdapterCapabilities;
  privacyModeEnabled?: boolean;
  shopChats: ShopBotChat[];
  bots: ShopBotChatDirectory["bots"];
  chatsLoading: boolean;
  chatsError: string | null;
  onReloadChats: () => void;
  onDirectoryUpdated: (directory: ShopBotChatDirectory) => void;
  onOpenDefaultsTab?: () => void;
}) {
  const { t } = useI18n();
  const [selectedChannel, setSelectedChannel] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<"permissions" | "broadcasts" | "replies">("permissions");
  const [search, setSearch] = useState("");
  const [addingOpen, setAddingOpen] = useState(false);
  const [newChannelInput, setNewChannelInput] = useState("");
  const [newRemarkInput, setNewRemarkInput] = useState("");
  const [remarkDrafts, setRemarkDrafts] = useState<Record<string, string>>({});
  const [remarkSaving, setRemarkSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const botNameById = new Map(bots.map((b) => [b.id, b.name]));
  const ruleByChannel = new Map<string, BotChatRule>();
  for (const r of rules) {
    const norm = normalizeBotChatRuleChannel(r.channel) || r.channel;
    if (norm) ruleByChannel.set(norm, { ...r, channel: norm });
  }
  const wildcardRule = ruleByChannel.get("*") ?? null;
  const effectiveDefaultRole: BotChatRole = wildcardRule?.role ?? "player";
  const effectiveDefaultCmdMode: "all" | "readonly" =
    wildcardRule?.commandMode && wildcardRule.commandMode !== "inherit"
      ? wildcardRule.commandMode
      : defaultPlayerCommands;
  const wildcardDisabledCount = wildcardRule?.disabledCommands?.length ?? 0;

  // Union of shop-wide observed/configured chats and concrete rule channels.
  const chatMetaByChannel = new Map<string, ShopBotChat>(shopChats.map((c) => [c.channel, c]));
  const concreteChannelsSet = new Set<string>(shopChats.map((c) => c.channel));
  for (const ch of ruleByChannel.keys()) {
    if (ch !== "*") concreteChannelsSet.add(ch);
  }
  const concreteChannels = [...concreteChannelsSet];

  const query = search.trim().toLowerCase();
  const filteredChannels = query
    ? concreteChannels.filter((ch) => {
        const meta = chatMetaByChannel.get(ch);
        return (
          ch.toLowerCase().includes(query) ||
          (meta?.displayName ?? "").toLowerCase().includes(query) ||
          (meta?.remark ?? "").toLowerCase().includes(query) ||
          (meta?.fetchedName ?? "").toLowerCase().includes(query)
        );
      })
    : concreteChannels;
  const primaryChannels = filteredChannels.filter((ch) => isChannelForAdapter(ch, adapterId));
  const otherAdapterChannels = filteredChannels.filter((ch) => !isChannelForAdapter(ch, adapterId));

  const activeChannel =
    selectedChannel && concreteChannelsSet.has(selectedChannel) ? selectedChannel : null;

  const openChat = (ch: string) => {
    setSelectedChannel(ch);
    setDetailTab("permissions");
    setNotice(null);
  };

  const backToList = () => {
    setSelectedChannel(null);
    setNotice(null);
  };

  const saveDirectoryChats = async (
    channelToSave: string,
    remarkName: string,
    selectAfter = false,
  ) => {
    const parsed = parseBotChatChannel(channelToSave);
    if (!parsed) {
      setNotice({ kind: "error", text: t("格式无效，请使用 平台:号（如 qqbot:群ID 或 onebot:群号）") });
      return;
    }
    setRemarkSaving(true);
    setNotice(null);
    try {
      const payload: ShopBotChatConfig[] = [];
      let handled = false;
      for (const chat of shopChats) {
        if (chat.channel === parsed.channel) {
          handled = true;
          const clean = remarkName.trim();
          payload.push({ channel: chat.channel, ...(clean ? { name: clean } : {}) });
        } else if (chat.remark !== undefined || chat.manual) {
          const clean = chat.remark?.trim() ?? "";
          payload.push({ channel: chat.channel, ...(clean ? { name: clean } : {}) });
        }
      }
      if (!handled) {
        const clean = remarkName.trim();
        payload.push({ channel: parsed.channel, ...(clean ? { name: clean } : {}) });
      }
      const dir = await api<ShopBotChatDirectory>(
        `/api/v1/merchant/bot-chats?shopId=${encodeURIComponent(shopId)}`,
        {
          method: "PUT",
          body: JSON.stringify({ chats: payload }),
        },
      );
      onDirectoryUpdated(dir);
      if (selectAfter) {
        openChat(parsed.channel);
        setAddingOpen(false);
        setNewChannelInput("");
        setNewRemarkInput("");
      }
      setNotice({ kind: "ok", text: t("群备注已保存") });
    } catch (err) {
      setNotice({ kind: "error", text: err instanceof Error ? err.message : t("保存群备注失败") });
    } finally {
      setRemarkSaving(false);
    }
  };

  const renderAddChatForm = () =>
    addingOpen ? (
      <div className="grid gap-2 rounded-xl border border-ink/10 bg-ink/[0.025] p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,14rem)_auto] sm:items-center">
        <input
          className={`${input} !min-h-8 !py-1 font-mono !text-xs`}
          placeholder={t(
            adapterId === "qq_official"
              ? "qqbot:群OpenID 或 qqbot:private:用户OpenID"
              : "onebot:群号 或 平台:群号",
          )}
          value={newChannelInput}
          onChange={(e) => setNewChannelInput(e.target.value)}
        />
        <input
          className={`${input} !min-h-8 !py-1 !text-xs`}
          placeholder={t("群备注名（可选）")}
          maxLength={64}
          value={newRemarkInput}
          onChange={(e) => setNewRemarkInput(e.target.value)}
        />
        <button
          type="button"
          disabled={remarkSaving || !newChannelInput.trim()}
          className={`${button} !min-h-8 shrink-0 !px-3.5 !py-1 !text-xs`}
          onClick={() => void saveDirectoryChats(newChannelInput, newRemarkInput, true)}
        >
          {t("确定")}
        </button>
      </div>
    ) : null;

  const renderChatRow = (ch: string) => {
    const meta = chatMetaByChannel.get(ch);
    const rule = ruleByChannel.get(ch);
    const parsed = parseBotChatChannel(ch);
    const label = meta?.displayName || parsed?.targetId || ch;
    const activeEvents = rule ? countBotChatActiveEvents(rule) : 0;
    const activeScheds = rule ? countBotChatSchedules(rule) : 0;
    const disabledCmds = rule?.disabledCommands?.length ?? 0;
    const customReplyCount = Object.keys({
      ...Object.fromEntries(
        Object.entries(rule?.replyTemplates ?? {}).filter(([, v]) => typeof v === "string" && v.trim() !== ""),
      ),
      ...(rule?.replyButtons ?? {}),
    }).length;
    const displayRole: BotChatRole = rule?.role ?? effectiveDefaultRole;

    return (
      <button
        key={ch}
        type="button"
        onClick={() => openChat(ch)}
        className="focus-ring group flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-ink/[0.025]"
      >
        <div className="grid min-w-0 flex-1 gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-semibold text-ink">{label}</span>
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                rule ? roleBadgeClass(displayRole) : "bg-ink/[0.05] text-ink/55"
              }`}
            >
              {rule ? roleLabel(displayRole, t) : t("跟随默认")}
            </span>
            {parsed && (
              <span className="rounded bg-ink/[0.05] px-1.5 py-0.5 text-[11px] text-ink/60">
                {providerLabel(parsed.provider, t)}
                {parsed.kind === "private" ? ` · ${t("私聊")}` : ""}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-ink/50">
            <code className="truncate font-mono text-[11px]">{ch}</code>
            {meta?.botIds.length ? (
              <span>
                {meta.botIds.map((id) => botNameById.get(id) ?? id).join("、")}
              </span>
            ) : null}
            {meta?.fetchedName && meta.fetchedName !== label && (
              <span>{t("原群名：{name}", { name: meta.fetchedName })}</span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {rule?.commandMode === "readonly" && (
            <span className="rounded bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink/70">
              {t("仅查询")}
            </span>
          )}
          {rule?.commandMode === "all" && effectiveDefaultCmdMode === "readonly" && (
            <span className="rounded bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink/70">
              {t("全部命令")}
            </span>
          )}
          {disabledCmds > 0 && (
            <span className="rounded bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink/70">
              {t("禁 {count} 项", { count: disabledCmds })}
            </span>
          )}
          {rule?.ignorePrivacyMode && privacyModeEnabled && (
            <span className="rounded bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink/70">
              {t("忽略隐私")}
            </span>
          )}
          {activeEvents > 0 && (
            <span className="rounded bg-mint/15 px-2 py-0.5 text-[11px] text-[#23815d] dark:text-emerald-400">
              {t("播报 {count} 项", { count: activeEvents })}
            </span>
          )}
          {activeScheds > 0 && (
            <span className="rounded bg-mint/15 px-2 py-0.5 text-[11px] text-[#23815d] dark:text-emerald-400">
              {t("定时 {count}", { count: activeScheds })}
            </span>
          )}
          {customReplyCount > 0 && (
            <span className="rounded bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink/70">
              {t("自定义回复 {count}", { count: customReplyCount })}
            </span>
          )}
          {meta?.rejectProactive && (
            <span className="rounded bg-coral/15 px-2 py-0.5 text-[11px] text-coral">
              {t("拒收播报")}
            </span>
          )}
          <span className="ml-1 inline-flex items-center gap-0.5 text-xs font-medium text-ink/50 transition-colors group-hover:text-ink">
            <span>{t("配置")}</span>
            <ChevronRight size={14} aria-hidden="true" />
          </span>
        </div>
      </button>
    );
  };

  if (!activeChannel) {
    return (
      <div className="grid gap-3">
        {(notice || chatsError) && (
          <p
            role="status"
            className={`rounded-xl border px-3 py-2 text-xs ${
              chatsError || notice?.kind === "error"
                ? "border-coral/25 bg-coral/[0.06] text-coral"
                : "border-mint/30 bg-mint/[0.08] text-[#23815d] dark:text-emerald-400"
            }`}
          >
            {chatsError ?? notice?.text}
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-ink/10 bg-ink/[0.025] px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-ink/65">{t("本 Bot 未单独配置的群聊与私聊：")}</span>
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${roleBadgeClass(effectiveDefaultRole)}`}>
              {roleLabel(effectiveDefaultRole, t)}
            </span>
            {effectiveDefaultRole !== "disabled" && (
              <span className="rounded bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink/75">
                {t(effectiveDefaultCmdMode === "readonly" ? "只读" : "全部命令")}
              </span>
            )}
            {wildcardDisabledCount > 0 && (
              <span className="rounded bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink/70">
                {t("默认禁 {count} 项", { count: wildcardDisabledCount })}
              </span>
            )}
            {wildcardRule?.ignorePrivacyMode && privacyModeEnabled && (
              <span className="rounded bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink/70">
                {t("忽略隐私")}
              </span>
            )}
          </div>
          {onOpenDefaultsTab && (
            <button
              type="button"
              className="focus-ring rounded-lg px-2 py-1 text-xs font-medium text-ink/70 transition-colors hover:bg-ink/[0.05] hover:text-ink"
              onClick={onOpenDefaultsTab}
            >
              {t("调整默认行为")}
            </button>
          )}
        </div>

        <div className="overflow-hidden rounded-2xl border border-ink/10 bg-panel">
          <div className="grid gap-2.5 border-b border-ink/[0.06] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-44 flex-1">
                <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink/40" aria-hidden="true" />
                <input
                  type="search"
                  className={`${input} !min-h-8 !py-1 !pl-8 !text-xs`}
                  placeholder={t("搜索群备注或频道 ID")}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <button
                type="button"
                className={`${button} !min-h-8 shrink-0 !px-2.5 !py-1 !text-xs`}
                onClick={onReloadChats}
                disabled={chatsLoading}
                title={t("刷新群聊列表")}
              >
                <RefreshCw size={13} className={chatsLoading ? "animate-spin" : undefined} aria-hidden="true" />
                <span>{t("刷新")}</span>
              </button>
              <button
                type="button"
                className={`${button} !min-h-8 shrink-0 !px-3 !py-1 !text-xs`}
                onClick={() => setAddingOpen((v) => !v)}
                aria-expanded={addingOpen}
              >
                <Plus size={13} aria-hidden="true" />
                <span>{t("添加")}</span>
              </button>
            </div>
            {renderAddChatForm()}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-ink/[0.05] bg-ink/[0.015] px-4 py-2 text-xs text-ink/50">
            <span>{t("当前 Bot 可用群聊 / 私聊（{count}）", { count: primaryChannels.length })}</span>
            <span>{t("点击进入本 Bot 的按群权限、播报与回复配置")}</span>
          </div>

          {primaryChannels.length === 0 ? (
            <p className="px-4 py-10 text-center text-xs leading-relaxed text-ink/55">
              {query
                ? t("没有匹配的群聊。")
                : t("暂未收到群聊消息，让 Bot 进群或发条命令会自动收录，也可点右上角手动添加。")}
            </p>
          ) : (
            <div className="divide-y divide-ink/[0.06]">{primaryChannels.map(renderChatRow)}</div>
          )}
        </div>

        {otherAdapterChannels.length > 0 && (
          <details className="overflow-hidden rounded-2xl border border-ink/10 bg-ink/[0.015]">
            <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs text-ink/65 transition-colors hover:bg-ink/[0.03]">
              <span className="font-medium">
                {t("其他接入方式的群聊（{count}）", { count: otherAdapterChannels.length })}
              </span>
              <span className="text-[11px] text-ink/45">
                {t("当前接入方式不会向这些群收发消息，切换适配器后仍会保留")}
              </span>
            </summary>
            <div className="divide-y divide-ink/[0.06] border-t border-ink/[0.06] bg-panel">
              {otherAdapterChannels.map(renderChatRow)}
            </div>
          </details>
        )}
      </div>
    );
  }

  // Drill-down detail view (`activeChannel` is guaranteed concrete)
  const explicitRule = ruleByChannel.get(activeChannel) ?? null;
  const effectiveRule: BotChatRule =
    explicitRule ??
    (wildcardRule
      ? {
          channel: activeChannel,
          role: wildcardRule.role ?? "player",
          ...(wildcardRule.commandMode ? { commandMode: wildcardRule.commandMode } : {}),
          ...(wildcardRule.disabledCommands?.length ? { disabledCommands: [...wildcardRule.disabledCommands] } : {}),
          ...(wildcardRule.ignorePrivacyMode ? { ignorePrivacyMode: true } : {}),
          ...(wildcardRule.replyTemplates && Object.keys(wildcardRule.replyTemplates).length > 0
            ? { replyTemplates: { ...wildcardRule.replyTemplates } }
            : {}),
          ...(wildcardRule.replyButtons && Object.keys(wildcardRule.replyButtons).length > 0
            ? { replyButtons: structuredClone(wildcardRule.replyButtons) }
            : {}),
        }
      : {
          channel: activeChannel,
          role: effectiveDefaultRole,
        });
  const currentMeta = chatMetaByChannel.get(activeChannel);
  const parsedCurrent = parseBotChatChannel(activeChannel);
  const chatTitle = currentMeta?.displayName || parsedCurrent?.targetId || activeChannel;

  const upsertCurrentRule = (patch: Partial<BotChatRule>) => {
    const raw: BotChatRule = {
      ...effectiveRule,
      ...patch,
      channel: activeChannel,
    };
    const cleanedDisabled = raw.disabledCommands ? [...new Set(raw.disabledCommands)] : [];
    const cleanedReplyTemplates = raw.replyTemplates
      ? Object.fromEntries(Object.entries(raw.replyTemplates).filter(([, v]) => typeof v === "string" && v.trim() !== ""))
      : undefined;
    const cleanedReplyButtons =
      raw.replyButtons && Object.keys(raw.replyButtons).length > 0 ? raw.replyButtons : undefined;
    const merged: BotChatRule = {
      channel: activeChannel,
      role: raw.role ?? "player",
      ...(raw.commandMode && raw.commandMode !== "inherit" ? { commandMode: raw.commandMode } : {}),
      ...(cleanedDisabled.length > 0 ? { disabledCommands: cleanedDisabled } : {}),
      ...(raw.ignorePrivacyMode ? { ignorePrivacyMode: true } : {}),
      ...(cleanedReplyTemplates && Object.keys(cleanedReplyTemplates).length > 0
        ? { replyTemplates: cleanedReplyTemplates }
        : {}),
      ...(cleanedReplyButtons ? { replyButtons: cleanedReplyButtons } : {}),
      ...(raw.announcements ? { announcements: raw.announcements } : {}),
    };
    const nextList = rules.filter((r) => normalizeBotChatRuleChannel(r.channel) !== activeChannel);
    if (!explicitRule && nextList.length >= MAX_BOT_CHAT_RULES) {
      setNotice({ kind: "error", text: t("群聊规则已达上限，请先重置或清理不需要的规则。") });
      return;
    }
    onChangeRules([...nextList, merged]);
  };

  const resetCurrentToInherit = () => {
    onChangeRules(rules.filter((r) => normalizeBotChatRuleChannel(r.channel) !== activeChannel));
    setNotice(null);
  };

  const copyBehaviorFrom = (sourceChannel: string) => {
    const src = ruleByChannel.get(sourceChannel);
    if (!src) return;
    upsertCurrentRule({
      role: src.role,
      commandMode: src.commandMode,
      disabledCommands: src.disabledCommands ? [...src.disabledCommands] : undefined,
      ignorePrivacyMode: src.ignorePrivacyMode,
      replyTemplates: src.replyTemplates ? { ...src.replyTemplates } : undefined,
      replyButtons: src.replyButtons ? structuredClone(src.replyButtons) : undefined,
      announcements: src.announcements ? structuredClone(src.announcements) : undefined,
    });
    setNotice({ kind: "ok", text: t("已复制行为配置，点击底部「保存」生效。") });
  };

  const toggleDisabledCommand = (cmdId: BotCommandId) => {
    const currentSet = new Set(effectiveRule.disabledCommands ?? []);
    if (currentSet.has(cmdId)) currentSet.delete(cmdId);
    else currentSet.add(cmdId);
    const next = [...currentSet];
    upsertCurrentRule({ disabledCommands: next.length > 0 ? next : undefined });
  };

  const disabledSet = new Set(effectiveRule.disabledCommands ?? []);
  const playerCatalog = BOT_COMMAND_CATALOG.filter((c) => !c.staffOnly);
  const staffCatalog = BOT_COMMAND_CATALOG.filter((c) => !!c.staffOnly);
  const effectiveCmdMode: BotChatCommandMode = effectiveRule.commandMode ?? "inherit";
  const isEffectiveDisabledRule = effectiveRule.role === "disabled";
  const ruleCopySources = rules.filter(
    (r) =>
      normalizeBotChatRuleChannel(r.channel) !== "*" &&
      normalizeBotChatRuleChannel(r.channel) !== activeChannel,
  );

  return (
    <div className="grid gap-4">
      {(notice || chatsError) && (
        <p
          role="status"
          className={`rounded-xl border px-3 py-2 text-xs ${
            chatsError || notice?.kind === "error"
              ? "border-coral/25 bg-coral/[0.06] text-coral"
              : "border-mint/30 bg-mint/[0.08] text-[#23815d] dark:text-emerald-400"
          }`}
        >
          {chatsError ?? notice?.text}
        </p>
      )}
      {!isChannelForAdapter(activeChannel, adapterId) && (
        <p className="rounded-xl border border-ink/15 bg-ink/[0.03] px-3 py-2 text-xs text-ink/70">
          {t("该频道属于其他接入方式，当前 Bot 适配器不会向其收发消息；切换接入方式后配置会自动生效。")}
        </p>
      )}

      {/* Full-width drill-down header */}
      <div className="grid gap-3 rounded-2xl border border-ink/10 bg-panel p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            className={`${buttonQuiet} !min-h-8 !px-2.5 !py-1 !text-xs`}
            onClick={backToList}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            <span>{t("返回群聊列表")}</span>
          </button>

          <div className="flex flex-wrap items-center gap-1.5">
            {ruleCopySources.length > 0 && (
              <select
                aria-label={t("从其他群复制配置")}
                className={`${input} !min-h-8 !w-auto max-w-[12rem] shrink-0 truncate !py-1 !text-xs`}
                value=""
                onChange={(e) => {
                  if (e.target.value) copyBehaviorFrom(e.target.value);
                }}
              >
                <option value="">{t("从其他群复制行为…")}</option>
                {ruleCopySources.map((src) => {
                  const norm = normalizeBotChatRuleChannel(src.channel) || src.channel;
                  const srcMeta = chatMetaByChannel.get(norm);
                  return (
                    <option key={norm} value={norm}>
                      {srcMeta?.displayName || norm}
                    </option>
                  );
                })}
              </select>
            )}
            {explicitRule && (
              <button
                type="button"
                className={`${button} !min-h-8 shrink-0 !px-3 !py-1 !text-xs`}
                onClick={resetCurrentToInherit}
              >
                {t("恢复跟随默认")}
              </button>
            )}
          </div>
        </div>

        <div className="grid gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-base font-semibold text-ink">{chatTitle}</h4>
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${roleBadgeClass(effectiveRule.role)}`}>
              {roleLabel(effectiveRule.role, t)}
            </span>
            {parsedCurrent && (
              <span className="rounded bg-ink/[0.05] px-2 py-0.5 text-[11px] text-ink/65">
                {providerLabel(parsedCurrent.provider, t)}
                {parsedCurrent.kind === "private" ? ` · ${t("私聊")}` : ""}
              </span>
            )}
            {!explicitRule && (
              <span className="rounded-full bg-ink/[0.05] px-2 py-0.5 text-[11px] text-ink/55">
                {t("当前跟随默认规则")}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-ink/55">
            <code className="break-all font-mono">{activeChannel}</code>
            <CopyChannelBtn value={activeChannel} />
            {currentMeta?.botIds.length ? (
              <span>
                {currentMeta.botIds.map((id) => botNameById.get(id) ?? id).join("、")}
              </span>
            ) : null}
            {currentMeta?.fetchedName && currentMeta.fetchedName !== chatTitle && (
              <span>{t("原群名：{name}", { name: currentMeta.fetchedName })}</span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            aria-label={t("群备注名")}
            className={`${input} !min-h-8 min-w-48 max-w-md flex-1 !py-1 !text-xs`}
            maxLength={64}
            placeholder={t("为这个群写一个好认的备注名（全店 Bot 共用）")}
            value={remarkDrafts[activeChannel] ?? currentMeta?.remark ?? ""}
            onChange={(e) =>
              setRemarkDrafts((prev) => ({ ...prev, [activeChannel]: e.target.value }))
            }
          />
          <button
            type="button"
            disabled={remarkSaving}
            className={`${button} !min-h-8 shrink-0 !px-3 !py-1 !text-xs`}
            onClick={() =>
              void saveDirectoryChats(
                activeChannel,
                remarkDrafts[activeChannel] ?? currentMeta?.remark ?? "",
              )
            }
          >
            {t(remarkSaving ? "正在保存…" : "保存备注")}
          </button>
          <span className="text-[11px] text-ink/45">{t("全店 Bot 共用，点击即保存")}</span>
        </div>

        <div
          className="admin-segmented inline-flex flex-wrap items-center self-start"
          role="tablist"
          aria-label={t("群聊配置分区")}
        >
          {([
            ["permissions", "角色与命令"],
            ["broadcasts", "主动播报"],
            ["replies", "自定义回复"],
          ] as const).map(([key, label]) => {
            const count =
              key === "permissions"
                ? disabledSet.size
                : key === "broadcasts"
                  ? countBotChatActiveEvents(effectiveRule) + countBotChatSchedules(effectiveRule)
                  : Object.keys({
                      ...(effectiveRule.replyTemplates ?? {}),
                      ...(effectiveRule.replyButtons ?? {}),
                    }).length;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={detailTab === key}
                className="focus-ring admin-seg-btn !px-3.5 !py-1.5 !text-xs"
                onClick={() => setDetailTab(key)}
              >
                <span>{t(label)}</span>
                {count > 0 && <span className="tabular-nums opacity-75">{count}</span>}
              </button>
            );
          })}
        </div>
      </div>

      {/* Sub-tab workspace with full pane width */}
      {detailTab === "permissions" && (
        <div className="grid gap-4">
          <div className={effectiveRule.role !== "disabled" ? "grid gap-4 md:grid-cols-2" : "grid gap-4"}>
            <div className="bill-entry !mb-0 grid content-start gap-2.5">
              <span className="text-sm font-medium">{t("群聊角色")}</span>
              <div className="admin-segmented grid grid-cols-3" role="radiogroup" aria-label={t("群聊角色")}>
                {([
                  ["player", "玩家群"],
                  ["admin", "管理群"],
                  ["disabled", "停用"],
                ] as const).map(([roleValue, label]) => (
                  <button
                    key={roleValue}
                    type="button"
                    role="radio"
                    aria-checked={effectiveRule.role === roleValue}
                    className="focus-ring admin-seg-btn !py-1.5 !text-xs"
                    onClick={() =>
                      upsertCurrentRule({
                        role: roleValue,
                        ...(roleValue === "admin" && privacyModeEnabled ? { ignorePrivacyMode: true } : {}),
                      })
                    }
                  >
                    {t(label)}
                  </button>
                ))}
              </div>
              <p className="text-xs leading-relaxed text-ink/55">
                {effectiveRule.role === "admin"
                  ? t("管理群会在 QQ 指令面板展示店员命令，回复与播报会附带可点击 PRiSM ID 及店员快捷微操。")
                  : effectiveRule.role === "disabled"
                    ? t("停用命令后，Bot 会静默忽略该聊天里的命令；如需将该群作为纯播报通知群，可切到「主动播报」页签按需订阅事件。")
                    : t("玩家群向玩家开放自助查询与入场等命令；涉及店员操作仍会实时校验个人店员权限。")}
              </p>
            </div>

            {effectiveRule.role !== "disabled" && (
              <div className="bill-entry !mb-0 grid content-start gap-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium">{t("本群玩家命令权限")}</span>
                  <span className="text-xs text-ink/50">
                    {t("默认：{mode}", {
                      mode: t(effectiveDefaultCmdMode === "readonly" ? "只读" : "全部命令"),
                    })}
                  </span>
                </div>
                <div className="admin-segmented grid grid-cols-3" role="radiogroup" aria-label={t("本群玩家命令权限")}>
                  {([
                    ["inherit", "跟随默认"],
                    ["all", "全部命令"],
                    ["readonly", "仅查询"],
                  ] as const).map(([modeValue, label]) => (
                    <button
                      key={modeValue}
                      type="button"
                      role="radio"
                      aria-checked={effectiveCmdMode === modeValue}
                      className="focus-ring admin-seg-btn !py-1.5 !text-xs"
                      onClick={() =>
                        upsertCurrentRule({ commandMode: modeValue === "inherit" ? undefined : modeValue })
                      }
                    >
                      {t(label)}
                    </button>
                  ))}
                </div>
                <p className="text-xs leading-relaxed text-ink/55">
                  {t("例如本 Bot 默认允许入场，但可将大群/通知群设为「仅查询」，禁止在群内刷屏入场/开关机。")}
                </p>
              </div>
            )}
          </div>

          <label className="bill-entry !mb-0 flex cursor-pointer items-start justify-between gap-3 text-sm">
            <span className="grid gap-0.5">
              <span className="font-medium">{t("忽略玩家隐私模式")}</span>
              <span className="text-xs text-ink/55">
                {privacyModeEnabled
                  ? t("同时作用于本群的命令回复（如 /list）与主动播报，不再掩码玩家昵称。")
                  : t("（店铺未开启隐私模式）")}
              </span>
            </span>
            <input
              type="checkbox"
              role="switch"
              className="admin-switch mt-0.5 shrink-0"
              checked={!!effectiveRule.ignorePrivacyMode}
              disabled={!privacyModeEnabled}
              onChange={(e) => upsertCurrentRule({ ignorePrivacyMode: e.target.checked })}
            />
          </label>

          {effectiveRule.role !== "disabled" && (
            <div className="bill-entry !mb-0 grid gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">{t("按命令开关")}</span>
                {disabledSet.size > 0 && (
                  <button
                    type="button"
                    className="focus-ring rounded text-xs font-medium text-ink/60 hover:text-ink hover:underline"
                    onClick={() => upsertCurrentRule({ disabledCommands: undefined })}
                  >
                    {t("全部恢复开放")}
                  </button>
                )}
              </div>
              <p className="text-xs text-ink/55">
                {t("取消勾选的命令在本群执行时会被拒绝，并从 QQ 群指令面板隐藏。")}
              </p>
              <div className="grid gap-2">
                <span className="text-xs font-medium text-ink/55">{t("玩家可用命令")}</span>
                <div className="flex flex-wrap gap-1.5">
                  {playerCatalog.map((cmd) => {
                    const enabledCmd = !disabledSet.has(cmd.id);
                    return (
                      <button
                        key={cmd.id}
                        type="button"
                        aria-pressed={enabledCmd}
                        onClick={() => toggleDisabledCommand(cmd.id)}
                        className={`focus-ring inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs transition-colors ${
                          enabledCmd
                            ? "border-mint/35 bg-mint/[0.08] font-medium text-ink"
                            : "border-ink/10 bg-ink/[0.03] text-ink/45 line-through"
                        }`}
                      >
                        <span className={`size-1.5 rounded-full ${enabledCmd ? "bg-mint" : "bg-ink/25"}`} aria-hidden="true" />
                        <span>{t(cmd.shortDesc)}</span>
                        <code className="font-mono text-[10px] opacity-65">/{botCommandDisplayLabel(cmd.id, commandAliases)}</code>
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="grid gap-2">
                <span className="text-xs font-medium text-ink/55">{t("店员专用命令")}</span>
                <div className="flex flex-wrap gap-1.5">
                  {staffCatalog.map((cmd) => {
                    const enabledCmd = !disabledSet.has(cmd.id);
                    return (
                      <button
                        key={cmd.id}
                        type="button"
                        aria-pressed={enabledCmd}
                        onClick={() => toggleDisabledCommand(cmd.id)}
                        className={`focus-ring inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs transition-colors ${
                          enabledCmd
                            ? "border-mint/35 bg-mint/[0.08] font-medium text-ink"
                            : "border-ink/10 bg-ink/[0.03] text-ink/45 line-through"
                        }`}
                      >
                        <span className={`size-1.5 rounded-full ${enabledCmd ? "bg-mint" : "bg-ink/25"}`} aria-hidden="true" />
                        <span>{t(cmd.shortDesc)}</span>
                        <code className="font-mono text-[10px] opacity-65">/{botCommandDisplayLabel(cmd.id, commandAliases)}</code>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {detailTab === "broadcasts" && (
        <BotAnnouncementEventPanel
          key={activeChannel}
          scopeKey={activeChannel}
          value={effectiveRule.announcements ?? emptyAnnouncements()}
          onChange={(announcements) => upsertCurrentRule({ announcements })}
          adapterId={adapterId}
          adapterCaps={adapterCaps}
          commandAliases={commandAliases}
          emptyNotice={
            isEffectiveDisabledRule
              ? t("当前群已停用命令响应，但仍可按需订阅下方的店内事件播报，用作纯通知群。")
              : undefined
          }
        />
      )}

      {detailTab === "replies" && (
        effectiveRule.role === "disabled" ? (
          <div className="rounded-2xl border border-ink/10 bg-panel px-4 py-8 text-center text-xs text-ink/60">
            {t("该群已设为「停用」，收到的命令会被忽略。如需自定义命令回复文案或按钮，请先切回「玩家群」或「管理群」。")}
          </div>
        ) : (
          <BotReplyEditor
            key={activeChannel}
            mode="single_chat"
            value={{ ...(effectiveRule.replyTemplates ?? {}) }}
            onChange={(replyTemplates) => upsertCurrentRule({ replyTemplates })}
            buttons={effectiveRule.replyButtons ?? {}}
            onButtonsChange={(replyButtons) => upsertCurrentRule({ replyButtons })}
            fallbackTemplates={defaultTemplates}
            fallbackButtons={defaultButtons}
            commandAliases={commandAliases}
            adapterId={adapterId}
            adapterCaps={adapterCaps}
            privacyModeEnabled={privacyModeEnabled}
          />
        )
      )}
    </div>
  );
}
