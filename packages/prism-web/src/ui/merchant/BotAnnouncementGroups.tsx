import { useId, useState } from "react";
import { Clock, Plus, Trash2, X } from "lucide-react";
import {
  announcementCatalog,
  announcementTags,
  attemptOutcomes,
  botAnnouncementTemplates,
  botMessage,
  botMessageText,
  botReplyTemplateError,
  defaultBotTemplateText,
  getBotAdapterCapabilities,
  renderBotReplyTemplate,
  shopAnnouncementSources,
  type AnnouncementEntry,
  type AnnouncementGroup,
  type AnnouncementSchedule,
  type BotAdapterCapabilities,
  type BotAdapterId,
  type BotChatAnnouncementConfig,
  type BotCommandAliasMap,
  type BotSceneButtonConfig,
} from "@prism/core";
import type { ShopBotChat } from "../../api";
import { useI18n } from "../../i18n";
import { billTime } from "../bill-time";
import { BotButtonEditor } from "./BotButtonEditor";
import { BotTargetPicker } from "./BotTargetPicker";
import { switchAllEvents } from "./bot-announcement-selection";
import {
  SCHEDULE_DAY_LABELS,
  SCHEDULE_WEEKDAY_ORDER,
  formatScheduleRepeat,
  isScheduleRuleInvalid,
  scheduleMode,
  switchScheduleMode,
  toggleScheduleWeekday,
  type ScheduleRepeatMode,
} from "./bot-schedules";
import { Field, button, buttonQuiet, input, useMerchant } from "./shared";

/**
 * One item a shop picks in the sidebar: an attempt with all its outcomes, or
 * a single fact or notice. `keys` are the catalog entries it covers, and `tags`
 * come directly from the events themselves so Bot UI never hardcodes topics.
 */
type Item = {
  id: string;
  tags: string[];
  kind: AnnouncementEntry["kind"];
  label: string;
  keys: string[];
  needs?: string;
};

const items: Item[] = (() => {
  const list: Item[] = [];
  for (const entry of announcementCatalog) {
    const id = entry.action ?? entry.key;
    const known = list.find((item) => item.id === id);
    if (known) {
      known.keys.push(entry.key);
      for (const tag of entry.tags) {
        if (!known.tags.includes(tag)) known.tags.push(tag);
      }
    } else {
      list.push({
        id,
        tags: [...entry.tags],
        kind: entry.kind,
        label: entry.label,
        keys: [entry.key],
        ...(entry.needs ? { needs: entry.needs } : {}),
      });
    }
  }
  return list;
})();

/** Independent scroll bounds for the side-by-side columns in the broadcast group card. */
const paneScroll = "sm:max-h-[calc(90dvh-14rem)] sm:overflow-y-auto";

const KIND_WORDS: Record<AnnouncementEntry["kind"], string> = { attempt: "尝试", fact: "事实", notice: "提醒" };

/** The words a template key is said in for a group: its own, else the catalog's. */
const templatesOf = (key: string) => botAnnouncementTemplates.filter((template) =>
  template.key === `announce.${key}.message` || template.key.startsWith(`announce.${key}.`));

/** Single-chat/group proactive announcement events + schedules editor (reused by both chat-first workspace and legacy group view). */
export function BotAnnouncementEventPanel({
  scopeKey,
  value,
  onChange,
  adapterId = "koishi",
  adapterCaps: adapterCapsProp,
  commandAliases = {},
  emptyNotice,
}: {
  scopeKey: string;
  value: BotChatAnnouncementConfig;
  onChange(next: BotChatAnnouncementConfig): void;
  adapterId?: BotAdapterId;
  adapterCaps?: BotAdapterCapabilities;
  commandAliases?: BotCommandAliasMap;
  emptyNotice?: string;
}) {
  const { t } = useI18n();
  const adapterCaps = adapterCapsProp ?? getBotAdapterCapabilities(adapterId);
  const [section, setSection] = useState<"events" | "schedules">("events");
  const [activeTag, setActiveTag] = useState<string>("all");
  const [itemId, setItemId] = useState(items[0]!.id);
  const visibleItems = activeTag === "all" ? items : items.filter((one) => one.tags.includes(tagMatch(activeTag)));
  const item = visibleItems.find((one) => one.id === itemId) ?? visibleItems[0] ?? items[0]!;
  const groupedSections: ReadonlyArray<{ tag: string; listed: Item[] }> =
    activeTag === "all"
      ? announcementTags
          .map((tag) => ({ tag, listed: items.filter((one) => (one.tags[0] ?? "其他") === tag) }))
          .filter((entry) => entry.listed.length > 0)
      : [{ tag: activeTag, listed: visibleItems }];

  const patchValue = (patch: Partial<BotChatAnnouncementConfig>) => onChange({ ...value, ...patch });
  const enabledEventCount = items.filter((one) => one.keys.some((key) => value.events[key]?.on)).length;
  const scheduleCount = value.schedules?.length ?? 0;
  const allOn = items.every((one) => one.keys.every((key) => value.events[key]?.on));
  const syntheticGroup: AnnouncementGroup = {
    id: scopeKey,
    name: scopeKey,
    to: [],
    events: value.events,
    templates: value.templates,
    ...(value.buttons ? { buttons: value.buttons } : {}),
    ...(value.schedules ? { schedules: value.schedules } : {}),
  };
  const changeAsGroup = (patch: Partial<AnnouncementGroup>) => {
    onChange({
      events: patch.events ?? value.events,
      templates: patch.templates ?? value.templates,
      ...(patch.buttons !== undefined ? { buttons: patch.buttons } : value.buttons ? { buttons: value.buttons } : {}),
      ...(patch.schedules !== undefined ? { schedules: patch.schedules } : value.schedules ? { schedules: value.schedules } : {}),
    });
  };

  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-ink/10 bg-panel sm:max-h-[calc(90dvh-16rem)]">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--admin-outline-soft)] px-3 py-2">
        <div className="admin-segmented inline-flex items-center" role="tablist" aria-label={t("播报设置")}>
          {([
            ["events", "事件", enabledEventCount],
            ["schedules", "定时播报", scheduleCount],
          ] as const).map(([key, label, count]) => {
            const active = section === key;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                className="focus-ring admin-seg-btn !px-3 !py-1 !text-xs"
                onClick={() => setSection(key)}
              >
                <span>{t(label)}</span>
                {count > 0 && <span className="tabular-nums opacity-75">{count}</span>}
              </button>
            );
          })}
        </div>
        {section === "events" && (
          <button
            type="button"
            className={`${button} !min-h-8 shrink-0 whitespace-nowrap !px-3 !py-1 !text-xs`}
            onClick={() => patchValue({ events: switchAllEvents(value.events, !allOn) })}
          >
            {t(allOn ? "取消全选" : "全选所有事件")}
          </button>
        )}
      </div>
      {section === "schedules" ? (
        <ScheduleEditor
          key={scopeKey}
          rules={value.schedules ?? []}
          onChange={(schedules) => patchValue({ schedules })}
        />
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {emptyNotice && (
            <p className="border-b border-ink/[0.06] bg-ink/[0.02] px-3 py-2 text-xs text-ink/60">{emptyNotice}</p>
          )}
          <div
            className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-ink/[0.06] px-3 py-2"
            role="group"
            aria-label={t("按标签筛选")}
          >
            <button
              type="button"
              aria-pressed={activeTag === "all"}
              className={`focus-ring rounded-full px-2.5 py-0.5 text-xs transition-colors ${
                activeTag === "all"
                  ? "bg-mint/15 font-medium text-mint"
                  : "bg-ink/[0.04] text-ink/60 hover:bg-ink/[0.08] hover:text-ink"
              }`}
              onClick={() => setActiveTag("all")}
            >
              {t("全部标签")}
            </button>
            {announcementTags.map((tag) => {
              const active = activeTag === tag;
              return (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={active}
                  className={`focus-ring rounded-full px-2.5 py-0.5 text-xs transition-colors ${
                    active
                      ? "bg-mint/15 font-medium text-mint"
                      : "bg-ink/[0.04] text-ink/60 hover:bg-ink/[0.08] hover:text-ink"
                  }`}
                  onClick={() => {
                    setActiveTag(tag);
                    const nextItem = items.find((one) => one.tags.includes(tag));
                    if (nextItem && !item.tags.includes(tag)) setItemId(nextItem.id);
                  }}
                >
                  {t(tag)}
                </button>
              );
            })}
          </div>
          <div className="grid min-h-0 min-w-0 flex-1 divide-y divide-ink/10 sm:grid-cols-[11rem_minmax(0,1fr)] sm:items-stretch sm:divide-x sm:divide-y-0">
            <nav aria-label={t("事件")} className="grid min-w-0 grid-cols-1 content-start gap-3 p-3 sm:min-h-0 sm:overflow-y-auto">
              {groupedSections.map(({ tag, listed: tagItems }) => (
                <div key={tag} className="grid min-w-0 grid-cols-1 gap-0.5">
                  <span className="px-2 text-xs font-semibold text-ink/70">{t(tag)}</span>
                  {(["attempt", "fact", "notice"] as const).map((kind) => {
                    const listed = tagItems.filter((one) => one.kind === kind);
                    if (!listed.length) return null;
                    return (
                      <div key={kind} className="grid min-w-0 grid-cols-1 gap-0.5">
                        <span className="px-2 pt-1 text-[11px] text-ink/45">{t(KIND_WORDS[kind])}</span>
                        {listed.map((one) => {
                          const on = one.keys.some((key) => value.events[key]?.on);
                          const worded = one.keys.some((key) => templatesOf(key).some((template) => value.templates[template.key]));
                          return (
                            <div key={one.id} className="grid min-w-0 grid-cols-1 gap-2">
                              <button
                                type="button"
                                aria-current={one.id === item.id}
                                title={t(on ? "播报中" : "未播报")}
                                className={`focus-ring flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors ${one.id === item.id ? "bg-mint/10 font-medium text-ink" : "text-ink/75 hover:bg-ink/5"}`}
                                onClick={() => setItemId(one.id)}
                              >
                                <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${on ? "bg-mint" : "bg-ink/20"}`} />
                                <span className="min-w-0 flex-1 truncate">{t(one.label)}</span>
                                {worded && <span aria-hidden className="text-xs text-ink/45">✎</span>}
                              </button>
                              {one.id === item.id && (
                                <div className="rounded-xl border border-ink/10 bg-ink/[0.015] p-3 sm:hidden">
                                  <ItemEditor group={syntheticGroup} item={item} change={changeAsGroup} adapterCaps={adapterCaps} commandAliases={commandAliases} />
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              ))}
            </nav>
            <div className="hidden bg-ink/[0.01] p-4 sm:block sm:min-h-0 sm:overflow-y-auto">
              <ItemEditor group={syntheticGroup} item={item} change={changeAsGroup} adapterCaps={adapterCaps} commandAliases={commandAliases} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function tagMatch(activeTag: string) {
  return activeTag;
}

const newGroup = (groups: readonly AnnouncementGroup[]): AnnouncementGroup => ({
  id: `group-${Date.now().toString(36)}`,
  name: `播报组 ${groups.length + 1}`,
  to: [],
  events: {},
  templates: {},
});

/**
 * Everything a bot announces, one group at a time: who hears it, and for every event the group's switch, where it must have come
 * from and the words it is said in, previewed as they would be said.
 */
export function BotAnnouncementGroups({
  value,
  onChange,
  adapterId = "koishi",
  adapterCaps: adapterCapsProp,
  commandAliases = {},
  privacyModeEnabled: privacyModeProp,
  shopChats,
  onOpenChatsTab,
}: {
  value: AnnouncementGroup[];
  onChange(groups: AnnouncementGroup[]): void;
  adapterId?: BotAdapterId;
  adapterCaps?: BotAdapterCapabilities;
  commandAliases?: BotCommandAliasMap;
  privacyModeEnabled?: boolean;
  shopChats?: ShopBotChat[];
  onOpenChatsTab?: () => void;
}) {
  const { t } = useI18n();
  const merchant = useMerchant();
  const adapterCaps = adapterCapsProp ?? getBotAdapterCapabilities(adapterId);
  const privacyModeEnabled = privacyModeProp ?? merchant.privacyModeEnabled;
  const [groupId, setGroupId] = useState(value[0]?.id ?? "");
  const [section, setSection] = useState<"events" | "schedules">("events");
  const [activeTag, setActiveTag] = useState<string>("all");
  const [itemId, setItemId] = useState(items[0]!.id);
  const group = value.find((one) => one.id === groupId) ?? value[0];
  const visibleItems = activeTag === "all" ? items : items.filter((one) => one.tags.includes(activeTag));
  const item = visibleItems.find((one) => one.id === itemId) ?? visibleItems[0] ?? items[0]!;
  const groupedSections: ReadonlyArray<{ tag: string; listed: Item[] }> =
    activeTag === "all"
      ? announcementTags
          .map((tag) => ({ tag, listed: items.filter((one) => (one.tags[0] ?? "其他") === tag) }))
          .filter((entry) => entry.listed.length > 0)
      : [{ tag: activeTag, listed: visibleItems }];
  const change = (patch: Partial<AnnouncementGroup>) =>
    group && onChange(value.map((one) => (one.id === group.id ? { ...one, ...patch } : one)));
  const add = (next: AnnouncementGroup) => {
    onChange([...value, next]);
    setGroupId(next.id);
  };
  const enabledEventCount = group ? items.filter((one) => one.keys.some((key) => group.events[key]?.on)).length : 0;
  const scheduleCount = group?.schedules?.length ?? 0;
  const allOn = !!group && items.every((one) => one.keys.every((key) => group.events[key]?.on));

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-2">
        {value.length > 0 && (
          <div className="admin-segmented flex flex-wrap items-center" role="tablist" aria-label={t("播报组")}>
            {value.map((one) => (
              <button key={one.id} type="button" role="tab" aria-selected={one.id === group?.id}
                className="focus-ring admin-seg-btn !px-3 !py-1.5 !text-xs"
                onClick={() => setGroupId(one.id)}>{one.name}</button>
            ))}
          </div>
        )}
        <button type="button" className={`${button} !min-h-8 !px-3 !py-1 !text-xs`} onClick={() => add(newGroup(value))}>
          <Plus size={14} aria-hidden="true" />
          {t("新建播报组")}
        </button>
      </div>
      {!group ? (
        <p className="bill-entry !mb-0 py-6 text-center text-sm text-ink/60">{t("还没有播报组。新建一个，选好要播的事件和发到哪里。")}</p>
      ) : (
        <>
          {/* Group info + destination rows on the left and event/schedule configuration on the right scroll independently,
              so adding many destinations never pushes settings out of view. */}
          <div className="grid overflow-hidden rounded-2xl border border-ink/10 bg-panel sm:grid-cols-[17.5rem_minmax(0,1fr)] sm:items-stretch sm:divide-x sm:divide-ink/10">
            <div className={`grid content-start gap-3 p-3.5 ${paneScroll}`}>
              <Field label="名称">
                <input className={input} maxLength={40} value={group.name} onChange={(e) => change({ name: e.target.value })} />
              </Field>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className={`${button} !min-h-8 !px-3.5 !py-1 !text-xs`}
                  onClick={() => add({ ...structuredClone(group), id: newGroup(value).id, name: `${group.name}（副本）` })}>{t("复制")}</button>
                <button type="button" className={`${button} !min-h-8 !px-3.5 !py-1 !text-xs border-coral/25 text-coral hover:bg-coral/5`} onClick={() => {
                  const rest = value.filter((one) => one.id !== group.id);
                  onChange(rest);
                  setGroupId(rest[0]?.id ?? "");
                }}>{t("删除")}</button>
              </div>
              <div className="grid gap-2 border-t border-ink/[0.06] pt-3">
                <span className="text-sm font-medium">{t("发到")}</span>
                <BotTargetPicker
                  value={group.to}
                  onChange={(to) => change({ to })}
                  shopChats={shopChats ?? []}
                  allowWildcard={false}
                  onOpenChatsTab={onOpenChatsTab}
                />
              </div>
              <label className="flex cursor-pointer items-start gap-2.5 border-t border-ink/[0.06] pt-3 text-sm">
                <input
                  type="checkbox"
                  role="switch"
                  className="admin-switch mt-0.5 shrink-0"
                  checked={!!group.ignorePrivacyMode}
                  disabled={!privacyModeEnabled}
                  onChange={(e) => change({ ignorePrivacyMode: e.target.checked })}
                />
                <span className="grid gap-0.5">
                  <span>{t("忽略玩家隐私模式")}</span>
                  {!privacyModeEnabled && (
                    <span className="text-xs text-ink/50">{t("（店铺未开启隐私模式）")}</span>
                  )}
                </span>
              </label>
            </div>
            <div className="flex min-w-0 flex-col sm:max-h-[calc(90dvh-14rem)]">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--admin-outline-soft)] px-3 py-2">
                <div className="admin-segmented inline-flex items-center" role="tablist" aria-label={t("播报设置")}>
                {([
                  ["events", "事件", enabledEventCount],
                  ["schedules", "定时播报", scheduleCount],
                ] as const).map(([key, label, count]) => {
                  const active = section === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className="focus-ring admin-seg-btn !px-3 !py-1 !text-xs"
                      onClick={() => setSection(key)}
                    >
                      <span>{t(label)}</span>
                      {count > 0 && (
                        <span className="tabular-nums opacity-75">
                          {count}
                        </span>
                      )}
                    </button>
                  );
                })}
                </div>
                {section === "events" && (
                  <button type="button" className={`${button} !min-h-8 shrink-0 whitespace-nowrap !px-3 !py-1 !text-xs`}
                    onClick={() => change({ events: switchAllEvents(group.events, !allOn) })}>
                    {t(allOn ? "取消全选" : "全选所有事件")}
                  </button>
                )}
              </div>
              {section === "schedules" ? (
                <ScheduleEditor
                  key={group.id}
                  rules={group.schedules ?? []}
                  onChange={(schedules) => change({ schedules })}
                />
              ) : (
                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                  <div
                    className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-ink/[0.06] px-3 py-2"
                    role="group"
                    aria-label={t("按标签筛选")}
                  >
                    <button
                      type="button"
                      aria-pressed={activeTag === "all"}
                      className={`focus-ring rounded-full px-2.5 py-0.5 text-xs transition-colors ${
                        activeTag === "all"
                          ? "bg-mint/15 font-medium text-mint"
                          : "bg-ink/[0.04] text-ink/60 hover:bg-ink/[0.08] hover:text-ink"
                      }`}
                      onClick={() => setActiveTag("all")}
                    >
                      {t("全部标签")}
                    </button>
                    {announcementTags.map((tag) => {
                      const active = activeTag === tag;
                      return (
                        <button
                          key={tag}
                          type="button"
                          aria-pressed={active}
                          className={`focus-ring rounded-full px-2.5 py-0.5 text-xs transition-colors ${
                            active
                              ? "bg-mint/15 font-medium text-mint"
                              : "bg-ink/[0.04] text-ink/60 hover:bg-ink/[0.08] hover:text-ink"
                          }`}
                          onClick={() => {
                            setActiveTag(tag);
                            const nextItem = items.find((one) => one.tags.includes(tag));
                            if (nextItem && !item.tags.includes(tag)) setItemId(nextItem.id);
                          }}
                        >
                          {t(tag)}
                        </button>
                      );
                    })}
                  </div>
                  <div className="grid min-h-0 min-w-0 flex-1 divide-y divide-ink/10 sm:grid-cols-[11rem_minmax(0,1fr)] sm:items-stretch sm:divide-x sm:divide-y-0">
                    <nav aria-label={t("事件")} className="grid min-w-0 grid-cols-1 content-start gap-3 p-3 sm:min-h-0 sm:overflow-y-auto">
                      {groupedSections.map(({ tag, listed: tagItems }) => (
                        <div key={tag} className="grid min-w-0 grid-cols-1 gap-0.5">
                          <span className="px-2 text-xs font-semibold text-ink/70">{t(tag)}</span>
                          {(["attempt", "fact", "notice"] as const).map((kind) => {
                            const listed = tagItems.filter((one) => one.kind === kind);
                            if (!listed.length) return null;
                            return (
                              <div key={kind} className="grid min-w-0 grid-cols-1 gap-0.5">
                                <span className="px-2 pt-1 text-[11px] text-ink/45">{t(KIND_WORDS[kind])}</span>
                                {listed.map((one) => {
                                  const on = one.keys.some((key) => group.events[key]?.on);
                                  const worded = one.keys.some((key) => templatesOf(key).some((template) => group.templates[template.key]));
                                  return (
                                    <div key={one.id} className="grid min-w-0 grid-cols-1 gap-2">
                                      <button type="button" aria-current={one.id === item.id}
                                        title={t(on ? "播报中" : "未播报")}
                                        className={`focus-ring flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors ${one.id === item.id ? "bg-mint/10 font-medium text-ink" : "text-ink/75 hover:bg-ink/5"}`}
                                        onClick={() => setItemId(one.id)}>
                                        <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${on ? "bg-mint" : "bg-ink/20"}`} />
                                        <span className="min-w-0 flex-1 truncate">{t(one.label)}</span>
                                        {worded && <span aria-hidden className="text-xs text-ink/45">✎</span>}
                                      </button>
                                      {/* On a phone the chosen event opens where it was tapped, not below the whole list. */}
                                      {one.id === item.id && (
                                        <div className="rounded-xl border border-ink/10 bg-ink/[0.015] p-3 sm:hidden"><ItemEditor group={group} item={item} change={change} adapterCaps={adapterCaps} commandAliases={commandAliases} /></div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            );
                          })}
                        </div>
                      ))}
                    </nav>
                    <div className="hidden bg-ink/[0.01] p-4 sm:block sm:min-h-0 sm:overflow-y-auto"><ItemEditor group={group} item={item} change={change} adapterCaps={adapterCaps} commandAliases={commandAliases} /></div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** Master-detail editor for scheduled group announcements, matching the Event and BotReplyEditor layout. */
function ScheduleEditor({ rules, onChange }: { rules: AnnouncementSchedule[]; onChange(rules: AnnouncementSchedule[]): void }) {
  const { t } = useI18n();
  const { timeZone } = useMerchant();
  const defaultDate = billTime(new Date().toISOString(), timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone).date;
  const [selectedId, setSelectedId] = useState(rules[0]?.id ?? "");
  const activeRule = rules.find((one) => one.id === selectedId) ?? rules[0] ?? null;

  const addRule = () => {
    if (rules.length >= 20) return;
    const id = crypto.randomUUID();
    onChange([...rules, { id, enabled: true, time: "18:00", text: "" }]);
    setSelectedId(id);
  };

  const updateRule = (id: string, patch: Partial<AnnouncementSchedule>) =>
    onChange(rules.map((one) => (one.id === id ? { ...one, ...patch } : one)));

  const removeRule = (id: string) => {
    const index = rules.findIndex((one) => one.id === id);
    const rest = rules.filter((one) => one.id !== id);
    onChange(rest);
    if (activeRule?.id === id) {
      const next = rest[Math.min(index, rest.length - 1)];
      setSelectedId(next?.id ?? "");
    }
  };

  if (!activeRule) {
    return (
      <div className="grid min-h-0 flex-1 place-items-center bg-ink/[0.01] p-6 sm:overflow-y-auto">
        <div className="grid max-w-sm justify-items-center gap-3 rounded-2xl border border-dashed border-ink/15 bg-panel px-5 py-8 text-center">
          <span className="grid size-10 place-items-center rounded-xl bg-mint/10 text-mint" aria-hidden="true">
            <Clock size={18} />
          </span>
          <div className="grid gap-1">
            <p className="text-sm font-semibold text-ink">{t("还没有定时播报")}</p>
            <p className="text-xs leading-relaxed text-ink/55">
              {t("按店铺时区发送到本组收件人。需要新版 Koishi 插件在线，错过的播报跳过。")}
            </p>
          </div>
          <button
            type="button"
            className={`${button} !min-h-8 !px-3.5 !py-1 !text-xs`}
            onClick={addRule}
          >
            <Plus size={14} aria-hidden="true" />
            {t("添加定时播报")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="grid min-h-0 min-w-0 flex-1 divide-y divide-ink/10 sm:grid-cols-[13.5rem_minmax(0,1fr)] sm:items-stretch sm:divide-x sm:divide-y-0">
      <div className="flex min-h-0 min-w-0 flex-col">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-ink/[0.06] px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-xs font-semibold text-ink/70">{t("定时规则")}</span>
            <span className="shrink-0 rounded-full bg-ink/[0.05] px-2 py-0.5 text-[11px] font-medium tabular-nums text-ink/55">
              {`${rules.length} / 20`}
            </span>
          </div>
          <button
            type="button"
            disabled={rules.length >= 20}
            className="focus-ring admin-btn-primary inline-flex min-h-7 items-center gap-1 whitespace-nowrap rounded-full border px-2.5 text-xs transition-colors disabled:opacity-45"
            onClick={addRule}
          >
            <Plus size={13} aria-hidden="true" />
            {t("添加")}
          </button>
        </div>
        <nav aria-label={t("定时播报")} className="grid min-w-0 grid-cols-1 content-start gap-1 p-2.5 sm:min-h-0 sm:flex-1 sm:overflow-y-auto">
          {rules.map((rule) => {
            const selected = rule.id === activeRule.id;
            const invalid = isScheduleRuleInvalid(rule);
            const repeat = formatScheduleRepeat(rule, t);
            const summary = [repeat, ([rule.time, ...rule.additionalTimes ?? []].filter(Boolean).sort().join("、") || "--:--"), !rule.enabled && t("已停用")].filter(Boolean).join(" · ");
            const dotClass = invalid ? "bg-coral" : rule.enabled ? "bg-mint" : "bg-ink/20";
            return (
              <div key={rule.id} className="grid min-w-0 grid-cols-1 gap-2">
                <button
                  type="button"
                  aria-current={selected ? "true" : undefined}
                  title={invalid ? t("待补全") : t(rule.enabled ? "已启用" : "已停用")}
                  className={`focus-ring flex w-full min-w-0 items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                    selected ? "bg-mint/10 text-ink" : "text-ink/75 hover:bg-ink/[0.04] hover:text-ink"
                  }`}
                  onClick={() => setSelectedId(rule.id)}
                >
                  <span aria-hidden="true" className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate text-sm ${selected ? "font-medium" : ""}`}>
                      {rule.text.trim() || t("未填写播报内容")}
                    </span>
                    <span className="mt-0.5 block truncate text-xs tabular-nums text-ink/50">{summary}</span>
                  </span>
                </button>
                {/* On a phone the chosen schedule opens inline where it was tapped. */}
                {selected && (
                  <div className="rounded-xl border border-ink/10 bg-ink/[0.015] p-3 sm:hidden">
                    <ScheduleRuleEditor
                      rule={rule}
                      defaultDate={defaultDate}
                      onChange={(patch) => updateRule(rule.id, patch)}
                      onRemove={() => removeRule(rule.id)}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </nav>
      </div>
      <div className="hidden bg-ink/[0.01] p-4 sm:block sm:min-h-0 sm:overflow-y-auto">
        <ScheduleRuleEditor
          key={activeRule.id}
          rule={activeRule}
          defaultDate={defaultDate}
          onChange={(patch) => updateRule(activeRule.id, patch)}
          onRemove={() => removeRule(activeRule.id)}
        />
      </div>
    </div>
  );
}

/** Editor and live preview for a single scheduled announcement rule. */
function ScheduleRuleEditor({
  rule,
  defaultDate,
  onChange,
  onRemove,
}: {
  rule: AnnouncementSchedule;
  defaultDate: string;
  onChange(patch: Partial<AnnouncementSchedule>): void;
  onRemove(): void;
}) {
  const { t } = useI18n();
  const textId = useId();
  const timeLabelId = useId();
  const timeControl = "inline-flex h-10 w-40 max-w-full items-center rounded-full border border-ink/20 bg-panel";
  const times = [rule.time, ...rule.additionalTimes ?? []];
  const setTimes = ([time, ...additionalTimes]: string[]) => onChange({ time, additionalTimes });
  const mode = scheduleMode(rule);
  const repeat = formatScheduleRepeat(rule, t);
  const modeOptions: ReadonlyArray<readonly [ScheduleRepeatMode, string]> = [
    ["daily", "每天"],
    ["weekly", "每周"],
    ["once", "仅一次"],
  ];

  return (
    <section aria-label={t("定时播报")} className="grid content-start gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h5 className="text-base font-semibold">{t("定时播报")}</h5>
          <span
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${
              rule.enabled
                ? "bg-emerald-500/10 text-[#23815d] dark:text-emerald-400"
                : "bg-ink/[0.06] text-ink/55"
            }`}
          >
            {t(rule.enabled ? "已启用" : "已停用")}
          </span>
        </div>
        <button
          type="button"
          className={`${button} !min-h-8 !px-3 !py-1 !text-xs border-coral/25 text-coral hover:bg-coral/5`}
          onClick={onRemove}
        >
          <Trash2 size={13} aria-hidden="true" />
          {t("删除")}
        </button>
      </div>

      <div className="bill-entry !mb-0 grid gap-3">
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-2xl bg-[var(--admin-card)] px-3.5 py-2.5 text-sm font-medium">
          <span>{t("启用")}</span>
          <input type="checkbox" role="switch" className="admin-switch" checked={rule.enabled} onChange={(e) => onChange({ enabled: e.target.checked })} />
        </label>

        <div className="grid gap-2">
          <span className="text-sm font-medium">{t("重复方式")}</span>
          <div
            className="admin-segmented grid grid-cols-3"
            role="radiogroup"
            aria-label={t("重复方式")}
          >
            {modeOptions.map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={mode === key}
                className="focus-ring admin-seg-btn !py-1.5 !text-sm"
                onClick={() => onChange(switchScheduleMode(rule, key, defaultDate))}
              >
                {t(label)}
              </button>
            ))}
          </div>
        </div>

        {mode === "once" && (
          <Field label="发送日期">
            <input type="date" className={input} value={rule.date ?? ""}
              onChange={(e) => onChange({ date: e.target.value })} />
          </Field>
        )}

        {mode === "weekly" && (
          <div className="grid gap-2">
            <span className="text-sm font-medium">{t("重复星期")}</span>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("重复星期")}>
              {SCHEDULE_WEEKDAY_ORDER.map((day) => {
                const active = rule.weekdays!.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    aria-pressed={active}
                    className={`focus-ring rounded-xl border px-3 py-1.5 text-xs transition-colors ${
                      active
                        ? "border-mint bg-mint/[0.10] font-semibold text-ink"
                        : "border-ink/10 bg-panel text-ink/70 hover:bg-ink/[0.03] hover:text-ink"
                    }`}
                    onClick={() => onChange({ weekdays: toggleScheduleWeekday(rule.weekdays, day) })}
                  >
                    {t(SCHEDULE_DAY_LABELS[day]!)}
                  </button>
                );
              })}
            </div>
            {rule.weekdays!.length === 0 && (
              <p role="alert" className="text-xs text-coral">{t("请至少选择一天")}</p>
            )}
          </div>
        )}

        <div className="grid min-w-0 gap-2">
          <span id={timeLabelId} className="text-sm font-medium">{t("发送时间")}</span>
          <div role="group" aria-labelledby={timeLabelId} className="flex flex-wrap gap-2">
            {times.map((time, index) => (
              <div key={index} className={timeControl}>
                <input type="time" aria-label={`${t("发送时间")} ${index + 1}`} value={time}
                  className="focus-ring h-full min-w-0 flex-1 rounded-full bg-transparent pl-3 pr-1 text-sm tabular-nums"
                  onChange={e => setTimes(times.map((value, i) => i === index ? e.target.value : value))} />
                {times.length > 1 && (
                  <button type="button" aria-label={`${t("删除时间")} ${time}`} className="focus-ring grid h-full w-8 shrink-0 place-items-center rounded-full text-ink/50 hover:text-coral"
                    onClick={() => setTimes(times.filter((_, i) => i !== index))}><X size={14} /></button>
                )}
              </div>
            ))}
            <button type="button" className={`${timeControl} focus-ring justify-center gap-2 border-dashed text-sm font-medium hover:bg-ink/5 disabled:opacity-50`} disabled={times.includes("") || times.length >= 1440}
              onClick={() => setTimes([...times, ""])}><Plus size={14} />{t("添加时间")}</button>
          </div>
          {new Set(times).size !== times.length && <p role="alert" className="text-xs text-coral">{t("发送时间不能重复")}</p>}
        </div>

        <p className="text-xs leading-relaxed text-ink/55">
          {t("按店铺时区发送到本组收件人。需要新版 Koishi 插件在线，错过的播报跳过。")}
        </p>
      </div>

      <div className="bill-entry !mb-0 grid gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={textId} className="text-sm font-medium">{t("播报内容")}</label>
          <span className="text-xs tabular-nums text-ink/45">{`${rule.text.length} / 2000`}</span>
        </div>
        <textarea
          id={textId}
          className={`${input} min-h-24`}
          rows={4}
          maxLength={2000}
          placeholder={t("输入到点后要发送的文字内容…")}
          value={rule.text}
          onChange={(e) => onChange({ text: e.target.value })}
        />
      </div>

      <div className="bill-entry !mb-0 grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-medium">{t("发送预览")}</span>
          <span className="rounded-full bg-ink/[0.05] px-2 py-0.5 text-[11px] font-medium tabular-nums text-ink/65">
            {`${repeat} · ${times.filter(Boolean).sort().join("、") || "--:--"}`}
          </span>
        </div>
        <p className={`whitespace-pre-wrap break-words rounded-xl border border-ink/10 bg-panel px-3.5 py-2.5 text-sm leading-relaxed ${
          rule.text.trim() ? "text-ink/85" : "text-ink/40"
        }`}>
          {rule.text.trim() || t("输入播报内容后在此预览")}
        </p>
      </div>
    </section>
  );
}

function ItemEditor({
  group,
  item,
  change,
  adapterCaps,
  commandAliases,
}: {
  group: AnnouncementGroup;
  item: Item;
  change(patch: Partial<AnnouncementGroup>): void;
  adapterCaps: BotAdapterCapabilities;
  commandAliases: BotCommandAliasMap;
}) {
  const { t } = useI18n();
  const sources = item.keys.map((key) => group.events[key]?.sources ?? []).find((list) => list.length) ?? [];
  const setEvent = (key: string, on: boolean) =>
    change({ events: { ...group.events, [key]: { on, sources: group.events[key]?.sources ?? sources } } });
  const setSources = (next: string[]) =>
    change({ events: Object.fromEntries(Object.entries(group.events).map(([key, setting]) =>
      [key, item.keys.includes(key) ? { ...setting, sources: next } : setting])) });
  const setWords = (key: string, text: string) => {
    const templates = { ...group.templates };
    if (text.trim()) templates[key] = text;
    else delete templates[key];
    change({ templates });
  };
  const setEventButtons = (eventKey: string, nextConfig: BotSceneButtonConfig | undefined) => {
    const buttons = { ...(group.buttons ?? {}) };
    if (nextConfig) buttons[eventKey] = nextConfig;
    else delete buttons[eventKey];
    change({ buttons });
  };
  return (
    <section aria-label={t(item.label)} className="grid content-start gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <h5 className="text-base font-semibold">{t(item.label)}</h5>
        <span className="rounded-full bg-ink/[0.05] px-2 py-0.5 text-[11px] font-medium text-ink/65">{t(KIND_WORDS[item.kind])}</span>
        {item.tags.map((tag) => (
          <span key={tag} className="rounded-full bg-mint/10 px-2 py-0.5 text-[11px] font-medium text-mint">
            {t(tag)}
          </span>
        ))}
        {item.needs && <span className="text-xs text-ink/55">{t("需要{needs}", { needs: t(item.needs) })}</span>}
      </div>
      {item.keys.map((key) => {
        const entry = announcementCatalog.find((one) => one.key === key)!;
        const outcome = entry.outcome ? attemptOutcomes.find((one) => one.outcome === entry.outcome)!.label : null;
        const eventTemplates = templatesOf(key);
        const rawVars = Object.keys(eventTemplates[0]?.samples ?? {}).map((varKey) => ({
          key: varKey,
          label: eventTemplates[0]?.paramLabels?.[varKey],
        }));
        const contextVars = rawVars.some((v) => v.key === "playerId")
          ? rawVars
          : [{ key: "playerId", label: "玩家 ID" }, ...rawVars];
        return (
          <div key={key} className="bill-entry !mb-0 grid gap-2.5">
            <label className="flex cursor-pointer items-center justify-between gap-3 text-sm font-medium">
              <span>{outcome ? t(outcome) : t("播报")}</span>
              <input type="checkbox" role="switch" className="admin-switch" checked={!!group.events[key]?.on} onChange={(e) => setEvent(key, e.target.checked)} />
            </label>
            {eventTemplates.map((template) => (
              <Words
                key={`${group.id}:${template.key}`}
                templateKey={template.key}
                label={eventTemplates.length > 1 ? template.label : null}
                text={group.templates[template.key] ?? ""}
                supportsMarkdown={adapterCaps.supportsMarkdown}
                onChange={(text) => setWords(template.key, text)}
              />
            ))}
            <BotButtonEditor
              adapterCaps={adapterCaps}
              value={group.buttons?.[key]}
              onChange={(nextConfig) => setEventButtons(key, nextConfig)}
              contextVars={contextVars}
              commandAliases={commandAliases}
            />
          </div>
        );
      })}
      {item.kind !== "notice" && (
        <fieldset className="bill-entry !mb-0 grid gap-2.5">
          <legend className="text-xs font-medium text-ink/70">{t("只听这些来源（都不选表示任何来源）")}</legend>
          <div className="flex flex-wrap gap-2">
            {shopAnnouncementSources.map((source) => (
              <label key={source.channel} className="inline-flex cursor-pointer items-center gap-2 rounded-xl border border-ink/10 bg-panel px-3 py-1.5 text-sm">
                <input type="checkbox" checked={sources.includes(source.channel)}
                  onChange={(e) => setSources(e.target.checked ? [...new Set([...sources, source.channel])] : sources.filter((one) => one !== source.channel))} />
                {t(source.label)}
              </label>
            ))}
          </div>
        </fieldset>
      )}
    </section>
  );
}

/** One set of words: the preview as it would be said, and the editor for the group's own. */
function Words({
  templateKey,
  label,
  text,
  supportsMarkdown,
  onChange,
}: {
  templateKey: string;
  label: string | null;
  text: string;
  supportsMarkdown: boolean;
  onChange(text: string): void;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const definition = botAnnouncementTemplates.find((template) => template.key === templateKey)!;
  const defaultText = defaultBotTemplateText(definition, supportsMarkdown);
  const error = botReplyTemplateError(templateKey, text);
  const preview = renderBotReplyTemplate(templateKey, { [templateKey]: text || defaultText }, botMessage(defaultText), definition.samples);
  return (
    <div className="grid gap-2">
      {label && <span className="text-xs text-ink/55">{t(label)}</span>}
      <p className="whitespace-pre-wrap break-words rounded-xl border border-ink/10 bg-panel px-3 py-2 text-sm">
        {error ? t("请先修正模板") : botMessageText(preview)}
      </p>
      <div>
        <button type="button" className="focus-ring rounded text-xs font-medium text-ink/60 underline-offset-2 hover:text-ink hover:underline"
          aria-expanded={editing} onClick={() => setEditing(!editing)}>
          {t(editing ? "收起" : text ? "编辑文案（已修改）" : "编辑文案")}
        </button>
      </div>
      {editing && (
        <div className="grid gap-2">
          <textarea aria-label={t("文案")} className={`${input} min-h-20 font-mono`} maxLength={2000} value={text} placeholder={defaultText}
            aria-invalid={!!error} onChange={(e) => onChange(e.target.value)} />
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" className={`${button} !min-h-8 !px-3 !py-1 !text-xs`} onClick={() => onChange(defaultText)}>{t("填入默认模板")}</button>
            <button type="button" className={`${button} !min-h-8 !px-3 !py-1 !text-xs`} onClick={() => onChange("")}>{t("恢复默认")}</button>
            {Object.keys(definition.samples).map((variable) => {
              const varLabel = definition.paramLabels?.[variable];
              return (
                <button key={variable} type="button" className="focus-ring admin-btn-muted rounded-full border px-2.5 py-1 text-xs transition-colors"
                  onClick={() => onChange(`${text || defaultText}{${variable}}`)}>
                  <span className="font-mono">{`{${variable}}`}</span>
                  {varLabel && <span className="ml-1 text-ink/55">{t(varLabel)}</span>}
                </button>
              );
            })}
          </div>
          {definition.required.length > 0 && (
            <p className="text-xs text-ink/55">{t("必须保留：")}{definition.required.map((variable) => `{${variable}}`).join("、")}</p>
          )}
          {error && <p role="alert" className="text-sm text-coral">{error}</p>}
        </div>
      )}
    </div>
  );
}
