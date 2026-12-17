#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod archive;
mod desktop;
mod downloader;
mod fsdecrypt;
mod host_ops;
mod http_download;
mod log;
mod protocol;
mod ws;
mod updater;
mod tasks;
mod maintenance;

use ::log::{error, info, warn};
use futures_util::{SinkExt, StreamExt};
use protocol::{
    HostAction, InboundFrame, LocalConfig, ReplayCache, RuntimeConfig, current_time_millis,
    is_expired, node_archive_event_frame, node_download_event_frame, node_game_restarted_frame,
    node_heartbeat_frame, node_hello_frame, parse_host_action, rpc_err_frame, rpc_ok_frame,
};
use reqwest_websocket::Message;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::time::{MissedTickBehavior, interval, sleep};
use ws::{ConnectError, init_websocket, resolve_endpoint};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(60);
const MAX_INBOUND_FRAME_BYTES: usize = 1024 * 1024;
const MAX_PENDING_EVENTS: usize = 16;

/// Bounded outbound event queue so terminal notifications (e.g. download finished,
/// game auto-restarted) are delivered immediately when online or flushed on reconnect.
struct NodeEventQueue {
    inner: Mutex<NodeEventQueueInner>,
}

struct NodeEventQueueInner {
    tx: Option<mpsc::Sender<String>>,
    pending: VecDeque<String>,
}

impl NodeEventQueue {
    fn new() -> Self {
        Self {
            inner: Mutex::new(NodeEventQueueInner {
                tx: None,
                pending: VecDeque::new(),
            }),
        }
    }

    fn emit(&self, frame: String) {
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        if let Some(tx) = &guard.tx {
            if tx.try_send(frame.clone()).is_ok() {
                return;
            }
        }
        if guard.pending.len() >= MAX_PENDING_EVENTS {
            guard.pending.pop_front();
        }
        guard.pending.push_back(frame);
    }

    fn attach(&self, tx: mpsc::Sender<String>) {
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        while let Some(frame) = guard.pending.pop_front() {
            if tx.try_send(frame.clone()).is_err() {
                guard.pending.push_front(frame);
                break;
            }
        }
        guard.tx = Some(tx);
    }

    fn detach(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.tx = None;
        }
    }
}

struct LauncherState {
    maintenance: maintenance::Maintenance,
    default_program: Option<String>,
    cache_path: PathBuf,
    games: desktop::Games,
    programs: HashMap<String, String>,
    local_allowed_roots: Vec<String>,
    remote_allowed_roots: Vec<String>,
    started: bool,
    replay: ReplayCache,
}

impl LauncherState {
    fn new(cache_path: PathBuf, local_allowed_roots: Vec<String>) -> Self {
        Self {
            maintenance: maintenance::Maintenance::load(cache_path.with_extension("maintenance.json")),
            default_program: None,
            cache_path,
            games: desktop::Games::new(),
            programs: HashMap::new(),
            local_allowed_roots,
            remote_allowed_roots: Vec::new(),
            started: false,
            replay: ReplayCache::default(),
        }
    }

    fn apply_config(&mut self, cfg: &RuntimeConfig, persist: bool) -> Result<(), String> {
        let programs = cfg.program_map()?;
        if persist {
            if let Some(parent) = self.cache_path.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("创建缓存目录失败: {e}"))?;
            }
            let tmp = self.cache_path.with_extension("tmp");
            let json = serde_json::to_string(cfg).map_err(|e| e.to_string())?;
            fs::write(&tmp, json).map_err(|e| format!("写入配置缓存失败: {e}"))?;
            fs::rename(&tmp, &self.cache_path).map_err(|e| format!("保存配置缓存失败: {e}"))?;
        }
        self.programs = programs;
        self.remote_allowed_roots = cfg.allowed_roots.clone();
        self.default_program = cfg.default.clone();
        updater::set_remote_source(cfg.update_source.clone());
        if !self.started && !self.maintenance.enabled {
            if let Some(default_name) = &cfg.default {
                self.games.switch(default_name, &self.programs)?;
                self.started = true;
            }
        }
        Ok(())
    }

    fn current_program(&self) -> Option<String> {
        self.games.current()
    }

    fn allowed_roots(&self) -> (Vec<String>, Vec<String>) {
        (self.local_allowed_roots.clone(), self.remote_allowed_roots.clone())
    }
}

fn app_root() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn state_dir() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(app_root)
        .join("PRiSM Launcher")
}

fn cache_file_for(state_dir: &Path, endpoint: &str, token: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(endpoint.as_bytes());
    hasher.update(b"\0");
    hasher.update(token.as_bytes());
    let digest = hex::encode(hasher.finalize());
    state_dir.join(format!("{digest}.json"))
}

fn execute_action(state: &Arc<Mutex<LauncherState>>, action: HostAction) -> Result<serde_json::Value, String> {
    match action {
        HostAction::MaintenanceSet { enabled } => {
            let mut guard = state.lock().map_err(|_| "内部状态锁定失败")?;
            guard.maintenance.set(enabled)?;
            if !enabled && !guard.started {
                if let Some(name) = guard.default_program.clone() {
                    let programs = guard.programs.clone();
                    guard.games.switch(&name, &programs)?;
                    guard.started = true;
                }
            }
            Ok(serde_json::json!({"maintenance": enabled}))
        }
        HostAction::TasksList => {
            let _ = downloader::status(None)?;
            let _ = archive::status(None)?;
            let guard = state.lock().map_err(|_| "内部状态锁定失败")?;
            Ok(serde_json::json!({"maintenance":guard.maintenance.enabled,"program":guard.current_program(),"tasks":tasks::list()}))
        }
        HostAction::TasksRemove { task_id } => {
            tasks::remove(&task_id)?;
            Ok(serde_json::json!({"removed":true}))
        }
        HostAction::TasksRetry { .. } => unreachable!("retry resolved before dispatch"),
        HostAction::LogRead => log::read_tail(),
        HostAction::Stop => {
            let mut guard = state.lock().map_err(|_| "内部状态锁定失败")?;
            if !guard.maintenance.enabled { return Err("请先进入维护模式".into()); }
            guard.games.stop()?;
            Ok(serde_json::json!({"program": null, "maintenance":true}))
        }
        HostAction::Switch { name } => {
            let mut guard = state.lock().map_err(|_| "内部状态锁定失败".to_string())?;
            let programs = guard.programs.clone();
            guard.games.switch(&name, &programs)?;
            guard.started = true;
            Ok(serde_json::json!({ "program": name }))
        }
        HostAction::Key { key, count } => {
            desktop::press_key(key, count)?;
            Ok(serde_json::json!({}))
        }
        HostAction::Text { text } => {
            desktop::type_text(&text)?;
            Ok(serde_json::json!({}))
        }
        HostAction::UpdateCheck | HostAction::UpdateApply { .. } => unreachable!("async update command"),
        HostAction::DownloadInspect { .. }
        | HostAction::DownloadStart { .. }
        | HostAction::DownloadStatus { .. }
        | HostAction::DownloadCaptcha { .. }
        | HostAction::DownloadCancel { .. }
        | HostAction::ArchiveExtract { .. }
        | HostAction::ArchiveSmartApply { .. }
        | HostAction::ArchiveSmartDiscard { .. }
        | HostAction::ArchiveStatus { .. }
        | HostAction::ArchiveCancel { .. } => unreachable!("async download/archive command"),
        HostAction::Screenshot { monitor } => desktop::screenshot(monitor),
        HostAction::Reboot => {
            desktop::power(true)?;
            Ok(serde_json::json!({}))
        }
        HostAction::Shutdown => {
            desktop::power(false)?;
            Ok(serde_json::json!({}))
        }
        HostAction::FsList { path } => {
            let (local_roots, remote_roots) = state
                .lock()
                .map_err(|_| "内部状态锁定失败".to_string())?
                .allowed_roots();
            host_ops::fs_list(&path, &local_roots, &remote_roots)
        }
        HostAction::FsRead { path, encoding } => {
            let (local_roots, remote_roots) = state
                .lock()
                .map_err(|_| "内部状态锁定失败".to_string())?
                .allowed_roots();
            host_ops::fs_read(&path, encoding, &local_roots, &remote_roots)
        }
        HostAction::FsWrite {
            path,
            content,
            encoding,
            create_dirs,
        } => {
            let (local_roots, remote_roots) = state
                .lock()
                .map_err(|_| "内部状态锁定失败".to_string())?
                .allowed_roots();
            host_ops::fs_write(&path, &content, encoding, create_dirs, &local_roots, &remote_roots)
        }
        HostAction::FsMkdir { path, recursive } => {
            let (local_roots, remote_roots) = state
                .lock()
                .map_err(|_| "内部状态锁定失败".to_string())?
                .allowed_roots();
            host_ops::fs_mkdir(&path, recursive, &local_roots, &remote_roots)
        }
        HostAction::FsRename {
            from,
            to,
            overwrite,
        } => {
            let (local_roots, remote_roots) = state
                .lock()
                .map_err(|_| "内部状态锁定失败".to_string())?
                .allowed_roots();
            host_ops::fs_rename(&from, &to, overwrite, &local_roots, &remote_roots)
        }
        HostAction::FsCopy {
            from,
            to,
            overwrite,
        } => {
            let (local_roots, remote_roots) = state
                .lock()
                .map_err(|_| "内部状态锁定失败".to_string())?
                .allowed_roots();
            host_ops::fs_copy(&from, &to, overwrite, &local_roots, &remote_roots)
        }
        HostAction::FsDelete { path, recursive } => {
            let (local_roots, remote_roots) = state
                .lock()
                .map_err(|_| "内部状态锁定失败".to_string())?
                .allowed_roots();
            host_ops::fs_delete(&path, recursive, &local_roots, &remote_roots)
        }
        HostAction::PowerShell {
            script,
            cwd,
            timeout_ms,
            shell,
        } => {
            let (local_roots, remote_roots) = state
                .lock()
                .map_err(|_| "内部状态锁定失败".to_string())?
                .allowed_roots();
            let fallback = app_root();
            host_ops::run_powershell(
                &script,
                cwd.as_deref(),
                timeout_ms,
                shell,
                &local_roots,
                &remote_roots,
                Some(&fallback),
            )
        }
    }
}

fn heartbeat_frame(state: &Arc<Mutex<LauncherState>>, booted_at: Instant) -> String {
    let guard = state.lock().ok();
    let program = guard.as_ref().and_then(|s| s.current_program());
    let maintenance = guard.as_ref().map(|s| s.maintenance.enabled);
    node_heartbeat_frame(program.as_deref(), booted_at.elapsed().as_secs(), maintenance)
}

async fn run_session(
    ws: reqwest_websocket::WebSocket,
    state: Arc<Mutex<LauncherState>>,
    events: Arc<NodeEventQueue>,
    booted_at: Instant,
) {
    let (mut tx, mut rx) = ws.split();
    let (out_tx, mut out_rx) = mpsc::channel::<String>(64);

    let model = format!("windows-{}", std::env::consts::ARCH);
    if tx.send(Message::Text(node_hello_frame(VERSION, &model))).await.is_err() {
        return;
    }

    let send_heartbeat = |state: &Arc<Mutex<LauncherState>>| -> String {
        heartbeat_frame(state, booted_at)
    };

    if tx.send(Message::Text(send_heartbeat(&state))).await.is_err() {
        return;
    }

    events.attach(out_tx.clone());

    let mut beat = interval(HEARTBEAT_INTERVAL);
    beat.set_missed_tick_behavior(MissedTickBehavior::Delay);
    // Skip immediate tick since we just sent the initial heartbeat.
    beat.tick().await;

    loop {
        tokio::select! {
            _ = beat.tick() => {
                if let Err(e) = tx.send(Message::Text(send_heartbeat(&state))).await {
                    warn!("发送心跳失败: {e}");
                    break;
                }
            }
            Some(outbound) = out_rx.recv() => {
                if let Err(e) = tx.send(Message::Text(outbound)).await {
                    warn!("发送消息失败: {e}");
                    break;
                }
            }
            incoming = rx.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        handle_inbound(&text, &state, &out_tx, booted_at);
                    }
                    Some(Ok(Message::Close { .. })) | Some(Err(_)) | None => break,
                    _ => {}
                }
            }
        }
    }

    events.detach();
}

fn handle_inbound(
    raw: &str,
    state: &Arc<Mutex<LauncherState>>,
    out_tx: &mpsc::Sender<String>,
    booted_at: Instant,
) {
    if raw.len() > MAX_INBOUND_FRAME_BYTES {
        warn!("忽略超大入站消息 ({} bytes)", raw.len());
        return;
    }
    let Ok(frame) = serde_json::from_str::<InboundFrame>(raw) else {
        return;
    };
    let Some(method) = frame.method else {
        return;
    };

    if method == "node.setConfig" {
        let cfg: RuntimeConfig = match serde_json::from_value(frame.params) {
            Ok(c) => c,
            Err(e) => {
                error!("解析下发配置失败: {e}");
                return;
            }
        };
        let state_clone = state.clone();
        let tx = out_tx.clone();
        tokio::task::spawn_blocking(move || {
            let res = state_clone
                .lock()
                .map_err(|_| "内部状态锁定失败".to_string())
                .and_then(|mut guard| guard.apply_config(&cfg, true));
            if let Err(e) = res {
                error!("应用启动配置失败: {e}");
            }
            let _ = tx.try_send(heartbeat_frame(&state_clone, booted_at));
        });
        return;
    }

    let Some(id) = frame.id else {
        return;
    };

    let parsed = parse_host_action(&method, &frame.params);
    let action = match parsed {
        Ok((expires_at, action)) => {
            if is_expired(expires_at, current_time_millis()) {
                let _ = out_tx.try_send(rpc_err_frame(&id, "指令已过期"));
                return;
            }
            let accepted = state
                .lock()
                .map(|mut guard| guard.replay.remember(&id))
                .unwrap_or(false);
            if !accepted {
                let _ = out_tx.try_send(rpc_err_frame(&id, "重复指令"));
                return;
            }
            action
        }
        Err(msg) => {
            let _ = out_tx.try_send(rpc_err_frame(&id, &msg));
            return;
        }
    };

    let action = if let HostAction::TasksRetry { task_id } = &action {
        let _ = downloader::status(None);
        let _ = archive::status(None);
        match tasks::retry(task_id) {
            Ok(action) => action,
            Err(e) => { let _ = out_tx.try_send(rpc_err_frame(&id, &e)); return; }
        }
    } else { action };
    let retry_action = action.clone();
    if action == HostAction::UpdateCheck {
        let tx = out_tx.clone();
        tokio::spawn(async move {
            let reply = match updater::check().await {
                Ok(result) => rpc_ok_frame(&id, result),
                Err(e) => rpc_err_frame(&id, &e),
            };
            let _ = tx.send(reply).await;
        });
        return;
    }

    match action {
        HostAction::UpdateApply {
            path,
            url,
            sha256,
            signature,
            force,
        } => {
            let roots = state
                .lock()
                .map(|g| g.allowed_roots())
                .map_err(|_| "内部状态锁定失败".to_string());
            let tx = out_tx.clone();
            tokio::spawn(async move {
                let res = match roots {
                    Ok((local_roots, remote_roots)) => {
                        updater::apply(
                            updater::ApplyRequest {
                                path,
                                url,
                                sha256,
                                signature,
                                force,
                            },
                            local_roots,
                            remote_roots,
                        )
                        .await
                    }
                    Err(e) => Err(e),
                };
                let reply = match res {
                    Ok(result) => rpc_ok_frame(&id, result),
                    Err(e) => rpc_err_frame(&id, &e),
                };
                let _ = tx.send(reply).await;
            });
            return;
        }
        HostAction::DownloadInspect { source, dest_dir } => {
            let roots = state
                .lock()
                .map(|g| g.allowed_roots())
                .map_err(|_| "内部状态锁定失败".to_string());
            let tx = out_tx.clone();
            tokio::spawn(async move {
                let res = match roots {
                    Ok((local_roots, remote_roots)) => {
                        downloader::inspect(&source, &dest_dir, &local_roots, &remote_roots).await
                    }
                    Err(e) => Err(e),
                };
                let reply = match res {
                    Ok(result) => rpc_ok_frame(&id, result),
                    Err(e) => rpc_err_frame(&id, &e),
                };
                let _ = tx.send(reply).await;
            });
            return;
        }
        HostAction::DownloadStart {
            source,
            dest_dir,
            conflict,
            file_ids,
            filename,
        } => {
            let roots = state
                .lock()
                .map(|g| g.allowed_roots())
                .map_err(|_| "内部状态锁定失败".to_string());
            let tx = out_tx.clone();
            tokio::spawn(async move {
                let res = match roots {
                    Ok((local_roots, remote_roots)) => {
                        downloader::start(
                            &source,
                            &dest_dir,
                            conflict,
                            file_ids,
                            filename,
                            local_roots,
                            remote_roots,
                        )
                        .await
                    }
                    Err(e) => Err(e),
                };
                let reply = match res {
                    Ok(result) => { tasks::remember(&result["task"], retry_action); rpc_ok_frame(&id, result) },
                    Err(e) => rpc_err_frame(&id, &e),
                };
                let _ = tx.send(reply).await;
            });
            return;
        }
        HostAction::DownloadStatus { task_id } => {
            let tx = out_tx.clone();
            let reply = match downloader::status(task_id.as_deref()) {
                Ok(result) => rpc_ok_frame(&id, result),
                Err(e) => rpc_err_frame(&id, &e),
            };
            let _ = tx.try_send(reply);
            return;
        }
        HostAction::DownloadCaptcha {
            task_id,
            ticket,
            randstr,
        } => {
            let tx = out_tx.clone();
            let reply = match downloader::submit_captcha(&task_id, &ticket, &randstr) {
                Ok(result) => rpc_ok_frame(&id, result),
                Err(e) => rpc_err_frame(&id, &e),
            };
            let _ = tx.try_send(reply);
            return;
        }
        HostAction::DownloadCancel { task_id } => {
            let tx = out_tx.clone();
            let reply = match downloader::cancel(task_id.as_deref()) {
                Ok(result) => rpc_ok_frame(&id, result),
                Err(e) => rpc_err_frame(&id, &e),
            };
            let _ = tx.try_send(reply);
            return;
        }
        HostAction::ArchiveExtract {
            path,
            dest_dir,
            conflict,
            password,
            smart,
            auto_place,
        } => {
            let roots = state
                .lock()
                .map(|g| g.allowed_roots())
                .map_err(|_| "内部状态锁定失败".to_string());
            let tx = out_tx.clone();
            let app_dir = app_root();
            let res = match roots {
                Ok((local_roots, remote_roots)) => archive::start(
                    &path,
                    dest_dir.as_deref(),
                    conflict,
                    password,
                    smart,
                    auto_place,
                    local_roots,
                    remote_roots,
                    app_dir,
                ),
                Err(e) => Err(e),
            };
            let reply = match res {
                Ok(result) => { tasks::remember(&result["task"], retry_action); rpc_ok_frame(&id, result) },
                Err(e) => rpc_err_frame(&id, &e),
            };
            let _ = tx.try_send(reply);
            return;
        }
        HostAction::ArchiveSmartApply {
            task_id,
            placements,
            conflict,
            cleanup,
        } => {
            let roots = state
                .lock()
                .map(|g| g.allowed_roots())
                .map_err(|_| "内部状态锁定失败".to_string());
            let tx = out_tx.clone();
            let res = match roots {
                Ok((local_roots, remote_roots)) => archive::smart_apply(
                    &task_id,
                    placements,
                    conflict,
                    cleanup,
                    local_roots,
                    remote_roots,
                ),
                Err(e) => Err(e),
            };
            let reply = match res {
                Ok(result) => rpc_ok_frame(&id, result),
                Err(e) => rpc_err_frame(&id, &e),
            };
            let _ = tx.try_send(reply);
            return;
        }
        HostAction::ArchiveSmartDiscard { task_id } => {
            let tx = out_tx.clone();
            let reply = match archive::smart_discard(task_id.as_deref()) {
                Ok(result) => rpc_ok_frame(&id, result),
                Err(e) => rpc_err_frame(&id, &e),
            };
            let _ = tx.try_send(reply);
            return;
        }
        HostAction::ArchiveStatus { task_id } => {
            let tx = out_tx.clone();
            let reply = match archive::status(task_id.as_deref()) {
                Ok(result) => rpc_ok_frame(&id, result),
                Err(e) => rpc_err_frame(&id, &e),
            };
            let _ = tx.try_send(reply);
            return;
        }
        HostAction::ArchiveCancel { task_id } => {
            let tx = out_tx.clone();
            let reply = match archive::cancel(task_id.as_deref()) {
                Ok(result) => rpc_ok_frame(&id, result),
                Err(e) => rpc_err_frame(&id, &e),
            };
            let _ = tx.try_send(reply);
            return;
        }
        _ => {}
    }

    // Execute desktop / process work on a blocking thread so WebSocket heartbeats keep flowing.
    let state_clone = state.clone();
    let tx = out_tx.clone();
    tokio::task::spawn_blocking(move || {
        let reply = match execute_action(&state_clone, action) {
            Ok(result) => rpc_ok_frame(&id, result),
            Err(err) => rpc_err_frame(&id, &err),
        };
        let _ = tx.try_send(reply);
        let _ = tx.try_send(heartbeat_frame(&state_clone, booted_at));
    });
}

fn acquire_instance_with_handoff(is_handoff: bool) -> Result<Option<desktop::SingleInstance>, String> {
    let attempts = if is_handoff { 30 } else { 1 };
    for idx in 0..attempts {
        match desktop::SingleInstance::acquire() {
            Ok(Some(lock)) => return Ok(Some(lock)),
            Ok(None) if idx + 1 < attempts => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Ok(None) => return Ok(None),
            Err(e) => return Err(e),
        }
    }
    Ok(None)
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--self-check") {
        use std::io::Write as _;
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{}", updater::self_check_json());
        let _ = out.flush();
        return;
    }

    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("Failed building the Runtime")
        .block_on(async_main());
}

async fn async_main() {
    desktop::enable_dpi_awareness();
    let dir = state_dir();
    log::init_logger(dir.join("launcher.log"));

    let is_handoff = std::env::var_os("PRISM_STAGED_UPDATE_HANDOFF").is_some();
    let mut instance = match acquire_instance_with_handoff(is_handoff) {
        Ok(Some(lock)) => lock,
        Ok(None) => return,
        Err(e) => {
            error!("{e}");
            return;
        }
    };

    let config_path = app_root().join("launcher.json");
    let pre_local_cfg = fs::read_to_string(&config_path)
        .ok()
        .and_then(|s| LocalConfig::parse_str(&s).ok());
    if !is_handoff {
        if let Ok(exe) = std::env::current_exe() {
            let pubkey = updater::resolve_public_key(
                pre_local_cfg
                    .as_ref()
                    .and_then(|c| c.update_public_key.as_deref()),
            );
            if let Some(new_exe) = updater::try_apply_staged_new(&exe, pubkey) {
                drop(instance);
                match std::process::Command::new(&new_exe)
                    .args(std::env::args_os().skip(1))
                    .env("PRISM_STAGED_UPDATE_HANDOFF", "1")
                    .spawn()
                {
                    Ok(_) => {
                        info!("已应用 prism-launcher.exe.new，切换到新版本");
                        return;
                    }
                    Err(e) => {
                        error!("启动新版 prism-launcher.exe 失败: {e}");
                        match desktop::SingleInstance::acquire() {
                            Ok(Some(lock)) => instance = lock,
                            Ok(None) => return,
                            Err(err) => {
                                error!("{err}");
                                return;
                            }
                        }
                    }
                }
            }
        }
    }
    let _instance = instance;
    log::log_session_start(VERSION);

    let raw = match fs::read_to_string(&config_path) {
        Ok(s) => s,
        Err(e) => {
            error!("读取 {} 失败: {e}", config_path.display());
            return;
        }
    };
    let local_cfg = match LocalConfig::parse_str(&raw) {
        Ok(c) => c,
        Err(e) => {
            error!("{e}");
            return;
        }
    };
    let endpoint = match resolve_endpoint(&local_cfg.url) {
        Ok(u) => u,
        Err(e) => {
            error!("{e}");
            return;
        }
    };

    updater::start(updater::StartConfig {
        endpoint: endpoint.clone(),
        token: local_cfg.token.clone(),
        local_update_url: local_cfg.update_url.clone(),
        local_public_key: local_cfg.update_public_key.clone(),
        auto_update: local_cfg.auto_update,
    });

    let events = Arc::new(NodeEventQueue::new());
    let dl_events = events.clone();
    downloader::set_event_sink(Arc::new(move |payload| {
        dl_events.emit(node_download_event_frame(payload));
    }));
    let arc_events = events.clone();
    archive::set_event_sink(Arc::new(move |payload| {
        arc_events.emit(node_archive_event_frame(payload));
    }));

    let cache_path = cache_file_for(&dir, &endpoint, &local_cfg.token);
    let state = Arc::new(Mutex::new(LauncherState::new(
        cache_path.clone(),
        local_cfg.allowed_roots.clone(),
    )));

    if cache_path.exists() {
        match fs::read_to_string(&cache_path)
            .map_err(|e| e.to_string())
            .and_then(|s| serde_json::from_str::<RuntimeConfig>(&s).map_err(|e| e.to_string()))
        {
            Ok(cached) => {
                if let Err(e) = state.lock().unwrap().apply_config(&cached, false) {
                    error!("缓存启动失败: {e}");
                }
            }
            Err(e) => error!("读取缓存配置失败: {e}"),
        }
    }

    // Independent of the network loop: keep supervising while offline or unauthorized.
    let supervisor_state = state.clone();
    let supervisor_events = events.clone();
    tokio::spawn(async move {
        loop {
            let state = supervisor_state.clone();
            let ev = supervisor_events.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if let Ok(mut guard) = state.lock() {
                    let programs = guard.programs.clone();
                    if guard.maintenance.enabled { return; }
                    match guard.games.maintain(Instant::now(), &programs) {
                        Ok(Some(name)) => {
                            warn!("游戏进程树已退出，自动重新启动: {name}");
                            ev.emit(node_game_restarted_frame(&name));
                        }
                        Err(e) => error!("游戏守护失败: {e}"),
                        _ => {}
                    }
                }
            }).await;
            sleep(Duration::from_secs(1)).await;
        }
    });

    let booted_at = Instant::now();
    let mut delay = Duration::from_secs(2);
    let max_delay = Duration::from_secs(60);

    loop {
        info!("正在连接平台节点通道: {endpoint}");
        match init_websocket(&endpoint, &local_cfg.token).await {
            Ok(ws) => {
                info!("已连接到 PRiSM 平台");
                delay = Duration::from_secs(2);
                run_session(ws, state.clone(), events.clone(), booted_at).await;
                warn!("平台连接已断开");
            }
            Err(ConnectError::Unauthorized(status)) => {
                error!("节点令牌被拒绝 (HTTP {status})，请更新 launcher.json 后重启 Launcher");
                // Keep ownership of the running game Job Object while waiting for operator restart.
                std::future::pending::<()>().await;
            }
            Err(ConnectError::Other(err)) => {
                warn!("连接失败 ({err})，将在 {:?} 后重试", delay);
            }
        }
        sleep(delay).await;
        delay = std::cmp::min(delay * 2, max_delay);
    }
}


#[cfg(test)]
mod maintenance_tests {
    use super::*;
    #[test]
    fn cached_default_is_not_started_during_maintenance_and_reconnect_keeps_pause() {
        let dir = std::env::temp_dir().join(format!("prism-maint-start-{}", std::process::id()));
        let state = LauncherState::new(dir.join("cache.json"), vec![]);
        let shared = Arc::new(Mutex::new(state));
        assert!(execute_action(&shared, HostAction::Stop).unwrap_err().contains("维护"));
        execute_action(&shared, HostAction::MaintenanceSet { enabled: true }).unwrap();
        let result = execute_action(&shared, HostAction::Stop).unwrap();
        assert_eq!(result["maintenance"], true);
        let beat: serde_json::Value = serde_json::from_str(&heartbeat_frame(&shared, Instant::now())).unwrap();
        assert_eq!(beat["params"]["maintenance"], true);
        assert!(result["program"].is_null());
        let mut state = Arc::try_unwrap(shared).ok().unwrap().into_inner().unwrap();
        let cfg = RuntimeConfig { default: Some("game".into()), programs: vec![protocol::ProgramEntry { name: "game".into(), path: "C:\\missing-game.exe".into() }], allowed_roots: vec![], update_source: None };
        // An attempted launch would fail. Applying config must succeed without launching.
        state.apply_config(&cfg, true).unwrap();
        assert!(!state.started);
        let mut rebooted = LauncherState::new(dir.join("cache.json"), vec![]);
        rebooted.apply_config(&cfg, false).unwrap();
        assert!(rebooted.maintenance.enabled);
        assert!(!rebooted.started);
        fs::remove_dir_all(dir).unwrap();
    }
}
