import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, ChevronDown, Download, FileText, ListTodo, PackageOpen, RefreshCw, RotateCcw, ShieldCheck, Square, Trash2, Wrench, X } from "lucide-react";
import { Api, type HostCommandInput, type HostTaskEntry } from "../../api";
import { useI18n } from "../../i18n";
import { buttonQuiet } from "./shared";

const labels: Record<string, string> = {
  downloading: "下载中", extracting: "解包中", awaiting_confirm: "待确认放置", placing: "正在放置",
  checking: "检查更新中…", captcha_required: "需要验证", completed: "已完成", failed: "失败", cancelled: "已取消",
  current: "已是最新版本", pending: "新版已下载，下次启动生效",
};
const active = (status: string) => ["downloading", "extracting", "awaiting_confirm", "placing", "checking", "captcha_required"].includes(status);
function bytes(value: number) {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(value / 1024)} KB`;
}

export function HostTaskCenter({ machineId, visible, disabled, embedded = false, entryTarget, program, programLabel = (name) => name, onStopped, onDownload, onArchive }: {
  machineId: string; visible: boolean; disabled: boolean; embedded?: boolean; entryTarget?: HTMLElement | null; program?: string | null; programLabel?: (name: string) => string; onStopped?: () => void; onDownload: () => void; onArchive?: () => void;
}) {
  const { t } = useI18n();
  const samples = useRef(new Map<string, { bytes: number; at: number }>());
  const [tasks, setTasks] = useState<HostTaskEntry[]>([]);
  const [maintenance, setMaintenance] = useState<boolean | null>(null);
  const [currentProgram, setCurrentProgram] = useState<string | null>(null);
  useEffect(() => { if (program !== undefined) setCurrentProgram(program); }, [program]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const res = await Api.hostTasks(machineId);
        if (stopped) return;
        if (!res.ok) throw new Error(res.error || t("无法读取任务中心"));
        const now = Date.now();
        setTasks(res.tasks.map(entry => {
          if (entry.kind !== "archive") return entry;
          const done = entry.task.extractedBytes ?? 0;
          const last = samples.current.get(entry.task.taskId);
          const speed = last && now > last.at ? Math.max(0, (done - last.bytes) * 1000 / (now - last.at)) : 0;
          samples.current.set(entry.task.taskId, { bytes: done, at: now });
          return { ...entry, task: { ...entry.task, bytesPerSec: speed } };
        }));
        const ids = new Set(res.tasks.map(entry => entry.task.taskId));
        for (const id of samples.current.keys()) if (!ids.has(id)) samples.current.delete(id);
        setMaintenance(res.maintenance);
        setCurrentProgram(res.program);
        setError("");
      } catch (e) {
        if (!stopped) setError(e instanceof Error ? e.message : t("无法读取任务中心"));
      } finally {
        if (!stopped) timer = setTimeout(() => void refresh(), visible ? 3000 : 15000);
      }
    }
    if (!disabled) void refresh();
    return () => { stopped = true; clearTimeout(timer); };
  }, [machineId, visible, disabled, revision, t]);
  async function command(input: HostCommandInput) {
    setBusy(true);
    try {
      const res = await Api.hostCommand(machineId, input);
      if (!res.ok) throw new Error(res.error || t("指令执行失败"));
      if (typeof res.result?.maintenance === "boolean") setMaintenance(res.result.maintenance);
      if (input.action === "tasks.remove") setTasks(tasks => tasks.filter(entry => entry.task.taskId !== input.taskId));
      if (input.action === "stop") { setCurrentProgram(null); onStopped?.(); }
      setRevision(n => n + 1);
    } catch (e) { setError(e instanceof Error ? e.message : t("指令执行失败")); }
    finally { setBusy(false); }
  }
  async function downloadLog() {
    setBusy(true);
    try {
      const res = await Api.hostCommand(machineId, { action: "log.read" });
      if (!res.ok) throw new Error(res.error || t("无法读取启动器日志"));
      const content = typeof res.result?.content === "string" ? res.result.content : "";
      if (!content) throw new Error(t("启动器日志为空"));
      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
      const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `prism-launcher-${stamp}.log`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setError("");
    } catch (e) { setError(e instanceof Error ? e.message : t("无法读取启动器日志")); }
    finally { setBusy(false); }
  }
  const orderedTasks = [...tasks].sort((a, b) => Number(active(b.task.status)) - Number(active(a.task.status)) || b.startedAt - a.startedAt);
  const runningCount = tasks.filter(entry => active(entry.task.status)).length;
  const smallButton = `${buttonQuiet} min-h-8 px-2.5 text-xs`;
  const entry = !maintenance && entryTarget ? createPortal(
    <button type="button" className={`${smallButton} min-h-8`} disabled={disabled || busy || maintenance === null}
      onClick={() => void command({ action: "maintenance.set", enabled: true })}>
      <Wrench size={13} aria-hidden="true" />{t("进入维护")}
    </button>, entryTarget,
  ) : null;
  return <>{entry}{(maintenance || visible || error) && <div className={`host-task-center ${embedded ? "px-5" : "px-4"} py-3`}>
    {maintenance && <div className={`flex flex-wrap items-center gap-3 rounded-lg px-3 py-2.5 ${maintenance ? "bg-amber-500/[0.07]" : "bg-ink/[0.025]"}`}>
      <span className={`flex size-8 shrink-0 items-center justify-center rounded-lg ${maintenance ? "text-amber-600 dark:text-amber-400" : "text-ink/45"}`}>
        {maintenance ? <Wrench size={17} aria-hidden="true" /> : <ShieldCheck size={17} aria-hidden="true" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold">{t("维护模式")}</span>
          <span className={`text-[11px] ${maintenance ? "text-amber-700 dark:text-amber-400" : "text-ink/45"}`}>
            {t(maintenance === null ? "维护状态未知" : maintenance ? "已开启" : "未开启")}
          </span>
        </div>
        <p className="mt-0.5 text-[11px] leading-relaxed text-ink/50">{t(maintenance ? "已暂停自动启动与崩溃拉起，当前游戏不受影响。" : "维护时暂停自动拉起，结束后恢复游戏守护。")}</p>
      </div>
      {maintenance && currentProgram && <button type="button" className={`${smallButton} shrink-0 bg-coral/[0.07] text-coral hover:bg-coral/10`}
        disabled={disabled || busy} title={programLabel(currentProgram)}
        onClick={() => void command({ action: "stop" })}>
        <Square size={12} aria-hidden="true" />{t("停止当前游戏")}
      </button>}
      <button type="button" className={`${smallButton} shrink-0 border-ink/10 bg-panel text-ink/75`}
        disabled={disabled || busy || maintenance === null}
        onClick={() => void command({ action: "maintenance.set", enabled: !maintenance })}>
        {maintenance ? <Check size={13} aria-hidden="true" /> : <Wrench size={13} aria-hidden="true" />}
        {t(maintenance ? "结束维护" : "进入维护")}
      </button>
    </div>}
    {error && <p role="alert" className="mt-3 flex items-start gap-2 text-xs text-coral"><AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />{error}</p>}
    {visible && <section className={maintenance ? "mt-5" : "mt-1"} aria-label={t("任务中心")}>
      <div className="mb-2 flex items-center justify-between gap-3">
        <div className="flex items-baseline gap-2">
          <h3 className="text-sm font-semibold">{t("任务记录")}</h3>
          <span className="text-[11px] text-ink/45">{runningCount ? t("{count} 项进行中", { count: runningCount }) : t(tasks.length ? "所有任务已结束" : "暂无任务")}</span>
        </div>
        <div className="flex items-center gap-1">
          <button type="button" className={smallButton} disabled={busy || disabled} title={t("下载启动器的持久化运行日志，包含上次运行与崩溃记录")} onClick={() => void downloadLog()}>
            <FileText size={13} aria-hidden="true" />{t("下载日志")}
          </button>
          <button type="button" className={smallButton} disabled={busy || disabled} onClick={() => setRevision(n => n + 1)}>
            <RefreshCw size={13} aria-hidden="true" />{t("刷新")}
          </button>
        </div>
      </div>
      {!tasks.length ? <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-ink/10 py-10 text-ink/40">
        <ListTodo size={24} strokeWidth={1.5} aria-hidden="true" />
        <p className="text-xs">{t("下载、解包与更新任务会显示在这里")}</p>
      </div> : <div className="host-task-grid">
        {orderedTasks.map(entry => {
          const task = entry.task;
          const done = task.downloadedBytes ?? task.extractedBytes ?? 0;
          const total = task.totalBytes ?? 0;
          const speed = task.bytesPerSec ?? 0;
          const running = active(task.status);
          const percent = total > 0 ? Math.max(0, Math.min(100, done / total * 100)) : null;
          const failed = task.status === "failed";
          const waitingCaptcha = task.status === "captcha_required";
          const waitingConfirm = task.status === "awaiting_confirm";
          const waiting = waitingCaptcha || waitingConfirm;
          const title = task.title || task.name || "Launcher";
          const tone = failed ? "bg-coral/[0.07] text-coral" : waiting ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
            : running ? "bg-mint/[0.07] text-mint" : "bg-ink/[0.04] text-ink/50";
          const Icon = entry.kind === "download" ? Download : entry.kind === "archive" ? PackageOpen : RefreshCw;
          const time = new Date(entry.startedAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
          const remaining = speed > 0 && total > done ? Math.ceil((total - done) / speed / 60) : null;
          return <article key={task.taskId} className="min-w-0 rounded-xl border border-ink/10 px-3 py-3.5 sm:px-4">
            <div className="flex items-start gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-ink/[0.035] text-ink/50"><Icon size={17} strokeWidth={1.7} aria-hidden="true" /></span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
                  <p className="min-w-0 flex-1 break-all text-[13px] font-medium leading-5">{title}</p>
                  <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium ${tone}`}>
                    <span className="size-1 rounded-full bg-current" aria-hidden="true" />
                    {t(task.status === "pending" ? "待重启生效" : labels[task.status] || task.status)}
                  </span>
                </div>
                <p className="mt-0.5 text-[11px] text-ink/40">{t(entry.kind === "download" ? "远程下载" : entry.kind === "archive" ? "解包文件" : "启动器更新")}<span className="mx-1.5">·</span>{time}{task.version ? ` · v${task.version}` : ""}</p>
                {running && <div className="mt-3">
                  <div role="progressbar" aria-label={t("任务进度")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent === null ? undefined : Math.round(percent)}
                    className="h-1 overflow-hidden rounded-full bg-ink/[0.05]">
                    <div className={`h-full rounded-full ${waiting ? "bg-amber-500/75" : "bg-mint/75"} ${percent === null ? "w-1/3 motion-safe:animate-pulse" : "transition-[width] duration-500 ease-out motion-reduce:transition-none"}`}
                      style={percent === null ? undefined : { width: `${percent}%` }} />
                  </div>
                </div>}
                {task.error && <p className="mt-2 flex items-start gap-1.5 text-[11px] leading-relaxed text-coral"><AlertCircle size={12} className="mt-0.5 shrink-0" aria-hidden="true" /><span className="break-words">{task.error}</span></p>}
                <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 text-[11px] tabular-nums text-ink/45">
                    {running && percent !== null && <span className="font-medium text-ink/75">{Math.round(percent)}%</span>}
                    {(total > 0 || done > 0) && <span>{bytes(done)}{total > 0 ? ` / ${bytes(total)}` : ""}</span>}
                    {running && speed > 0 && <span>{bytes(speed)}/s</span>}
                    {running && remaining !== null && <span>{t("剩余约 {minutes} 分钟", { minutes: Math.max(1, remaining) })}</span>}
                  </div>
                  <div className="ml-auto flex items-center gap-1">
                    {entry.kind !== "update" && running && <button type="button" className={smallButton} disabled={busy || disabled}
                      onClick={() => void command({ action: entry.kind === "download" ? "download.cancel" : "archive.cancel", taskId: task.taskId })}><X size={12} aria-hidden="true" />{t("取消")}</button>}
                    {!running && <button type="button" className={`${smallButton} hover:text-coral`} disabled={busy || disabled}
                      title={t("仅删除记录，保留机台文件")}
                      onClick={() => void command({ action: "tasks.remove", taskId: task.taskId })}><Trash2 size={12} aria-hidden="true" />{t("删除记录")}</button>}
                    {entry.canRetry && <button type="button" className={`${smallButton} bg-mint/[0.06] text-mint hover:bg-mint/10`} disabled={busy || disabled}
                      onClick={() => void command({ action: "tasks.retry", taskId: task.taskId })}><RotateCcw size={12} aria-hidden="true" />{t("重试")}</button>}
                    {waitingCaptcha && <button type="button" className={`${smallButton} text-mint`} onClick={onDownload}>{t("前往验证")}</button>}
                    {waitingConfirm && onArchive && <button type="button" className={`${smallButton} text-mint`} onClick={onArchive}>{t("前往确认")}</button>}
                  </div>
                </div>
                {(task.destDir || (task.currentFile && task.currentFile !== title)) && <details className="group mt-1 text-[11px] text-ink/40">
                  <summary className="focus-ring inline-flex cursor-pointer list-none items-center gap-1 rounded py-1 hover:text-ink/70 [&::-webkit-details-marker]:hidden"><ChevronDown size={11} className="transition-transform group-open:rotate-180" aria-hidden="true" />{t("详情")}</summary>
                  <div className="space-y-1 pb-1 pt-1">
                    {task.currentFile && task.currentFile !== title && <p className="break-all">{task.currentFile}</p>}
                    {task.destDir && <p className="break-all font-mono">{task.destDir}</p>}
                    <p>{new Date(entry.startedAt).toLocaleString()}</p>
                  </div>
                </details>}
              </div>
            </div>
          </article>;
        })}
      </div>}
      <p className="mt-3 text-[11px] text-ink/35">{t("任务在机台后台运行，关闭此页面后仍会继续。")}</p>
    </section>}
  </div>}</>;
}
