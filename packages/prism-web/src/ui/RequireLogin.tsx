import { useState, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import type { User } from "../api";
import { useI18n } from "../i18n";
import { useAuth } from "./AuthContext";

export function RequireLogin({ children, roles }: { children: ReactNode; roles?: User["role"][] }) {
  const { t } = useI18n();
  const { user, loading, authError, refresh } = useAuth();
  const [retrying, setRetrying] = useState(false);
  const location = useLocation();
  if (loading) return <div className="rounded border border-ink/10 bg-panel p-6">{t("加载中...")}</div>;
  if (!user && authError) {
    return (
      <section role="alert" className="mx-auto max-w-lg space-y-4 rounded-xl border border-ink/10 bg-panel p-6">
        <h1 className="text-lg font-semibold">{t("暂时无法验证登录状态")}</h1>
        <p className="text-sm text-ink/70">{t("服务器繁忙或网络波动，你的登录状态未被清除。请稍后重试。")}</p>
        <button
          type="button"
          className="focus-ring rounded-xl bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
          disabled={retrying}
          onClick={() => {
            setRetrying(true);
            void refresh().finally(() => setRetrying(false));
          }}
        >
          {retrying ? t("加载中...") : t("重试")}
        </button>
      </section>
    );
  }
  if (!user) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  if (roles && !roles.includes(user.role)) return <Navigate to="/cards" replace />;
  return children;
}
