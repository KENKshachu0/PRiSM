import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUp,
  Camera,
  CloudDownload,
  Download,
  FileText,
  Folder,
  FolderInput,
  FolderPlus,
  Gamepad2,
  Keyboard,
  ListTodo,
  Monitor,
  PackageOpen,
  Pencil,
  Play,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  Api,
  type HostArchiveTask,
  type HostCommandInput,
  type HostDownloadInspectResult,
  type HostDownloadTask,
  type HostFsEntry,
  type HostPowerShellResult,
  type HostStatus,
  type Resource,
} from "../../api";
import { useI18n } from "../../i18n";
import { HostTaskCenter } from "./HostTaskCenter";
import { button, buttonQuiet, input, primary } from "./shared";

const MAX_UPLOAD_BYTES = 512 * 1024;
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

function parentDirOf(raw: string): string | null {
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  if (/^[A-Za-z]:$/.test(trimmed)) return `${trimmed}\\`;
  const idx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (idx < 0) return null;
  const prefix = trimmed.slice(0, idx);
  if (/^[A-Za-z]:$/.test(prefix)) return `${prefix}\\`;
  return prefix || null;
}

function joinChildPath(dir: string, name: string): string {
  const clean = dir.trim().replace(/[\\/]+$/, "");
  const sep = clean.includes("/") && !clean.includes("\\") ? "/" : "\\";
  return `${clean}${sep}${name.trim()}`;
}

function isExtractableArchive(name: string): boolean {
  return /\.(opt|app|zip|7z)$/i.test(name.trim());
}

function defaultExtractDir(filePath: string): string {
  return filePath.replace(/\.(opt|app|zip|7z)$/i, "");
}

function needsArchivePasswordField(filePath: string): boolean {
  return /\.(zip|7z)$/i.test(filePath.trim());
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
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
  const [screenshot, setScreenshot] = useState<{ src: string; at: string } | null>(null);
  const [confirmPower, setConfirmPower] = useState<"reboot" | "shutdown" | null>(null);

  // File manager state
  const allowedRoots = status?.config?.allowedRoots ?? [];
  const defaultRoot = allowedRoots[0] ?? "C:\\";
  const [fsPath, setFsPath] = useState("");
  const [fsEntries, setFsEntries] = useState<HostFsEntry[]>([]);
  const [fsLoaded, setFsLoaded] = useState(false);
  const [fsTruncated, setFsTruncated] = useState(false);
  const [newDirName, setNewDirName] = useState("");
  const [renaming, setRenaming] = useState<{ from: string; to: string } | null>(null);
  const [moving, setMoving] = useState<{ entry: HostFsEntry; destDir: string; overwrite: boolean } | null>(null);
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [openFile, setOpenFile] = useState<{ path: string; content: string; dirty: boolean } | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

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

  // Archive / .opt / .app / .zip / .7z extraction state (normal + smart unpack)
  const [arcForm, setArcForm] = useState<{
    path: string;
    destDir: string;
    conflict: "skip" | "overwrite";
    password: string;
    smart: boolean;
    autoPlace: boolean;
  } | null>(null);
  const [arcTask, setArcTask] = useState<HostArchiveTask | null>(null);
  const [smartDrafts, setSmartDrafts] = useState<
    Array<{ packageId: string; selected: boolean; folderName: string; destDir: string }>
  >([]);
  const [smartConflict, setSmartConflict] = useState<"skip" | "overwrite">("skip");
  const [smartDraftTaskId, setSmartDraftTaskId] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const next = await Api.hostStatus(device.id);
      setStatus(next);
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

  const programs = status?.config?.programs ?? device.host?.programs ?? [];
  const gameDataDirOptions = programs.flatMap((prog) =>
    (prog.dataDirs ?? []).map((dir) => ({
      gameName: prog.title?.trim() || prog.name,
      programName: prog.name,
      dir,
    })),
  );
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
      } else if (command.action === "screenshot") {
        const mime = typeof res.result?.mime === "string" ? res.result.mime : "image/jpeg";
        const data = typeof res.result?.data === "string" ? res.result.data : "";
        if (data) {
          setScreenshot({
            src: `data:${mime};base64,${data}`,
            at: new Date().toLocaleTimeString(),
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

  async function listDirectory(targetPath: string) {
    const trimmed = targetPath.trim();
    if (!trimmed) return;
    const result = await run("fs.list", { action: "fs.list", path: trimmed });
    if (!result) return;
    const resolved = typeof result.path === "string" ? result.path : trimmed;
    setFsPath(resolved);
    setFsEntries(Array.isArray(result.entries) ? (result.entries as HostFsEntry[]) : []);
    setFsLoaded(true);
    setFsTruncated(result.truncated === true);
    setConfirmDeletePath(null);
    setRenaming(null);
    setMoving(null);
  }

  async function openTextFile(targetPath: string) {
    const result = await run("fs.read", { action: "fs.read", path: targetPath, encoding: "utf8" });
    if (!result) return;
    setOpenFile({
      path: typeof result.path === "string" ? result.path : targetPath,
      content: typeof result.content === "string" ? result.content : "",
      dirty: false,
    });
  }

  async function downloadFile(targetPath: string, filename: string) {
    const result = await run("fs.download", { action: "fs.read", path: targetPath, encoding: "base64" });
    if (!result || typeof result.content !== "string") return;
    const bin = atob(result.content);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes]);
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    setMessage(t("文件已下载"));
  }

  async function handleUpload(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(t("文件大小不能超过 512 KB"));
      return;
    }
    const dir = fsPath.trim() || defaultRoot;
    const buf = new Uint8Array(await file.arrayBuffer());
    const targetPath = joinChildPath(dir, file.name);
    const res = await run("fs.upload", {
      action: "fs.write",
      path: targetPath,
      content: bytesToBase64(buf),
      encoding: "base64",
    });
    if (res) {
      setMessage(t("文件已上传"));
      await listDirectory(dir);
    }
  }

  async function saveOpenFile() {
    if (!openFile) return;
    const res = await run("fs.write", {
      action: "fs.write",
      path: openFile.path,
      content: openFile.content,
      encoding: "utf8",
    });
    if (res) {
      setOpenFile({ ...openFile, dirty: false });
      setMessage(t("文件已保存"));
      if (fsPath.trim()) await listDirectory(fsPath);
    }
  }

  async function createDirectory() {
    const name = newDirName.trim();
    const dir = fsPath.trim() || defaultRoot;
    if (!name) return;
    const res = await run("fs.mkdir", {
      action: "fs.mkdir",
      path: joinChildPath(dir, name),
      recursive: true,
    });
    if (res) {
      setNewDirName("");
      setMessage(t("目录已创建"));
      await listDirectory(dir);
    }
  }

  async function confirmRename() {
    if (!renaming || !renaming.to.trim()) return;
    const res = await run("fs.rename", {
      action: "fs.rename",
      from: renaming.from,
      to: renaming.to.trim(),
      overwrite: false,
    });
    if (res) {
      setRenaming(null);
      setMessage(t("已重命名"));
      if (fsPath.trim()) await listDirectory(fsPath);
    }
  }

  async function confirmMove() {
    if (!moving || !moving.destDir.trim()) return;
    const targetPath = joinChildPath(moving.destDir, moving.entry.name);
    const res = await run("fs.move", {
      action: "fs.rename",
      from: moving.entry.path,
      to: targetPath,
      overwrite: moving.overwrite,
    });
    if (res) {
      if (openFile?.path === moving.entry.path) setOpenFile(null);
      setMoving(null);
      setMessage(t("已移动"));
      if (fsPath.trim()) await listDirectory(fsPath);
    }
  }

  async function deleteEntry(entry: HostFsEntry) {
    const res = await run("fs.delete", {
      action: "fs.delete",
      path: entry.path,
      recursive: entry.isDir,
    });
    if (res) {
      setConfirmDeletePath(null);
      if (openFile?.path === entry.path) setOpenFile(null);
      setMessage(t("已删除"));
      if (fsPath.trim()) await listDirectory(fsPath);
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
  const arcActive = arcTask?.status === "extracting" || arcTask?.status === "placing";
  const arcAwaitingConfirm = arcTask?.status === "awaiting_confirm";

  useEffect(() => {
    if (arcTask?.status !== "awaiting_confirm" || !arcTask.taskId) return;
    if (smartDraftTaskId === arcTask.taskId) return;
    const defaultDir = arcTask.destDir || gameDataDirOptions[0]?.dir || defaultRoot;
    setSmartDrafts(
      (arcTask.packages ?? []).map((pkg) => ({
        packageId: pkg.id,
        selected: true,
        folderName: pkg.name,
        destDir: defaultDir,
      })),
    );
    setSmartConflict(arcTask.conflict ?? "skip");
    setSmartDraftTaskId(arcTask.taskId);
  }, [arcTask, defaultRoot, gameDataDirOptions, smartDraftTaskId]);

  useEffect(() => {
    if (!arcActive || !arcTask?.taskId || offline) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const res = await Api.hostArchiveStatus(device.id, arcTask.taskId);
        if (cancelled || !res.ok || !res.task) return;
        setArcTask(res.task);
        if (res.task.status === "completed" && fsLoaded && fsPath.trim()) {
          void listDirectory(fsPath);
        }
      } catch {
        // Keep polling while transient errors clear.
      }
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [arcActive, arcTask?.taskId, device.id, fsLoaded, fsPath, offline]);

  function openArchiveExtract(filePath: string) {
    const hasDataDirs = gameDataDirOptions.length > 0;
    setMoving(null);
    setArcForm({
      path: filePath,
      destDir: hasDataDirs ? gameDataDirOptions[0].dir : defaultExtractDir(filePath),
      conflict: "skip",
      password: "",
      smart: true,
      autoPlace: false,
    });
    setTab("files");
  }

  async function startArchiveExtract() {
    if (!arcForm || !arcForm.path.trim()) return;
    const result = await run("archive.extract", {
      action: "archive.extract",
      path: arcForm.path.trim(),
      ...(arcForm.smart
        ? {
            smart: true,
            autoPlace: arcForm.autoPlace,
            ...(arcForm.autoPlace && arcForm.destDir.trim() ? { destDir: arcForm.destDir.trim() } : {}),
          }
        : arcForm.destDir.trim()
          ? { destDir: arcForm.destDir.trim() }
          : {}),
      conflict: arcForm.conflict,
      ...(arcForm.password ? { password: arcForm.password } : {}),
    });
    if (!result) return;
    const task = (result.task ?? null) as HostArchiveTask | null;
    if (task) {
      setArcTask(task);
      setSmartDraftTaskId(null);
      setArcForm(null);
      setMessage(t(arcForm.smart ? "智能解包任务已启动" : "解包任务已启动"));
    }
  }

  async function applySmartUnpack() {
    if (!arcTask || arcTask.status !== "awaiting_confirm") return;
    const chosen = smartDrafts
      .filter((d) => d.selected && d.destDir.trim())
      .map((d) => ({
        packageId: d.packageId,
        destDir: d.destDir.trim(),
        ...(d.folderName.trim() ? { folderName: d.folderName.trim() } : {}),
      }));
    if (chosen.length === 0) {
      setError(t("请至少选择一个游戏数据包并指定目标目录"));
      return;
    }
    const result = await run("archive.smartApply", {
      action: "archive.smartApply",
      taskId: arcTask.taskId,
      placements: chosen,
      conflict: smartConflict,
      cleanup: true,
    });
    if (!result) return;
    const task = (result.task ?? null) as HostArchiveTask | null;
    if (task) {
      setArcTask(task);
      setMessage(t("正在放置选中的游戏数据包"));
    }
  }

  async function discardSmartUnpack() {
    if (!arcTask) return;
    const result = await run("archive.smartDiscard", {
      action: "archive.smartDiscard",
      taskId: arcTask.taskId,
    });
    if (result) {
      setArcTask((result.task ?? null) as HostArchiveTask | null);
      setSmartDraftTaskId(null);
      setMessage(t("已放弃并清理临时解包目录"));
    }
  }

  async function cancelArchiveExtract() {
    if (!arcTask) return;
    const result = await run("archive.cancel", {
      action: "archive.cancel",
      taskId: arcTask.taskId,
    });
    if (result) {
      setArcTask((result.task ?? null) as HostArchiveTask | null);
      setSmartDraftTaskId(null);
      setMessage(t("解包任务已取消"));
    }
  }

  const arcPercent =
    arcTask && arcTask.totalBytes > 0
      ? Math.min(100, Math.round((arcTask.extractedBytes / arcTask.totalBytes) * 100))
      : arcTask?.status === "completed"
        ? 100
        : 0;

  useEffect(() => {
    if (!dlActive || !dlTask?.taskId || offline) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const res = await Api.hostDownloadStatus(device.id, dlTask.taskId);
        if (cancelled || !res.ok || !res.task) return;
        setDlTask(res.task);
        if (res.task.status === "completed" && fsLoaded && fsPath.trim()) {
          void listDirectory(fsPath);
        }
      } catch {
        // Keep polling while transient errors clear.
      }
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [device.id, dlActive, dlTask?.taskId, fsLoaded, fsPath, offline]);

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

  const parentDir = parentDirOf(fsPath);
  const padX = embedded ? "px-5" : "px-4";
  const bodyPad = embedded ? "p-5 pt-3.5" : "p-4 pt-3.5";

  return (
    <div className={embedded ? "flex min-w-0 flex-col" : "flex min-w-0 flex-col rounded-xl border border-ink/10 bg-panel"}>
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
            className={`${buttonQuiet} min-h-8 px-2.5 text-xs`}
            disabled={loading}
            onClick={() => void loadStatus()}
          >
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} aria-hidden="true" />
            {t("刷新")}
          </button>
        </div>
      </div>

      {/* Sub-tab switcher */}
      <div className={`pt-3 ${padX}`}>
        <div
          className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-ink/10 bg-ink/[0.03] p-1"
          role="tablist"
          aria-label={t("启动器功能")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "control"}
            className={`focus-ring inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs transition-colors ${
              tab === "control" ? "bg-panel font-medium text-ink shadow-sm" : "text-ink/60 hover:text-ink"
            }`}
            onClick={() => setTab("control")}
          >
            <Gamepad2 size={14} aria-hidden="true" />
            {t("控制与画面")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "files"}
            className={`focus-ring inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs transition-colors ${
              tab === "files" ? "bg-panel font-medium text-ink shadow-sm" : "text-ink/60 hover:text-ink"
            }`}
            onClick={() => setTab("files")}
          >
            <Folder size={14} aria-hidden="true" />
            {t("文件管理")}
            {(openFile?.dirty || arcActive || arcAwaitingConfirm) && (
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
            className={`focus-ring inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs transition-colors ${
              tab === "downloads" ? "bg-panel font-medium text-ink shadow-sm" : "text-ink/60 hover:text-ink"
            }`}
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
            className={`focus-ring inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs transition-colors ${
              tab === "terminal" ? "bg-panel font-medium text-ink shadow-sm" : "text-ink/60 hover:text-ink"
            }`}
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
            className={`focus-ring inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs transition-colors ${
              tab === "tasks" ? "bg-panel font-medium text-ink shadow-sm" : "text-ink/60 hover:text-ink"
            }`}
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
                <button
                  type="button"
                  className={`${button} min-h-8 px-3 text-xs`}
                  disabled={disabled || offline || !!busy}
                  onClick={() => void run("screenshot", { action: "screenshot" })}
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

      {/* Tab 2: File Management */}
      {tab === "files" && (
        <div className={`grid gap-3 ${bodyPad}`}>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className={`${buttonQuiet} min-h-8 px-2 text-xs`}
              disabled={disabled || offline || !!busy || !parentDir}
              title={t("上级目录")}
              onClick={() => parentDir && void listDirectory(parentDir)}
            >
              <ArrowUp size={13} aria-hidden="true" />
            </button>
            <input
              className={`${input} min-h-8 min-w-0 flex-1 font-mono text-xs`}
              placeholder="C:\\"
              value={fsPath}
              disabled={disabled || offline}
              onChange={(e) => setFsPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && fsPath.trim()) {
                  e.preventDefault();
                  void listDirectory(fsPath);
                }
              }}
            />
            <button
              type="button"
              className={`${button} min-h-8 px-2.5 text-xs`}
              disabled={disabled || offline || !fsPath.trim() || !!busy}
              onClick={() => void listDirectory(fsPath)}
            >
              <RefreshCw size={13} className={busy === "fs.list" ? "animate-spin" : ""} aria-hidden="true" />
              {t("打开")}
            </button>
            <input
              ref={uploadInputRef}
              type="file"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                void handleUpload(file);
              }}
            />
            <button
              type="button"
              className={`${button} min-h-8 px-2.5 text-xs`}
              disabled={disabled || offline || !!busy}
              onClick={() => uploadInputRef.current?.click()}
            >
              <Upload size={13} aria-hidden="true" />
              {t("上传")}
            </button>
          </div>

          {allowedRoots.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {allowedRoots.map((root) => (
                <button
                  key={root}
                  type="button"
                  className={`rounded-lg border px-2 py-0.5 font-mono text-[11px] transition-colors ${
                    fsPath === root
                      ? "border-mint/40 bg-mint/10 text-ink"
                      : "border-ink/10 text-ink/60 hover:bg-ink/5 hover:text-ink"
                  }`}
                  disabled={disabled || offline || !!busy}
                  onClick={() => void listDirectory(root)}
                >
                  {root}
                </button>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <input
                className={`${input} min-h-8 min-w-0 flex-1 font-mono text-xs`}
                placeholder={t("新建文件夹名称")}
                value={newDirName}
                disabled={disabled || offline}
                onChange={(e) => setNewDirName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && newDirName.trim()) {
                    e.preventDefault();
                    void createDirectory();
                  }
                }}
              />
              <button
                type="button"
                className={`${buttonQuiet} min-h-8 shrink-0 px-2.5 text-xs`}
                disabled={disabled || offline || !newDirName.trim() || !!busy}
                onClick={() => void createDirectory()}
              >
                <FolderPlus size={13} aria-hidden="true" />
                {t("新建目录")}
              </button>
            </div>
            <span className="text-[11px] text-ink/45">
              {t("支持解包 .opt / .app / .zip / .7z · 单文件上传上限 512 KB")}
            </span>
          </div>

          {arcForm && (
            <div className="grid gap-2.5 rounded-xl border border-mint/30 bg-mint/[0.04] p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex items-center gap-1 rounded-lg border border-ink/10 bg-panel p-0.5">
                  <button
                    type="button"
                    className={`focus-ring inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs transition-colors ${
                      arcForm.smart ? "bg-mint/15 font-medium text-ink" : "text-ink/60 hover:text-ink"
                    }`}
                    onClick={() =>
                      setArcForm({
                        ...arcForm,
                        smart: true,
                        destDir: gameDataDirOptions[0]?.dir ?? arcForm.destDir,
                      })
                    }
                  >
                    <Sparkles size={12} className="text-mint" aria-hidden="true" />
                    {t("智能解包")}
                  </button>
                  <button
                    type="button"
                    className={`focus-ring inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs transition-colors ${
                      !arcForm.smart ? "bg-ink/[0.07] font-medium text-ink" : "text-ink/60 hover:text-ink"
                    }`}
                    onClick={() =>
                      setArcForm({
                        ...arcForm,
                        smart: false,
                        destDir: defaultExtractDir(arcForm.path),
                      })
                    }
                  >
                    <PackageOpen size={12} aria-hidden="true" />
                    {t("普通解包")}
                  </button>
                </div>
                <button
                  type="button"
                  className="rounded p-1 text-ink/55 hover:text-ink"
                  onClick={() => setArcForm(null)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
              <p className="truncate font-mono text-[11px] text-ink/65">{arcForm.path}</p>

              {arcForm.smart ? (
                <div className="grid gap-2">
                  <p className="text-[11px] leading-relaxed text-ink/60">
                    {t("先解压到临时目录并递归扫描所有子文件夹，自动识别包含 DataConfig.xml 或 data.conf 的游戏数据包。")}
                  </p>
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name={`arc-smart-mode-${device.id}`}
                        checked={!arcForm.autoPlace}
                        onChange={() => setArcForm({ ...arcForm, autoPlace: false })}
                      />
                      <span>{t("扫描后询问放置位置")}</span>
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name={`arc-smart-mode-${device.id}`}
                        checked={arcForm.autoPlace}
                        onChange={() =>
                          setArcForm({
                            ...arcForm,
                            autoPlace: true,
                            destDir: gameDataDirOptions[0]?.dir ?? arcForm.destDir,
                          })
                        }
                      />
                      <span>{t("自动放置到指定游戏目录")}</span>
                    </label>
                  </div>
                  {arcForm.autoPlace && (
                    <div className="grid gap-1.5">
                      {gameDataDirOptions.length > 0 && (
                        <select
                          className={`${input} min-h-8 text-xs`}
                          value={gameDataDirOptions.some((o) => o.dir === arcForm.destDir) ? arcForm.destDir : "__custom__"}
                          disabled={disabled || offline || arcActive}
                          onChange={(e) => {
                            if (e.target.value !== "__custom__") {
                              setArcForm({ ...arcForm, destDir: e.target.value });
                            }
                          }}
                        >
                          {gameDataDirOptions.map((opt) => (
                            <option key={`${opt.programName}-${opt.dir}`} value={opt.dir}>
                              {`${opt.gameName} · ${opt.dir}`}
                            </option>
                          ))}
                          <option value="__custom__">{t("手动输入目录…")}</option>
                        </select>
                      )}
                      <input
                        className={`${input} min-h-8 font-mono text-xs`}
                        placeholder="D:\Games\maimai\option"
                        value={arcForm.destDir}
                        disabled={disabled || offline || arcActive}
                        onChange={(e) => setArcForm({ ...arcForm, destDir: e.target.value })}
                      />
                    </div>
                  )}
                  {gameDataDirOptions.length === 0 && (
                    <p className="text-[11px] text-amber-700 dark:text-amber-400">
                      {t("尚未在资源设置中为游戏配置数据包目录，可在确认时手动填写目标目录。")}
                    </p>
                  )}
                </div>
              ) : (
                <label className="grid gap-1">
                  <span className="text-[11px] text-ink/60">{t("解包输出目录")}</span>
                  <input
                    className={`${input} min-h-8 font-mono text-xs`}
                    value={arcForm.destDir}
                    disabled={disabled || offline || arcActive}
                    onChange={(e) => setArcForm({ ...arcForm, destDir: e.target.value })}
                  />
                </label>
              )}

              {needsArchivePasswordField(arcForm.path) && (
                <label className="grid gap-1">
                  <span className="text-[11px] text-ink/60">{t("解压密码（无密码留空）")}</span>
                  <input
                    type="password"
                    className={`${input} min-h-8 font-mono text-xs`}
                    placeholder={t("可选")}
                    value={arcForm.password}
                    disabled={disabled || offline || arcActive}
                    onChange={(e) => setArcForm({ ...arcForm, password: e.target.value })}
                  />
                </label>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-3">
                  <label className="inline-flex cursor-pointer items-center gap-1.5">
                    <input
                      type="radio"
                      name={`arc-conflict-${device.id}`}
                      checked={arcForm.conflict === "skip"}
                      onChange={() => setArcForm({ ...arcForm, conflict: "skip" })}
                    />
                    <span>{t(arcForm.smart ? "跳过同名数据包" : "跳过同名文件")}</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5">
                    <input
                      type="radio"
                      name={`arc-conflict-${device.id}`}
                      checked={arcForm.conflict === "overwrite"}
                      onChange={() => setArcForm({ ...arcForm, conflict: "overwrite" })}
                    />
                    <span>{t(arcForm.smart ? "覆盖同名数据包" : "覆盖同名文件")}</span>
                  </label>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className={`${buttonQuiet} min-h-8 px-2.5 text-xs`}
                    onClick={() => setArcForm(null)}
                  >
                    {t("取消")}
                  </button>
                  <button
                    type="button"
                    className={`${primary} min-h-8 px-3 text-xs`}
                    disabled={
                      disabled ||
                      offline ||
                      !!busy ||
                      arcActive ||
                      arcAwaitingConfirm ||
                      ((!arcForm.smart || arcForm.autoPlace) && !arcForm.destDir.trim())
                    }
                    onClick={() => void startArchiveExtract()}
                  >
                    {arcForm.smart ? <Sparkles size={13} aria-hidden="true" /> : <PackageOpen size={13} aria-hidden="true" />}
                    {busy === "archive.extract"
                      ? t("启动中…")
                      : t(arcForm.smart ? "开始智能解包" : "开始解包")}
                  </button>
                </div>
              </div>
            </div>
          )}

          {arcTask && (
            <div className="grid gap-2 rounded-xl border border-ink/10 bg-panel p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      arcTask.status === "completed"
                        ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                        : arcTask.status === "awaiting_confirm"
                          ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                          : arcTask.status === "failed" || arcTask.status === "cancelled"
                            ? "bg-coral/10 text-coral"
                            : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
                    }`}
                  >
                    {t(
                      arcTask.status === "extracting"
                        ? "解包中"
                        : arcTask.status === "awaiting_confirm"
                          ? "待确认放置"
                          : arcTask.status === "placing"
                            ? "正在放置"
                            : arcTask.status === "completed"
                              ? "已完成"
                              : arcTask.status === "cancelled"
                                ? "已取消"
                                : "已失败",
                    )}
                  </span>
                  {arcTask.smart && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-mint/10 px-2 py-0.5 text-[11px] font-medium text-mint">
                      <Sparkles size={10} aria-hidden="true" />
                      {t("智能解包")}
                    </span>
                  )}
                  <span className="truncate font-mono font-medium text-ink">{arcTask.name}</span>
                </div>
                {arcActive ? (
                  <button
                    type="button"
                    className={`${buttonQuiet} min-h-7 px-2 text-[11px] text-coral`}
                    disabled={disabled || offline || !!busy}
                    onClick={() => void cancelArchiveExtract()}
                  >
                    {t("取消解包")}
                  </button>
                ) : arcAwaitingConfirm ? (
                  <button
                    type="button"
                    className={`${buttonQuiet} min-h-7 px-2 text-[11px] text-coral`}
                    disabled={disabled || offline || !!busy}
                    onClick={() => void discardSmartUnpack()}
                  >
                    {t("放弃并清理")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`${buttonQuiet} min-h-7 px-2 text-[11px]`}
                    onClick={() => setArcTask(null)}
                  >
                    {t("清除记录")}
                  </button>
                )}
              </div>

              {arcAwaitingConfirm ? (
                <div className="grid gap-2.5 border-t border-ink/[0.08] pt-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-ink">
                      {t("识别到 {count} 个游戏数据包，请选择放置目录：", { count: (arcTask.packages ?? []).length })}
                    </span>
                    {gameDataDirOptions.length > 0 && (
                      <select
                        className={`${input} min-h-7 max-w-full text-[11px]`}
                        defaultValue=""
                        onChange={(e) => {
                          const chosenDir = e.target.value;
                          if (!chosenDir) return;
                          setSmartDrafts((prev) => prev.map((d) => ({ ...d, destDir: chosenDir })));
                        }}
                      >
                        <option value="">{t("一键应用目标目录到全部…")}</option>
                        {gameDataDirOptions.map((opt) => (
                          <option key={`bulk-${opt.programName}-${opt.dir}`} value={opt.dir}>
                            {`${opt.gameName} · ${opt.dir}`}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div className="grid max-h-64 gap-2 overflow-y-auto pr-0.5">
                    {(arcTask.packages ?? []).map((pkg) => {
                      const draft = smartDrafts.find((d) => d.packageId === pkg.id);
                      if (!draft) return null;
                      return (
                        <div
                          key={pkg.id}
                          className={`grid gap-2 rounded-lg border p-2.5 ${
                            draft.selected ? "border-mint/30 bg-mint/[0.03]" : "border-ink/10 bg-ink/[0.015] opacity-65"
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <label className="inline-flex min-w-0 cursor-pointer items-center gap-2">
                              <input
                                type="checkbox"
                                checked={draft.selected}
                                onChange={(e) =>
                                  setSmartDrafts((prev) =>
                                    prev.map((d) => (d.packageId === pkg.id ? { ...d, selected: e.target.checked } : d)),
                                  )
                                }
                              />
                              <span className="truncate font-mono font-medium text-ink">{pkg.name}</span>
                            </label>
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-ink/55">
                              <span className="rounded bg-ink/[0.06] px-1.5 py-0.5 font-mono text-[10px]">{pkg.marker}</span>
                              <span className="tabular-nums">{t("{count} 文件", { count: pkg.fileCount })}</span>
                              <span className="tabular-nums">{formatBytes(pkg.totalBytes)}</span>
                            </div>
                          </div>
                          {pkg.relPath !== "." && (
                            <p className="truncate font-mono text-[11px] text-ink/45">
                              {t("压缩包内路径：{path}", { path: pkg.relPath })}
                            </p>
                          )}
                          {draft.selected && (
                            <div className="grid gap-1.5 sm:grid-cols-[minmax(0,0.45fr)_minmax(0,1fr)]">
                              <input
                                className={`${input} min-h-7 font-mono text-[11px]`}
                                aria-label={t("目标文件夹名称")}
                                placeholder={pkg.name}
                                value={draft.folderName}
                                onChange={(e) =>
                                  setSmartDrafts((prev) =>
                                    prev.map((d) => (d.packageId === pkg.id ? { ...d, folderName: e.target.value } : d)),
                                  )
                                }
                              />
                              <div className="grid gap-1">
                                {gameDataDirOptions.length > 0 && (
                                  <select
                                    className={`${input} min-h-7 text-[11px]`}
                                    value={gameDataDirOptions.some((o) => o.dir === draft.destDir) ? draft.destDir : "__custom__"}
                                    onChange={(e) => {
                                      setSmartDrafts((prev) =>
                                        prev.map((d) =>
                                          d.packageId === pkg.id
                                            ? { ...d, destDir: e.target.value === "__custom__" ? "" : e.target.value }
                                            : d,
                                        ),
                                      );
                                    }}
                                  >
                                    {gameDataDirOptions.map((opt) => (
                                      <option key={`${pkg.id}-${opt.programName}-${opt.dir}`} value={opt.dir}>
                                        {`${opt.gameName} · ${opt.dir}`}
                                      </option>
                                    ))}
                                    <option value="__custom__">{t("手动输入目录…")}</option>
                                  </select>
                                )}
                                {(!gameDataDirOptions.length || !gameDataDirOptions.some((o) => o.dir === draft.destDir)) && (
                                  <input
                                    className={`${input} min-h-7 font-mono text-[11px]`}
                                    placeholder="D:\Games\maimai\option"
                                    value={draft.destDir}
                                    onChange={(e) =>
                                      setSmartDrafts((prev) =>
                                        prev.map((d) => (d.packageId === pkg.id ? { ...d, destDir: e.target.value } : d)),
                                      )
                                    }
                                  />
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex flex-wrap items-center gap-3">
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="radio"
                          name={`arc-smart-conflict-${device.id}`}
                          checked={smartConflict === "skip"}
                          onChange={() => setSmartConflict("skip")}
                        />
                        <span>{t("跳过同名数据包")}</span>
                      </label>
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="radio"
                          name={`arc-smart-conflict-${device.id}`}
                          checked={smartConflict === "overwrite"}
                          onChange={() => setSmartConflict("overwrite")}
                        />
                        <span>{t("覆盖同名数据包")}</span>
                      </label>
                    </div>
                    <button
                      type="button"
                      className={`${primary} min-h-8 px-3 text-xs`}
                      disabled={
                        disabled ||
                        offline ||
                        !!busy ||
                        smartDrafts.filter((d) => d.selected && d.destDir.trim()).length === 0
                      }
                      onClick={() => void applySmartUnpack()}
                    >
                      <Sparkles size={13} aria-hidden="true" />
                      {busy === "archive.smartApply" ? t("放置中…") : t("确认放置")}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="grid gap-1">
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-ink/10">
                    <div
                      className={`h-full transition-all ${
                        arcTask.status === "failed" ? "bg-coral" : "bg-emerald-500"
                      }`}
                      style={{ width: `${arcPercent}%` }}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink/55 tabular-nums">
                    <span>
                      {arcTask.smart && arcTask.status === "completed"
                        ? t("已放置 {placed} 个数据包 · 跳过 {skipped} 个", {
                            placed: arcTask.placedCount ?? 0,
                            skipped: arcTask.skippedPackages ?? 0,
                          })
                        : t("已解压 {done} 个文件 · 跳过 {skipped} 个", {
                            done: arcTask.extractedFiles,
                            skipped: arcTask.skippedFiles,
                          })}
                    </span>
                    <span>
                      {`${formatBytes(arcTask.extractedBytes)}${
                        arcTask.totalBytes > 0 ? ` / ${formatBytes(arcTask.totalBytes)}` : ""
                      }`}
                    </span>
                  </div>
                  {arcTask.currentFile && (arcTask.status === "extracting" || arcTask.status === "placing") && (
                    <p className="truncate font-mono text-[11px] text-ink/65">
                      {t(arcTask.status === "placing" ? "正在放置：{name}" : "正在解包：{name}", {
                        name: arcTask.currentFile,
                      })}
                    </p>
                  )}
                  {arcTask.status === "completed" && arcTask.smart && (arcTask.placedPackages?.length ?? 0) > 0 ? (
                    <div className="mt-1 grid gap-1 border-t border-ink/[0.06] pt-1.5">
                      {arcTask.placedPackages!.map((placed) => (
                        <p key={`${placed.packageId}-${placed.destPath}`} className="truncate font-mono text-[11px] text-ink/65">
                          <span className={placed.status === "skipped" ? "text-amber-600 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400"}>
                            {placed.status === "skipped" ? t("[跳过] ") : t("[已放置] ")}
                          </span>
                          {placed.destPath}
                        </p>
                      ))}
                    </div>
                  ) : (
                    arcTask.status === "completed" && (
                      <p className="truncate font-mono text-[11px] text-ink/60">
                        {t("输出目录：{path}", { path: arcTask.destDir })}
                      </p>
                    )
                  )}
                  {arcTask.error && <p className="text-[11px] text-coral">{arcTask.error}</p>}
                </div>
              )}
            </div>
          )}

          {moving && (
            <div className="grid gap-2.5 rounded-xl border border-ink/15 bg-ink/[0.025] p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-medium text-ink">
                  <FolderInput size={14} className="text-mint" aria-hidden="true" />
                  {t(moving.entry.isDir ? "移动文件夹" : "移动文件")}
                </span>
                <button
                  type="button"
                  className="rounded p-1 text-ink/55 hover:text-ink"
                  onClick={() => setMoving(null)}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
              <p className="truncate font-mono text-[11px] text-ink/65">{moving.entry.path}</p>
              <div className="grid gap-1.5">
                <span className="text-[11px] text-ink/60">{t("目标目录")}</span>
                {(gameDataDirOptions.length > 0 || allowedRoots.length > 0) && (
                  <select
                    className={`${input} min-h-8 text-xs`}
                    value={
                      gameDataDirOptions.some((o) => o.dir === moving.destDir) || allowedRoots.includes(moving.destDir)
                        ? moving.destDir
                        : "__custom__"
                    }
                    disabled={disabled || offline || !!busy}
                    onChange={(e) => {
                      setMoving({
                        ...moving,
                        destDir: e.target.value === "__custom__" ? "" : e.target.value,
                      });
                    }}
                  >
                    {gameDataDirOptions.map((opt) => (
                      <option key={`mv-game-${opt.programName}-${opt.dir}`} value={opt.dir}>
                        {`${opt.gameName} · ${opt.dir}`}
                      </option>
                    ))}
                    {allowedRoots
                      .filter((root) => !gameDataDirOptions.some((o) => o.dir === root))
                      .map((root) => (
                        <option key={`mv-root-${root}`} value={root}>
                          {root}
                        </option>
                      ))}
                    <option value="__custom__">{t("手动输入目录…")}</option>
                  </select>
                )}
                <input
                  className={`${input} min-h-8 font-mono text-xs`}
                  placeholder="D:\Games\maimai\option"
                  value={moving.destDir}
                  disabled={disabled || offline || !!busy}
                  onChange={(e) => setMoving({ ...moving, destDir: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && moving.destDir.trim()) {
                      e.preventDefault();
                      void confirmMove();
                    }
                  }}
                />
                {moving.destDir.trim() && (
                  <p className="truncate font-mono text-[11px] text-ink/50">
                    {t("目标路径：{path}", { path: joinChildPath(moving.destDir, moving.entry.name) })}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={moving.overwrite}
                    onChange={(e) => setMoving({ ...moving, overwrite: e.target.checked })}
                  />
                  <span>{t("覆盖同名文件或目录")}</span>
                </label>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className={`${buttonQuiet} min-h-8 px-2.5 text-xs`}
                    onClick={() => setMoving(null)}
                  >
                    {t("取消")}
                  </button>
                  <button
                    type="button"
                    className={`${primary} min-h-8 px-3 text-xs`}
                    disabled={disabled || offline || !!busy || !moving.destDir.trim()}
                    onClick={() => void confirmMove()}
                  >
                    <FolderInput size={13} aria-hidden="true" />
                    {busy === "fs.move" ? t("移动中…") : t("确认移动")}
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className={openFile ? "grid gap-3 xl:grid-cols-[minmax(15rem,0.85fr)_minmax(0,1.15fr)] xl:items-start" : "grid gap-2"}>
            <div className="grid gap-1.5">
              <div className="max-h-[24rem] overflow-y-auto rounded-xl border border-ink/10 bg-panel">
                {fsEntries.length > 0 ? (
                  fsEntries.map((entry) => (
                    <div
                      key={entry.path}
                      className={`flex flex-wrap items-center justify-between gap-2 border-b border-ink/[0.06] px-3 py-2 text-xs last:border-b-0 ${
                        openFile?.path === entry.path ? "bg-mint/[0.06]" : ""
                      }`}
                    >
                      {renaming?.from === entry.path ? (
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <input
                            className={`${input} min-h-7 min-w-0 flex-1 font-mono text-xs`}
                            value={renaming.to}
                            onChange={(e) => setRenaming({ ...renaming, to: e.target.value })}
                          />
                          <button
                            type="button"
                            className="rounded bg-ink px-2 py-1 text-[11px] text-white"
                            disabled={!!busy}
                            onClick={() => void confirmRename()}
                          >
                            {t("保存")}
                          </button>
                          <button
                            type="button"
                            className="text-[11px] text-ink/55 hover:text-ink"
                            onClick={() => setRenaming(null)}
                          >
                            {t("取消")}
                          </button>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:underline"
                            disabled={disabled || offline || !!busy}
                            onClick={() =>
                              entry.isDir ? void listDirectory(entry.path) : void openTextFile(entry.path)
                            }
                          >
                            {entry.isDir ? (
                              <Folder size={13} className="shrink-0 text-amber-600" aria-hidden="true" />
                            ) : (
                              <FileText size={13} className="shrink-0 text-ink/55" aria-hidden="true" />
                            )}
                            <span className="truncate font-mono">{entry.name}</span>
                          </button>
                          <div className="flex shrink-0 items-center gap-1.5 text-ink/50">
                            {!entry.isDir && <span className="tabular-nums">{formatBytes(entry.size)}</span>}
                            {!entry.isDir && isExtractableArchive(entry.name) && (
                              <button
                                type="button"
                                className="rounded p-1 text-mint hover:bg-mint/10"
                                title={t("解包 / 解压")}
                                disabled={disabled || offline || !!busy || arcActive}
                                onClick={() => openArchiveExtract(entry.path)}
                              >
                                <PackageOpen size={12} aria-hidden="true" />
                              </button>
                            )}
                            {!entry.isDir && (
                              <button
                                type="button"
                                className="rounded p-1 hover:bg-ink/5 hover:text-ink"
                                title={t("下载")}
                                disabled={disabled || offline || !!busy}
                                onClick={() => void downloadFile(entry.path, entry.name)}
                              >
                                <Download size={12} aria-hidden="true" />
                              </button>
                            )}
                            <button
                              type="button"
                              className="rounded p-1 hover:bg-ink/5 hover:text-ink"
                              title={t("移动")}
                              disabled={disabled || offline || !!busy}
                              onClick={() => {
                                setRenaming(null);
                                setConfirmDeletePath(null);
                                setArcForm(null);
                                setMoving({
                                  entry,
                                  destDir: gameDataDirOptions[0]?.dir || parentDir || fsPath || defaultRoot,
                                  overwrite: false,
                                });
                              }}
                            >
                              <FolderInput size={12} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="rounded p-1 hover:bg-ink/5 hover:text-ink"
                              title={t("重命名")}
                              disabled={disabled || offline || !!busy}
                              onClick={() => {
                                setMoving(null);
                                setRenaming({ from: entry.path, to: entry.path });
                              }}
                            >
                              <Pencil size={12} aria-hidden="true" />
                            </button>
                            {confirmDeletePath === entry.path ? (
                              <span className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  className="rounded bg-coral px-1.5 py-0.5 text-[11px] text-white"
                                  disabled={!!busy}
                                  onClick={() => void deleteEntry(entry)}
                                >
                                  {t("删除")}
                                </button>
                                <button
                                  type="button"
                                  className="text-[11px] text-ink/55 hover:text-ink"
                                  onClick={() => setConfirmDeletePath(null)}
                                >
                                  {t("取消")}
                                </button>
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="rounded p-1 text-coral/80 hover:bg-coral/10 hover:text-coral"
                                title={t("删除")}
                                disabled={disabled || offline || !!busy}
                                onClick={() => setConfirmDeletePath(entry.path)}
                              >
                                <Trash2 size={12} aria-hidden="true" />
                              </button>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  ))
                ) : !fsLoaded ? (
                  <div className="flex flex-col items-center justify-center gap-2.5 px-4 py-8 text-center">
                    <p className="text-xs text-ink/55">{t("浏览、读写与上传（单文件上限 512 KB）")}</p>
                    <button
                      type="button"
                      className={`${button} min-h-8 px-3 text-xs`}
                      disabled={disabled || offline || !fsPath.trim() || !!busy}
                      onClick={() => void listDirectory(fsPath || defaultRoot)}
                    >
                      <Folder size={13} aria-hidden="true" />
                      {t("浏览目录")}
                    </button>
                  </div>
                ) : (
                  <p className="px-4 py-6 text-center text-xs text-ink/50">{t("目录为空")}</p>
                )}
              </div>
              {fsTruncated && (
                <p className="text-[11px] text-ink/50">{t("目录条目较多，仅显示前 1000 项")}</p>
              )}
            </div>

            {openFile && (
              <div className="grid gap-2 rounded-xl border border-ink/10 bg-ink/[0.02] p-3">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-mono text-ink/80">{openFile.path}</span>
                    {openFile.dirty && (
                      <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        {t("未保存")}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      className={`${primary} min-h-7 px-2.5 text-xs`}
                      disabled={disabled || offline || !!busy || !openFile.dirty}
                      onClick={() => void saveOpenFile()}
                    >
                      <Save size={12} aria-hidden="true" />
                      {t("保存")}
                    </button>
                    <button
                      type="button"
                      className="rounded p-1 text-ink/55 hover:text-ink"
                      aria-label={t("关闭")}
                      onClick={() => setOpenFile(null)}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <textarea
                  rows={14}
                  className={`${input} w-full font-mono text-xs`}
                  value={openFile.content}
                  onChange={(e) => setOpenFile({ ...openFile, content: e.target.value, dirty: true })}
                />
              </div>
            )}
          </div>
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
