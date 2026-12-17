import {
  DEFAULT_IDENTITY_NAME_SCOPE,
  DEFAULT_PLAYER_DISPLAY_NAME_RULE,
  type PlayerDisplayNameRule,
  type PlayerDisplayNameSource,
} from "@prism/core";
import { ModelSettings } from "./ModelSettings";
import { IdlePowerSettings } from "./IdlePowerSettings";
import { LocationSettings } from "./LocationSettings";
import { ShopDataTransfer } from "./ShopDataTransfer";
import { IdentityConverter } from "./IdentityConverter";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Store, Receipt, Users, MapPin, Cpu, ShieldCheck, Database, BarChart3, Sparkles } from "lucide-react";
import { useI18n } from "../../i18n";
import { BillingSettings, shopApi, type Settings as ShopSettings } from "../BillingPages";
import { BindingPrompt } from "../SessionContent";
import { Api, api, type Shop } from "../../api";
import {
  ActionForm,
  CopyValue,
  Field,
  State,
  button,
  primary,
  input,
  segment,
  staffMessage,
  useMerchant,
  useResource,
  useStaffApi,
} from "./shared";

type IdentityNameSourceOption = {
  provider: string;
  scope: string;
  label?: string;
};

type Settings = {
  store: { name: string; timeZone: string };
  operations: { coinCooldownMs: number };
  registration: { defaultPresentId: string | null };
  privacyModeEnabled?: boolean;
  playerDisplayNameRule?: PlayerDisplayNameRule;
  homeAssistantConnection: { url: string; token: string };
  ttLockConnection?: {
    baseUrl: string;
    clientId: string;
    clientSecret: string;
    appAccount: string;
    appPwd: string;
    accessToken: string;
    refreshToken: string;
    accessTokenExpiresAt?: number | null;
    callbackSecret?: string;
  };
};
const groups = [
  {
    id: "general",
    label: "基本资料",
    description: "店铺名称与封面。",
    icon: Store,
  },
  {
    id: "billing",
    label: "营业与计费",
    description: "入场计费与前台收银。",
    icon: Receipt,
  },
  {
    id: "players",
    label: "玩家与身份",
    description: "玩家进店前如何确认身份、绑定提示、新玩家礼物与平台标识转换。",
    icon: Users,
  },
  {
    id: "location",
    label: "位置校验",
    description: "店铺时区、地理围栏、蓝牙信标池，以及入场、离场与资源操作的位置校验。",
    icon: MapPin,
  },
  {
    id: "devices",
    label: "设备与连接",
    description: "投币冷却、闲置自动关机与门锁连接。",
    icon: Cpu,
  },
  {
    id: "model",
    label: "大模型",
    description: "配置店铺共用的多模态模型连接，供凭证审核等功能调用。",
    icon: Sparkles,
  },
  {
    id: "reports",
    label: "经营统计",
    description: "历史页有效在店时长的计算方式。",
    icon: BarChart3,
  },
  {
    id: "data",
    label: "数据管理",
    description: "JSON 备份、恢复与跨环境迁移。",
    icon: Database,
  },
  {
    id: "members",
    label: "成员与权限",
    description: "管理店铺成员及其操作权限。",
    icon: ShieldCheck,
  },
] as const;

export function SettingsPage({
  shop,
  onShopSaved,
  shopDetails,
  members,
  guide = false,
}: {
  shop: Shop;
  onShopSaved: () => void | Promise<void>;
  shopDetails: ReactNode;
  members: ReactNode;
  /** Link back to the setup guide once it has left the tab bar. */
  guide?: boolean;
}) {
  const { t } = useI18n();
  const { shopCode, owner, can } = useMerchant();
  const canDevices = owner || can("resources.manage");
  const canReports = owner || can("reports.manage");
  const visibleGroups = groups.filter(
    (item) =>
      owner ||
      (item.id === "devices" && canDevices) ||
      (item.id === "reports" && canReports),
  );
  const request = useStaffApi();
  const [params] = useSearchParams();
  const group =
    visibleGroups.find((item) => item.id === params.get("group")) ?? visibleGroups[0];
  const settings = useResource<{
    settings: Settings;
    identityNameSources?: IdentityNameSourceOption[];
  }>(owner ? "settings" : null);
  const deviceSettings = useResource<{
    settings: Pick<Settings, "operations" | "ttLockConnection">;
  }>(canDevices ? "device-settings" : null);
  const gifts = useResource<{
    presents: { id: string; name: string; status: string }[];
  }>(owner ? "presents" : null);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const reloadAll = () => {
      if (owner) settings.reload();
      if (canDevices) deviceSettings.reload();
    };
    window.addEventListener("prism-shop-settings", reloadAll);
    return () =>
      window.removeEventListener("prism-shop-settings", reloadAll);
  }, [owner, canDevices, settings.reload, deviceSettings.reload]);
  // Staff settings are a whole-document API; merge only this form's fields into the latest document.
  async function saveSettings(patch: Partial<Settings>) {
    const current = await request<{ settings: Settings }>("settings");
    await request("settings", "PUT", { ...current.settings, ...patch });
  }
  async function saveDeviceSettings(
    patch: Partial<Pick<Settings, "operations" | "ttLockConnection">>,
  ) {
    await request("device-settings", "PUT", patch);
  }
  function saved(id: string) {
    setNotice(id);
    if (owner) settings.reload();
    if (canDevices) deviceSettings.reload();
  }
  if (!group) return null;
  return (
    <div className="grid gap-4">
      {owner && guide && (
        <div className="flex justify-end">
          <Link
            className={button}
            to={`/merchant/${segment(shopCode)}/guide`}
          >
            {t("开店指引")}
          </Link>
        </div>
      )}
      <div className="grid gap-5 lg:grid-cols-[12.5rem_minmax(0,1fr)] lg:gap-7">
        <nav
          aria-label={t("设置分类")}
          className="flex gap-1 overflow-x-auto pb-1 lg:flex-col lg:self-start"
        >
          {visibleGroups.map((item) => {
            const next = new URLSearchParams(params);
            next.set("group", item.id);
            const active = group.id === item.id;
            return (
              <Link
                key={item.id}
                to={`?${next}`}
                aria-current={active ? "page" : undefined}
                className={`focus-ring admin-nav-item shrink-0 !py-2.5 !text-[13.5px] ${active ? "is-active" : ""}`}
              >
                <item.icon size={17} aria-hidden="true" />
                {t(item.label)}
              </Link>
            );
          })}
        </nav>
        <div className="min-w-0 space-y-4">
          <header className="pb-1">
            <h2 className="text-[16px] font-medium text-[var(--admin-text)]">{t(group.label)}</h2>
            <p className="mt-1 text-[13px] leading-relaxed text-[var(--admin-muted)]">
              {t(group.description)}
            </p>
          </header>
          {notice === group.id && (
            <p role="status" className="admin-badge is-ok">
              {t("已保存")}
            </p>
          )}
          {/* Keep drafts and one-time credentials mounted when changing groups. */}
          {owner && <div hidden={group.id !== "general"}>{shopDetails}</div>}
          {owner && (
            <BillingSettings
              shopCode={shopCode}
              embedded
              section={
                group.id === "billing" || group.id === "players"
                  ? group.id
                  : null
              }
            />
          )}
          {owner && (
            <div hidden={group.id !== "location"}>
              {group.id === "location" && <LocationSettings shop={shop} onShopSaved={onShopSaved} />}
            </div>
          )}
          {owner && (
            <div hidden={group.id !== "players"}>
            <div className="grid gap-5">
              <BindingPromptSettings shopCode={shopCode} />
              {!settings.data ? (
                <State error={settings.error} />
              ) : (
                <>
                  <PrivacyModeSettings
                    enabled={!!settings.data.settings.privacyModeEnabled}
                    onSave={async (privacyModeEnabled) => {
                      await saveSettings({ privacyModeEnabled });
                      window.dispatchEvent(new Event("prism-shop-settings"));
                      saved("players");
                    }}
                  />
                  <PlayerDisplayNameRuleSettings
                    rule={settings.data.settings.playerDisplayNameRule ?? DEFAULT_PLAYER_DISPLAY_NAME_RULE}
                    availableSources={settings.data.identityNameSources ?? []}
                    onSave={async (playerDisplayNameRule) => {
                      await saveSettings({ playerDisplayNameRule });
                      window.dispatchEvent(new Event("prism-shop-settings"));
                      saved("players");
                    }}
                  />
                  <section className="rounded-xl border border-ink/10 bg-panel p-5">
                    <h4 className="mb-4 font-semibold">{t("新玩家礼物")}</h4>
                    {!gifts.data ? (
                      <State error={gifts.error} />
                    ) : !gifts.data.presents.some((p) => p.status !== "archived") ? (
                      <p className="text-sm text-ink/60">
                        {t("新玩家第一次进店时自动领取一份礼物，比如体验余额。先创建礼物再回来选择。")}{" "}
                        <Link
                          className="underline"
                          to={`/merchant/${segment(shopCode)}/assets?tab=gifts`}
                        >
                          {t("去创建礼物")}
                        </Link>
                      </p>
                    ) : (
                      <ActionForm
                        label="保存玩家礼物"
                        done={() => saved("players")}
                        submit={(f) =>
                          saveSettings({
                            registration: {
                              defaultPresentId:
                                String(f.get("present") || "") || null,
                            },
                          })
                        }
                      >
                        <Field label="新玩家礼物">
                          <select
                            className={input}
                            name="present"
                            defaultValue={
                              settings.data.settings.registration
                                .defaultPresentId ?? ""
                            }
                            disabled={!gifts.data}
                          >
                            <option value="">{t("无")}</option>
                            {gifts.data?.presents
                              .filter((p) => p.status !== "archived")
                              .map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name}
                                </option>
                              ))}
                          </select>
                        </Field>
                      </ActionForm>
                    )}
                  </section>
                </>
              )}
              <details className="rounded-xl border border-ink/10 bg-panel p-5">
                <summary className="cursor-pointer font-semibold">
                  {t("平台身份转换")}
                </summary>
                <p className="mt-2 text-sm leading-relaxed text-ink/60">
                  {t("需要变更平台标识时使用，由店主预览后主动执行。")}
                </p>
                <div className="mt-5">
                  <IdentityConverter
                    key={shopCode}
                    shopCode={shopCode}
                    embedded
                  />
                </div>
              </details>
            </div>
          </div>
          )}
          {canDevices && (
          <div hidden={group.id !== "devices"}>
            <div data-tour="settings-devices-panel" className="grid gap-5">
              {!deviceSettings.data ? (
                <State error={deviceSettings.error} />
              ) : (
                <>
                  <section className="rounded-xl border border-ink/10 bg-panel p-5">
                    <h4 className="mb-4 font-semibold">{t("投币设置")}</h4>
                    <ActionForm
                      label="保存投币设置"
                      done={() => saved("devices")}
                      submit={(f) =>
                        saveDeviceSettings({
                          operations: {
                            coinCooldownMs: Number(f.get("cooldown")) * 1000,
                          },
                        })
                      }
                    >
                      <Field label="投币冷却" unit="秒">
                        <input
                          className={input}
                          type="number"
                          min="0"
                          step="0.1"
                          name="cooldown"
                          defaultValue={
                            deviceSettings.data.settings.operations.coinCooldownMs /
                            1000
                          }
                          required
                        />
                      </Field>
                    </ActionForm>
                  </section>
                  <IdlePowerSettings />
                  <TTLockConnection
                    shopId={shop.id}
                    shopPublicId={shop.publicId}
                    settings={deviceSettings.data.settings}
                    reload={deviceSettings.reload}
                  />
                </>
              )}
            </div>
          </div>
          )}
          {owner && (
          <div hidden={group.id !== "model"}>
            <ModelSettings key={shopCode} saved={() => saved("model")} />
          </div>
          )}
          {canReports && (
          <div hidden={group.id !== "reports"}>
            <ReportSettings key={shopCode} saved={() => saved("reports")} />
          </div>
          )}
          {owner && <div hidden={group.id !== "data"}><ShopDataTransfer key={shopCode} /></div>}
          {owner && <div hidden={group.id !== "members"}>{members}</div>}
        </div>
      </div>
    </div>
  );
}
/**
 * How long a stay counts as effective time. Every stay counts in full up to
 * this cap; what runs past it is treated as a forgotten checkout.
 */
function ReportSettings({ saved }: { saved: () => void }) {
  const { t } = useI18n();
  const request = useStaffApi();
  const current = useResource<{ settings: { stayCapHours: number } }>("reports/settings");
  if (!current.data) return <State error={current.error} />;
  return (
    <section className="rounded-xl border border-ink/10 bg-panel p-5">
      <h4 className="mb-1 font-semibold">{t("有效在店时长")}</h4>
      <p className="mb-4 text-sm leading-relaxed text-ink/60">
        {t("每次计时从入场起整段计入有效时长，超过下面上限的部分视为忘记结账的挂机时间。历史页以中位数为主要指标，个别忘记结账的单子影响很小。")}
      </p>
      <ActionForm
        label="保存统计设置"
        done={() => {
          current.reload();
          saved();
        }}
        submit={(f) =>
          request("reports/settings", "PUT", {
            stayCapHours: Number(f.get("stayCapHours")),
          })
        }
      >
        <Field label="单次有效在店时长上限" unit="小时">
          <input
            className={input}
            type="number"
            min="1"
            max="72"
            step="1"
            name="stayCapHours"
            defaultValue={current.data.settings.stayCapHours}
            required
          />
        </Field>
      </ActionForm>
    </section>
  );
}

/** What a player who must bind an identity is told to send, and where. */
function PrivacyModeSettings({
  enabled,
  onSave,
}: {
  enabled: boolean;
  onSave: (enabled: boolean) => Promise<void>;
}) {
  const { t } = useI18n();
  const [checked, setChecked] = useState(enabled);
  useEffect(() => setChecked(enabled), [enabled]);
  return (
    <section className="rounded-xl border border-ink/10 bg-panel p-5">
      <h4 className="mb-4 font-semibold">{t("隐私模式")}</h4>
      <ActionForm
        label="保存隐私设置"
        done={() => {}}
        submit={() => onSave(checked)}
      >
        <label className="flex cursor-pointer items-start justify-between gap-4 text-sm">
          <span className="grid gap-1">
            <span className="font-medium">{t("允许玩家开启隐私模式")}</span>
            <span className="text-xs leading-relaxed text-ink/55">
              {t("开启后，玩家可在个人「选项」中开启隐私模式，机器人在未开启「忽略玩家隐私模式」的群播报和查人列表中将隐藏其昵称。关闭时，所有玩家的隐私模式均不生效。")}
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="admin-switch mt-0.5"
            checked={checked}
            onChange={(event) => setChecked(event.target.checked)}
          />
        </label>
      </ActionForm>
    </section>
  );
}

function formatProviderLabel(
  provider: string,
  t: ReturnType<typeof useI18n>["t"],
): string {
  if (provider === "*") return t("任意平台");
  if (provider === "qqbot") return t("QQ 官方机器人");
  if (provider === "cashier") return t("前台档案");
  return provider;
}

function describeSourceOption(
  source: { provider: string; scope: string; label?: string },
  t: ReturnType<typeof useI18n>["t"],
): { title: string; meta: string } {
  const providerTitle = formatProviderLabel(source.provider, t);
  if (source.scope === DEFAULT_IDENTITY_NAME_SCOPE) {
    return {
      title: `${providerTitle} · ${t("全局昵称")}`,
      meta: `${source.provider} / default`,
    };
  }
  if (source.scope === "*") {
    return {
      title: `${providerTitle} · ${t("任意可用名称")}`,
      meta: `${source.provider} / *`,
    };
  }
  if (source.label) {
    return {
      title: `${providerTitle} · ${source.label}`,
      meta: `${source.provider} / ${source.scope}`,
    };
  }
  return {
    title: `${providerTitle} · ${source.scope}`,
    meta: `${source.provider} / ${source.scope}`,
  };
}

function PlayerDisplayNameRuleSettings({
  rule,
  availableSources,
  onSave,
}: {
  rule: PlayerDisplayNameRule;
  availableSources: IdentityNameSourceOption[];
  onSave: (rule: PlayerDisplayNameRule) => Promise<void>;
}) {
  const { t } = useI18n();
  const [sources, setSources] = useState<PlayerDisplayNameSource[]>(rule.sources);
  const [showCustom, setShowCustom] = useState(false);
  const [customProvider, setCustomProvider] = useState("qqbot");
  const [customScope, setCustomScope] = useState("");

  useEffect(() => {
    setSources(rule.sources);
  }, [rule]);

  const labelByKey = new Map(
    availableSources.map((item) => [`${item.provider}\u0000${item.scope}`, item.label]),
  );
  const selectedKeys = new Set(sources.map((s) => `${s.provider}\u0000${s.scope}`));
  const remainingOptions = availableSources.filter(
    (item) => !selectedKeys.has(`${item.provider}\u0000${item.scope}`),
  );

  const addSource = (provider: string, scope: string) => {
    const cleanProvider = provider.trim().toLowerCase();
    const cleanScope = scope.trim();
    if (!cleanProvider || !cleanScope) return;
    if (selectedKeys.has(`${cleanProvider}\u0000${cleanScope}`)) return;
    setSources((prev) => [...prev, { provider: cleanProvider, scope: cleanScope }]);
  };

  const moveSource = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= sources.length) return;
    setSources((prev) => {
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved!);
      return next;
    });
  };

  const removeSource = (index: number) => {
    setSources((prev) => prev.filter((_, i) => i !== index));
  };

  return (
    <section className="rounded-xl border border-ink/10 bg-panel p-5">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h4 className="font-semibold">{t("后台玩家默认名称规则")}</h4>
          <p className="mt-1 text-xs text-ink/55">
            {t("按从上到下的优先级动态引用身份名称，全部未命中时显示 PRiSM ID。")}
          </p>
        </div>
      </div>
      <ActionForm
        label="保存默认名称规则"
        done={() => {}}
        submit={() => onSave({ sources })}
      >
        <div className="grid gap-3">
          <ol className="divide-y divide-ink/8 overflow-hidden rounded-lg border border-ink/10 bg-ink/[0.015]">
            {sources.map((source, index) => {
              const key = `${source.provider}\u0000${source.scope}`;
              const info = describeSourceOption(
                { ...source, label: labelByKey.get(key) },
                t,
              );
              return (
                <li
                  key={key}
                  className="flex items-center gap-3 px-3 py-2.5 text-sm"
                >
                  <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-ink/8 font-mono text-[11px] font-medium text-ink/65">
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-ink">{info.title}</div>
                    <div className="truncate font-mono text-[11px] text-ink/45">
                      {info.meta}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      title={t("上移")}
                      className="rounded-md px-2 py-1 text-xs text-ink/60 hover:bg-ink/8 hover:text-ink disabled:opacity-25"
                      disabled={index === 0}
                      onClick={() => moveSource(index, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      title={t("下移")}
                      className="rounded-md px-2 py-1 text-xs text-ink/60 hover:bg-ink/8 hover:text-ink disabled:opacity-25"
                      disabled={index === sources.length - 1}
                      onClick={() => moveSource(index, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      title={t("移除")}
                      className="rounded-md px-2 py-1 text-xs text-ink/45 hover:bg-coral/10 hover:text-coral"
                      onClick={() => removeSource(index)}
                    >
                      ×
                    </button>
                  </div>
                </li>
              );
            })}
            <li className="flex items-center gap-3 bg-ink/[0.025] px-3 py-2 text-xs text-ink/50">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full border border-dashed border-ink/25 font-mono text-[10px]">
                ∞
              </span>
              <span className="font-medium text-ink/65">PRiSM ID</span>
              <span className="text-ink/45">{t("固定最终兜底")}</span>
            </li>
          </ol>

          <div className="flex flex-wrap items-center gap-2">
            {remainingOptions.length > 0 && (
              <div className="min-w-[14rem] flex-1">
                <select
                  className={input}
                  value=""
                  onChange={(e) => {
                    const [provider, scope] = e.target.value.split("\u0000");
                    if (provider && scope) addSource(provider, scope);
                  }}
                >
                  <option value="">{t("+ 添加来源…")}</option>
                  {remainingOptions.map((item) => {
                    const key = `${item.provider}\u0000${item.scope}`;
                    const info = describeSourceOption(item, t);
                    return (
                      <option key={key} value={key}>
                        {info.title} ({info.meta})
                      </option>
                    );
                  })}
                </select>
              </div>
            )}
            <button
              type="button"
              className="rounded-lg px-2.5 py-2 text-xs text-ink/55 hover:bg-ink/5 hover:text-ink"
              onClick={() => setShowCustom((prev) => !prev)}
            >
              {showCustom ? t("收起自定义") : t("手动填写…")}
            </button>
          </div>

          {showCustom && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-ink/15 bg-ink/[0.015] p-2.5">
              <div className="w-36 shrink-0">
                <input
                  className={`${input} font-mono text-xs`}
                  placeholder="qqbot / onebot / *"
                  value={customProvider}
                  onChange={(e) => setCustomProvider(e.target.value)}
                />
              </div>
              <div className="min-w-[12rem] flex-1">
                <input
                  className={`${input} font-mono text-xs`}
                  placeholder={t("作用域（如 group:<群号> / default / *）")}
                  value={customScope}
                  onChange={(e) => setCustomScope(e.target.value)}
                />
              </div>
              <button
                type="button"
                className={button}
                disabled={!customProvider.trim() || !customScope.trim()}
                onClick={() => {
                  addSource(customProvider, customScope);
                  setCustomScope("");
                }}
              >
                {t("添加")}
              </button>
            </div>
          )}
        </div>
      </ActionForm>
    </section>
  );
}

/** What a player who must bind an identity is told to send, and where. */
function BindingPromptSettings({ shopCode }: { shopCode: string }) {
  const { t } = useI18n();
  const [settings, setSettings] = useState<ShopSettings | null>(null);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    api<ShopSettings>(shopApi(shopCode, "settings"))
      .then((value) => {
        setSettings(value);
        setPrompt(value.botContact ?? "");
      })
      .catch((caught) => setError(caught instanceof Error ? caught.message : t("操作失败")));
  }, [shopCode, t]);
  if (!settings) return error ? <p role="alert" className="text-sm text-coral">{error}</p> : <State />;
  const missingCode = !!prompt.trim() && !prompt.includes("{code}") && prompt.trim() !== settings.botContact;
  async function save(event: FormEvent) {
    event.preventDefault();
    if (missingCode) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const current = await api<ShopSettings>(shopApi(shopCode, "settings"));
      const result = await api<ShopSettings>(shopApi(shopCode, "settings"), {
        method: "PUT",
        body: JSON.stringify({ ...current, locationEnabled: undefined, botContact: prompt.trim() }),
      });
      setSettings({ ...current, ...result, botContact: prompt.trim() });
      setSaved(true);
      window.dispatchEvent(new Event("prism-shop-settings"));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t("保存失败"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form data-tour="settings-binding-prompt" onSubmit={save} className="grid gap-5 rounded-xl border border-ink/10 bg-panel p-5">
      <h4 className="font-semibold">{t("绑定提示")}</h4>
      <div className="grid gap-3 lg:grid-cols-2">
        <label className="grid content-start gap-2 text-sm font-medium">
          {t("提示内容")}
          <textarea
            className={`${input} min-h-32 font-mono`}
            value={prompt}
            maxLength={500}
            placeholder={t("加入 QQ 群 123456789\n在群里发送：\n/绑定 {code}")}
            onChange={(event) => { setPrompt(event.target.value); setSaved(false); }}
          />
          <span className="text-xs font-normal leading-relaxed text-ink/55">
            {t("玩家需要绑定身份时看到这段说明。写清楚去哪里、发什么；含 {code} 的那一行会显示成可复制的命令。留空则显示「向店铺 Bot 发送 bind 绑定码」。")}
          </span>
          {missingCode && <span className="text-xs font-normal text-coral">{t("需要有一行包含 {code}，玩家才看得到绑定码。")}</span>}
        </label>
        <div className="grid content-start gap-2 text-sm">
          <span className="font-medium">{t("玩家看到的样子")}</span>
          <div className="binding-code text-ink">
            <BindingPrompt template={prompt} code="AB23CD45" />
          </div>
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-coral">{error}</p>}
      <div className="flex items-center gap-3">
        <button className={primary} disabled={busy || missingCode}>{t(busy ? "处理中…" : "保存绑定提示")}</button>
        {saved && <span role="status" className="text-sm text-mint">{t("已保存")}</span>}
      </div>
    </form>
  );
}

const TTLOCK_PRESETS = [
  { id: "cn", url: "https://cnapi.ttlock.com", label: "中国区（cnapi.ttlock.com）" },
  { id: "global", url: "https://api.ttlock.com", label: "国际区 / 科学锁（api.ttlock.com）" },
] as const;

function randomSecretHex(bytesLength = 16): string {
  const bytes = new Uint8Array(bytesLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function TTLockConnection({
  shopId,
  shopPublicId,
  settings,
  reload,
}: {
  shopId: string;
  shopPublicId: string;
  settings: Pick<Settings, "ttLockConnection">;
  reload: () => void;
}) {
  const { t } = useI18n();
  const request = useStaffApi();
  const connection = settings.ttLockConnection;
  const [baseUrl, setBaseUrl] = useState(connection?.baseUrl || "https://cnapi.ttlock.com");
  const [clientId, setClientId] = useState(connection?.clientId ?? "");
  const [clientSecret, setClientSecret] = useState(connection?.clientSecret ?? "");
  const [appAccount, setAppAccount] = useState(connection?.appAccount ?? "");
  const [appPwd, setAppPwd] = useState(connection?.appPwd ?? "");
  const [accessToken, setAccessToken] = useState(connection?.accessToken ?? "");
  const [refreshToken, setRefreshToken] = useState(connection?.refreshToken ?? "");
  const [callbackSecret, setCallbackSecret] = useState(connection?.callbackSecret ?? "");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ count: number; names: string[] } | null>(null);

  useEffect(() => {
    setBaseUrl(connection?.baseUrl || "https://cnapi.ttlock.com");
    setClientId(connection?.clientId ?? "");
    setClientSecret(connection?.clientSecret ?? "");
    setAppAccount(connection?.appAccount ?? "");
    setAppPwd(connection?.appPwd ?? "");
    setAccessToken(connection?.accessToken ?? "");
    setRefreshToken(connection?.refreshToken ?? "");
    setCallbackSecret(connection?.callbackSecret ?? "");
  }, [
    connection?.baseUrl,
    connection?.clientId,
    connection?.clientSecret,
    connection?.appAccount,
    connection?.appPwd,
    connection?.accessToken,
    connection?.refreshToken,
    connection?.callbackSecret,
  ]);

  const connected = !!(
    connection?.clientId &&
    (connection.accessToken ||
      connection.refreshToken ||
      (connection.clientSecret && connection.appAccount && connection.appPwd))
  );
  const normalizedBase = baseUrl.trim().replace(/\/+$/, "");
  const presetValue = TTLOCK_PRESETS.find((p) => p.url === normalizedBase)?.id ?? "custom";
  const callbackOrigin = typeof window !== "undefined" ? window.location.origin : "";
  const trimmedSecret = callbackSecret.trim();
  const callbackUrl = `${callbackOrigin}/api/v1/integrations/ttlock/callback/${encodeURIComponent(shopPublicId)}${trimmedSecret ? `?secret=${encodeURIComponent(trimmedSecret)}` : ""}`;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || testing) return;
    setBusy(true);
    setSaved(false);
    setError("");
    try {
      const current = await request<{ settings: Pick<Settings, "operations" | "ttLockConnection"> }>("device-settings");
      await request("device-settings", "PUT", {
        ttLockConnection: {
          ...current.settings.ttLockConnection,
          baseUrl: normalizedBase || "https://cnapi.ttlock.com",
          clientId: clientId.trim(),
          clientSecret: clientSecret.trim(),
          appAccount: appAccount.trim(),
          appPwd: appPwd.trim(),
          accessToken: accessToken.trim(),
          refreshToken: refreshToken.trim(),
          accessTokenExpiresAt:
            accessToken.trim() !== (connection?.accessToken ?? "")
              ? null
              : current.settings.ttLockConnection?.accessTokenExpiresAt ?? null,
          callbackSecret: trimmedSecret,
        },
      });
      setSaved(true);
      reload();
    } catch (caught) {
      setError(caught instanceof Error ? staffMessage(caught) : t("保存失败"));
    } finally {
      setBusy(false);
    }
  }

  async function testConnection() {
    if (busy || testing) return;
    setTesting(true);
    setError("");
    setTestResult(null);
    try {
      const res = await Api.ttlockTest(shopId, {
        baseUrl: normalizedBase || "https://cnapi.ttlock.com",
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim(),
        appAccount: appAccount.trim(),
        appPwd: appPwd.trim(),
        accessToken: accessToken.trim(),
        refreshToken: refreshToken.trim(),
      });
      setTestResult({
        count: res.lockCount,
        names: res.locks.slice(0, 5).map((lock) => lock.lockAlias || lock.lockName || `#${lock.lockId}`),
      });
    } catch (caught) {
      setError(caught instanceof Error ? staffMessage(caught) : t("TTLock 连接测试失败"));
    } finally {
      setTesting(false);
    }
  }

  return (
    <details data-tour="settings-ttlock" className="rounded-xl border border-ink/10 bg-panel p-5">
      <summary className="cursor-pointer font-semibold">
        {t("TTLock 门锁账号")}
        <span className={`ml-3 text-xs font-normal ${connected ? "text-mint" : "text-ink/50"}`}>
          {t(connected ? "已连接" : "未连接")}
        </span>
      </summary>
      <p className="mt-3 text-sm leading-relaxed text-ink/60">
        {t("设备的「门锁」能力使用这个账号生成临时密码、远程开关锁、同步网关与常开配置。Client ID 和 Client Secret 来自 TTLock 开放平台应用。")}
      </p>
      <p className="mt-1.5 text-xs leading-relaxed text-ink/50">
        {t("远程开锁、闭锁、常开配置及实时电量读取需要门锁已绑定在线 TTLock 网关。")}
      </p>
      <form onSubmit={save} className="mt-5 grid gap-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="API 区域预设">
            <select
              className={input}
              value={presetValue}
              onChange={(e) => {
                const chosen = TTLOCK_PRESETS.find((p) => p.id === e.target.value);
                if (chosen) setBaseUrl(chosen.url);
                setSaved(false);
                setTestResult(null);
              }}
            >
              {TTLOCK_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {t(preset.label)}
                </option>
              ))}
              <option value="custom">{t("自定义地址")}</option>
            </select>
          </Field>
          <Field label="服务地址">
            <input
              className={input}
              type="url"
              autoComplete="off"
              value={baseUrl}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                setSaved(false);
                setTestResult(null);
              }}
            />
          </Field>
          <Field label="Client ID">
            <input
              className={input}
              type="text"
              autoComplete="off"
              value={clientId}
              onChange={(e) => {
                setClientId(e.target.value);
                setSaved(false);
                setTestResult(null);
              }}
            />
          </Field>
          <Field label="Client Secret">
            <input
              className={input}
              type="password"
              autoComplete="off"
              value={clientSecret}
              onChange={(e) => {
                setClientSecret(e.target.value);
                setSaved(false);
                setTestResult(null);
              }}
            />
          </Field>
          <Field label="TTLock 账号">
            <input
              className={input}
              type="text"
              autoComplete="off"
              value={appAccount}
              onChange={(e) => {
                setAppAccount(e.target.value);
                setSaved(false);
                setTestResult(null);
              }}
            />
          </Field>
          <div className="grid gap-1.5">
            <Field label="账号密码">
              <input
                className={input}
                type="password"
                autoComplete="off"
                value={appPwd}
                onChange={(e) => {
                  setAppPwd(e.target.value);
                  setSaved(false);
                  setTestResult(null);
                }}
              />
            </Field>
            <p className="text-xs text-ink/50">
              {t("可直接填写通通锁明文密码（自动计算 MD5），或填写 32 位小写 MD5。")}
            </p>
          </div>
          <Field label="Access Token">
            <input
              className={input}
              type="password"
              autoComplete="off"
              value={accessToken}
              onChange={(e) => {
                setAccessToken(e.target.value);
                setSaved(false);
                setTestResult(null);
              }}
            />
          </Field>
          <Field label="Refresh Token">
            <input
              className={input}
              type="password"
              autoComplete="off"
              value={refreshToken}
              onChange={(e) => {
                setRefreshToken(e.target.value);
                setSaved(false);
                setTestResult(null);
              }}
            />
          </Field>
        </div>

        <div className="grid gap-3 rounded-xl border border-ink/10 bg-ink/[0.02] p-4">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1">
              <Field label="回调签名密钥（Webhook Secret）">
                <input
                  className={`${input} font-mono text-xs`}
                  type="text"
                  autoComplete="off"
                  placeholder={t("留空则不启用回调推送校验")}
                  value={callbackSecret}
                  onChange={(e) => {
                    setCallbackSecret(e.target.value);
                    setSaved(false);
                  }}
                />
              </Field>
            </div>
            <button
              type="button"
              className={button}
              onClick={() => {
                setCallbackSecret(randomSecretHex());
                setSaved(false);
              }}
            >
              {t("生成密钥")}
            </button>
          </div>
          <CopyValue label="回调推送地址（Webhook）" value={callbackUrl} />
          <p className="text-xs text-ink/50">
            {t("在 TTLock 开放平台配置上述回调 URL（或通过 x-ttlock-secret 请求头传入密钥），可自动接收开锁记录与低电量告警。")}
          </p>
        </div>

        {error && (
          <p role="alert" className="text-sm text-coral">
            {error}
          </p>
        )}
        {testResult && (
          <p role="status" className="text-sm text-mint">
            {t("连接成功，共发现 {count} 把门锁", { count: testResult.count })}
            {testResult.names.length > 0 ? `（${testResult.names.join("、")}${testResult.count > testResult.names.length ? "…" : ""}）` : ""}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" className={primary} disabled={busy || testing}>
            {t(busy ? "保存中…" : "保存")}
          </button>
          <button
            type="button"
            className={button}
            disabled={busy || testing}
            onClick={() => void testConnection()}
          >
            {t(testing ? "测试中…" : "测试连接")}
          </button>
          {saved && (
            <span role="status" className="text-sm text-mint">
              {t("已保存")}
            </span>
          )}
        </div>
      </form>
    </details>
  );
}
