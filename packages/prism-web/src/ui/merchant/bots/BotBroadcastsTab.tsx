import { useMemo, useState } from "react";
import {
  Bell,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Plus,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  BOT_BROADCAST_PRESETS,
  announcementCatalog,
  announcementLabel,
  announcementSamplesOf,
  botAnnouncementTemplates,
  botMessageText,
  botV2UsesMarkdownDefaults,
  createBroadcastProfileFromPreset,
  defaultBotTemplateText,
  listBotV2ProfileSubscribers,
  shopAnnouncementSources,
  substituteBotTemplateText,
  type AnnouncementSchedule,
  type BotBroadcastPresetId,
  type BotBroadcastProfile,
  type BotConfigV2,
} from "@prism/core";
import type { ShopBotChat } from "../../../api";
import { useI18n } from "../../../i18n";
import { BotButtonEditor } from "./BotButtonEditor";
import { button, buttonDanger, buttonQuiet, input } from "../shared";
import { buildChatLabelMap, effectiveBotAdapterCapabilities } from "./bot-studio-shared";

const EVENT_CATEGORIES: ReadonlyArray<{
  id: string;
  label: string;
  match: (key: string) => boolean;
}> = [
  {
    id: "billing",
    label: "入场、账单与桌游",
    match: (k) =>
      k.startsWith("session.") ||
      k.startsWith("checkout.") ||
      k.startsWith("entry.") ||
      k.startsWith("wallet.") ||
      k.startsWith("gift.") ||
      k.startsWith("assets.") ||
      k.startsWith("redeem.") ||
      k.startsWith("kiosk.") ||
      k.startsWith("seat.") ||
      k.startsWith("stock.") ||
      k.startsWith("identity."),
  },
  {
    id: "power",
    label: "机台电源、刷卡与投币",
    match: (k) =>
      k.startsWith("power.") ||
      k === "idle.reminder" ||
      k.startsWith("aime.") ||
      k.startsWith("card.") ||
      k.startsWith("occupancy.") ||
      k.startsWith("coin.") ||
      k.startsWith("key.") ||
      k.startsWith("cabinet."),
  },
  {
    id: "door_climate",
    label: "门锁与空调",
    match: (k) => k.startsWith("door.") || k.startsWith("climate."),
  },
  {
    id: "system",
    label: "主机、硬件节点与系统",
    match: () => true,
  },
];

const WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"] as const;

export type BotBroadcastsTabProps = {
  config: BotConfigV2;
  chats: readonly ShopBotChat[];
  remarks: Record<string, string>;
  canWrite: boolean;
  onChangeConfig: (next: BotConfigV2) => void;
};

function categorizedEvents() {
  const buckets = EVENT_CATEGORIES.map((c) => ({ ...c, items: [] as typeof announcementCatalog[number][] }));
  for (const item of announcementCatalog) {
    const bucket = buckets.find((b) => b.match(item.key)) ?? buckets[buckets.length - 1]!;
    bucket.items.push(item);
  }
  return buckets.filter((b) => b.items.length > 0);
}

function eventDisplayLabel(key: string): string {
  const base = announcementLabel(key);
  if (key.endsWith(".refused") && !base.includes("拒绝")) return `${base} · 被拒绝`;
  if (key.endsWith(".failed") && !base.includes("失败")) return `${base} · 失败`;
  return base;
}

const CATEGORIZED_EVENTS = categorizedEvents();

export function BotBroadcastsTab({
  config,
  chats,
  remarks,
  canWrite,
  onChangeConfig,
}: BotBroadcastsTabProps) {
  const { t } = useI18n();
  const profiles = config.broadcasts.profiles;
  const [selectedId, setSelectedId] = useState<string>(profiles[0]?.id ?? "");
  const [expandedEventKey, setExpandedEventKey] = useState<string | null>(null);
  const [showPresetPicker, setShowPresetPicker] = useState(false);

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === selectedId) ?? profiles[0] ?? null,
    [profiles, selectedId],
  );

  const adapterCaps = useMemo(
    () => effectiveBotAdapterCapabilities(config),
    [config],
  );
  const useMarkdown = botV2UsesMarkdownDefaults(config);

  const allChatChannels = useMemo(
    () => buildChatLabelMap(chats, remarks, Object.keys(config.access.chats)),
    [chats, config.access.chats, remarks],
  );

  const updateProfiles = (nextProfiles: BotBroadcastProfile[]) => {
    onChangeConfig({
      ...config,
      broadcasts: {
        ...config.broadcasts,
        profiles: nextProfiles,
      },
    });
  };

  const updateActiveProfile = (updater: (profile: BotBroadcastProfile) => BotBroadcastProfile) => {
    if (!activeProfile) return;
    updateProfiles(profiles.map((p) => (p.id === activeProfile.id ? updater(p) : p)));
  };

  const addFromPreset = (presetId: BotBroadcastPresetId) => {
    const id = `profile_${Date.now().toString(36)}`;
    const created = createBroadcastProfileFromPreset(presetId, id);
    updateProfiles([...profiles, created]);
    setSelectedId(id);
    setShowPresetPicker(false);
  };

  const duplicateActive = () => {
    if (!activeProfile) return;
    const id = `profile_${Date.now().toString(36)}`;
    const copy: BotBroadcastProfile = {
      ...structuredClone(activeProfile),
      id,
      name: `${activeProfile.name} (${t("副本")})`,
    };
    updateProfiles([...profiles, copy]);
    setSelectedId(id);
  };

  const deleteActive = () => {
    if (!activeProfile) return;
    const remaining = profiles.filter((p) => p.id !== activeProfile.id);
    // Clean stale references from access.chats
    const nextChats = { ...config.access.chats };
    for (const [ch, binding] of Object.entries(nextChats)) {
      if (binding.broadcastProfileIds?.includes(activeProfile.id)) {
        const filtered = binding.broadcastProfileIds.filter((id) => id !== activeProfile.id);
        const nextBinding = { ...binding };
        if (filtered.length) nextBinding.broadcastProfileIds = filtered;
        else delete nextBinding.broadcastProfileIds;
        if (Object.keys(nextBinding).length) nextChats[ch] = nextBinding;
        else delete nextChats[ch];
      }
    }
    onChangeConfig({
      ...config,
      access: { ...config.access, chats: nextChats },
      broadcasts: { ...config.broadcasts, profiles: remaining },
    });
    setSelectedId(remaining[0]?.id ?? "");
  };

  const toggleSubscriber = (channel: string, profileId: string) => {
    const prev = config.access.chats[channel] ?? {};
    const current = prev.broadcastProfileIds ?? [];
    const nextIds = current.includes(profileId)
      ? current.filter((id) => id !== profileId)
      : [...current, profileId];
    const nextBinding = { ...prev };
    if (nextIds.length) nextBinding.broadcastProfileIds = nextIds;
    else delete nextBinding.broadcastProfileIds;
    const nextChats = { ...config.access.chats };
    if (Object.keys(nextBinding).length) nextChats[channel] = nextBinding;
    else delete nextChats[channel];
    onChangeConfig({
      ...config,
      access: { ...config.access, chats: nextChats },
    });
  };

  const addSchedule = () => {
    if (!activeProfile) return;
    const nextSchedule: AnnouncementSchedule = {
      id: `sched_${Date.now().toString(36)}`,
      enabled: true,
      time: "10:00",
      text: "",
    };
    updateActiveProfile((p) => ({
      ...p,
      schedules: [...(p.schedules ?? []), nextSchedule],
    }));
  };

  return (
    <div className="grid gap-5">
      {/* Top Global Broadcast Bar */}
      <section className="admin-card flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 text-sm font-medium text-ink">
            <Bell size={16} className="text-ink/55" />
            <span>{t("闲置关机提前提醒")}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="number"
              min={0}
              max={120}
              disabled={!canWrite}
              value={config.broadcasts.idleReminderMinutes}
              onChange={(e) =>
                onChangeConfig({
                  ...config,
                  broadcasts: {
                    ...config.broadcasts,
                    idleReminderMinutes: Math.max(0, Math.min(120, Number(e.target.value) || 0)),
                  },
                })
              }
              className={`${input} !min-h-8 !w-20 !text-center !text-xs`}
            />
            <span className="text-xs text-ink/55">{t("分钟（0 表示关闭）")}</span>
          </div>
        </div>

        {canWrite && (
          <div className="relative">
            <button
              type="button"
              className={`${button} !min-h-9`}
              onClick={() => setShowPresetPicker((v) => !v)}
            >
              <Plus size={14} />
              {t("新建播报方案")}
            </button>
            {showPresetPicker && (
              <div className="absolute right-0 top-11 z-30 w-80 rounded-2xl border border-ink/12 bg-panel p-2 shadow-xl">
                <div className="px-2.5 py-1.5 text-[11px] font-semibold text-ink/50">
                  {t("从场景预设快速创建（不含硬编码群号，可随时跨 Bot 迁移）")}
                </div>
                <div className="grid gap-1">
                  {BOT_BROADCAST_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => addFromPreset(preset.id)}
                      className="rounded-xl px-3 py-2 text-left transition-colors hover:bg-ink/[0.04]"
                    >
                      <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                        <Sparkles size={13} className="text-sky-500" />
                        {t(preset.name)}
                      </div>
                      <p className="mt-0.5 text-[11.5px] leading-snug text-ink/55">
                        {t(preset.description)}
                      </p>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {profiles.length === 0 ? (
        <section className="admin-card px-6 py-12 text-center">
          <Sparkles size={28} className="mx-auto text-ink/35" />
          <h3 className="mt-3 text-base font-semibold text-ink">{t("还没有播报方案")}</h3>
          <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-ink/55">
            {t("播报方案只定义「播报哪些事件、用什么文案与定时任务」，不写死群号；创建后可在「群聊与权限」里一键勾给任意群聊。")}
          </p>
          {canWrite && (
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              {BOT_BROADCAST_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={button}
                  onClick={() => addFromPreset(preset.id)}
                >
                  <Plus size={14} />
                  {t(preset.name)}
                </button>
              ))}
            </div>
          )}
        </section>
      ) : (
        <div className="grid gap-5 lg:grid-cols-[260px_minmax(0,1fr)]">
          {/* Left Profile List */}
          <aside className="admin-card flex flex-col gap-1.5 self-start p-3">
            <div className="px-2 pb-1 text-[11.5px] font-semibold text-ink/50">
              {t("全部方案")} ({profiles.length})
            </div>
            {profiles.map((profile) => {
              const active = profile.id === activeProfile?.id;
              const enabledCount = Object.values(profile.events).filter((e) => e.on).length;
              const schedCount = (profile.schedules ?? []).filter((s) => s.enabled).length;
              const subCount = listBotV2ProfileSubscribers(config, profile.id).length;
              return (
                <button
                  key={profile.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(profile.id);
                    setExpandedEventKey(null);
                  }}
                  className={`focus-ring rounded-xl border px-3 py-2.5 text-left transition-all ${
                    active
                      ? "border-ink/25 bg-ink/[0.045]"
                      : "border-transparent hover:bg-ink/[0.025]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-[13.5px] font-semibold text-ink">
                      {profile.name}
                    </span>
                    <span
                      className={`size-2 shrink-0 rounded-full ${
                        profile.enabled ? "bg-emerald-500" : "bg-ink/25"
                      }`}
                    />
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-2.5 gap-y-0.5 text-[11px] text-ink/50">
                    <span>
                      {enabledCount} {t("项事件")}
                    </span>
                    {schedCount > 0 && (
                      <span>
                        {schedCount} {t("条定时")}
                      </span>
                    )}
                    <span>
                      {subCount} {t("个群订阅")}
                    </span>
                  </div>
                </button>
              );
            })}
          </aside>

          {/* Right Profile Editor */}
          {activeProfile && (
            <div className="grid gap-4">
              {/* Profile Header & Subscribed Chats */}
              <section className="admin-card p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-[200px] flex-1 items-center gap-2.5">
                    <input
                      type="text"
                      disabled={!canWrite}
                      value={activeProfile.name}
                      onChange={(e) =>
                        updateActiveProfile((p) => ({ ...p, name: e.target.value }))
                      }
                      className={`${input} !min-h-9 max-w-xs !font-semibold`}
                    />
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-ink/75">
                      <input
                        type="checkbox"
                        disabled={!canWrite}
                        checked={activeProfile.enabled}
                        onChange={(e) =>
                          updateActiveProfile((p) => ({ ...p, enabled: e.target.checked }))
                        }
                      />
                      {activeProfile.enabled ? t("已启用") : t("已停用")}
                    </label>
                  </div>
                  {canWrite && (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        className={`${buttonQuiet} !min-h-8 !text-xs`}
                        onClick={duplicateActive}
                      >
                        <Copy size={13} />
                        {t("复制方案")}
                      </button>
                      <button
                        type="button"
                        className={`${buttonDanger} !min-h-8 !px-3 !text-xs`}
                        onClick={deleteActive}
                      >
                        <Trash2 size={13} />
                        {t("删除")}
                      </button>
                    </div>
                  )}
                </div>

                {/* Bidirectional Subscriber Chips */}
                <div className="mt-4 border-t border-ink/8 pt-3.5">
                  <div className="text-xs font-medium text-ink/65">
                    {t("订阅此方案的群聊")}
                    <span className="ml-1.5 font-normal text-ink/45">
                      {t("（与「群聊与权限」实时同步，点击即可勾选或取消）")}
                    </span>
                  </div>
                  {allChatChannels.length === 0 ? (
                    <p className="mt-2 text-xs text-ink/45">
                      {t("暂无群聊。可在「群聊与权限」中添加群聊后再绑定此方案。")}
                    </p>
                  ) : (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {allChatChannels.map(({ channel, label }) => {
                        const subscribed = (
                          config.access.chats[channel]?.broadcastProfileIds ?? []
                        ).includes(activeProfile.id);
                        return (
                          <button
                            key={channel}
                            type="button"
                            disabled={!canWrite}
                            onClick={() => toggleSubscriber(channel, activeProfile.id)}
                            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                              subscribed
                                ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                                : "border-ink/12 bg-panel text-ink/55 hover:border-ink/30 hover:text-ink"
                            }`}
                          >
                            {subscribed && <Check size={12} />}
                            <span>{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </section>

              {/* Trigger Events (Streamlined View + Collapsible Customization) */}
              <section className="admin-card p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-[14px] font-semibold text-ink">{t("触发事件")}</h3>
                    <p className="mt-0.5 text-xs text-ink/50">
                      {t("勾选需要播报的事件；需要限定来源或自定义播报文案/按钮时，点击事件右侧的「定制」展开。")}
                    </p>
                  </div>
                </div>

                <div className="mt-4 space-y-5">
                  {CATEGORIZED_EVENTS.map((cat) => (
                    <div key={cat.id}>
                      <div className="mb-2 text-xs font-semibold text-ink/55">{t(cat.label)}</div>
                      <div className="grid gap-1.5 sm:grid-cols-2">
                        {cat.items.map((item) => {
                          const rule = activeProfile.events[item.key];
                          const on = Boolean(rule?.on);
                          const expanded = expandedEventKey === item.key;
                          const tplDefs = botAnnouncementTemplates.filter((tpl) =>
                            tpl.key.startsWith(`announce.${item.key}.`),
                          );
                          const eventContextVars = Object.keys(tplDefs[0]?.samples ?? {}).map((key) => ({
                            key,
                            label: tplDefs[0]?.paramLabels?.[key],
                          }));
                          const hasCustom =
                            Boolean(rule?.sources.length) ||
                            tplDefs.some((d) => Boolean(activeProfile.templates[d.key]?.trim())) ||
                            Boolean(activeProfile.buttons?.[item.key]);

                          return (
                            <div
                              key={item.key}
                              className={`rounded-xl border transition-colors ${
                                expanded
                                  ? "sm:col-span-2 border-ink/25 bg-ink/[0.02]"
                                  : on
                                    ? "border-emerald-500/30 bg-emerald-500/[0.04]"
                                    : "border-ink/10 bg-panel"
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2 px-3 py-2">
                                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-[13px]">
                                  <input
                                    type="checkbox"
                                    disabled={!canWrite}
                                    checked={on}
                                    onChange={(e) => {
                                      const checked = e.target.checked;
                                      updateActiveProfile((p) => {
                                        const nextEvents = { ...p.events };
                                        if (checked) {
                                          nextEvents[item.key] = {
                                            on: true,
                                            sources: rule?.sources ?? [],
                                          };
                                        } else {
                                          delete nextEvents[item.key];
                                        }
                                        return { ...p, events: nextEvents };
                                      });
                                    }}
                                  />
                                  <span className={on ? "font-medium text-ink" : "text-ink/70"}>
                                    {eventDisplayLabel(item.key)}
                                  </span>
                                  {hasCustom && (
                                    <span className="rounded-full bg-sky-500/12 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                                      {t("已定制")}
                                    </span>
                                  )}
                                </label>
                                {on && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedEventKey(expanded ? null : item.key)
                                    }
                                    className="inline-flex items-center gap-0.5 rounded-lg px-2 py-1 text-[11.5px] text-ink/55 hover:bg-ink/8 hover:text-ink"
                                  >
                                    {expanded ? (
                                      <ChevronDown size={13} />
                                    ) : (
                                      <ChevronRight size={13} />
                                    )}
                                    {t("定制")}
                                  </button>
                                )}
                              </div>

                              {expanded && on && (
                                <div className="space-y-3 border-t border-ink/8 px-3.5 py-3">
                                  {/* Source filter */}
                                  <div>
                                    <div className="text-[11.5px] font-medium text-ink/60">
                                      {t("触发来源过滤（不勾选表示所有来源均播报）")}
                                    </div>
                                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                                      {shopAnnouncementSources.map((src) => {
                                        const activeSrc = (rule?.sources ?? []).includes(src.channel);
                                        return (
                                          <button
                                            key={src.channel}
                                            type="button"
                                            disabled={!canWrite}
                                            onClick={() =>
                                              updateActiveProfile((p) => {
                                                const cur = p.events[item.key]?.sources ?? [];
                                                const nextSources = cur.includes(src.channel)
                                                  ? cur.filter((s) => s !== src.channel)
                                                  : [...cur, src.channel];
                                                return {
                                                  ...p,
                                                  events: {
                                                    ...p.events,
                                                    [item.key]: { on: true, sources: nextSources },
                                                  },
                                                };
                                              })
                                            }
                                            className={`rounded-full border px-2.5 py-0.5 text-xs ${
                                              activeSrc
                                                ? "border-ink bg-ink text-white"
                                                : "border-ink/15 bg-panel text-ink/70"
                                            }`}
                                          >
                                            {src.label}
                                          </button>
                                        );
                                      })}
                                    </div>
                                  </div>

                                  {/* Template editor */}
                                  {tplDefs.map((tplDef) => {
                                    const val = activeProfile.templates[tplDef.key] ?? "";
                                    const fallback = defaultBotTemplateText(tplDef, useMarkdown);
                                    const samples = announcementSamplesOf(item.key);
                                    const preview = botMessageText(
                                      substituteBotTemplateText(
                                        val.trim() || fallback,
                                        samples,
                                      ),
                                    );
                                    return (
                                      <div key={tplDef.key} className="space-y-1.5">
                                        <div className="flex items-center justify-between text-[11.5px]">
                                          <span className="font-medium text-ink/70">
                                            {tplDef.label}
                                          </span>
                                          {val && canWrite && (
                                            <button
                                              type="button"
                                              className="text-ink/50 hover:text-ink"
                                              onClick={() =>
                                                updateActiveProfile((p) => {
                                                  const nextTemplates = { ...p.templates };
                                                  delete nextTemplates[tplDef.key];
                                                  return { ...p, templates: nextTemplates };
                                                })
                                              }
                                            >
                                              {t("恢复默认")}
                                            </button>
                                          )}
                                        </div>
                                        <textarea
                                          rows={2}
                                          disabled={!canWrite}
                                          value={val}
                                          placeholder={fallback}
                                          onChange={(e) =>
                                            updateActiveProfile((p) => {
                                              const nextTemplates = { ...p.templates };
                                              if (e.target.value.trim()) {
                                                nextTemplates[tplDef.key] = e.target.value;
                                              } else {
                                                delete nextTemplates[tplDef.key];
                                              }
                                              return { ...p, templates: nextTemplates };
                                            })
                                          }
                                          className={`${input} !min-h-[60px] !font-mono !text-xs`}
                                        />
                                        <div className="flex flex-wrap gap-1">
                                          {Object.keys(tplDef.samples).map((varName) => (
                                            <button
                                              key={varName}
                                              type="button"
                                              disabled={!canWrite}
                                              title={tplDef.paramLabels?.[varName] ?? varName}
                                              onClick={() =>
                                                updateActiveProfile((p) => ({
                                                  ...p,
                                                  templates: {
                                                    ...p.templates,
                                                    [tplDef.key]: `${p.templates[tplDef.key] ?? fallback}{${varName}}`,
                                                  },
                                                }))
                                              }
                                              className="rounded-md border border-ink/12 bg-panel px-1.5 py-0.5 font-mono text-[11px] text-ink/65 hover:border-ink/30"
                                            >
                                              {`{${varName}}`}
                                            </button>
                                          ))}
                                        </div>
                                        <div className="rounded-lg bg-ink/[0.03] px-2.5 py-1.5 text-[11.5px] text-ink/65 whitespace-pre-wrap">
                                          {t("预览")}：{preview}
                                        </div>
                                      </div>
                                    );
                                  })}

                                  {/* QQ Button editor */}
                                  {(adapterCaps.buttons.supported || config.connection.adapter === "qq_official") && (
                                    <div className="border-t border-ink/8 pt-2.5">
                                      <BotButtonEditor
                                        adapterCaps={adapterCaps}
                                        value={activeProfile.buttons?.[item.key]}
                                        contextVars={eventContextVars}
                                        commandAliases={config.commands.aliases ?? {}}
                                        disabled={!canWrite}
                                        onChange={(nextBtn) =>
                                          updateActiveProfile((p) => {
                                            const nextButtons = { ...(p.buttons ?? {}) };
                                            if (nextBtn) nextButtons[item.key] = nextBtn;
                                            else delete nextButtons[item.key];
                                            const nextProfile = { ...p };
                                            if (Object.keys(nextButtons).length) {
                                              nextProfile.buttons = nextButtons;
                                            } else {
                                              delete nextProfile.buttons;
                                            }
                                            return nextProfile;
                                          })
                                        }
                                      />
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </section>

              {/* Embedded Schedules for this Profile (Koishi-only runtime) */}
              {config.connection.adapter === "koishi" ? (
                <section className="admin-card p-5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="flex items-center gap-1.5 text-[14px] font-semibold text-ink">
                        <CalendarClock size={15} className="text-ink/55" />
                        {t("定时播报")}
                      </h3>
                      <p className="mt-0.5 text-xs text-ink/50">
                        {t("按店铺时区向所有订阅此方案的群聊定时发送固定文案（由 Koishi 插件执行）。")}
                      </p>
                    </div>
                    {canWrite && (
                      <button type="button" className={`${button} !min-h-8 !text-xs`} onClick={addSchedule}>
                        <Plus size={13} />
                        {t("添加定时")}
                      </button>
                    )}
                  </div>

                  {(activeProfile.schedules?.length ?? 0) === 0 ? (
                    <p className="mt-3 text-xs text-ink/45">{t("暂无定时播报任务。")}</p>
                  ) : (
                    <div className="mt-3 space-y-2.5">
                      {activeProfile.schedules!.map((sched, idx) => {
                        const emptyText = !sched.text.trim();
                        const badTime = !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(sched.time);
                        return (
                          <div
                            key={sched.id}
                            className={`grid gap-2.5 rounded-xl border p-3 ${
                              emptyText || badTime
                                ? "border-amber-500/40 bg-amber-500/[0.04]"
                                : "border-ink/10 bg-ink/[0.015]"
                            }`}
                          >
                            <div className="flex flex-wrap items-center gap-2.5">
                              <label className="inline-flex items-center gap-1.5 text-xs text-ink/75">
                                <input
                                  type="checkbox"
                                  disabled={!canWrite}
                                  checked={sched.enabled}
                                  onChange={(e) =>
                                    updateActiveProfile((p) => ({
                                      ...p,
                                      schedules: (p.schedules ?? []).map((s, i) =>
                                        i === idx ? { ...s, enabled: e.target.checked } : s,
                                      ),
                                    }))
                                  }
                                />
                                {t("启用")}
                              </label>
                              <input
                                type="time"
                                disabled={!canWrite}
                                value={sched.time}
                                onChange={(e) =>
                                  updateActiveProfile((p) => ({
                                    ...p,
                                    schedules: (p.schedules ?? []).map((s, i) =>
                                      i === idx ? { ...s, time: e.target.value } : s,
                                    ),
                                  }))
                                }
                                className={`${input} !min-h-8 !w-auto !text-xs`}
                              />
                              <div className="flex flex-wrap gap-1">
                                {WEEKDAY_LABELS.map((label, day) => {
                                  const picked = (sched.weekdays ?? []).includes(day);
                                  return (
                                    <button
                                      key={day}
                                      type="button"
                                      disabled={!canWrite}
                                      onClick={() =>
                                        updateActiveProfile((p) => ({
                                          ...p,
                                          schedules: (p.schedules ?? []).map((s, i) => {
                                            if (i !== idx) return s;
                                            const cur = s.weekdays ?? [];
                                            const nextDays = cur.includes(day)
                                              ? cur.filter((d) => d !== day)
                                              : [...cur, day].sort((a, b) => a - b);
                                            const next = { ...s };
                                            if (nextDays.length) next.weekdays = nextDays;
                                            else delete next.weekdays;
                                            return next;
                                          }),
                                        }))
                                      }
                                      className={`size-6 rounded-full text-[11px] font-medium ${
                                        picked
                                          ? "bg-ink text-white"
                                          : "border border-ink/15 bg-panel text-ink/60"
                                      }`}
                                    >
                                      {label}
                                    </button>
                                  );
                                })}
                              </div>
                              {canWrite && (
                                <button
                                  type="button"
                                  className="ml-auto rounded-lg p-1 text-ink/45 hover:bg-rose-500/10 hover:text-rose-600"
                                  onClick={() =>
                                    updateActiveProfile((p) => {
                                      const nextSchedules = (p.schedules ?? []).filter((_, i) => i !== idx);
                                      const nextProfile = { ...p };
                                      if (nextSchedules.length) nextProfile.schedules = nextSchedules;
                                      else delete nextProfile.schedules;
                                      return nextProfile;
                                    })
                                  }
                                >
                                  <Trash2 size={14} />
                                </button>
                              )}
                            </div>
                            <textarea
                              rows={2}
                              disabled={!canWrite}
                              value={sched.text}
                              placeholder={t("输入定时播报内容…")}
                              onChange={(e) =>
                                updateActiveProfile((p) => ({
                                  ...p,
                                  schedules: (p.schedules ?? []).map((s, i) =>
                                    i === idx ? { ...s, text: e.target.value } : s,
                                  ),
                                }))
                              }
                              className={`${input} !min-h-[54px] !text-xs`}
                            />
                            {(emptyText || badTime) && (
                              <p className="text-[11px] text-amber-700 dark:text-amber-300">
                                {emptyText ? t("请填写定时播报内容，否则保存时会被拒绝") : t("请选择有效时间")}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              ) : (activeProfile.schedules?.length ?? 0) > 0 ? (
                <section className="admin-card space-y-2.5 p-5">
                  <div className="flex items-center gap-1.5 text-[14px] font-semibold text-ink">
                    <CalendarClock size={15} className="text-ink/55" />
                    {t("定时播报（仅 Koishi 插件支持）")}
                  </div>
                  <p className="text-xs text-amber-700 dark:text-amber-300">
                    {t("QQ 官方机器人暂不执行定时播报；以下从 Koishi 保留的任务不会在当前适配器触发，可直接移除。")}
                  </p>
                  <div className="space-y-1.5">
                    {activeProfile.schedules!.map((sched, idx) => (
                      <div
                        key={sched.id}
                        className="flex items-center justify-between gap-2 rounded-xl border border-ink/10 bg-ink/[0.015] px-3 py-2 text-xs"
                      >
                        <span className="truncate text-ink/75">
                          <code className="mr-2 font-mono">{sched.time}</code>
                          {sched.text || t("（空内容）")}
                        </span>
                        {canWrite && (
                          <button
                            type="button"
                            className="shrink-0 rounded-lg p-1 text-ink/45 hover:bg-rose-500/10 hover:text-rose-600"
                            onClick={() =>
                              updateActiveProfile((p) => {
                                const nextSchedules = (p.schedules ?? []).filter((_, i) => i !== idx);
                                const nextProfile = { ...p };
                                if (nextSchedules.length) nextProfile.schedules = nextSchedules;
                                else delete nextProfile.schedules;
                                return nextProfile;
                              })
                            }
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              ) : (
                <p className="px-1 text-xs text-ink/45">
                  {t("提示：定时播报仅由 Koishi / OneBot 插件执行，QQ 官方机器人暂不触发。")}
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
