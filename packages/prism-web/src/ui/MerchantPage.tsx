import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  Link,
  NavLink,
  Navigate,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import {
  BarChart3,
  Compass,
  Cpu,
  Gamepad2,
  IdCard,
  LayoutDashboard,
  Menu,
  Plus,
  Receipt,
  Settings,
  Shield,
  Store,
  Ticket,
  UserRound,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { Api, api, type Shop } from "../api";
import { useI18n } from "../i18n";
import { useAuth } from "./AuthContext";
import { PlayerAccountMenu } from "./PlayerAccountMenu";
import { RequireLogin } from "./RequireLogin";
import { shopApi } from "./BillingPages";
import {
  MerchantContext,
  State,
  Modal,
  CopyValue,
  button,
  primary,
} from "./merchant/shared";
import { DashboardPage } from "./merchant/Dashboard";
import { PlayerWorkspace } from "./merchant/PlayerWorkspace";
import { PricingPage } from "./merchant/PricingWorkbench";
import { AssetsPage } from "./merchant/Assets";
import { ReportsPage } from "./merchant/Reports";
import { SettingsPage } from "./merchant/Settings";
import { BillingSetupFields, defaultBillingSetup } from "./merchant/BillingSetup";
import { ResourcesPage } from "./merchant/Resources";
import { ShopForm, MembersPanel } from "./merchant/ShopDetails";
import { SetupContext, ShopGuide, useSetupStatus } from "./merchant/ShopGuide";
import { SetupTourProvider } from "./merchant/SetupTour";
import type { ShopPermission, StaffMeView } from "@prism/core";

export function MerchantPage() {
  return (
    <RequireLogin>
      <MerchantContent />
    </RequireLogin>
  );
}
function MerchantContent() {
  const { shopCode, section } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { t } = useI18n();
  const [shops, setShops] = useState<Shop[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(
    () => Api.shops().then((r) => setShops(r.shops)),
    [],
  );
  useEffect(() => {
    const refresh = () => { void load().catch((e) => setError(e.message)); };
    refresh();
    window.addEventListener("prism-shop-settings", refresh);
    return () => window.removeEventListener("prism-shop-settings", refresh);
  }, [load]);
  if (!shops) {
    return (
      <MerchantShellLayout>
        <State error={error} />
      </MerchantShellLayout>
    );
  }
  const shop = shops.find((s) => s.publicId === shopCode);
  if (!shopCode && shops.length && !creating)
    return (
      <Navigate
        replace
        to={`/merchant/${shops.find((s) => s.publicId === params.get("shop"))?.publicId ?? shops[0]!.publicId}`}
      />
    );
  return (
    <section className="merchant-workspace w-full min-w-0">
      {shop ? (
        <Workspace
          key={shop.id}
          shop={shop}
          shops={shops}
          section={section}
          create={() => setCreating(true)}
          reload={load}
        />
      ) : (
        <MerchantShellLayout create={() => setCreating(true)}>
          <div className="mx-auto grid max-w-lg gap-5 py-16 text-center">
            <Store className="mx-auto text-mint" size={36} />
            <h1 className="text-2xl font-semibold">{t("创建你的店铺")}</h1>
            <p className="text-sm text-ink/60">
              {t("创建后，开店指引会带你一步步把资源和计费接入店里。")}
            </p>
            <button className={primary} onClick={() => setCreating(true)}>
              <Plus size={18} />
              {t("新建店铺")}
            </button>
          </div>
        </MerchantShellLayout>
      )}
      {creating && (
        <Modal title="新建店铺" close={() => setCreating(false)} wide>
          <ShopWizard
            done={async (newShop) => {
              await load();
              setCreating(false);
              navigate(`/merchant/${newShop.publicId}/guide`);
            }}
          />
        </Modal>
      )}
    </section>
  );
}

type MerchantTab = {
  key: string;
  label: string;
  icon: LucideIcon;
};

function MerchantShellLayout({
  shop,
  shops = [],
  section,
  tabs = [],
  create,
  children,
}: {
  shop?: Shop;
  shops?: Shop[];
  section?: string;
  tabs?: MerchantTab[];
  create?: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  useEffect(() => {
    setMobileNavOpen(false);
  }, [shop?.publicId, section]);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileNavOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [mobileNavOpen]);

  const shopSwitcher = shop && (
    <div className="flex min-w-0 items-center gap-1.5">
      <select
        aria-label={t("切换店铺")}
        className="focus-ring min-w-0 flex-1 truncate rounded-lg border border-ink/15 bg-canvas/70 px-2.5 py-1.5 text-sm font-semibold text-ink"
        value={shop.publicId}
        onChange={(e) => navigate(`/merchant/${e.target.value}`)}
      >
        {shops.map((s) => (
          <option value={s.publicId} key={s.id}>
            {s.name}
          </option>
        ))}
      </select>
      {create && (
        <button
          type="button"
          className="focus-ring grid size-8 shrink-0 place-items-center rounded-lg border border-ink/15 text-ink/65 transition-colors hover:bg-ink/5 hover:text-ink"
          aria-label={t("新建店铺")}
          title={t("新建店铺")}
          onClick={create}
        >
          <Plus size={15} />
        </button>
      )}
    </div>
  );

  const merchantNav = shop && tabs.length > 0 ? (
    <nav
      aria-label={t("店家导航")}
      className="flex-1 space-y-1 overflow-y-auto px-3 py-3"
    >
      {tabs.map(({ key, label, icon: Icon }) => (
        <NavLink
          key={key}
          to={`/merchant/${shop.publicId}/${key}`}
          aria-current={section === key ? "page" : undefined}
          onClick={() => setMobileNavOpen(false)}
          className={`focus-ring flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm transition-colors ${
            section === key
              ? "bg-mint/10 font-semibold text-mint"
              : "text-ink/70 hover:bg-ink/5 hover:text-ink"
          }`}
        >
          <Icon size={17} className="shrink-0" aria-hidden="true" />
          <span className="truncate">{t(label)}</span>
        </NavLink>
      ))}
    </nav>
  ) : null;

  const siteLinks = (
    <nav aria-label={t("主导航")} className="space-y-0.5">
      <Link
        to="/cards"
        onClick={() => setMobileNavOpen(false)}
        className="focus-ring flex items-center gap-2.5 rounded-xl px-3 py-1.5 text-xs font-medium text-ink/60 transition-colors hover:bg-ink/5 hover:text-ink"
      >
        <IdCard size={15} className="shrink-0" aria-hidden="true" />
        <span>{t("卡片")}</span>
      </Link>
      {user?.role === "admin" && (
        <Link
          to="/admin"
          onClick={() => setMobileNavOpen(false)}
          className="focus-ring flex items-center gap-2.5 rounded-xl px-3 py-1.5 text-xs font-medium text-ink/60 transition-colors hover:bg-ink/5 hover:text-ink"
        >
          <Shield size={15} className="shrink-0" aria-hidden="true" />
          <span>{t("管理")}</span>
        </Link>
      )}
      {user && (
        <Link
          to="/settings"
          onClick={() => setMobileNavOpen(false)}
          className="focus-ring flex items-center gap-2.5 rounded-xl px-3 py-1.5 text-xs font-medium text-ink/60 transition-colors hover:bg-ink/5 hover:text-ink"
        >
          <UserRound size={15} className="shrink-0" aria-hidden="true" />
          <span>{t("账号")}</span>
        </Link>
      )}
    </nav>
  );

  return (
    <div className="min-h-dvh lg:flex">
      {/* Desktop persistent left sidebar — replaces both global and merchant top bars. */}
      <aside className="hidden lg:sticky lg:top-0 lg:flex lg:h-dvh lg:w-60 lg:shrink-0 lg:flex-col lg:border-r lg:border-ink/10 lg:bg-panel">
        <div className="space-y-3 border-b border-ink/10 px-4 py-4">
          <Link to="/" className="site-brand focus-ring w-fit">
            <span className="grid size-8 place-items-center rounded-xl bg-mint text-white">
              <Gamepad2 size={17} />
            </span>
            PRiSM
          </Link>
          {shopSwitcher}
        </div>
        {merchantNav ?? <div className="flex-1" />}
        <div className="space-y-2 border-t border-ink/10 px-3 py-3">
          {siteLinks}
          {user && (
            <div className="merchant-sidebar-account pt-1">
              <PlayerAccountMenu />
            </div>
          )}
        </div>
      </aside>

      {/* Mobile / tablet single compact top bar + slide-over navigation drawer. */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="merchant-mobile-bar sticky top-0 z-20 flex items-center gap-2 border-b border-ink/10 px-3 py-2 lg:hidden">
          <button
            type="button"
            className="focus-ring grid size-9 shrink-0 place-items-center rounded-xl text-ink/75 hover:bg-ink/5 hover:text-ink"
            aria-label={t("打开菜单")}
            aria-expanded={mobileNavOpen}
            onClick={() => setMobileNavOpen(true)}
          >
            <Menu size={19} aria-hidden="true" />
          </button>
          <div className="min-w-0 flex-1">
            {shopSwitcher ?? (
              <Link to="/" className="site-brand focus-ring w-fit">
                <span className="grid size-7 place-items-center rounded-lg bg-mint text-white">
                  <Gamepad2 size={15} />
                </span>
                PRiSM
              </Link>
            )}
          </div>
          {user && <PlayerAccountMenu />}
        </header>

        {mobileNavOpen && (
          <>
            <div
              className="fixed inset-0 z-40 bg-black/40 lg:hidden"
              aria-hidden="true"
              onClick={() => setMobileNavOpen(false)}
            />
            <aside
              aria-label={t("店家导航")}
              className="fixed inset-y-0 left-0 z-50 flex w-64 max-w-[82vw] flex-col border-r border-ink/10 bg-panel shadow-xl lg:hidden"
            >
              <div className="flex items-center justify-between border-b border-ink/10 px-4 py-3.5">
                <Link
                  to="/"
                  onClick={() => setMobileNavOpen(false)}
                  className="site-brand focus-ring w-fit"
                >
                  <span className="grid size-8 place-items-center rounded-xl bg-mint text-white">
                    <Gamepad2 size={17} />
                  </span>
                  PRiSM
                </Link>
                <button
                  type="button"
                  className="focus-ring grid size-8 place-items-center rounded-lg text-ink/60 hover:bg-ink/5 hover:text-ink"
                  aria-label={t("关闭菜单")}
                  onClick={() => setMobileNavOpen(false)}
                >
                  <X size={17} aria-hidden="true" />
                </button>
              </div>
              {merchantNav ?? <div className="flex-1" />}
              <div className="border-t border-ink/10 px-3 py-3">{siteLinks}</div>
            </aside>
          </>
        )}

        <div className="min-w-0 flex-1 px-4 py-4 sm:px-6 sm:py-5 lg:px-8 lg:py-6">
          <div className="mx-auto w-full max-w-[1440px] min-w-0">{children}</div>
        </div>
      </div>
    </div>
  );
}

function Workspace({
  shop,
  shops,
  section: requested,
  create,
  reload,
}: {
  shop: Shop;
  shops: Shop[];
  section: string | undefined;
  create: () => void;
  reload: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<{
    cashierEnabled: boolean;
    privacyModeEnabled: boolean;
    timeZone: string;
    canWrite: boolean;
    owner: boolean;
    permissions: ReadonlySet<ShopPermission>;
  } | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const [info, me] = await Promise.all([
      api<{ shop: { cashierEnabled: boolean; privacyModeEnabled?: boolean; timeZone: string } }>(
        shopApi(shop.publicId),
      ),
      api<{ staff: StaffMeView }>(
        shopApi(shop.publicId, "staff/me"),
      ),
    ]);
    const isOwner = Boolean(me.staff.isOwner ?? me.staff.role === "owner");
    const permissions = new Set<ShopPermission>(me.staff.permissions ?? []);
    setState({
      ...info.shop,
      privacyModeEnabled: !!info.shop.privacyModeEnabled,
      canWrite: me.staff.canWrite,
      owner: isOwner,
      permissions,
    });
  }, [shop.publicId]);
  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, [load]);
  // Settings updates can change the store's operating mode without leaving the workspace.
  useEffect(() => {
    const refresh = () => {
      void load();
    };
    window.addEventListener("prism-shop-settings", refresh);
    return () => window.removeEventListener("prism-shop-settings", refresh);
  }, [load]);
  const setup = useSetupStatus(shop.publicId, shop.id, !!state?.owner);
  if (!state || !setup.loaded) {
    return (
      <MerchantShellLayout shop={shop} shops={shops} create={create}>
        <State error={error} />
      </MerchantShellLayout>
    );
  }
  const can = (permission: ShopPermission) => state.owner || state.permissions.has(permission);
  const canAny = (...list: ShopPermission[]) =>
    state.owner || list.some((permission) => state.permissions.has(permission));

  const canDashboard = canAny("sessions.read", "resources.read", "reports.read");
  const canPlayers = canAny("players.read", "sessions.read");
  const canResources = can("resources.read");
  const canPricing = can("pricing.read");
  const canAssets = can("assets.read");
  const canHistory = canAny("reports.read", "orders.read", "audit.read");
  const canSettings = state.owner || canAny("resources.manage", "reports.manage");

  const tabs: MerchantTab[] = [
    ...(state.owner && setup.status && (!setup.status.complete || requested === "guide")
      ? [{ key: "guide", label: "开店指引", icon: Compass }]
      : []),
    ...(canDashboard ? [{ key: "dashboard", label: "仪表板", icon: LayoutDashboard }] : []),
    ...(canPlayers ? [{ key: "players", label: "玩家", icon: Users }] : []),
    ...(canResources ? [{ key: "resources", label: "资源", icon: Cpu }] : []),
    ...(canPricing ? [{ key: "pricing", label: "计费", icon: Receipt }] : []),
    ...(canAssets ? [{ key: "assets", label: "资产", icon: Ticket }] : []),
    ...(canHistory ? [{ key: "history", label: "历史", icon: BarChart3 }] : []),
    ...(canSettings ? [{ key: "settings", label: "设置", icon: Settings }] : []),
  ];

  // Zero-permission staff see a clear explanation instead of a 403 error or blank screen.
  if (tabs.length === 0) {
    return (
      <MerchantShellLayout shop={shop} shops={shops} create={create}>
        <div className="mx-auto grid max-w-md gap-3 rounded-2xl border border-ink/10 bg-panel px-6 py-12 text-center">
          <Shield className="mx-auto text-ink/35" size={32} aria-hidden="true" />
          <h2 className="text-lg font-semibold text-ink">{t("暂未分配管理权限")}</h2>
          <p className="text-sm leading-relaxed text-ink/60">
            {t("你已是这家店铺的成员，但负责人尚未为你开通后台模块权限。请联系店铺负责人在「成员与权限」中为你分配权限。")}
          </p>
        </div>
      </MerchantShellLayout>
    );
  }

  const defaultSection =
    state.owner && setup.status && !setup.status.complete
      ? "guide"
      : tabs[0]!.key;

  // A bare shop URL opens where the owner has work left, otherwise the first accessible tab.
  if (!requested)
    return (
      <Navigate
        replace
        to={`/merchant/${shop.publicId}/${defaultSection}`}
      />
    );
  // Older links and bookmarks point at the in-shop workspace under /live.
  if (requested === "live")
    return <Navigate replace to={`/merchant/${shop.publicId}/${canDashboard ? "dashboard" : defaultSection}${window.location.search}`} />;
  // Older links and printed guides point at the page under its former name.
  if (requested === "devices")
    return <Navigate replace to={`/merchant/${shop.publicId}/${canResources ? "resources" : defaultSection}${window.location.search}`} />;
  // Former /reports route merged with historical analytics under /history.
  if (requested === "reports")
    return <Navigate replace to={`/merchant/${shop.publicId}/${canHistory ? "history" : defaultSection}${window.location.search}`} />;
  const section = requested;

  return (
    <MerchantContext.Provider
      value={{
        shopCode: shop.publicId,
        shopId: shop.id,
        canWrite: state.canWrite,
        owner: state.owner,
        isOwner: state.owner,
        permissions: state.permissions,
        can,
        canAny,
        timeZone: state.timeZone,
        cashierEnabled: state.cashierEnabled,
        privacyModeEnabled: state.privacyModeEnabled,
      }}
    >
      <SetupContext.Provider value={setup}>
        <SetupTourProvider
          shopCode={shop.publicId}
          status={setup.status}
          reload={setup.reload}
          enabled={state.owner}
        >
          <MerchantShellLayout
            shop={shop}
            shops={shops}
            section={section}
            tabs={tabs}
            create={create}
          >
            <div key={section}>
              {section === "guide" && state.owner ? (
                <ShopGuide />
              ) : section === "resources" && canResources ? (
                <ResourcesPage />
              ) : section === "cashier" && canDashboard ? (
                <CashierRedirect shopCode={shop.publicId} />
              ) : section === "dashboard" && canDashboard ? (
                <DashboardPage />
              ) : section === "players" && canPlayers ? (
                <PlayerWorkspace />
              ) : section === "pricing" && canPricing ? (
                <PricingPage />
              ) : section === "assets" && canAssets ? (
                <AssetsPage />
              ) : section === "history" && canHistory ? (
                <ReportsPage />
              ) : section === "settings" && canSettings ? (
                <div className="mx-auto w-full max-w-5xl">
                  <SettingsPage
                    shop={shop}
                    onShopSaved={async () => { await reload(); }}
                    shopDetails={<section className="rounded-xl border border-ink/10 bg-panel p-5">
                      <ShopForm shop={shop} hideLocation onSaved={async () => { await reload(); }} />
                    </section>}
                    members={state.owner ? <StaffMembers shopId={shop.id} /> : null}
                    guide={state.owner && !!setup.status}
                  />
                </div>
              ) : (
                <Navigate to={`/merchant/${shop.publicId}/${defaultSection}`} replace />
              )}
            </div>
          </MerchantShellLayout>
        </SetupTourProvider>
      </SetupContext.Provider>
    </MerchantContext.Provider>
  );
}
function CashierRedirect({ shopCode }: { shopCode: string }) {
  const [params] = useSearchParams();
  const next = new URLSearchParams(params);
  const player = next.get("player");
  if (player) { next.set("cashierPlayer", player); next.delete("player"); }
  return <Navigate replace to={`/merchant/${encodeURIComponent(shopCode)}/dashboard?${next}`} />;
}
function StaffMembers({ shopId }: { shopId: string }) {
  const [members, setMembers] = useState<
    Awaited<ReturnType<typeof Api.shopMembers>>["members"]
  >([]);
  const [error, setError] = useState("");
  const load = useCallback(
    () => Api.shopMembers(shopId).then((r) => setMembers(r.members)),
    [shopId],
  );
  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, [load]);
  return (
    <div>
      {error && <p role="alert">{error}</p>}
      <MembersPanel shopId={shopId} members={members} onChanged={load} />
    </div>
  );
}
type OperatingMode = "devices" | "self" | "desk";
const operatingModes: [OperatingMode, string, string][] = [
  [
    "self",
    "自助计费（无前台）",
    "玩家在手机上入场计时、离店自助结账，从预存余额扣款。余额来自你售卖的兑换码或店员手动充值。适合无人值守、在线上群里运营的店。",
  ],
  [
    "desk",
    "前台收银",
    "玩家在前台刷实体卡入场，离店时在前台现场付款（微信、支付宝、现金）。也可以同时让玩家预存余额自助结账。",
  ],
  [
    "devices",
    "不使用计费",
    "只用 PRiSM 的设备功能：扫码或碰 NFC 开机、调空调、刷卡、投币、开门或开桌游桌。收费在你自己的其它经营平台完成。以后给哪个资源组设置计费方案，哪里就开始计费。",
  ],
];
function ShopWizard({ done }: { done: (shop: Shop) => Promise<void> }) {
  const { t } = useI18n();
  const { refresh } = useAuth();
  const [step, setStep] = useState(0);
  const [mode, setMode] = useState<OperatingMode>("self");
  const billing = mode !== "devices";
  const [setup, setSetup] = useState({
    ...defaultBillingSetup,
    createBotToken: false,
    botContact: "",
    // New shops require a bound identity and let the first binding create the player.
    autoRegister: true,
  });
  const [created, setCreated] = useState<{ shop: Shop; token: string } | null>(
    null,
  );
  if (created)
    return (
      <div className="grid gap-5">
        <h3 className="font-semibold">{t("连接 Bot")}</h3>
        <p className="text-sm text-ink/60">
          {t("把下面两项填进店铺 Bot 的 PRiSM 插件配置。凭据自己指明店铺，只显示这一次；其余权限、播报和回复设置都在「资源」页的 Bot 里修改。")}
        </p>
        <CopyValue label="接入凭据" value={created.token} />
        <CopyValue label="API 地址" value={window.location.origin} />
        <button className={primary} onClick={() => done(created.shop)}>
          {t("进入开店指引")}
        </button>
      </div>
    );
  const steps = billing
    ? ["经营方式", "收费标准", "店铺信息"]
    : ["经营方式", "店铺信息"];
  const finalStep = billing ? 2 : 1;
  return (
    <div className="grid gap-5">
      <ol className="flex gap-4 text-xs text-ink/50">
        {steps.map((label, i) => (
          <li
            key={label}
            className={i === step ? "font-semibold text-mint" : ""}
            aria-current={i === step ? "step" : undefined}
          >
            {i + 1} · {t(label)}
          </li>
        ))}
      </ol>
      {step === 0 ? (
        <div className="grid gap-3">
          <fieldset className="grid gap-3">
            <legend className="mb-4 text-lg font-semibold">
              {t("店里怎么收费？")}
            </legend>
            {operatingModes.map(([value, title, description]) => (
              <label
                key={value}
                className={`flex cursor-pointer gap-3 rounded-lg border p-4 ${mode === value ? "border-mint bg-mint/5" : "border-ink/15"}`}
              >
                <input
                  className="mt-1"
                  type="radio"
                  name="mode"
                  checked={mode === value}
                  onChange={() => setMode(value)}
                />
                <span>
                  <strong className="block text-sm">{t(title)}</strong>
                  <span className="mt-1 block text-sm leading-relaxed text-ink/60">
                    {t(description)}
                  </span>
                </span>
              </label>
            ))}
            <p className="text-xs leading-relaxed text-ink/50">
              {t("之后可以在「设置 → 营业与计费」里切换。")}
            </p>
          </fieldset>
          <button className={`${primary} mt-3`} onClick={() => setStep(1)}>
            {t("下一步")}
          </button>
        </div>
      ) : step === finalStep ? (
        <ShopForm
          billingSetup={billing ? { ...setup, cashierEnabled: mode === "desk" } : undefined}
          back={() => setStep(step - 1)}
          onSaved={async (shop, token) => {
            await refresh();
            if (token) setCreated({ shop, token });
            else await done(shop);
          }}
        />
      ) : (
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            setStep(2);
          }}
        >
          <h3 className="font-semibold">{t("收费标准")}</h3>
          <p className="text-sm text-ink/60">
            {t("先用一条全天规则开张，之后可以在「计费」页按时段细调。")}
          </p>
          <BillingSetupFields value={setup} change={value => setSetup({ ...setup, ...value })} />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={setup.createBotToken} onChange={event => setSetup({ ...setup, createBotToken: event.target.checked })} />
            {t("同时创建 Bot 接入凭据")}
          </label>
          <div className="flex justify-between gap-3">
            <button type="button" className={button} onClick={() => setStep(0)}>
              {t("上一步")}
            </button>
            <button className={primary}>{t("下一步")}</button>
          </div>
        </form>
      )}
    </div>
  );
}
