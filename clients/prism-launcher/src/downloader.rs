//! Asynchronous remote file downloads for PRiSM Launcher.
//!
//! Supports:
//! - QQ Flash Transfer (`https://qfile.qq.com/q/<code>`, including pasted share text)
//!   via the public web no-auth RPC endpoints, with recursive folder listing, SHA-1
//!   verification, and human-in-the-loop TencentCaptcha forwarding when rate-limited.
//! - Direct HTTPS links (`https://...`) with `Content-Disposition` / URL filename
//!   detection and streaming disk writes.
//!
//! All destination paths are strictly constrained by `host_ops::EffectiveRoots`.
use ::log::{info, warn};
use reqwest::header::{CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, COOKIE, ORIGIN, RANGE, REFERER, SET_COOKIE, USER_AGENT};
use serde_json::{Value, json};
use sha1::{Digest as _, Sha1};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{Write, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{Notify, oneshot};
use url::Url;

use crate::host_ops::{EffectiveRoots, validate_target_path};
use crate::protocol::DownloadConflict;

const QFILE_RPC_BASE: &str = "https://qfile.qq.com/http2rpc/gotrpc/noauth/";
const QFILE_HMAC_KEY: &[u8] = b"9EB18BB9ED457684";
const QFILE_CAPTCHA_APP_ID: &str = "2068903614";
const QFILE_CAPTCHA_ERR_CODE: i64 = 170019016;
const QFILE_BATCH_SIZE: usize = 30;
const QFILE_MAX_FILES: usize = 2000;
const QFILE_MAX_DEPTH: usize = 16;
const QFILE_MAX_PAGES_PER_DIR: usize = 50;
const CAPTCHA_WAIT_TIMEOUT: Duration = Duration::from_secs(300);
const CAPTCHA_MAX_ATTEMPTS: u32 = 3;
const CHUNK_READ_TIMEOUT: Duration = Duration::from_secs(60);
const RPC_TIMEOUT: Duration = Duration::from_secs(20);
const INSPECT_CACHE_TTL: Duration = Duration::from_secs(300);
const BROWSER_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

static MANAGER: OnceLock<Arc<DownloadManager>> = OnceLock::new();
static EVENT_SINK: OnceLock<Arc<dyn Fn(Value) + Send + Sync>> = OnceLock::new();
static NONCE_SEQ: AtomicU64 = AtomicU64::new(1);

fn manager() -> Arc<DownloadManager> {
    MANAGER
        .get_or_init(|| Arc::new(DownloadManager::new()))
        .clone()
}

pub fn set_event_sink(sink: Arc<dyn Fn(Value) + Send + Sync>) {
    let _ = EVENT_SINK.set(sink);
}

fn emit_download_event(payload: Value) {
    if let Some(sink) = EVENT_SINK.get() {
        sink(payload);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedSource {
    QqFlash { code: String, share_url: String },
    Https { url: String },
}

#[derive(Debug, Clone)]
struct RemoteFileEntry {
    id: String,
    name: String,
    relative_path: String,
    size: u64,
    size_unknown: bool,
    sha1: Option<String>,
    restricted: bool,
}

#[derive(Debug, Clone)]
struct InspectedSource {
    kind: &'static str,
    title: String,
    expired_at_ms: Option<u64>,
    truncated: bool,
    files: Vec<RemoteFileEntry>,
    qq_code: Option<String>,
    qq_device_id: Option<String>,
    https_url: Option<String>,
    cached_at: Instant,
}

#[derive(Debug, Clone)]
struct CaptchaSolution {
    ticket: String,
    randstr: String,
}

#[derive(Debug, Clone)]
struct CaptchaState {
    app_id: String,
    attempts: u32,
    message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FileTaskStatus {
    Pending,
    Downloading,
    Completed,
    Skipped,
    Failed,
}

impl FileTaskStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Downloading => "downloading",
            Self::Completed => "completed",
            Self::Skipped => "skipped",
            Self::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone)]
struct FileTaskState {
    id: String,
    name: String,
    relative_path: String,
    size: u64,
    size_unknown: bool,
    downloaded_bytes: u64,
    sha1: Option<String>,
    status: FileTaskStatus,
    error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TaskStatus {
    Downloading,
    CaptchaRequired,
    Completed,
    Failed,
    Cancelled,
}

impl TaskStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Downloading => "downloading",
            Self::CaptchaRequired => "captcha_required",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    fn is_active(self) -> bool {
        matches!(self, Self::Downloading | Self::CaptchaRequired)
    }
}

struct TaskRecord {
    task_id: String,
    kind: &'static str,
    title: String,
    dest_dir: String,
    conflict: DownloadConflict,
    status: TaskStatus,
    bytes_per_sec: u64,
    current_file: Option<String>,
    captcha: Option<CaptchaState>,
    error: Option<String>,
    files: Vec<FileTaskState>,
    cancelled: bool,
    cancel_notify: Arc<Notify>,
    captcha_tx: Option<oneshot::Sender<CaptchaSolution>>,
}

impl TaskRecord {
    fn snapshot(&self) -> Value {
        let total_files = self.files.len();
        let completed_files = self
            .files
            .iter()
            .filter(|f| f.status == FileTaskStatus::Completed)
            .count();
        let skipped_files = self
            .files
            .iter()
            .filter(|f| f.status == FileTaskStatus::Skipped)
            .count();
        let failed_files = self
            .files
            .iter()
            .filter(|f| f.status == FileTaskStatus::Failed)
            .count();
        let total_bytes: u64 = self
            .files
            .iter()
            .filter(|f| f.status != FileTaskStatus::Skipped)
            .map(|f| f.size)
            .fold(0u64, u64::saturating_add);
        let downloaded_bytes: u64 = self
            .files
            .iter()
            .filter(|f| f.status != FileTaskStatus::Skipped)
            .map(|f| f.downloaded_bytes)
            .fold(0u64, u64::saturating_add);

        let files_json: Vec<Value> = self
            .files
            .iter()
            .map(|f| {
                json!({
                    "id": f.id,
                    "name": f.name,
                    "relativePath": f.relative_path,
                    "size": f.size,
                    "sizeUnknown": f.size_unknown,
                    "downloadedBytes": f.downloaded_bytes,
                    "status": f.status.as_str(),
                    "error": f.error,
                })
            })
            .collect();

        let snapshot = json!({
            "taskId": self.task_id,
            "kind": self.kind,
            "title": self.title,
            "destDir": self.dest_dir,
            "conflict": match self.conflict {
                DownloadConflict::Skip => "skip",
                DownloadConflict::Overwrite => "overwrite",
            },
            "status": self.status.as_str(),
            "totalFiles": total_files,
            "completedFiles": completed_files,
            "skippedFiles": skipped_files,
            "failedFiles": failed_files,
            "totalBytes": total_bytes,
            "downloadedBytes": downloaded_bytes,
            "bytesPerSec": if self.status == TaskStatus::Downloading { self.bytes_per_sec } else { 0 },
            "currentFile": self.current_file,
            "captcha": self.captcha.as_ref().map(|c| json!({
                "appId": c.app_id,
                "attempts": c.attempts,
                "message": c.message,
            })),
            "error": self.error,
            "files": files_json,
        });
        crate::tasks::record("download", snapshot.clone());
        snapshot
    }

    fn event_payload(&self, status: &str, error: Option<&str>) -> Value {
        let total_files = self.files.len();
        let completed_files = self
            .files
            .iter()
            .filter(|f| f.status == FileTaskStatus::Completed)
            .count();
        let skipped_files = self
            .files
            .iter()
            .filter(|f| f.status == FileTaskStatus::Skipped)
            .count();
        let failed_files = self
            .files
            .iter()
            .filter(|f| f.status == FileTaskStatus::Failed)
            .count();
        let total_bytes: u64 = self
            .files
            .iter()
            .filter(|f| f.status != FileTaskStatus::Skipped)
            .map(|f| f.size)
            .fold(0u64, u64::saturating_add);
        let downloaded_bytes: u64 = self
            .files
            .iter()
            .filter(|f| f.status != FileTaskStatus::Skipped)
            .map(|f| f.downloaded_bytes)
            .fold(0u64, u64::saturating_add);
        json!({
            "taskId": self.task_id,
            "status": status,
            "kind": self.kind,
            "title": self.title,
            "destDir": self.dest_dir,
            "totalFiles": total_files,
            "completedFiles": completed_files,
            "skippedFiles": skipped_files,
            "failedFiles": failed_files,
            "totalBytes": total_bytes,
            "downloadedBytes": downloaded_bytes,
            "error": error,
        })
    }
}

struct DownloadManager {
    worker_busy: AtomicBool,
    inner: StdMutex<ManagerInner>,
}

struct ManagerInner {
    current: Option<TaskRecord>,
    inspect_cache: HashMap<String, InspectedSource>,
}

impl DownloadManager {
    fn new() -> Self {
        Self {
            worker_busy: AtomicBool::new(false),
            inner: StdMutex::new(ManagerInner {
                current: None,
                inspect_cache: HashMap::new(),
            }),
        }
    }

    fn get_cached_inspect(&self, key: &str) -> Option<InspectedSource> {
        let mut guard = self.inner.lock().ok()?;
        let now = Instant::now();
        guard
            .inspect_cache
            .retain(|_, v| now.duration_since(v.cached_at) < INSPECT_CACHE_TTL);
        guard.inspect_cache.get(key).cloned()
    }

    fn put_cached_inspect(&self, key: String, val: InspectedSource) {
        if let Ok(mut guard) = self.inner.lock() {
            if guard.inspect_cache.len() >= 16 {
                guard.inspect_cache.clear();
            }
            guard.inspect_cache.insert(key, val);
        }
    }
}

pub async fn inspect(
    raw_source: &str,
    raw_dest_dir: &str,
    local_roots: &[String],
    remote_roots: &[String],
) -> Result<Value, String> {
    let parsed = parse_source(raw_source)?;
    let roots = EffectiveRoots::resolve(local_roots, remote_roots);
    let dest_dir = validate_dest_dir(raw_dest_dir, &roots)?;

    let inspected = fetch_source_metadata(&parsed).await?;
    manager().put_cached_inspect(source_cache_key(&parsed), inspected.clone());

    let mut files_json = Vec::with_capacity(inspected.files.len());
    let mut total_size = 0u64;
    for entry in &inspected.files {
        total_size = total_size.saturating_add(entry.size);
        let target = resolve_file_target(&dest_dir, &entry.relative_path, &roots)?;
        let (exists, existing_size, existing_is_dir) = match fs::symlink_metadata(&target) {
            Ok(meta) => {
                let is_dir = meta.is_dir();
                (true, if is_dir { None } else { Some(meta.len()) }, is_dir)
            }
            Err(_) => (false, None, false),
        };
        files_json.push(json!({
            "id": entry.id,
            "name": entry.name,
            "relativePath": entry.relative_path,
            "size": entry.size,
            "sizeUnknown": entry.size_unknown,
            "sha1": entry.sha1,
            "restricted": entry.restricted,
            "exists": exists,
            "existingSize": existing_size,
            "existingIsDir": existing_is_dir,
        }));
    }

    Ok(json!({
        "kind": inspected.kind,
        "title": inspected.title,
        "destDir": dest_dir.to_string_lossy(),
        "expiredAt": inspected.expired_at_ms,
        "totalFiles": inspected.files.len(),
        "totalSize": total_size,
        "truncated": inspected.truncated,
        "files": files_json,
    }))
}

pub async fn start(
    raw_source: &str,
    raw_dest_dir: &str,
    conflict: DownloadConflict,
    file_ids: Option<Vec<String>>,
    custom_filename: Option<String>,
    local_roots: Vec<String>,
    remote_roots: Vec<String>,
) -> Result<Value, String> {
    let parsed = parse_source(raw_source)?;
    let roots = EffectiveRoots::resolve(&local_roots, &remote_roots);
    let dest_dir = validate_dest_dir(raw_dest_dir, &roots)?;

    // Reject if a task is already active before doing any network work.
    {
        let mgr = manager();
        let guard = mgr
            .inner
            .lock()
            .map_err(|_| "下载管理器状态锁定失败".to_string())?;
        if let Some(cur) = &guard.current {
            if cur.status.is_active() || mgr.worker_busy.load(Ordering::Acquire) {
                return Err("已有进行中的下载任务，请先等待完成或取消".to_string());
            }
        }
    }

    let cache_key = source_cache_key(&parsed);
    let mut inspected = match manager().get_cached_inspect(&cache_key) {
        Some(cached) => cached,
        None => {
            let fresh = fetch_source_metadata(&parsed).await?;
            manager().put_cached_inspect(cache_key, fresh.clone());
            fresh
        }
    };

    if inspected.kind == "https" {
        if let Some(raw_name) = custom_filename.as_deref() {
            let safe = sanitize_segment(raw_name)
                .ok_or_else(|| "自定义文件名无效".to_string())?;
            if let Some(first) = inspected.files.first_mut() {
                first.name = safe.clone();
                first.relative_path = safe;
            }
        }
    }

    let selected: Vec<RemoteFileEntry> = if let Some(ids) = file_ids {
        let want: HashSet<String> = ids.into_iter().collect();
        if want.is_empty() {
            return Err("请至少选择一个要下载的文件".to_string());
        }
        inspected
            .files
            .iter()
            .filter(|f| want.contains(&f.id))
            .cloned()
            .collect()
    } else {
        inspected.files.clone()
    };

    if selected.is_empty() {
        return Err("没有匹配到可下载的文件".to_string());
    }

    let downloadable: Vec<RemoteFileEntry> =
        selected.into_iter().filter(|f| !f.restricted).collect();
    if downloadable.is_empty() {
        return Err("所选文件均被 QQ 闪传限制为仅限客户端下载".to_string());
    }

    // Pre-validate every target path against `EffectiveRoots`.
    for entry in &downloadable {
        let _ = resolve_file_target(&dest_dir, &entry.relative_path, &roots)?;
    }

    let task_id = next_task_id();
    let cancel_notify = Arc::new(Notify::new());
    let file_states: Vec<FileTaskState> = downloadable
        .iter()
        .map(|f| FileTaskState {
            id: f.id.clone(),
            name: f.name.clone(),
            relative_path: f.relative_path.clone(),
            size: f.size,
            size_unknown: f.size_unknown,
            downloaded_bytes: 0,
            sha1: f.sha1.clone(),
            status: FileTaskStatus::Pending,
            error: None,
        })
        .collect();

    let snapshot = {
        let mgr = manager();
        let mut guard = mgr
            .inner
            .lock()
            .map_err(|_| "下载管理器状态锁定失败".to_string())?;
        if let Some(cur) = &guard.current {
            if cur.status.is_active() || mgr.worker_busy.load(Ordering::Acquire) {
                return Err("已有进行中的下载任务，请先等待完成或取消".to_string());
            }
        }
        let rec = TaskRecord {
            task_id: task_id.clone(),
            kind: inspected.kind,
            title: inspected.title.clone(),
            dest_dir: dest_dir.to_string_lossy().into_owned(),
            conflict,
            status: TaskStatus::Downloading,
            bytes_per_sec: 0,
            current_file: None,
            captcha: None,
            error: None,
            files: file_states,
            cancelled: false,
            cancel_notify: cancel_notify.clone(),
            captcha_tx: None,
        };
        let snap = rec.snapshot();
        if let Some(old) = &guard.current { let _ = old.snapshot(); }
        mgr.worker_busy.store(true, Ordering::Release);
        guard.current = Some(rec);
        snap
    };

    let mgr = manager();
    tokio::spawn(async move {
        run_download_task(
            mgr,
            task_id,
            inspected,
            dest_dir,
            conflict,
            local_roots,
            remote_roots,
            cancel_notify,
        )
        .await;
    });

    Ok(json!({ "task": snapshot }))
}

/// Remove only a terminal task snapshot, never its downloaded/extracted files.
pub fn forget(task_id: &str) -> Result<(), String> {
    let mgr = manager();
    let mut guard = mgr.inner.lock().map_err(|_| "任务状态锁定失败")?;
    if let Some(cur) = guard.current.as_ref() {
        if cur.task_id == task_id {
            if cur.status.is_active() || mgr.worker_busy.load(Ordering::Acquire) { return Err("任务仍在执行，请先取消并等待结束".into()); }
            guard.current = None;
        }
    }
    Ok(())
}

pub fn status(task_id: Option<&str>) -> Result<Value, String> {
    let mgr = manager();
    let guard = mgr
        .inner
        .lock()
        .map_err(|_| "下载管理器状态锁定失败".to_string())?;
    let task = match (&guard.current, task_id) {
        (Some(cur), None) => Some(cur.snapshot()),
        (Some(cur), Some(want)) if cur.task_id == want => Some(cur.snapshot()),
        _ => None,
    };
    Ok(json!({ "task": task }))
}

pub fn submit_captcha(task_id: &str, ticket: &str, randstr: &str) -> Result<Value, String> {
    let mgr = manager();
    let mut guard = mgr
        .inner
        .lock()
        .map_err(|_| "下载管理器状态锁定失败".to_string())?;
    let Some(cur) = guard.current.as_mut() else {
        return Err("当前没有进行中的下载任务".to_string());
    };
    if cur.task_id != task_id {
        return Err("下载任务已过期或不存在".to_string());
    }
    if cur.status != TaskStatus::CaptchaRequired {
        return Err("当前任务未在等待滑块验证".to_string());
    }
    let Some(tx) = cur.captcha_tx.take() else {
        return Err("验证通道已关闭，请重新发起下载".to_string());
    };
    cur.status = TaskStatus::Downloading;
    cur.captcha = None;
    let snap = cur.snapshot();
    drop(guard);

    let _ = tx.send(CaptchaSolution {
        ticket: ticket.to_string(),
        randstr: randstr.to_string(),
    });
    Ok(json!({ "task": snap }))
}

pub fn cancel(task_id: Option<&str>) -> Result<Value, String> {
    let mgr = manager();
    let mut guard = mgr
        .inner
        .lock()
        .map_err(|_| "下载管理器状态锁定失败".to_string())?;
    let Some(cur) = guard.current.as_mut() else {
        return Ok(json!({ "task": null }));
    };
    if let Some(want) = task_id {
        if cur.task_id != want {
            return Err("未找到指定的下载任务".to_string());
        }
    }
    if cur.status.is_active() {
        cur.cancelled = true;
        cur.status = TaskStatus::Cancelled;
        cur.captcha = None;
        cur.captcha_tx.take();
        cur.bytes_per_sec = 0;
        cur.cancel_notify.notify_waiters();
    }
    Ok(json!({ "task": cur.snapshot() }))
}

async fn run_download_task(
    mgr: Arc<DownloadManager>,
    task_id: String,
    inspected: InspectedSource,
    dest_dir: PathBuf,
    conflict: DownloadConflict,
    local_roots: Vec<String>,
    remote_roots: Vec<String>,
    cancel_notify: Arc<Notify>,
) {
    let _worker = crate::tasks::WorkerGuard(&mgr.worker_busy);
    let roots = EffectiveRoots::resolve(&local_roots, &remote_roots);
    if !dest_dir.exists() {
        if let Err(e) = fs::create_dir_all(&dest_dir) {
            finish_task_error(&mgr, &task_id, format!("创建目标目录失败: {e}"));
            return;
        }
    }

    let rpc_client = match build_https_client(Some(RPC_TIMEOUT)) {
        Ok(c) => c,
        Err(e) => {
            finish_task_error(&mgr, &task_id, e);
            return;
        }
    };
    let stream_client = match build_https_client(None) {
        Ok(c) => c,
        Err(e) => {
            finish_task_error(&mgr, &task_id, e);
            return;
        }
    };

    // Build initial worklist (skipping existing files early if conflict == Skip).
    let work_items: Vec<(usize, String, String, Option<String>)> = {
        let Ok(mut guard) = mgr.inner.lock() else { return };
        let Some(cur) = guard.current.as_mut().filter(|t| t.task_id == task_id) else {
            return;
        };
        let mut items = Vec::new();
        for (idx, file) in cur.files.iter_mut().enumerate() {
            let Ok(target) = resolve_file_target(&dest_dir, &file.relative_path, &roots) else {
                file.status = FileTaskStatus::Failed;
                file.error = Some("目标路径超出允许的根目录范围".to_string());
                continue;
            };
            if fs::symlink_metadata(&target).is_ok() {
                if target.is_dir() {
                    file.status = FileTaskStatus::Failed;
                    file.error = Some("目标路径存在同名目录".to_string());
                    continue;
                }
                if conflict == DownloadConflict::Skip {
                    file.status = FileTaskStatus::Skipped;
                    continue;
                }
            }
            items.push((idx, file.id.clone(), file.relative_path.clone(), file.sha1.clone()));
        }
        items
    };

    if inspected.kind == "https" {
        let Some(url) = inspected.https_url.as_deref() else {
            finish_task_error(&mgr, &task_id, "缺少 HTTPS 下载地址".to_string());
            return;
        };
        for (idx, _id, rel_path, expected_sha1) in work_items {
            if is_cancelled(&mgr, &task_id) {
                return;
            }
            download_single_file(
                &mgr,
                &task_id,
                idx,
                url,
                &dest_dir,
                &rel_path,
                expected_sha1.as_deref(),
                conflict,
                &roots,
                &stream_client,
                &cancel_notify,
            )
            .await;
        }
    } else {
        let code = inspected.qq_code.as_deref().unwrap_or("");
        let mut device_id = inspected.qq_device_id.clone().unwrap_or_default();
        if device_id.is_empty() {
            match fetch_qq_device_id(&rpc_client, code).await {
                Ok(id) => device_id = id,
                Err(e) => {
                    finish_task_error(&mgr, &task_id, e);
                    return;
                }
            }
        }

        for chunk in work_items.chunks(QFILE_BATCH_SIZE) {
            if is_cancelled(&mgr, &task_id) {
                return;
            }
            let batch_ids: Vec<String> = chunk.iter().map(|(_, id, _, _)| id.clone()).collect();
            let urls = match resolve_qq_batch_urls(
                &mgr,
                &task_id,
                &rpc_client,
                code,
                &device_id,
                &batch_ids,
                &cancel_notify,
            )
            .await
            {
                Ok(map) => map,
                Err(BatchError::Cancelled) => return,
                Err(BatchError::Fatal(msg)) => {
                    finish_task_error(&mgr, &task_id, msg);
                    return;
                }
            };

            for (idx, file_id, rel_path, expected_sha1) in chunk {
                if is_cancelled(&mgr, &task_id) {
                    return;
                }
                let Some(url) = urls.get(file_id) else {
                    mark_file_failed(&mgr, &task_id, *idx, "QQ 闪传未返回该文件的下载直链".to_string());
                    continue;
                };
                download_single_file(
                    &mgr,
                    &task_id,
                    *idx,
                    url,
                    &dest_dir,
                    rel_path,
                    expected_sha1.as_deref(),
                    conflict,
                    &roots,
                    &stream_client,
                    &cancel_notify,
                )
                .await;
            }
        }
    }

    finalize_task(&mgr, &task_id);
}

enum BatchError {
    Cancelled,
    Fatal(String),
}

async fn resolve_qq_batch_urls(
    mgr: &Arc<DownloadManager>,
    task_id: &str,
    client: &reqwest::Client,
    code: &str,
    device_id: &str,
    file_ids: &[String],
    cancel_notify: &Arc<Notify>,
) -> Result<HashMap<String, String>, BatchError> {
    let mut ticket = String::new();
    let mut randstr = String::new();
    let mut attempts = 0u32;

    loop {
        if is_cancelled(mgr, task_id) {
            return Err(BatchError::Cancelled);
        }
        let download_info: Vec<Value> = file_ids
            .iter()
            .map(|id| {
                json!({
                    "batch_id": id,
                    "scene": { "business_type": 4, "app_type": 22, "scene_type": 5 },
                    "index_node": { "file_uuid": id },
                    "url_type": 2,
                    "download_scene": 0,
                })
            })
            .collect();
        let body = json!({
            "req_head": { "agent": 8 },
            "download_info": download_info,
            "scene_type": 103,
        });

        let extra_headers = [
            ("x-fsq-captcha-ticket", ticket.as_str()),
            ("x-fsq-captcha-randstr", randstr.as_str()),
        ];
        let resp = qq_rpc_post(
            client,
            "trpc.qqntv2.richmedia.InnerProxy/BatchDownload",
            "0x9248_4",
            code,
            device_id,
            &body,
            &extra_headers,
        )
        .await
        .map_err(BatchError::Fatal)?;

        let err_code = extract_qq_error_code(&resp);
        if err_code == Some(QFILE_CAPTCHA_ERR_CODE) {
            attempts += 1;
            if attempts > CAPTCHA_MAX_ATTEMPTS {
                return Err(BatchError::Fatal(
                    "滑块验证多次未通过（若后台与机台不在同一公网出口可能触发 IP 校验），请稍后重试或改用 HTTPS 直链".to_string(),
                ));
            }
            let message = if attempts == 1 {
                "QQ 闪传触发人机验证，请在商户后台完成滑块验证后继续下载".to_string()
            } else {
                "上次滑块验证未通过（如后台与机台不在同一公网出口可能触发 IP 校验），请重试验证或改用 HTTPS 直链".to_string()
            };
            let rx = match enter_captcha_wait(mgr, task_id, attempts, message) {
                Some(r) => r,
                None => return Err(BatchError::Cancelled),
            };
            let solution = tokio::select! {
                _ = cancel_notify.notified() => return Err(BatchError::Cancelled),
                _ = tokio::time::sleep(CAPTCHA_WAIT_TIMEOUT) => {
                    return Err(BatchError::Fatal("等待滑块验证超时，任务已中止".to_string()));
                }
                res = rx => match res {
                    Ok(sol) => sol,
                    Err(_) => return Err(BatchError::Cancelled),
                }
            };
            ticket = solution.ticket;
            randstr = solution.randstr;
            continue;
        }

        if let Some(code_num) = err_code.filter(|&c| c != 0) {
            return Err(BatchError::Fatal(qq_error_message(code_num, &resp)));
        }

        let mut map = HashMap::new();
        if let Some(list) = resp
            .pointer("/data/download_rsp")
            .and_then(Value::as_array)
        {
            for (idx, item) in list.iter().enumerate() {
                let url = item.get("url").and_then(Value::as_str).unwrap_or("");
                if url.is_empty() {
                    continue;
                }
                let id = item
                    .get("batch_id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| file_ids.get(idx).cloned());
                if let Some(key) = id {
                    map.insert(key, url.to_string());
                }
            }
        }
        if map.is_empty() {
            return Err(BatchError::Fatal("QQ 闪传未返回有效下载地址".to_string()));
        }
        return Ok(map);
    }
}

#[allow(clippy::too_many_arguments)]
async fn download_single_file(
    mgr: &Arc<DownloadManager>,
    task_id: &str,
    idx: usize,
    url: &str,
    dest_dir: &Path,
    rel_path: &str,
    expected_sha1: Option<&str>,
    conflict: DownloadConflict,
    roots: &EffectiveRoots,
    client: &reqwest::Client,
    cancel_notify: &Arc<Notify>,
) {
    let target = match resolve_file_target(dest_dir, rel_path, roots) {
        Ok(p) => p,
        Err(e) => {
            mark_file_failed(mgr, task_id, idx, e);
            return;
        }
    };
    let Some(parent) = target.parent() else {
        mark_file_failed(mgr, task_id, idx, "目标文件缺少父目录".to_string());
        return;
    };
    if !parent.exists() {
        if let Err(e) = fs::create_dir_all(parent) {
            mark_file_failed(mgr, task_id, idx, format!("创建子目录失败: {e}"));
            return;
        }
    }
    // Re-validate after creating intermediate directories to prevent symlink escape.
    if let Err(e) = validate_target_path(&target.to_string_lossy(), roots, false) {
        mark_file_failed(mgr, task_id, idx, e);
        return;
    }

    if let Ok(mut guard) = mgr.inner.lock() {
        if let Some(cur) = guard.current.as_mut().filter(|t| t.task_id == task_id) {
            cur.current_file = Some(rel_path.to_string());
            if let Some(f) = cur.files.get_mut(idx) {
                f.status = FileTaskStatus::Downloading;
                f.downloaded_bytes = 0;
            }
        }
    }

    let tmp_name = format!(
        ".prism-dl-tmp-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    let tmp_path = parent.join(tmp_name);

    let result = stream_url_to_file(
        mgr,
        task_id,
        idx,
        url,
        &tmp_path,
        expected_sha1,
        client,
        cancel_notify,
    )
    .await;

    match result {
        Ok(()) => match replace_downloaded_file(&tmp_path, &target, conflict == DownloadConflict::Overwrite) {
            Ok(ReplaceOutcome::Written) => {
                info!("已下载文件到 {}", target.display());
                if let Ok(mut guard) = mgr.inner.lock() {
                    if let Some(cur) = guard.current.as_mut().filter(|t| t.task_id == task_id) {
                        if let Some(f) = cur.files.get_mut(idx) {
                            f.status = FileTaskStatus::Completed;
                            if f.size == 0 || f.size_unknown {
                                f.size = f.downloaded_bytes;
                                f.size_unknown = false;
                            }
                        }
                    }
                }
            }
            Ok(ReplaceOutcome::Skipped) => {
                let _ = fs::remove_file(&tmp_path);
                if let Ok(mut guard) = mgr.inner.lock() {
                    if let Some(cur) = guard.current.as_mut().filter(|t| t.task_id == task_id) {
                        if let Some(f) = cur.files.get_mut(idx) {
                            f.status = FileTaskStatus::Skipped;
                        }
                    }
                }
            }
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                mark_file_failed(mgr, task_id, idx, e);
            }
        },
        Err(StreamError::Cancelled) => {
            let _ = fs::remove_file(&tmp_path);
        }
        Err(StreamError::Failed(msg)) => {
            let _ = fs::remove_file(&tmp_path);
            warn!("下载文件 {rel_path} 失败: {msg}");
            mark_file_failed(mgr, task_id, idx, msg);
        }
    }
}

#[derive(Debug)]
enum StreamError {
    Cancelled,
    Failed(String),
}

#[allow(clippy::too_many_arguments)]
async fn stream_url_to_file(
    mgr: &Arc<DownloadManager>,
    task_id: &str,
    idx: usize,
    url: &str,
    tmp_path: &Path,
    expected_sha1: Option<&str>,
    client: &reqwest::Client,
    cancel_notify: &Arc<Notify>,
) -> Result<(), StreamError> {
    let mut resp = tokio::select! {
        _ = cancel_notify.notified() => return Err(StreamError::Cancelled),
        res = tokio::time::timeout(CHUNK_READ_TIMEOUT, client.get(url).header(USER_AGENT, BROWSER_UA).send()) => {
            match res {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => return Err(StreamError::Failed(format!("请求下载失败: {e}"))),
                Err(_) => return Err(StreamError::Failed("连接下载服务器超时".to_string())),
            }
        }
    };

    if !resp.status().is_success() {
        return Err(StreamError::Failed(format!(
            "下载服务器返回 HTTP {}",
            resp.status().as_u16()
        )));
    }

    if let Some(cl) = resp.content_length() {
        if let Ok(mut guard) = mgr.inner.lock() {
            if let Some(cur) = guard.current.as_mut().filter(|t| t.task_id == task_id) {
                if let Some(f) = cur.files.get_mut(idx) {
                    if f.size == 0 || f.size_unknown {
                        f.size = cl;
                        f.size_unknown = false;
                    }
                }
            }
        }
    }

    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(tmp_path)
        .map_err(|e| StreamError::Failed(format!("创建临时文件失败: {e}")))?;

    let mut hasher = expected_sha1
        .filter(|h| h.len() == 40 && h.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(|_| Sha1::new());

    let validator = resp.headers().get(reqwest::header::ETAG)
        .filter(|v| v.to_str().is_ok_and(|s| s.starts_with('"') && s.ends_with('"'))).cloned();
    let mut expected_total = resp.content_length();
    let mut reconnects = 0;
    let mut downloaded = 0u64;
    let mut speed_window_start = Instant::now();
    let mut speed_window_bytes = 0u64;

    loop {
        if is_cancelled(mgr, task_id) {
            return Err(StreamError::Cancelled);
        }
        let next_chunk = tokio::select! {
            _ = cancel_notify.notified() => return Err(StreamError::Cancelled),
            res = tokio::time::timeout(CHUNK_READ_TIMEOUT, resp.chunk()) => {
                match res {
                    Ok(Ok(c)) => Ok(c),
                    Ok(Err(e)) => Err(format!("读取下载流失败: {e}")),
                    Err(_) => Err("下载数据流超时".to_string()),
                }
            }
        };
        let next_chunk = match next_chunk {
            Ok(chunk) => chunk,
            Err(error) => {
                if reconnects >= 3 { return Err(StreamError::Failed(error)); }
                reconnects += 1;
                let (response, append) = tokio::select! {
                    _ = cancel_notify.notified() => return Err(StreamError::Cancelled),
                    res = reconnect(client, url, downloaded, validator.as_ref(), hasher.is_some()) => res?,
                };
                if append {
                    let total = parse_content_range_total(response.headers().get(CONTENT_RANGE).and_then(|v| v.to_str().ok()));
                    if expected_total.zip(total).is_some_and(|(old, new)| old != new) {
                        return Err(StreamError::Failed("续传文件长度已变化".into()));
                    }
                    expected_total = total;
                } else { expected_total = response.content_length(); }
                resp = response;
                if !append {
                    file.set_len(0).and_then(|_| file.seek(SeekFrom::Start(0))).map_err(|e| StreamError::Failed(e.to_string()))?;
                    downloaded = 0;
                    hasher = expected_sha1.filter(|h| h.len() == 40 && h.bytes().all(|b| b.is_ascii_hexdigit())).map(|_| Sha1::new());
                }
                speed_window_start = Instant::now();
                speed_window_bytes = 0;
                continue;
            }
        };
        let Some(chunk) = next_chunk else { break };
        file.write_all(&chunk)
            .map_err(|e| StreamError::Failed(format!("写入磁盘失败: {e}")))?;
        if let Some(h) = hasher.as_mut() {
            h.update(&chunk);
        }
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        speed_window_bytes = speed_window_bytes.saturating_add(chunk.len() as u64);

        let elapsed = speed_window_start.elapsed();
        let updated_speed = if elapsed >= Duration::from_millis(400) {
            let bps = ((speed_window_bytes as f64) / elapsed.as_secs_f64()) as u64;
            speed_window_start = Instant::now();
            speed_window_bytes = 0;
            Some(bps)
        } else {
            None
        };

        if let Ok(mut guard) = mgr.inner.lock() {
            if let Some(cur) = guard.current.as_mut().filter(|t| t.task_id == task_id) {
                if let Some(f) = cur.files.get_mut(idx) {
                    f.downloaded_bytes = downloaded;
                }
                if let Some(bps) = updated_speed {
                    cur.bytes_per_sec = bps;
                }
            }
        }
    }

    if expected_total.is_some_and(|total| total != downloaded) {
        return Err(StreamError::Failed("下载文件长度与服务器声明不一致".into()));
    }
    file.sync_all()
        .map_err(|e| StreamError::Failed(format!("刷新文件到磁盘失败: {e}")))?;
    drop(file);

    if let (Some(h), Some(expected)) = (hasher, expected_sha1) {
        let actual = hex::encode(h.finalize());
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(StreamError::Failed("文件 SHA-1 校验不一致，已丢弃损坏文件".to_string()));
        }
    }

    Ok(())
}

/// Only append with a strong ETag or an end-to-end checksum. Otherwise restart safely.
async fn reconnect(client: &reqwest::Client, url: &str, offset: u64,
    validator: Option<&reqwest::header::HeaderValue>, checksummed: bool,
) -> Result<(reqwest::Response, bool), StreamError> {
    let can_resume = offset > 0 && (validator.is_some() || checksummed);
    let mut request = client.get(url).header(USER_AGENT, BROWSER_UA);
    if can_resume {
        request = request.header(RANGE, format!("bytes={offset}-"));
        if let Some(value) = validator { request = request.header(reqwest::header::IF_RANGE, value); }
    }
    let response = tokio::time::timeout(CHUNK_READ_TIMEOUT, request.send()).await
        .map_err(|_| StreamError::Failed("重连超时".into()))?
        .map_err(|e| StreamError::Failed(format!("重连失败: {e}")))?;
    if response.status() == reqwest::StatusCode::PARTIAL_CONTENT && can_resume {
        let raw = response.headers().get(CONTENT_RANGE).and_then(|v| v.to_str().ok()).unwrap_or("");
        let start = raw.strip_prefix("bytes ").and_then(|v| v.split('-').next()).and_then(|v| v.parse::<u64>().ok());
        let total = parse_content_range_total(Some(raw));
        let end = raw.split_once('/').and_then(|(range, _)| range.rsplit('-').next()).and_then(|v| v.parse::<u64>().ok());
        if start != Some(offset) || total.is_none() || end.and_then(|end| end.checked_add(1)) != total || validator.zip(response.headers().get(reqwest::header::ETAG)).is_some_and(|(a,b)| a != b) {
            return Err(StreamError::Failed("断点续传响应与原文件不一致".into()));
        }
        Ok((response, true))
    } else if response.status() == reqwest::StatusCode::OK { Ok((response, false)) }
    else { Err(StreamError::Failed(format!("重连下载服务器返回 HTTP {}", response.status()))) }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReplaceOutcome {
    Written,
    Skipped,
}

fn replace_downloaded_file(
    tmp_path: &Path,
    target: &Path,
    overwrite: bool,
) -> Result<ReplaceOutcome, String> {
    if fs::symlink_metadata(target).is_err() {
        fs::rename(tmp_path, target).map_err(|e| format!("保存目标文件失败: {e}"))?;
        return Ok(ReplaceOutcome::Written);
    }
    if target.is_dir() {
        return Err("目标路径存在同名目录".to_string());
    }
    if !overwrite {
        return Ok(ReplaceOutcome::Skipped);
    }

    let bak_name = format!(
        ".prism-dl-bak-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    let bak_path = target
        .parent()
        .ok_or_else(|| "目标路径缺少父目录".to_string())?
        .join(bak_name);

    fs::rename(target, &bak_path).map_err(|e| format!("替换已存在文件失败（文件可能正在被占用）: {e}"))?;
    if let Err(e) = fs::rename(tmp_path, target) {
        let _ = fs::rename(&bak_path, target);
        return Err(format!("写入目标文件失败: {e}"));
    }
    let _ = fs::remove_file(&bak_path);
    Ok(ReplaceOutcome::Written)
}

fn enter_captcha_wait(
    mgr: &Arc<DownloadManager>,
    task_id: &str,
    attempts: u32,
    message: String,
) -> Option<oneshot::Receiver<CaptchaSolution>> {
    let (rx, event_payload) = {
        let mut guard = mgr.inner.lock().ok()?;
        let cur = guard.current.as_mut().filter(|t| t.task_id == task_id)?;
        if cur.cancelled {
            return None;
        }
        let (tx, rx) = oneshot::channel();
        cur.status = TaskStatus::CaptchaRequired;
        cur.bytes_per_sec = 0;
        let payload = if attempts == 1 {
            Some(cur.event_payload("captcha_required", Some(&message)))
        } else {
            None
        };
        cur.captcha = Some(CaptchaState {
            app_id: QFILE_CAPTCHA_APP_ID.to_string(),
            attempts,
            message,
        });
        cur.captcha_tx = Some(tx);
        (rx, payload)
    };
    if let Some(payload) = event_payload {
        emit_download_event(payload);
    }
    Some(rx)
}

fn is_cancelled(mgr: &Arc<DownloadManager>, task_id: &str) -> bool {
    mgr.inner
        .lock()
        .ok()
        .and_then(|g| g.current.as_ref().map(|t| t.task_id != task_id || t.cancelled))
        .unwrap_or(true)
}

fn mark_file_failed(mgr: &Arc<DownloadManager>, task_id: &str, idx: usize, err: String) {
    if let Ok(mut guard) = mgr.inner.lock() {
        if let Some(cur) = guard.current.as_mut().filter(|t| t.task_id == task_id) {
            if let Some(f) = cur.files.get_mut(idx) {
                f.status = FileTaskStatus::Failed;
                f.error = Some(err);
            }
        }
    }
}

fn finish_task_error(mgr: &Arc<DownloadManager>, task_id: &str, err: String) {
    let payload = {
        let Ok(mut guard) = mgr.inner.lock() else {
            return;
        };
        let Some(cur) = guard.current.as_mut().filter(|t| t.task_id == task_id) else {
            return;
        };
        if cur.cancelled {
            None
        } else {
            cur.status = TaskStatus::Failed;
            cur.error = Some(err.clone());
            cur.captcha = None;
            cur.captcha_tx.take();
            cur.bytes_per_sec = 0;
            Some(cur.event_payload("failed", Some(&err)))
        }
    };
    if let Some(p) = payload {
        emit_download_event(p);
    }
}

fn finalize_task(mgr: &Arc<DownloadManager>, task_id: &str) {
    let payload = {
        let Ok(mut guard) = mgr.inner.lock() else {
            return;
        };
        let Some(cur) = guard.current.as_mut().filter(|t| t.task_id == task_id) else {
            return;
        };
        let out = if cur.cancelled {
            cur.status = TaskStatus::Cancelled;
            None
        } else {
            let failed = cur
                .files
                .iter()
                .filter(|f| f.status == FileTaskStatus::Failed)
                .count();
            if failed > 0 {
                cur.status = TaskStatus::Failed;
                let msg = cur
                    .files
                    .iter()
                    .find_map(|f| f.error.clone())
                    .unwrap_or_else(|| format!("有 {failed} 个文件下载失败"));
                cur.error = Some(msg.clone());
                Some(cur.event_payload("failed", Some(&msg)))
            } else {
                cur.status = TaskStatus::Completed;
                Some(cur.event_payload("completed", None))
            }
        };
        cur.current_file = None;
        cur.captcha = None;
        cur.captcha_tx.take();
        cur.bytes_per_sec = 0;
        out
    };
    if let Some(p) = payload {
        emit_download_event(p);
    }
}

async fn fetch_source_metadata(parsed: &ParsedSource) -> Result<InspectedSource, String> {
    let client = build_https_client(Some(RPC_TIMEOUT))?;
    match parsed {
        ParsedSource::QqFlash { code, .. } => inspect_qq_flash(&client, code).await,
        ParsedSource::Https { url } => inspect_https(&client, url).await,
    }
}

async fn inspect_qq_flash(client: &reqwest::Client, code: &str) -> Result<InspectedSource, String> {
    let device_id = fetch_qq_device_id(client, code).await?;

    let id_resp = qq_rpc_post(
        client,
        "trpc.file.flashtransfer.FlashTransferService/GetFilesetIDByCode",
        "0x93eb_2",
        code,
        &device_id,
        &json!({ "code": code, "scene_type": 103 }),
        &[],
    )
    .await?;
    if let Some(c) = extract_qq_error_code(&id_resp).filter(|&c| c != 0) {
        return Err(qq_error_message(c, &id_resp));
    }
    let fileset_id = id_resp
        .pointer("/data/fileset_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "无法解析 QQ 闪传文件集（链接可能无效或已过期）".to_string())?
        .to_string();

    let meta_resp = qq_rpc_post(
        client,
        "trpc.file.FileFlashTrans/GetFileset",
        "0x93d3_1",
        code,
        &device_id,
        &json!({ "fileset_id": fileset_id, "scene_type": 103 }),
        &[],
    )
    .await?;
    if let Some(c) = extract_qq_error_code(&meta_resp).filter(|&c| c != 0) {
        return Err(qq_error_message(c, &meta_resp));
    }
    let fileset = meta_resp
        .pointer("/data/fileset")
        .ok_or_else(|| "该 QQ 闪传任务不存在或已失效".to_string())?;
    let status_num = fileset
        .get("fileset_status")
        .and_then(Value::as_i64)
        .unwrap_or(1);
    if matches!(status_num, 5 | 6 | 7) {
        return Err("该 QQ 闪传任务已过期或被冻结".to_string());
    }
    let title = fileset
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("QQ 闪传文件")
        .to_string();
    let expired_at_ms = parse_u64_field(fileset.get("expired_time")).map(|s| s.saturating_mul(1000));

    let mut files = Vec::new();
    let mut seen_paths = HashSet::new();
    let mut truncated = false;
    let mut queue: VecDeque<(String, String, usize)> = VecDeque::new();
    queue.push_back((String::new(), String::new(), 0));

    'bfs: while let Some((parent_id, prefix, depth)) = queue.pop_front() {
        if depth > QFILE_MAX_DEPTH {
            truncated = true;
            continue;
        }
        let mut pagination: Option<String> = None;
        for _ in 0..QFILE_MAX_PAGES_PER_DIR {
            let req_body = json!({
                "fileset_id": fileset_id,
                "req_infos": [{
                    "parent_id": parent_id,
                    "req_depth": 1,
                    "count": 100,
                    "pagination_info": pagination,
                    "filter_condition": { "file_category": 0, "exclude_deleted": true },
                    "sort_conditions": [
                        { "sort_field": 4, "sort_order": 2 },
                        { "sort_field": 0, "sort_order": 1 }
                    ]
                }],
                "support_folder_status": true,
                "scene_type": 103,
            });
            let list_resp = qq_rpc_post(
                client,
                "trpc.file.FileFlashTrans/GetFileList",
                "0x93d4_1",
                code,
                &device_id,
                &req_body,
                &[],
            )
            .await?;
            if let Some(c) = extract_qq_error_code(&list_resp).filter(|&c| c != 0) {
                return Err(qq_error_message(c, &list_resp));
            }
            let Some(first_list) = list_resp
                .pointer("/data/file_lists/0")
                .and_then(Value::as_object)
            else {
                break;
            };
            let items = first_list
                .get("file_list")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for item in &items {
                let raw_name = item.get("name").and_then(Value::as_str).unwrap_or("");
                let Some(safe_name) = sanitize_segment(raw_name) else {
                    continue;
                };
                let is_dir = item.get("is_dir").and_then(Value::as_bool).unwrap_or(false);
                let rel = if prefix.is_empty() {
                    safe_name.clone()
                } else {
                    format!("{prefix}/{safe_name}")
                };
                if is_dir {
                    let dir_id = item
                        .get("srv_fileid")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .or_else(|| item.get("cli_fileid").and_then(Value::as_str))
                        .unwrap_or("");
                    if !dir_id.is_empty() {
                        queue.push_back((dir_id.to_string(), rel, depth + 1));
                    }
                    continue;
                }

                if files.len() >= QFILE_MAX_FILES {
                    truncated = true;
                    break 'bfs;
                }
                let Some(phys_id) = item
                    .pointer("/physical/id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let unique_rel = deduplicate_relative_path(&rel, &mut seen_paths);
                let size = parse_u64_field(item.get("file_size")).unwrap_or(0);
                let sha1 = item
                    .get("file_sha1")
                    .and_then(Value::as_str)
                    .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                    .map(str::to_string);
                let limit_status = item
                    .pointer("/physical/download_limit_status")
                    .and_then(Value::as_i64)
                    .unwrap_or(0);
                files.push(RemoteFileEntry {
                    id: phys_id.to_string(),
                    name: safe_name,
                    relative_path: unique_rel,
                    size,
                    size_unknown: false,
                    sha1,
                    restricted: limit_status != 0,
                });
            }

            let is_end = first_list
                .get("is_end")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let next_page = first_list
                .get("pagination_info")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if is_end || items.is_empty() || next_page.is_none() || next_page == pagination {
                break;
            }
            pagination = next_page;
        }
    }

    if files.is_empty() {
        return Err("该 QQ 闪传链接内没有可下载的文件".to_string());
    }

    Ok(InspectedSource {
        kind: "qq_flash",
        title,
        expired_at_ms,
        truncated,
        files,
        qq_code: Some(code.to_string()),
        qq_device_id: Some(device_id),
        https_url: None,
        cached_at: Instant::now(),
    })
}

async fn inspect_https(client: &reqwest::Client, raw_url: &str) -> Result<InspectedSource, String> {
    let head = client
        .head(raw_url)
        .header(USER_AGENT, BROWSER_UA)
        .send()
        .await;

    let resp = match head {
        Ok(r) if r.status().is_success() => r,
        _ => {
            let r = client
                .get(raw_url)
                .header(USER_AGENT, BROWSER_UA)
                .header(RANGE, "bytes=0-0")
                .send()
                .await
                .map_err(|e| format!("无法访问该 HTTPS 链接: {e}"))?;
            if !r.status().is_success() {
                return Err(format!("远程服务器返回 HTTP {}", r.status().as_u16()));
            }
            r
        }
    };

    let final_url = resp.url().clone();
    let cd_name = resp
        .headers()
        .get(CONTENT_DISPOSITION)
        .and_then(|v| v.to_str().ok())
        .and_then(filename_from_content_disposition);
    let url_name = filename_from_url(&final_url);
    let raw_name = cd_name
        .or(url_name)
        .unwrap_or_else(|| "download.bin".to_string());
    let name = sanitize_segment(&raw_name).unwrap_or_else(|| "download.bin".to_string());

    let size_opt = parse_content_range_total(resp.headers().get(CONTENT_RANGE).and_then(|v| v.to_str().ok()))
        .or_else(|| {
            resp.headers()
                .get(CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
                .filter(|_| resp.status().as_u16() != 206)
        });

    Ok(InspectedSource {
        kind: "https",
        title: name.clone(),
        expired_at_ms: None,
        truncated: false,
        files: vec![RemoteFileEntry {
            id: "https-0".to_string(),
            name: name.clone(),
            relative_path: name,
            size: size_opt.unwrap_or(0),
            size_unknown: size_opt.is_none(),
            sha1: None,
            restricted: false,
        }],
        qq_code: None,
        qq_device_id: None,
        https_url: Some(raw_url.to_string()),
        cached_at: Instant::now(),
    })
}

async fn fetch_qq_device_id(client: &reqwest::Client, code: &str) -> Result<String, String> {
    let url = format!("https://qfile.qq.com/q/{code}");
    let resp = client
        .get(&url)
        .header(USER_AGENT, BROWSER_UA)
        .send()
        .await
        .map_err(|e| format!("访问 QQ 闪传页面失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("QQ 闪传页面返回 HTTP {}", resp.status().as_u16()));
    }
    for val in resp.headers().get_all(SET_COOKIE) {
        if let Ok(s) = val.to_str() {
            if let Some(id) = extract_cookie_value(s, "deviceId") {
                return Ok(id);
            }
        }
    }
    // Fallback: ask QQ's device-id RPC if the SSR page omitted the Set-Cookie header.
    let generated = qq_rpc_post(
        client,
        "trpc.qqntv2.richmedia.DeviceManage/GenerateDevID",
        "0x943b_1201",
        code,
        "",
        &json!({ "scene_type": 103 }),
        &[],
    )
    .await?;
    if let Some(id) = generated
        .pointer("/data/device_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return Ok(id.to_string());
    }
    Err("未能获取 QQ 闪传匿名设备凭证".to_string())
}

async fn qq_rpc_post(
    client: &reqwest::Client,
    method: &str,
    oidb: &str,
    code: &str,
    device_id: &str,
    body: &Value,
    extra_headers: &[(&str, &str)],
) -> Result<Value, String> {
    let body_json = serde_json::to_string(body).map_err(|e| format!("序列化请求失败: {e}"))?;
    let nonce = next_nonce().to_string();
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
        .to_string();
    let sig_input = format!("{body_json}{nonce}{ts}");
    let sig = hmac_sha1_hex(QFILE_HMAC_KEY, sig_input.as_bytes());
    let (cmd, svc) = oidb
        .split_once('_')
        .ok_or_else(|| "内部 OIDB 参数错误".to_string())?;
    let oidb_header = format!(r#"{{"uint32_command":"{cmd}", "uint32_service_type":"{svc}"}}"#);
    let cookie = if device_id.is_empty() {
        "uin=9000002;p_uin=9000002".to_string()
    } else {
        format!("uin=9000002;p_uin=9000002;deviceId={device_id}")
    };

    let mut req = client
        .post(format!("{QFILE_RPC_BASE}{method}"))
        .header(CONTENT_TYPE, "application/json")
        .header("x-oidb", oidb_header)
        .header(COOKIE, cookie)
        .header("x-device-id", device_id)
        .header(USER_AGENT, BROWSER_UA)
        .header("x-qq-ar-nonce", nonce)
        .header("x-qq-ar-timestamp", ts)
        .header("x-qq-ar-signature", sig)
        .header(REFERER, format!("https://qfile.qq.com/q/{code}"))
        .header(ORIGIN, "https://qfile.qq.com")
        .body(body_json);

    for (k, v) in extra_headers {
        req = req.header(*k, *v);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("请求 QQ 闪传接口失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("QQ 闪传接口返回 HTTP {}", resp.status().as_u16()));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("读取 QQ 闪传响应失败: {e}"))?;
    serde_json::from_slice::<Value>(&bytes).map_err(|e| format!("解析 QQ 闪传响应失败: {e}"))
}

fn build_https_client(timeout: Option<Duration>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(20));
    if let Some(t) = timeout {
        builder = builder.timeout(t);
    }
    builder
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))
}

fn validate_dest_dir(raw_dest: &str, roots: &EffectiveRoots) -> Result<PathBuf, String> {
    let target = validate_target_path(raw_dest, roots, true)?;
    if target.exists() && !target.is_dir() {
        return Err("目标路径不是目录".to_string());
    }
    Ok(target)
}

fn resolve_file_target(
    dest_dir: &Path,
    rel_path: &str,
    roots: &EffectiveRoots,
) -> Result<PathBuf, String> {
    let mut joined = dest_dir.to_path_buf();
    for seg in rel_path.split('/') {
        let Some(clean) = sanitize_segment(seg) else {
            return Err("远端文件名包含非法路径片段".to_string());
        };
        joined.push(clean);
    }
    validate_target_path(&joined.to_string_lossy(), roots, true)
}

fn source_cache_key(parsed: &ParsedSource) -> String {
    match parsed {
        ParsedSource::QqFlash { code, .. } => format!("qq:{code}"),
        ParsedSource::Https { url } => format!("https:{url}"),
    }
}

pub fn parse_source(raw: &str) -> Result<ParsedSource, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入 QQ 闪传链接或 HTTPS 直链".to_string());
    }

    // Search for a QQ Flash Transfer URL anywhere inside pasted share text.
    let lower = trimmed.to_ascii_lowercase();
    for needle in ["https://qfile.qq.com/q/", "http://qfile.qq.com/q/"] {
        if let Some(pos) = lower.find(needle) {
            let after = &trimmed[pos + needle.len()..];
            let code: String = after
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .collect();
            if code.len() >= 4 && code.len() <= 64 {
                return Ok(ParsedSource::QqFlash {
                    share_url: format!("https://qfile.qq.com/q/{code}"),
                    code,
                });
            }
            return Err("QQ 闪传链接格式无效".to_string());
        }
    }

    // Otherwise expect a direct HTTPS URL.
    let url = Url::parse(trimmed).map_err(|_| "仅支持 QQ 闪传链接或有效 HTTPS 直链".to_string())?;
    if url.scheme() != "https" || url.host_str().is_none() {
        return Err("仅支持 QQ 闪传链接或 HTTPS 直链".to_string());
    }
    Ok(ParsedSource::Https {
        url: url.to_string(),
    })
}

pub fn sanitize_segment(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return None;
    }
    let mut out = String::with_capacity(trimmed.len());
    for ch in trimmed.chars() {
        if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let cleaned = out.trim_end_matches(['.', ' ']).to_string();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return None;
    }
    let stem = cleaned.split('.').next().unwrap_or("");
    let upper = stem.to_ascii_uppercase();
    let is_reserved = matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if is_reserved {
        Some(format!("_{cleaned}"))
    } else {
        Some(cleaned)
    }
}

fn deduplicate_relative_path(rel: &str, seen: &mut HashSet<String>) -> String {
    let key = rel.to_ascii_lowercase();
    if seen.insert(key) {
        return rel.to_string();
    }
    let (dir, file) = match rel.rsplit_once('/') {
        Some((d, f)) => (Some(d), f),
        None => (None, rel),
    };
    let (stem, ext) = match file.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, Some(e)),
        _ => (file, None),
    };
    for n in 2..=9999 {
        let candidate_file = match ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        let candidate = match dir {
            Some(d) => format!("{d}/{candidate_file}"),
            None => candidate_file,
        };
        if seen.insert(candidate.to_ascii_lowercase()) {
            return candidate;
        }
    }
    rel.to_string()
}

pub fn hmac_sha1_hex(key: &[u8], data: &[u8]) -> String {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let digest = Sha1::digest(key);
        key_block[..digest.len()].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha1::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha1::new();
    outer.update(opad);
    outer.update(inner_hash);
    hex::encode(outer.finalize())
}

fn extract_cookie_value(header: &str, name: &str) -> Option<String> {
    let prefix = format!("{name}=");
    for part in header.split(';') {
        let p = part.trim();
        if let Some(val) = p.strip_prefix(&prefix) {
            let clean = val.trim();
            if !clean.is_empty() {
                return Some(clean.to_string());
            }
        }
    }
    None
}

fn extract_qq_error_code(resp: &Value) -> Option<i64> {
    let err_code = resp.pointer("/error/code").and_then(parse_i64_value);
    if let Some(c) = err_code.filter(|&c| c != 0) {
        return Some(c);
    }
    resp.get("retcode").and_then(parse_i64_value)
}

fn parse_i64_value(v: &Value) -> Option<i64> {
    v.as_i64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
}

fn parse_u64_field(v: Option<&Value>) -> Option<u64> {
    let v = v?;
    v.as_u64()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
}

fn qq_error_message(code: i64, resp: &Value) -> String {
    match code {
        130003 => "当前访问人数过多，请稍后重试".to_string(),
        170018101 | 170018105 => "下载失败，当前下载人数过多，请稍后重试".to_string(),
        170018102 | 170018103 | 170018104 => "下载失败，该文件下载次数已达上限".to_string(),
        170018100 => "QQ 闪传下载失败，请稍后重试".to_string(),
        _ => {
            let raw = resp
                .pointer("/error/message")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .or_else(|| resp.get("message").and_then(Value::as_str).filter(|s| !s.is_empty()));
            match raw {
                Some(m) => format!("QQ 闪传接口错误 ({code}): {m}"),
                None => format!("QQ 闪传接口返回错误码 {code}"),
            }
        }
    }
}

pub fn filename_from_content_disposition(header: &str) -> Option<String> {
    // Prefer RFC 5987 `filename*=UTF-8''...`
    for part in header.split(';') {
        let p = part.trim();
        let lower = p.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("filename*=") {
            let raw_val = &p[p.len() - rest.len()..];
            let unquoted = raw_val.trim().trim_matches('"');
            if let Some((_, encoded)) = unquoted.rsplit_once("''") {
                if let Some(decoded) = percent_decode_utf8(encoded) {
                    if !decoded.trim().is_empty() {
                        return Some(decoded);
                    }
                }
            }
        }
    }
    for part in header.split(';') {
        let p = part.trim();
        let lower = p.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("filename=") {
            let raw_val = &p[p.len() - rest.len()..];
            let unquoted = raw_val.trim().trim_matches('"');
            if !unquoted.is_empty() {
                return Some(percent_decode_utf8(unquoted).unwrap_or_else(|| unquoted.to_string()));
            }
        }
    }
    None
}

fn filename_from_url(url: &Url) -> Option<String> {
    let seg = url
        .path_segments()?
        .rev()
        .find(|s| !s.is_empty())?;
    let decoded = percent_decode_utf8(seg).unwrap_or_else(|| seg.to_string());
    if decoded.trim().is_empty() {
        None
    } else {
        Some(decoded)
    }
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = hex_nibble(bytes[i + 1]);
            let lo = hex_nibble(bytes[i + 2]);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_content_range_total(header: Option<&str>) -> Option<u64> {
    let (_, total) = header?.rsplit_once('/')?;
    total.trim().parse::<u64>().ok()
}

fn next_nonce() -> u64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as u64;
    let seq = NONCE_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut x = nanos ^ seq.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    (x % 10_000) + 1
}

fn next_task_id() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let seq = NONCE_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("dl_{ms}_{seq}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn resumes_stream_after_disconnect_and_checks_full_file() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = [0; 2048];
            socket.read(&mut request).unwrap();
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 12\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nhello ").unwrap();
            drop(socket);
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let n = socket.read(&mut request).unwrap();
            let request = String::from_utf8_lossy(&request[..n]).to_ascii_lowercase();
            assert!(request.contains("range: bytes=6-"));
            assert!(request.contains("if-range: \"v1\""));
            socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Length: 6\r\nContent-Range: bytes 6-11/12\r\nETag: \"v1\"\r\nConnection: close\r\n\r\nworld!").unwrap();
        });
        let mgr = Arc::new(DownloadManager::new());
        let notify = Arc::new(Notify::new());
        mgr.inner.lock().unwrap().current = Some(TaskRecord {
            task_id: "resume-test".into(), kind: "https", title: "test".into(), dest_dir: "".into(),
            conflict: DownloadConflict::Skip, status: TaskStatus::Downloading, bytes_per_sec: 0,
            current_file: None, captcha: None, error: None, files: vec![], cancelled: false,
            cancel_notify: notify.clone(), captcha_tx: None,
        });
        let path = std::env::temp_dir().join(format!("prism-resume-{}", std::process::id()));
        let hash = hex::encode(Sha1::digest(b"hello world!"));
        stream_url_to_file(&mgr, "resume-test", 0, &url, &path, Some(&hash), &reqwest::Client::new(), &notify).await.unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"hello world!");
        fs::remove_file(path).unwrap();
        server.join().unwrap();
    }

    #[tokio::test]
    async fn unverified_download_reconnects_without_range_and_bad_offsets_are_rejected() {
        use std::{io::{Read, Write}, net::TcpListener};
        for bad_range in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                let mut request = [0; 2048];
                let n = socket.read(&mut request).unwrap();
                if !bad_range { assert!(!String::from_utf8_lossy(&request[..n]).to_ascii_lowercase().contains("range:")); }
                let response = if bad_range { "HTTP/1.1 206 Partial Content\r\nContent-Length: 1\r\nContent-Range: bytes 5-5/6\r\nConnection: close\r\n\r\nx" }
                    else { "HTTP/1.1 200 OK\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx" };
                socket.write_all(response.as_bytes()).unwrap();
            });
            let result = reconnect(&reqwest::Client::new(), &url, 3, None, bad_range).await;
            if bad_range { assert!(result.is_err()); } else { assert!(!result.unwrap().1); }
            server.join().unwrap();
        }
    }

    #[test]
    fn parses_qq_flash_and_https_sources() {
        let share = "月通过QQ闪传分享了【hinata等2项文件】\n链接：https://qfile.qq.com/q/zKMdqMrRFm";
        assert_eq!(
            parse_source(share).unwrap(),
            ParsedSource::QqFlash {
                code: "zKMdqMrRFm".into(),
                share_url: "https://qfile.qq.com/q/zKMdqMrRFm".into(),
            }
        );

        assert_eq!(
            parse_source("https://example.com/releases/game.zip?sig=1").unwrap(),
            ParsedSource::Https {
                url: "https://example.com/releases/game.zip?sig=1".into(),
            }
        );

        assert!(parse_source("http://example.com/game.zip").is_err());
        assert!(parse_source("file:///C:/Windows/win.ini").is_err());
        assert!(parse_source("not a link").is_err());
    }

    #[test]
    fn hmac_sha1_matches_rfc2202_vector() {
        // RFC 2202 Test Case 2: key = "Jefe", data = "what do ya want for nothing?"
        assert_eq!(
            hmac_sha1_hex(b"Jefe", b"what do ya want for nothing?"),
            "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79"
        );
    }

    #[test]
    fn sanitizes_filenames_and_blocks_traversal() {
        assert_eq!(sanitize_segment(".."), None);
        assert_eq!(sanitize_segment("."), None);
        assert_eq!(sanitize_segment("   "), None);
        assert_eq!(sanitize_segment("a<b>c:d.txt"), Some("a_b_c_d.txt".into()));
        assert_eq!(sanitize_segment("CON.txt"), Some("_CON.txt".into()));
        assert_eq!(sanitize_segment("trail... "), Some("trail".into()));
    }

    #[test]
    fn parses_content_disposition_headers() {
        assert_eq!(
            filename_from_content_disposition(
                "attachment; filename=\"fallback.bin\"; filename*=UTF-8''%E6%B5%8B%E8%AF%95.zip"
            ),
            Some("测试.zip".into())
        );
        assert_eq!(
            filename_from_content_disposition("attachment; filename=\"update.7z\""),
            Some("update.7z".into())
        );
    }

    #[test]
    fn replace_downloaded_file_respects_overwrite_and_skip() {
        let dir = std::env::temp_dir().join(format!("prism-dl-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let target = dir.join("game.bin");
        let tmp1 = dir.join("tmp1");
        fs::write(&tmp1, b"v1").unwrap();
        assert_eq!(
            replace_downloaded_file(&tmp1, &target, false).unwrap(),
            ReplaceOutcome::Written
        );
        assert_eq!(fs::read(&target).unwrap(), b"v1");

        let tmp2 = dir.join("tmp2");
        fs::write(&tmp2, b"v2").unwrap();
        assert_eq!(
            replace_downloaded_file(&tmp2, &target, false).unwrap(),
            ReplaceOutcome::Skipped
        );
        assert_eq!(fs::read(&target).unwrap(), b"v1");
        let _ = fs::remove_file(&tmp2);

        let tmp3 = dir.join("tmp3");
        fs::write(&tmp3, b"v3").unwrap();
        assert_eq!(
            replace_downloaded_file(&tmp3, &target, true).unwrap(),
            ReplaceOutcome::Written
        );
        assert_eq!(fs::read(&target).unwrap(), b"v3");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn captcha_wait_resumes_when_solution_submitted() {
        let mgr = Arc::new(DownloadManager::new());
        let cancel_notify = Arc::new(Notify::new());
        {
            let mut guard = mgr.inner.lock().unwrap();
            guard.current = Some(TaskRecord {
                task_id: "dl_cap_1".into(),
                kind: "qq_flash",
                title: "test".into(),
                dest_dir: "D:\\Games".into(),
                conflict: DownloadConflict::Skip,
                status: TaskStatus::Downloading,
                bytes_per_sec: 0,
                current_file: None,
                captcha: None,
                error: None,
                files: vec![],
                cancelled: false,
                cancel_notify,
                captcha_tx: None,
            });
        }
        let rx = enter_captcha_wait(&mgr, "dl_cap_1", 1, "need captcha".into()).unwrap();
        {
            let guard = mgr.inner.lock().unwrap();
            let cur = guard.current.as_ref().unwrap();
            assert_eq!(cur.status, TaskStatus::CaptchaRequired);
            assert_eq!(cur.captcha.as_ref().unwrap().app_id, QFILE_CAPTCHA_APP_ID);
        }
        {
            let mut guard = mgr.inner.lock().unwrap();
            let cur = guard.current.as_mut().unwrap();
            let tx = cur.captcha_tx.take().unwrap();
            cur.status = TaskStatus::Downloading;
            cur.captcha = None;
            tx.send(CaptchaSolution {
                ticket: "t03_ticket".into(),
                randstr: "@rand".into(),
            })
            .unwrap();
        }
        let sol = rx.await.unwrap();
        assert_eq!(sol.ticket, "t03_ticket");
        assert_eq!(sol.randstr, "@rand");
    }

    #[test]
    fn builds_terminal_download_event_payloads() {
        let rec = TaskRecord {
            task_id: "dl_ev_1".into(),
            kind: "qq_flash",
            title: "hinata等2项文件".into(),
            dest_dir: "D:\\Games".into(),
            conflict: DownloadConflict::Skip,
            status: TaskStatus::Completed,
            bytes_per_sec: 0,
            current_file: None,
            captcha: None,
            error: None,
            files: vec![
                FileTaskState {
                    id: "1".into(),
                    name: "a.bin".into(),
                    relative_path: "a.bin".into(),
                    size: 100,
                    size_unknown: false,
                    downloaded_bytes: 100,
                    sha1: None,
                    status: FileTaskStatus::Completed,
                    error: None,
                },
                FileTaskState {
                    id: "2".into(),
                    name: "b.bin".into(),
                    relative_path: "b.bin".into(),
                    size: 50,
                    size_unknown: false,
                    downloaded_bytes: 0,
                    sha1: None,
                    status: FileTaskStatus::Skipped,
                    error: None,
                },
            ],
            cancelled: false,
            cancel_notify: Arc::new(Notify::new()),
            captcha_tx: None,
        };
        let done = rec.event_payload("completed", None);
        assert_eq!(done["status"], "completed");
        assert_eq!(done["completedFiles"], 1);
        assert_eq!(done["skippedFiles"], 1);
        assert_eq!(done["downloadedBytes"], 100);
        let failed = rec.event_payload("failed", Some("网络超时"));
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["error"], "网络超时");
    }
}
