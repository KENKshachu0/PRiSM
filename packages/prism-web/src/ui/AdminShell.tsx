import { useEffect, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import {
  IdCard,
  LogOut,
  Menu,
  Shield,
  Store,
  UserRound,
  X,
  type LucideIcon,
} from "lucide-react";
import { useI18n } from "../i18n";
import { useAuth } from "./AuthContext";

export type AdminNavItem = {
  key: string;
  label: string;
  icon: LucideIcon;
  to?: string;
  active?: boolean;
  onClick?: () => void;
};

const SIDEBAR_STORAGE_KEY = "prism.admin.sidebarCollapsed";

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Shared Gemini / Material 3 tonal admin shell for both the Merchant console
 * (`/merchant/*`) and Platform Admin console (`/admin`).
 *
 * Desktop/landscape (`lg:` and up) uses a seamless canvas-matched collapsible
 * left sidebar that holds navigation, live status, and locale switching with no
 * topbar; portrait/narrow viewports (`< lg`) show a compact sticky topbar with
 * a slide-over drawer.
 */
export function AdminShell({
  title,
  subtitle,
  navLabel,
  navItems = [],
  sidebarHeaderExtra,
  sidebarCollapsedHeaderExtra,
  statusRows = [],
  statusOk = true,
  statusText = "运行中",
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  navLabel: string;
  navItems?: AdminNavItem[];
  sidebarHeaderExtra?: ReactNode;
  sidebarCollapsedHeaderExtra?: (expand: () => void) => ReactNode;
  statusRows?: Array<[label: string, value: string]>;
  statusOk?: boolean;
  statusText?: string;
  children: ReactNode;
}) {
  const { t, locale, setLocale } = useI18n();
  const { user, logout } = useAuth();
  const { pathname } = useLocation();
  const [collapsed, setCollapsed] = useState<boolean>(readCollapsed);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? "1" : "");
      } catch {
        // Ignore storage errors in restricted browsing modes.
      }
      return next;
    });
  };

  const expandSidebar = () => {
    setCollapsed(false);
    try {
      window.localStorage.setItem(SIDEBAR_STORAGE_KEY, "");
    } catch {
      // Ignore storage errors.
    }
  };

  useEffect(() => {
    setMobileNavOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileNavOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [mobileNavOpen]);

  const inMerchant = pathname === "/merchant" || pathname.startsWith("/merchant/");
  const inAdmin = pathname === "/admin" || pathname.startsWith("/admin/");

  const renderNav = (isCollapsed: boolean, closeMobile?: () => void) =>
    navItems.length > 0 ? (
      <nav
        aria-label={t(navLabel)}
        className="mt-1.5 flex flex-1 flex-col gap-0.5 overflow-y-auto py-1"
      >
        {navItems.map(({ key, label, icon: Icon, to, active, onClick }) => {
          const translated = t(label);
          if (to) {
            return (
              <NavLink
                key={key}
                to={to}
                title={isCollapsed ? translated : undefined}
                aria-current={active ? "page" : undefined}
                onClick={closeMobile}
                className={`focus-ring admin-nav-item ${active ? "is-active" : ""}`}
              >
                <Icon size={19} aria-hidden="true" />
                {!isCollapsed && <span className="truncate">{translated}</span>}
              </NavLink>
            );
          }
          return (
            <button
              key={key}
              type="button"
              title={isCollapsed ? translated : undefined}
              aria-current={active ? "page" : undefined}
              onClick={() => {
                onClick?.();
                closeMobile?.();
              }}
              className={`focus-ring admin-nav-item text-left ${active ? "is-active" : ""}`}
            >
              <Icon size={19} aria-hidden="true" />
              {!isCollapsed && <span className="truncate">{translated}</span>}
            </button>
          );
        })}
      </nav>
    ) : (
      <div className="flex-1" />
    );

  const renderFooter = (
    isCollapsed: boolean,
    options?: { closeMobile?: () => void; showUtility?: boolean },
  ) => {
    const closeMobile = options?.closeMobile;
    const showUtility = options?.showUtility ?? false;
    const hasTopBlock = showUtility || (!isCollapsed && statusRows.length > 0);
    return (
      <div className="admin-side-foot">
        {showUtility &&
          (isCollapsed ? (
            <div className="mb-1.5 flex flex-col items-center gap-2">
              <span
                className="inline-flex size-6 items-center justify-center"
                title={t(statusText)}
                aria-label={t(statusText)}
              >
                <span
                  className={`admin-dot ${statusOk ? "" : "is-bad"}`}
                  aria-hidden="true"
                />
              </span>
              <button
                type="button"
                onClick={() => setLocale(locale === "zh" ? "en" : "zh")}
                className="focus-ring admin-btn-primary inline-flex h-7 w-10 items-center justify-center rounded-full text-[11px] font-medium transition-colors"
                title={t("语言")}
                aria-label={t("语言")}
              >
                {locale === "zh" ? "EN" : "中"}
              </button>
            </div>
          ) : (
            <div className="mb-1 flex items-center justify-between gap-2 px-2.5 py-1">
              <span className="inline-flex min-w-0 items-center gap-2 text-xs text-[var(--admin-muted)]">
                <span
                  className={`admin-dot ${statusOk ? "" : "is-bad"}`}
                  aria-hidden="true"
                />
                <span className="truncate">{t(statusText)}</span>
              </span>
              <button
                type="button"
                onClick={() => setLocale(locale === "zh" ? "en" : "zh")}
                className="focus-ring admin-btn-primary inline-flex h-6 shrink-0 items-center rounded-full px-2.5 text-[11px] font-medium transition-colors"
                title={t("语言")}
              >
                {locale === "zh" ? "EN" : "中文"}
              </button>
            </div>
          ))}
        {!isCollapsed && statusRows.length > 0 && (
          <div className="mb-1">
            {statusRows.map(([label, value]) => (
              <div key={label} className="admin-sf-row">
                <span>{t(label)}</span>
                <b title={value}>{value}</b>
              </div>
            ))}
          </div>
        )}
        {hasTopBlock && <div className="admin-sf-sep" />}
        <nav aria-label={t("主导航")} className="flex flex-col gap-0.5">
          <Link
            to="/cards"
            title={isCollapsed ? t("卡片") : undefined}
            onClick={closeMobile}
            className="focus-ring admin-side-link"
          >
            <IdCard size={17} aria-hidden="true" />
            {!isCollapsed && <span>{t("卡片")}</span>}
          </Link>
          {(user?.hasShops || user?.role === "admin") && !inMerchant && (
            <Link
              to="/merchant"
              title={isCollapsed ? t("店家") : undefined}
              onClick={closeMobile}
              className="focus-ring admin-side-link"
            >
              <Store size={17} aria-hidden="true" />
              {!isCollapsed && <span>{t("店家")}</span>}
            </Link>
          )}
          {user?.role === "admin" && !inAdmin && (
            <Link
              to="/admin"
              title={isCollapsed ? t("管理") : undefined}
              onClick={closeMobile}
              className="focus-ring admin-side-link"
            >
              <Shield size={17} aria-hidden="true" />
              {!isCollapsed && <span>{t("管理")}</span>}
            </Link>
          )}
          {user && (
            <Link
              to="/settings"
              title={isCollapsed ? t("账号") : undefined}
              onClick={closeMobile}
              className="focus-ring admin-side-link"
            >
              <UserRound size={17} aria-hidden="true" />
              {!isCollapsed && <span>{t("账号")}</span>}
            </Link>
          )}
        </nav>
        {user && (
          <>
            <div className="admin-sf-sep" />
            <button
              type="button"
              title={isCollapsed ? t("退出登录") : undefined}
              onClick={async () => {
                closeMobile?.();
                await logout();
              }}
              className="focus-ring admin-side-link is-danger"
            >
              <LogOut size={17} aria-hidden="true" />
              {!isCollapsed && <span>{t("退出登录")}</span>}
            </button>
          </>
        )}
      </div>
    );
  };

  return (
    <div className="admin-shell flex min-h-dvh w-full">
      {/* Desktop seamless collapsible sidebar */}
      <aside
        className={`admin-sidebar hidden lg:flex ${collapsed ? "is-collapsed" : ""}`}
      >
        <div className="admin-side-top">
          <button
            type="button"
            className="admin-icon-btn"
            onClick={toggleCollapsed}
            title={t("收起 / 展开")}
            aria-label={t("收起或展开侧边栏")}
            aria-expanded={!collapsed}
          >
            <Menu size={20} aria-hidden="true" />
          </button>
          {!collapsed && (
            <Link to="/" className="focus-ring admin-brand px-1 py-1">
              <span className="admin-spark" aria-hidden="true" />
              <span>PRiSM</span>
            </Link>
          )}
        </div>

        {!collapsed && sidebarHeaderExtra ? (
          <div className="mt-1.5 mb-2 px-1">{sidebarHeaderExtra}</div>
        ) : collapsed && sidebarCollapsedHeaderExtra ? (
          <div className="mt-1.5 mb-2 flex justify-center">
            {sidebarCollapsedHeaderExtra(expandSidebar)}
          </div>
        ) : null}

        {renderNav(collapsed)}
        {renderFooter(collapsed, { showUtility: true })}
      </aside>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Compact sticky topbar shown only on portrait / narrow screens */}
        <header className="admin-topbar flex px-4 sm:px-6 lg:hidden">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              className="admin-icon-btn -ml-1.5"
              aria-label={t("打开菜单")}
              aria-expanded={mobileNavOpen}
              onClick={() => setMobileNavOpen(true)}
            >
              <Menu size={20} aria-hidden="true" />
            </button>
            <h1 className="admin-page-title truncate">{title}</h1>
            {subtitle && (
              <span className="hidden min-w-0 truncate sm:inline-flex">
                {subtitle}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => setLocale(locale === "zh" ? "en" : "zh")}
              className="focus-ring admin-btn-primary inline-flex h-8 items-center rounded-full px-3 text-xs transition-colors"
              title={t("语言")}
            >
              {locale === "zh" ? "EN" : "中文"}
            </button>
            <span className="inline-flex items-center gap-1.5 pl-1 text-[var(--admin-muted)]">
              <span
                className={`admin-dot ${statusOk ? "" : "is-bad"}`}
                aria-hidden="true"
              />
              <span className="hidden sm:inline">{t(statusText)}</span>
            </span>
          </div>
        </header>

        {/* Mobile slide-over drawer */}
        {mobileNavOpen && (
          <>
            <div
              className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[2px] lg:hidden"
              aria-hidden="true"
              onClick={() => setMobileNavOpen(false)}
            />
            <aside
              aria-label={t(navLabel)}
              className="fixed inset-y-0 left-0 z-50 flex w-[268px] max-w-[84vw] flex-col bg-[var(--admin-bg)] px-3 py-2.5 shadow-2xl lg:hidden"
            >
              <div className="flex h-12 items-center justify-between px-1">
                <Link
                  to="/"
                  onClick={() => setMobileNavOpen(false)}
                  className="focus-ring admin-brand px-1 py-1"
                >
                  <span className="admin-spark" aria-hidden="true" />
                  <span>PRiSM</span>
                </Link>
                <button
                  type="button"
                  className="admin-icon-btn"
                  aria-label={t("关闭菜单")}
                  onClick={() => setMobileNavOpen(false)}
                >
                  <X size={18} aria-hidden="true" />
                </button>
              </div>
              {sidebarHeaderExtra && (
                <div className="mt-1 mb-2 px-1">{sidebarHeaderExtra}</div>
              )}
              {renderNav(false, () => setMobileNavOpen(false))}
              {renderFooter(false, { closeMobile: () => setMobileNavOpen(false) })}
            </aside>
          </>
        )}

        <div className="min-w-0 flex-1 px-4 pb-9 pt-1 sm:px-6 lg:pt-5">
          <h1 className="sr-only hidden lg:block">{title}</h1>
          <div className="mx-auto w-full max-w-[1440px] min-w-0">{children}</div>
        </div>
      </div>
    </div>
  );
}
