import { useMemo, useState } from "react";
import {
  Check,
  Copy,
  DoorOpen,
  KeyRound,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  Wifi,
} from "lucide-react";
import {
  BOT_QUICK_ACTION_CATALOG,
  type BotAdapterId,
  type BotConfigV2,
  type BotEntryPricingRef,
  type BotQuickActionId,
  type PricingConfig,
} from "@prism/core";
import type { MerchantBot, Resource, ResourceGroup } from "../../../api";
import { useI18n } from "../../../i18n";
import { Field, button, buttonDanger, input, primary } from "../shared";

export type BotSetupTabProps = {
  bot: MerchantBot;
  name: string;
  enabled: boolean;
  config: BotConfigV2;
  qqSecretDraft: string;
  clearQqSecret: boolean;
  doors: readonly Resource[];
  resourceGroups: readonly ResourceGroup[];
  pricingPlans: readonly PricingConfig[];
  canWrite: boolean;
  syncingPanels: boolean;
  testingQqConnection: boolean;
  rotatingToken: boolean;
  syncResult: string;
  qqTestResult: string;
  onChangeName: (name: string) => void;
  onChangeEnabled: (enabled: boolean) => void;
  onChangeConfig: (config: BotConfigV2) => void;
  onChangeQqSecret: (secret: string) => void;
  onToggleClearQqSecret: (clear: boolean) => void;
  onRotateToken: () => void;
  onTestQqConnection: () => void;
  onSyncPanels: () => void;
  onDeleteBot: () => void;
};

export function BotSetupTab({
  bot,
  name,
  enabled,
  config,
  qqSecretDraft,
  clearQqSecret,
  doors,
  resourceGroups,
  pricingPlans,
  canWrite,
  syncingPanels,
  testingQqConnection,
  rotatingToken,
  syncResult,
  qqTestResult,
  onChangeName,
  onChangeEnabled,
  onChangeConfig,
  onChangeQqSecret,
  onToggleClearQqSecret,
  onRotateToken,
  onTestQqConnection,
  onSyncPanels,
  onDeleteBot,
}: BotSetupTabProps) {
  const { t } = useI18n();
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const startablePlans = useMemo(
    () => pricingPlans.filter((p) => p.enabled && p.status === "active" && p.kind !== "time.cap"),
    [pricingPlans],
  );

  const adapter = config.connection.adapter;
  const qq = config.connection.qqOfficial ?? {
    appId: "",
    sandbox: false,
    richMessages: true,
    welcomeEnabled: true,
    nameDisplayMode: "group_card" as const,
    broadcastQuickActions: true,
  };

  const updateConnection = (patch: Partial<BotConfigV2["connection"]>) => {
    onChangeConfig({
      ...config,
      connection: {
        ...config.connection,
        ...patch,
      },
    });
  };

  const updateQq = (patch: Partial<typeof qq>) => {
    updateConnection({
      qqOfficial: {
        ...qq,
        ...patch,
      },
    });
  };

  const switchAdapter = (nextAdapter: BotAdapterId) => {
    updateConnection({
      adapter: nextAdapter,
      ...(nextAdapter === "qq_official" && !config.connection.qqOfficial ? { qqOfficial: qq } : {}),
    });
  };

  const activeQuickActions: BotQuickActionId[] =
    qq.quickActions ?? BOT_QUICK_ACTION_CATALOG.map((item) => item.id);

  const toggleQuickAction = (id: BotQuickActionId) => {
    const next = activeQuickActions.includes(id)
      ? activeQuickActions.filter((x) => x !== id)
      : [...activeQuickActions, id];
    updateQq({ quickActions: next });
  };

  const copyWebhook = async () => {
    try {
      await navigator.clipboard.writeText(bot.qqOfficialWebhookUrl);
      setCopiedWebhook(true);
      setTimeout(() => setCopiedWebhook(false), 1800);
    } catch {
      // Clipboard may be unavailable in non-HTTPS contexts
    }
  };

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      {/* Left Column: Basic + Entry Pricing + Door */}
      <div className="grid gap-5 self-start">
        <section className="admin-card space-y-4 p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-[15px] font-semibold text-ink">{t("基础信息")}</h2>
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-ink/80">
              <input
                type="checkbox"
                disabled={!canWrite}
                checked={enabled}
                onChange={(e) => onChangeEnabled(e.target.checked)}
              />
              {enabled ? t("已启用") : t("已停用")}
            </label>
          </div>
          <Field label={t("机器人名称")}>
            <input
              type="text"
              disabled={!canWrite}
              value={name}
              onChange={(e) => onChangeName(e.target.value)}
              placeholder={t("例如：店内官方机器人")}
              className={input}
            />
          </Field>
        </section>

        {/* Direct /login Entry Pricing */}
        <section className="admin-card space-y-4 p-5">
          <div>
            <h2 className="text-[15px] font-semibold text-ink">{t("入场计费方案 (/login)")}</h2>
            <p className="mt-0.5 text-xs text-ink/55">
              {t("指定玩家通过机器人发送 /login 时启动的计费方案。机器人已独立于物理资源组，可自由选择。")}
            </p>
          </div>
          <Field label={t("默认计费方式")}>
            <select
              disabled={!canWrite}
              className={input}
              value={config.entryPricing.mode}
              onChange={(e) => {
                const mode = e.target.value as BotEntryPricingRef["mode"];
                const nextRef: BotEntryPricingRef =
                  mode === "none"
                    ? { mode: "none", targetId: null }
                    : mode === "resource_group"
                      ? { mode: "resource_group", targetId: null }
                      : { mode: "plan", targetId: startablePlans[0]?.id ?? null };
                onChangeConfig({ ...config, entryPricing: nextRef });
              }}
            >
              <option value="none">{t("不计费（/login 提示无需入场）")}</option>
              <option value="resource_group">{t("按资源组默认方案")}</option>
              <option value="plan">{t("直接指定计费方案")}</option>
            </select>
          </Field>

          {config.entryPricing.mode === "resource_group" && (
            <Field label={t("选择资源组")}>
              <select
                disabled={!canWrite}
                className={input}
                value={config.entryPricing.targetId ?? ""}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    entryPricing: { mode: "resource_group", targetId: e.target.value || null },
                  })
                }
              >
                <option value="">{t("默认资源组")}</option>
                {resourceGroups
                  .filter((g) => !g.isDefault)
                  .map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
              </select>
            </Field>
          )}

          {config.entryPricing.mode === "plan" && (
            <Field label={t("选择计费方案")}>
              <select
                disabled={!canWrite}
                className={input}
                value={config.entryPricing.targetId ?? ""}
                onChange={(e) =>
                  onChangeConfig({
                    ...config,
                    entryPricing: { mode: "plan", targetId: e.target.value || null },
                  })
                }
              >
                {startablePlans.length === 0 && (
                  <option value="">{t("暂无可用的计费方案")}</option>
                )}
                {startablePlans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </section>

        {/* Door Lock Integration */}
        <section className="admin-card space-y-4 p-5">
          <div className="flex items-center gap-2">
            <DoorOpen size={16} className="text-ink/55" />
            <h2 className="text-[15px] font-semibold text-ink">{t("门锁联动")}</h2>
          </div>
          <label className="flex cursor-pointer items-center gap-2.5 text-[13px] text-ink/80">
            <input
              type="checkbox"
              disabled={!canWrite}
              checked={config.door.passwordOnEntry}
              onChange={(e) =>
                onChangeConfig({
                  ...config,
                  door: { ...config.door, passwordOnEntry: e.target.checked },
                })
              }
            />
            <span>{t("玩家通过 /login 入场成功时自动发送门锁密码")}</span>
          </label>
          <Field label={t("指定门锁资源")}>
            <select
              disabled={!canWrite}
              className={input}
              value={config.door.resourceId ?? ""}
              onChange={(e) =>
                onChangeConfig({
                  ...config,
                  door: { ...config.door, resourceId: e.target.value || null },
                })
              }
            >
              <option value="">{t("自动选择店内门锁")}</option>
              {doors.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
            <p className="mt-1 text-[11px] text-ink/50">
              {t("留空时，若店内只有一把门锁会自动选中")}
            </p>
          </Field>
        </section>

        {/* Danger Zone */}
        {canWrite && (
          <section className="admin-card border-rose-500/20 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-[14px] font-semibold text-rose-700 dark:text-rose-300">
                  {t("删除此机器人")}
                </h2>
                <p className="mt-0.5 text-xs text-ink/55">
                  {t("删除后将同时撤销其专属接入密钥并清空运行状态，不会影响任何物理机台资源。")}
                </p>
              </div>
              {confirmDelete ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className={`${buttonDanger} !min-h-8 !text-xs`}
                    onClick={onDeleteBot}
                  >
                    {t("确认删除")}
                  </button>
                  <button
                    type="button"
                    className={`${button} !min-h-8 !text-xs`}
                    onClick={() => setConfirmDelete(false)}
                  >
                    {t("取消")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className={`${buttonDanger} !min-h-9`}
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={14} />
                  {t("删除机器人")}
                </button>
              )}
            </div>
          </section>
        )}
      </div>

      {/* Right Column: Lossless Adapter Switcher + Credentials + QQ Display Style */}
      <div className="grid gap-5 self-start">
        <section className="admin-card space-y-4 p-5">
          <div>
            <h2 className="text-[15px] font-semibold text-ink">{t("接入方式与凭据")}</h2>
            <p className="mt-0.5 text-xs text-ink/55">
              {t("无损切换接入方式：切换时原接入凭据会安全保留，随时可以切回。")}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            {(
              [
                { id: "qq_official", title: "QQ 官方机器人", sub: "Webhook 直连，支持富文本卡片与按钮" },
                { id: "koishi", title: "Koishi / OneBot", sub: "WebSocket 长连接，支持定时播报与多平台" },
              ] as const
            ).map((item) => {
              const active = adapter === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={!canWrite}
                  onClick={() => switchAdapter(item.id)}
                  className={`focus-ring rounded-2xl border p-3 text-left transition-all ${
                    active
                      ? "border-ink bg-ink/[0.04]"
                      : "border-ink/10 bg-panel hover:border-ink/25"
                  }`}
                >
                  <div className="text-[13.5px] font-semibold text-ink">{t(item.title)}</div>
                  <div className="mt-0.5 text-[11.5px] leading-snug text-ink/55">{t(item.sub)}</div>
                </button>
              );
            })}
          </div>

          {adapter === "qq_official" ? (
            <div className="space-y-3.5 border-t border-ink/8 pt-4">
              <Field label="Webhook URL">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={bot.qqOfficialWebhookUrl}
                    className={`${input} !min-h-9 !font-mono !text-xs`}
                  />
                  <button
                    type="button"
                    onClick={copyWebhook}
                    className={`${button} !min-h-9 shrink-0`}
                  >
                    {copiedWebhook ? <Check size={14} /> : <Copy size={14} />}
                    {copiedWebhook ? t("已复制") : t("复制")}
                  </button>
                </div>
                <p className="mt-1 text-[11px] text-ink/50">
                  {t("填写到 QQ 开放平台「开发管理 → 回调地址」")}
                </p>
              </Field>

              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="AppID">
                  <input
                    type="text"
                    disabled={!canWrite}
                    value={qq.appId}
                    placeholder="102xxxxxx"
                    onChange={(e) => updateQq({ appId: e.target.value })}
                    className={`${input} !font-mono !text-xs`}
                  />
                </Field>
                <Field label="AppSecret">
                  <input
                    type="password"
                    disabled={!canWrite}
                    value={qqSecretDraft}
                    placeholder={bot.hasQqOfficialSecret && !clearQqSecret ? "••••••••••••" : t("输入 AppSecret")}
                    onChange={(e) => {
                      onChangeQqSecret(e.target.value);
                      if (e.target.value) onToggleClearQqSecret(false);
                    }}
                    className={`${input} !font-mono !text-xs`}
                  />
                  <p className="mt-1 text-[11px] text-ink/50">
                    {bot.hasQqOfficialSecret && !clearQqSecret
                      ? t("已加密保存；留空表示保持不变")
                      : t("从 QQ 开放平台获取，服务端加密存储")}
                  </p>
                </Field>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-ink/75">
                  <input
                    type="checkbox"
                    disabled={!canWrite}
                    checked={Boolean(qq.sandbox)}
                    onChange={(e) => updateQq({ sandbox: e.target.checked })}
                  />
                  {t("沙箱环境 (sandbox.api.sgroup.qq.com)")}
                </label>
                {bot.hasQqOfficialSecret && canWrite && (
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-rose-600">
                    <input
                      type="checkbox"
                      checked={clearQqSecret}
                      onChange={(e) => onToggleClearQqSecret(e.target.checked)}
                    />
                    {t("清除已保存的 AppSecret")}
                  </label>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ink/10 bg-ink/[0.02] px-3.5 py-2.5">
                <div className="text-xs text-ink/60">
                  {bot.qqOfficialLastWebhookAt
                    ? `${t("最近回调")}：${new Date(bot.qqOfficialLastWebhookAt).toLocaleString()}`
                    : t("尚未收到过 QQ 平台回调")}
                </div>
                {canWrite && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={testingQqConnection || !qq.appId || !bot.hasQqOfficialSecret}
                      onClick={onTestQqConnection}
                      className={`${button} !min-h-8 !text-xs`}
                    >
                      <Wifi size={13} />
                      {testingQqConnection ? t("测试中…") : t("测试连接")}
                    </button>
                    <button
                      type="button"
                      disabled={syncingPanels || !qq.appId || !bot.hasQqOfficialSecret}
                      onClick={onSyncPanels}
                      className={`${primary} !min-h-8 !text-xs`}
                    >
                      <Send size={13} />
                      {syncingPanels ? t("同步中…") : t("同步 QQ 指令面板")}
                    </button>
                  </div>
                )}
              </div>
              {qqTestResult && (
                <p className="text-xs text-emerald-700 dark:text-emerald-300">{qqTestResult}</p>
              )}
              {syncResult && (
                <p className="text-xs text-emerald-700 dark:text-emerald-300">{syncResult}</p>
              )}
            </div>
          ) : (
            <div className="space-y-3.5 border-t border-ink/8 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-ink/10 bg-ink/[0.02] p-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                    <KeyRound size={15} className="text-ink/55" />
                    {t("Koishi 插件接入凭据")}
                  </div>
                  <div className="text-xs text-ink/55">
                    {bot.hasBotToken
                      ? bot.botOnline
                        ? t("凭据已签发 · 插件当前在线")
                        : bot.botLastUsedAt
                          ? `${t("凭据已签发 · 最近连接")}：${new Date(bot.botLastUsedAt).toLocaleString()}`
                          : t("凭据已签发 · 等待 Koishi 插件连接")
                      : t("尚未签发接入凭据，点击右侧按钮立即签发")}
                  </div>
                </div>
                {canWrite && (
                  <button
                    type="button"
                    disabled={rotatingToken}
                    onClick={onRotateToken}
                    className={`${button} !min-h-9`}
                  >
                    <RefreshCw size={14} className={rotatingToken ? "animate-spin" : ""} />
                    {bot.hasBotToken ? t("轮换并重签 Token") : t("签发 Token")}
                  </button>
                )}
              </div>
            </div>
          )}
        </section>

        {/* QQ Display & Quick Action Style */}
        {adapter === "qq_official" && (
          <section className="admin-card space-y-4 p-5">
            <div className="flex items-center gap-2">
              <Sparkles size={15} className="text-ink/55" />
              <h2 className="text-[15px] font-semibold text-ink">{t("QQ 展示与快捷交互风格")}</h2>
            </div>

            <div className="grid gap-2.5 text-[13px] text-ink/80">
              <label className="flex cursor-pointer items-center gap-2.5">
                <input
                  type="checkbox"
                  disabled={!canWrite}
                  checked={qq.richMessages !== false}
                  onChange={(e) => updateQq({ richMessages: e.target.checked })}
                />
                <span>{t("启用 Markdown 富文本卡片与交互按钮")}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2.5">
                <input
                  type="checkbox"
                  disabled={!canWrite}
                  checked={qq.broadcastQuickActions !== false}
                  onChange={(e) => updateQq({ broadcastQuickActions: e.target.checked })}
                />
                <span>{t("主动播报附带快捷操作按钮")}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2.5">
                <input
                  type="checkbox"
                  disabled={!canWrite}
                  checked={qq.welcomeEnabled !== false}
                  onChange={(e) => updateQq({ welcomeEnabled: e.target.checked })}
                />
                <span>{t("入群及新好友私聊时发送欢迎引导")}</span>
              </label>
            </div>

            <Field label={t("群内玩家称呼显示方式")}>
              <select
                disabled={!canWrite}
                className={input}
                value={qq.nameDisplayMode ?? "group_card"}
                onChange={(e) =>
                  updateQq({
                    nameDisplayMode: e.target.value === "nickname" ? "nickname" : "group_card",
                  })
                }
              >
                <option value="group_card">{t("优先显示群名片（无群名片时回退昵称）")}</option>
                <option value="nickname">{t("始终显示 QQ 昵称")}</option>
              </select>
            </Field>

            <div>
              <div className="text-xs font-medium text-ink/70">{t("底部快捷按钮栏")}</div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {BOT_QUICK_ACTION_CATALOG.map((item) => {
                  const picked = activeQuickActions.includes(item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={!canWrite}
                      onClick={() => toggleQuickAction(item.id)}
                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                        picked
                          ? "border-ink bg-ink text-white"
                          : "border-ink/15 bg-panel text-ink/60 hover:border-ink/35"
                      }`}
                    >
                      {picked && <Check size={11} />}
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
