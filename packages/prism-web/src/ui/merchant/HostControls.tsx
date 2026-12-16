import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Camera,
  CloudDownload,
  Download,
  Folder,
  Gamepad2,
  Keyboard,
  ListTodo,
  Monitor,
  PackageOpen,
  Play,
  Power,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Terminal,
  X,
} from "lucide-react";
import {
  Api,
  type HostArchiveTask,
  type HostCommandInput,
  type HostDownloadInspectResult,
  type HostDownloadTask,
  type HostPowerShellResult,
  type HostStatus,
  type HostUpdateSource,
  type Resource,
} from "../../api";
import { useI18n } from "../../i18n";
import { HostFileManager } from "./HostFileManager";
import { HostTaskCenter } from "./HostTaskCenter";
import { button, buttonQuiet, input, primary } from "./shared";

const TCAPTCHA_SCRIPT_URL = "https://captcha.gtimg.com/TCaptcha.js";

type HostTab = "tasks" | "control" | "files" | "downloads" | "terminal";

type TencentCaptchaResult = {
  ret: number;
  ticket?: string;
  randstr?: string;
  errorCode?: number;
  errorMessage?: string;
};

type TencentCaptchaWindow = Window & {
  TencentCaptcha?: new (
    appId: string,
    callback: (res: TencentCaptchaResult) => void,
  ) => { show: () => void };
};

let tcaptchaPromise: Promise<NonNullable<TencentCaptchaWindow["TencentCaptcha"]>> | null = null;

function loadTencentCaptcha(): Promise<NonNullable<TencentCaptchaWindow["TencentCaptcha"]>> {
  const win = window as TencentCaptchaWindow;
  if (win.TencentCaptcha) return Promise.resolve(win.TencentCaptcha);
  if (tcaptchaPromise) return tcaptchaPromise;
  tcaptchaPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${TCAPTCHA_SCRIPT_URL}"]`);
    const onLoad = () => {
      if (win.TencentCaptcha) {
        resolve(win.TencentCaptcha);
      } else {
        tcaptchaPromise = null;
        reject(new Error("TCaptcha unavailable"));
      }
    };
    const onError = () => {
      tcaptchaPromise = null;
      reject(new Error("TCaptcha script failed"));
    };
    if (existing) {
      existing.addEventListener("load", onLoad, { once: true });
      existing.addEventListener("error", onError, { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = TCAPTCHA_SCRIPT_URL;
    script.async = true;
    script.onload = onLoad;
    script.onerror = onError;
    document.head.appendChild(script);
  });
  return tcaptchaPromise;
}

function joinChildPath(dir: string, name: string): string {
  const clean = dir.trim().replace(/[\\/]+$/, "");
  const sep = clean.includes("/") && !clean.includes("\\") ? "/" : "\\";
  return `${clean}${sep}${name.trim()}`;
}

function isExtractableArchive(name: string): boolean {
  return /\.(opt|app|zip|7z)$/i.test(name.trim());
}

function isExecutableFile(name: string): boolean {
  return /\.exe$/i.test(name.trim());
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}


/**
 * Remote host operations for a resource bound to a PRiSM Launcher node:
 * structured into a persistent status/update bar and three focused tabs
 * (Control & Screen, Files, and PowerShell).
 */
export function HostControls({
  device,
  disabled,
  onChanged,
  embedded = false,
}: {
  device: Resource;
  disabled: boolean;
  onChanged?: () => void;
  /** True when mounted edge-to-edge inside the multi-pane ResourceActionsModal. */
  embedded?: boolean;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<HostTab>("control");
  const [maintenanceEntry, setMaintenanceEntry] = useState<HTMLSpanElement | null>(null);
  const [status, setStatus] = useState<HostStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [textInput, setTextInput] = useState("");
  const [customKey, setCustomKey] = useState("");
  const [screenshot, setScreenshot] = useState<{ src: string; at: string; width?: number; height?: number } | null>(null);
  const [monitors, setMonitors] = useState<Array<{ index: number; name: string; primary: boolean; width: number; height: number }>>([]);
  const [selectedMonitor, setSelectedMonitor] = useState<number | null>(null);
  const [confirmPower, setConfirmPower] = useState<"reboot" | "shutdown" | null>(null);

  // File manager shared state (managed by HostFileManager)
  const allowedRoots = status?.config?.allowedRoots ?? [];
  const defaultRoot = allowedRoots[0] ?? "C:\\";
  const [fsPath, setFsPath] = useState("");
  const [filesMounted, setFilesMounted] = useState(false);
  const [fileIndicator, setFileIndicator] = useState({ dirty: false, arcActive: false, arcAwaitingConfirm: false });
  const [pendingExtractPath, setPendingExtractPath] = useState<string | null>(null);

  // PowerShell terminal state
  const [psScript, setPsScript] = useState("");
  const [psCwd, setPsCwd] = useState("");
  const [psTimeoutMs, setPsTimeoutMs] = useState(15_000);
  const [psShell, setPsShell] = useState<"powershell" | "pwsh">("powershell");
  const [psResult, setPsResult] = useState<HostPowerShellResult | null>(null);

  // Remote download state (QQ Flash Transfer + direct HTTPS)
  const [dlSource, setDlSource] = useState("");
  const [dlDestDir, setDlDestDir] = useState("");
  const [dlInspect, setDlInspect] = useState<HostDownloadInspectResult | null>(null);
  const [dlSelectedIds, setDlSelectedIds] = useState<string[]>([]);
  const [dlConflict, setDlConflict] = useState<"skip" | "overwrite">("skip");
  const [dlCustomName, setDlCustomName] = useState("");
  const [dlTask, setDlTask] = useState<HostDownloadTask | null>(null);
  const [dlCaptchaLoading, setDlCaptchaLoading] = useState(false);

  const [arcTask, setArcTask] = useState<HostArchiveTask | null>(null);

  // Update source & manual update panel state
  const [updateOpen, setUpdateOpen] = useState(false);
  const [updateSourceSaving, setUpdateSourceSaving] = useState(false);
  const [updateMode, setUpdateMode] = useState<HostUpdateSource["mode"]>(
    device.host?.updateSource?.mode ?? "platform",
  );
  const [updatePrefix, setUpdatePrefix] = useState(
    device.host?.updateSource?.mode === "mirror" ? device.host.updateSource.prefix : "",
  );
  const [updateManifestUrl, setUpdateManifestUrl] = useState(
    device.host?.updateSource?.mode === "custom" ? device.host.updateSource.manifestUrl : "",
  );
  const [manualMode, setManualMode] = useState<"url" | "path">("url");
  const [manualUrl, setManualUrl] = useState("");
  const [manualPath, setManualPath] = useState("");
  const [manualSha256, setManualSha256] = useState("");
  const [manualForce, setManualForce] = useState(false);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const next = await Api.hostStatus(device.id);
      setStatus(next);
      if (next.config) {
        const src = next.config.updateSource;
        setUpdateMode(src?.mode ?? "platform");
        setUpdatePrefix(src?.mode === "mirror" ? src.prefix : "");
        setUpdateManifestUrl(src?.mode === "custom" ? src.manifestUrl : "");
      }
      const fallbackDir = next.config?.allowedRoots?.[0] || "C:\\";
      setFsPath((prev) => prev || fallbackDir);
      setDlDestDir((prev) => prev || fallbackDir);
      if (next.online) {
        const [dlRes, arcRes] = await Promise.all([
          Api.hostDownloadStatus(device.id).catch(() => null),
          Api.hostArchiveStatus(device.id).catch(() => null),
        ]);
        if (dlRes?.ok && dlRes.task) setDlTask(dlRes.task);
        if (arcRes?.ok && arcRes.task) setArcTask(arcRes.task);
      }
    } catch {
      // Keep last known status.
    } finally {
      setLoading(false);
    }
  }, [device.id]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (tab === "files") setFilesMounted(true);
  }, [tab]);

  const programs = status?.config?.programs ?? device.host?.programs ?? [];
  const runningName = status?.program ? programs.find((prog) => prog.name === status.program)?.title || status.program : null;
  const online = status?.online;
  const offline = online === false;

  async function run(label: string, command: HostCommandInput): Promise<Record<string, unknown> | null> {
    if (busy) return null;
    setBusy(label);
    setError("");
    setMessage("");
    setConfirmPower(null);
    try {
      const res = await Api.hostCommand(device.id, command);
      if (!res.ok) {
        setError(res.error ?? t("指令执行失败"));
        return null;
      }
      if (command.action === "update.check") {
        const updateStatus = res.result?.status;
        setMessage(
          t(
            updateStatus === "pending"
              ? "新版已下载，下次启动生效"
              : updateStatus === "checking"
                ? "正在后台检查更新，请稍后再查"
                : "已是最新版本",
          ),
        );
      } else if (command.action === "update.apply") {
        const version = typeof res.result?.version === "string" ? res.result.version : "";
        setMessage(
          version
            ? t("新版 v{version} 已校验并写入，下次启动生效", { version })
            : t("新版已校验并写入，下次启动生效"),
        );
        void loadStatus();
      } else if (command.action === "screenshot") {
        const mime = typeof res.result?.mime === "string" ? res.result.mime : "image/jpeg";
        const data = typeof res.result?.data === "string" ? res.result.data : "";
        if (Array.isArray(res.result?.monitors)) {
          const parsed = (res.result.monitors as Array<Record<string, unknown>>)
            .filter((m) => typeof m.index === "number" && typeof m.width === "number" && typeof m.height === "number")
            .map((m) => ({
              index: m.index as number,
              name: typeof m.name === "string" ? m.name : `DISPLAY${(m.index as number) + 1}`,
              primary: m.primary === true,
              width: m.width as number,
              height: m.height as number,
            }));
          setMonitors(parsed);
        }
        if (data) {
          setScreenshot({
            src: `data:${mime};base64,${data}`,
            at: new Date().toLocaleTimeString(),
            width: typeof res.result?.width === "number" ? res.result.width : undefined,
            height: typeof res.result?.height === "number" ? res.result.height : undefined,
          });
          setMessage(t("截屏已更新"));
        } else {
          setError(t("未收到截屏数据"));
        }
      } else if (
        !command.action.startsWith("fs.") &&
        !command.action.startsWith("download.") &&
        !command.action.startsWith("archive.") &&
        command.action !== "powershell"
      ) {
        setMessage(t("已发送"));
        if (command.action === "text") setTextInput("");
        if (command.action === "switch") void loadStatus();
      }
      onChanged?.();
      return res.result ?? {};
    } catch (e) {
      setError(e instanceof Error ? e.message : t("指令执行失败"));
      return null;
    } finally {
      setBusy("");
    }
  }

  async function executePowerShell() {
    const script = psScript.trim();
    if (!script) return;
    const result = await run("powershell", {
      action: "powershell",
      script,
      ...(psCwd.trim() ? { cwd: psCwd.trim() } : {}),
      timeoutMs: psTimeoutMs,
      shell: psShell,
    });
    if (result) {
      setPsResult({
        stdout: typeof result.stdout === "string" ? result.stdout : "",
        stderr: typeof result.stderr === "string" ? result.stderr : "",
        exitCode: typeof result.exitCode === "number" ? result.exitCode : null,
        timedOut: result.timedOut === true,
        durationMs: typeof result.durationMs === "number" ? result.durationMs : 0,
        stdoutTruncated: result.stdoutTruncated === true,
        stderrTruncated: result.stderrTruncated === true,
      });
    }
  }

  const dlActive = dlTask?.status === "downloading" || dlTask?.status === "captcha_required";
  const arcActive = fileIndicator.arcActive;
  const arcAwaitingConfirm = fileIndicator.arcAwaitingConfirm;

  function openArchiveExtract(filePath: string) {
    setPendingExtractPath(filePath);
    setFilesMounted(true);
    setTab("files");
  }

  function openManualUpdatePath(filePath: string) {
    setManualMode("path");
    setManualPath(filePath);
    setUpdateOpen(true);
  }

  async function saveUpdateSource() {
    if (disabled || updateSourceSaving) return;
    setError("");
    setMessage("");
    let updateSource: HostUpdateSource;
    if (updateMode === "mirror") {
      const prefix = updatePrefix.trim();
      let valid = false;
      try { valid = new URL(prefix).protocol === "https:"; } catch { valid = false; }
      if (!valid) {
        setError(t("请填写有效的 HTTPS 镜像前缀"));
        return;
      }
      updateSource = { mode: "mirror", prefix };
    } else if (updateMode === "custom") {
      const manifestUrl = updateManifestUrl.trim();
      let valid = false;
      try { valid = new URL(manifestUrl).protocol === "https:"; } catch { valid = false; }
      if (!valid) {
        setError(t("请填写有效的 HTTPS 清单地址"));
        return;
      }
      updateSource = { mode: "custom", manifestUrl };
    } else {
      updateSource = { mode: updateMode };
    }

    const effectivePrograms = status?.config?.programs ?? device.host?.programs ?? [];
    const effectiveDefault =
      status?.config ? status.config.default : (device.host?.defaultProgram ?? null);
    const effectiveRoots = status?.config?.allowedRoots ?? device.host?.allowedRoots;
    const nodeId = status?.nodeId ?? device.host?.nodeId ?? undefined;

    setUpdateSourceSaving(true);
    try {
      await Api.hostConfigUpdate(device.id, {
        ...(nodeId ? { nodeId } : {}),
        defaultProgram: effectiveDefault,
        programs: effectivePrograms,
        ...(effectiveRoots?.length ? { allowedRoots: effectiveRoots } : {}),
        updateSource,
      });
      setMessage(t("更新源已保存并同步到机台"));
      await loadStatus();
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("指令执行失败"));
    } finally {
      setUpdateSourceSaving(false);
    }
  }

  async function applyManualUpdate() {
    if (disabled || offline || !!busy) return;
    setError("");
    setMessage("");
    const sha = manualSha256.trim();
    if (sha && !/^[0-9a-fA-F]{64}$/.test(sha)) {
      setError(t("SHA-256 须为 64 位十六进制字符"));
      return;
    }
    if (manualMode === "url") {
      const url = manualUrl.trim();
      let valid = false;
      try { valid = new URL(url).protocol === "https:"; } catch { valid = false; }
      if (!valid) {
        setError(t("请输入有效的 HTTPS 下载链接"));
        return;
      }
      await run("update.apply", {
        action: "update.apply",
        url,
        ...(sha ? { sha256: sha.toLowerCase() } : {}),
        ...(manualForce ? { force: true } : {}),
      });
      return;
    }
    const path = manualPath.trim();
    if (!path) {
      setError(t("请输入机台本地 EXE 文件路径"));
      return;
    }
    await run("update.apply", {
      action: "update.apply",
      path,
      ...(sha ? { sha256: sha.toLowerCase() } : {}),
      ...(manualForce ? { force: true } : {}),
    });
  }

  useEffect(() => {
    if (!dlActive || !dlTask?.taskId || offline) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const res = await Api.hostDownloadStatus(device.id, dlTask.taskId);
        if (cancelled || !res.ok || !res.task) return;
        setDlTask(res.task);
      } catch {
        // Keep polling while transient errors clear.
      }
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [device.id, dlActive, dlTask?.taskId, offline]);

  async function inspectDownload() {
    const source = dlSource.trim();
    const destDir = (dlDestDir.trim() || fsPath.trim() || defaultRoot).trim();
    if (!source || !destDir) return;
    setDlDestDir(destDir);
    const result = await run("download.inspect", {
      action: "download.inspect",
      source,
      destDir,
    });
    if (!result) return;
    const parsed = result as unknown as HostDownloadInspectResult;
    const files = Array.isArray(parsed.files) ? parsed.files : [];
    setDlInspect({ ...parsed, files });
    setDlSelectedIds(files.filter((f) => !f.restricted && !f.existingIsDir).map((f) => f.id));
    setDlConflict("skip");
    setDlCustomName(parsed.kind === "https" && files[0] ? files[0].name : "");
  }

  async function startDownload() {
    if (!dlInspect) return;
    const source = dlSource.trim();
    const destDir = (dlDestDir.trim() || dlInspect.destDir).trim();
    if (!source || !destDir || dlSelectedIds.length === 0) return;
    const result = await run("download.start", {
      action: "download.start",
      source,
      destDir,
      conflict: dlConflict,
      fileIds: dlSelectedIds,
      ...(dlInspect.kind === "https" && dlCustomName.trim() ? { filename: dlCustomName.trim() } : {}),
    });
    if (!result) return;
    const task = (result.task ?? null) as HostDownloadTask | null;
    if (task) {
      setDlTask(task);
      setMessage(t("下载任务已启动"));
    }
  }

  async function solveDownloadCaptcha() {
    if (!dlTask?.captcha?.appId || dlCaptchaLoading) return;
    setDlCaptchaLoading(true);
    setError("");
    try {
      const CaptchaCtor = await loadTencentCaptcha();
      const solved = await new Promise<TencentCaptchaResult>((resolve) => {
        const instance = new CaptchaCtor(dlTask.captcha!.appId, (res) => resolve(res));
        instance.show();
      });
      if (solved.ret !== 0 || !solved.ticket) {
        return;
      }
      const result = await run("download.captcha", {
        action: "download.captcha",
        taskId: dlTask.taskId,
        ticket: solved.ticket,
        randstr: solved.randstr ?? "",
      });
      if (result?.task) {
        setDlTask(result.task as HostDownloadTask);
        setMessage(t("滑块验证已提交，正在继续下载"));
      }
    } catch {
      setError(t("腾讯滑块验证码加载失败，请检查网络或浏览器拦截设置"));
    } finally {
      setDlCaptchaLoading(false);
    }
  }

  async function cancelDownload() {
    if (!dlTask) return;
    const result = await run("download.cancel", {
      action: "download.cancel",
      taskId: dlTask.taskId,
    });
    if (result) {
      setDlTask((result.task ?? null) as HostDownloadTask | null);
      setMessage(t("下载任务已取消"));
    }
  }

  const downloadableInspectFiles = dlInspect
    ? dlInspect.files.filter((f) => !f.restricted && !f.existingIsDir)
    : [];
  const selectedInspectFiles = dlInspect
    ? dlInspect.files.filter((f) => dlSelectedIds.includes(f.id))
    : [];
  const selectedConflictCount = selectedInspectFiles.filter((f) => f.exists && !f.existingIsDir).length;
  const selectedDirConflictCount = selectedInspectFiles.filter((f) => f.existingIsDir).length;
  const dlPercent =
    dlTask && dlTask.totalBytes > 0
      ? Math.min(100, Math.round((dlTask.downloadedBytes / dlTask.totalBytes) * 100))
      : dlTask && dlTask.totalFiles > 0
        ? Math.min(100, Math.round(((dlTask.completedFiles + dlTask.skippedFiles) / dlTask.totalFiles) * 100))
        : 0;

  const padX = embedded ? "px-5" : "px-4";
  const bodyPad = embedded ? "p-5 pt-3.5" : "p-4 pt-3.5";

  return (
    <div
      className={
        embedded
          ? "flex min-h-0 min-w-0 flex-1 flex-col"
          : "flex min-w-0 flex-col rounded-xl border border-ink/10 bg-panel"
      }
    >
      {/* Persistent top status + utility bar */}
      <div className={`flex flex-wrap items-center justify-between gap-2 border-b border-ink/[0.08] py-3 ${padX}`}>
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-ink">
            <Monitor size={15} className="text-ink/50" aria-hidden="true" />
            {t("PRiSM Launcher")}
          </span>
          <span
            className={`inline-flex items-center rounded-full px-2 py-0.5 font-medium ${
              online === true
                ? "bg-emerald-500/10 text-[#23815d] dark:text-emerald-400"
                : online === false
                  ? "bg-coral/10 text-coral"
                  : "bg-ink/[0.06] text-ink/55"
            }`}
          >
            {t(online === true ? "Launcher 在线" : online === false ? "Launcher 离线" : "状态读取中…")}
          </span>
          {status?.version && (
            <span className="rounded-md bg-ink/[0.05] px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-ink/60">
              {`v${status.version}`}
            </span>
          )}
          {runningName && (
            <span className="truncate font-medium text-ink/75">{t("当前：{name}", { name: runningName })}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span ref={setMaintenanceEntry} className="inline-flex" />
          <button
            type="button"
            className={`${buttonQuiet} min-h-8 border border-ink/10 px-2.5 text-xs`}
            disabled={disabled || offline || !!busy}
            onClick={() => void run("update.check", { action: "update.check" })}
          >
            <RefreshCw size={13} className={busy === "update.check" ? "animate-spin" : ""} aria-hidden="true" />
            {busy === "update.check" ? t("检查更新中…") : t("检查更新")}
          </button>
          <button
            type="button"
            className={`${buttonQuiet} min-h-8 border px-2.5 text-xs ${
              updateOpen ? "border-mint/40 bg-mint/10 text-ink" : "border-ink/10"
            }`}
            aria-expanded={updateOpen}
            disabled={disabled}
            onClick={() => setUpdateOpen((v) => !v)}
          >
            <SlidersHorizontal size={13} aria-hidden="true" />
            {t("更新管理")}
          </button>
          <button
            type="button"
            className={`${buttonQuiet} min-h-8 px-2.5 text-xs`}
            disabled={loading}
            onClick={() => void loadStatus()}
          >
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} aria-hidden="true" />
            {t("刷新")}
          </button>
        </div>
      </div>

      {/* Collapsible update source & manual installation drawer */}
      {updateOpen && (
        <div className={`grid gap-3 border-b border-ink/[0.08] bg-ink/[0.02] py-3 ${padX}`}>
          <div className="grid gap-3 lg:grid-cols-2">
            <section className="grid content-start gap-2 rounded-xl border border-ink/10 bg-panel p-3">
              <span className="text-xs font-medium text-ink/75">{t("更新下载源")}</span>
              <div className="flex flex-wrap items-center gap-1.5">
                <select
                  className={`${input} min-h-8 min-w-0 flex-1 text-xs`}
                  value={updateMode}
                  disabled={disabled || updateSourceSaving}
                  onChange={(e) => setUpdateMode(e.target.value as HostUpdateSource["mode"])}
                >
                  <option value="platform">{t("跟随 PRiSM 平台中转（推荐，国内可用）")}</option>
                  <option value="github">{t("GitHub 官方直连")}</option>
                  <option value="mirror">{t("GitHub 加速镜像前缀")}</option>
                  <option value="custom">{t("自定义清单 URL")}</option>
                </select>
                <button
                  type="button"
                  className={`${button} min-h-8 shrink-0 px-3 text-xs`}
                  disabled={disabled || updateSourceSaving}
                  onClick={() => void saveUpdateSource()}
                >
                  {updateSourceSaving ? t("保存中…") : t("保存更新源")}
                </button>
              </div>
              {updateMode === "mirror" && (
                <input
                  className={`${input} min-h-8 font-mono text-xs`}
                  placeholder="https://ghproxy.example/"
                  value={updatePrefix}
                  disabled={disabled || updateSourceSaving}
                  onChange={(e) => setUpdatePrefix(e.target.value)}
                />
              )}
              {updateMode === "custom" && (
                <input
                  className={`${input} min-h-8 font-mono text-xs`}
                  placeholder="https://cdn.example.com/launcher-update.json"
                  value={updateManifestUrl}
                  disabled={disabled || updateSourceSaving}
                  onChange={(e) => setUpdateManifestUrl(e.target.value)}
                />
              )}
            </section>

            <section className="grid content-start gap-2 rounded-xl border border-ink/10 bg-panel p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-ink/75">{t("手动安装更新")}</span>
                <div className="inline-flex rounded-lg border border-ink/10 p-0.5 text-[11px]">
                  <button
                    type="button"
                    className={`rounded-md px-2 py-0.5 transition-colors ${
                      manualMode === "url" ? "bg-ink/10 font-medium text-ink" : "text-ink/55 hover:text-ink"
                    }`}
                    onClick={() => setManualMode("url")}
                  >
                    {t("HTTPS 直链")}
                  </button>
                  <button
                    type="button"
                    className={`rounded-md px-2 py-0.5 transition-colors ${
                      manualMode === "path" ? "bg-ink/10 font-medium text-ink" : "text-ink/55 hover:text-ink"
                    }`}
                    onClick={() => setManualMode("path")}
                  >
                    {t("机台本地文件")}
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {manualMode === "url" ? (
                  <input
                    className={`${input} min-h-8 min-w-0 flex-1 font-mono text-xs`}
                    placeholder="https://.../prism-launcher.exe"
                    value={manualUrl}
                    disabled={disabled || offline}
                    onChange={(e) => setManualUrl(e.target.value)}
                  />
                ) : (
                  <input
                    className={`${input} min-h-8 min-w-0 flex-1 font-mono text-xs`}
                    placeholder={t("填入本地 prism-launcher.exe 路径，如 D:\\Games\\prism-launcher.exe")}
                    value={manualPath}
                    disabled={disabled || offline}
                    onChange={(e) => setManualPath(e.target.value)}
                  />
                )}
                <button
                  type="button"
                  className={`${primary} min-h-8 shrink-0 px-3 text-xs`}
                  disabled={disabled || offline || !!busy}
                  onClick={() => void applyManualUpdate()}
                >
                  {busy === "update.apply"
                    ? t("安装中…")
                    : manualMode === "url"
                      ? t("下载并安装")
                      : t("校验并安装")}
                </button>
              </div>
              <details className="text-[11px] text-ink/60">
                <summary className="cursor-pointer select-none hover:text-ink">
                  {t("高级选项（SHA-256 / 强制安装）")}
                </summary>
                <div className="mt-2 grid gap-2">
                  <input
                    className={`${input} min-h-7 font-mono text-[11px]`}
                    placeholder={t("可选：SHA-256（64 位十六进制）")}
                    value={manualSha256}
                    disabled={disabled || offline}
                    onChange={(e) => setManualSha256(e.target.value)}
                  />
                  <label className="inline-flex cursor-pointer items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={manualForce}
                      disabled={disabled || offline}
                      onChange={(e) => setManualForce(e.target.checked)}
                    />
                    <span>{t("允许覆盖同版本或降级安装（强制）")}</span>
                  </label>
                </div>
              </details>
            </section>
          </div>
          <p className="text-[11px] leading-relaxed text-ink/50">
            {t(
              "安装前会先运行 --self-check 自检防砖；替换后当前游戏不中断，下次启动生效。彻底断网时也可直接将 prism-launcher.exe.new 放到主程序旁，下次启动自动替换。",
            )}
          </p>
        </div>
      )}

      {/* Sub-tab switcher */}
      <div className={`pt-3 ${padX}`}>
        <div
          className="admin-segmented inline-flex flex-wrap items-center"
          role="tablist"
          aria-label={t("启动器功能")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "control"}
            className="focus-ring admin-seg-btn !px-3 !py-1.5 !text-xs"
            onClick={() => setTab("control")}
          >
            <Gamepad2 size={14} aria-hidden="true" />
            {t("控制与画面")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "files"}
            className="focus-ring admin-seg-btn !px-3 !py-1.5 !text-xs"
            onClick={() => setTab("files")}
          >
            <Folder size={14} aria-hidden="true" />
            {t("文件管理")}
            {(fileIndicator.dirty || arcActive || arcAwaitingConfirm) && (
              <span
                className={`size-1.5 rounded-full ${
                  arcAwaitingConfirm ? "animate-pulse bg-amber-500" : arcActive ? "animate-pulse bg-sky-500" : "bg-amber-500"
                }`}
                aria-label={t(arcAwaitingConfirm ? "待确认放置" : arcActive ? "解包中" : "未保存")}
              />
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "downloads"}
            className="focus-ring admin-seg-btn !px-3 !py-1.5 !text-xs"
            onClick={() => setTab("downloads")}
          >
            <CloudDownload size={14} aria-hidden="true" />
            {t("远程下载")}
            {dlTask && (
              <span
                className={`size-1.5 rounded-full ${
                  dlTask.status === "captcha_required"
                    ? "animate-pulse bg-amber-500"
                    : dlTask.status === "downloading"
                      ? "bg-sky-500"
                      : dlTask.status === "completed"
                        ? "bg-mint"
                        : "bg-coral"
                }`}
                aria-hidden="true"
              />
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "terminal"}
            className="focus-ring admin-seg-btn !px-3 !py-1.5 !text-xs"
            onClick={() => setTab("terminal")}
          >
            <Terminal size={14} aria-hidden="true" />
            {t("PowerShell")}
            {psResult && (
              <span
                className={`size-1.5 rounded-full ${psResult.exitCode === 0 ? "bg-mint" : "bg-coral"}`}
                aria-hidden="true"
              />
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "tasks"}
            className="focus-ring admin-seg-btn !px-3 !py-1.5 !text-xs"
            onClick={() => setTab("tasks")}
          >
            <ListTodo size={14} aria-hidden="true" />
            {t("任务中心")}
          </button>
        </div>
      </div>

      <HostTaskCenter key={device.id} entryTarget={maintenanceEntry} program={status?.program} programLabel={(name) => programs.find((prog) => prog.name === name)?.title || name} onStopped={() => void loadStatus()} embedded={embedded} machineId={device.id} visible={tab === "tasks"} disabled={disabled || offline}
        onDownload={() => { setTab("downloads"); void loadStatus(); }}
        onArchive={() => { setTab("files"); void loadStatus(); }} />

      {/* Persistent feedback strip */}
      {(error || message) && (
        <div className={`pt-2.5 ${padX}`}>
          {error ? (
            <p role="alert" className="rounded-lg border border-coral/25 bg-coral/[0.06] px-3 py-1.5 text-xs text-coral">
              {error}
            </p>
          ) : (
            <p role="status" className="rounded-lg border border-mint/25 bg-mint/[0.06] px-3 py-1.5 text-xs text-mint">
              {message}
            </p>
          )}
        </div>
      )}

      {/* Tab 1: Control & Screen */}
      {tab === "control" && (
        <div className={`grid gap-3.5 ${bodyPad}`}>
          {programs.length > 0 && (
            <section className="grid gap-2 rounded-xl border border-ink/10 bg-panel p-3.5">
              <span className="text-xs font-medium text-ink/65">{t("切换游戏 / 程序")}</span>
              <div className="flex flex-wrap gap-2">
                {programs.map((prog) => {
                  const active = status?.program === prog.name;
                  return (
                    <button
                      key={prog.name}
                      type="button"
                      className={`${active ? primary : button} min-h-9 px-3 text-xs`}
                      disabled={disabled || offline || !!busy}
                      onClick={() => void run(`switch:${prog.name}`, { action: "switch", name: prog.name })}
                    >
                      <Play size={13} aria-hidden="true" />
                      {prog.title || prog.name}
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <section className="grid gap-2 rounded-xl border border-ink/10 bg-panel p-3.5">
              <span className="text-xs font-medium text-ink/65">{t("临时按键")}</span>
              <div className="flex items-center gap-2">
                <input
                  className={`${input} min-h-9 min-w-0 flex-1 font-mono text-xs`}
                  placeholder={t("键名或 VK 码，如 F1、Enter、Space")}
                  maxLength={16}
                  value={customKey}
                  disabled={disabled || offline}
                  onChange={(e) => setCustomKey(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && customKey.trim()) {
                      e.preventDefault();
                      void run("key:custom", { action: "key", key: customKey.trim() });
                    }
                  }}
                />
                <button
                  type="button"
                  className={`${button} min-h-9 shrink-0 px-3 text-xs`}
                  disabled={disabled || offline || !customKey.trim() || !!busy}
                  onClick={() => void run("key:custom", { action: "key", key: customKey.trim() })}
                >
                  <Keyboard size={14} aria-hidden="true" />
                  {t("按键")}
                </button>
              </div>
            </section>

            <section className="grid gap-2 rounded-xl border border-ink/10 bg-panel p-3.5">
              <span className="text-xs font-medium text-ink/65">{t("发送文字输入（支持中文）")}</span>
              <div className="flex items-center gap-2">
                <input
                  className={`${input} min-h-9 min-w-0 flex-1 text-xs`}
                  placeholder={t("输入要发送到当前窗口的文字")}
                  maxLength={256}
                  value={textInput}
                  disabled={disabled || offline}
                  onChange={(e) => setTextInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && textInput.length > 0) {
                      e.preventDefault();
                      void run("text", { action: "text", text: textInput });
                    }
                  }}
                />
                <button
                  type="button"
                  className={`${button} min-h-9 shrink-0 px-3 text-xs`}
                  disabled={disabled || offline || !textInput.length || !!busy}
                  onClick={() => void run("text", { action: "text", text: textInput })}
                >
                  <Send size={14} aria-hidden="true" />
                  {t("发送")}
                </button>
              </div>
            </section>
          </div>

          {/* Remote screen preview */}
          <section className="grid gap-2.5 rounded-xl border border-ink/10 bg-ink/[0.02] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs">
                <Camera size={14} className="text-ink/50" aria-hidden="true" />
                <span className="font-medium text-ink/75">{t("远程画面")}</span>
                {screenshot && (
                  <span className="tabular-nums text-ink/50">
                    {t("截屏时间：{time}", { time: screenshot.at })}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {screenshot && (
                  <>
                    <a
                      href={screenshot.src}
                      target="_blank"
                      rel="noreferrer"
                      className="text-xs text-ink/60 hover:text-ink hover:underline"
                    >
                      {t("查看原图")}
                    </a>
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 text-xs text-ink/55 hover:text-ink"
                      onClick={() => setScreenshot(null)}
                    >
                      <X size={13} aria-hidden="true" />
                      {t("收起")}
                    </button>
                  </>
                )}
                {monitors.length > 1 && (
                  <select
                    aria-label={t("选择显示器")}
                    className={`${input} !min-h-8 w-auto !px-2 !py-1 !text-xs`}
                    value={selectedMonitor === null ? "all" : String(selectedMonitor)}
                    disabled={disabled || offline || !!busy}
                    onChange={(e) => {
                      const next = e.target.value === "all" ? null : Number(e.target.value);
                      setSelectedMonitor(next);
                      void run("screenshot", next === null ? { action: "screenshot" } : { action: "screenshot", monitor: next });
                    }}
                  >
                    <option value="all">{t("全部显示器")}</option>
                    {monitors.map((m) => (
                      <option key={m.index} value={String(m.index)}>
                        {`${t("显示器 {index}", { index: m.index + 1 })} (${m.width}×${m.height}${m.primary ? ` · ${t("主屏")}` : ""})`}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className={`${button} min-h-8 px-3 text-xs`}
                  disabled={disabled || offline || !!busy}
                  onClick={() =>
                    void run(
                      "screenshot",
                      selectedMonitor === null ? { action: "screenshot" } : { action: "screenshot", monitor: selectedMonitor },
                    )
                  }
                >
                  <Camera size={13} aria-hidden="true" />
                  {busy === "screenshot" ? t("截屏中…") : t("截取画面")}
                </button>
              </div>
            </div>
            {screenshot ? (
              <a href={screenshot.src} target="_blank" rel="noreferrer" title={t("点击查看原图")}>
                <img
                  src={screenshot.src}
                  alt={t("{name} 截屏", { name: device.name })}
                  className="max-h-[22rem] w-full rounded-lg bg-black/85 object-contain"
                />
              </a>
            ) : (
              <p className="text-xs text-ink/45">
                {t("点击「截取画面」获取当前机台桌面画面")}
              </p>
            )}
          </section>

          {/* Host power danger bar */}
          <section className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-coral/20 bg-coral/[0.03] px-3.5 py-2.5">
            <span className="text-xs font-medium text-ink/70">{t("主机电源")}</span>
            <div className="flex flex-wrap items-center gap-2">
              {confirmPower === "reboot" ? (
                <span className="inline-flex items-center gap-1.5 rounded-xl border border-coral/30 bg-panel px-2.5 py-1 text-xs">
                  <span className="font-medium text-coral">{t("确认软重启 Windows？")}</span>
                  <button
                    type="button"
                    className="rounded-lg bg-coral px-2.5 py-1 font-medium text-white"
                    disabled={!!busy}
                    onClick={() => void run("reboot", { action: "reboot" })}
                  >
                    {t("确认")}
                  </button>
                  <button type="button" className="text-ink/60 hover:text-ink" onClick={() => setConfirmPower(null)}>
                    {t("取消")}
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className={`${button} min-h-8 border-coral/25 bg-panel px-3 text-xs text-coral hover:bg-coral/5`}
                  disabled={disabled || offline || !!busy}
                  onClick={() => setConfirmPower("reboot")}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  {t("软重启")}
                </button>
              )}

              {confirmPower === "shutdown" ? (
                <span className="inline-flex items-center gap-1.5 rounded-xl border border-coral/30 bg-panel px-2.5 py-1 text-xs">
                  <span className="font-medium text-coral">{t("确认软关机 Windows？")}</span>
                  <button
                    type="button"
                    className="rounded-lg bg-coral px-2.5 py-1 font-medium text-white"
                    disabled={!!busy}
                    onClick={() => void run("shutdown", { action: "shutdown" })}
                  >
                    {t("确认")}
                  </button>
                  <button type="button" className="text-ink/60 hover:text-ink" onClick={() => setConfirmPower(null)}>
                    {t("取消")}
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  className={`${button} min-h-8 border-coral/25 bg-panel px-3 text-xs text-coral hover:bg-coral/5`}
                  disabled={disabled || offline || !!busy}
                  onClick={() => setConfirmPower("shutdown")}
                >
                  <Power size={13} aria-hidden="true" />
                  {t("软关机")}
                </button>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Tab 2: File Management (MT-Manager-style dual-pane; kept mounted across tab switches) */}
      {filesMounted && (
        <div
          className={tab === "files" ? `${bodyPad} flex min-h-0 flex-1 flex-col` : "hidden"}
          aria-hidden={tab !== "files"}
        >
          <HostFileManager
            key={device.id}
            deviceId={device.id}
            visible={tab === "files"}
            statusLoaded={status !== null}
            disabled={disabled}
            offline={offline}
            busy={busy}
            allowedRoots={allowedRoots}
            programs={programs}
            initialArchiveTask={arcTask}
            pendingExtractPath={pendingExtractPath}
            onPendingExtractConsumed={() => setPendingExtractPath(null)}
            onActivePathChange={setFsPath}
            onApplyUpdatePath={openManualUpdatePath}
            run={run}
            setMessage={setMessage}
            setError={setError}
            onIndicatorChange={setFileIndicator}
          />
        </div>
      )}

      {/* Tab 3: Remote Download (QQ Flash Transfer + HTTPS direct links) */}
      {tab === "downloads" && (
        <div className={`grid gap-3 ${bodyPad}`}>
          <p className="text-xs text-ink/55">{t("支持 QQ 闪传分享链接与 HTTPS 直链")}</p>
          <textarea
            rows={2}
            className={`${input} w-full font-mono text-xs`}
            placeholder={t("粘贴 QQ 闪传分享文案/链接，或 HTTPS 直链")}
            value={dlSource}
            disabled={disabled || offline}
            onChange={(e) => setDlSource(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              className={`${input} min-h-8 min-w-0 flex-1 font-mono text-xs`}
              placeholder={t("保存到机台目录")}
              value={dlDestDir}
              disabled={disabled || offline}
              onChange={(e) => setDlDestDir(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && dlSource.trim() && dlDestDir.trim()) {
                  e.preventDefault();
                  void inspectDownload();
                }
              }}
            />
            {fsPath.trim() && fsPath.trim() !== dlDestDir.trim() && (
              <button
                type="button"
                className={`${buttonQuiet} min-h-8 shrink-0 px-2 text-xs`}
                disabled={disabled || offline}
                onClick={() => setDlDestDir(fsPath.trim())}
              >
                {t("同步当前目录")}
              </button>
            )}
            <button
              type="button"
              className={`${button} min-h-8 shrink-0 px-3 text-xs`}
              disabled={disabled || offline || !dlSource.trim() || !(dlDestDir.trim() || fsPath.trim()) || !!busy}
              onClick={() => void inspectDownload()}
            >
              <RefreshCw size={13} className={busy === "download.inspect" ? "animate-spin" : ""} aria-hidden="true" />
              {busy === "download.inspect" ? t("解析中…") : t("解析文件")}
            </button>
          </div>

          {allowedRoots.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {allowedRoots.map((root) => (
                <button
                  key={root}
                  type="button"
                  className={`rounded-lg border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                    dlDestDir === root
                      ? "border-mint/40 bg-mint/10 text-ink"
                      : "border-ink/10 bg-ink/[0.02] text-ink/60 hover:text-ink"
                  }`}
                  disabled={disabled || offline}
                  onClick={() => setDlDestDir(root)}
                >
                  {root}
                </button>
              ))}
            </div>
          )}

          {dlInspect && (
            <div className="grid gap-2.5 rounded-xl border border-ink/10 bg-ink/[0.02] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded-full bg-ink/[0.08] px-2 py-0.5 text-[11px] font-medium text-ink/75">
                    {t(dlInspect.kind === "qq_flash" ? "QQ 闪传" : "HTTPS 直链")}
                  </span>
                  <span className="font-medium text-ink">{dlInspect.title}</span>
                  <span className="tabular-nums text-ink/50">
                    {t("共 {count} 项 · {size}", {
                      count: dlInspect.totalFiles,
                      size:
                        dlInspect.totalSize > 0
                          ? formatBytes(dlInspect.totalSize)
                          : t("未知大小"),
                    })}
                  </span>
                </div>
                {dlInspect.expiredAt && (
                  <span className="text-[11px] text-ink/45">
                    {t("有效期至 {time}", { time: new Date(dlInspect.expiredAt).toLocaleString() })}
                  </span>
                )}
              </div>

              {dlInspect.truncated && (
                <p className="text-[11px] text-amber-700 dark:text-amber-300">
                  {t("文件数量较多，仅列出前 2000 项")}
                </p>
              )}

              {dlInspect.kind === "https" && (
                <label className="flex items-center gap-2 text-xs">
                  <span className="shrink-0 text-ink/60">{t("保存文件名")}</span>
                  <input
                    className={`${input} min-h-7 min-w-0 flex-1 font-mono text-xs`}
                    value={dlCustomName}
                    disabled={disabled || offline || dlActive}
                    onChange={(e) => setDlCustomName(e.target.value)}
                  />
                </label>
              )}

              {downloadableInspectFiles.length > 1 && (
                <div className="flex items-center gap-2 text-[11px]">
                  <button
                    type="button"
                    className="text-ink/70 underline-offset-2 hover:underline"
                    onClick={() => setDlSelectedIds(downloadableInspectFiles.map((f) => f.id))}
                  >
                    {t("全选")}
                  </button>
                  <button
                    type="button"
                    className="text-ink/55 underline-offset-2 hover:underline"
                    onClick={() => setDlSelectedIds([])}
                  >
                    {t("取消全选")}
                  </button>
                </div>
              )}

              <div className="max-h-60 overflow-y-auto rounded-lg border border-ink/10 bg-panel">
                {dlInspect.files.map((file) => {
                  const checked = dlSelectedIds.includes(file.id);
                  const unselectable = file.restricted === true || file.existingIsDir === true;
                  return (
                    <label
                      key={file.id}
                      className={`flex flex-wrap items-center justify-between gap-2 border-b border-ink/[0.06] px-2.5 py-1.5 text-xs last:border-b-0 ${
                        unselectable ? "opacity-60" : "cursor-pointer hover:bg-ink/[0.02]"
                      }`}
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={unselectable || dlActive}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setDlSelectedIds((prev) => (prev.includes(file.id) ? prev : [...prev, file.id]));
                            } else {
                              setDlSelectedIds((prev) => prev.filter((id) => id !== file.id));
                            }
                          }}
                        />
                        <span className="truncate font-mono">{file.relativePath}</span>
                      </span>
                      <span className="flex shrink-0 flex-wrap items-center gap-1.5 text-[11px]">
                        {file.restricted && (
                          <span className="rounded bg-coral/10 px-1.5 py-0.5 text-coral">
                            {t("仅限 QQ 客户端")}
                          </span>
                        )}
                        {file.existingIsDir && (
                          <span className="rounded bg-coral/10 px-1.5 py-0.5 text-coral">
                            {t("存在同名目录")}
                          </span>
                        )}
                        {file.exists && !file.existingIsDir && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-800 dark:text-amber-300">
                            {t("同名已存在（本地 {size}）", {
                              size: formatBytes(file.existingSize ?? 0),
                            })}
                          </span>
                        )}
                        <span className="tabular-nums text-ink/50">
                          {file.sizeUnknown ? t("未知大小") : formatBytes(file.size)}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>

              {selectedConflictCount > 0 && (
                <div className="grid gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-900 dark:text-amber-200">
                  <div className="flex items-center gap-1.5 font-medium">
                    <AlertTriangle size={14} className="shrink-0" aria-hidden="true" />
                    <span>
                      {t("已选文件中有 {count} 个同名文件已存在于目标目录，请选择处理方式：", {
                        count: selectedConflictCount,
                      })}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 pl-5">
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name={`dl-conflict-${device.id}`}
                        checked={dlConflict === "skip"}
                        onChange={() => setDlConflict("skip")}
                      />
                      <span>{t("跳过同名文件")}</span>
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name={`dl-conflict-${device.id}`}
                        checked={dlConflict === "overwrite"}
                        onChange={() => setDlConflict("overwrite")}
                      />
                      <span>{t("覆盖同名文件")}</span>
                    </label>
                  </div>
                </div>
              )}

              {selectedDirConflictCount > 0 && (
                <p className="text-[11px] text-coral">
                  {t("存在同名目录的条目无法覆盖，请取消勾选或更换目录。")}
                </p>
              )}

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  className={`${buttonQuiet} min-h-8 px-2.5 text-xs`}
                  onClick={() => setDlInspect(null)}
                >
                  {t("收起")}
                </button>
                <button
                  type="button"
                  className={`${primary} min-h-8 px-3 text-xs`}
                  disabled={
                    disabled ||
                    offline ||
                    !!busy ||
                    dlActive ||
                    dlSelectedIds.length === 0 ||
                    selectedDirConflictCount > 0
                  }
                  onClick={() => void startDownload()}
                >
                  <Download size={13} aria-hidden="true" />
                  {busy === "download.start"
                    ? t("启动中…")
                    : t("开始下载（{count} 项）", { count: dlSelectedIds.length })}
                </button>
              </div>
            </div>
          )}

          {dlTask && (
            <div className="grid gap-2.5 rounded-xl border border-ink/10 bg-panel p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      dlTask.status === "completed"
                        ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                        : dlTask.status === "captcha_required"
                          ? "bg-amber-500/20 text-amber-800 dark:text-amber-300"
                          : dlTask.status === "failed" || dlTask.status === "cancelled"
                            ? "bg-coral/10 text-coral"
                            : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                    }`}
                  >
                    {t(
                      dlTask.status === "downloading"
                        ? "下载中"
                        : dlTask.status === "captcha_required"
                          ? "需要滑块验证"
                          : dlTask.status === "completed"
                            ? "已完成"
                            : dlTask.status === "cancelled"
                              ? "已取消"
                              : "已失败",
                    )}
                  </span>
                  <span className="font-medium text-ink">{dlTask.title}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  {dlActive ? (
                    <button
                      type="button"
                      className={`${buttonQuiet} min-h-7 px-2 text-[11px] text-coral`}
                      disabled={disabled || offline || !!busy}
                      onClick={() => void cancelDownload()}
                    >
                      {t("取消下载")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={`${buttonQuiet} min-h-7 px-2 text-[11px]`}
                      onClick={() => setDlTask(null)}
                    >
                      {t("清除记录")}
                    </button>
                  )}
                </div>
              </div>

              <div className="grid gap-1">
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-ink/10">
                  <div
                    className={`h-full transition-all ${
                      dlTask.status === "failed" ? "bg-coral" : "bg-emerald-500"
                    }`}
                    style={{ width: `${dlPercent}%` }}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink/55 tabular-nums">
                  <span>
                    {t("已完成 {done} / 跳过 {skipped} / 失败 {failed}（共 {total} 项）", {
                      done: dlTask.completedFiles,
                      skipped: dlTask.skippedFiles,
                      failed: dlTask.failedFiles,
                      total: dlTask.totalFiles,
                    })}
                  </span>
                  <span>
                    {`${formatBytes(dlTask.downloadedBytes)}${
                      dlTask.totalBytes > 0 ? ` / ${formatBytes(dlTask.totalBytes)}` : ""
                    }${dlTask.bytesPerSec > 0 ? ` · ${formatBytes(dlTask.bytesPerSec)}/s` : ""}`}
                  </span>
                </div>
                {dlTask.currentFile && dlTask.status === "downloading" && (
                  <p className="truncate font-mono text-[11px] text-ink/65">
                    {t("正在下载：{name}", { name: dlTask.currentFile })}
                  </p>
                )}
              </div>

              {dlTask.status === "captcha_required" && dlTask.captcha && (
                <div className="grid gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 text-xs text-amber-900 dark:text-amber-200">
                  <p className="font-medium">{dlTask.captcha.message}</p>
                  <p className="text-[11px] opacity-85">
                    {t(
                      "点击下方按钮完成腾讯滑块验证，凭证将转发给机台 Launcher 继续下载（若后台与机台不在同一网络出口可能触发 IP 校验）。",
                    )}
                  </p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className={`${primary} min-h-8 px-3 text-xs`}
                      disabled={disabled || offline || dlCaptchaLoading || !!busy}
                      onClick={() => void solveDownloadCaptcha()}
                    >
                      <ShieldCheck size={14} aria-hidden="true" />
                      {dlCaptchaLoading ? t("加载验证码中…") : t("完成滑块验证")}
                    </button>
                  </div>
                </div>
              )}

              {dlTask.error && <p className="text-[11px] text-coral">{dlTask.error}</p>}

              {dlTask.files.length > 0 && (
                <div className="max-h-40 overflow-y-auto rounded-lg border border-ink/10">
                  {dlTask.files.map((f) => (
                    <div
                      key={f.id}
                      className="flex flex-wrap items-center justify-between gap-2 border-b border-ink/[0.06] px-2.5 py-1.5 text-[11px] last:border-b-0"
                    >
                      <span className="truncate font-mono text-ink/80">{f.relativePath}</span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {f.status === "completed" && isExtractableArchive(f.relativePath) && (
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 rounded bg-mint/10 px-1.5 py-0.5 text-[11px] font-medium text-mint hover:bg-mint/20"
                            disabled={disabled || offline || arcActive}
                            onClick={() =>
                              openArchiveExtract(
                                joinChildPath(dlTask.destDir, f.relativePath.replace(/\//g, "\\")),
                              )
                            }
                          >
                            <PackageOpen size={11} aria-hidden="true" />
                            {t("解包")}
                          </button>
                        )}
                        {f.status === "completed" && isExecutableFile(f.relativePath) && (
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 rounded bg-mint/10 px-1.5 py-0.5 text-[11px] font-medium text-mint hover:bg-mint/20"
                            disabled={disabled || offline || !!busy}
                            onClick={() =>
                              openManualUpdatePath(
                                joinChildPath(dlTask.destDir, f.relativePath.replace(/\//g, "\\")),
                              )
                            }
                          >
                            <RefreshCw size={11} aria-hidden="true" />
                            {t("更新启动器")}
                          </button>
                        )}
                        {f.error && <span className="text-coral">{f.error}</span>}
                        <span className="text-ink/50">
                          {t(
                            f.status === "completed"
                              ? "已完成"
                              : f.status === "downloading"
                                ? "下载中"
                                : f.status === "skipped"
                                  ? "已跳过"
                                  : f.status === "failed"
                                    ? "已失败"
                                    : "等待中",
                          )}
                        </span>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Tab 4: PowerShell Terminal */}
      {tab === "terminal" && (
        <div className={`grid gap-3 ${bodyPad}`}>
          <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
            <input
              className={`${input} min-h-8 font-mono text-xs`}
              placeholder={t("工作目录 cwd（可选，留空自动使用允许目录）")}
              value={psCwd}
              disabled={disabled || offline}
              onChange={(e) => setPsCwd(e.target.value)}
            />
            <select
              className={`${input} min-h-8 text-xs`}
              value={psShell}
              disabled={disabled || offline}
              onChange={(e) => setPsShell(e.target.value as "powershell" | "pwsh")}
            >
              <option value="powershell">powershell.exe</option>
              <option value="pwsh">pwsh</option>
            </select>
            <select
              className={`${input} min-h-8 text-xs`}
              value={psTimeoutMs}
              disabled={disabled || offline}
              onChange={(e) => setPsTimeoutMs(Number(e.target.value))}
            >
              <option value={5000}>5s</option>
              <option value={15000}>15s</option>
              <option value={30000}>30s</option>
              <option value={60000}>60s</option>
              <option value={120000}>120s</option>
            </select>
          </div>
          <textarea
            rows={6}
            className={`${input} w-full font-mono text-xs`}
            placeholder={t("输入 PowerShell 命令或脚本（Ctrl+Enter 执行）")}
            value={psScript}
            disabled={disabled || offline}
            onChange={(e) => setPsScript(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && psScript.trim()) {
                e.preventDefault();
                void executePowerShell();
              }
            }}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-ink/45">{t("Ctrl+Enter 执行 · 超时自动终止进程树")}</span>
            <div className="flex items-center gap-2">
              {psResult && (
                <button
                  type="button"
                  className={`${buttonQuiet} min-h-8 px-2.5 text-xs`}
                  onClick={() => setPsResult(null)}
                >
                  {t("清空输出")}
                </button>
              )}
              <button
                type="button"
                className={`${primary} min-h-8 px-3 text-xs`}
                disabled={disabled || offline || !psScript.trim() || !!busy}
                onClick={() => void executePowerShell()}
              >
                <Play size={13} aria-hidden="true" />
                {busy === "powershell" ? t("执行中…") : t("执行命令")}
              </button>
            </div>
          </div>
          {psResult && (
            <div className="grid gap-1.5 rounded-xl border border-ink/10 bg-zinc-950 p-3 font-mono text-xs text-white/90">
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-white/60">
                <span
                  className={`rounded-full px-2 py-0.5 font-medium ${
                    psResult.exitCode === 0
                      ? "bg-emerald-500/20 text-emerald-300"
                      : "bg-rose-500/20 text-rose-300"
                  }`}
                >
                  {`exitCode: ${psResult.exitCode ?? "null"}`}
                </span>
                <span className="tabular-nums">{`${psResult.durationMs} ms`}</span>
                {psResult.timedOut && <span className="text-coral">{t("已超时并终止进程树")}</span>}
                {(psResult.stdoutTruncated || psResult.stderrTruncated) && (
                  <span className="text-amber-300">{t("输出已截断")}</span>
                )}
              </div>
              {psResult.stdout && (
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all text-emerald-300">
                  {psResult.stdout}
                </pre>
              )}
              {psResult.stderr && (
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all text-rose-300">
                  {psResult.stderr}
                </pre>
              )}
              {!psResult.stdout && !psResult.stderr && (
                <span className="text-white/40">{t("（无输出）")}</span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
