import { DoorManagement } from "./DoorManagement";
import { useMerchant } from "./shared";
import { useCallback, useEffect, useState } from "react";
import {
  Battery,
  BatteryWarning,
  ChevronDown,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldCheck,
  Unlock,
  Wifi,
} from "lucide-react";
import {
  Api,
  ApiError,
  type DoorPassageModeConfig,
  type DoorSummary,
  type Resource,
  type TTLockGateway,
  type TTLockRecordView,
} from "../../api";
import { useI18n } from "../../i18n";
import {
  button,
  buttonQuiet,
  date,
  input,
  staffMessage,
  useCopy,
} from "./shared";

const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7] as const;
const WEEKDAY_LABELS: Readonly<Record<number, string>> = {
  1: "周一",
  2: "周二",
  3: "周三",
  4: "周四",
  5: "周五",
  6: "周六",
  7: "周日",
};

function minutesToTime(minutes: number | null | undefined, fallback: string): string {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return fallback;
  const clamped = Math.max(0, Math.min(1439, Math.trunc(minutes)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, "0");
  const mm = String(clamped % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function timeToMinutes(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const hours = Number(match[1]);
  const mins = Number(match[2]);
  if (hours < 0 || hours > 23 || mins < 0 || mins > 59) return null;
  return hours * 60 + mins;
}

function extractRetrySeconds(error: unknown): number | null {
  if (!(error instanceof ApiError) || !error.details || typeof error.details !== "object") {
    return null;
  }
  const raw = (error.details as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? Math.ceil(raw)
    : null;
}

type DoorRecordsPage = {
  records: TTLockRecordView[];
  pageNo: number;
  pageSize: number;
  pages: number;
  total: number;
};

export function DoorControls({
  device,
  actionNames,
  busy,
  disabled,
  onSendAction,
  onSummaryChange,
  onChanged,
}: {
  device: Resource;
  actionNames: string[];
  busy: string;
  disabled: boolean;
  onSendAction: (
    action: string,
    extra?: Record<string, unknown>,
  ) => Promise<{ temporaryPassword?: string } | null>;
  onSummaryChange?: (summary: DoorSummary | null) => void;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const { can } = useMerchant();
  const canManageDoor = can("resources.manage");
  const [advancedPassage, setAdvancedPassage] = useState(false);
  const [copyState, copy] = useCopy();

  const [configured, setConfigured] = useState(true);
  const [summary, setSummary] = useState<DoorSummary | null>(device.door ?? null);
  const [gateways, setGateways] = useState<TTLockGateway[]>([]);
  const [cloudError, setCloudError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [refreshing, setRefreshing] = useState<"" | "cloud" | "battery" | "open_state">("");
  const [batteryCooldown, setBatteryCooldown] = useState(0);
  const [openStateCooldown, setOpenStateCooldown] = useState(0);
  const [tempCode, setTempCode] = useState("");

  // Passage mode draft
  const [pmEnabled, setPmEnabled] = useState(device.door?.passageMode?.enabled ?? false);
  const [pmAllDay, setPmAllDay] = useState(device.door?.passageMode?.isAllDay ?? true);
  const [pmStart, setPmStart] = useState(minutesToTime(device.door?.passageMode?.startMinutes, "09:00"));
  const [pmEnd, setPmEnd] = useState(minutesToTime(device.door?.passageMode?.endMinutes, "22:00"));
  const [pmDays, setPmDays] = useState<number[]>(
    device.door?.passageMode?.weekDays?.length
      ? device.door.passageMode.weekDays
      : [...ALL_DAYS],
  );
  const [pmError, setPmError] = useState("");

  // Lazy-loaded records
  const [recordsOpen, setRecordsOpen] = useState(false);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [recordsError, setRecordsError] = useState("");
  const [recordsPage, setRecordsPage] = useState<DoorRecordsPage | null>(null);

  const applySummary = useCallback(
    (next: DoorSummary | null) => {
      setSummary(next);
      onSummaryChange?.(next);
      if (next?.passageMode) {
        setPmEnabled(next.passageMode.enabled);
        setPmAllDay(next.passageMode.isAllDay);
        setPmStart(minutesToTime(next.passageMode.startMinutes, "09:00"));
        setPmEnd(minutesToTime(next.passageMode.endMinutes, "22:00"));
        setPmDays(next.passageMode.weekDays.length ? next.passageMode.weekDays : [...ALL_DAYS]);
      }
    },
    [onSummaryChange],
  );

  // Sync cloud details when modal opens (cloud cache / gateway / passage config only; never BLE polling)
  useEffect(() => {
    let active = true;
    setSummary(device.door ?? null);
    setGateways([]);
    setCloudError("");
    setRefreshError("");
    setTempCode("");
    setRecordsPage(null);
    setRecordsError("");
    void Api
      .doorSummary(device.id, { sync: "cloud" })
      .then((res) => {
        if (!active) return;
        setConfigured(res.configured);
        setGateways(res.gateways);
        setCloudError(res.cloudError ?? "");
        applySummary(res.summary);
      })
      .catch((err) => {
        if (!active) return;
        setCloudError(err instanceof Error ? staffMessage(err) : t("无法读取门锁状态"));
      });
    return () => {
      active = false;
    };
    // Re-sync cloud summary only when switching to another door resource, not on every parent poll reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device.id]);

  useEffect(() => {
    if (batteryCooldown <= 0) return;
    const id = window.setInterval(() => {
      setBatteryCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(id);
  }, [batteryCooldown]);

  useEffect(() => {
    if (openStateCooldown <= 0) return;
    const id = window.setInterval(() => {
      setOpenStateCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(id);
  }, [openStateCooldown]);

  async function handleRefresh(mode: "cloud" | "battery" | "open_state") {
    if (disabled || refreshing) return;
    setRefreshing(mode);
    setRefreshError("");
    setCloudError("");
    try {
      const res = await Api.doorRefresh(device.id, mode);
      if (res.gateways) setGateways(res.gateways);
      if (res.cloudError) setCloudError(res.cloudError);
      applySummary(res.summary);
      onChanged();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === "TTLOCK_BATTERY_COOLDOWN") {
          setBatteryCooldown(extractRetrySeconds(err) ?? 60);
        } else if (err.code === "TTLOCK_OPEN_STATE_COOLDOWN") {
          setOpenStateCooldown(extractRetrySeconds(err) ?? 15);
        }
      }
      setRefreshError(err instanceof Error ? staffMessage(err) : t("门锁刷新失败"));
    } finally {
      setRefreshing("");
    }
  }

  async function loadRecords(pageNo = 1) {
    if (recordsLoading) return;
    setRecordsLoading(true);
    setRecordsError("");
    try {
      const res = await Api.doorRecords(device.id, { pageNo, pageSize: 15, days: 7 });
      setRecordsPage(res);
    } catch (err) {
      setRecordsError(err instanceof Error ? staffMessage(err) : t("读取门锁开锁记录失败"));
    } finally {
      setRecordsLoading(false);
    }
  }

  async function handleDoorAction(action: string) {
    setRefreshError("");
    const res = await onSendAction(action);
    if (res?.temporaryPassword) {
      setTempCode(res.temporaryPassword);
    }
  }

  async function savePassageMode() {
    setPmError("");
    let startMinutes: number | null = null;
    let endMinutes: number | null = null;
    if (pmEnabled && !pmAllDay) {
      startMinutes = timeToMinutes(pmStart);
      endMinutes = timeToMinutes(pmEnd);
      if (startMinutes === null || endMinutes === null || endMinutes <= startMinutes) {
        setPmError(t("结束时间须晚于开始时间"));
        return;
      }
    }
    const payload: DoorPassageModeConfig = {
      enabled: pmEnabled,
      isAllDay: pmAllDay,
      startMinutes,
      endMinutes,
      weekDays: pmDays.length ? pmDays : [...ALL_DAYS],
    };
    const res = await onSendAction("door.passage_mode", { passageMode: payload });
    if (res) {
      if (summary) {
        applySummary({ ...summary, passageMode: payload });
      }
    }
  }

  const noGateway = summary?.hasGateway === false;
  const remoteDisabledByFeature = summary?.features?.remoteUnlock === false;
  const passageDisabledByFeature = summary?.features?.passageMode === false;
  const gatewayBlocked = !configured || noGateway;

  const hasUnlock = actionNames.includes("door.unlock");
  const hasLock = actionNames.includes("door.lock");
  const hasTempPwd = actionNames.includes("door.open");
  const hasPassage = actionNames.includes("door.passage_mode");

  const openStateLabel =
    summary?.openState === "locked"
      ? t("已上锁")
      : summary?.openState === "unlocked"
        ? t("未上锁（开启）")
        : t("未知");

  const onlineGateways = gateways.filter((g) => g.isOnline);
  const offlineGateways = gateways.filter((g) => !g.isOnline);

  return (
    <div className="grid gap-3.5">
      {!configured && (
        <p className="rounded-lg border border-coral/25 bg-coral/[0.06] px-3 py-2 text-xs text-coral">
          {t("当前店铺尚未配置 TTLock 账号凭据，请在「设置 → 设备与连接」中完成配置。")}
        </p>
      )}

      {/* Primary Control Actions */}
      <div className="flex flex-wrap gap-2">
        {hasUnlock && (
          <button
            type="button"
            className={`${button} min-h-10 flex-1 justify-center`}
            disabled={disabled || !!busy || gatewayBlocked || remoteDisabledByFeature}
            title={
              noGateway
                ? t("需要已绑定在线网关才能远程开锁")
                : remoteDisabledByFeature
                  ? t("请在通通锁 App 门锁设置中开启「远程开锁」")
                  : undefined
            }
            onClick={() => void handleDoorAction("door.unlock")}
          >
            <Unlock size={15} aria-hidden="true" />
            {t(busy === "door.unlock" ? "开锁中…" : "远程开锁")}
          </button>
        )}
        {hasLock && (
          <button
            type="button"
            className={`${button} min-h-10 flex-1 justify-center`}
            disabled={disabled || !!busy || gatewayBlocked || remoteDisabledByFeature}
            title={
              noGateway
                ? t("需要已绑定在线网关才能远程闭锁")
                : remoteDisabledByFeature
                  ? t("请在通通锁 App 门锁设置中开启「远程开锁」")
                  : undefined
            }
            onClick={() => void handleDoorAction("door.lock")}
          >
            <Lock size={15} aria-hidden="true" />
            {t(busy === "door.lock" ? "闭锁中…" : "远程闭锁")}
          </button>
        )}
        {hasTempPwd && (
          <button
            type="button"
            className={`${button} min-h-10 flex-1 justify-center`}
            disabled={disabled || !!busy || !configured}
            onClick={() => void handleDoorAction("door.open")}
          >
            <KeyRound size={15} aria-hidden="true" />
            {t(busy === "door.open" ? "生成中…" : "临时密码")}
          </button>
        )}
      </div>

      {tempCode && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-mint/25 bg-mint/[0.06] px-3 py-2 text-xs">
          <div className="min-w-0">
            <span className="text-ink/60">{t("3 分钟临时开门密码")}</span>{" "}
            <span className="select-all font-mono text-sm font-semibold tracking-wider text-ink">
              {tempCode}
            </span>
          </div>
          <button
            type="button"
            className={`${buttonQuiet} min-h-7 px-2 text-xs`}
            onClick={() => copy(tempCode)}
          >
            {t(copyState === "copied" ? "已复制" : "复制")}
          </button>
        </div>
      )}

      {(noGateway || remoteDisabledByFeature) && configured && (
        <p className="text-xs text-ink/55">
          {noGateway
            ? t("该门锁未绑定网关，仅可生成临时密码；绑定 TTLock 网关后可使用远程开关、锁舌查询及常开模式。")
            : t("检测到门锁特性未开启「远程开锁」，请在通通锁 App 门锁设置中开启后再试。")}
        </p>
      )}

      {/* Status & Cooldown-Guarded Refresh Strip */}
      <div className="grid gap-2 rounded-xl border border-ink/10 bg-ink/[0.02] p-3 text-xs">
        <div className="grid gap-2.5 sm:grid-cols-2">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-ink/60">
                {summary?.lowBattery ? (
                  <BatteryWarning size={14} className="text-coral" aria-hidden="true" />
                ) : (
                  <Battery size={14} className="text-ink/50" aria-hidden="true" />
                )}
                <span>{t("门锁电量")}</span>
              </div>
              <div className="mt-0.5 flex items-center gap-1.5">
                <span className={`font-semibold tabular-nums ${summary?.lowBattery ? "text-coral" : "text-ink"}`}>
                  {summary?.electricQuantity !== null && summary?.electricQuantity !== undefined
                    ? `${summary.electricQuantity}%`
                    : t("未知")}
                </span>
                {summary?.lowBattery && (
                  <span className="rounded-full bg-coral/10 px-1.5 py-0.5 text-[10px] font-medium text-coral">
                    {t("低电量")}
                  </span>
                )}
              </div>
              {summary?.electricUpdatedAt && (
                <div className="mt-0.5 text-[11px] text-ink/45 tabular-nums">
                  {date(summary.electricUpdatedAt)}
                </div>
              )}
            </div>
            <button
              type="button"
              className={`${button} min-h-8 shrink-0 px-2.5 text-xs`}
              disabled={disabled || !!refreshing || !configured || batteryCooldown > 0}
              onClick={() => void handleRefresh("battery")}
            >
              {refreshing === "battery"
                ? t("读取中…")
                : batteryCooldown > 0
                  ? t("{seconds}s 后可测", { seconds: batteryCooldown })
                  : t("实时读取电量")}
            </button>
          </div>

          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-ink/60">
                <ShieldCheck size={14} className="text-ink/50" aria-hidden="true" />
                <span>{t("锁舌状态")}</span>
              </div>
              <div className="mt-0.5 font-semibold text-ink">{openStateLabel}</div>
              {summary?.openStateUpdatedAt && (
                <div className="mt-0.5 text-[11px] text-ink/45 tabular-nums">
                  {date(summary.openStateUpdatedAt)}
                </div>
              )}
            </div>
            <button
              type="button"
              className={`${button} min-h-8 shrink-0 px-2.5 text-xs`}
              disabled={disabled || !!refreshing || gatewayBlocked || openStateCooldown > 0}
              onClick={() => void handleRefresh("open_state")}
            >
              {refreshing === "open_state"
                ? t("查询中…")
                : openStateCooldown > 0
                  ? t("{seconds}s 后可查", { seconds: openStateCooldown })
                  : t("查询锁舌状态")}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink/[0.08] pt-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-ink/60">
            <Wifi size={13} className="shrink-0" aria-hidden="true" />
            <span>
              {summary?.hasGateway === true
                ? t("已绑定网关")
                : summary?.hasGateway === false
                  ? t("未绑定网关")
                  : t("网关未知")}
            </span>
            {gateways.length > 0 && (
              <span className="truncate text-[11px] text-ink/50">
                {onlineGateways.length > 0
                  ? `${onlineGateways.map((g) => g.gatewayName || g.gatewayMac).join("、")} (${t("在线")})`
                  : `${offlineGateways.map((g) => g.gatewayName || g.gatewayMac).join("、")} (${t("离线")})`}
              </span>
            )}
            {(summary?.modelNum || summary?.firmwareRevision) && (
              <span className="font-mono text-[11px] text-ink/45">
                {[summary.modelNum, summary.firmwareRevision].filter(Boolean).join(" · ")}
              </span>
            )}
          </div>
          <button
            type="button"
            className={`${buttonQuiet} min-h-7 shrink-0 px-2 text-xs`}
            disabled={disabled || !!refreshing || !configured}
            onClick={() => void handleRefresh("cloud")}
          >
            <RefreshCw size={12} className={refreshing === "cloud" ? "animate-spin" : ""} aria-hidden="true" />
            {t(refreshing === "cloud" ? "同步中…" : "同步云端详情")}
          </button>
        </div>

        {(cloudError || refreshError) && (
          <p role="alert" className="text-xs text-coral">
            {refreshError || cloudError}
          </p>
        )}
      </div>

      {/* Passage Mode Configuration */}
      {hasPassage && !advancedPassage && !summary?.passageMode?.advanced && (
        <div className="grid gap-2.5 rounded-xl border border-ink/10 p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-2.5 font-medium text-ink">
              <input
                type="checkbox"
                role="switch"
                className="admin-switch"
                checked={pmEnabled}
                disabled={disabled || !!busy || gatewayBlocked || passageDisabledByFeature}
                onChange={(e) => {
                  setPmEnabled(e.target.checked);
                  setPmError("");
                }}
              />
              <span>{t("常开模式")}</span>
            </label>
            <button
              type="button"
              className={`${button} min-h-8 px-3 text-xs`}
              disabled={disabled || !!busy || gatewayBlocked || passageDisabledByFeature}
              onClick={() => void savePassageMode()}
            >
              {t(busy === "door.passage_mode" ? "保存中…" : "保存常开设置")}
            </button>
          </div>
          {passageDisabledByFeature && (
            <p className="text-[11px] text-ink/50">{t("当前门锁固件未声明支持常开模式。")}</p>
          )}
          {pmEnabled && !passageDisabledByFeature && (
            <div className="grid gap-2.5 border-t border-ink/[0.08] pt-2.5">
              <label className="flex cursor-pointer items-center gap-2.5 text-ink/80">
                <input
                  type="checkbox"
                  role="switch"
                  className="admin-switch"
                  checked={pmAllDay}
                  disabled={disabled || !!busy}
                  onChange={(e) => {
                    setPmAllDay(e.target.checked);
                    setPmError("");
                  }}
                />
                <span>{t("全天常开")}</span>
              </label>
              {!pmAllDay && (
                <div className="grid grid-cols-2 gap-2">
                  <label className="grid gap-1 text-[11px] text-ink/60">
                    {t("开始时间")}
                    <input
                      type="time"
                      className={`${input} min-h-8 px-2 py-1 text-xs`}
                      value={pmStart}
                      disabled={disabled || !!busy}
                      onChange={(e) => {
                        setPmStart(e.target.value);
                        setPmError("");
                      }}
                    />
                  </label>
                  <label className="grid gap-1 text-[11px] text-ink/60">
                    {t("结束时间")}
                    <input
                      type="time"
                      className={`${input} min-h-8 px-2 py-1 text-xs`}
                      value={pmEnd}
                      disabled={disabled || !!busy}
                      onChange={(e) => {
                        setPmEnd(e.target.value);
                        setPmError("");
                      }}
                    />
                  </label>
                </div>
              )}
              <div className="flex flex-wrap gap-1.5">
                {ALL_DAYS.map((day) => {
                  const selected = pmDays.includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      disabled={disabled || !!busy}
                      onClick={() => {
                        setPmDays((prev) =>
                          prev.includes(day)
                            ? prev.filter((d) => d !== day)
                            : [...prev, day].sort((a, b) => a - b),
                        );
                      }}
                      className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                        selected
                          ? "bg-mint text-white"
                          : "bg-ink/[0.06] text-ink/65 hover:bg-ink/10"
                      }`}
                    >
                      {t(WEEKDAY_LABELS[day] ?? String(day))}
                    </button>
                  );
                })}
              </div>
              {pmError && <p className="text-xs text-coral">{pmError}</p>}
            </div>
          )}
        </div>
      )}

      {/* Lazy-Loaded Lock Open Records */}
      <details
        open={recordsOpen}
        onToggle={(e) => {
          const next = e.currentTarget.open;
          setRecordsOpen(next);
          if (next && recordsPage === null && !recordsLoading) {
            void loadRecords(1);
          }
        }}
        className="rounded-xl border border-ink/10 p-3 text-xs"
      >
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-medium text-ink">
          <span className="flex items-center gap-1.5">
            <ChevronDown
              size={14}
              className={`transition-transform ${recordsOpen ? "rotate-180" : ""}`}
              aria-hidden="true"
            />
            {t("近期开锁记录（近 7 天）")}
          </span>
          {recordsPage && (
            <span className="text-[11px] font-normal tabular-nums text-ink/50">
              {t("{count} 条", { count: recordsPage.total })}
            </span>
          )}
        </summary>

        <div className="mt-2.5 grid gap-2 border-t border-ink/[0.08] pt-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-ink/50">
              {t("仅在展开或刷新时从 TTLock 云端读取，不展示键盘密码明文。")}
            </span>
            <button
              type="button"
              className={`${buttonQuiet} min-h-7 shrink-0 px-2 text-xs`}
              disabled={recordsLoading || !configured}
              onClick={() => void loadRecords(recordsPage?.pageNo ?? 1)}
            >
              <RefreshCw size={12} className={recordsLoading ? "animate-spin" : ""} aria-hidden="true" />
              {t(recordsLoading ? "读取中…" : "刷新")}
            </button>
          </div>

          {recordsError && <p className="text-xs text-coral">{recordsError}</p>}

          {!recordsLoading && !recordsError && recordsPage && recordsPage.records.length === 0 && (
            <p className="py-2 text-center text-ink/50">{t("近 7 天暂无开锁记录")}</p>
          )}

          {recordsPage && recordsPage.records.length > 0 && (
            <ul className="divide-y divide-ink/[0.08]">
              {recordsPage.records.map((rec, index) => (
                <li
                  key={`${rec.recordId ?? "row"}-${rec.lockDate}-${index}`}
                  className="flex flex-wrap items-center justify-between gap-2 py-1.5"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-ink">{rec.recordTypeLabel}</span>
                      {rec.username && (
                        <span className="truncate text-ink/60">· {rec.username}</span>
                      )}
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                          rec.success
                            ? "bg-emerald-500/10 text-[#23815d] dark:text-emerald-400"
                            : "bg-coral/10 text-coral"
                        }`}
                      >
                        {t(rec.success ? "成功" : "失败")}
                      </span>
                    </div>
                    <div className="mt-0.5 text-[11px] text-ink/45 tabular-nums">
                      {date(rec.lockAt)}
                    </div>
                  </div>
                  {rec.electricQuantity !== null && (
                    <span className="shrink-0 tabular-nums text-[11px] text-ink/55">
                      {rec.electricQuantity}%
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}

          {recordsPage && recordsPage.pages > 1 && (
            <div className="flex items-center justify-between gap-2 pt-1">
              <button
                type="button"
                className={`${buttonQuiet} min-h-7 px-2 text-xs`}
                disabled={recordsLoading || recordsPage.pageNo <= 1}
                onClick={() => void loadRecords(recordsPage.pageNo - 1)}
              >
                {t("上一页")}
              </button>
              <span className="tabular-nums text-[11px] text-ink/50">
                {recordsPage.pageNo} / {recordsPage.pages}
              </span>
              <button
                type="button"
                className={`${buttonQuiet} min-h-7 px-2 text-xs`}
                disabled={recordsLoading || recordsPage.pageNo >= recordsPage.pages}
                onClick={() => void loadRecords(recordsPage.pageNo + 1)}
              >
                {t("下一页")}
              </button>
            </div>
          )}
        </div>
      </details>
      {(advancedPassage || summary?.passageMode?.advanced) && <p className="text-xs text-ink/55">{t("门锁已设置多个常开时段或自动开锁，请在更多远程功能中查询和修改。")}</p>}
      {canManageDoor && (
      <DoorManagement key={device.id} deviceId={device.id} disabled={disabled || !!busy} onChanged={(command) => {
        if (command === "passage.set") setAdvancedPassage(true);
        onChanged();
        if (command === "passage.set" || command.startsWith("lock.") || command.startsWith("setting.")) void handleRefresh("cloud");
      }} />
      )}
    </div>
  );
}
