import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  Clock,
  Copy,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Store,
  Trash2,
} from "lucide-react";
import {
  Api,
  type AccessibleMcpShop,
  type McpAuthorizationSession,
  type McpAuthorizedShop,
  type McpPermission,
  type McpPermissionDefinition,
  type McpPermissionRisk,
} from "../api";
import { useI18n } from "../i18n";
import { displayDateTime } from "./bill-time";

function hasScope(scope: string, target: string): boolean {
  return scope.split(/\s+/).includes(target);
}

function redirectHost(uri: string): string {
  if (!uri) return "—";
  try {
    return new URL(uri).origin;
  } catch {
    return uri;
  }
}

function permissionChipClass(risk: McpPermissionRisk): string {
  switch (risk) {
    case "critical":
      return "bg-coral/15 text-coral";
    case "high":
      return "bg-amber-500/15 text-amber-700 dark:text-amber-300";
    case "medium":
      return "bg-mint/15 text-mint";
    default:
      return "bg-ink/10 text-ink/80";
  }
}

export function McpAuthorizationsSection() {
  const { t, errorText, locale } = useI18n();
  const [sessions, setSessions] = useState<McpAuthorizationSession[]>([]);
  const [catalog, setCatalog] = useState<McpPermissionDefinition[]>([]);
  const [availableShops, setAvailableShops] = useState<AccessibleMcpShop[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [copiedEndpoint, setCopiedEndpoint] = useState(false);
  const [tab, setTab] = useState<"active" | "history">("active");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftShopIds, setDraftShopIds] = useState<string[]>([]);
  const [draftPerms, setDraftPerms] = useState<McpPermission[]>([]);
  const [draftOffline, setDraftOffline] = useState(true);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [confirmRevokeAll, setConfirmRevokeAll] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await Api.oauthAuthorizations();
      setSessions(data.authorizations);
      setCatalog(data.permissionsCatalog);
      setAvailableShops(data.availableShops);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load().catch((caught) =>
      setError(
        caught instanceof Error ? caught.message : "无法加载 OAuth 授权会话",
      ),
    );
  }, [load]);

  const catalogById = useMemo(
    () => new Map(catalog.map((item) => [item.id, item])),
    [catalog],
  );
  const availableById = useMemo(
    () => new Map(availableShops.map((shop) => [shop.id, shop])),
    [availableShops],
  );

  const mcpEndpointUrl =
    typeof window !== "undefined" ? `${window.location.origin}/mcp` : "/mcp";

  const copyEndpoint = async () => {
    try {
      await navigator.clipboard.writeText(mcpEndpointUrl);
      setCopiedEndpoint(true);
      setTimeout(() => setCopiedEndpoint(false), 1800);
    } catch {
      setError("复制失败");
    }
  };

  const activeSessions = useMemo(
    () =>
      sessions.filter(
        (item) => item.status === "active" || item.status === "renewable",
      ),
    [sessions],
  );
  const historySessions = useMemo(
    () =>
      sessions.filter(
        (item) => item.status === "expired" || item.status === "revoked",
      ),
    [sessions],
  );

  useEffect(() => {
    if (
      tab === "history" &&
      historySessions.length === 0 &&
      activeSessions.length > 0
    ) {
      setTab("active");
    }
  }, [tab, historySessions.length, activeSessions.length]);

  const visibleSessions = tab === "active" ? activeSessions : historySessions;

  const statusBadge = (status: McpAuthorizationSession["status"]) => {
    switch (status) {
      case "active":
        return (
          <span className="rounded-full bg-mint/15 px-2.5 py-0.5 text-xs font-semibold text-mint">
            {t("活跃中")}
          </span>
        );
      case "renewable":
        return (
          <span className="rounded-full bg-ink/10 px-2.5 py-0.5 text-xs font-semibold text-ink/80">
            {t("可续期")}
          </span>
        );
      case "expired":
        return (
          <span className="rounded-full bg-ink/10 px-2.5 py-0.5 text-xs font-semibold text-ink/55">
            {t("已过期")}
          </span>
        );
      case "revoked":
        return (
          <span className="rounded-full bg-coral/15 px-2.5 py-0.5 text-xs font-semibold text-coral">
            {t("已撤销")}
          </span>
        );
    }
  };

  const roleLabel = (role: McpAuthorizedShop["staffRole"]) => {
    switch (role) {
      case "owner":
        return t("店主");
      case "manager":
        return t("店员管理");
      case "viewer":
        return t("只读成员");
      default:
        return t("已移除店铺权限");
    }
  };

  const revokeReasonLabel = (reason: string | null) => {
    switch (reason) {
      case "user_revoked":
        return t("用户手动撤销");
      case "user_revoked_all":
        return t("用户批量撤销");
      case "client_revoked":
        return t("客户端主动注销");
      case "refresh_replay":
        return t("检测到刷新令牌重放，已自动撤销");
      case "user_banned":
        return t("账号已停用，授权自动失效");
      case "expired":
        return t("刷新令牌已过期");
      default:
        return t("授权已撤销");
    }
  };

  const openEditor = (session: McpAuthorizationSession) => {
    setError(null);
    setFeedback(null);
    setConfirmRevokeId(null);
    setConfirmRevokeAll(false);
    if (editingId === session.id) {
      setEditingId(null);
      return;
    }
    const nextShopIds = session.shops
      .filter((shop) => shop.staffRole !== null && availableById.has(shop.id))
      .map((shop) => shop.id);
    const nextCanWrite = nextShopIds.some(
      (id) => availableById.get(id)?.canWrite === true,
    );
    setEditingId(session.id);
    setDraftShopIds(nextShopIds);
    setDraftPerms(
      nextCanWrite
        ? session.permissions
        : session.permissions.filter((p) => !p.startsWith("write:")),
    );
    setDraftOffline(session.offlineAccessEnabled);
  };

  const toggleDraftShop = (id: string) => {
    setDraftShopIds((current) =>
      current.includes(id)
        ? current.filter((item) => item !== id)
        : [...current, id],
    );
  };

  const toggleDraftPerm = (id: McpPermission) => {
    setDraftPerms((current) =>
      current.includes(id)
        ? current.filter((item) => item !== id)
        : [...current, id],
    );
  };

  const saveAuthorization = async (
    session: McpAuthorizationSession,
    effectivePerms: McpPermission[],
  ) => {
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const payload: {
        permissions: McpPermission[];
        shopIds: string[];
        offlineAccess?: boolean;
      } = {
        permissions: effectivePerms,
        shopIds: draftShopIds,
        ...(session.offlineAccessEnabled && !draftOffline
          ? { offlineAccess: false }
          : {}),
      };
      const result = await Api.updateOAuthAuthorization(session.id, payload);
      setSessions((current) =>
        current.map((item) =>
          item.id === session.id ? result.authorization : item,
        ),
      );
      setEditingId(null);
      setFeedback(t("已更新 OAuth 授权权限"));
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "无法更新 OAuth 授权权限",
      );
    } finally {
      setBusy(false);
    }
  };

  const revokeOne = async (session: McpAuthorizationSession) => {
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await Api.revokeOAuthAuthorization(session.id);
      setConfirmRevokeId(null);
      if (editingId === session.id) setEditingId(null);
      await load();
      setFeedback(t("已撤销授权会话"));
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "无法撤销 OAuth 授权会话",
      );
    } finally {
      setBusy(false);
    }
  };

  const revokeAll = async () => {
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const result = await Api.revokeAllOAuthAuthorizations();
      setConfirmRevokeAll(false);
      setEditingId(null);
      await load();
      setFeedback(
        t("已撤销 {count} 个活跃 OAuth 会话", { count: result.revokedCount }),
      );
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "无法批量撤销 OAuth 会话",
      );
    } finally {
      setBusy(false);
    }
  };

  const clearHistory = async () => {
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await Api.clearOAuthAuthorizationHistory();
      await load();
      setFeedback(t("已清除失效授权记录"));
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "无法清除历史授权记录",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rounded border border-ink/10 bg-panel p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 font-semibold">
            <ShieldCheck size={18} />
            {t("OAuth 授权与会话")}
          </h2>
          <p className="mt-1 text-sm text-ink/60">
            {t("统一通过 /mcp 接入并管理授权店铺、工具权限或随时断开连接。")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="focus-ring inline-flex min-h-9 items-center gap-1.5 rounded border border-ink/15 px-3 text-sm font-medium text-ink hover:bg-ink/5 disabled:opacity-50"
            disabled={loading || busy}
            onClick={() => {
              setError(null);
              setFeedback(null);
              void load().catch((caught) =>
                setError(
                  caught instanceof Error
                    ? caught.message
                    : "无法加载 OAuth 授权会话",
                ),
              );
            }}
          >
            <RefreshCw size={15} className={loading ? "animate-spin" : ""} />
            {t("刷新")}
          </button>
          {activeSessions.length >= 2 && (
            <button
              type="button"
              className="focus-ring inline-flex min-h-9 items-center gap-1.5 rounded border border-coral/30 px-3 text-sm font-medium text-coral hover:bg-coral/10 disabled:opacity-50"
              disabled={busy}
              onClick={() => {
                setConfirmRevokeAll((v) => !v);
                setConfirmRevokeId(null);
              }}
            >
              {t("全部撤销")}
            </button>
          )}
        </div>
      </div>

      {(availableShops.length > 0 || sessions.length > 0) && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-ink/10 bg-surface px-3.5 py-2.5 text-xs">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 font-medium text-ink/80">
              <span>{t("MCP 统一接入地址")}</span>
              {availableShops.length > 0 && (
                <span className="rounded-full bg-ink/10 px-2 py-0.5 text-[11px] text-ink/70">
                  {t("当前可授权 {count} 家店铺", {
                    count: availableShops.length,
                  })}
                </span>
              )}
            </div>
            <p className="mt-0.5 truncate font-mono text-ink" title={mcpEndpointUrl}>
              {mcpEndpointUrl}
            </p>
          </div>
          <button
            type="button"
            className="focus-ring inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded border border-ink/15 bg-panel px-2.5 text-xs font-medium text-ink hover:bg-ink/5"
            onClick={() => void copyEndpoint()}
          >
            {copiedEndpoint ? <Check size={13} /> : <Copy size={13} />}
            {t(copiedEndpoint ? "已复制" : "复制")}
          </button>
        </div>
      )}

      {confirmRevokeAll && (
        <div
          role="alert"
          className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-coral/30 bg-coral/10 p-3.5 text-sm"
        >
          <p className="text-coral">
            {t("确定撤销全部 {count} 个活跃 OAuth 会话？所有已连接客户端将立即失效。", {
              count: activeSessions.length,
            })}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="focus-ring min-h-9 rounded bg-coral px-3 text-sm font-medium text-white disabled:opacity-50"
              disabled={busy}
              onClick={() => void revokeAll()}
            >
              {t("确认全部撤销")}
            </button>
            <button
              type="button"
              className="focus-ring min-h-9 rounded border border-ink/15 px-3 text-sm font-medium"
              disabled={busy}
              onClick={() => setConfirmRevokeAll(false)}
            >
              {t("取消")}
            </button>
          </div>
        </div>
      )}

      {error && (
        <p
          role="alert"
          className="mt-4 rounded border border-coral/30 bg-coral/10 px-3 py-2 text-sm text-coral"
        >
          {errorText(error)}
        </p>
      )}
      {feedback && (
        <p
          role="status"
          className="mt-4 flex items-center gap-2 rounded border border-mint/25 bg-mint/10 px-3 py-2 text-sm text-mint"
        >
          <Check size={15} />
          {feedback}
        </p>
      )}

      {(activeSessions.length > 0 || historySessions.length > 0) && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex gap-1 rounded-xl bg-surface p-1">
            <button
              type="button"
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                tab === "active"
                  ? "bg-panel text-mint shadow-sm"
                  : "text-ink/65 hover:text-ink"
              }`}
              onClick={() => setTab("active")}
            >
              {t("活跃会话")} ({activeSessions.length})
            </button>
            <button
              type="button"
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                tab === "history"
                  ? "bg-panel text-mint shadow-sm"
                  : "text-ink/65 hover:text-ink"
              }`}
              onClick={() => setTab("history")}
            >
              {t("历史记录")} ({historySessions.length})
            </button>
          </div>

          {tab === "history" && historySessions.length > 0 && (
            <button
              type="button"
              className="focus-ring inline-flex min-h-9 items-center gap-1.5 rounded border border-ink/15 px-3 text-sm font-medium text-ink/80 hover:bg-ink/5 disabled:opacity-50"
              disabled={busy}
              onClick={() => void clearHistory()}
            >
              <Trash2 size={15} />
              {t("清除记录")}
            </button>
          )}
        </div>
      )}

      <div className="mt-4 divide-y divide-ink/10">
        {loading && sessions.length === 0 ? (
          <p className="py-6 text-sm text-ink/60">{t("加载中...")}</p>
        ) : visibleSessions.length === 0 ? (
          <div className="py-6 text-sm text-ink/60">
            {tab === "active"
              ? t("暂无活跃的 MCP OAuth 授权会话。")
              : t("暂无已失效的历史授权记录。")}
          </div>
        ) : (
          visibleSessions.map((session) => {
            const isEditable =
              session.status === "active" || session.status === "renewable";
            const isEditing = editingId === session.id;
            const writeRequested = hasScope(
              session.requestedScope,
              "prism:write",
            );
            const readDefs = catalog.filter((d) => d.group === "read");
            const writeDefs = catalog.filter((d) => d.group === "write");
            const draftCanWrite = draftShopIds.some(
              (id) => availableById.get(id)?.canWrite === true,
            );
            const effectiveDraftPerms = draftCanWrite
              ? draftPerms
              : draftPerms.filter((p) => !p.startsWith("write:"));
            const shopsChanged =
              draftShopIds.length !== session.shopIds.length ||
              draftShopIds.some((id) => !session.shopIds.includes(id));
            const permsChanged =
              effectiveDraftPerms.length !== session.permissions.length ||
              effectiveDraftPerms.some(
                (p) => !session.permissions.includes(p),
              );
            const offlineChanged =
              session.offlineAccessEnabled && !draftOffline;
            const hasChanges = shopsChanged || permsChanged || offlineChanged;
            const hasInvalidShop = session.shops.some(
              (shop) => shop.staffRole === null,
            );

            return (
              <div key={session.id} className="py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-semibold">{session.clientName}</p>
                      {statusBadge(session.status)}
                      {session.offlineAccessEnabled && isEditable && (
                        <span className="rounded-full bg-mint/10 px-2 py-0.5 text-xs font-medium text-mint">
                          {t("支持自动续期")}
                        </span>
                      )}
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
                      {session.shops.map((shop) => (
                        <span
                          key={shop.id}
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium ${
                            shop.staffRole === null
                              ? "bg-coral/15 text-coral"
                              : "bg-surface text-ink/85"
                          }`}
                        >
                          <Store size={12} />
                          <span>{shop.name || t("店铺已删除")}</span>
                          <span className="font-mono opacity-65">
                            ({shop.publicId})
                          </span>
                          <span className="opacity-70">
                            · {roleLabel(shop.staffRole)}
                          </span>
                        </span>
                      ))}
                    </div>
                  </div>

                  {isEditable && (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className="focus-ring inline-flex min-h-9 items-center gap-1.5 rounded border border-ink/15 px-3 text-sm font-medium text-ink hover:bg-ink/5 disabled:opacity-50"
                        disabled={busy}
                        onClick={() => openEditor(session)}
                      >
                        <SlidersHorizontal size={14} />
                        {isEditing ? t("收起") : t("管理权限")}
                      </button>
                      <button
                        type="button"
                        className="focus-ring inline-flex min-h-9 items-center gap-1.5 rounded border border-coral/30 px-3 text-sm font-medium text-coral hover:bg-coral/10 disabled:opacity-50"
                        disabled={busy}
                        onClick={() => {
                          setConfirmRevokeAll(false);
                          setConfirmRevokeId((prev) =>
                            prev === session.id ? null : session.id,
                          );
                        }}
                      >
                        {t("撤销")}
                      </button>
                    </div>
                  )}
                </div>

                {isEditable && !session.hasAccessibleShop && (
                  <p className="mt-2.5 flex items-center gap-1.5 rounded-xl border border-coral/25 bg-coral/10 px-3 py-2 text-xs text-coral">
                    <ShieldAlert size={14} className="shrink-0" />
                    {t("当前授权的全部店铺权限均已移除，无法访问店铺数据，建议撤销。")}
                  </p>
                )}

                {isEditable && session.hasAccessibleShop && hasInvalidShop && (
                  <p className="mt-2.5 flex items-center gap-1.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                    <ShieldAlert size={14} className="shrink-0" />
                    {t("当前授权包含已失效的店铺权限，建议编辑店铺列表或撤销会话。")}
                  </p>
                )}

                {confirmRevokeId === session.id && (
                  <div
                    role="alert"
                    className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-coral/30 bg-coral/10 p-3 text-sm"
                  >
                    <span className="text-coral">
                      {t("确定撤销「{client}」的访问权限？该客户端需重新授权才能连接。", {
                        client: session.clientName,
                      })}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        className="focus-ring min-h-9 rounded bg-coral px-3 text-sm font-medium text-white disabled:opacity-50"
                        disabled={busy}
                        onClick={() => void revokeOne(session)}
                      >
                        {t("确认撤销")}
                      </button>
                      <button
                        type="button"
                        className="focus-ring min-h-9 rounded border border-ink/15 px-3 text-sm font-medium"
                        disabled={busy}
                        onClick={() => setConfirmRevokeId(null)}
                      >
                        {t("取消")}
                      </button>
                    </div>
                  </div>
                )}

                <div className="mt-3 flex flex-wrap gap-1.5">
                  {session.permissions.map((perm) => {
                    const def = catalogById.get(perm);
                    return (
                      <span
                        key={perm}
                        className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${permissionChipClass(def?.risk ?? "low")}`}
                      >
                        {def ? def.title[locale] : perm}
                      </span>
                    );
                  })}
                </div>

                <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-1.5 text-xs text-ink/60 sm:grid-cols-2">
                  <div className="flex items-center gap-1.5">
                    <Clock size={12} className="shrink-0" />
                    <dt>{t("授权时间")}：</dt>
                    <dd title={session.createdAt}>
                      {displayDateTime(session.createdAt)}
                    </dd>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <dt>{t("最近使用")}：</dt>
                    <dd title={session.lastUsedAt ?? undefined}>
                      {session.lastUsedAt
                        ? displayDateTime(session.lastUsedAt)
                        : t("尚未使用")}
                    </dd>
                  </div>
                  {session.status === "revoked" ? (
                    <div className="flex items-center gap-1.5 sm:col-span-2">
                      <dt>{t("撤销原因")}：</dt>
                      <dd className="text-coral">
                        {revokeReasonLabel(session.revokedReason)}
                        {session.revokedAt
                          ? ` (${displayDateTime(session.revokedAt)})`
                          : ""}
                      </dd>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-center gap-1.5">
                        <dt>{t("访问令牌有效期")}：</dt>
                        <dd title={session.accessExpiresAt ?? undefined}>
                          {session.accessExpiresAt
                            ? displayDateTime(session.accessExpiresAt)
                            : "—"}
                        </dd>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <dt>{t("会话上限")}：</dt>
                        <dd title={session.expiresAt}>
                          {displayDateTime(session.expiresAt)}
                        </dd>
                      </div>
                    </>
                  )}
                  {session.redirectUri && (
                    <div className="flex items-center gap-1.5 sm:col-span-2">
                      <dt>{t("回调地址")}：</dt>
                      <dd
                        className="truncate font-mono"
                        title={session.redirectUri}
                      >
                        {redirectHost(session.redirectUri)}
                      </dd>
                    </div>
                  )}
                </dl>

                {isEditing && isEditable && (
                  <div className="mt-4 grid gap-4 rounded-2xl border border-ink/10 bg-surface p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-sm font-semibold">
                        {t("调整授权范围")}
                      </span>
                      {writeRequested && draftCanWrite && (
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            className="rounded-full border border-ink/15 px-2.5 py-1 text-xs font-medium hover:bg-ink/5"
                            onClick={() =>
                              setDraftPerms(catalog.map((item) => item.id))
                            }
                          >
                            {t("全部可用")}
                          </button>
                          <button
                            type="button"
                            className="rounded-full border border-ink/15 px-2.5 py-1 text-xs font-medium hover:bg-ink/5"
                            onClick={() =>
                              setDraftPerms(readDefs.map((item) => item.id))
                            }
                          >
                            {t("仅只读")}
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="grid gap-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs font-semibold text-ink/60">
                          {t("授权店铺")}
                        </p>
                        {availableShops.length > 1 && (
                          <button
                            type="button"
                            className="rounded-full border border-ink/15 px-2.5 py-0.5 text-xs font-medium hover:bg-ink/5"
                            onClick={() =>
                              setDraftShopIds(availableShops.map((s) => s.id))
                            }
                          >
                            {t("全选")}
                          </button>
                        )}
                      </div>
                      {availableShops.length === 0 ? (
                        <p className="text-xs text-coral">
                          {t("当前账号暂无可授权店铺。")}
                        </p>
                      ) : (
                        availableShops.map((shop) => (
                          <label
                            key={shop.id}
                            className="flex cursor-pointer items-start gap-2.5 rounded-xl bg-panel p-2.5 text-sm"
                          >
                            <input
                              type="checkbox"
                              className="mt-1 size-4 accent-mint"
                              checked={draftShopIds.includes(shop.id)}
                              onChange={() => toggleDraftShop(shop.id)}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-medium">{shop.name}</span>
                                <span className="rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-ink/70">
                                  {roleLabel(shop.staffRole)}
                                </span>
                              </div>
                              <p className="font-mono text-xs text-ink/55">
                                {shop.publicId} · {shop.timeZone}
                              </p>
                            </div>
                          </label>
                        ))
                      )}
                      {availableShops.length > 0 && draftShopIds.length === 0 && (
                        <p className="text-xs font-medium text-coral">
                          {t("至少选择一个店铺")}
                        </p>
                      )}
                    </div>

                    <div className="grid gap-2">
                      <p className="text-xs font-semibold text-ink/60">
                        {t("读取权限")}
                      </p>
                      {readDefs.map((def) => (
                        <label
                          key={def.id}
                          className="flex cursor-pointer items-start gap-2.5 rounded-xl bg-panel p-2.5 text-sm"
                        >
                          <input
                            type="checkbox"
                            className="mt-1 size-4 accent-mint"
                            checked={draftPerms.includes(def.id)}
                            onChange={() => toggleDraftPerm(def.id)}
                          />
                          <div className="min-w-0 flex-1">
                            <p className="font-medium">{def.title[locale]}</p>
                            <p className="text-xs text-ink/60">
                              {def.description[locale]}
                            </p>
                          </div>
                        </label>
                      ))}
                    </div>

                    {writeRequested && (
                      <div className="grid gap-2">
                        <p className="text-xs font-semibold text-ink/60">
                          {t("写入与操作权限")}
                        </p>
                        {!draftCanWrite && (
                          <p className="text-xs text-ink/60">
                            {t("所选店铺中均无写入权限，无法开启写权限；仍可缩减为只读权限。")}
                          </p>
                        )}
                        {writeDefs.map((def) => (
                          <label
                            key={def.id}
                            className={`flex items-start gap-2.5 rounded-xl bg-panel p-2.5 text-sm ${
                              draftCanWrite
                                ? "cursor-pointer"
                                : "cursor-not-allowed opacity-55"
                            }`}
                          >
                            <input
                              type="checkbox"
                              className="mt-1 size-4 accent-mint"
                              disabled={!draftCanWrite}
                              checked={draftCanWrite && draftPerms.includes(def.id)}
                              onChange={() => toggleDraftPerm(def.id)}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium">
                                  {def.title[locale]}
                                </span>
                                {def.risk === "critical" && (
                                  <span className="rounded-full bg-coral/15 px-2 py-0.5 text-[11px] font-semibold text-coral">
                                    {t("实体设备控制")}
                                  </span>
                                )}
                              </div>
                              <p className="text-xs text-ink/60">
                                {def.description[locale]}
                              </p>
                            </div>
                          </label>
                        ))}
                      </div>
                    )}

                    {session.offlineAccessEnabled && (
                      <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-ink/10 bg-panel p-3 text-sm">
                        <input
                          type="checkbox"
                          className="mt-1 size-4 accent-mint"
                          checked={draftOffline}
                          onChange={(e) => setDraftOffline(e.target.checked)}
                        />
                        <div>
                          <p className="font-medium">
                            {t("保持后台自动续期")}
                          </p>
                          <p className="text-xs text-ink/60">
                            {t("取消勾选并保存后将立即失效刷新令牌，后续如需后台续期需重新授权。")}
                          </p>
                        </div>
                      </label>
                    )}

                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <button
                        type="button"
                        className="focus-ring min-h-9 rounded border border-ink/15 px-3 text-sm font-medium"
                        disabled={busy}
                        onClick={() => setEditingId(null)}
                      >
                        {t("取消")}
                      </button>
                      <button
                        type="button"
                        className="focus-ring min-h-9 rounded bg-ink px-4 text-sm font-medium text-canvas disabled:opacity-45"
                        disabled={
                          busy ||
                          draftShopIds.length === 0 ||
                          effectiveDraftPerms.length === 0 ||
                          !hasChanges
                        }
                        onClick={() =>
                          void saveAuthorization(session, effectiveDraftPerms)
                        }
                      >
                        {t("保存权限")}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
