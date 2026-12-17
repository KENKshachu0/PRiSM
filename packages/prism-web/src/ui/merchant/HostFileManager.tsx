import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Copy,
  Download,
  FileText,
  Folder,
  FolderInput,
  FolderPlus,
  MoreHorizontal,
  PackageOpen,
  Pencil,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  Api,
  type HostArchiveTask,
  type HostCommandInput,
  type HostFsEntry,
  type HostProgram,
} from "../../api";
import { useI18n } from "../../i18n";
import {
  isValidEntryName,
  readRememberedHostFilePanes,
  saveRememberedHostFilePanes,
  suggestCopyName,
  type HostFilePaneId,
} from "./host-file-state";
import { button, buttonQuiet, input, primary } from "./shared";

const MAX_UPLOAD_BYTES = 512 * 1024;
const INTERNAL_DRAG_MIME = "application/x-prism-host-entry";

type PaneId = HostFilePaneId;
type TransferMode = "move" | "copy";

type PaneState = {
  path: string;
  entries: HostFsEntry[];
  loaded: boolean;
  truncated: boolean;
  loading: boolean;
};

type GameDataDirOption = {
  gameName: string;
  programName: string;
  dir: string;
};

type InternalDragPayload = {
  fromPane: PaneId;
  entry: HostFsEntry;
};

type TransferDraft = {
  mode: TransferMode;
  pane: PaneId;
  entry: HostFsEntry;
  destDir: string;
  destName: string;
  overwrite: boolean;
};

type ArchiveFormDraft = {
  path: string;
  destDir: string;
  conflict: "skip" | "overwrite";
  password: string;
  smart: boolean;
  autoPlace: boolean;
};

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

function baseNameOf(raw: string): string {
  const trimmed = raw.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const idx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  return idx >= 0 ? trimmed.slice(idx + 1) || trimmed : trimmed;
}

function normalizePathKey(raw: string): string {
  return raw.trim().replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

function isSameOrChildPath(candidate: string, ancestor: string): boolean {
  const c = normalizePathKey(candidate);
  const a = normalizePathKey(ancestor);
  if (!c || !a) return false;
  return c === a || c.startsWith(`${a}\\`);
}

function isExtractableArchive(name: string): boolean {
  return /\.(opt|app|zip|7z)$/i.test(name.trim());
}

function isExecutableFile(name: string): boolean {
  return /\.exe$/i.test(name.trim());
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

export function HostFileManager({
  deviceId,
  visible = true,
  statusLoaded = true,
  disabled,
  offline,
  busy,
  allowedRoots,
  programs,
  initialArchiveTask,
  pendingExtractPath,
  onPendingExtractConsumed,
  onActivePathChange,
  onApplyUpdatePath,
  run,
  setMessage,
  setError,
  onIndicatorChange,
}: {
  deviceId: string;
  visible?: boolean;
  statusLoaded?: boolean;
  disabled: boolean;
  offline: boolean;
  busy: string;
  allowedRoots: string[];
  programs: HostProgram[];
  initialArchiveTask: HostArchiveTask | null;
  pendingExtractPath?: string | null;
  onPendingExtractConsumed?: () => void;
  onActivePathChange?: (path: string) => void;
  onApplyUpdatePath?: (path: string) => void;
  run: (label: string, command: HostCommandInput) => Promise<Record<string, unknown> | null>;
  setMessage: (msg: string) => void;
  setError: (err: string) => void;
  onIndicatorChange?: (state: { dirty: boolean; arcActive: boolean; arcAwaitingConfirm: boolean }) => void;
}) {
  const { t } = useI18n();
  const gameDataDirOptions: GameDataDirOption[] = programs.flatMap((prog) =>
    (prog.dataDirs ?? []).map((dir) => ({
      gameName: prog.title?.trim() || prog.name,
      programName: prog.name,
      dir,
    })),
  );

  const defaultLeftRoot = allowedRoots[0] ?? "C:\\";
  const defaultRightRoot = gameDataDirOptions[0]?.dir ?? allowedRoots[1] ?? allowedRoots[0] ?? "C:\\";

  const rememberedInitialRef = useRef(readRememberedHostFilePanes(deviceId));
  const initialLeftPath = rememberedInitialRef.current?.leftPath || defaultLeftRoot;
  const initialRightPath = rememberedInitialRef.current?.rightPath || defaultRightRoot;
  const initialActivePane = rememberedInitialRef.current?.activePane ?? "left";

  const [activePane, setActivePane] = useState<PaneId>(initialActivePane);
  const [panes, setPanes] = useState<Record<PaneId, PaneState>>({
    left: { path: initialLeftPath, entries: [], loaded: false, truncated: false, loading: false },
    right: { path: initialRightPath, entries: [], loaded: false, truncated: false, loading: false },
  });
  const [pathDrafts, setPathDrafts] = useState<Record<PaneId, string>>({
    left: initialLeftPath,
    right: initialRightPath,
  });

  const rememberedPathsRef = useRef<{ left: string; right: string }>({
    left: initialLeftPath,
    right: initialRightPath,
  });
  const activePaneRef = useRef<PaneId>(initialActivePane);

  // Inline lightweight controls
  const [mkdirPane, setMkdirPane] = useState<PaneId | null>(null);
  const [newDirName, setNewDirName] = useState("");
  const [menuKey, setMenuKey] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ pane: PaneId; entry: HostFsEntry; name: string } | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);

  // Non-blocking companion panel (shown alongside or below the dual panes without hiding them)
  const [openFile, setOpenFile] = useState<{ path: string; content: string; dirty: boolean } | null>(null);
  const [pendingPanelAction, setPendingPanelAction] = useState<{ run: () => void } | null>(null);
  const [transfer, setTransfer] = useState<TransferDraft | null>(null);
  const [arcForm, setArcForm] = useState<ArchiveFormDraft | null>(null);
  const [arcTask, setArcTask] = useState<HostArchiveTask | null>(initialArchiveTask);
  const [confirmViewOpen, setConfirmViewOpen] = useState(false);
  const [smartDrafts, setSmartDrafts] = useState<
    Array<{ packageId: string; selected: boolean; folderName: string; destDir: string }>
  >([]);
  const [smartConflict, setSmartConflict] = useState<"skip" | "overwrite">("skip");
  const [smartDraftTaskId, setSmartDraftTaskId] = useState<string | null>(null);

  // Drag-and-drop state
  const [draggingInternal, setDraggingInternal] = useState<InternalDragPayload | null>(null);
  const [dropTargetPane, setDropTargetPane] = useState<{
    pane: PaneId;
    kind: "internal-move" | "internal-copy" | "external";
  } | null>(null);
  const [dropTargetFolder, setDropTargetFolder] = useState<{ path: string; op: TransferMode } | null>(null);

  const uploadLeftRef = useRef<HTMLInputElement | null>(null);
  const uploadRightRef = useRef<HTMLInputElement | null>(null);
  const initializedRef = useRef(false);
  const lastSyncedInitialRef = useRef<{ taskId: string; status: string } | null>(
    initialArchiveTask ? { taskId: initialArchiveTask.taskId, status: initialArchiveTask.status } : null,
  );

  const selectActivePane = useCallback(
    (pane: PaneId) => {
      activePaneRef.current = pane;
      setActivePane(pane);
      saveRememberedHostFilePanes(deviceId, {
        leftPath: rememberedPathsRef.current.left,
        rightPath: rememberedPathsRef.current.right,
        activePane: pane,
      });
    },
    [deviceId],
  );

  useEffect(() => {
    if (!initialArchiveTask) return;
    const prev = lastSyncedInitialRef.current;
    if (!prev || prev.taskId !== initialArchiveTask.taskId || prev.status !== initialArchiveTask.status) {
      lastSyncedInitialRef.current = {
        taskId: initialArchiveTask.taskId,
        status: initialArchiveTask.status,
      };
      setArcTask(initialArchiveTask);
    }
  }, [initialArchiveTask]);

  const arcActive = arcTask?.status === "extracting" || arcTask?.status === "placing";
  const arcAwaitingConfirm = arcTask?.status === "awaiting_confirm";

  useEffect(() => {
    onIndicatorChange?.({
      dirty: !!openFile?.dirty,
      arcActive,
      arcAwaitingConfirm,
    });
  }, [arcActive, arcAwaitingConfirm, onIndicatorChange, openFile?.dirty]);

  useEffect(() => {
    const p = panes[activePane].path;
    if (p) onActivePathChange?.(p);
  }, [activePane, onActivePathChange, panes]);

  // Initialize smart placement drafts when a task enters awaiting_confirm
  useEffect(() => {
    if (arcTask?.status !== "awaiting_confirm" || !arcTask.taskId) return;
    if (smartDraftTaskId === arcTask.taskId) return;
    const defaultDir = arcTask.destDir || gameDataDirOptions[0]?.dir || defaultRightRoot;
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
    setOpenFile((prev) => (prev?.dirty ? prev : null));
    setTransfer(null);
    setArcForm(null);
    setConfirmViewOpen(true);
  }, [arcTask, defaultRightRoot, gameDataDirOptions, smartDraftTaskId]);

  const listPane = useCallback(
    async (pane: PaneId, targetPath: string, fallbackPath?: string) => {
      const trimmed = targetPath.trim();
      if (!trimmed || disabled || offline) return;
      setPanes((prev) => ({ ...prev, [pane]: { ...prev[pane], loading: true } }));
      try {
        const res = await Api.hostCommand(deviceId, { action: "fs.list", path: trimmed });
        if (!res.ok) {
          if (fallbackPath && normalizePathKey(fallbackPath) !== normalizePathKey(trimmed)) {
            await listPane(pane, fallbackPath);
            return;
          }
          setError(res.error ?? t("读取目录失败"));
          setPanes((prev) => ({ ...prev, [pane]: { ...prev[pane], loading: false } }));
          return;
        }
        const result = res.result ?? {};
        const resolved = typeof result.path === "string" ? result.path : trimmed;
        const entries = Array.isArray(result.entries) ? (result.entries as HostFsEntry[]) : [];
        rememberedPathsRef.current = { ...rememberedPathsRef.current, [pane]: resolved };
        saveRememberedHostFilePanes(deviceId, {
          leftPath: rememberedPathsRef.current.left,
          rightPath: rememberedPathsRef.current.right,
          activePane: activePaneRef.current,
        });
        setPanes((prev) => ({
          ...prev,
          [pane]: {
            path: resolved,
            entries,
            loaded: true,
            truncated: result.truncated === true,
            loading: false,
          },
        }));
        setPathDrafts((prev) => ({ ...prev, [pane]: resolved }));
        setMenuKey(null);
        setConfirmDeleteKey(null);
      } catch (e) {
        if (fallbackPath && normalizePathKey(fallbackPath) !== normalizePathKey(trimmed)) {
          await listPane(pane, fallbackPath);
          return;
        }
        setError(e instanceof Error ? e.message : t("读取目录失败"));
        setPanes((prev) => ({ ...prev, [pane]: { ...prev[pane], loading: false } }));
      }
    },
    [deviceId, disabled, offline, setError, t],
  );

  // Auto-load both panes once when visible, online, and host config/roots are known
  useEffect(() => {
    if (initializedRef.current || !visible || !statusLoaded || disabled || offline) return;
    initializedRef.current = true;
    const remembered = rememberedInitialRef.current;
    const leftTarget = remembered?.leftPath || defaultLeftRoot;
    const rightTarget = remembered?.rightPath || defaultRightRoot;
    void listPane("left", leftTarget, remembered?.leftPath ? defaultLeftRoot : undefined);
    void listPane("right", rightTarget, remembered?.rightPath ? defaultRightRoot : undefined);
  }, [defaultLeftRoot, defaultRightRoot, disabled, listPane, offline, statusLoaded, visible]);

  const refreshLoadedPanes = useCallback(async () => {
    const tasks: Promise<void>[] = [];
    if (panes.left.loaded && panes.left.path.trim()) tasks.push(listPane("left", panes.left.path));
    if (panes.right.loaded && panes.right.path.trim()) tasks.push(listPane("right", panes.right.path));
    await Promise.all(tasks);
  }, [listPane, panes.left.loaded, panes.left.path, panes.right.loaded, panes.right.path]);

  // Poll active archive/smart-unpack tasks
  useEffect(() => {
    if (!arcActive || !arcTask?.taskId || offline) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      try {
        const res = await Api.hostArchiveStatus(deviceId, arcTask.taskId);
        if (cancelled || !res.ok || !res.task) return;
        setArcTask(res.task);
        if (res.task.status === "completed") {
          void refreshLoadedPanes();
        }
      } catch {
        // Keep polling while transient errors clear.
      }
    }, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [arcActive, arcTask?.taskId, deviceId, offline, refreshLoadedPanes]);

  function runWithDirtyGuard(action: () => void) {
    if (openFile?.dirty) {
      setPendingPanelAction({ run: action });
      return;
    }
    action();
  }

  async function openTextFile(targetPath: string) {
    const result = await run("fs.read", { action: "fs.read", path: targetPath, encoding: "utf8" });
    if (!result) return;
    setTransfer(null);
    setArcForm(null);
    setConfirmViewOpen(false);
    setPendingPanelAction(null);
    setOpenFile({
      path: typeof result.path === "string" ? result.path : targetPath,
      content: typeof result.content === "string" ? result.content : "",
      dirty: false,
    });
  }

  function requestOpenTextFile(targetPath: string) {
    if (openFile && normalizePathKey(openFile.path) === normalizePathKey(targetPath)) return;
    runWithDirtyGuard(() => {
      void openTextFile(targetPath);
    });
  }

  async function saveOpenFile(): Promise<boolean> {
    if (!openFile) return false;
    const res = await run("fs.write", {
      action: "fs.write",
      path: openFile.path,
      content: openFile.content,
      encoding: "utf8",
    });
    if (!res) return false;
    setOpenFile((prev) => (prev ? { ...prev, dirty: false } : null));
    setPendingPanelAction(null);
    setMessage(t("文件已保存"));
    await refreshLoadedPanes();
    return true;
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

  async function uploadFilesToDir(files: FileList | File[], targetDir: string, paneToRefresh: PaneId) {
    const list = Array.from(files);
    if (!list.length || !targetDir.trim()) return;
    let uploaded = 0;
    const rejected: string[] = [];
    for (const file of list) {
      if (file.size > MAX_UPLOAD_BYTES) {
        rejected.push(file.name);
        continue;
      }
      const buf = new Uint8Array(await file.arrayBuffer());
      const res = await run("fs.upload", {
        action: "fs.write",
        path: joinChildPath(targetDir, file.name),
        content: bytesToBase64(buf),
        encoding: "base64",
      });
      if (res) uploaded += 1;
    }
    if (uploaded > 0) {
      setMessage(
        uploaded === 1
          ? t("文件已上传")
          : t("已上传 {count} 个文件", { count: uploaded }),
      );
      await listPane(paneToRefresh, panes[paneToRefresh].path || targetDir);
    }
    if (rejected.length > 0) {
      setError(
        t("以下文件超过 512 KB 上限已跳过：{names}", {
          names: rejected.slice(0, 3).join("、"),
        }),
      );
    }
  }

  async function createDirectory(pane: PaneId) {
    const name = newDirName.trim();
    const dir = panes[pane].path.trim();
    if (!name || !dir) return;
    if (!isValidEntryName(name)) {
      setError(t("名称不能为空且不能包含路径分隔符"));
      return;
    }
    const res = await run("fs.mkdir", {
      action: "fs.mkdir",
      path: joinChildPath(dir, name),
      recursive: true,
    });
    if (res) {
      setNewDirName("");
      setMkdirPane(null);
      setMessage(t("目录已创建"));
      await listPane(pane, dir);
    }
  }

  async function confirmRename() {
    if (!renaming) return;
    const trimmedName = renaming.name.trim();
    if (!isValidEntryName(trimmedName)) {
      setError(t("名称不能为空且不能包含路径分隔符"));
      return;
    }
    const parent = parentDirOf(renaming.entry.path);
    if (!parent) return;
    const nextPath = joinChildPath(parent, trimmedName);
    const res = await run("fs.rename", {
      action: "fs.rename",
      from: renaming.entry.path,
      to: nextPath,
      overwrite: false,
    });
    if (res) {
      const resolvedTo = typeof res.to === "string" ? res.to : nextPath;
      if (openFile) {
        if (!renaming.entry.isDir && normalizePathKey(openFile.path) === normalizePathKey(renaming.entry.path)) {
          setOpenFile((prev) => (prev ? { ...prev, path: resolvedTo } : null));
        } else if (renaming.entry.isDir && isSameOrChildPath(openFile.path, renaming.entry.path)) {
          setOpenFile(null);
          setPendingPanelAction(null);
        }
      }
      setRenaming(null);
      setMessage(t("已重命名"));
      await refreshLoadedPanes();
    }
  }

  async function transferEntry(
    mode: TransferMode,
    entry: HostFsEntry,
    targetDir: string,
    overwrite: boolean,
    targetName?: string,
  ) {
    const cleanTarget = targetDir.trim();
    if (!cleanTarget) return;
    const finalName = (targetName ?? entry.name).trim();
    if (!isValidEntryName(finalName)) {
      setError(t("名称不能为空且不能包含路径分隔符"));
      return;
    }
    const targetPath = joinChildPath(cleanTarget, finalName);
    if (normalizePathKey(entry.path) === normalizePathKey(targetPath)) {
      setError(t("源路径与目标路径相同"));
      return;
    }
    if (entry.isDir && isSameOrChildPath(targetPath, entry.path)) {
      setError(t(mode === "copy" ? "不能将目录复制到自身内部" : "不能将目录移动到自身内部"));
      return;
    }
    const res = await run(
      mode === "copy" ? "fs.copy" : "fs.move",
      mode === "copy"
        ? { action: "fs.copy", from: entry.path, to: targetPath, overwrite }
        : { action: "fs.rename", from: entry.path, to: targetPath, overwrite },
    );
    if (res) {
      if (mode === "move" && openFile) {
        const resolvedTo = typeof res.to === "string" ? res.to : targetPath;
        if (!entry.isDir && normalizePathKey(openFile.path) === normalizePathKey(entry.path)) {
          setOpenFile((prev) => (prev ? { ...prev, path: resolvedTo } : null));
        } else if (entry.isDir && isSameOrChildPath(openFile.path, entry.path)) {
          setOpenFile(null);
          setPendingPanelAction(null);
        }
      }
      setTransfer(null);
      setMenuKey(null);
      setMessage(
        t(mode === "copy" ? "已复制到 {dir}" : "已移动到 {dir}", {
          dir: baseNameOf(cleanTarget) || cleanTarget,
        }),
      );
      await refreshLoadedPanes();
    }
  }

  async function deleteEntry(entry: HostFsEntry) {
    const res = await run("fs.delete", {
      action: "fs.delete",
      path: entry.path,
      recursive: entry.isDir,
    });
    if (res) {
      setConfirmDeleteKey(null);
      setMenuKey(null);
      if (openFile && isSameOrChildPath(openFile.path, entry.path)) {
        setOpenFile(null);
        setPendingPanelAction(null);
      }
      setMessage(t("已删除"));
      await refreshLoadedPanes();
    }
  }

  const openArchiveExtract = useCallback(
    (filePath: string, sourcePane?: PaneId) => {
      const refPane = sourcePane ?? activePaneRef.current;
      const otherPane: PaneId = refPane === "left" ? "right" : "left";
      const otherDir = panes[otherPane].loaded ? panes[otherPane].path : "";
      setTransfer(null);
      setOpenFile(null);
      setPendingPanelAction(null);
      setConfirmViewOpen(false);
      setArcForm({
        path: filePath,
        destDir: gameDataDirOptions[0]?.dir || otherDir || defaultExtractDir(filePath),
        conflict: "skip",
        password: "",
        smart: true,
        autoPlace: false,
      });
    },
    [gameDataDirOptions, panes],
  );

  function requestOpenArchive(filePath: string, sourcePane?: PaneId) {
    runWithDirtyGuard(() => openArchiveExtract(filePath, sourcePane));
  }

  function requestOpenTransfer(mode: TransferMode, pane: PaneId, entry: HostFsEntry) {
    const otherPane: PaneId = pane === "left" ? "right" : "left";
    const otherDir = panes[otherPane].loaded ? panes[otherPane].path : "";
    const statePath = panes[pane].path;
    const parent = parentDirOf(entry.path);
    const defaultDestDir =
      mode === "copy"
        ? otherDir && normalizePathKey(otherDir) !== normalizePathKey(statePath)
          ? otherDir
          : statePath
        : otherDir || gameDataDirOptions[0]?.dir || parent || statePath;
    const isSameParent = !!parent && normalizePathKey(defaultDestDir) === normalizePathKey(parent);
    const defaultDestName =
      mode === "copy" && isSameParent ? suggestCopyName(entry.name, entry.isDir) : entry.name;

    runWithDirtyGuard(() => {
      setMenuKey(null);
      setArcForm(null);
      setOpenFile(null);
      setPendingPanelAction(null);
      setConfirmViewOpen(false);
      setTransfer({
        mode,
        pane,
        entry,
        destDir: defaultDestDir,
        destName: defaultDestName,
        overwrite: false,
      });
    });
  }

  useEffect(() => {
    if (!pendingExtractPath) return;
    if (openFile?.dirty) {
      setPendingPanelAction({ run: () => openArchiveExtract(pendingExtractPath) });
    } else {
      openArchiveExtract(pendingExtractPath);
    }
    onPendingExtractConsumed?.();
  }, [onPendingExtractConsumed, openArchiveExtract, openFile?.dirty, pendingExtractPath]);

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
      setConfirmViewOpen(false);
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
      setConfirmViewOpen(false);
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
      setConfirmViewOpen(false);
      setMessage(t("解包任务已取消"));
    }
  }

  // Drag-and-drop handlers
  function handleRowDragStart(e: DragEvent, fromPane: PaneId, entry: HostFsEntry) {
    const payload: InternalDragPayload = { fromPane, entry };
    setDraggingInternal(payload);
    e.dataTransfer.effectAllowed = "copyMove";
    try {
      e.dataTransfer.setData(INTERNAL_DRAG_MIME, JSON.stringify(payload));
      e.dataTransfer.setData("text/plain", entry.path);
    } catch {
      // Ignore restricted dataTransfer environments.
    }
  }

  function handleRowDragEnd() {
    setDraggingInternal(null);
    setDropTargetPane(null);
    setDropTargetFolder(null);
  }

  function isExternalFileDrag(e: DragEvent): boolean {
    if (draggingInternal) return false;
    const types = Array.from(e.dataTransfer?.types ?? []);
    return types.includes("Files") && !types.includes(INTERNAL_DRAG_MIME);
  }

  function handlePaneDragOver(e: DragEvent, pane: PaneId) {
    if (disabled || offline || !!busy) return;
    if (draggingInternal) {
      if (draggingInternal.fromPane === pane) return;
      const op: TransferMode = e.ctrlKey || e.altKey ? "copy" : "move";
      e.preventDefault();
      e.dataTransfer.dropEffect = op;
      const kind = op === "copy" ? "internal-copy" : "internal-move";
      if (dropTargetPane?.pane !== pane || dropTargetPane.kind !== kind) {
        setDropTargetPane({ pane, kind });
      }
      return;
    }
    if (isExternalFileDrag(e)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (dropTargetPane?.pane !== pane || dropTargetPane.kind !== "external") {
        setDropTargetPane({ pane, kind: "external" });
      }
    }
  }

  function handlePaneDragLeave(e: DragEvent, pane: PaneId) {
    const related = e.relatedTarget as Node | null;
    if (related && e.currentTarget.contains(related)) return;
    if (dropTargetPane?.pane === pane) setDropTargetPane(null);
  }

  async function handlePaneDrop(e: DragEvent, pane: PaneId) {
    e.preventDefault();
    setDropTargetPane(null);
    setDropTargetFolder(null);
    const targetDir = panes[pane].path.trim();
    if (!targetDir || disabled || offline || !!busy) return;

    const internalRaw = e.dataTransfer?.getData(INTERNAL_DRAG_MIME);
    const internal = draggingInternal ?? (internalRaw ? (JSON.parse(internalRaw) as InternalDragPayload) : null);
    setDraggingInternal(null);
    if (internal) {
      if (internal.fromPane === pane) return;
      const op: TransferMode = e.ctrlKey || e.altKey ? "copy" : "move";
      await transferEntry(op, internal.entry, targetDir, false);
      return;
    }

    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      await uploadFilesToDir(e.dataTransfer.files, targetDir, pane);
    }
  }

  function handleFolderDragOver(e: DragEvent, folder: HostFsEntry) {
    if (disabled || offline || !!busy) return;
    if (draggingInternal) {
      if (normalizePathKey(draggingInternal.entry.path) === normalizePathKey(folder.path)) return;
      if (draggingInternal.entry.isDir && isSameOrChildPath(folder.path, draggingInternal.entry.path)) return;
      const op: TransferMode = e.ctrlKey || e.altKey ? "copy" : "move";
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = op;
      if (dropTargetFolder?.path !== folder.path || dropTargetFolder.op !== op) {
        setDropTargetFolder({ path: folder.path, op });
      }
      return;
    }
    if (isExternalFileDrag(e)) {
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "copy";
      if (dropTargetFolder?.path !== folder.path || dropTargetFolder.op !== "copy") {
        setDropTargetFolder({ path: folder.path, op: "copy" });
      }
    }
  }

  async function handleFolderDrop(e: DragEvent, pane: PaneId, folder: HostFsEntry) {
    e.preventDefault();
    e.stopPropagation();
    setDropTargetPane(null);
    setDropTargetFolder(null);
    if (disabled || offline || !!busy) return;

    const internalRaw = e.dataTransfer?.getData(INTERNAL_DRAG_MIME);
    const internal = draggingInternal ?? (internalRaw ? (JSON.parse(internalRaw) as InternalDragPayload) : null);
    setDraggingInternal(null);
    if (internal) {
      const op: TransferMode = e.ctrlKey || e.altKey ? "copy" : "move";
      await transferEntry(op, internal.entry, folder.path, false);
      return;
    }

    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      await uploadFilesToDir(e.dataTransfer.files, folder.path, pane);
    }
  }

  const arcPercent =
    arcTask && arcTask.totalBytes > 0
      ? Math.min(100, Math.round((arcTask.extractedBytes / arcTask.totalBytes) * 100))
      : arcTask?.status === "completed"
        ? 100
        : 0;

  const hasCompanionPanel = !!openFile || !!arcForm || !!transfer || (arcAwaitingConfirm && confirmViewOpen);

  function renderPane(pane: PaneId) {
    const state = panes[pane];
    const otherPane: PaneId = pane === "left" ? "right" : "left";
    const otherDir = panes[otherPane].path.trim();
    const canQuickTransferToOther =
      panes[otherPane].loaded &&
      !!otherDir &&
      normalizePathKey(otherDir) !== normalizePathKey(state.path);
    const isActive = activePane === pane;
    const parent = parentDirOf(state.path);
    const dropHover = dropTargetPane?.pane === pane ? dropTargetPane.kind : null;
    const uploadRef = pane === "left" ? uploadLeftRef : uploadRightRef;

    return (
      <section
        aria-label={t(pane === "left" ? "左侧目录栏" : "右侧目录栏")}
        data-active={isActive ? "true" : "false"}
        className={`host-file-pane relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border bg-panel transition-colors ${
          dropHover
            ? "border-dashed border-mint bg-mint/[0.04] ring-2 ring-mint/25"
            : isActive
              ? "border-mint/40 ring-1 ring-mint/20"
              : "border-ink/10"
        }`}
        onClick={() => selectActivePane(pane)}
        onDragOver={(e) => handlePaneDragOver(e, pane)}
        onDragLeave={(e) => handlePaneDragLeave(e, pane)}
        onDrop={(e) => void handlePaneDrop(e, pane)}
      >
        {/* Pane top path bar */}
        <div className="grid shrink-0 gap-1.5 border-b border-ink/[0.08] bg-ink/[0.02] px-2.5 py-2">
          <div className="flex items-center gap-1">
            <span
              className={`grid size-5 shrink-0 place-items-center rounded text-[10px] font-semibold ${
                isActive ? "bg-mint/15 text-mint" : "bg-ink/[0.07] text-ink/55"
              }`}
            >
              {t(pane === "left" ? "左" : "右")}
            </span>
            <button
              type="button"
              className="focus-ring grid size-7 shrink-0 place-items-center rounded-lg text-ink/60 hover:bg-ink/5 hover:text-ink disabled:opacity-40"
              title={t("上级目录")}
              disabled={disabled || offline || !parent || state.loading}
              onClick={() => parent && void listPane(pane, parent)}
            >
              <ArrowUp size={13} aria-hidden="true" />
            </button>
            <input
              className={`${input} !min-h-7 min-w-0 flex-1 !px-2 !py-1 !font-mono !text-[11px]`}
              value={pathDrafts[pane]}
              disabled={disabled || offline}
              onChange={(e) => setPathDrafts((prev) => ({ ...prev, [pane]: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void listPane(pane, pathDrafts[pane]);
                }
              }}
            />
            <button
              type="button"
              className="focus-ring grid size-7 shrink-0 place-items-center rounded-lg text-ink/60 hover:bg-ink/5 hover:text-ink disabled:opacity-40"
              title={t("刷新")}
              disabled={disabled || offline || !pathDrafts[pane].trim() || state.loading}
              onClick={() => void listPane(pane, pathDrafts[pane])}
            >
              <RefreshCw size={12} className={state.loading ? "animate-spin" : ""} aria-hidden="true" />
            </button>
          </div>

          {/* Pane compact quick-jump & actions */}
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="min-w-0 flex-1">
              {(gameDataDirOptions.length > 0 || allowedRoots.length > 0) && (
                <select
                  aria-label={t("快捷切换目录")}
                  className={`${input} !min-h-7 max-w-full !px-2 !py-0.5 !text-[11px] text-ink/75`}
                  value={
                    gameDataDirOptions.some((o) => normalizePathKey(o.dir) === normalizePathKey(state.path)) ||
                    allowedRoots.some((r) => normalizePathKey(r) === normalizePathKey(state.path))
                      ? state.path
                      : ""
                  }
                  disabled={disabled || offline || state.loading}
                  onChange={(e) => {
                    if (e.target.value) void listPane(pane, e.target.value);
                  }}
                >
                  <option value="">{t("快捷目录…")}</option>
                  {gameDataDirOptions.map((opt) => (
                    <option key={`${pane}-g-${opt.programName}-${opt.dir}`} value={opt.dir}>
                      {`${opt.gameName} · ${opt.dir}`}
                    </option>
                  ))}
                  {allowedRoots
                    .filter((root) => !gameDataDirOptions.some((o) => normalizePathKey(o.dir) === normalizePathKey(root)))
                    .map((root) => (
                      <option key={`${pane}-r-${root}`} value={root}>
                        {root}
                      </option>
                    ))}
                </select>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                className={`${buttonQuiet} min-h-7 px-2 text-[11px]`}
                disabled={disabled || offline || !!busy}
                onClick={(e) => {
                  e.stopPropagation();
                  setMkdirPane(mkdirPane === pane ? null : pane);
                  setNewDirName("");
                }}
              >
                <FolderPlus size={12} aria-hidden="true" />
                {t("新建")}
              </button>
              <input
                ref={uploadRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  const files = e.target.files;
                  if (files && files.length > 0) {
                    void uploadFilesToDir(files, state.path, pane);
                  }
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                className={`${buttonQuiet} min-h-7 px-2 text-[11px]`}
                disabled={disabled || offline || !!busy}
                onClick={(e) => {
                  e.stopPropagation();
                  uploadRef.current?.click();
                }}
              >
                <Upload size={12} aria-hidden="true" />
                {t("上传")}
              </button>
            </div>
          </div>

          {mkdirPane === pane && (
            <div className="flex items-center gap-1 pt-0.5">
              <input
                autoFocus
                className={`${input} !min-h-7 min-w-0 flex-1 !px-2 !py-0.5 !font-mono !text-[11px]`}
                placeholder={t("新建文件夹名称")}
                value={newDirName}
                onChange={(e) => setNewDirName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && newDirName.trim()) {
                    e.preventDefault();
                    void createDirectory(pane);
                  } else if (e.key === "Escape") {
                    setMkdirPane(null);
                  }
                }}
              />
              <button
                type="button"
                className={`${primary} !min-h-7 !px-3 !py-0.5 !text-[11px]`}
                disabled={!newDirName.trim() || !!busy}
                onClick={() => void createDirectory(pane)}
              >
                {t("创建")}
              </button>
              <button
                type="button"
                className="rounded p-1 text-ink/50 hover:text-ink"
                onClick={() => setMkdirPane(null)}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        {/* Pane file list */}
        <div className="host-file-pane-list relative overflow-y-auto">
          {dropHover && (
            <div className="pointer-events-none sticky inset-x-0 top-0 z-10 flex items-center justify-center gap-1.5 border-b border-mint/30 bg-mint/15 px-3 py-1.5 text-[11px] font-medium text-ink backdrop-blur-xs">
              {dropHover === "internal-copy" ? (
                <>
                  <Copy size={13} className="text-mint" aria-hidden="true" />
                  {t("松开复制到 {path}", { path: state.path })}
                </>
              ) : dropHover === "internal-move" ? (
                <>
                  <FolderInput size={13} className="text-mint" aria-hidden="true" />
                  {t("松开移动到 {path}", { path: state.path })}
                </>
              ) : (
                <>
                  <Upload size={13} className="text-mint" aria-hidden="true" />
                  {t("松开上传到此目录（单文件上限 512 KB）")}
                </>
              )}
            </div>
          )}

          {state.entries.length > 0 ? (
            state.entries.map((entry) => {
              const rowKey = `${pane}:${entry.path}`;
              const isFolderDropTarget = entry.isDir && dropTargetFolder?.path === entry.path;
              const isRenamingThis = renaming?.pane === pane && renaming.entry.path === entry.path;
              const isEditingThis =
                !!openFile && !entry.isDir && normalizePathKey(openFile.path) === normalizePathKey(entry.path);
              const isArchive = !entry.isDir && isExtractableArchive(entry.name);
              const menuOpen = menuKey === rowKey;
              return (
                <div
                  key={rowKey}
                  draggable={!disabled && !offline && !busy && !isRenamingThis}
                  onDragStart={(e) => handleRowDragStart(e, pane, entry)}
                  onDragEnd={handleRowDragEnd}
                  onDragOver={(e) => entry.isDir && handleFolderDragOver(e, entry)}
                  onDragLeave={() => {
                    if (dropTargetFolder?.path === entry.path) setDropTargetFolder(null);
                  }}
                  onDrop={(e) => entry.isDir && void handleFolderDrop(e, pane, entry)}
                  className={`border-b border-ink/[0.06] px-2.5 py-1.5 text-xs last:border-b-0 transition-colors ${
                    isFolderDropTarget
                      ? "bg-mint/15 ring-1 ring-inset ring-mint"
                      : isEditingThis
                        ? "bg-mint/[0.08] ring-1 ring-inset ring-mint/25"
                        : menuOpen
                          ? "bg-ink/[0.03]"
                          : "hover:bg-ink/[0.02]"
                  }`}
                >
                  {isRenamingThis ? (
                    <div className="flex items-center gap-1">
                      <input
                        autoFocus
                        className={`${input} !min-h-7 min-w-0 flex-1 !px-2 !py-0.5 !font-mono !text-[11px]`}
                        value={renaming.name}
                        onChange={(e) => setRenaming({ ...renaming, name: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && renaming.name.trim()) {
                            e.preventDefault();
                            void confirmRename();
                          } else if (e.key === "Escape") {
                            setRenaming(null);
                          }
                        }}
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
                        className="px-1 text-[11px] text-ink/55 hover:text-ink"
                        onClick={() => setRenaming(null)}
                      >
                        {t("取消")}
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-1.5">
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        title={
                          entry.isDir
                            ? entry.name
                            : isArchive
                              ? `${entry.name} · ${t("点击解包")}`
                              : `${entry.name} · ${t("点击编辑")}`
                        }
                        disabled={disabled || offline || !!busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          selectActivePane(pane);
                          if (entry.isDir) {
                            void listPane(pane, entry.path);
                          } else if (isArchive) {
                            requestOpenArchive(entry.path, pane);
                          } else {
                            requestOpenTextFile(entry.path);
                          }
                        }}
                      >
                        {entry.isDir ? (
                          <Folder size={13} className="shrink-0 text-amber-600" aria-hidden="true" />
                        ) : isArchive ? (
                          <PackageOpen size={13} className="shrink-0 text-mint" aria-hidden="true" />
                        ) : (
                          <FileText size={13} className="shrink-0 text-ink/50" aria-hidden="true" />
                        )}
                        <span
                          className={`truncate font-mono text-[11.5px] hover:underline ${
                            isEditingThis ? "font-medium text-mint" : "text-ink"
                          }`}
                        >
                          {entry.name}
                        </span>
                      </button>
                      <div className="flex shrink-0 items-center gap-1 text-ink/45">
                        {!entry.isDir && (
                          <span className="hidden text-[10.5px] tabular-nums sm:inline">{formatBytes(entry.size)}</span>
                        )}
                        {canQuickTransferToOther && (
                          <>
                            <button
                              type="button"
                              className="rounded p-1 hover:bg-ink/5 hover:text-ink"
                              title={t(pane === "left" ? "复制到右栏" : "复制到左栏")}
                              disabled={disabled || offline || !!busy}
                              onClick={(e) => {
                                e.stopPropagation();
                                void transferEntry("copy", entry, otherDir, false);
                              }}
                            >
                              <Copy size={12} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="rounded p-1 hover:bg-ink/5 hover:text-ink"
                              title={t(pane === "left" ? "移到右栏" : "移到左栏")}
                              disabled={disabled || offline || !!busy}
                              onClick={(e) => {
                                e.stopPropagation();
                                void transferEntry("move", entry, otherDir, false);
                              }}
                            >
                              {pane === "left" ? (
                                <ArrowRight size={12} aria-hidden="true" />
                              ) : (
                                <ArrowLeft size={12} aria-hidden="true" />
                              )}
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className={`rounded p-1 hover:bg-ink/5 hover:text-ink ${menuOpen ? "bg-ink/10 text-ink" : ""}`}
                          title={t("更多操作")}
                          disabled={disabled || offline || !!busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteKey(null);
                            setMenuKey(menuOpen ? null : rowKey);
                          }}
                        >
                          <MoreHorizontal size={12} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  )}

                  {menuOpen && !isRenamingThis && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1 border-t border-ink/[0.06] pt-1.5 text-[11px]">
                      <button
                        type="button"
                        className={`${buttonQuiet} min-h-6 px-2 text-[11px]`}
                        onClick={() => requestOpenTransfer("copy", pane, entry)}
                      >
                        <Copy size={11} aria-hidden="true" />
                        {t("复制到…")}
                      </button>
                      <button
                        type="button"
                        className={`${buttonQuiet} min-h-6 px-2 text-[11px]`}
                        onClick={() => requestOpenTransfer("move", pane, entry)}
                      >
                        <FolderInput size={11} aria-hidden="true" />
                        {t("移动到…")}
                      </button>
                      {!entry.isDir && (
                        <button
                          type="button"
                          className={`${buttonQuiet} min-h-6 px-2 text-[11px]`}
                          onClick={() => {
                            setMenuKey(null);
                            void downloadFile(entry.path, entry.name);
                          }}
                        >
                          <Download size={11} aria-hidden="true" />
                          {t("下载")}
                        </button>
                      )}
                      {!entry.isDir && isExecutableFile(entry.name) && onApplyUpdatePath && (
                        <button
                          type="button"
                          className={`${buttonQuiet} min-h-6 px-2 text-[11px] text-mint hover:bg-mint/10`}
                          onClick={() => {
                            setMenuKey(null);
                            onApplyUpdatePath(entry.path);
                          }}
                        >
                          <RefreshCw size={11} aria-hidden="true" />
                          {t("安装为启动器更新")}
                        </button>
                      )}
                      <button
                        type="button"
                        className={`${buttonQuiet} min-h-6 px-2 text-[11px]`}
                        onClick={() => {
                          setMenuKey(null);
                          setRenaming({ pane, entry, name: entry.name });
                        }}
                      >
                        <Pencil size={11} aria-hidden="true" />
                        {t("重命名")}
                      </button>
                      {confirmDeleteKey === rowKey ? (
                        <span className="inline-flex items-center gap-1 pl-1">
                          <button
                            type="button"
                            className="rounded bg-coral px-2 py-0.5 text-[11px] text-white"
                            disabled={!!busy}
                            onClick={() => void deleteEntry(entry)}
                          >
                            {t("确认删除")}
                          </button>
                          <button
                            type="button"
                            className="text-[11px] text-ink/55 hover:text-ink"
                            onClick={() => setConfirmDeleteKey(null)}
                          >
                            {t("取消")}
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={`${buttonQuiet} min-h-6 px-2 text-[11px] text-coral hover:bg-coral/10`}
                          onClick={() => setConfirmDeleteKey(rowKey)}
                        >
                          <Trash2 size={11} aria-hidden="true" />
                          {t("删除")}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          ) : state.loading ? (
            <div className="flex h-full items-center justify-center text-xs text-ink/45">
              <RefreshCw size={14} className="mr-1.5 animate-spin" aria-hidden="true" />
              {t("加载中…")}
            </div>
          ) : !state.loaded ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center">
              <p className="text-xs text-ink/50">{t("拖入本地文件可上传，或在左右栏间拖拽移动 / 按住 Ctrl/Alt 复制")}</p>
              <button
                type="button"
                className={`${button} min-h-8 px-3 text-xs`}
                disabled={disabled || offline || !state.path.trim() || !!busy}
                onClick={() => void listPane(pane, state.path)}
              >
                <Folder size={13} aria-hidden="true" />
                {t("浏览目录")}
              </button>
            </div>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-1 px-4 text-center text-xs text-ink/45">
              <p>{t("目录为空")}</p>
              <p className="text-[11px] text-ink/35">{t("可将文件拖入此处上传或从对侧拖入")}</p>
            </div>
          )}
        </div>

        {state.truncated && (
          <div className="shrink-0 border-t border-ink/[0.06] bg-ink/[0.015] px-2.5 py-1 text-[10.5px] text-ink/50">
            {t("目录条目较多，仅显示前 1000 项")}
          </div>
        )}
      </section>
    );
  }

  return (
    <div
      className="host-file-manager flex min-h-0 flex-1 flex-col gap-3"
      data-has-panel={hasCompanionPanel ? "true" : undefined}
    >
      {/* Compact archive task strip (only when a task exists and we're not in its full confirm view) */}
      {arcTask && !(arcAwaitingConfirm && confirmViewOpen) && (
        <div
          className={`flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
            arcAwaitingConfirm
              ? "border-amber-500/35 bg-amber-500/[0.07]"
              : arcTask.status === "failed"
                ? "border-coral/25 bg-coral/[0.05]"
                : "border-ink/10 bg-ink/[0.02]"
          }`}
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                arcTask.status === "completed"
                  ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  : arcAwaitingConfirm
                    ? "bg-amber-500/20 text-amber-800 dark:text-amber-300"
                    : arcTask.status === "failed" || arcTask.status === "cancelled"
                      ? "bg-coral/15 text-coral"
                      : "bg-sky-500/15 text-sky-700 dark:text-sky-300"
              }`}
            >
              {t(
                arcTask.status === "extracting"
                  ? "解包中"
                  : arcAwaitingConfirm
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
            <span className="truncate font-mono font-medium text-ink">{arcTask.name}</span>
            {arcActive && (
              <span className="text-[11px] tabular-nums text-ink/55">
                {arcPercent}% · {formatBytes(arcTask.extractedBytes)}
                {arcTask.totalBytes > 0 ? ` / ${formatBytes(arcTask.totalBytes)}` : ""}
              </span>
            )}
            {arcAwaitingConfirm && (
              <span className="text-[11px] text-ink/65">
                {t("识别到 {count} 个游戏数据包", { count: (arcTask.packages ?? []).length })}
              </span>
            )}
            {arcTask.status === "completed" && (
              <span className="truncate text-[11px] text-ink/55">
                {arcTask.smart
                  ? t("已放置 {placed} 个数据包 · 跳过 {skipped} 个", {
                      placed: arcTask.placedCount ?? 0,
                      skipped: arcTask.skippedPackages ?? 0,
                    })
                  : t("已解压 {done} 个文件 · 跳过 {skipped} 个", {
                      done: arcTask.extractedFiles,
                      skipped: arcTask.skippedFiles,
                    })}
              </span>
            )}
            {arcTask.error && <span className="text-[11px] text-coral">{arcTask.error}</span>}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {arcAwaitingConfirm && (
              <button
                type="button"
                className={`${primary} !min-h-7 !px-3 !py-1 !text-[11px]`}
                onClick={() =>
                  runWithDirtyGuard(() => {
                    setArcForm(null);
                    setTransfer(null);
                    setOpenFile(null);
                    setPendingPanelAction(null);
                    setConfirmViewOpen(true);
                  })
                }
              >
                <Sparkles size={12} aria-hidden="true" />
                {t("去确认放置")}
              </button>
            )}
            {arcActive ? (
              <button
                type="button"
                className={`${buttonQuiet} min-h-7 px-2 text-[11px] text-coral`}
                disabled={disabled || offline || !!busy}
                onClick={() => void cancelArchiveExtract()}
              >
                {t("取消")}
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
                {t("关闭")}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Dual-pane workspace + non-blocking companion panel */}
      <div className="host-file-workspace grid min-h-0 flex-1 gap-3" data-has-panel={hasCompanionPanel ? "true" : undefined}>
        <div className="host-file-panes flex min-h-0 min-w-0 flex-col gap-2">
          {/* Mobile pane switcher (< 600px container width) */}
          <div className="host-file-mobile-switcher admin-segmented grid grid-cols-2">
            {(["left", "right"] as const).map((pane) => (
              <button
                key={pane}
                type="button"
                aria-pressed={activePane === pane}
                className="focus-ring admin-seg-btn truncate !px-2.5 !py-1.5 !text-xs"
                onClick={() => selectActivePane(pane)}
              >
                {t(pane === "left" ? "左栏" : "右栏")} · {baseNameOf(panes[pane].path) || panes[pane].path}
              </button>
            ))}
          </div>

          <div className="host-file-panes-grid grid min-h-0 flex-1 gap-3">
            {renderPane("left")}
            {renderPane("right")}
          </div>
        </div>

        {/* Non-blocking companion panel: both file columns remain visible beside/above */}
        {hasCompanionPanel && (
          <div className="host-file-companion flex min-h-0 min-w-0 flex-col">
            {openFile ? (
              <div className="flex min-h-0 flex-1 flex-col gap-2.5 rounded-xl border border-ink/10 bg-panel p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <FileText size={14} className="shrink-0 text-mint" aria-hidden="true" />
                    <span className="truncate font-mono font-medium text-ink" title={openFile.path}>
                      {openFile.path}
                    </span>
                    {openFile.dirty ? (
                      <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        {t("未保存")}
                      </span>
                    ) : (
                      <span className="shrink-0 rounded-full bg-ink/[0.06] px-2 py-0.5 text-[11px] text-ink/55">
                        {t("编辑中")}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="hidden text-[11px] text-ink/45 sm:inline">{t("Ctrl+S 保存")}</span>
                    <button
                      type="button"
                      className={`${primary} !min-h-7 !px-3 !py-1 !text-xs`}
                      disabled={disabled || offline || !!busy || !openFile.dirty}
                      onClick={() => void saveOpenFile()}
                    >
                      <Save size={12} aria-hidden="true" />
                      {t("保存")}
                    </button>
                    <button
                      type="button"
                      className={`${buttonQuiet} min-h-7 px-2 text-xs`}
                      title={t("关闭")}
                      aria-label={t("关闭")}
                      onClick={() =>
                        runWithDirtyGuard(() => {
                          setOpenFile(null);
                          setPendingPanelAction(null);
                        })
                      }
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {pendingPanelAction && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-900 dark:text-amber-200">
                    <span className="font-medium">{t("当前文件有未保存的修改")}</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        className={`${primary} !min-h-7 !px-2.5 !py-0.5 !text-[11px]`}
                        disabled={disabled || offline || !!busy}
                        onClick={async () => {
                          const ok = await saveOpenFile();
                          if (ok) {
                            const next = pendingPanelAction.run;
                            setPendingPanelAction(null);
                            next();
                          }
                        }}
                      >
                        {t("保存并继续")}
                      </button>
                      <button
                        type="button"
                        className={`${buttonQuiet} min-h-7 px-2 text-[11px] text-coral`}
                        onClick={() => {
                          const next = pendingPanelAction.run;
                          setPendingPanelAction(null);
                          next();
                        }}
                      >
                        {t("放弃修改")}
                      </button>
                      <button
                        type="button"
                        className={`${buttonQuiet} min-h-7 px-2 text-[11px]`}
                        onClick={() => setPendingPanelAction(null)}
                      >
                        {t("取消")}
                      </button>
                    </div>
                  </div>
                )}

                <textarea
                  rows={14}
                  className={`${input} min-h-[14rem] w-full flex-1 resize-y font-mono text-xs`}
                  value={openFile.content}
                  onChange={(e) => setOpenFile({ ...openFile, content: e.target.value, dirty: true })}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                      e.preventDefault();
                      if (openFile.dirty && !disabled && !offline && !busy) {
                        void saveOpenFile();
                      }
                    }
                  }}
                />
              </div>
            ) : arcForm ? (
              <div className="grid gap-3 rounded-xl border border-mint/30 bg-panel p-3.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <div className="admin-segmented inline-flex items-center">
                      <button
                        type="button"
                        aria-pressed={arcForm.smart}
                        className="focus-ring admin-seg-btn !px-2.5 !py-1 !text-xs"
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
                        aria-pressed={!arcForm.smart}
                        className="focus-ring admin-seg-btn !px-2.5 !py-1 !text-xs"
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
                    <span className="truncate font-mono text-[11px] text-ink/55" title={arcForm.path}>
                      {arcForm.path}
                    </span>
                  </div>
                  <button
                    type="button"
                    className={`${buttonQuiet} min-h-7 px-2 text-xs`}
                    title={t("关闭")}
                    aria-label={t("关闭")}
                    onClick={() => setArcForm(null)}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>

                {(arcActive || arcAwaitingConfirm) && (
                  <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
                    {t("当前已有解包任务进行中或待确认，请先处理当前任务")}
                  </p>
                )}

                {arcForm.smart ? (
                  <div className="grid gap-2.5">
                    <p className="text-[11px] leading-relaxed text-ink/60">
                      {t("先解压到临时目录并递归扫描所有子文件夹，自动识别包含 DataConfig.xml 或 data.conf 的游戏数据包。")}
                    </p>
                    <div className="flex flex-wrap items-center gap-4">
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="radio"
                          name={`arc-smart-mode-${deviceId}`}
                          checked={!arcForm.autoPlace}
                          onChange={() => setArcForm({ ...arcForm, autoPlace: false })}
                        />
                        <span>{t("扫描后询问放置位置")}</span>
                      </label>
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="radio"
                          name={`arc-smart-mode-${deviceId}`}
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
                            className={`${input} !min-h-8 text-xs`}
                            value={gameDataDirOptions.some((o) => o.dir === arcForm.destDir) ? arcForm.destDir : "__custom__"}
                            disabled={disabled || offline || arcActive}
                            onChange={(e) => {
                              setArcForm({ ...arcForm, destDir: e.target.value === "__custom__" ? "" : e.target.value });
                            }}
                          >
                            {gameDataDirOptions.map((opt) => (
                              <option key={`auto-${opt.programName}-${opt.dir}`} value={opt.dir}>
                                {`${opt.gameName} · ${opt.dir}`}
                              </option>
                            ))}
                            <option value="__custom__">{t("手动输入目录…")}</option>
                          </select>
                        )}
                        <input
                          className={`${input} !min-h-8 font-mono text-xs`}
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
                      className={`${input} !min-h-8 font-mono text-xs`}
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
                      className={`${input} !min-h-8 font-mono text-xs`}
                      placeholder={t("可选")}
                      value={arcForm.password}
                      disabled={disabled || offline || arcActive}
                      onChange={(e) => setArcForm({ ...arcForm, password: e.target.value })}
                    />
                  </label>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink/[0.08] pt-2.5">
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name={`arc-conflict-${deviceId}`}
                        checked={arcForm.conflict === "skip"}
                        onChange={() => setArcForm({ ...arcForm, conflict: "skip" })}
                      />
                      <span>{t(arcForm.smart ? "跳过同名数据包" : "跳过同名文件")}</span>
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name={`arc-conflict-${deviceId}`}
                        checked={arcForm.conflict === "overwrite"}
                        onChange={() => setArcForm({ ...arcForm, conflict: "overwrite" })}
                      />
                      <span>{t(arcForm.smart ? "覆盖同名数据包" : "覆盖同名文件")}</span>
                    </label>
                  </div>
                  <button
                    type="button"
                    className={`${primary} !min-h-8 !px-3.5 !py-1 !text-xs`}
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
            ) : arcAwaitingConfirm && confirmViewOpen && arcTask ? (
              <div className="grid gap-3 rounded-xl border border-amber-500/35 bg-panel p-3.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300">
                      <Sparkles size={11} aria-hidden="true" />
                      {t("待确认放置")}
                    </span>
                    <span className="truncate font-mono font-medium text-ink">{arcTask.name}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      className={`${buttonQuiet} min-h-7 px-2 text-[11px] text-coral`}
                      disabled={disabled || offline || !!busy}
                      onClick={() => void discardSmartUnpack()}
                    >
                      {t("放弃并清理")}
                    </button>
                    <button
                      type="button"
                      className={`${buttonQuiet} min-h-7 px-2 text-xs`}
                      title={t("关闭")}
                      aria-label={t("关闭")}
                      onClick={() => setConfirmViewOpen(false)}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-ink">
                    {t("识别到 {count} 个游戏数据包，请选择放置目录：", { count: (arcTask.packages ?? []).length })}
                  </span>
                  {gameDataDirOptions.length > 0 && (
                    <select
                      className={`${input} !min-h-7 max-w-full !text-[11px]`}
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

                <div className="grid max-h-72 gap-2 overflow-y-auto pr-0.5">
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
                              className={`${input} !min-h-7 font-mono text-[11px]`}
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
                                  className={`${input} !min-h-7 text-[11px]`}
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
                                  className={`${input} !min-h-7 font-mono text-[11px]`}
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

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink/[0.08] pt-2.5">
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name={`arc-smart-conflict-${deviceId}`}
                        checked={smartConflict === "skip"}
                        onChange={() => setSmartConflict("skip")}
                      />
                      <span>{t("跳过同名数据包")}</span>
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="radio"
                        name={`arc-smart-conflict-${deviceId}`}
                        checked={smartConflict === "overwrite"}
                        onChange={() => setSmartConflict("overwrite")}
                      />
                      <span>{t("覆盖同名数据包")}</span>
                    </label>
                  </div>
                  <button
                    type="button"
                    className={`${primary} !min-h-8 !px-3.5 !py-1 !text-xs`}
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
            ) : transfer ? (
              (() => {
                const otherPane: PaneId = transfer.pane === "left" ? "right" : "left";
                const otherPaneDir = panes[otherPane].loaded ? panes[otherPane].path.trim() : "";
                const currentPaneDir = panes[transfer.pane].path.trim();
                const srcParent = parentDirOf(transfer.entry.path) ?? "";
                const suggested = suggestCopyName(transfer.entry.name, transfer.entry.isDir);
                const dirOptions: Array<{ key: string; label: string; value: string }> = [];
                const seenDirKeys = new Set<string>();
                const pushDirOption = (key: string, label: string, value: string) => {
                  const clean = value.trim();
                  const norm = normalizePathKey(clean);
                  if (!clean || seenDirKeys.has(norm)) return;
                  seenDirKeys.add(norm);
                  dirOptions.push({ key, label, value: clean });
                };
                if (otherPaneDir) {
                  pushDirOption(
                    "other-pane",
                    `${t(otherPane === "left" ? "左栏" : "右栏")} · ${otherPaneDir}`,
                    otherPaneDir,
                  );
                }
                if (currentPaneDir) {
                  pushDirOption(
                    "curr-pane",
                    `${t(transfer.pane === "left" ? "左栏" : "右栏")} · ${currentPaneDir}`,
                    currentPaneDir,
                  );
                }
                for (const opt of gameDataDirOptions) {
                  pushDirOption(`g-${opt.programName}-${opt.dir}`, `${opt.gameName} · ${opt.dir}`, opt.dir);
                }
                for (const root of allowedRoots) {
                  pushDirOption(`r-${root}`, root, root);
                }

                const matchedDirOption = dirOptions.find(
                  (o) => normalizePathKey(o.value) === normalizePathKey(transfer.destDir),
                );
                const updateTransferTarget = (nextMode: TransferMode, nextDestDir: string) => {
                  const sameParent =
                    !!srcParent && normalizePathKey(nextDestDir) === normalizePathKey(srcParent);
                  let nextName = transfer.destName;
                  if (nextMode === "copy" && sameParent && nextName.trim() === transfer.entry.name) {
                    nextName = suggested;
                  } else if (
                    (nextMode === "move" || !sameParent) &&
                    nextName.trim() === suggested
                  ) {
                    nextName = transfer.entry.name;
                  }
                  setTransfer({
                    ...transfer,
                    mode: nextMode,
                    destDir: nextDestDir,
                    destName: nextName,
                  });
                };

                const nameValid = isValidEntryName(transfer.destName);
                const isCopy = transfer.mode === "copy";

                return (
                  <div className="grid gap-3 rounded-xl border border-ink/15 bg-panel p-3.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1.5 font-medium text-ink">
                          {isCopy ? (
                            <Copy size={14} className="text-mint" aria-hidden="true" />
                          ) : (
                            <FolderInput size={14} className="text-mint" aria-hidden="true" />
                          )}
                          {t(
                            isCopy
                              ? transfer.entry.isDir
                                ? "复制文件夹"
                                : "复制文件"
                              : transfer.entry.isDir
                                ? "移动文件夹"
                                : "移动文件",
                          )}
                        </span>
                        <div className="admin-segmented inline-flex items-center">
                          <button
                            type="button"
                            aria-pressed={isCopy}
                            className="focus-ring admin-seg-btn !px-2.5 !py-0.5 !text-[11px]"
                            onClick={() => updateTransferTarget("copy", transfer.destDir)}
                          >
                            {t("复制")}
                          </button>
                          <button
                            type="button"
                            aria-pressed={!isCopy}
                            className="focus-ring admin-seg-btn !px-2.5 !py-0.5 !text-[11px]"
                            onClick={() => updateTransferTarget("move", transfer.destDir)}
                          >
                            {t("移动")}
                          </button>
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`${buttonQuiet} min-h-7 px-2 text-xs`}
                        title={t("关闭")}
                        aria-label={t("关闭")}
                        onClick={() => setTransfer(null)}
                      >
                        <X size={13} aria-hidden="true" />
                      </button>
                    </div>
                    <p className="truncate font-mono text-[11px] text-ink/65" title={transfer.entry.path}>
                      {transfer.entry.path}
                    </p>
                    <div className="grid gap-1.5">
                      <span className="text-[11px] text-ink/60">{t("目标目录")}</span>
                      {dirOptions.length > 0 && (
                        <select
                          className={`${input} !min-h-8 text-xs`}
                          value={matchedDirOption ? matchedDirOption.value : "__custom__"}
                          disabled={disabled || offline || !!busy}
                          onChange={(e) => {
                            const nextDir = e.target.value === "__custom__" ? "" : e.target.value;
                            updateTransferTarget(transfer.mode, nextDir);
                          }}
                        >
                          {dirOptions.map((opt) => (
                            <option key={opt.key} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                          <option value="__custom__">{t("手动输入目录…")}</option>
                        </select>
                      )}
                      <input
                        className={`${input} !min-h-8 font-mono text-xs`}
                        placeholder="D:\Games\maimai\option"
                        value={transfer.destDir}
                        disabled={disabled || offline || !!busy}
                        onChange={(e) => updateTransferTarget(transfer.mode, e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && transfer.destDir.trim() && nameValid) {
                            e.preventDefault();
                            void transferEntry(
                              transfer.mode,
                              transfer.entry,
                              transfer.destDir,
                              transfer.overwrite,
                              transfer.destName,
                            );
                          }
                        }}
                      />
                      <label className="grid gap-1">
                        <span className="text-[11px] text-ink/60">{t("目标名称")}</span>
                        <input
                          className={`${input} !min-h-8 font-mono text-xs`}
                          value={transfer.destName}
                          disabled={disabled || offline || !!busy}
                          onChange={(e) => setTransfer({ ...transfer, destName: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && transfer.destDir.trim() && nameValid) {
                              e.preventDefault();
                              void transferEntry(
                                transfer.mode,
                                transfer.entry,
                                transfer.destDir,
                                transfer.overwrite,
                                transfer.destName,
                              );
                            }
                          }}
                        />
                      </label>
                      {transfer.destDir.trim() && nameValid && (
                        <p className="truncate font-mono text-[11px] text-ink/50">
                          {t("目标路径：{path}", {
                            path: joinChildPath(transfer.destDir, transfer.destName),
                          })}
                        </p>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink/[0.08] pt-2.5">
                      <label className="inline-flex cursor-pointer items-center gap-2">
                        <input
                          type="checkbox"
                          role="switch"
                          className="admin-switch"
                          checked={transfer.overwrite}
                          onChange={(e) => setTransfer({ ...transfer, overwrite: e.target.checked })}
                        />
                        <span>{t("覆盖同名文件或目录")}</span>
                      </label>
                      <button
                        type="button"
                        className={`${primary} !min-h-8 !px-3.5 !py-1 !text-xs`}
                        disabled={disabled || offline || !!busy || !transfer.destDir.trim() || !nameValid}
                        onClick={() =>
                          void transferEntry(
                            transfer.mode,
                            transfer.entry,
                            transfer.destDir,
                            transfer.overwrite,
                            transfer.destName,
                          )
                        }
                      >
                        {isCopy ? (
                          <Copy size={13} aria-hidden="true" />
                        ) : (
                          <FolderInput size={13} aria-hidden="true" />
                        )}
                        {isCopy
                          ? busy === "fs.copy"
                            ? t("复制中…")
                            : t("确认复制")
                          : busy === "fs.move"
                            ? t("移动中…")
                            : t("确认移动")}
                      </button>
                    </div>
                  </div>
                );
              })()
            ) : null}
          </div>
        )}
      </div>

      <p className="shrink-0 text-[11px] text-ink/45">
        {t(
          "支持左右栏拖拽移动（按住 Ctrl/Alt 复制）、拖入文件夹，或从电脑拖入本地文件上传（单文件上限 512 KB）· 点击文件名打开文本编辑或解包 .opt / .app / .zip / .7z",
        )}
      </p>
    </div>
  );
}
