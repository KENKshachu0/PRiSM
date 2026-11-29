import { ModelSettings } from "./ModelSettings";
import { IdlePowerSettings } from "./IdlePowerSettings";
import { LocationSettings } from "./LocationSettings";
import { ShopDataTransfer } from "./ShopDataTransfer";
import { IdentityConverter } from "./IdentityConverter";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Store, Receipt, Users, MapPin, Cpu, ShieldCheck, Database, BarChart3 } from "lucide-react";
import { useI18n } from "../../i18n";
import { BillingSettings, shopApi, type Settings as ShopSettings } from "../BillingPages";
import { BindingPrompt } from "../SessionContent";
import { api, type Shop } from "../../api";
import {
  ActionForm,
  Field,
  State,
  primary,
  input,
  segment,
  useMerchant,
  useResource,
  useStaffApi,
} from "./shared";

type Settings = {
  store: { name: string; timeZone: string };
  operations: { coinCooldownMs: number };
  registration: { defaultPresentId: string | null };
  privacyModeEnabled?: boolean;
  homeAssistantConnection: { url: string; token: string };
  homeAssistantDevices: { id: string; name: string; alias?: string[] }[];
  ttLockConnection?: {
    baseUrl: string;
    clientId: string;
    clientSecret: string;
    appAccount: string;
    appPwd: string;
    accessToken: string;
    refreshToken: string;
    accessTokenExpiresAt?: number | null;
  };
  ttLockDevices?: {
    id: string;
    name: string;
    aliases: string[];
    lockId: number;
  }[];
  hinataIoDevices: {
    id: string;
    name: string;
    url: string;
    password: string;
    salt: string;
    coinKey: number;
    cardType: string;
    aliases: string[];
  }[];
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
    description: "地理围栏、蓝牙信标池，以及入场、离场与资源操作的位置校验。",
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
    icon: Cpu,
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
  const { shopCode, owner } = useMerchant();
  const request = useStaffApi();
  const [params] = useSearchParams();
  const group =
    groups.find((item) => item.id === params.get("group")) ?? groups[0];
  const settings = useResource<{ settings: Settings }>(
    owner ? "settings" : null,
  );
  const gifts = useResource<{
    presents: { id: string; name: string; status: string }[];
  }>(owner ? "presents" : null);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    window.addEventListener("prism-shop-settings", settings.reload);
    return () =>
      window.removeEventListener("prism-shop-settings", settings.reload);
  }, [settings.reload]);
  // Staff settings are a whole-document API; merge only this form's fields into the latest document.
  async function saveSettings(patch: Partial<Settings>) {
    const current = await request<{ settings: Settings }>("settings");
    await request("settings", "PUT", { ...current.settings, ...patch });
  }
  function saved(id: string) {
    setNotice(id);
    settings.reload();
  }
  if (!owner) return null;
  return (
    <div className="grid gap-5">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <h2 className="text-xl font-semibold">{t("店铺设置")}</h2>
        {guide && (
          <Link
            className="text-sm text-ink/60 underline hover:text-ink"
            to={`/merchant/${segment(shopCode)}/guide`}
          >
            {t("开店指引")}
          </Link>
        )}
      </header>
      <div className="grid gap-5 lg:grid-cols-[11rem_minmax(0,1fr)] lg:gap-8">
        <nav
          aria-label={t("设置分类")}
          className="flex gap-1 overflow-x-auto pb-1 lg:flex-col lg:self-start"
        >
          {groups.map((item) => {
            const next = new URLSearchParams(params);
            next.set("group", item.id);
            return (
              <Link
                key={item.id}
                to={`?${next}`}
                aria-current={group.id === item.id ? "page" : undefined}
                className={`focus-ring flex shrink-0 items-center gap-2 rounded-lg px-3 py-3 text-sm ${group.id === item.id ? "bg-mint/10 font-semibold text-ink" : "text-ink/60 hover:bg-ink/5 hover:text-ink"}`}
              >
                <item.icon size={18} aria-hidden="true" />
                {t(item.label)}
              </Link>
            );
          })}
        </nav>
        <div className="min-w-0 space-y-5">
          <header>
            <h3 className="text-lg font-semibold">{t(group.label)}</h3>
            <p className="mt-1 text-sm leading-relaxed text-ink/60">
              {t(group.description)}
            </p>
          </header>
          {notice === group.id && (
            <p role="status" className="text-sm text-mint">
              {t("已保存")}
            </p>
          )}
          {/* Keep drafts and one-time credentials mounted when changing groups. */}
          <div hidden={group.id !== "general"}>{shopDetails}</div>
          <BillingSettings
            shopCode={shopCode}
            embedded
            section={
              group.id === "billing" || group.id === "players"
                ? group.id
                : null
            }
          />
          <div hidden={group.id !== "location"}>
            {group.id === "location" && <LocationSettings shop={shop} onShopSaved={onShopSaved} />}
          </div>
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
          <div hidden={group.id !== "devices"}>
            <div data-tour="settings-devices-panel" className="grid gap-5">
              {!settings.data ? (
                <State error={settings.error} />
              ) : (
                <>
                  <section className="rounded-xl border border-ink/10 bg-panel p-5">
                    <h4 className="mb-4 font-semibold">{t("投币设置")}</h4>
                    <ActionForm
                      label="保存投币设置"
                      done={() => saved("devices")}
                      submit={(f) =>
                        saveSettings({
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
                            settings.data.settings.operations.coinCooldownMs /
                            1000
                          }
                          required
                        />
                      </Field>
                    </ActionForm>
                  </section>
                  <IdlePowerSettings />
                  <TTLockConnection
                    settings={settings.data.settings}
                    reload={settings.reload}
                  />
                </>
              )}
            </div>
          </div>
          <div hidden={group.id !== "model"}>
            <ModelSettings key={shopCode} saved={() => saved("model")} />
          </div>
          <div hidden={group.id !== "reports"}>
            <ReportSettings key={shopCode} saved={() => saved("reports")} />
          </div>
          <div hidden={group.id !== "data"}><ShopDataTransfer key={shopCode} /></div>
          <div hidden={group.id !== "members"}>{members}</div>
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
        <label className="flex items-start gap-3 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-[var(--color-mint)]"
            checked={checked}
            onChange={(event) => setChecked(event.target.checked)}
          />
          <span className="grid gap-1">
            <span className="font-medium">{t("允许玩家开启隐私模式")}</span>
            <span className="text-xs leading-relaxed text-ink/55">
              {t("开启后，玩家可在个人「选项」中开启隐私模式，机器人在未开启「忽略玩家隐私模式」的群播报和查人列表中将隐藏其昵称。关闭时，所有玩家的隐私模式均不生效。")}
            </span>
          </span>
        </label>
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

function TTLockConnection({
  settings,
  reload,
}: {
  settings: Settings;
  reload: () => void;
}) {
  const { t } = useI18n();
  const request = useStaffApi();
  const [saved, setSaved] = useState(false);
  const connection = settings.ttLockConnection;
  const connected = !!(
    connection?.clientId &&
    connection.clientSecret &&
    (connection.accessToken || connection.appAccount)
  );
  return (
    <details data-tour="settings-ttlock" className="rounded-xl border border-ink/10 bg-panel p-5">
      <summary className="cursor-pointer font-semibold">
        {t("TTLock 门锁账号")}
        <span className={`ml-3 text-xs font-normal ${connected ? "text-mint" : "text-ink/50"}`}>
          {t(connected ? "已连接" : "未连接")}
        </span>
      </summary>
      <p className="mt-3 text-sm leading-relaxed text-ink/60">
        {t("设备的「开门密码」能力用这个账号生成临时密码。Client ID 和 Client Secret 来自 TTLock 开放平台上创建的应用。")}
      </p>
      <div className="mt-5">
        <ActionForm
          done={() => {
            setSaved(true);
            reload();
          }}
          submit={async (f) => {
            const current = await request<{ settings: Settings }>("settings");
            return request("settings", "PUT", {
              ...current.settings,
              ttLockConnection: {
                ...current.settings.ttLockConnection,
                baseUrl: f.get("baseUrl"),
                clientId: f.get("clientId"),
                clientSecret: f.get("clientSecret"),
                appAccount: f.get("appAccount"),
                appPwd: f.get("appPwd"),
                accessToken: f.get("accessToken"),
                refreshToken: f.get("refreshToken"),
                accessTokenExpiresAt:
                  current.settings.ttLockConnection?.accessTokenExpiresAt ??
                  null,
              },
            });
          }}
        >
          {(
            [
              ["baseUrl", "服务地址"],
              ["clientId", "Client ID"],
              ["clientSecret", "Client Secret"],
              ["appAccount", "TTLock 账号"],
              ["appPwd", "账号密码（MD5）"],
              ["accessToken", "Access Token"],
              ["refreshToken", "Refresh Token"],
            ] as const
          ).map(([key, label]) => (
            <Field label={label} key={key}>
              <input
                className={input}
                name={key}
                type={
                  [
                    "clientSecret",
                    "appPwd",
                    "accessToken",
                    "refreshToken",
                  ].includes(key)
                    ? "password"
                    : key === "baseUrl"
                      ? "url"
                      : "text"
                }
                autoComplete="off"
                defaultValue={
                  connection?.[key] ??
                  (key === "baseUrl" ? "https://api.ttlock.com" : "")
                }
              />
            </Field>
          ))}
          {saved && (
            <p role="status" className="text-sm text-mint">
              {t("已保存")}
            </p>
          )}
        </ActionForm>
      </div>
    </details>
  );
}
