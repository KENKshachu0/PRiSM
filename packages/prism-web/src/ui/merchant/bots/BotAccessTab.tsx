import { useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  EyeOff,
  Plus,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  User,
  Users,
  X,
} from "lucide-react";
import {
  BOT_COMMAND_CATALOG,
  baseCommandAccessForPreset,
  botCommandDisplayLabel,
  clampCommandAccess,
  parseBotChatChannel,
  type BotChatBindingV2,
  type BotChatRole,
  type BotCommandAccess,
  type BotCommandAliasMap,
  type BotCommandCatalogEntry,
  type BotCommandId,
  type BotCommandPermissionsMap,
  type BotCommandPreset,
  type BotConfigV2,
  type PricingConfig,
} from "@prism/core";
import type { ResourceGroup, ShopBotChat, ShopBotPrivateCandidate } from "../../../api";
import { useI18n } from "../../../i18n";
import { Field, button, buttonDanger, buttonQuiet, input, primary } from "../shared";
import { EntryPricingSelector } from "./bot-studio-shared";

const ROLE_OPTIONS: ReadonlyArray<{
  value: BotChatRole;
  label: string;
  desc: string;
}> = [
  {
    value: "player",
    label: "玩家群",
    desc: "面向玩家的日常群聊；展示玩家指令面板与常规回复视图",
  },
  {
    value: "admin",
    label: "管理群",
    desc: "面向店内运维；额外展示管理面板、玩家 PRiSM ID 与店员快捷按钮",
  },
  {
    value: "disabled",
    label: "停用命令",
    desc: "白名单模式；不响应任何指令（不影响该群订阅的主动播报）",
  },
];

const PRESET_OPTIONS: ReadonlyArray<{
  value: BotCommandPreset;
  label: string;
  desc: string;
}> = [
  {
    value: "all",
    label: "全部开放",
    desc: "玩家可用查询与自助写操作（入场/退场/控机等）；店员命令默认仅店员可用",
  },
  {
    value: "readonly",
    label: "只读查询",
    desc: "玩家仅可查询余额与在店名单，写操作自动设为「仅店员」并引导去网页",
  },
];

const PROVIDER_PREFIXES = [
  { value: "qqbot", label: "QQ 官方群 (qqbot:)" },
  { value: "onebot", label: "OneBot QQ 群 (onebot:)" },
  { value: "telegram", label: "Telegram (telegram:)" },
  { value: "discord", label: "Discord (discord:)" },
] as const;

const PRIVATE_ROLE_LABELS: Record<BotChatRole, string> = {
  player: "常规私聊",
  admin: "管理视图",
  disabled: "停用私聊",
};

const PERMISSION_SECTIONS: ReadonlyArray<{
  id: string;
  label: string;
  items: readonly BotCommandCatalogEntry[];
}> = [
  {
    id: "queries",
    label: "玩家查询命令",
    items: BOT_COMMAND_CATALOG.filter((e) => !e.staffOnly && !e.requiresEffect),
  },
  {
    id: "effects",
    label: "玩家写操作与设备控制",
    items: BOT_COMMAND_CATALOG.filter((e) => !e.staffOnly && e.requiresEffect),
  },
  {
    id: "staff",
    label: "店员管理命令",
    items: BOT_COMMAND_CATALOG.filter((e) => e.staffOnly),
  },
];

const ACCESS_CHOICES: ReadonlyArray<{
  value: BotCommandAccess;
  label: string;
  activeTone: string;
}> = [
  {
    value: "all",
    label: "所有人",
    activeTone: "border-emerald-500/40 bg-emerald-500/15 font-semibold text-emerald-700 dark:text-emerald-300",
  },
  {
    value: "staff",
    label: "仅店员",
    activeTone: "border-sky-500/40 bg-sky-500/15 font-semibold text-sky-700 dark:text-sky-300",
  },
  {
    value: "disabled",
    label: "停用",
    activeTone: "border-rose-500/40 bg-rose-500/15 font-semibold text-rose-700 dark:text-rose-300",
  },
];

export type BotAccessTabProps = {
  config: BotConfigV2;
  chats: readonly ShopBotChat[];
  privateCandidates?: readonly ShopBotPrivateCandidate[];
  remarks: Record<string, string>;
  resourceGroups: readonly ResourceGroup[];
  pricingPlans: readonly PricingConfig[];
  canWrite: boolean;
  onChangeConfig: (next: BotConfigV2) => void;
  onChangeRemark: (channel: string, remark: string) => void;
};

function roleLabel(role: BotChatRole, isPrivate = false): string {
  if (isPrivate) return PRIVATE_ROLE_LABELS[role];
  return ROLE_OPTIONS.find((r) => r.value === role)?.label ?? role;
}

function presetLabel(preset: BotCommandPreset): string {
  return PRESET_OPTIONS.find((p) => p.value === preset)?.label ?? preset;
}

function CommandPermissionsMatrix({
  aliases,
  overrides,
  canWrite,
  compact,
  inheritedAccessFor,
  onSetCommandAccess,
}: {
  aliases?: BotCommandAliasMap;
  overrides?: BotCommandPermissionsMap;
  canWrite: boolean;
  compact?: boolean;
  inheritedAccessFor: (cmdId: BotCommandId) => BotCommandAccess;
  onSetCommandAccess: (cmdId: BotCommandId, next: BotCommandAccess) => void;
}) {
  const { t } = useI18n();

  return (
    <div className="space-y-4">
      {PERMISSION_SECTIONS.map((sec) => (
        <div key={sec.id}>
          <div className="mb-1.5 text-[11.5px] font-semibold text-ink/55">{t(sec.label)}</div>
          <div className={`grid gap-1.5 ${compact ? "grid-cols-1" : "sm:grid-cols-2"}`}>
            {sec.items.map((cmd) => {
              const inherited = inheritedAccessFor(cmd.id);
              const rawOverride = overrides?.[cmd.id];
              const effective = clampCommandAccess(cmd.id, rawOverride ?? inherited);
              const isOverridden = rawOverride !== undefined && clampCommandAccess(cmd.id, rawOverride) !== inherited;
              const choices = cmd.staffOnly ? ACCESS_CHOICES.filter((c) => c.value !== "all") : ACCESS_CHOICES;

              return (
                <div
                  key={cmd.id}
                  className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 transition-colors ${
                    isOverridden ? "border-sky-500/30 bg-sky-500/[0.03]" : "border-ink/10 bg-panel"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-mono text-[12px] font-semibold text-ink">
                        /{botCommandDisplayLabel(cmd.id, aliases)}
                      </span>
                      {isOverridden && (
                        <span
                          className="size-1.5 shrink-0 rounded-full bg-sky-500"
                          title={t("已单独覆盖")}
                        />
                      )}
                    </div>
                    <div className="truncate text-[11px] text-ink/50">{cmd.shortDesc}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1 rounded-full border border-ink/10 bg-ink/[0.025] p-0.5">
                    {choices.map((choice) => {
                      const active = effective === choice.value;
                      return (
                        <button
                          key={choice.value}
                          type="button"
                          disabled={!canWrite}
                          onClick={() => onSetCommandAccess(cmd.id, choice.value)}
                          className={`rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
                            active
                              ? choice.activeTone
                              : "border-transparent text-ink/55 hover:text-ink"
                          }`}
                        >
                          {t(choice.label)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

export function BotAccessTab({
  config,
  chats,
  privateCandidates = [],
  remarks,
  resourceGroups,
  pricingPlans,
  canWrite,
  onChangeConfig,
  onChangeRemark,
}: BotAccessTabProps) {
  const { t } = useI18n();
  const [listTab, setListTab] = useState<"group" | "private">("group");
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const [candidateSearch, setCandidateSearch] = useState("");
  const [showManualPrivateAdd, setShowManualPrivateAdd] = useState(false);
  const [addProvider, setAddProvider] = useState<string>(
    config.connection.adapter === "qq_official" ? "qqbot" : "onebot",
  );
  const [addTarget, setAddTarget] = useState("");
  const [addRemark, setAddRemark] = useState("");
  const [addError, setAddError] = useState("");
  const [showDefaultMatrix, setShowDefaultMatrix] = useState(false);
  const [drawerChannel, setDrawerChannel] = useState<string | null>(null);
  const [copyFromChannel, setCopyFromChannel] = useState("");

  const profiles = config.broadcasts.profiles;
  const aliases = config.commands.aliases;
  const defaultOverrideCount = Object.keys(config.access.defaultCommandPermissions ?? {}).length;

  const { allRows, existingPrivateChannels } = useMemo(() => {
    const candidateByChannel = new Map(privateCandidates.map((c) => [c.channel, c]));
    const byChannel = new Map<string, ShopBotChat>();
    for (const chat of chats) {
      byChannel.set(chat.channel, chat);
    }
    for (const ch of Object.keys(config.access.chats)) {
      if (!byChannel.has(ch)) {
        const parsed = parseBotChatChannel(ch);
        const cand = candidateByChannel.get(ch);
        const candFetchedName =
          cand && cand.displayName !== cand.playerId ? cand.displayName : undefined;
        byChannel.set(ch, {
          channel: ch,
          provider: parsed?.provider ?? "custom",
          kind: parsed?.kind ?? "group",
          targetId: parsed?.targetId ?? ch,
          ...(candFetchedName ? { fetchedName: candFetchedName } : {}),
          ...(cand ? { playerId: cand.playerId, isStaff: cand.isStaff } : {}),
          displayName: cand?.displayName || remarks[ch]?.trim() || ch,
          botIds: [],
          rejectProactive: false,
          manual: true,
        });
      }
    }
    const existingPrivate = new Set(
      [...byChannel.values()]
        .filter((c) => c.kind === "private")
        .map((c) => c.channel),
    );
    const q = search.trim().toLowerCase();
    const rows = [...byChannel.values()]
      .filter((chat) => {
        if (!q) return true;
        const label = chat.fetchedName?.trim() || remarks[chat.channel] || chat.remark || "";
        return (
          chat.channel.toLowerCase().includes(q) ||
          chat.targetId.toLowerCase().includes(q) ||
          label.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const aCfg = config.access.chats[a.channel] ? 0 : 1;
        const bCfg = config.access.chats[b.channel] ? 0 : 1;
        if (aCfg !== bCfg) return aCfg - bCfg;
        return a.channel.localeCompare(b.channel);
      });
    return { allRows: rows, existingPrivateChannels: existingPrivate };
  }, [chats, privateCandidates, config.access.chats, remarks, search]);

  const groupRows = useMemo(() => allRows.filter((c) => c.kind !== "private"), [allRows]);
  const privateRows = useMemo(() => allRows.filter((c) => c.kind === "private"), [allRows]);
  const visibleRows = listTab === "group" ? groupRows : privateRows;

  const availablePrivateCandidates = useMemo(() => {
    const q = candidateSearch.trim().toLowerCase();
    return privateCandidates.filter((cand) => {
      if (existingPrivateChannels.has(cand.channel)) return false;
      if (!q) return true;
      return (
        cand.displayName.toLowerCase().includes(q) ||
        cand.channel.toLowerCase().includes(q) ||
        cand.targetId.toLowerCase().includes(q) ||
        cand.playerId.toLowerCase().includes(q)
      );
    });
  }, [privateCandidates, existingPrivateChannels, candidateSearch]);

  const updateAccess = (patch: Partial<BotConfigV2["access"]>) => {
    onChangeConfig({
      ...config,
      access: {
        ...config.access,
        ...patch,
      },
    });
  };

  const updateChatBinding = (channel: string, updater: (prev: BotChatBindingV2) => BotChatBindingV2 | null) => {
    const prev = config.access.chats[channel] ?? {};
    const nextBinding = updater(prev);
    const nextChats = { ...config.access.chats };
    if (!nextBinding || Object.keys(nextBinding).length === 0) {
      delete nextChats[channel];
    } else {
      nextChats[channel] = nextBinding;
    }
    updateAccess({ chats: nextChats });
  };

  const toggleProfileOnChat = (channel: string, profileId: string) => {
    updateChatBinding(channel, (prev) => {
      const current = prev.broadcastProfileIds ?? [];
      const has = current.includes(profileId);
      const nextIds = has ? current.filter((id) => id !== profileId) : [...current, profileId];
      const next: BotChatBindingV2 = { ...prev };
      if (nextIds.length) next.broadcastProfileIds = nextIds;
      else delete next.broadcastProfileIds;
      return next;
    });
  };

  const setDefaultCommandAccess = (cmdId: BotCommandId, nextAccess: BotCommandAccess) => {
    const clamped = clampCommandAccess(cmdId, nextAccess);
    const base = baseCommandAccessForPreset(cmdId, config.access.defaultCommandPreset);
    const nextMap: BotCommandPermissionsMap = { ...(config.access.defaultCommandPermissions ?? {}) };
    if (clamped === base) {
      delete nextMap[cmdId];
    } else {
      nextMap[cmdId] = clamped;
    }
    const nextAccessObj = { ...config.access };
    if (Object.keys(nextMap).length) nextAccessObj.defaultCommandPermissions = nextMap;
    else delete nextAccessObj.defaultCommandPermissions;
    onChangeConfig({ ...config, access: nextAccessObj });
  };

  const setDefaultCommandPreset = (preset: BotCommandPreset) => {
    const current = config.access.defaultCommandPermissions ?? {};
    const pruned: BotCommandPermissionsMap = {};
    for (const [k, v] of Object.entries(current)) {
      const id = k as BotCommandId;
      if (v && clampCommandAccess(id, v) !== baseCommandAccessForPreset(id, preset)) {
        pruned[id] = clampCommandAccess(id, v);
      }
    }
    const nextAccessObj = { ...config.access, defaultCommandPreset: preset };
    if (Object.keys(pruned).length) nextAccessObj.defaultCommandPermissions = pruned;
    else delete nextAccessObj.defaultCommandPermissions;
    onChangeConfig({ ...config, access: nextAccessObj });
  };

  const addPrivateCandidate = (cand: ShopBotPrivateCandidate) => {
    if (!config.access.chats[cand.channel]) {
      updateChatBinding(cand.channel, () => ({
        role: config.access.defaultRole === "disabled" ? "player" : "inherit",
      }));
    }
    setCandidateSearch("");
    setAdding(false);
  };

  const handleAddChat = () => {
    const raw = addTarget.trim();
    if (listTab === "private") {
      if (!raw) {
        setAddError(t("请填写用户 ID 或 OpenID"));
        return;
      }
      let candidate: string;
      if (raw.includes(":")) {
        if (raw.toLowerCase().startsWith("private:")) {
          candidate = `${addProvider}:${raw}`;
        } else if (/^[^:]+:private:/i.test(raw)) {
          candidate = raw;
        } else {
          const idx = raw.indexOf(":");
          candidate = `${raw.slice(0, idx)}:private:${raw.slice(idx + 1)}`;
        }
      } else {
        candidate = `${addProvider}:private:${raw}`;
      }
      const parsed = parseBotChatChannel(candidate);
      if (!parsed || parsed.kind !== "private") {
        setAddError(t("私聊地址格式无效，请检查后重试"));
        return;
      }
      setAddError("");
      const existingChat = chats.find((c) => c.channel === parsed.channel);
      if (addRemark.trim() && !existingChat?.fetchedName?.trim()) {
        onChangeRemark(parsed.channel, addRemark.trim());
      }
      if (!config.access.chats[parsed.channel]) {
        updateChatBinding(parsed.channel, () => ({
          role: config.access.defaultRole === "disabled" ? "player" : "inherit",
        }));
      }
      setAddTarget("");
      setAddRemark("");
      setShowManualPrivateAdd(false);
      setAdding(false);
      return;
    }

    if (!raw) {
      setAddError(t("请填写群号或群 OpenID"));
      return;
    }
    const candidate = raw.includes(":") ? raw : `${addProvider}:${raw}`;
    const parsed = parseBotChatChannel(candidate);
    if (!parsed) {
      setAddError(t("群聊地址格式无效，请检查后重试"));
      return;
    }
    setAddError("");
    const existingChat = chats.find((c) => c.channel === parsed.channel);
    if (addRemark.trim() && !existingChat?.fetchedName?.trim()) {
      onChangeRemark(parsed.channel, addRemark.trim());
    }
    if (!config.access.chats[parsed.channel]) {
      updateChatBinding(parsed.channel, () => ({
        role: config.access.defaultRole === "disabled" ? "player" : "inherit",
      }));
    }
    if (parsed.kind === "private") {
      setListTab("private");
    }
    setAddTarget("");
    setAddRemark("");
    setAdding(false);
  };

  const drawerBinding = drawerChannel ? (config.access.chats[drawerChannel] ?? {}) : null;
  const drawerChat = drawerChannel ? allRows.find((r) => r.channel === drawerChannel) : null;
  const drawerIsPrivate = drawerChat?.kind === "private";
  const drawerEffectiveRole: BotChatRole =
    drawerBinding?.role && drawerBinding.role !== "inherit"
      ? drawerBinding.role
      : config.access.defaultRole;
  const drawerEffectivePreset: BotCommandPreset =
    drawerBinding?.commandPreset && drawerBinding.commandPreset !== "inherit"
      ? drawerBinding.commandPreset
      : config.access.defaultCommandPreset;

  const startablePlans = useMemo(
    () => pricingPlans.filter((p) => p.enabled && p.status === "active" && p.kind !== "time.cap"),
    [pricingPlans],
  );

  const hasDrawerCustom = (channel: string) => {
    const b = config.access.chats[channel];
    if (!b) return false;
    return (
      Object.keys(b.commandPermissions ?? {}).length > 0 ||
      b.entryPricingOverride !== undefined
    );
  };

  return (
    <div className="grid gap-5">
      {/* Default Policy Card */}
      <section className="admin-card space-y-5 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-[15px] font-semibold text-ink">{t("默认群聊与私聊规则")}</h2>
            <p className="mt-0.5 text-xs text-ink/55">
              {t("未在下方列表中单独设置的群聊，以及私聊会话，均按此默认规则响应。")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label
              title={t("开启后，已绑定店员账号的成员可在任意非停用群或私聊中使用加减款、强制结账、动态等管理指令")}
              className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-ink/10 bg-ink/[0.025] px-3 py-1.5 text-xs text-ink/85"
            >
              <input
                type="checkbox"
                className="accent-ink"
                checked={config.access.staffCommands}
                disabled={!canWrite}
                onChange={(e) => updateAccess({ staffCommands: e.target.checked })}
              />
              <ShieldCheck size={13} className="text-sky-600" />
              <span>{t("启用店员命令")}</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-full border border-ink/10 bg-ink/[0.025] px-3 py-1.5 text-xs text-ink/80">
              <input
                type="checkbox"
                className="accent-ink"
                checked={config.access.defaultIgnorePrivacy}
                disabled={!canWrite}
                onChange={(e) => updateAccess({ defaultIgnorePrivacy: e.target.checked })}
              />
              <span>{t("默认忽略隐私模式")}</span>
            </label>
          </div>
        </div>

        {/* Layer 1: Chat Identity */}
        <div>
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
            <span className="text-xs font-semibold text-ink/75">{t("1. 默认群身份")}</span>
            <span className="text-[11px] text-ink/50">
              {t("决定展示哪种指令面板、是否显示玩家 PRiSM ID 与店员快捷按钮；店员在非停用群同样可执行管理命令")}
            </span>
          </div>
          <div className="grid gap-2.5 sm:grid-cols-3">
            {ROLE_OPTIONS.map((opt) => {
              const active = config.access.defaultRole === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  disabled={!canWrite}
                  onClick={() => updateAccess({ defaultRole: opt.value })}
                  className={`focus-ring rounded-2xl border p-3 text-left transition-all ${
                    active
                      ? "border-ink bg-ink/[0.04] shadow-sm"
                      : "border-ink/10 bg-panel hover:border-ink/25"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13.5px] font-semibold text-ink">{t(opt.label)}</span>
                    {active && (
                      <span className="inline-flex size-5 items-center justify-center rounded-full bg-ink text-white">
                        <Check size={12} />
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-ink/55">{t(opt.desc)}</p>
                </button>
              );
            })}
          </div>
        </div>

        {/* Layer 2: Unified 3-State Command Permissions */}
        {config.access.defaultRole !== "disabled" && (
          <div className="space-y-3 border-t border-ink/8 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-xs font-semibold text-ink/75">{t("2. 默认命令权限（所有人 / 仅店员 / 停用）")}</div>
                <p className="mt-0.5 text-[11px] text-ink/50">
                  {t(PRESET_OPTIONS.find((p) => p.value === config.access.defaultCommandPreset)?.desc ?? "")}
                </p>
              </div>
              <div className="inline-flex rounded-full border border-ink/12 bg-ink/[0.03] p-0.5">
                {PRESET_OPTIONS.map((preset) => {
                  const active = config.access.defaultCommandPreset === preset.value;
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      disabled={!canWrite}
                      onClick={() => setDefaultCommandPreset(preset.value)}
                      className={`rounded-full px-3.5 py-1 text-xs font-medium transition-colors ${
                        active
                          ? "bg-ink text-white shadow-sm"
                          : "text-ink/65 hover:text-ink"
                      }`}
                    >
                      {t(preset.label)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                className="-ml-2 inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-ink/70 transition-colors hover:bg-ink/[0.04] hover:text-ink"
                onClick={() => setShowDefaultMatrix((v) => !v)}
              >
                {showDefaultMatrix ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                <span>{showDefaultMatrix ? t("收起默认单条命令权限") : t("展开自定义单条命令权限")}</span>
                {defaultOverrideCount > 0 && (
                  <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300">
                    {defaultOverrideCount} {t("项覆写")}
                  </span>
                )}
              </button>
              {canWrite && defaultOverrideCount > 0 && (
                <button
                  type="button"
                  className="text-xs text-ink/50 hover:text-ink"
                  onClick={() => {
                    const nextAccessObj = { ...config.access };
                    delete nextAccessObj.defaultCommandPermissions;
                    onChangeConfig({ ...config, access: nextAccessObj });
                  }}
                >
                  {t("清除全部覆写，恢复预设")}
                </button>
              )}
            </div>

            {showDefaultMatrix && (
              <div className="rounded-2xl border border-ink/8 bg-ink/[0.015] p-3.5">
                <CommandPermissionsMatrix
                  aliases={aliases}
                  overrides={config.access.defaultCommandPermissions}
                  canWrite={canWrite}
                  inheritedAccessFor={(cmdId) =>
                    baseCommandAccessForPreset(cmdId, config.access.defaultCommandPreset)
                  }
                  onSetCommandAccess={setDefaultCommandAccess}
                />
              </div>
            )}
          </div>
        )}
      </section>

      {/* Single-Screen Interactive Chat Table (Groups vs Private Targets) */}
      <section className="admin-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-ink/8 px-5 py-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-[15px] font-semibold text-ink">
                {t("会话列表与订阅绑定")}
              </h2>
              <div
                role="tablist"
                aria-label={t("会话类型")}
                className="inline-flex items-center gap-1 rounded-full border border-ink/10 bg-ink/[0.03] p-0.5"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={listTab === "group"}
                  onClick={() => {
                    setListTab("group");
                    setAdding(false);
                    setAddError("");
                    setShowManualPrivateAdd(false);
                    setCandidateSearch("");
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                    listTab === "group"
                      ? "bg-panel text-ink shadow-sm"
                      : "text-ink/55 hover:text-ink"
                  }`}
                >
                  <Users size={12} />
                  <span>{t("群聊")}</span>
                  <span className="rounded-full bg-ink/[0.08] px-1.5 py-0.2 text-[10.5px] tabular-nums">
                    {groupRows.length}
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={listTab === "private"}
                  onClick={() => {
                    setListTab("private");
                    setAdding(false);
                    setAddError("");
                    setShowManualPrivateAdd(false);
                    setCandidateSearch("");
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                    listTab === "private"
                      ? "bg-panel text-ink shadow-sm"
                      : "text-ink/55 hover:text-ink"
                  }`}
                >
                  <User size={12} />
                  <span>{t("私聊对象")}</span>
                  <span className="rounded-full bg-ink/[0.08] px-1.5 py-0.2 text-[10.5px] tabular-nums">
                    {privateRows.length}
                  </span>
                </button>
              </div>
            </div>
            <p className="text-xs text-ink/55">
              {listTab === "private"
                ? t("普通玩家私聊不会自动进入列表；这里仅展示已主动配置播报订阅或独立权限的店员 / 玩家私聊对象。")
                : config.connection.adapter === "qq_official"
                  ? t("已自动按当前 QQ 官方机器人隔离群 OpenID；拉机器人入群后会自动出现在这里，普通私聊不会自动录入。")
                  : t("在群内发送一次命令后会自动记录到列表，也可手动添加群聊并绑定权限与播报方案（普通私聊不会自动录入）。")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                size={14}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink/40"
              />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t(listTab === "private" ? "搜索私聊对象或用户 ID…" : "搜索群名或群地址…")}
                className={`${input} !min-h-9 !w-52 !rounded-full !pl-8 !text-xs`}
              />
            </div>
            {canWrite && (
              <button
                type="button"
                className={`${button} !min-h-9`}
                onClick={() => {
                  setAddError("");
                  setAdding((v) => !v);
                }}
              >
                <Plus size={14} />
                {t(listTab === "private" ? "添加私聊对象" : "添加群聊")}
              </button>
            )}
          </div>
        </div>

        {adding && canWrite && listTab === "group" && (
          <div className="border-b border-ink/8 bg-ink/[0.02] px-5 py-3.5">
            <div className="flex flex-wrap items-end gap-2.5">
              <div className="min-w-[165px]">
                <label className="mb-1 block text-[11px] font-medium text-ink/60">{t("平台")}</label>
                <select
                  className={`${input} !min-h-9 !text-xs`}
                  value={addProvider}
                  onChange={(e) => setAddProvider(e.target.value)}
                >
                  {PROVIDER_PREFIXES.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="min-w-[220px] flex-1">
                <label className="mb-1 block text-[11px] font-medium text-ink/60">
                  {t("群号 / OpenID（或完整地址）")}
                </label>
                <input
                  type="text"
                  className={`${input} !min-h-9 !font-mono !text-xs`}
                  placeholder={addProvider === "qqbot" ? "GROUP_OPENID_..." : "123456789"}
                  value={addTarget}
                  onChange={(e) => setAddTarget(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleAddChat();
                  }}
                />
              </div>
              <div className="min-w-[160px]">
                <label className="mb-1 block text-[11px] font-medium text-ink/60">{t("群备注（可选）")}</label>
                <input
                  type="text"
                  className={`${input} !min-h-9 !text-xs`}
                  placeholder={t("例如：店员运维群")}
                  value={addRemark}
                  onChange={(e) => setAddRemark(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleAddChat();
                  }}
                />
              </div>
              <button type="button" className={`${primary} !min-h-9`} onClick={handleAddChat}>
                {t("加入列表")}
              </button>
              <button type="button" className={`${buttonQuiet} !min-h-9`} onClick={() => setAdding(false)}>
                {t("取消")}
              </button>
            </div>
            {addError && <p className="mt-1.5 text-xs text-rose-600">{addError}</p>}
          </div>
        )}

        {adding && canWrite && listTab === "private" && (
          <div className="space-y-3 border-b border-ink/8 bg-ink/[0.02] px-5 py-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-ink">
                  {t("选择已绑定身份的店员或玩家（自动带出私聊地址）")}
                </div>
                <p className="mt-0.5 text-[11px] text-ink/50">
                  {t("店员优先置顶展示；选中后即可为其分配播报方案或私聊权限。")}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search
                    size={13}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink/40"
                  />
                  <input
                    type="text"
                    value={candidateSearch}
                    onChange={(e) => setCandidateSearch(e.target.value)}
                    placeholder={t("搜索昵称、玩家 ID 或平台号…")}
                    className={`${input} !min-h-8 !w-56 !rounded-full !pl-7 !text-xs`}
                  />
                </div>
                <button
                  type="button"
                  className={`${buttonQuiet} !min-h-8 !text-xs`}
                  onClick={() => {
                    setAddError("");
                    setShowManualPrivateAdd((v) => !v);
                  }}
                >
                  {t(showManualPrivateAdd ? "收起手动填写" : "手动填写用户 ID")}
                </button>
                <button
                  type="button"
                  className={`${buttonQuiet} !min-h-8 !text-xs`}
                  onClick={() => setAdding(false)}
                >
                  {t("关闭")}
                </button>
              </div>
            </div>

            {availablePrivateCandidates.length === 0 ? (
              <div className="rounded-xl border border-dashed border-ink/15 bg-panel/60 px-4 py-3 text-xs text-ink/55">
                {privateCandidates.length === 0
                  ? t("当前暂无可选择的已绑定店员或玩家身份，可点击右上角「手动填写用户 ID」。")
                  : t("没有匹配的未添加私聊对象。")}
              </div>
            ) : (
              <div className="grid max-h-56 gap-2 overflow-y-auto pr-1 sm:grid-cols-2 lg:grid-cols-3">
                {availablePrivateCandidates.map((cand) => (
                  <div
                    key={cand.channel}
                    className="flex items-center justify-between gap-2 rounded-xl border border-ink/10 bg-panel px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-ink">{cand.displayName}</span>
                        {cand.isStaff && (
                          <span className="shrink-0 rounded-full bg-indigo-500/12 px-1.5 py-0.2 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                            {t("店员")}
                          </span>
                        )}
                      </div>
                      <code className="mt-0.5 block truncate font-mono text-[10.5px] text-ink/50">
                        {cand.channel}
                      </code>
                    </div>
                    <button
                      type="button"
                      onClick={() => addPrivateCandidate(cand)}
                      className={`${button} !min-h-7 shrink-0 !px-2.5 !text-[11px]`}
                    >
                      <Plus size={12} />
                      {t("添加")}
                    </button>
                  </div>
                ))}
              </div>
            )}

            {showManualPrivateAdd && (
              <div className="border-t border-ink/8 pt-3">
                <div className="flex flex-wrap items-end gap-2.5">
                  <div className="min-w-[175px]">
                    <label className="mb-1 block text-[11px] font-medium text-ink/60">{t("平台")}</label>
                    <select
                      className={`${input} !min-h-9 !text-xs`}
                      value={config.connection.adapter === "qq_official" ? "qqbot" : addProvider}
                      disabled={config.connection.adapter === "qq_official"}
                      onChange={(e) => setAddProvider(e.target.value)}
                    >
                      {(config.connection.adapter === "qq_official"
                        ? [{ value: "qqbot", label: "QQ 官方私聊 (qqbot:private:)" }]
                        : [
                            { value: "onebot", label: "OneBot QQ 私聊 (onebot:private:)" },
                            { value: "telegram", label: "Telegram 私聊 (telegram:private:)" },
                            { value: "discord", label: "Discord 私聊 (discord:private:)" },
                            { value: "qqbot", label: "QQ 官方私聊 (qqbot:private:)" },
                          ]
                      ).map((p) => (
                        <option key={p.value} value={p.value}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="min-w-[220px] flex-1">
                    <label className="mb-1 block text-[11px] font-medium text-ink/60">
                      {t("用户 ID / OpenID（或完整地址）")}
                    </label>
                    <input
                      type="text"
                      className={`${input} !min-h-9 !font-mono !text-xs`}
                      placeholder={
                        (config.connection.adapter === "qq_official" ? "qqbot" : addProvider) === "qqbot"
                          ? "USER_OPENID_..."
                          : "123456789"
                      }
                      value={addTarget}
                      onChange={(e) => setAddTarget(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") handleAddChat();
                      }}
                    />
                  </div>
                  <div className="min-w-[160px]">
                    <label className="mb-1 block text-[11px] font-medium text-ink/60">{t("私聊备注（可选）")}</label>
                    <input
                      type="text"
                      className={`${input} !min-h-9 !text-xs`}
                      placeholder={t("例如：值班店员")}
                      value={addRemark}
                      onChange={(e) => setAddRemark(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") handleAddChat();
                      }}
                    />
                  </div>
                  <button type="button" className={`${primary} !min-h-9`} onClick={handleAddChat}>
                    {t("加入列表")}
                  </button>
                </div>
                {addError && <p className="mt-1.5 text-xs text-rose-600">{addError}</p>}
              </div>
            )}
          </div>
        )}

        {visibleRows.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm font-medium text-ink/75">
              {t(listTab === "private" ? "暂无已配置的私聊对象" : "暂无已记录的群聊")}
            </p>
            <p className="mt-1 text-xs text-ink/50">
              {t(
                listTab === "private"
                  ? "普通玩家私聊不会自动录入此处；点击右上角「添加私聊对象」可从店员/玩家列表中挑选并绑定播报方案。"
                  : "机器人加入群聊并收到消息后会自动出现在这里，也可点击右上角「添加群聊」提前预设权限与播报方案。",
              )}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[840px] border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-ink/8 bg-ink/[0.02] text-[11.5px] font-medium text-ink/55">
                  <th className="px-5 py-2.5">{t(listTab === "private" ? "私聊对象与地址" : "群聊名称与地址")}</th>
                  <th className="w-36 px-3 py-2.5">{t(listTab === "private" ? "会话角色" : "群身份")}</th>
                  <th className="w-44 px-3 py-2.5">{t("命令权限")}</th>
                  <th className="w-24 px-3 py-2.5 text-center">{t("忽略隐私")}</th>
                  <th className="px-3 py-2.5">{t("订阅播报方案")}</th>
                  <th className="w-24 px-5 py-2.5 text-right">{t("操作")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-ink/8">
                {visibleRows.map((chat) => {
                  const isPrivateRow = chat.kind === "private";
                  const binding = config.access.chats[chat.channel];
                  const selectedRole = binding?.role ?? "inherit";
                  const effectiveRole: BotChatRole =
                    selectedRole === "inherit" ? config.access.defaultRole : selectedRole;
                  const selectedPreset = binding?.commandPreset ?? "inherit";
                  const overrideCount = Object.keys(binding?.commandPermissions ?? {}).length;
                  const effectiveIgnorePrivacy =
                    binding?.ignorePrivacy !== undefined
                      ? binding.ignorePrivacy
                      : config.access.defaultIgnorePrivacy;
                  const subscribedIds = new Set(binding?.broadcastProfileIds ?? []);
                  const fetchedName = chat.fetchedName?.trim() || "";
                  const remarkVal = remarks[chat.channel] ?? chat.remark ?? "";

                  return (
                    <tr key={chat.channel} className="align-middle transition-colors hover:bg-ink/[0.015]">
                      <td className="px-5 py-3">
                        <div className="grid gap-1">
                          {fetchedName ? (
                            <div className="truncate px-1.5 py-0.5 text-[13.5px] font-medium text-ink">
                              {fetchedName}
                            </div>
                          ) : (
                            <input
                              type="text"
                              disabled={!canWrite}
                              value={remarkVal}
                              placeholder={t(isPrivateRow ? "填写私聊备注…" : "未获取到群名，点击填写备注…")}
                              onChange={(e) => onChangeRemark(chat.channel, e.target.value)}
                              className={`w-full max-w-[230px] rounded-lg border px-1.5 py-0.5 text-[13.5px] font-medium text-ink transition-colors hover:border-ink/20 focus:border-ink/35 focus:bg-panel focus:outline-none ${
                                remarkVal
                                  ? "border-transparent bg-transparent"
                                  : "border-dashed border-ink/18 bg-ink/[0.015]"
                              }`}
                            />
                          )}
                          <div className="flex flex-wrap items-center gap-1.5 px-1.5">
                            <code className="rounded bg-ink/[0.05] px-1.5 py-0.5 font-mono text-[11px] text-ink/60">
                              {chat.channel}
                            </code>
                            {isPrivateRow && (
                              <span className="rounded-full bg-ink/[0.06] px-2 py-0.5 text-[10.5px] font-medium text-ink/65">
                                {t("私聊")}
                              </span>
                            )}
                            {chat.isStaff && (
                              <span className="rounded-full bg-indigo-500/12 px-2 py-0.5 text-[10.5px] font-medium text-indigo-700 dark:text-indigo-300">
                                {t("店员")}
                              </span>
                            )}
                            {chat.rejectProactive && (
                              <span className="rounded-full bg-rose-500/12 px-2 py-0.5 text-[10.5px] font-medium text-rose-600">
                                {t("已拒收主动消息")}
                              </span>
                            )}
                          </div>
                        </div>
                      </td>

                      <td className="px-3 py-3">
                        <select
                          disabled={!canWrite}
                          aria-label={`${chat.channel} ${t(isPrivateRow ? "会话角色" : "群身份")}`}
                          value={selectedRole}
                          onChange={(e) => {
                            const val = e.target.value as BotChatRole | "inherit";
                            updateChatBinding(chat.channel, (prev) => {
                              const next = { ...prev };
                              if (val === "inherit") delete next.role;
                              else next.role = val;
                              return next;
                            });
                          }}
                          className={`${input} !min-h-8 !w-auto !rounded-xl !py-1 !text-xs`}
                        >
                          <option value="inherit">
                            {t("跟随默认")}（{t(roleLabel(config.access.defaultRole, isPrivateRow))}）
                          </option>
                          {ROLE_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {t(roleLabel(opt.value, isPrivateRow))}
                            </option>
                          ))}
                        </select>
                      </td>

                      <td className="px-3 py-3">
                        {effectiveRole === "disabled" ? (
                          <span className="inline-flex rounded-full bg-ink/[0.05] px-2.5 py-1 text-[11.5px] text-ink/45">
                            {t(isPrivateRow ? "私聊已停用" : "整群已停用")}
                          </span>
                        ) : (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <select
                              disabled={!canWrite}
                              aria-label={`${chat.channel} ${t("命令权限")}`}
                              value={selectedPreset}
                              onChange={(e) => {
                                const val = e.target.value as BotCommandPreset | "inherit";
                                updateChatBinding(chat.channel, (prev) => {
                                  const next = { ...prev };
                                  if (val === "inherit") delete next.commandPreset;
                                  else next.commandPreset = val;
                                  return next;
                                });
                              }}
                              className={`${input} !min-h-8 !w-auto !rounded-xl !py-1 !text-xs`}
                            >
                              <option value="inherit">
                                {t("跟随默认")}（{t(presetLabel(config.access.defaultCommandPreset))}）
                              </option>
                              {PRESET_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {t(opt.label)}
                                </option>
                              ))}
                            </select>
                            {overrideCount > 0 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setDrawerChannel(chat.channel);
                                  setCopyFromChannel("");
                                }}
                                className="rounded-full bg-sky-500/12 px-2 py-0.5 text-[10.5px] font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
                              >
                                +{overrideCount} {t("项微调")}
                              </button>
                            )}
                          </div>
                        )}
                      </td>

                      <td className="px-3 py-3 text-center">
                        <button
                          type="button"
                          disabled={!canWrite}
                          title={t("开启后，该群的回复与主动播报均不隐藏开启隐私模式的玩家")}
                          onClick={() =>
                            updateChatBinding(chat.channel, (prev) => ({
                              ...prev,
                              ignorePrivacy: !effectiveIgnorePrivacy,
                            }))
                          }
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                            effectiveIgnorePrivacy
                              ? "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300"
                              : "border-ink/12 bg-panel text-ink/45 hover:text-ink/75"
                          }`}
                        >
                          <EyeOff size={12} />
                          {effectiveIgnorePrivacy ? t("忽略") : t("遵循")}
                        </button>
                      </td>

                      <td className="px-3 py-3">
                        {profiles.length === 0 ? (
                          <span className="text-xs text-ink/40">{t("尚未创建播报方案")}</span>
                        ) : (
                          <div className="flex flex-wrap gap-1.5">
                            {profiles.map((profile) => {
                              const subscribed = subscribedIds.has(profile.id);
                              return (
                                <button
                                  key={profile.id}
                                  type="button"
                                  disabled={!canWrite}
                                  onClick={() => toggleProfileOnChat(chat.channel, profile.id)}
                                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition-all ${
                                    subscribed
                                      ? profile.enabled
                                        ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                                        : "border-amber-500/35 bg-amber-500/10 text-amber-700 opacity-75"
                                      : "border-ink/12 bg-panel text-ink/50 hover:border-ink/30 hover:text-ink/80"
                                  }`}
                                >
                                  {subscribed && <Check size={11} />}
                                  <span>{profile.name}</span>
                                  {!profile.enabled && subscribed && (
                                    <span className="text-[10px] opacity-75">({t("已停用")})</span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </td>

                      <td className="px-5 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            setDrawerChannel(chat.channel);
                            setCopyFromChannel("");
                          }}
                          className={`${buttonQuiet} relative !min-h-8 !px-2.5 !text-xs`}
                        >
                          <SlidersHorizontal size={13} />
                          {t("微调")}
                          {hasDrawerCustom(chat.channel) && (
                            <span className="size-1.5 rounded-full bg-sky-500" />
                          )}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Slide-Over Side Drawer for Per-Chat Fine-Tuning */}
      {drawerChannel && drawerBinding && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/30 backdrop-blur-[1px]"
          onClick={() => setDrawerChannel(null)}
        >
          <aside
            className="flex h-full w-full max-w-md flex-col border-l border-ink/10 bg-panel shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-ink/10 px-5 py-4">
              {(() => {
                const drawerLabel =
                  drawerChat?.fetchedName?.trim() || remarks[drawerChannel]?.trim() || "";
                return (
                  <div className="min-w-0">
                    <h3 className="truncate text-[15px] font-semibold text-ink">
                      {t(drawerIsPrivate ? "私聊微调" : "群聊微调")} · {drawerLabel || drawerChannel}
                    </h3>
                    {drawerLabel && (
                      <code className="mt-0.5 block truncate font-mono text-[11px] text-ink/50">
                        {drawerChannel}
                      </code>
                    )}
                  </div>
                );
              })()}
              <button
                type="button"
                className="rounded-full p-1.5 text-ink/55 hover:bg-ink/8 hover:text-ink"
                onClick={() => setDrawerChannel(null)}
                aria-label={t("关闭")}
              >
                <X size={16} />
              </button>
            </div>

            <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
              {/* Per-chat 3-state command permissions */}
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <span className="text-[13px] font-semibold text-ink">
                      {t(drawerIsPrivate ? "本私聊单条命令权限" : "本群单条命令权限")}
                    </span>
                    <div className="mt-0.5 text-[11px] text-ink/50">
                      {drawerEffectiveRole === "disabled"
                        ? t(drawerIsPrivate ? "当前私聊已停用命令" : "当前群身份为停用命令")
                        : `${t("当前基础预设")}：${t(presetLabel(drawerEffectivePreset))}`}
                    </div>
                  </div>
                  {canWrite &&
                    drawerEffectiveRole !== "disabled" &&
                    Object.keys(drawerBinding.commandPermissions ?? {}).length > 0 && (
                      <button
                        type="button"
                        className="text-xs text-ink/55 hover:text-ink"
                        onClick={() =>
                          updateChatBinding(drawerChannel, (prev) => {
                            const next = { ...prev };
                            delete next.commandPermissions;
                            return next;
                          })
                        }
                      >
                        {t("恢复跟随默认")}
                      </button>
                    )}
                </div>

                {drawerEffectiveRole === "disabled" ? (
                  <p className="rounded-xl border border-ink/10 bg-ink/[0.025] px-3 py-2.5 text-xs leading-relaxed text-ink/60">
                    {t(
                      drawerIsPrivate
                        ? "该私聊已设为「停用私聊」，不响应任何指令。如需微调单条命令，请先将身份设为「常规私聊」或「管理视图」。"
                        : "该群身份为「停用命令」，不响应任何指令。如需微调单条命令，请先将群身份设为「玩家群」或「管理群」。",
                    )}
                  </p>
                ) : (
                  <>
                    <p className="text-xs text-ink/55">
                      {t(
                        drawerIsPrivate
                          ? "支持在「只读查询」下单独放开指定命令，或在「全部开放」下将高风险命令设为仅店员 / 停用。"
                          : "支持在「只读查询」群中单独放开指定命令，或在「全部开放」群中将高风险命令设为仅店员 / 停用。",
                      )}
                    </p>
                    <CommandPermissionsMatrix
                      compact
                      aliases={aliases}
                      overrides={drawerBinding.commandPermissions}
                      canWrite={canWrite}
                      inheritedAccessFor={(cmdId) =>
                        clampCommandAccess(
                          cmdId,
                          config.access.defaultCommandPermissions?.[cmdId] ??
                            baseCommandAccessForPreset(cmdId, drawerEffectivePreset),
                        )
                      }
                      onSetCommandAccess={(cmdId, nextAccess) => {
                        const inherited = clampCommandAccess(
                          cmdId,
                          config.access.defaultCommandPermissions?.[cmdId] ??
                            baseCommandAccessForPreset(cmdId, drawerEffectivePreset),
                        );
                        const clamped = clampCommandAccess(cmdId, nextAccess);
                        updateChatBinding(drawerChannel, (prev) => {
                          const nextPerms = { ...(prev.commandPermissions ?? {}) };
                          if (clamped === inherited) {
                            delete nextPerms[cmdId];
                          } else {
                            nextPerms[cmdId] = clamped;
                          }
                          const next = { ...prev };
                          if (Object.keys(nextPerms).length) next.commandPermissions = nextPerms;
                          else delete next.commandPermissions;
                          return next;
                        });
                      }}
                    />
                  </>
                )}
              </div>

              {/* Per-chat /login entry pricing override */}
              <div className="space-y-2.5 border-t border-ink/8 pt-4">
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-semibold text-ink">
                    {t(drawerIsPrivate ? "本私聊入场计费覆盖" : "本群入场计费覆盖")}
                  </span>
                  <span className="text-[11px] text-ink/45">/login</span>
                </div>
                <p className="text-xs text-ink/55">
                  {t(
                    drawerIsPrivate
                      ? "默认跟随机器人全局入场方案；如需让该私聊用户使用单独计费方案，可在此覆盖。"
                      : "默认跟随机器人全局入场方案；如需让某个特定群（如包场群、活动群）使用单独计费方案，可在此覆盖。",
                  )}
                </p>
                <EntryPricingSelector
                  allowInherit
                  selectClassName={`${input} !min-h-9 !text-xs`}
                  value={drawerBinding.entryPricingOverride}
                  resourceGroups={resourceGroups}
                  startablePlans={startablePlans}
                  disabled={!canWrite}
                  onChange={(nextRef) =>
                    updateChatBinding(drawerChannel, (prev) => {
                      const next = { ...prev };
                      if (nextRef) next.entryPricingOverride = nextRef;
                      else delete next.entryPricingOverride;
                      return next;
                    })
                  }
                />
              </div>

              {/* Copy from another chat */}
              {canWrite && allRows.length > 1 && (
                <div className="space-y-2 border-t border-ink/8 pt-4">
                  <span className="text-[13px] font-semibold text-ink">{t("从其他会话复制配置")}</span>
                  <div className="flex items-center gap-2">
                    <select
                      className={`${input} !min-h-9 flex-1 !text-xs`}
                      value={copyFromChannel}
                      onChange={(e) => setCopyFromChannel(e.target.value)}
                    >
                      <option value="">{t("选择来源会话…")}</option>
                      {allRows
                        .filter((r) => r.channel !== drawerChannel)
                        .map((r) => (
                          <option key={r.channel} value={r.channel}>
                            {r.fetchedName?.trim() || remarks[r.channel]?.trim() || r.channel}
                          </option>
                        ))}
                    </select>
                    <button
                      type="button"
                      disabled={!copyFromChannel}
                      className={`${button} !min-h-9 shrink-0`}
                      onClick={() => {
                        if (!copyFromChannel) return;
                        const src = config.access.chats[copyFromChannel] ?? {};
                        updateChatBinding(drawerChannel, () => structuredClone(src));
                      }}
                    >
                      <Copy size={13} />
                      {t("复制")}
                    </button>
                  </div>
                </div>
              )}
            </div>

            {canWrite && (
              <div className="flex items-center justify-between gap-2 border-t border-ink/10 px-5 py-3.5">
                <button
                  type="button"
                  className={`${buttonDanger} !min-h-9 !text-xs`}
                  onClick={() => {
                    updateChatBinding(drawerChannel, () => null);
                    if (drawerIsPrivate && remarks[drawerChannel]) {
                      onChangeRemark(drawerChannel, "");
                    }
                    setDrawerChannel(null);
                  }}
                >
                  <Trash2 size={13} />
                  {t(drawerIsPrivate ? "移除此私聊" : "清除此群规则")}
                </button>
                <button
                  type="button"
                  className={`${button} !min-h-9 !text-xs`}
                  onClick={() => {
                    updateChatBinding(drawerChannel, (prev) => {
                      const next = { ...prev };
                      delete next.commandPermissions;
                      delete next.entryPricingOverride;
                      return next;
                    });
                  }}
                >
                  <RotateCcw size={13} />
                  {t("仅重置微调")}
                </button>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
