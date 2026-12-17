//! Asynchronous archive & container extraction for PRiSM Launcher.
//!
//! Supports pure-Rust extraction of:
//! - `.opt` / `.app` (SEGA fscrypt containers via integrated 0BSD `fsdecrypt`)
//! - `.zip` (Store, Deflate, Deflate64, LZMA, PPMd, ZipCrypto/AES-encrypted)
//! - `.7z` (LZMA, LZMA2, BCJ, BCJ2, Delta, PPMd, Deflate, LZ4, Brotli, AES-256)
//!
//! Every source file, destination directory, and extracted entry is strictly
//! validated against `host_ops::EffectiveRoots` to block Zip-Slip and symlink escapes.
use ::log::{info, warn};
use anyhow::{Result, anyhow};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::downloader::sanitize_segment;
use crate::fsdecrypt::{ExtractSink, extract_fscrypt_container};
use crate::host_ops::{EffectiveRoots, validate_existing_path, validate_target_path};
use crate::protocol::{DownloadConflict, SmartPlacement};

static ARCHIVE_MANAGER: OnceLock<Arc<ArchiveManager>> = OnceLock::new();
static ARCHIVE_EVENT_SINK: OnceLock<Arc<dyn Fn(Value) + Send + Sync>> = OnceLock::new();
static ARCHIVE_SEQ: AtomicU64 = AtomicU64::new(1);

const CANCEL_SENTINEL: &str = "__PRISM_CANCELLED__";

fn manager() -> Arc<ArchiveManager> {
    ARCHIVE_MANAGER
        .get_or_init(|| Arc::new(ArchiveManager::new()))
        .clone()
}

pub fn set_event_sink(sink: Arc<dyn Fn(Value) + Send + Sync>) {
    let _ = ARCHIVE_EVENT_SINK.set(sink);
}

fn emit_archive_event(payload: Value) {
    if let Some(sink) = ARCHIVE_EVENT_SINK.get() {
        sink(payload);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveFormat {
    Opt,
    App,
    Zip,
    SevenZ,
}

impl ArchiveFormat {
    pub fn from_path(path: &Path) -> Option<Self> {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            "opt" => Some(Self::Opt),
            "app" => Some(Self::App),
            "zip" => Some(Self::Zip),
            "7z" => Some(Self::SevenZ),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Opt => "opt",
            Self::App => "app",
            Self::Zip => "zip",
            Self::SevenZ => "7z",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArchiveStatus {
    Extracting,
    AwaitingConfirm,
    Placing,
    Completed,
    Failed,
    Cancelled,
}

impl ArchiveStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Extracting => "extracting",
            Self::AwaitingConfirm => "awaiting_confirm",
            Self::Placing => "placing",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    fn is_active(self) -> bool {
        matches!(self, Self::Extracting | Self::AwaitingConfirm | Self::Placing)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedPackage {
    pub id: String,
    pub name: String,
    pub rel_path: String,
    pub marker: String,
    pub file_count: usize,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacedPackage {
    pub package_id: String,
    pub name: String,
    pub dest_path: String,
    pub status: String,
}

struct ArchiveTaskRecord {
    task_id: String,
    format: ArchiveFormat,
    name: String,
    source_path: String,
    dest_dir: String,
    conflict: DownloadConflict,
    status: ArchiveStatus,
    extracted_files: usize,
    skipped_files: usize,
    total_bytes: u64,
    extracted_bytes: u64,
    current_file: Option<String>,
    error: Option<String>,
    cancel_flag: Arc<AtomicBool>,
    smart: bool,
    auto_place: bool,
    staging_dir: Option<String>,
    packages: Vec<DetectedPackage>,
    placed_packages: Vec<PlacedPackage>,
    placed_count: usize,
    skipped_packages: usize,
}

impl ArchiveTaskRecord {
    fn snapshot(&self) -> Value {
        let snapshot = json!({
            "taskId": self.task_id,
            "format": self.format.as_str(),
            "name": self.name,
            "sourcePath": self.source_path,
            "destDir": self.dest_dir,
            "conflict": match self.conflict {
                DownloadConflict::Skip => "skip",
                DownloadConflict::Overwrite => "overwrite",
            },
            "status": self.status.as_str(),
            "extractedFiles": self.extracted_files,
            "skippedFiles": self.skipped_files,
            "totalBytes": self.total_bytes,
            "extractedBytes": self.extracted_bytes,
            "currentFile": self.current_file,
            "error": self.error,
            "smart": self.smart,
            "autoPlace": self.auto_place,
            "stagingDir": self.staging_dir,
            "packages": self.packages,
            "placedPackages": self.placed_packages,
            "placedCount": self.placed_count,
            "skippedPackages": self.skipped_packages,
        });
        crate::tasks::record("archive", snapshot.clone());
        snapshot
    }

    fn event_payload(&self, status: &str, error: Option<&str>) -> Value {
        json!({
            "taskId": self.task_id,
            "status": status,
            "format": self.format.as_str(),
            "name": self.name,
            "sourcePath": self.source_path,
            "destDir": self.dest_dir,
            "extractedFiles": self.extracted_files,
            "skippedFiles": self.skipped_files,
            "totalBytes": self.total_bytes,
            "extractedBytes": self.extracted_bytes,
            "error": error,
        })
    }
}

struct ArchiveManager {
    worker_busy: AtomicBool,
    current: StdMutex<Option<ArchiveTaskRecord>>,
}

impl ArchiveManager {
    fn new() -> Self {
        Self {
            worker_busy: AtomicBool::new(false),
            current: StdMutex::new(None),
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub fn start(
    raw_path: &str,
    raw_dest_dir: Option<&str>,
    conflict: DownloadConflict,
    password: Option<String>,
    smart: bool,
    auto_place: bool,
    local_roots: Vec<String>,
    remote_roots: Vec<String>,
    app_dir: PathBuf,
) -> Result<Value, String> {
    let roots = EffectiveRoots::resolve(&local_roots, &remote_roots);
    let source_path = validate_existing_path(raw_path, &roots, false)?;
    if source_path.is_dir() {
        return Err("不能将目录作为压缩包解包".to_string());
    }
    let format = ArchiveFormat::from_path(&source_path)
        .ok_or_else(|| "仅支持解包 .opt、.app、.zip、.7z 文件".to_string())?;

    let task_id = next_archive_task_id();
    let (extract_dir, recorded_dest_dir, staging_dir_opt) = if smart {
        let dest_dir = match raw_dest_dir.map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => {
                let d = validate_target_path(raw, &roots, true)?;
                if d.exists() && !d.is_dir() {
                    return Err("目标路径已存在且不是目录".to_string());
                }
                d.to_string_lossy().into_owned()
            }
            None => {
                if auto_place {
                    return Err("自动放置模式需要指定游戏数据包目录".to_string());
                }
                String::new()
            }
        };
        let parent = source_path
            .parent()
            .ok_or_else(|| "无法定位压缩包所在目录".to_string())?;
        let staging_raw = parent.join(format!(".prism-smart-unpack-{task_id}"));
        let staging_dir = validate_target_path(&staging_raw.to_string_lossy(), &roots, true)?;
        let staging_str = staging_dir.to_string_lossy().into_owned();
        (staging_dir, dest_dir, Some(staging_str))
    } else {
        let default_dest = source_path.with_extension("");
        let dest_raw = raw_dest_dir
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| default_dest.to_string_lossy().into_owned());
        let dest_dir = validate_target_path(&dest_raw, &roots, true)?;
        if dest_dir.exists() && !dest_dir.is_dir() {
            return Err("目标路径已存在且不是目录".to_string());
        }
        let dest_str = dest_dir.to_string_lossy().into_owned();
        (dest_dir, dest_str, None)
    };

    let name = source_path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "archive".to_string());
    let cancel_flag = Arc::new(AtomicBool::new(false));

    let snapshot = {
        let mgr = manager();
        let mut guard = mgr
            .current
            .lock()
            .map_err(|_| "解包管理器状态锁定失败".to_string())?;
        if let Some(cur) = guard.as_ref() {
            if cur.status.is_active() || mgr.worker_busy.load(Ordering::Acquire) {
                return Err("已有进行中的解包任务，请先等待完成或取消".to_string());
            }
        }
        let rec = ArchiveTaskRecord {
            task_id: task_id.clone(),
            format,
            name: name.clone(),
            source_path: source_path.to_string_lossy().into_owned(),
            dest_dir: recorded_dest_dir.clone(),
            conflict,
            status: ArchiveStatus::Extracting,
            extracted_files: 0,
            skipped_files: 0,
            total_bytes: 0,
            extracted_bytes: 0,
            current_file: None,
            error: None,
            cancel_flag: cancel_flag.clone(),
            smart,
            auto_place: smart && auto_place,
            staging_dir: staging_dir_opt,
            packages: Vec::new(),
            placed_packages: Vec::new(),
            placed_count: 0,
            skipped_packages: 0,
        };
        let snap = rec.snapshot();
        if let Some(old) = guard.as_ref() { let _ = old.snapshot(); }
        mgr.worker_busy.store(true, Ordering::Release);
        *guard = Some(rec);
        snap
    };

    info!("开始解包: {} -> {}", source_path.display(), extract_dir.display());
    let mgr = manager();
    let auto_dest_dir = if smart && auto_place && !recorded_dest_dir.is_empty() {
        Some(PathBuf::from(&recorded_dest_dir))
    } else {
        None
    };
    tokio::task::spawn_blocking(move || {
        run_extract_task(
            mgr,
            task_id,
            format,
            source_path,
            extract_dir,
            conflict,
            password,
            smart,
            auto_dest_dir,
            roots,
            app_dir,
            cancel_flag,
        );
    });

    Ok(json!({ "task": snapshot }))
}

pub fn smart_apply(
    task_id: &str,
    placements: Vec<SmartPlacement>,
    conflict: DownloadConflict,
    cleanup: bool,
    local_roots: Vec<String>,
    remote_roots: Vec<String>,
) -> Result<Value, String> {
    if placements.is_empty() {
        return Err("请至少选择一个要放置的游戏数据包".to_string());
    }
    let roots = EffectiveRoots::resolve(&local_roots, &remote_roots);
    let mgr = manager();

    let (staging_dir, resolved_plan, snapshot) = {
        let mut guard = mgr
            .current
            .lock()
            .map_err(|_| "解包管理器状态锁定失败".to_string())?;
        let Some(cur) = guard.as_mut() else {
            return Err("未找到待确认的智能解包任务".to_string());
        };
        if cur.task_id != task_id {
            return Err("未找到指定的智能解包任务".to_string());
        }
        if cur.status != ArchiveStatus::AwaitingConfirm || mgr.worker_busy.load(Ordering::Acquire) {
            return Err("当前任务不处于待确认放置状态".to_string());
        }
        let Some(staging_str) = cur.staging_dir.clone() else {
            return Err("临时解包目录不存在".to_string());
        };
        let staging_path = validate_existing_path(&staging_str, &roots, true)?;
        let pkg_map: HashMap<&str, &DetectedPackage> = cur
            .packages
            .iter()
            .map(|p| (p.id.as_str(), p))
            .collect();

        let mut seen_ids = HashSet::new();
        let mut seen_targets = HashSet::new();
        let mut plan: Vec<ResolvedPlacement> = Vec::with_capacity(placements.len());
        for item in placements {
            if !seen_ids.insert(item.package_id.clone()) {
                return Err(format!("重复的数据包 ID: {}", item.package_id));
            }
            let Some(pkg) = pkg_map.get(item.package_id.as_str()) else {
                return Err(format!("未找到数据包: {}", item.package_id));
            };
            let dest_dir = validate_target_path(&item.dest_dir, &roots, true)?;
            if dest_dir.exists() && !dest_dir.is_dir() {
                return Err(format!("目标路径不是目录: {}", item.dest_dir));
            }
            let raw_folder = item
                .folder_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&pkg.name);
            let folder_name = sanitize_segment(raw_folder)
                .ok_or_else(|| format!("无效的文件夹名称: {raw_folder}"))?;
            let target_path = dest_dir.join(&folder_name);
            let validated_target = validate_target_path(&target_path.to_string_lossy(), &roots, true)?;
            let target_key = validated_target.to_string_lossy().to_lowercase();
            if !seen_targets.insert(target_key) {
                return Err(format!("多个数据包指向了相同的目标路径: {}", validated_target.display()));
            }
            plan.push(ResolvedPlacement {
                package_id: pkg.id.clone(),
                rel_path: pkg.rel_path.clone(),
                dest_dir,
                folder_name,
            });
        }

        cur.status = ArchiveStatus::Placing;
        cur.conflict = conflict;
        cur.error = None;
        cur.current_file = None;
        mgr.worker_busy.store(true, Ordering::Release);
        let snap = cur.snapshot();
        (staging_path, plan, snap)
    };

    let task_id_owned = task_id.to_string();
    let mgr_clone = mgr.clone();
    tokio::task::spawn_blocking(move || {
        run_smart_place_task(
            mgr_clone,
            task_id_owned,
            staging_dir,
            resolved_plan,
            conflict,
            cleanup,
            roots,
        );
    });

    Ok(json!({ "task": snapshot }))
}

pub fn smart_discard(task_id: Option<&str>) -> Result<Value, String> {
    let mgr = manager();
    let mut guard = mgr
        .current
        .lock()
        .map_err(|_| "解包管理器状态锁定失败".to_string())?;
    let Some(cur) = guard.as_mut() else {
        return Ok(json!({ "task": null }));
    };
    if let Some(want) = task_id {
        if cur.task_id != want {
            return Err("未找到指定的智能解包任务".to_string());
        }
    }
    if cur.status != ArchiveStatus::AwaitingConfirm || mgr.worker_busy.load(Ordering::Acquire) {
        return Err("只能放弃处于待确认状态的智能解包任务".to_string());
    }
    if let Some(staging) = cur.staging_dir.take() {
        let _ = fs::remove_dir_all(&staging);
    }
    cur.status = ArchiveStatus::Cancelled;
    cur.current_file = None;
    Ok(json!({ "task": cur.snapshot() }))
}

/// Remove only a terminal task snapshot, never its downloaded/extracted files.
pub fn forget(task_id: &str) -> Result<(), String> {
    let mgr = manager();
    let mut guard = mgr.current.lock().map_err(|_| "任务状态锁定失败")?;
    if let Some(cur) = guard.as_ref() {
        if cur.task_id == task_id {
            if cur.status.is_active() || mgr.worker_busy.load(Ordering::Acquire) { return Err("任务仍在执行，请先取消并等待结束".into()); }
            *guard = None;
        }
    }
    Ok(())
}

pub fn status(task_id: Option<&str>) -> Result<Value, String> {
    let mgr = manager();
    let guard = mgr
        .current
        .lock()
        .map_err(|_| "解包管理器状态锁定失败".to_string())?;
    let task = match (guard.as_ref(), task_id) {
        (Some(cur), None) => Some(cur.snapshot()),
        (Some(cur), Some(want)) if cur.task_id == want => Some(cur.snapshot()),
        _ => None,
    };
    Ok(json!({ "task": task }))
}

pub fn cancel(task_id: Option<&str>) -> Result<Value, String> {
    let mgr = manager();
    let mut guard = mgr
        .current
        .lock()
        .map_err(|_| "解包管理器状态锁定失败".to_string())?;
    let Some(cur) = guard.as_mut() else {
        return Ok(json!({ "task": null }));
    };
    if let Some(want) = task_id {
        if cur.task_id != want {
            return Err("未找到指定的解包任务".to_string());
        }
    }
    if cur.status == ArchiveStatus::AwaitingConfirm && !mgr.worker_busy.load(Ordering::Acquire) {
        if let Some(staging) = cur.staging_dir.take() {
            let _ = fs::remove_dir_all(&staging);
        }
        cur.status = ArchiveStatus::Cancelled;
        cur.current_file = None;
    } else if cur.status.is_active() {
        cur.cancel_flag.store(true, Ordering::Relaxed);
        cur.status = ArchiveStatus::Cancelled;
    }
    Ok(json!({ "task": cur.snapshot() }))
}

struct ResolvedPlacement {
    package_id: String,
    rel_path: String,
    dest_dir: PathBuf,
    folder_name: String,
}

#[allow(clippy::too_many_arguments)]
fn run_extract_task(
    mgr: Arc<ArchiveManager>,
    task_id: String,
    format: ArchiveFormat,
    source_path: PathBuf,
    dest_dir: PathBuf,
    conflict: DownloadConflict,
    password: Option<String>,
    smart: bool,
    auto_dest_dir: Option<PathBuf>,
    roots: EffectiveRoots,
    app_dir: PathBuf,
    cancel_flag: Arc<AtomicBool>,
) {
    let _worker = crate::tasks::WorkerGuard(&mgr.worker_busy);
    let mut sink = SandboxSink {
        mgr: mgr.clone(),
        task_id: task_id.clone(),
        dest_dir: dest_dir.clone(),
        conflict,
        roots: roots.clone(),
        cancel_flag: cancel_flag.clone(),
    };

    // The container parsers are third-party code fed untrusted files: a panic in one
    // must end as a failed task instead of leaving it "extracting" forever.
    let outcome: Result<()> = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        fs::create_dir_all(&dest_dir).map_err(|e| anyhow!("创建目标目录失败: {e}"))?;
        match format {
            ArchiveFormat::Opt | ArchiveFormat::App => {
                let mut key_dirs = Vec::new();
                if let Some(parent) = source_path.parent() {
                    key_dirs.push(parent.to_path_buf());
                }
                key_dirs.push(app_dir);
                extract_fscrypt_container(&source_path, &dest_dir, &key_dirs, &mut sink)
            }
            ArchiveFormat::Zip => extract_zip(&source_path, password.as_deref(), &mut sink),
            ArchiveFormat::SevenZ => extract_7z(&source_path, password.as_deref(), &mut sink),
        }
    }))
    .unwrap_or_else(|payload| {
        Err(anyhow!(
            "解包器内部错误（文件可能已损坏或格式不受支持）: {}",
            crate::log::panic_message(payload.as_ref())
        ))
    });

    let cancelled = cancel_flag.load(Ordering::Relaxed)
        || outcome
            .as_ref()
            .err()
            .map(|e| e.to_string().contains(CANCEL_SENTINEL))
            .unwrap_or(false);

    if cancelled {
        if smart {
            let _ = fs::remove_dir_all(&dest_dir);
        }
        if let Ok(mut guard) = mgr.current.lock() {
            if let Some(cur) = guard.as_mut().filter(|t| t.task_id == task_id) {
                cur.current_file = None;
                cur.status = ArchiveStatus::Cancelled;
                if smart {
                    cur.staging_dir = None;
                }
                let _ = cur.snapshot();
            }
        }
        return;
    }

    if let Err(err) = outcome {
        if smart {
            let _ = fs::remove_dir_all(&dest_dir);
        }
        let msg = err.to_string();
        let event_payload = {
            let Ok(mut guard) = mgr.current.lock() else {
                return;
            };
            let Some(cur) = guard.as_mut().filter(|t| t.task_id == task_id) else {
                return;
            };
            cur.current_file = None;
            warn!("解包失败 {}: {msg}", cur.source_path);
            cur.status = ArchiveStatus::Failed;
            cur.error = Some(msg.clone());
            if smart {
                cur.staging_dir = None;
            }
            let _ = cur.snapshot();
            Some(cur.event_payload("failed", Some(&msg)))
        };
        if let Some(payload) = event_payload {
            emit_archive_event(payload);
        }
        return;
    }

    if !smart {
        let event_payload = {
            let Ok(mut guard) = mgr.current.lock() else {
                return;
            };
            let Some(cur) = guard.as_mut().filter(|t| t.task_id == task_id) else {
                return;
            };
            cur.current_file = None;
            info!(
                "解包完成: {} -> {} ({} 文件, 跳过 {})",
                cur.source_path, cur.dest_dir, cur.extracted_files, cur.skipped_files
            );
            cur.status = ArchiveStatus::Completed;
            let _ = cur.snapshot();
            Some(cur.event_payload("completed", None))
        };
        if let Some(payload) = event_payload {
            emit_archive_event(payload);
        }
        return;
    }

    // Smart unpack mode: scan extracted staging directory for game data packages.
    let stem = source_path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .and_then(|s| sanitize_segment(&s))
        .unwrap_or_else(|| "game_data".to_string());

    let scan_res = scan_game_data_packages(&dest_dir, &stem);
    let packages = match scan_res {
        Ok(list) if !list.is_empty() => list,
        Ok(_) => {
            let _ = fs::remove_dir_all(&dest_dir);
            let msg = "未在解压内容中发现包含 DataConfig.xml 或 data.conf 的游戏数据包".to_string();
            let event_payload = {
                let Ok(mut guard) = mgr.current.lock() else {
                    return;
                };
                let Some(cur) = guard.as_mut().filter(|t| t.task_id == task_id) else {
                    return;
                };
                cur.current_file = None;
                cur.staging_dir = None;
                cur.status = ArchiveStatus::Failed;
                cur.error = Some(msg.clone());
                let _ = cur.snapshot();
                Some(cur.event_payload("failed", Some(&msg)))
            };
            if let Some(payload) = event_payload {
                emit_archive_event(payload);
            }
            return;
        }
        Err(err) => {
            let _ = fs::remove_dir_all(&dest_dir);
            let msg = format!("扫描游戏数据包失败: {err}");
            let event_payload = {
                let Ok(mut guard) = mgr.current.lock() else {
                    return;
                };
                let Some(cur) = guard.as_mut().filter(|t| t.task_id == task_id) else {
                    return;
                };
                cur.current_file = None;
                cur.staging_dir = None;
                cur.status = ArchiveStatus::Failed;
                cur.error = Some(msg.clone());
                let _ = cur.snapshot();
                Some(cur.event_payload("failed", Some(&msg)))
            };
            if let Some(payload) = event_payload {
                emit_archive_event(payload);
            }
            return;
        }
    };

    if let Some(target_root) = auto_dest_dir {
        let mut used_names = HashSet::new();
        let mut plan = Vec::with_capacity(packages.len());
        for pkg in &packages {
            let mut folder_name = pkg.name.clone();
            if !used_names.insert(folder_name.to_lowercase()) {
                let mut suffix = 2usize;
                loop {
                    let candidate = format!("{}_{}", pkg.name, suffix);
                    if used_names.insert(candidate.to_lowercase()) {
                        folder_name = candidate;
                        break;
                    }
                    suffix += 1;
                }
            }
            plan.push(ResolvedPlacement {
                package_id: pkg.id.clone(),
                rel_path: pkg.rel_path.clone(),
                dest_dir: target_root.clone(),
                folder_name,
            });
        }
        if let Ok(mut guard) = mgr.current.lock() {
            if let Some(cur) = guard.as_mut().filter(|t| t.task_id == task_id) {
                cur.packages = packages;
                cur.status = ArchiveStatus::Placing;
                cur.current_file = None;
                let _ = cur.snapshot();
            }
        }
        execute_smart_placements(&mgr, &task_id, &dest_dir, &plan, conflict, true, &roots);
        return;
    }

    // Ask user mode: pause in AwaitingConfirm with discovered packages.
    if let Ok(mut guard) = mgr.current.lock() {
        if let Some(cur) = guard.as_mut().filter(|t| t.task_id == task_id) {
            info!(
                "智能解包扫描完成: {} 发现 {} 个游戏数据包，等待确认放置",
                cur.source_path,
                packages.len()
            );
            cur.packages = packages;
            cur.status = ArchiveStatus::AwaitingConfirm;
            cur.current_file = None;
            let _ = cur.snapshot();
        }
    }
}

fn run_smart_place_task(
    mgr: Arc<ArchiveManager>,
    task_id: String,
    staging_dir: PathBuf,
    plan: Vec<ResolvedPlacement>,
    conflict: DownloadConflict,
    cleanup: bool,
    roots: EffectiveRoots,
) {
    let _worker = crate::tasks::WorkerGuard(&mgr.worker_busy);
    execute_smart_placements(&mgr, &task_id, &staging_dir, &plan, conflict, cleanup, &roots);
}

fn execute_smart_placements(
    mgr: &Arc<ArchiveManager>,
    task_id: &str,
    staging_dir: &Path,
    plan: &[ResolvedPlacement],
    conflict: DownloadConflict,
    cleanup: bool,
    roots: &EffectiveRoots,
) {
    let mut placed_list = Vec::with_capacity(plan.len());
    let mut placed_count = 0usize;
    let mut skipped_packages = 0usize;
    let mut distinct_dests: Vec<String> = Vec::new();

    let result: Result<()> = (|| {
        for item in plan {
            let src_dir = if item.rel_path == "." {
                staging_dir.to_path_buf()
            } else {
                let mut p = staging_dir.to_path_buf();
                for seg in item.rel_path.split('/') {
                    p.push(seg);
                }
                p
            };
            if let Ok(mut guard) = mgr.current.lock() {
                if let Some(cur) = guard.as_mut().filter(|t| t.task_id == task_id) {
                    cur.current_file = Some(item.folder_name.clone());
                }
            }
            let (dest_path_str, skipped) =
                place_single_package(&src_dir, &item.dest_dir, &item.folder_name, conflict, roots)?;
            if skipped {
                skipped_packages += 1;
            } else {
                placed_count += 1;
            }
            let dest_dir_str = item.dest_dir.to_string_lossy().into_owned();
            if !distinct_dests.contains(&dest_dir_str) {
                distinct_dests.push(dest_dir_str);
            }
            placed_list.push(PlacedPackage {
                package_id: item.package_id.clone(),
                name: item.folder_name.clone(),
                dest_path: dest_path_str,
                status: if skipped { "skipped".into() } else { "placed".into() },
            });
        }
        if cleanup && staging_dir.exists() {
            let _ = fs::remove_dir_all(staging_dir);
        }
        Ok(())
    })();

    let event_payload = {
        let Ok(mut guard) = mgr.current.lock() else {
            return;
        };
        let Some(cur) = guard.as_mut().filter(|t| t.task_id == task_id) else {
            return;
        };
        cur.current_file = None;
        cur.placed_packages = placed_list;
        cur.placed_count = placed_count;
        cur.skipped_packages = skipped_packages;
        if !distinct_dests.is_empty() {
            cur.dest_dir = distinct_dests.join("; ");
        }
        match result {
            Ok(()) => {
                if cleanup {
                    cur.staging_dir = None;
                }
                info!(
                    "智能解包放置完成: {} (已放置 {}, 跳过 {})",
                    cur.source_path, cur.placed_count, cur.skipped_packages
                );
                cur.status = ArchiveStatus::Completed;
                let _ = cur.snapshot();
                Some(cur.event_payload("completed", None))
            }
            Err(err) => {
                let msg = err.to_string();
                warn!("智能解包放置失败 {}: {msg}", cur.source_path);
                cur.status = ArchiveStatus::Failed;
                cur.error = Some(msg.clone());
                let _ = cur.snapshot();
                Some(cur.event_payload("failed", Some(&msg)))
            }
        }
    };

    if let Some(payload) = event_payload {
        emit_archive_event(payload);
    }
}

fn is_package_marker_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("DataConfig.xml") || name.eq_ignore_ascii_case("data.conf")
}

/// Recursively scan all subdirectories under `root` to find game data package folders.
/// Any directory directly containing `DataConfig.xml` or `data.conf` (case-insensitive)
/// is recognized as a game data package.
pub fn scan_game_data_packages(root: &Path, root_fallback_name: &str) -> Result<Vec<DetectedPackage>> {
    let mut found = Vec::new();
    scan_dir_recursive(root, root, root_fallback_name, &mut found)?;
    Ok(found)
}

fn scan_dir_recursive(
    root: &Path,
    dir: &Path,
    root_fallback_name: &str,
    out: &mut Vec<DetectedPackage>,
) -> Result<()> {
    let mut child_dirs: Vec<PathBuf> = Vec::new();
    let mut marker: Option<String> = None;

    let mut entries: Vec<_> = fs::read_dir(dir)?
        .filter_map(Result::ok)
        .collect();
    entries.sort_by_key(|e| e.file_name().to_string_lossy().to_lowercase());

    for entry in entries {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if ft.is_file() && marker.is_none() && is_package_marker_name(&name) {
            marker = Some(name);
        } else if ft.is_dir() {
            child_dirs.push(entry.path());
        }
    }

    if let Some(marker_name) = marker {
        let (file_count, total_bytes) = dir_stats(dir)?;
        let rel = dir.strip_prefix(root).unwrap_or(Path::new(""));
        let rel_str = if rel.as_os_str().is_empty() {
            ".".to_string()
        } else {
            rel.components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("/")
        };
        let pkg_name = if rel_str == "." {
            root_fallback_name.to_string()
        } else {
            dir.file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| root_fallback_name.to_string())
        };
        let id = format!("pkg_{}", out.len());
        out.push(DetectedPackage {
            id,
            name: pkg_name,
            rel_path: rel_str,
            marker: marker_name,
            file_count,
            total_bytes,
        });
        return Ok(());
    }

    for sub in child_dirs {
        scan_dir_recursive(root, &sub, root_fallback_name, out)?;
    }
    Ok(())
}

fn dir_stats(dir: &Path) -> Result<(usize, u64)> {
    let mut files = 0usize;
    let mut bytes = 0u64;
    for entry in fs::read_dir(dir)?.filter_map(Result::ok) {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_file() {
            files += 1;
            if let Ok(meta) = entry.metadata() {
                bytes = bytes.saturating_add(meta.len());
            }
        } else if ft.is_dir() {
            let (sub_f, sub_b) = dir_stats(&path)?;
            files += sub_f;
            bytes = bytes.saturating_add(sub_b);
        }
    }
    Ok((files, bytes))
}

fn place_single_package(
    src_dir: &Path,
    dest_dir: &Path,
    folder_name: &str,
    conflict: DownloadConflict,
    roots: &EffectiveRoots,
) -> Result<(String, bool)> {
    if !src_dir.is_dir() {
        return Err(anyhow!("源数据包目录不存在: {}", src_dir.display()));
    }
    fs::create_dir_all(dest_dir).map_err(|e| anyhow!("创建游戏数据包目录失败: {e}"))?;
    let dest_dir_canon = validate_target_path(&dest_dir.to_string_lossy(), roots, false)
        .map_err(|e| anyhow!(e))?;
    let target = validate_target_path(
        &dest_dir_canon.join(folder_name).to_string_lossy(),
        roots,
        false,
    )
    .map_err(|e| anyhow!(e))?;
    let target_str = target.to_string_lossy().into_owned();

    if fs::symlink_metadata(&target).is_ok() {
        if conflict == DownloadConflict::Skip {
            return Ok((target_str, true));
        }
        let bak = dest_dir_canon.join(format!(
            ".prism-pkg-bak-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::rename(&target, &bak)
            .map_err(|e| anyhow!("覆盖已有数据包失败（可能正在被占用）: {e}"))?;
        if let Err(err) = move_dir_with_fallback(src_dir, &target) {
            let _ = fs::rename(&bak, &target);
            return Err(err);
        }
        if bak.is_dir() {
            let _ = fs::remove_dir_all(&bak);
        } else {
            let _ = fs::remove_file(&bak);
        }
        return Ok((target_str, false));
    }

    move_dir_with_fallback(src_dir, &target)?;
    Ok((target_str, false))
}

fn move_dir_with_fallback(src: &Path, dst: &Path) -> Result<()> {
    if fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    copy_dir_recursive(src, dst)?;
    let _ = fs::remove_dir_all(src);
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        let target = dst.join(entry.file_name());
        if ft.is_dir() {
            copy_dir_recursive(&entry.path(), &target)?;
        } else if ft.is_file() {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

struct SandboxSink {
    mgr: Arc<ArchiveManager>,
    task_id: String,
    dest_dir: PathBuf,
    conflict: DownloadConflict,
    roots: EffectiveRoots,
    cancel_flag: Arc<AtomicBool>,
}

impl SandboxSink {
    fn resolve_entry_path(&self, rel_path: &str) -> Result<PathBuf> {
        let rel = sanitize_archive_rel_path(rel_path)
            .ok_or_else(|| anyhow!("压缩包内包含非法路径: {rel_path}"))?;
        let mut target = self.dest_dir.clone();
        for seg in rel.split('/') {
            target.push(seg);
        }
        validate_target_path(&target.to_string_lossy(), &self.roots, true)
            .map_err(|e| anyhow!(e))
    }

    fn update_progress(&self, current_file: Option<&str>, add_bytes: u64) {
        if let Ok(mut guard) = self.mgr.current.lock() {
            if let Some(cur) = guard.as_mut().filter(|t| t.task_id == self.task_id) {
                if let Some(name) = current_file {
                    cur.current_file = Some(name.to_string());
                }
                cur.extracted_bytes = cur.extracted_bytes.saturating_add(add_bytes);
            }
        }
    }

    fn record_file_done(&self, skipped: bool) {
        if let Ok(mut guard) = self.mgr.current.lock() {
            if let Some(cur) = guard.as_mut().filter(|t| t.task_id == self.task_id) {
                if skipped {
                    cur.skipped_files += 1;
                } else {
                    cur.extracted_files += 1;
                }
            }
        }
    }
}

impl ExtractSink for SandboxSink {
    fn is_cancelled(&self) -> bool {
        self.cancel_flag.load(Ordering::Relaxed)
    }

    fn set_total_bytes(&mut self, total: u64) {
        if let Ok(mut guard) = self.mgr.current.lock() {
            if let Some(cur) = guard.as_mut().filter(|t| t.task_id == self.task_id) {
                cur.total_bytes = total;
            }
        }
    }

    fn ensure_dir(&mut self, rel_path: &str) -> Result<PathBuf> {
        let dir = self.resolve_entry_path(rel_path)?;
        fs::create_dir_all(&dir)?;
        // Re-verify after creation against symlink escapes.
        validate_target_path(&dir.to_string_lossy(), &self.roots, false)
            .map_err(|e| anyhow!(e))
    }

    fn write_file(&mut self, rel_path: &str, reader: &mut dyn Read) -> Result<Option<PathBuf>> {
        if self.is_cancelled() {
            return Err(anyhow!(CANCEL_SENTINEL));
        }
        let target = self.resolve_entry_path(rel_path)?;
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        let target = validate_target_path(&target.to_string_lossy(), &self.roots, false)
            .map_err(|e| anyhow!(e))?;

        if fs::symlink_metadata(&target).is_ok() {
            if target.is_dir() {
                return Err(anyhow!("目标位置存在同名目录: {rel_path}"));
            }
            if self.conflict == DownloadConflict::Skip {
                self.record_file_done(true);
                return Ok(None);
            }
        }

        self.update_progress(Some(rel_path), 0);

        let parent = target
            .parent()
            .ok_or_else(|| anyhow!("目标文件缺少父目录"))?;
        let tmp_path = parent.join(format!(
            ".prism-ext-tmp-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));

        let write_res: Result<()> = (|| {
            let mut out = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)?;
            let mut buf = [0u8; 64 * 1024];
            loop {
                if self.is_cancelled() {
                    return Err(anyhow!(CANCEL_SENTINEL));
                }
                let n = reader.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                out.write_all(&buf[..n])?;
                self.update_progress(None, n as u64);
            }
            out.flush()?;
            Ok(())
        })();

        if let Err(err) = write_res {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }

        if let Err(err) = replace_extracted_file(
            &tmp_path,
            &target,
            self.conflict == DownloadConflict::Overwrite,
        ) {
            let _ = fs::remove_file(&tmp_path);
            return Err(anyhow!(err));
        }

        self.record_file_done(false);
        Ok(Some(target))
    }
}

fn replace_extracted_file(tmp_path: &Path, target: &Path, overwrite: bool) -> Result<(), String> {
    if fs::symlink_metadata(target).is_err() {
        fs::rename(tmp_path, target).map_err(|e| format!("保存解压文件失败: {e}"))?;
        return Ok(());
    }
    if target.is_dir() {
        return Err("目标路径存在同名目录".to_string());
    }
    if !overwrite {
        let _ = fs::remove_file(tmp_path);
        return Ok(());
    }
    let bak_path = target
        .parent()
        .ok_or_else(|| "目标路径缺少父目录".to_string())?
        .join(format!(
            ".prism-ext-bak-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
    fs::rename(target, &bak_path).map_err(|e| format!("覆盖旧文件失败（可能正在被占用）: {e}"))?;
    if let Err(e) = fs::rename(tmp_path, target) {
        let _ = fs::rename(&bak_path, target);
        return Err(format!("写入目标文件失败: {e}"));
    }
    let _ = fs::remove_file(&bak_path);
    Ok(())
}

fn extract_zip(path: &Path, password: Option<&str>, sink: &mut SandboxSink) -> Result<()> {
    let file = File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| anyhow!("无法打开 ZIP 文件: {e}"))?;

    let mut total_bytes = 0u64;
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index_raw(i) {
            total_bytes = total_bytes.saturating_add(entry.size());
        }
    }
    sink.set_total_bytes(total_bytes);

    for i in 0..archive.len() {
        if sink.is_cancelled() {
            return Err(anyhow!(CANCEL_SENTINEL));
        }
        let mut entry = if let Some(pw) = password.filter(|s| !s.is_empty()) {
            archive
                .by_index_decrypt(i, pw.as_bytes())
                .map_err(|e| anyhow!("ZIP 解密失败（请检查密码）: {e}"))?
        } else {
            archive.by_index(i).map_err(|e| {
                let msg = e.to_string();
                if msg.to_ascii_lowercase().contains("password") {
                    anyhow!("该 ZIP 压缩包已加密，请输入解压密码")
                } else {
                    anyhow!("读取 ZIP 条目失败: {e}")
                }
            })?
        };

        let Some(enclosed) = entry.enclosed_name() else {
            return Err(anyhow!("ZIP 包含不安全路径，已拒绝解包"));
        };
        let rel = enclosed
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/");
        if rel.is_empty() {
            continue;
        }
        if entry.is_dir() {
            let _ = sink.ensure_dir(&rel)?;
        } else {
            let _ = sink.write_file(&rel, &mut entry)?;
        }
    }
    Ok(())
}

fn extract_7z(path: &Path, password: Option<&str>, sink: &mut SandboxSink) -> Result<()> {
    let pw = match password.filter(|s| !s.is_empty()) {
        Some(p) => sevenz_rust2::Password::from(p),
        None => sevenz_rust2::Password::empty(),
    };
    let mut reader = sevenz_rust2::ArchiveReader::open(path, pw).map_err(|e| {
        let msg = e.to_string();
        if msg.to_ascii_lowercase().contains("password") {
            anyhow!("该 7z 压缩包已加密或密码错误")
        } else {
            anyhow!("无法打开 7z 文件: {e}")
        }
    })?;

    let total_bytes: u64 = reader
        .archive()
        .files
        .iter()
        .filter(|f| !f.is_directory())
        .map(|f| f.size())
        .fold(0u64, u64::saturating_add);
    sink.set_total_bytes(total_bytes);

    let mut inner_err: Option<anyhow::Error> = None;
    let res = reader.for_each_entries(|entry, data_reader| {
        if sink.is_cancelled() {
            inner_err = Some(anyhow!(CANCEL_SENTINEL));
            return Ok(false);
        }
        let raw_name = entry.name();
        if raw_name.trim().is_empty() {
            return Ok(true);
        }
        if entry.is_directory() {
            if let Err(e) = sink.ensure_dir(raw_name) {
                inner_err = Some(e);
                return Ok(false);
            }
            return Ok(true);
        }
        if let Err(e) = sink.write_file(raw_name, data_reader) {
            inner_err = Some(e);
            return Ok(false);
        }
        Ok(true)
    });

    if let Some(err) = inner_err {
        return Err(err);
    }
    res.map_err(|e| {
        let msg = e.to_string();
        if msg.to_ascii_lowercase().contains("password") || msg.to_ascii_lowercase().contains("crc")
        {
            anyhow!("7z 解压失败（文件损坏或密码错误）: {e}")
        } else {
            anyhow!("7z 解压失败: {e}")
        }
    })?;
    Ok(())
}

/// Sanitize and validate a relative path from an archive entry.
/// Rejects absolute paths, drive prefixes, and `..` traversal components.
pub fn sanitize_archive_rel_path(raw: &str) -> Option<String> {
    let normalized = raw.replace('\\', "/");
    if normalized.starts_with('/') || normalized.starts_with("//") {
        return None;
    }
    let mut parts = Vec::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." || seg.contains(':') {
            return None;
        }
        parts.push(sanitize_segment(seg)?);
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

fn next_archive_task_id() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let seq = ARCHIVE_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("arc_{ms}_{seq}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;

    #[test]
    fn removing_task_does_not_delete_files_or_resurrect_on_poll() {
        let dir = std::env::temp_dir().join(format!("prism-remove-task-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("retained.txt");
        fs::write(&file, b"keep").unwrap();
        let mgr = manager();
        {
            let mut guard = mgr.current.lock().unwrap();
            *guard = Some(ArchiveTaskRecord {
                task_id: "arc-remove-test".into(), format: ArchiveFormat::Zip, name: "sample.zip".into(),
                source_path: "sample.zip".into(), dest_dir: dir.to_string_lossy().into_owned(),
                conflict: DownloadConflict::Skip, status: ArchiveStatus::Extracting,
                extracted_files: 0, skipped_files: 0, total_bytes: 0, extracted_bytes: 0,
                current_file: None, error: None, cancel_flag: Arc::new(AtomicBool::new(false)),
                smart: false, auto_place: false, staging_dir: None,
                packages: Vec::new(), placed_packages: Vec::new(), placed_count: 0, skipped_packages: 0,
            });
            guard.as_ref().unwrap().snapshot();
        }
        assert!(crate::tasks::remove("arc-remove-test").is_err());
        mgr.current.lock().unwrap().as_mut().unwrap().status = ArchiveStatus::Cancelled;
        mgr.worker_busy.store(true, Ordering::Release);
        assert!(crate::tasks::remove("arc-remove-test").is_err());
        mgr.worker_busy.store(false, Ordering::Release);
        status(None).unwrap();
        crate::tasks::remove("arc-remove-test").unwrap();
        assert!(status(None).unwrap()["task"].is_null());
        assert!(!crate::tasks::list().to_string().contains("arc-remove-test"));
        assert_eq!(fs::read(&file).unwrap(), b"keep");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn recognizes_supported_archive_extensions_and_blocks_traversal() {
        assert_eq!(ArchiveFormat::from_path(Path::new("SDEZ_A001.opt")), Some(ArchiveFormat::Opt));
        assert_eq!(ArchiveFormat::from_path(Path::new("GAME.APP")), Some(ArchiveFormat::App));
        assert_eq!(ArchiveFormat::from_path(Path::new("patch.zip")), Some(ArchiveFormat::Zip));
        assert_eq!(ArchiveFormat::from_path(Path::new("data.7z")), Some(ArchiveFormat::SevenZ));
        assert_eq!(ArchiveFormat::from_path(Path::new("notes.txt")), None);

        assert_eq!(sanitize_archive_rel_path("a/b/c.bin"), Some("a/b/c.bin".into()));
        assert_eq!(sanitize_archive_rel_path("sub\\file.txt"), Some("sub/file.txt".into()));
        assert_eq!(sanitize_archive_rel_path("../evil.exe"), None);
        assert_eq!(sanitize_archive_rel_path("a/../../evil.exe"), None);
        assert_eq!(sanitize_archive_rel_path("/etc/passwd"), None);
        assert_eq!(sanitize_archive_rel_path("C:/Windows/win.ini"), None);
    }

    #[test]
    fn extracts_zip_archive_with_skip_and_overwrite_policies() {
        let dir = std::env::temp_dir().join(format!("prism-zip-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let zip_path = dir.join("sample.zip");
        {
            let file = File::create(&zip_path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            writer
                .start_file("sub/hello.txt", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"from-zip").unwrap();
            writer.finish().unwrap();
        }

        let out_dir = dir.join("out");
        fs::create_dir_all(out_dir.join("sub")).unwrap();
        fs::write(out_dir.join("sub/hello.txt"), b"existing").unwrap();

        let roots = EffectiveRoots::resolve(&[dir.to_string_lossy().into_owned()], &[]);
        let mgr = Arc::new(ArchiveManager::new());

        // Skip mode keeps existing file
        {
            let mut guard = mgr.current.lock().unwrap();
            *guard = Some(ArchiveTaskRecord {
                task_id: "t1".into(),
                format: ArchiveFormat::Zip,
                name: "sample.zip".into(),
                source_path: zip_path.to_string_lossy().into_owned(),
                dest_dir: out_dir.to_string_lossy().into_owned(),
                conflict: DownloadConflict::Skip,
                status: ArchiveStatus::Extracting,
                extracted_files: 0,
                skipped_files: 0,
                total_bytes: 0,
                extracted_bytes: 0,
                current_file: None,
                error: None,
                cancel_flag: Arc::new(AtomicBool::new(false)),
                smart: false,
                auto_place: false,
                staging_dir: None,
                packages: Vec::new(),
                placed_packages: Vec::new(),
                placed_count: 0,
                skipped_packages: 0,
            });
        }
        let mut sink_skip = SandboxSink {
            mgr: mgr.clone(),
            task_id: "t1".into(),
            dest_dir: out_dir.clone(),
            conflict: DownloadConflict::Skip,
            roots: roots.clone(),
            cancel_flag: Arc::new(AtomicBool::new(false)),
        };
        extract_zip(&zip_path, None, &mut sink_skip).unwrap();
        assert_eq!(fs::read(out_dir.join("sub/hello.txt")).unwrap(), b"existing");
        assert_eq!(mgr.current.lock().unwrap().as_ref().unwrap().skipped_files, 1);

        // Overwrite mode replaces existing file
        let mut sink_over = SandboxSink {
            mgr: mgr.clone(),
            task_id: "t1".into(),
            dest_dir: out_dir.clone(),
            conflict: DownloadConflict::Overwrite,
            roots,
            cancel_flag: Arc::new(AtomicBool::new(false)),
        };
        extract_zip(&zip_path, None, &mut sink_over).unwrap();
        assert_eq!(fs::read(out_dir.join("sub/hello.txt")).unwrap(), b"from-zip");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extracts_optional_fsdecrypt_fixture_containers() {
        let Ok(fixtures_dir) = std::env::var("PRISM_FSDECRYPT_FIXTURES") else {
            return;
        };
        let fixtures_dir = PathBuf::from(fixtures_dir);
        let workdir = std::env::temp_dir().join(format!("prism-opt-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&workdir);
        fs::create_dir_all(&workdir).unwrap();

        let mut containers = Vec::new();
        for entry in fs::read_dir(&fixtures_dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_file() {
                let dst = workdir.join(path.file_name().unwrap());
                fs::copy(&path, &dst).unwrap();
                if matches!(ArchiveFormat::from_path(&dst), Some(ArchiveFormat::Opt | ArchiveFormat::App)) {
                    containers.push(dst);
                }
            }
        }
        containers.sort();
        assert!(!containers.is_empty(), "expected .opt/.app fixtures in {}", fixtures_dir.display());

        let roots = EffectiveRoots::resolve(&[workdir.to_string_lossy().into_owned()], &[]);
        let mgr = Arc::new(ArchiveManager::new());

        for input in containers {
            let format = ArchiveFormat::from_path(&input).unwrap();
            let out_dir = input.with_extension("");
            fs::create_dir_all(&out_dir).unwrap();
            let task_id = format!("t_{}", input.file_name().unwrap().to_string_lossy());
            {
                let mut guard = mgr.current.lock().unwrap();
                *guard = Some(ArchiveTaskRecord {
                    task_id: task_id.clone(),
                    format,
                    name: input.file_name().unwrap().to_string_lossy().into_owned(),
                    source_path: input.to_string_lossy().into_owned(),
                    dest_dir: out_dir.to_string_lossy().into_owned(),
                    conflict: DownloadConflict::Overwrite,
                    status: ArchiveStatus::Extracting,
                    extracted_files: 0,
                    skipped_files: 0,
                    total_bytes: 0,
                    extracted_bytes: 0,
                    current_file: None,
                    error: None,
                    cancel_flag: Arc::new(AtomicBool::new(false)),
                    smart: false,
                    auto_place: false,
                    staging_dir: None,
                    packages: Vec::new(),
                    placed_packages: Vec::new(),
                    placed_count: 0,
                    skipped_packages: 0,
                });
            }
            let mut sink = SandboxSink {
                mgr: mgr.clone(),
                task_id,
                dest_dir: out_dir.clone(),
                conflict: DownloadConflict::Overwrite,
                roots: roots.clone(),
                cancel_flag: Arc::new(AtomicBool::new(false)),
            };
            crate::fsdecrypt::extract_fscrypt_container(
                &input,
                &out_dir,
                &[workdir.clone()],
                &mut sink,
            )
            .unwrap_or_else(|e| panic!("failed extracting {}: {e:#}", input.display()));
            let count = mgr.current.lock().unwrap().as_ref().unwrap().extracted_files;
            assert!(count > 0, "expected extracted files from {}", input.display());
            assert!(
                fs::read_dir(&out_dir).unwrap().count() > 0,
                "expected output files in {}",
                out_dir.display()
            );
        }

        let _ = fs::remove_dir_all(&workdir);
    }

    #[test]
    fn smart_unpack_scans_all_nested_subfolders_for_dataconfig_and_data_conf() {
        let dir = std::env::temp_dir().join(format!("prism-smart-scan-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Build nested extracted tree:
        // wrapper/level1/A001/DataConfig.xml + music/song.bin
        // wrapper/level1/level2/B002/data.conf + chart.txt
        // other/C003/dataconfig.xml (case-insensitive)
        // empty_or_other/readme.txt (not a game data package)
        fs::create_dir_all(dir.join("wrapper/level1/A001/music")).unwrap();
        fs::write(dir.join("wrapper/level1/A001/DataConfig.xml"), b"<DataConfig/>").unwrap();
        fs::write(dir.join("wrapper/level1/A001/music/song.bin"), b"123456").unwrap();

        fs::create_dir_all(dir.join("wrapper/level1/level2/B002")).unwrap();
        fs::write(dir.join("wrapper/level1/level2/B002/data.conf"), b"name=B002").unwrap();
        fs::write(dir.join("wrapper/level1/level2/B002/chart.txt"), b"chart").unwrap();

        fs::create_dir_all(dir.join("other/C003")).unwrap();
        fs::write(dir.join("other/C003/dataconfig.xml"), b"<DataConfig/>").unwrap();

        fs::create_dir_all(dir.join("empty_or_other")).unwrap();
        fs::write(dir.join("empty_or_other/readme.txt"), b"hello").unwrap();

        let pkgs = scan_game_data_packages(&dir, "fallback").unwrap();
        assert_eq!(pkgs.len(), 3);
        let names: Vec<&str> = pkgs.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, vec!["C003", "A001", "B002"]);
        assert_eq!(pkgs[0].rel_path, "other/C003");
        assert_eq!(pkgs[1].rel_path, "wrapper/level1/A001");
        assert_eq!(pkgs[1].file_count, 2);
        assert_eq!(pkgs[2].rel_path, "wrapper/level1/level2/B002");
        assert_eq!(pkgs[2].marker, "data.conf");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn smart_unpack_root_pack_auto_place_and_conflict_policies() {
        let dir = std::env::temp_dir().join(format!("prism-smart-auto-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let zip_path = dir.join("SDEZ_A001.zip");
        {
            let file = File::create(&zip_path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            writer
                .start_file("DataConfig.xml", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"<DataConfig>v2</DataConfig>").unwrap();
            writer
                .start_file("music/track.bin", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"new-audio").unwrap();
            writer.finish().unwrap();
        }

        let game_opt_dir = dir.join("maimai_option");
        fs::create_dir_all(game_opt_dir.join("SDEZ_A001")).unwrap();
        fs::write(game_opt_dir.join("SDEZ_A001/DataConfig.xml"), b"<DataConfig>v1</DataConfig>").unwrap();

        let roots = EffectiveRoots::resolve(&[dir.to_string_lossy().into_owned()], &[]);
        let mgr = Arc::new(ArchiveManager::new());

        // 1) Skip conflict keeps existing SDEZ_A001 and cleans staging dir
        let staging_skip = dir.join(".prism-smart-unpack-skip");
        {
            let mut guard = mgr.current.lock().unwrap();
            *guard = Some(ArchiveTaskRecord {
                task_id: "smart_skip".into(),
                format: ArchiveFormat::Zip,
                name: "SDEZ_A001.zip".into(),
                source_path: zip_path.to_string_lossy().into_owned(),
                dest_dir: game_opt_dir.to_string_lossy().into_owned(),
                conflict: DownloadConflict::Skip,
                status: ArchiveStatus::Extracting,
                extracted_files: 0,
                skipped_files: 0,
                total_bytes: 0,
                extracted_bytes: 0,
                current_file: None,
                error: None,
                cancel_flag: Arc::new(AtomicBool::new(false)),
                smart: true,
                auto_place: true,
                staging_dir: Some(staging_skip.to_string_lossy().into_owned()),
                packages: Vec::new(),
                placed_packages: Vec::new(),
                placed_count: 0,
                skipped_packages: 0,
            });
        }
        run_extract_task(
            mgr.clone(),
            "smart_skip".into(),
            ArchiveFormat::Zip,
            zip_path.clone(),
            staging_skip.clone(),
            DownloadConflict::Skip,
            None,
            true,
            Some(game_opt_dir.clone()),
            roots.clone(),
            dir.clone(),
            Arc::new(AtomicBool::new(false)),
        );
        assert!(!staging_skip.exists());
        assert_eq!(
            fs::read(game_opt_dir.join("SDEZ_A001/DataConfig.xml")).unwrap(),
            b"<DataConfig>v1</DataConfig>"
        );
        {
            let guard = mgr.current.lock().unwrap();
            let cur = guard.as_ref().unwrap();
            assert_eq!(cur.status, ArchiveStatus::Completed);
            assert_eq!(cur.skipped_packages, 1);
            assert_eq!(cur.placed_count, 0);
        }

        // 2) Overwrite conflict replaces SDEZ_A001 cleanly
        let staging_over = dir.join(".prism-smart-unpack-over");
        {
            let mut guard = mgr.current.lock().unwrap();
            *guard = Some(ArchiveTaskRecord {
                task_id: "smart_over".into(),
                format: ArchiveFormat::Zip,
                name: "SDEZ_A001.zip".into(),
                source_path: zip_path.to_string_lossy().into_owned(),
                dest_dir: game_opt_dir.to_string_lossy().into_owned(),
                conflict: DownloadConflict::Overwrite,
                status: ArchiveStatus::Extracting,
                extracted_files: 0,
                skipped_files: 0,
                total_bytes: 0,
                extracted_bytes: 0,
                current_file: None,
                error: None,
                cancel_flag: Arc::new(AtomicBool::new(false)),
                smart: true,
                auto_place: true,
                staging_dir: Some(staging_over.to_string_lossy().into_owned()),
                packages: Vec::new(),
                placed_packages: Vec::new(),
                placed_count: 0,
                skipped_packages: 0,
            });
        }
        run_extract_task(
            mgr.clone(),
            "smart_over".into(),
            ArchiveFormat::Zip,
            zip_path.clone(),
            staging_over.clone(),
            DownloadConflict::Overwrite,
            None,
            true,
            Some(game_opt_dir.clone()),
            roots,
            dir.clone(),
            Arc::new(AtomicBool::new(false)),
        );
        assert!(!staging_over.exists());
        assert_eq!(
            fs::read(game_opt_dir.join("SDEZ_A001/DataConfig.xml")).unwrap(),
            b"<DataConfig>v2</DataConfig>"
        );
        assert_eq!(
            fs::read(game_opt_dir.join("SDEZ_A001/music/track.bin")).unwrap(),
            b"new-audio"
        );
        {
            let guard = mgr.current.lock().unwrap();
            let cur = guard.as_ref().unwrap();
            assert_eq!(cur.status, ArchiveStatus::Completed);
            assert_eq!(cur.placed_count, 1);
            assert_eq!(cur.skipped_packages, 0);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn smart_unpack_ask_mode_awaiting_confirm_and_empty_archive_fails() {
        let dir = std::env::temp_dir().join(format!("prism-smart-ask-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // Archive with no DataConfig.xml or data.conf should fail & clean staging
        let empty_zip = dir.join("not_a_pack.zip");
        {
            let file = File::create(&empty_zip).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            writer
                .start_file("docs/readme.txt", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"nothing here").unwrap();
            writer.finish().unwrap();
        }
        let roots = EffectiveRoots::resolve(&[dir.to_string_lossy().into_owned()], &[]);
        let mgr = Arc::new(ArchiveManager::new());
        let staging_empty = dir.join(".prism-smart-unpack-empty");
        {
            let mut guard = mgr.current.lock().unwrap();
            *guard = Some(ArchiveTaskRecord {
                task_id: "smart_empty".into(),
                format: ArchiveFormat::Zip,
                name: "not_a_pack.zip".into(),
                source_path: empty_zip.to_string_lossy().into_owned(),
                dest_dir: String::new(),
                conflict: DownloadConflict::Skip,
                status: ArchiveStatus::Extracting,
                extracted_files: 0,
                skipped_files: 0,
                total_bytes: 0,
                extracted_bytes: 0,
                current_file: None,
                error: None,
                cancel_flag: Arc::new(AtomicBool::new(false)),
                smart: true,
                auto_place: false,
                staging_dir: Some(staging_empty.to_string_lossy().into_owned()),
                packages: Vec::new(),
                placed_packages: Vec::new(),
                placed_count: 0,
                skipped_packages: 0,
            });
        }
        run_extract_task(
            mgr.clone(),
            "smart_empty".into(),
            ArchiveFormat::Zip,
            empty_zip,
            staging_empty.clone(),
            DownloadConflict::Skip,
            None,
            true,
            None,
            roots.clone(),
            dir.clone(),
            Arc::new(AtomicBool::new(false)),
        );
        assert!(!staging_empty.exists());
        assert_eq!(mgr.current.lock().unwrap().as_ref().unwrap().status, ArchiveStatus::Failed);

        // Archive with two nested packs pauses at AwaitingConfirm, then places cleanly
        let multi_zip = dir.join("bundle.zip");
        {
            let file = File::create(&multi_zip).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            writer
                .start_file("outer/A010/DataConfig.xml", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"<DataConfig>A010</DataConfig>").unwrap();
            writer
                .start_file("outer/sub/B020/data.conf", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"id=B020").unwrap();
            writer.finish().unwrap();
        }
        let staging_multi = dir.join(".prism-smart-unpack-multi");
        {
            let mut guard = mgr.current.lock().unwrap();
            *guard = Some(ArchiveTaskRecord {
                task_id: "smart_multi".into(),
                format: ArchiveFormat::Zip,
                name: "bundle.zip".into(),
                source_path: multi_zip.to_string_lossy().into_owned(),
                dest_dir: String::new(),
                conflict: DownloadConflict::Skip,
                status: ArchiveStatus::Extracting,
                extracted_files: 0,
                skipped_files: 0,
                total_bytes: 0,
                extracted_bytes: 0,
                current_file: None,
                error: None,
                cancel_flag: Arc::new(AtomicBool::new(false)),
                smart: true,
                auto_place: false,
                staging_dir: Some(staging_multi.to_string_lossy().into_owned()),
                packages: Vec::new(),
                placed_packages: Vec::new(),
                placed_count: 0,
                skipped_packages: 0,
            });
        }
        run_extract_task(
            mgr.clone(),
            "smart_multi".into(),
            ArchiveFormat::Zip,
            multi_zip,
            staging_multi.clone(),
            DownloadConflict::Skip,
            None,
            true,
            None,
            roots.clone(),
            dir.clone(),
            Arc::new(AtomicBool::new(false)),
        );
        let pkgs = {
            let guard = mgr.current.lock().unwrap();
            let cur = guard.as_ref().unwrap();
            assert_eq!(cur.status, ArchiveStatus::AwaitingConfirm);
            assert!(staging_multi.exists());
            cur.packages.clone()
        };
        assert_eq!(pkgs.len(), 2);

        let game1 = dir.join("game1_opt");
        let game2 = dir.join("game2_opt");
        let plan = vec![
            ResolvedPlacement {
                package_id: pkgs[0].id.clone(),
                rel_path: pkgs[0].rel_path.clone(),
                dest_dir: game1.clone(),
                folder_name: pkgs[0].name.clone(),
            },
            ResolvedPlacement {
                package_id: pkgs[1].id.clone(),
                rel_path: pkgs[1].rel_path.clone(),
                dest_dir: game2.clone(),
                folder_name: "B020_custom".into(),
            },
        ];
        execute_smart_placements(
            &mgr,
            "smart_multi",
            &staging_multi,
            &plan,
            DownloadConflict::Skip,
            true,
            &roots,
        );
        assert!(!staging_multi.exists());
        assert_eq!(
            fs::read(game1.join("A010/DataConfig.xml")).unwrap(),
            b"<DataConfig>A010</DataConfig>"
        );
        assert_eq!(
            fs::read(game2.join("B020_custom/data.conf")).unwrap(),
            b"id=B020"
        );
        assert_eq!(mgr.current.lock().unwrap().as_ref().unwrap().status, ArchiveStatus::Completed);

        let _ = fs::remove_dir_all(&dir);
    }
}
