import { useState } from "react";
import {
  BOT_QUICK_ACTION_CATALOG,
  DEFAULT_BOT_QUICK_ACTIONS,
  type BotQuickActionId,
} from "@prism/core";
import { api, type QqOfficialBotSettings, type Resource, type ShopBotChat } from "../../api";
import { useI18n } from "../../i18n";
import { Field, button, buttonQuiet, input } from "./shared";

const compactActionBtn = `${button} !min-h-9 !rounded-xl !px-3.5 !py-1.5 !text-xs`;
const toggleRowClass = "flex cursor-pointer items-center gap-2.5 rounded-xl border border-ink/10 bg-panel px-3.5 py-2.5 text-sm";
const switchRowClass =
  "flex cursor-pointer items-center justify-between gap-3 rounded-2xl bg-[var(--admin-card)] px-3.5 py-2.5 text-sm transition-colors hover:bg-[var(--admin-surface-hi)]";
const statusPill = "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium";

function InlineCopyButton({ value, label }: { value: string; label: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={`${buttonQuiet} min-h-8 shrink-0 px-2.5 text-xs`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        } catch {
          // Clipboard access can be denied; the value stays selectable.
        }
      }}
    >
      {t(copied ? "已复制" : label)}
    </button>
  );
}

/**
 * Configuration fieldset for the stateless QQ Official Bot Webhook adapter
 * inside a shop Bot resource.
 */
export function QqOfficialBotFields({
  live,
  value,
  onChange,
  secret,
  onChangeSecret,
  shopChats = [],
  onOpenChatsTab,
  onOpenRepliesTab,
}: {
  live: Resource | null;
  value: QqOfficialBotSettings;
  onChange: (next: QqOfficialBotSettings) => void;
  secret: string;
  onChangeSecret: (value: string) => void;
  shopChats?: ShopBotChat[];
  onOpenChatsTab?: () => void;
  onOpenRepliesTab?: () => void;
}) {
  const { t } = useI18n();
  const [syncingPanels, setSyncingPanels] = useState(false);
  const [syncPanelsNotice, setSyncPanelsNotice] = useState<string | null>(null);
  const hasQqSecret = !!live?.hasQqOfficialSecret;

  async function handleSyncQqPanels() {
    if (!live) return;
    setSyncingPanels(true);
    setSyncPanelsNotice(null);
    try {
      const res = await api<{
        panels?: Array<{
          tier?: string;
          action?: string;
          targetCount?: number;
        }>;
      }>(`/api/v1/merchant/machines/${encodeURIComponent(live.id)}/qq-bot/sync-commands`, {
        method: "POST",
      });
      const activePanels = (res.panels ?? []).filter((p) => p.action !== "deleted");
      const groupAdmin = activePanels.find((p) => p.tier === "group_admin")?.targetCount ?? 0;
      const c2cPlayers = activePanels.find((p) => p.tier === "c2c_player")?.targetCount ?? 0;
      const c2cStaff = activePanels.find((p) => p.tier === "c2c_staff")?.targetCount ?? 0;
      setSyncPanelsNotice(
        t("已同步指令面板（管理群 {groups} 个，私聊已绑定玩家 {players} 人、店员 {staff} 人）", {
          groups: groupAdmin,
          players: c2cPlayers,
          staff: c2cStaff,
        }),
      );
    } catch (error) {
      setSyncPanelsNotice(error instanceof Error ? error.message : t("同步指令面板失败"));
    } finally {
      setSyncingPanels(false);
    }
  }

  return (
    <fieldset className="bill-entry !mb-0 grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <legend className="text-sm font-medium">{t("QQ 官方机器人配置")}</legend>
        <span
          className={`${statusPill} ${hasQqSecret ? "bg-emerald-500/10 text-[#23815d] dark:text-emerald-400" : "bg-ink/[0.05] text-ink/60"}`}
        >
          {t(hasQqSecret ? "已配置" : "待保存")}
        </span>
      </div>
      <p className="text-xs leading-relaxed text-ink/60">
        {t("填写 QQ 开放平台的 AppID 与 AppSecret，保存后将回调地址填入 QQ 开放平台即可使用。")}
      </p>
      <div className="grid gap-3 pt-1">
        <Field label="AppID">
          <input
            className={input}
            placeholder={t("在 QQ 开放平台「开发设置」中获取")}
            value={value.appId}
            onChange={(e) => onChange({ ...value, appId: e.target.value })}
          />
        </Field>
        <Field label={hasQqSecret ? "AppSecret（已保存，留空不修改）" : "AppSecret（机器人密钥）"}>
          <input
            className={input}
            type="password"
            autoComplete="new-password"
            placeholder={t(hasQqSecret ? "留空保持当前已保存密钥" : "输入机器人 AppSecret")}
            value={secret}
            onChange={(e) => onChangeSecret(e.target.value)}
          />
        </Field>
        <label className={toggleRowClass}>
          <input
            type="checkbox"
            checked={!!value.sandbox}
            onChange={(e) => onChange({ ...value, sandbox: e.target.checked })}
          />
          <span>{t("使用沙箱环境（仅用于 QQ 开放平台测试）")}</span>
        </label>
        <div className="grid gap-2 rounded-xl border border-ink/10 bg-ink/[0.025] px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-ink">
              {t("群聊目录与指令面板（已收录 {count} 个 QQ 群）", {
                count:
                  shopChats.filter((chat) => chat.provider === "qqbot" && chat.kind === "group").length ||
                  (value.knownGroups?.length ?? 0),
              })}
            </span>
            {(onOpenChatsTab || onOpenRepliesTab) && (
              <button
                type="button"
                className={compactActionBtn}
                onClick={onOpenChatsTab ?? onOpenRepliesTab}
              >
                {t("管理群聊与角色")}
              </button>
            )}
          </div>
          <p className="text-[11px] leading-relaxed text-ink/55">
            {t("群备注、角色（玩家群/管理群/停用）、按群命令开关与主动播报均已统一到「群聊」标签页；QQ 指令面板会根据群角色和命令开关自动同步。")}
          </p>
        </div>
        {live?.qqOfficialWebhookUrl ? (
          <div className="grid gap-2">
            <div className="grid gap-1.5">
              <span className="text-xs text-ink/60">
                {t("回调地址（填到 QQ 开放平台 → 开发设置 → 事件订阅）")}
              </span>
              <div className="flex items-center justify-between gap-2 rounded-lg border border-ink/10 bg-ink/[0.025] px-2.5 py-1.5">
                <code className="min-w-0 flex-1 break-all font-mono text-xs text-ink/70">
                  {live.qqOfficialWebhookUrl}
                </code>
                <InlineCopyButton value={live.qqOfficialWebhookUrl} label="复制" />
              </div>
            </div>
            {hasQqSecret && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={syncingPanels}
                  onClick={handleSyncQqPanels}
                  className={compactActionBtn}
                >
                  {t(syncingPanels ? "正在同步指令面板…" : "同步指令面板到 QQ")}
                </button>
                {syncPanelsNotice && <span className="text-xs text-ink/65">{syncPanelsNotice}</span>}
              </div>
            )}
          </div>
        ) : (
          <p className="text-xs text-ink/55">
            {t("填写 AppID 和 AppSecret 并点击「保存」后，这里会生成可直接复制的回调地址。")}
          </p>
        )}
      </div>
    </fieldset>
  );
}

/**
 * Display and interaction style options for QQ Official Bot (Markdown cards, quick actions, welcome guide, player display name).
 */
export function QqOfficialDisplayFields({
  value,
  onChange,
}: {
  value: QqOfficialBotSettings;
  onChange: (next: QqOfficialBotSettings) => void;
}) {
  const { t } = useI18n();
  const activeActions: BotQuickActionId[] =
    value.quickActions !== undefined ? value.quickActions : [...DEFAULT_BOT_QUICK_ACTIONS];
  const isCustomActions = value.quickActions !== undefined;
  const catalogMap = new Map(BOT_QUICK_ACTION_CATALOG.map((item) => [item.id, item]));
  const unselectedActions = BOT_QUICK_ACTION_CATALOG.filter((item) => !activeActions.includes(item.id));

  const setQuickActions = (next: BotQuickActionId[] | undefined) => {
    const updated = { ...value };
    if (next === undefined) {
      delete updated.quickActions;
    } else {
      updated.quickActions = next;
    }
    onChange(updated);
  };
  const moveAction = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= activeActions.length) return;
    const next = [...activeActions];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved!);
    setQuickActions(next);
  };
  const removeAction = (id: BotQuickActionId) => {
    setQuickActions(activeActions.filter((item) => item !== id));
  };
  const addAction = (id: BotQuickActionId) => {
    if (activeActions.includes(id) || activeActions.length >= 10) return;
    setQuickActions([...activeActions, id]);
  };

  return (
    <fieldset className="bill-entry !mb-0 grid gap-3">
      <div className="grid gap-1">
        <legend className="text-sm font-medium">{t("QQ 消息展示与交互风格")}</legend>
        <p className="text-xs leading-relaxed text-ink/55">
          {t("控制 QQ 官方机器人的卡片样式、快捷按钮、欢迎引导与玩家称呼。")}
        </p>
      </div>
      <label className={switchRowClass}>
        <span>{t("启用 Markdown 卡片与气泡交互按钮（无按钮权限时自动降级）")}</span>
        <input
          type="checkbox"
          role="switch"
          className="admin-switch shrink-0"
          checked={value.richMessages !== false}
          onChange={(e) => onChange({ ...value, richMessages: e.target.checked })}
        />
      </label>
      {value.richMessages !== false && (
        <div className="grid gap-2.5 rounded-xl border border-ink/10 bg-ink/[0.02] p-3">
          <label className={switchRowClass}>
            <span>{t("店铺播报也附带快捷操作按钮")}</span>
            <input
              type="checkbox"
              role="switch"
              className="admin-switch shrink-0"
              checked={value.broadcastQuickActions !== false}
              onChange={(e) => onChange({ ...value, broadcastQuickActions: e.target.checked })}
            />
          </label>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-ink/75">{t("快捷操作按钮与排序")}</span>
            {isCustomActions && (
              <button
                type="button"
                onClick={() => setQuickActions(undefined)}
                className="text-xs text-ink/60 underline-offset-2 hover:text-ink hover:underline"
              >
                {t("恢复默认预设")}
              </button>
            )}
          </div>
          {activeActions.length > 0 ? (
            <div className="grid gap-1.5">
              {activeActions.map((id, index) => {
                const spec = catalogMap.get(id);
                if (!spec) return null;
                return (
                  <div
                    key={id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-ink/10 bg-white/80 dark:bg-ink/[0.06] px-2.5 py-1.5 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-ink/[0.06] font-mono text-[11px] text-ink/65">
                        {index + 1}
                      </span>
                      <span className="truncate font-medium text-ink">{t(spec.label)}</span>
                      {spec.staffOnly && (
                        <span className="rounded bg-ink/[0.06] px-1.5 py-0.5 text-[10px] text-ink/60">
                          {t("仅店员")}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={index === 0}
                        onClick={() => moveAction(index, -1)}
                        className="rounded border border-ink/10 px-1.5 py-0.5 text-[11px] text-ink/70 hover:bg-ink/[0.05] disabled:opacity-30"
                        title={t("上移")}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        disabled={index === activeActions.length - 1}
                        onClick={() => moveAction(index, 1)}
                        className="rounded border border-ink/10 px-1.5 py-0.5 text-[11px] text-ink/70 hover:bg-ink/[0.05] disabled:opacity-30"
                        title={t("下移")}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        onClick={() => removeAction(id)}
                        className="rounded border border-ink/10 px-1.5 py-0.5 text-[11px] text-coral hover:bg-coral/10"
                        title={t("移除")}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-xs text-ink/50">{t("当前已关闭所有快捷操作按钮，点击下方可重新添加。")}</p>
          )}
          {unselectedActions.length > 0 && activeActions.length < 10 && (
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {unselectedActions.map((spec) => (
                <button
                  key={spec.id}
                  type="button"
                  onClick={() => addAction(spec.id)}
                  className="inline-flex items-center gap-1 rounded-full border border-dashed border-ink/20 px-2.5 py-1 text-xs text-ink/70 hover:border-ink/40 hover:bg-ink/[0.04] hover:text-ink"
                >
                  <span>+</span>
                  <span>{t(spec.label)}</span>
                </button>
              ))}
            </div>
          )}
          <p className="text-[11px] leading-relaxed text-ink/50">
            {t("默认不附加额外快捷按钮以保持卡片简洁；若添加，每行会根据按钮文字长度自动排布并与卡片自带按钮去重。")}
          </p>
        </div>
      )}
      <label className={switchRowClass}>
        <span>{t("进群 / 加好友时自动发送欢迎引导")}</span>
        <input
          type="checkbox"
          role="switch"
          className="admin-switch shrink-0"
          checked={value.welcomeEnabled !== false}
          onChange={(e) => onChange({ ...value, welcomeEnabled: e.target.checked })}
        />
      </label>
      <Field label="回复中的玩家称呼">
        <select
          className={input}
          value={value.nameDisplayMode ?? "group_card"}
          onChange={(e) =>
            onChange({
              ...value,
              nameDisplayMode: e.target.value === "nickname" ? "nickname" : "group_card",
            })
          }
        >
          <option value="group_card">{t("优先群名片（无群名片时回退 QQ 昵称）")}</option>
          <option value="nickname">{t("优先 QQ 昵称（无昵称时回退群名片）")}</option>
        </select>
      </Field>
      <p className="-mt-1.5 text-[11px] leading-relaxed text-ink/50">
        {t("普通玩家回复仅显示称呼；店员私聊或管理群内会附带 PRiSM ID，方便跨群代办与核对。")}
      </p>
    </fieldset>
  );
}
