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
use serde_json::{Value, json};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::downloader::sanitize_segment;
use crate::fsdecrypt::{ExtractSink, extract_fscrypt_container};
use crate::host_ops::{EffectiveRoots, validate_existing_path, validate_target_path};
use crate::protocol::DownloadConflict;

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
    Completed,
    Failed,
    Cancelled,
}

impl ArchiveStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Extracting => "extracting",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    fn is_active(self) -> bool {
        self == Self::Extracting
    }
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

pub fn start(
    raw_path: &str,
    raw_dest_dir: Option<&str>,
    conflict: DownloadConflict,
    password: Option<String>,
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

    let name = source_path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "archive".to_string());
    let task_id = next_archive_task_id();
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
            dest_dir: dest_dir.to_string_lossy().into_owned(),
            conflict,
            status: ArchiveStatus::Extracting,
            extracted_files: 0,
            skipped_files: 0,
            total_bytes: 0,
            extracted_bytes: 0,
            current_file: None,
            error: None,
            cancel_flag: cancel_flag.clone(),
        };
        let snap = rec.snapshot();
        if let Some(old) = guard.as_ref() { let _ = old.snapshot(); }
        mgr.worker_busy.store(true, Ordering::Release);
        *guard = Some(rec);
        snap
    };

    let mgr = manager();
    tokio::task::spawn_blocking(move || {
        run_extract_task(
            mgr,
            task_id,
            format,
            source_path,
            dest_dir,
            conflict,
            password,
            roots,
            app_dir,
            cancel_flag,
        );
    });

    Ok(json!({ "task": snapshot }))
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
    if cur.status.is_active() {
        cur.cancel_flag.store(true, Ordering::Relaxed);
        cur.status = ArchiveStatus::Cancelled;
    }
    Ok(json!({ "task": cur.snapshot() }))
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
        roots,
        cancel_flag: cancel_flag.clone(),
    };

    let outcome: Result<()> = (|| {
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
    })();

    let event_payload = {
        let Ok(mut guard) = mgr.current.lock() else {
            return;
        };
        let Some(cur) = guard.as_mut().filter(|t| t.task_id == task_id) else {
            return;
        };
        cur.current_file = None;
        if cancel_flag.load(Ordering::Relaxed)
            || outcome
                .as_ref()
                .err()
                .map(|e| e.to_string().contains(CANCEL_SENTINEL))
                .unwrap_or(false)
        {
            cur.status = ArchiveStatus::Cancelled;
            None
        } else {
            match outcome {
                Ok(()) => {
                    info!(
                        "解包完成: {} -> {} ({} 文件, 跳过 {})",
                        cur.source_path, cur.dest_dir, cur.extracted_files, cur.skipped_files
                    );
                    cur.status = ArchiveStatus::Completed;
                    Some(cur.event_payload("completed", None))
                }
                Err(err) => {
                    let msg = err.to_string();
                    warn!("解包失败 {}: {msg}", cur.source_path);
                    cur.status = ArchiveStatus::Failed;
                    cur.error = Some(msg.clone());
                    Some(cur.event_payload("failed", Some(&msg)))
                }
            }
        }
    };

    if let Some(payload) = event_payload {
        emit_archive_event(payload);
    }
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
}
