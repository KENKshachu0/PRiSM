import { useI18n } from "../i18n";
import { useEffect, useState, type FormEvent } from "react";
import {
  Ban,
  Database,
  LayoutDashboard,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  UserCog,
  Users,
  X,
} from "lucide-react";
import { Api, api, type Ban as BanRecord, type User, type UserSummary } from "../api";
import { AdminShell, type AdminNavItem } from "./AdminShell";
import { RequireLogin } from "./RequireLogin";
import { useAuth } from "./AuthContext";
import {
  Modal,
  button,
  buttonDanger,
  input,
  primary,
} from "./merchant/shared";

const roleLabels: Record<User["role"], string> = {
  user: "玩家",
  admin: "管理员",
};

const banLabels: Record<BanRecord["subjectType"], string> = {
  user: "账号",
  ip: "网络地址",
  card: "卡片",
  machine: "资源",
};

type AdminSection = "overview" | "users" | "bans" | "allowance";

const sectionTitles: Record<AdminSection, string> = {
  overview: "管理",
  users: "账号管理",
  bans: "暂停名单",
  allowance: "店铺导入导出额度",
};

export function AdminPage() {
  return (
    <RequireLogin roles={["admin"]}>
      <AdminConsole />
    </RequireLogin>
  );
}

function AdminConsole() {
  const { t, errorText } = useI18n();
  const [section, setSection] = useState<AdminSection>("overview");
  const [users, setUsers] = useState<UserSummary[]>([]);
  const [bans, setBans] = useState<BanRecord[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadUsers = async (search = query) => {
    const result = await Api.adminUsers(search);
    setUsers(result.users);
  };

  const loadBans = async () => {
    const result = await Api.bans();
    setBans(result.bans);
  };

  const reloadAll = async () => {
    setRefreshing(true);
    setError(null);
    try {
      await Promise.all([loadUsers(query), loadBans()]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "无法加载管理信息");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  };

  useEffect(() => {
    void reloadAll();
    // Initial load only; subsequent searches submit explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const adminCount = users.filter((u) => u.role === "admin").length;
  const navItems: AdminNavItem[] = [
    {
      key: "overview",
      label: "概览",
      icon: LayoutDashboard,
      active: section === "overview",
      onClick: () => setSection("overview"),
    },
    {
      key: "users",
      label: "账号管理",
      icon: Users,
      active: section === "users",
      onClick: () => setSection("users"),
    },
    {
      key: "bans",
      label: "暂停名单",
      icon: Ban,
      active: section === "bans",
      onClick: () => setSection("bans"),
    },
    {
      key: "allowance",
      label: "店铺导入导出额度",
      icon: Database,
      active: section === "allowance",
      onClick: () => setSection("allowance"),
    },
  ];

  const usersPanel = (
    <section className="admin-card p-5 sm:p-6">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[15px] font-medium text-[var(--admin-text)]">
            {t("账号管理")}
          </h2>
          <p className="mt-1 text-[12.5px] text-[var(--admin-muted)]">
            {t("删除测试账号后，再次用 MuNET 登录会重新进入注册流程。")}
          </p>
        </div>
        <span className="admin-badge is-info tabular-nums">
          {users.length}
        </span>
      </div>

      <form
        className="mb-4 flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void loadUsers().catch((caught) =>
            setError(caught instanceof Error ? caught.message : "无法加载管理信息"),
          );
        }}
      >
        <label className="relative min-w-[200px] flex-1">
          <Search
            size={15}
            className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--admin-muted)]"
            aria-hidden="true"
          />
          <input
            className={`${input} !rounded-full pl-9`}
            placeholder={t("搜索 MuNET 用户")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <button type="submit" className={primary}>
          {t("搜索")}
        </button>
      </form>

      {loading ? (
        <p className="py-10 text-center text-sm text-[var(--admin-muted)]">
          {t("加载中...")}
        </p>
      ) : users.length === 0 ? (
        <p className="py-10 text-center text-sm text-[var(--admin-muted)]">
          {t("暂无记录。")}
        </p>
      ) : (
        <div className="overflow-x-auto -mx-5 sm:-mx-6">
          <table className="admin-table min-w-[34rem]">
            <thead>
              <tr>
                <th>{t("账号")}</th>
                <th>{t("当前身份")}</th>
                <th className="text-right">{t("操作")}</th>
              </tr>
            </thead>
            <tbody>
              {users.map((user) => (
                <UserRow key={user.id} user={user} onChanged={() => loadUsers()} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );

  const bansPanel = (
    <div className="flex flex-col gap-3.5">
      <BanForm onCreated={loadBans} />
      <section className="admin-card p-5">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-[15px] font-medium text-[var(--admin-text)]">
            <Ban size={16} className="text-[var(--admin-fail)]" aria-hidden="true" />
            {t("暂停名单")}
          </h2>
          <span className={`admin-badge tabular-nums ${bans.length > 0 ? "is-fail" : ""}`}>
            {bans.length}
          </span>
        </div>
        {bans.length === 0 ? (
          <p className="rounded-xl bg-[var(--admin-bg)] p-5 text-center text-[13px] text-[var(--admin-muted)]">
            {t("暂无记录。")}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {bans.map((ban) => (
              <div
                key={ban.id}
                className="flex items-start justify-between gap-3 rounded-xl bg-[var(--admin-surface-hi)] px-3.5 py-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="admin-badge is-fail">
                      {t(banLabels[ban.subjectType])}
                    </span>
                    <span className="truncate font-mono text-[12.5px] font-medium text-[var(--admin-text)]">
                      {ban.subjectValue}
                    </span>
                  </div>
                  <p className="mt-1.5 text-[12.5px] text-[var(--admin-muted)]">
                    {ban.reason}
                  </p>
                </div>
                <button
                  type="button"
                  className="admin-icon-btn !size-8 text-[var(--admin-fail)] hover:!bg-[var(--admin-fail-bg)]"
                  title={t("移除")}
                  aria-label={t("移除")}
                  onClick={async () => {
                    await Api.deleteBan(ban.id);
                    await loadBans();
                  }}
                >
                  <X size={15} />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );

  return (
    <AdminShell
      title={t(sectionTitles[section])}
      navLabel="平台管理"
      navItems={navItems}
      statusRows={[
        ["账号", String(users.length)],
        ["管理员", String(adminCount)],
        ["暂停名单", String(bans.length)],
      ]}
      statusOk={!error}
    >
      <div className="flex flex-col gap-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="hidden items-center gap-2 lg:flex">
            <span className="text-[17px] font-medium tracking-tight text-[var(--admin-text)]">
              {t(sectionTitles[section])}
            </span>
          </div>
          <button
            type="button"
            className={`${button} ml-auto !min-h-8 !px-3.5 !py-1 !text-xs`}
            disabled={refreshing}
            onClick={() => void reloadAll()}
          >
            <RefreshCw size={13} className={refreshing ? "animate-spin" : ""} aria-hidden="true" />
            {t("刷新")}
          </button>
        </div>

        {error && (
          <p
            role="alert"
            className="rounded-2xl bg-[var(--admin-fail-bg)] px-4 py-3 text-sm text-[var(--admin-fail)]"
          >
            {errorText(error)}
          </p>
        )}

        {/* KPI Strip */}
        <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
          <button
            type="button"
            onClick={() => setSection("users")}
            className="focus-ring admin-kpi text-left"
          >
            <div className="admin-kpi-label">{t("账号管理")}</div>
            <div className="admin-kpi-value mt-1">{loading ? "—" : users.length}</div>
            <div className="admin-kpi-sub mt-1">
              {t("管理员")} {adminCount} · {t("玩家")} {Math.max(0, users.length - adminCount)}
            </div>
          </button>

          <button
            type="button"
            onClick={() => setSection("bans")}
            className="focus-ring admin-kpi text-left"
          >
            <div className="admin-kpi-label">{t("暂停名单")}</div>
            <div className="admin-kpi-value mt-1">{loading ? "—" : bans.length}</div>
            <div className="admin-kpi-sub mt-1">
              {bans.length > 0 ? (
                <span className="admin-badge is-fail">{t("暂停使用")}</span>
              ) : (
                t("暂无记录。")
              )}
            </div>
          </button>

          <button
            type="button"
            onClick={() => setSection("allowance")}
            className="focus-ring admin-kpi text-left"
          >
            <div className="admin-kpi-label">{t("店铺导入导出额度")}</div>
            <div className="admin-kpi-value mt-1">1 / 1</div>
            <div className="admin-kpi-sub mt-1">
              {t("导入、导出分别默认每月一次。额外次数仅对店铺当前月份有效。")}
            </div>
          </button>
        </div>

        {section === "overview" && (
          <div className="grid items-start gap-3.5 lg:grid-cols-[minmax(0,2fr)_minmax(320px,1fr)]">
            {usersPanel}
            <div className="flex flex-col gap-3.5">
              <ExportAllowanceForm />
              {bansPanel}
            </div>
          </div>
        )}

        {section === "users" && usersPanel}

        {section === "bans" && (
          <div className="max-w-3xl">{bansPanel}</div>
        )}

        {section === "allowance" && (
          <div className="max-w-xl">
            <ExportAllowanceForm />
          </div>
        )}
      </div>
    </AdminShell>
  );
}

function ExportAllowanceForm() {
  const { t, errorText } = useI18n();
  const [shopCode, setShopCode] = useState("");
  const [extra, setExtra] = useState(0);
  const [importExtra, setImportExtra] = useState(0);
  const [status, setStatus] = useState<{
    month: string;
    timeZone: string;
    allowance: number;
    used: number;
    remaining: number;
    importAllowance: number;
    importUsed: number;
    importRemaining: number;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function request(save: boolean) {
    setBusy(true);
    setError("");
    try {
      const result = await api<NonNullable<typeof status>>(
        `/api/v1/admin/shops/${encodeURIComponent(shopCode.trim())}/transfer-allowance`,
        save ? { method: "PUT", body: JSON.stringify({ extra, importExtra }) } : undefined,
      );
      setStatus(result);
      setExtra(result.allowance - 1);
      setImportExtra(result.importAllowance - 1);
    } catch (caught) {
      setError(errorText(caught instanceof Error ? caught.message : "操作失败"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="admin-card grid gap-3.5 p-5">
      <div>
        <h2 className="text-[15px] font-medium text-[var(--admin-text)]">
          {t("店铺导入导出额度")}
        </h2>
        <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--admin-muted)]">
          {t("导入、导出分别默认每月一次。额外次数仅对店铺当前月份有效。")}
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <label className="grid min-w-[160px] flex-1 gap-1.5 text-[12.5px] text-[var(--admin-text-2)]">
          {t("店铺编号")}
          <input
            className={input}
            value={shopCode}
            disabled={busy}
            onChange={(event) => {
              setShopCode(event.target.value);
              setStatus(undefined);
            }}
          />
        </label>
        <button
          type="button"
          className={button}
          disabled={busy || !shopCode.trim()}
          onClick={() => void request(false)}
        >
          {t("查询额度")}
        </button>
      </div>

      {status && (
        <div className="grid gap-3 rounded-xl bg-[var(--admin-bg)] p-3.5">
          <p className="text-[12.5px] text-[var(--admin-muted)] tabular-nums">
            <strong className="font-medium text-[var(--admin-text)]">
              {status.month}
            </strong>{" "}
            · {status.timeZone}
            <br />
            {t("已使用")}: {status.used} · {t("剩余")}: {status.remaining}
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1.5 text-[12.5px] text-[var(--admin-text-2)]">
              {t("当月额外导出次数")}
              <input
                className={input}
                type="number"
                min={0}
                max={100}
                value={extra}
                disabled={busy}
                onChange={(event) => setExtra(Number(event.target.value))}
              />
            </label>
            <label className="grid gap-1.5 text-[12.5px] text-[var(--admin-text-2)]">
              {t("当月额外导入次数")}
              <input
                className={input}
                type="number"
                min={0}
                max={100}
                value={importExtra}
                disabled={busy}
                onChange={(event) => setImportExtra(Number(event.target.value))}
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-[12.5px] text-[var(--admin-muted)] tabular-nums">
              {t("本月剩余导入次数")}: {status.importRemaining}
            </span>
            <button
              type="button"
              className={primary}
              disabled={
                busy ||
                !Number.isInteger(importExtra) ||
                importExtra < 0 ||
                importExtra > 100 ||
                !Number.isInteger(extra) ||
                extra < 0 ||
                extra > 100
              }
              onClick={() => void request(true)}
            >
              {t("保存额度")}
            </button>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="text-[13px] text-[var(--admin-fail)]">
          {error}
        </p>
      )}
    </section>
  );
}

function UserRow({
  user,
  onChanged,
}: {
  user: UserSummary;
  onChanged: () => void | Promise<void>;
}) {
  const { t, errorText } = useI18n();
  const { user: currentUser } = useAuth();
  const [role, setRole] = useState<User["role"]>(user.role);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const isCurrentUser = currentUser?.id === user.id;

  return (
    <tr>
      <td>
        <div className="min-w-0">
          <p className="font-medium text-[var(--admin-text)]">
            {user.displayName || user.username || user.id}
          </p>
          {user.username && (
            <p className="mt-0.5 text-[12px] text-[var(--admin-muted)]">@{user.username}</p>
          )}
          {isCurrentUser && (
            <p className="mt-1 text-[11.5px] text-[var(--admin-muted)]">
              {t("当前登录账号不能删除，请使用另一个管理员账号操作")}
            </p>
          )}
          {error && !deleting && (
            <p role="alert" className="mt-1 text-[12px] text-[var(--admin-fail)]">
              {errorText(error)}
            </p>
          )}
        </div>
      </td>
      <td className="whitespace-nowrap">
        <span className={`admin-badge ${user.role === "admin" ? "is-info" : ""}`}>
          {t(roleLabels[user.role])}
        </span>
      </td>
      <td className="whitespace-nowrap">
        <div className="flex items-center justify-end gap-1.5">
          <select
            className={`${input} !min-h-8 !w-auto !py-1 !text-[12.5px]`}
            disabled={busy}
            value={role}
            onChange={(event) => setRole(event.target.value as User["role"])}
          >
            {Object.entries(roleLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {t(label)}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={`${primary} !min-h-8 !px-3 !py-1 !text-[12.5px]`}
            disabled={busy || role === user.role}
            onClick={async () => {
              setBusy(true);
              setError("");
              try {
                await Api.setUserRole(user.id, role);
                await onChanged();
              } catch (caught) {
                setError(caught instanceof Error ? caught.message : "操作失败");
              } finally {
                setBusy(false);
              }
            }}
          >
            <UserCog size={14} aria-hidden="true" />
            {t("保存")}
          </button>
          <button
            type="button"
            className={`${buttonDanger} !min-h-8 !px-3 !py-1 !text-[12.5px]`}
            disabled={busy || isCurrentUser}
            onClick={() => {
              setError("");
              setDeleting(true);
            }}
          >
            <Trash2 size={14} aria-hidden="true" />
            {t("删除账号")}
          </button>
        </div>

        {deleting && (
          <Modal title="删除账号" dismissDisabled={busy} close={() => setDeleting(false)}>
            <div className="grid gap-4">
              <div>
                <p className="font-medium text-[var(--admin-text)]">
                  {user.displayName} · @{user.username}
                </p>
                <p className="mt-1 break-all font-mono text-xs text-[var(--admin-muted)]">
                  {user.id}
                </p>
              </div>
              <p className="text-sm leading-relaxed text-[var(--admin-text-2)]">
                {t("删除后无法恢复。该账号的登录资料、Passkey、卡片和店铺关联将被移除，下次 MuNET 登录会重新注册。")}
              </p>
              <p className="text-sm leading-relaxed text-[var(--admin-muted)]">
                {t("店铺、玩家账单和余额保留。已有其他负责人的店铺继续由其管理，无其他负责人的店铺由当前管理员接管。")}
              </p>
              {error && (
                <p role="alert" className="text-sm text-[var(--admin-fail)]">
                  {errorText(error)}
                </p>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={() => setDeleting(false)}
                >
                  {t("取消")}
                </button>
                <button
                  type="button"
                  className="focus-ring inline-flex min-h-9 items-center justify-center rounded-full bg-[var(--admin-fail)] px-4 py-1.5 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setError("");
                    try {
                      await Api.deleteUser(user.id);
                      setDeleting(false);
                      await onChanged();
                    } catch (caught) {
                      setError(caught instanceof Error ? caught.message : "操作失败");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {t(busy ? "正在删除…" : "确认删除账号")}
                </button>
              </div>
            </div>
          </Modal>
        )}
      </td>
    </tr>
  );
}

function BanForm({ onCreated }: { onCreated: () => void | Promise<void> }) {
  const { t } = useI18n();
  const [subjectType, setSubjectType] = useState<BanRecord["subjectType"]>("user");
  const [subjectValue, setSubjectValue] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await Api.createBan({ subjectType, subjectValue, reason });
      setSubjectValue("");
      setReason("");
      await onCreated();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="admin-card grid gap-3 p-5">
      <h2 className="flex items-center gap-2 text-[15px] font-medium text-[var(--admin-text)]">
        <ShieldCheck size={16} className="text-[var(--admin-nav-on-fg)]" aria-hidden="true" />
        {t("暂停使用")}
      </h2>
      <div className="grid gap-2.5">
        <select
          className={input}
          value={subjectType}
          onChange={(event) =>
            setSubjectType(event.target.value as BanRecord["subjectType"])
          }
        >
          {Object.entries(banLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {t(label)}
            </option>
          ))}
        </select>
        <input
          className={input}
          placeholder={t("对象标识")}
          value={subjectValue}
          onChange={(event) => setSubjectValue(event.target.value)}
          required
        />
        <input
          className={input}
          placeholder={t("原因")}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          required
        />
        <button type="submit" className={`${primary} mt-1 justify-self-start`} disabled={busy}>
          {t("添加")}
        </button>
      </div>
    </form>
  );
}
