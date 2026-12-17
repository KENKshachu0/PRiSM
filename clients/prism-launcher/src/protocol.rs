//! Unified PRiSM Node JSON-RPC 2.0 protocol types and replay protection,
//! reusing `hinata-io`'s bounded replay cache and expiry semantics.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::{SystemTime, UNIX_EPOCH};

pub const SEEN_MESSAGE_CAPACITY: usize = 1024;
pub const MAX_KEY_PRESS_COUNT: u32 = 20;
pub const MAX_TEXT_CHARS: usize = 2048;
pub const MAX_PS_SCRIPT_CHARS: usize = 32 * 1024;
pub const DEFAULT_PS_TIMEOUT_MS: u64 = 15_000;
pub const MIN_PS_TIMEOUT_MS: u64 = 1_000;
pub const MAX_PS_TIMEOUT_MS: u64 = 120_000;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum UpdateSource {
    Platform,
    Github,
    Mirror { prefix: String },
    Custom {
        #[serde(rename = "manifestUrl", alias = "manifest_url")]
        manifest_url: String,
    },
}

#[derive(Debug, Deserialize)]
pub struct LocalConfig {
    #[serde(default)]
    pub update_url: Option<String>,
    #[serde(default)]
    pub update_public_key: Option<String>,
    #[serde(default = "default_auto_update")]
    pub auto_update: bool,
    pub url: String,
    pub token: String,
    #[serde(default, alias = "allowedRoots")]
    pub allowed_roots: Vec<String>,
}

fn default_auto_update() -> bool { true }

impl LocalConfig {
    /// Parse `launcher.json`, tolerating an optional UTF-8 BOM written by Notepad.
    pub fn parse_str(raw: &str) -> Result<Self, String> {
        let clean = raw.strip_prefix('\u{feff}').unwrap_or(raw);
        let mut cfg: Self = serde_json::from_str(clean).map_err(|e| format!("解析 launcher.json 失败: {e}"))?;
        if cfg.token.trim().is_empty() {
            return Err("launcher.json 缺少 token".to_string());
        }
        cfg.update_url = cfg
            .update_url
            .take()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        cfg.update_public_key = cfg
            .update_public_key
            .take()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Ok(cfg)
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct ProgramEntry {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct RuntimeConfig {
    #[serde(default)]
    pub default: Option<String>,
    #[serde(default)]
    pub programs: Vec<ProgramEntry>,
    #[serde(default, alias = "allowedRoots")]
    pub allowed_roots: Vec<String>,
    #[serde(default, rename = "updateSource", alias = "update_source")]
    pub update_source: Option<UpdateSource>,
}

impl RuntimeConfig {
    pub fn program_map(&self) -> Result<HashMap<String, String>, String> {
        let mut map = HashMap::with_capacity(self.programs.len());
        for p in &self.programs {
            map.insert(p.name.clone(), p.path.clone());
        }
        if let Some(default_name) = &self.default {
            if !map.contains_key(default_name) {
                return Err("默认程序不存在".to_string());
            }
        }
        Ok(map)
    }
}

#[derive(Debug, Deserialize)]
pub struct InboundFrame {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FsEncoding {
    Utf8,
    Base64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PowerShellFlavor {
    PowerShell,
    Pwsh,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadConflict {
    Skip,
    Overwrite,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SmartPlacement {
    pub package_id: String,
    pub dest_dir: String,
    pub folder_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostAction {
    Stop,
    Switch { name: String },
    Key { key: u16, count: u32 },
    Text { text: String },
    TasksList,
    TasksRetry { task_id: String },
    TasksRemove { task_id: String },
    MaintenanceSet { enabled: bool },
    LogRead,
    UpdateCheck,
    UpdateApply {
        path: Option<String>,
        url: Option<String>,
        sha256: Option<String>,
        signature: Option<String>,
        force: bool,
    },
    Screenshot { monitor: Option<usize> },
    Reboot,
    Shutdown,
    FsList { path: String },
    FsRead { path: String, encoding: FsEncoding },
    FsWrite {
        path: String,
        content: String,
        encoding: FsEncoding,
        create_dirs: bool,
    },
    FsMkdir { path: String, recursive: bool },
    FsRename {
        from: String,
        to: String,
        overwrite: bool,
    },
    FsCopy {
        from: String,
        to: String,
        overwrite: bool,
    },
    FsDelete { path: String, recursive: bool },
    PowerShell {
        script: String,
        cwd: Option<String>,
        timeout_ms: u64,
        shell: PowerShellFlavor,
    },
    DownloadInspect {
        source: String,
        dest_dir: String,
    },
    DownloadStart {
        source: String,
        dest_dir: String,
        conflict: DownloadConflict,
        file_ids: Option<Vec<String>>,
        filename: Option<String>,
    },
    DownloadStatus {
        task_id: Option<String>,
    },
    DownloadCaptcha {
        task_id: String,
        ticket: String,
        randstr: String,
    },
    DownloadCancel {
        task_id: Option<String>,
    },
    ArchiveExtract {
        path: String,
        dest_dir: Option<String>,
        conflict: DownloadConflict,
        password: Option<String>,
        smart: bool,
        auto_place: bool,
    },
    ArchiveSmartApply {
        task_id: String,
        placements: Vec<SmartPlacement>,
        conflict: DownloadConflict,
        cleanup: bool,
    },
    ArchiveSmartDiscard {
        task_id: Option<String>,
    },
    ArchiveStatus {
        task_id: Option<String>,
    },
    ArchiveCancel {
        task_id: Option<String>,
    },
}

fn required_str<'a>(params: &'a Value, key: &str, err: &str) -> Result<&'a str, String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err.to_string())
}

fn parse_fs_encoding(params: &Value) -> Result<FsEncoding, String> {
    match params.get("encoding").and_then(Value::as_str) {
        None | Some("utf8") => Ok(FsEncoding::Utf8),
        Some("base64") => Ok(FsEncoding::Base64),
        Some(_) => Err("无效的文件编码格式".to_string()),
    }
}

pub fn parse_host_action(method: &str, params: &Value) -> Result<(u64, HostAction), String> {
    let expires_at = params
        .get("expires_at")
        .and_then(Value::as_u64)
        .ok_or_else(|| "指令缺少有效期".to_string())?;

    let action = match method {
        "host.tasks.remove" => HostAction::TasksRemove { task_id: required_str(params, "taskId", "缺少任务 ID")?.into() },
        "host.tasks.list" => HostAction::TasksList,
        "host.tasks.retry" => HostAction::TasksRetry { task_id: required_str(params, "taskId", "缺少任务 ID")?.into() },
        "host.maintenance.set" => HostAction::MaintenanceSet { enabled: params.get("enabled").and_then(Value::as_bool).ok_or("缺少维护开关")? },
        "host.log.read" => HostAction::LogRead,
        "host.stop" => HostAction::Stop,
        "host.switch" => {
            let name = required_str(params, "name", "缺少目标程序名")?;
            HostAction::Switch {
                name: name.to_string(),
            }
        }
        "key.press" => {
            let raw_key = params
                .get("key")
                .and_then(Value::as_u64)
                .ok_or_else(|| "无效按键".to_string())?;
            if raw_key == 0 || raw_key > u16::MAX as u64 {
                return Err("无效按键".to_string());
            }
            let count = params.get("count").and_then(Value::as_u64).unwrap_or(1);
            if count == 0 || count > MAX_KEY_PRESS_COUNT as u64 {
                return Err("无效按键次数".to_string());
            }
            HostAction::Key {
                key: raw_key as u16,
                count: count as u32,
            }
        }
        "host.text" => {
            let text = params
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| "缺少文本内容".to_string())?;
            let len = text.chars().count();
            if len == 0 || len > MAX_TEXT_CHARS {
                return Err("无效文本长度".to_string());
            }
            HostAction::Text {
                text: text.to_string(),
            }
        }
        "host.update.check" => HostAction::UpdateCheck,
        "host.update.apply" => {
            let path = match params.get("path") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() { None } else { Some(trimmed.to_string()) }
                }
                Some(_) => return Err("无效的文件路径".to_string()),
            };
            let url = match params.get("url") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() { None } else { Some(trimmed.to_string()) }
                }
                Some(_) => return Err("无效的下载链接".to_string()),
            };
            if path.is_some() == url.is_some() {
                return Err("请提供本地路径或 HTTPS 下载链接".to_string());
            }
            let sha256 = match params.get("sha256") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() {
                        None
                    } else if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
                        Some(trimmed.to_ascii_lowercase())
                    } else {
                        return Err("无效的 SHA-256 校验值".to_string());
                    }
                }
                Some(_) => return Err("无效的 SHA-256 校验值".to_string()),
            };
            let signature = match params.get("signature") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() { None } else { Some(trimmed.to_string()) }
                }
                Some(_) => return Err("无效的签名".to_string()),
            };
            let force = params.get("force").and_then(Value::as_bool).unwrap_or(false);
            HostAction::UpdateApply {
                path,
                url,
                sha256,
                signature,
                force,
            }
        }
        "host.screenshot" => {
            let monitor = match params.get("monitor") {
                None | Some(Value::Null) => None,
                Some(v) => {
                    let idx = v
                        .as_u64()
                        .filter(|n| *n <= 15)
                        .ok_or_else(|| "无效的显示器编号".to_string())?;
                    Some(idx as usize)
                }
            };
            HostAction::Screenshot { monitor }
        }
        "host.reboot" => HostAction::Reboot,
        "host.shutdown" => HostAction::Shutdown,
        "host.fs.list" => HostAction::FsList {
            path: required_str(params, "path", "缺少目录路径")?.to_string(),
        },
        "host.fs.read" => HostAction::FsRead {
            path: required_str(params, "path", "缺少文件路径")?.to_string(),
            encoding: parse_fs_encoding(params)?,
        },
        "host.fs.write" => {
            let path = required_str(params, "path", "缺少文件路径")?.to_string();
            let content = params
                .get("content")
                .and_then(Value::as_str)
                .ok_or_else(|| "缺少文件内容".to_string())?
                .to_string();
            let encoding = parse_fs_encoding(params)?;
            let create_dirs = params
                .get("createDirs")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            HostAction::FsWrite {
                path,
                content,
                encoding,
                create_dirs,
            }
        }
        "host.fs.mkdir" => HostAction::FsMkdir {
            path: required_str(params, "path", "缺少目录路径")?.to_string(),
            recursive: params
                .get("recursive")
                .and_then(Value::as_bool)
                .unwrap_or(true),
        },
        "host.fs.rename" => HostAction::FsRename {
            from: required_str(params, "from", "缺少源路径")?.to_string(),
            to: required_str(params, "to", "缺少目标路径")?.to_string(),
            overwrite: params
                .get("overwrite")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        },
        "host.fs.copy" => HostAction::FsCopy {
            from: required_str(params, "from", "缺少源路径")?.to_string(),
            to: required_str(params, "to", "缺少目标路径")?.to_string(),
            overwrite: params
                .get("overwrite")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        },
        "host.fs.delete" => HostAction::FsDelete {
            path: required_str(params, "path", "缺少删除路径")?.to_string(),
            recursive: params
                .get("recursive")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        },
        "host.powershell" => {
            let script = required_str(params, "script", "缺少 PowerShell 脚本内容")?;
            if script.chars().count() > MAX_PS_SCRIPT_CHARS {
                return Err("PowerShell 脚本过长".to_string());
            }
            let cwd = match params.get("cwd") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
                Some(Value::String(_)) => return Err("无效的工作目录".to_string()),
                Some(_) => return Err("无效的工作目录".to_string()),
            };
            let timeout_ms = params
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_PS_TIMEOUT_MS);
            if !(MIN_PS_TIMEOUT_MS..=MAX_PS_TIMEOUT_MS).contains(&timeout_ms) {
                return Err("PowerShell 超时时间超出允许范围".to_string());
            }
            let shell = match params.get("shell").and_then(Value::as_str) {
                None | Some("powershell") => PowerShellFlavor::PowerShell,
                Some("pwsh") => PowerShellFlavor::Pwsh,
                Some(_) => return Err("不支持的 PowerShell 类型".to_string()),
            };
            HostAction::PowerShell {
                script: script.to_string(),
                cwd,
                timeout_ms,
                shell,
            }
        }
        "host.download.inspect" => HostAction::DownloadInspect {
            source: required_str(params, "source", "缺少下载链接")?.to_string(),
            dest_dir: required_str(params, "destDir", "缺少目标目录")?.to_string(),
        },
        "host.download.start" => {
            let source = required_str(params, "source", "缺少下载链接")?.to_string();
            let dest_dir = required_str(params, "destDir", "缺少目标目录")?.to_string();
            let conflict = match params.get("conflict").and_then(Value::as_str) {
                None | Some("skip") => DownloadConflict::Skip,
                Some("overwrite") => DownloadConflict::Overwrite,
                Some(_) => return Err("无效的同名文件处理策略".to_string()),
            };
            let file_ids = match params.get("fileIds") {
                None | Some(Value::Null) => None,
                Some(Value::Array(arr)) => {
                    let mut ids = Vec::with_capacity(arr.len());
                    for item in arr {
                        let s = item
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| "文件 ID 列表格式无效".to_string())?;
                        ids.push(s.to_string());
                    }
                    Some(ids)
                }
                Some(_) => return Err("文件 ID 列表格式无效".to_string()),
            };
            let filename = match params.get("filename") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
                Some(_) => return Err("无效的文件名".to_string()),
            };
            HostAction::DownloadStart {
                source,
                dest_dir,
                conflict,
                file_ids,
                filename,
            }
        }
        "host.download.status" => {
            let task_id = match params.get("taskId") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
                Some(_) => return Err("无效的任务 ID".to_string()),
            };
            HostAction::DownloadStatus { task_id }
        }
        "host.download.captcha" => {
            let task_id = required_str(params, "taskId", "缺少下载任务 ID")?.to_string();
            let ticket = required_str(params, "ticket", "缺少验证码凭证")?.to_string();
            let randstr = params
                .get("randstr")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            HostAction::DownloadCaptcha {
                task_id,
                ticket,
                randstr,
            }
        }
        "host.download.cancel" => {
            let task_id = match params.get("taskId") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
                Some(_) => return Err("无效的任务 ID".to_string()),
            };
            HostAction::DownloadCancel { task_id }
        }
        "host.archive.extract" => {
            let path = required_str(params, "path", "缺少压缩包路径")?.to_string();
            let dest_dir = match params.get("destDir") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
                Some(Value::String(_)) => None,
                Some(_) => return Err("无效的目标目录".to_string()),
            };
            let conflict = match params.get("conflict").and_then(Value::as_str) {
                None | Some("skip") => DownloadConflict::Skip,
                Some("overwrite") => DownloadConflict::Overwrite,
                Some(_) => return Err("无效的同名文件处理策略".to_string()),
            };
            let password = match params.get("password") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
                Some(Value::String(_)) => None,
                Some(_) => return Err("无效的解压密码".to_string()),
            };
            let smart = params
                .get("smart")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let auto_place = params
                .get("autoPlace")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            HostAction::ArchiveExtract {
                path,
                dest_dir,
                conflict,
                password,
                smart,
                auto_place,
            }
        }
        "host.archive.smartApply" => {
            let task_id = required_str(params, "taskId", "缺少解包任务 ID")?.to_string();
            let arr = params
                .get("placements")
                .and_then(Value::as_array)
                .filter(|a| !a.is_empty() && a.len() <= 256)
                .ok_or_else(|| "缺少有效的放置列表".to_string())?;
            let mut placements = Vec::with_capacity(arr.len());
            for item in arr {
                let package_id = required_str(item, "packageId", "缺少数据包 ID")?.to_string();
                let dest_dir = required_str(item, "destDir", "缺少目标游戏数据包目录")?
                    .trim()
                    .to_string();
                if dest_dir.is_empty() {
                    return Err("目标游戏数据包目录不能为空".to_string());
                }
                let folder_name = match item.get("folderName") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
                    Some(Value::String(_)) => None,
                    Some(_) => return Err("无效的文件夹名称".to_string()),
                };
                placements.push(SmartPlacement {
                    package_id,
                    dest_dir,
                    folder_name,
                });
            }
            let conflict = match params.get("conflict").and_then(Value::as_str) {
                None | Some("skip") => DownloadConflict::Skip,
                Some("overwrite") => DownloadConflict::Overwrite,
                Some(_) => return Err("无效的同名文件处理策略".to_string()),
            };
            let cleanup = params
                .get("cleanup")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            HostAction::ArchiveSmartApply {
                task_id,
                placements,
                conflict,
                cleanup,
            }
        }
        "host.archive.smartDiscard" => {
            let task_id = match params.get("taskId") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
                Some(_) => return Err("无效的任务 ID".to_string()),
            };
            HostAction::ArchiveSmartDiscard { task_id }
        }
        "host.archive.status" => {
            let task_id = match params.get("taskId") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
                Some(_) => return Err("无效的任务 ID".to_string()),
            };
            HostAction::ArchiveStatus { task_id }
        }
        "host.archive.cancel" => {
            let task_id = match params.get("taskId") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
                Some(_) => return Err("无效的任务 ID".to_string()),
            };
            HostAction::ArchiveCancel { task_id }
        }
        other => return Err(format!("未知操作: {other}")),
    };

    Ok((expires_at, action))
}

#[derive(Default)]
pub struct ReplayCache {
    ids: HashSet<String>,
    order: VecDeque<String>,
}

impl ReplayCache {
    pub fn remember(&mut self, id: &str) -> bool {
        if id.is_empty() || !self.ids.insert(id.to_string()) {
            return false;
        }
        self.order.push_back(id.to_string());
        if self.order.len() > SEEN_MESSAGE_CAPACITY {
            if let Some(oldest) = self.order.pop_front() {
                self.ids.remove(&oldest);
            }
        }
        true
    }
}

pub fn current_time_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn is_expired(expires_at: u64, now_ms: u64) -> bool {
    expires_at <= now_ms
}

pub fn node_hello_frame(version: &str, model: &str) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "method": "node.hello",
        "params": {
            "version": version,
            "model": model,
        }
    })
    .to_string()
}

pub fn node_heartbeat_frame(program: Option<&str>, uptime_s: u64, maintenance: Option<bool>) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "method": "node.heartbeat",
        "params": {
            "program": program,
            "uptime_s": uptime_s,
            "maintenance": maintenance,
        }
    })
    .to_string()
}

pub fn node_download_event_frame(params: Value) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "method": "event.download",
        "params": params,
    })
    .to_string()
}

pub fn node_archive_event_frame(params: Value) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "method": "event.archive",
        "params": params,
    })
    .to_string()
}

pub fn node_game_restarted_frame(program: &str) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "method": "event.gameRestarted",
        "params": {
            "program": program,
        }
    })
    .to_string()
}

pub fn rpc_ok_frame(id: &str, result: Value) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
    .to_string()
}

pub fn rpc_err_frame(id: &str, message: &str) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": -32000,
            "message": message,
        }
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bom_config() {
        let raw = "\u{feff}{\"url\":\"wss://prism.example/node/ws\",\"token\":\"prism_ln_abc\",\"allowed_roots\":[\"D:\\\\Games\"]}";
        let cfg = LocalConfig::parse_str(raw).unwrap();
        assert_eq!(cfg.token, "prism_ln_abc");
        assert_eq!(cfg.allowed_roots, vec!["D:\\Games"]);
        assert_eq!(cfg.update_url, None);
        assert_eq!(cfg.update_public_key, None);

        let raw_update = r#"{"url":"wss://prism.example/node/ws","token":"prism_ln_abc","update_url":"  https://mirror.example/manifest.json ","update_public_key":" 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef "}"#;
        let cfg_update = LocalConfig::parse_str(raw_update).unwrap();
        assert_eq!(cfg_update.update_url.as_deref(), Some("https://mirror.example/manifest.json"));
        assert_eq!(
            cfg_update.update_public_key.as_deref(),
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
        );

        let rt: RuntimeConfig = serde_json::from_value(serde_json::json!({
            "default": null,
            "programs": [],
            "allowedRoots": ["D:\\Games\\Sub"],
            "updateSource": { "mode": "mirror", "prefix": "https://gh.example.com/" }
        }))
        .unwrap();
        assert_eq!(rt.allowed_roots, vec!["D:\\Games\\Sub"]);
        assert_eq!(
            rt.update_source,
            Some(UpdateSource::Mirror {
                prefix: "https://gh.example.com/".into(),
            })
        );

        for (raw_src, expected) in [
            (serde_json::json!({"mode": "platform"}), UpdateSource::Platform),
            (serde_json::json!({"mode": "github"}), UpdateSource::Github),
            (
                serde_json::json!({"mode": "custom", "manifestUrl": "https://cdn.example/u.json"}),
                UpdateSource::Custom { manifest_url: "https://cdn.example/u.json".into() },
            ),
        ] {
            let parsed_src: UpdateSource = serde_json::from_value(raw_src).unwrap();
            assert_eq!(parsed_src, expected);
        }
    }

    #[test]
    fn replay_cache_and_expiry_work() {
        let mut cache = ReplayCache::default();
        assert!(cache.remember("id-1"));
        assert!(!cache.remember("id-1"));
        assert!(!cache.remember(""));
        assert!(is_expired(100, 100));
        assert!(is_expired(99, 100));
        assert!(!is_expired(101, 100));
    }

    #[test]
    fn parses_all_host_actions() {
        let (exp, action) = parse_host_action(
            "host.switch",
            &serde_json::json!({"name": "music", "expires_at": 12345}),
        )
        .unwrap();
        assert_eq!(exp, 12345);
        assert_eq!(action, HostAction::Switch { name: "music".into() });

        assert!(parse_host_action("key.press", &serde_json::json!({"key": 0, "expires_at": 1})).is_err());
        assert!(parse_host_action("key.press", &serde_json::json!({"key": 32, "count": 21, "expires_at": 1})).is_err());
        assert_eq!(
            parse_host_action("key.press", &serde_json::json!({"key": 32, "count": 2, "expires_at": 5})).unwrap().1,
            HostAction::Key { key: 32, count: 2 }
        );

        assert_eq!(
            parse_host_action("host.fs.list", &serde_json::json!({"path": "D:\\Games", "expires_at": 5})).unwrap().1,
            HostAction::FsList { path: "D:\\Games".into() }
        );
        assert_eq!(
            parse_host_action("host.fs.read", &serde_json::json!({"path": "D:\\Games\\a.txt", "encoding": "base64", "expires_at": 5})).unwrap().1,
            HostAction::FsRead { path: "D:\\Games\\a.txt".into(), encoding: FsEncoding::Base64 }
        );
        assert!(parse_host_action("host.fs.read", &serde_json::json!({"path": "D:\\Games\\a.txt", "encoding": "hex", "expires_at": 5})).is_err());
        assert_eq!(
            parse_host_action("host.log.read", &serde_json::json!({"expires_at": 5})).unwrap().1,
            HostAction::LogRead
        );
        assert_eq!(
            parse_host_action("host.fs.write", &serde_json::json!({"path": "D:\\a.txt", "content": "hi", "createDirs": true, "expires_at": 5})).unwrap().1,
            HostAction::FsWrite { path: "D:\\a.txt".into(), content: "hi".into(), encoding: FsEncoding::Utf8, create_dirs: true }
        );
        assert_eq!(
            parse_host_action("host.fs.mkdir", &serde_json::json!({"path": "D:\\sub", "expires_at": 5})).unwrap().1,
            HostAction::FsMkdir { path: "D:\\sub".into(), recursive: true }
        );
        assert_eq!(
            parse_host_action("host.fs.rename", &serde_json::json!({"from": "D:\\a", "to": "D:\\b", "overwrite": true, "expires_at": 5})).unwrap().1,
            HostAction::FsRename { from: "D:\\a".into(), to: "D:\\b".into(), overwrite: true }
        );
        assert_eq!(
            parse_host_action("host.fs.copy", &serde_json::json!({"from": "D:\\a", "to": "D:\\b", "overwrite": true, "expires_at": 5})).unwrap().1,
            HostAction::FsCopy { from: "D:\\a".into(), to: "D:\\b".into(), overwrite: true }
        );
        assert_eq!(
            parse_host_action("host.fs.copy", &serde_json::json!({"from": "D:\\a", "to": "D:\\b", "expires_at": 5})).unwrap().1,
            HostAction::FsCopy { from: "D:\\a".into(), to: "D:\\b".into(), overwrite: false }
        );
        assert_eq!(
            parse_host_action("host.fs.delete", &serde_json::json!({"path": "D:\\a", "recursive": true, "expires_at": 5})).unwrap().1,
            HostAction::FsDelete { path: "D:\\a".into(), recursive: true }
        );
        assert_eq!(
            parse_host_action("host.powershell", &serde_json::json!({"script": "Get-Date", "cwd": "D:\\Games", "timeoutMs": 30000, "shell": "pwsh", "expires_at": 5})).unwrap().1,
            HostAction::PowerShell { script: "Get-Date".into(), cwd: Some("D:\\Games".into()), timeout_ms: 30000, shell: PowerShellFlavor::Pwsh }
        );
        assert!(parse_host_action("host.powershell", &serde_json::json!({"script": "Get-Date", "timeoutMs": 500, "expires_at": 5})).is_err());
        assert!(parse_host_action("host.powershell", &serde_json::json!({"script": "Get-Date", "timeoutMs": 120001, "expires_at": 5})).is_err());

        assert_eq!(
            parse_host_action(
                "host.download.inspect",
                &serde_json::json!({"source": "https://qfile.qq.com/q/abc123", "destDir": "D:\\Games", "expires_at": 5})
            )
            .unwrap()
            .1,
            HostAction::DownloadInspect {
                source: "https://qfile.qq.com/q/abc123".into(),
                dest_dir: "D:\\Games".into(),
            }
        );
        assert_eq!(
            parse_host_action(
                "host.download.start",
                &serde_json::json!({
                    "source": "https://example.com/a.zip",
                    "destDir": "D:\\Games",
                    "conflict": "overwrite",
                    "fileIds": ["https-0"],
                    "filename": "custom.zip",
                    "expires_at": 5
                })
            )
            .unwrap()
            .1,
            HostAction::DownloadStart {
                source: "https://example.com/a.zip".into(),
                dest_dir: "D:\\Games".into(),
                conflict: DownloadConflict::Overwrite,
                file_ids: Some(vec!["https-0".into()]),
                filename: Some("custom.zip".into()),
            }
        );
        assert_eq!(
            parse_host_action(
                "host.download.captcha",
                &serde_json::json!({"taskId": "dl_1", "ticket": "t03_abc", "randstr": "@xyz", "expires_at": 5})
            )
            .unwrap()
            .1,
            HostAction::DownloadCaptcha {
                task_id: "dl_1".into(),
                ticket: "t03_abc".into(),
                randstr: "@xyz".into(),
            }
        );

        assert_eq!(
            parse_host_action(
                "host.archive.extract",
                &serde_json::json!({
                    "path": "D:\\Games\\TEST_T001_20240101120000_0.opt",
                    "destDir": "D:\\Games\\out",
                    "conflict": "overwrite",
                    "password": "secret",
                    "expires_at": 5
                })
            )
            .unwrap()
            .1,
            HostAction::ArchiveExtract {
                path: "D:\\Games\\TEST_T001_20240101120000_0.opt".into(),
                dest_dir: Some("D:\\Games\\out".into()),
                conflict: DownloadConflict::Overwrite,
                password: Some("secret".into()),
                smart: false,
                auto_place: false,
            }
        );
        assert_eq!(
            parse_host_action(
                "host.archive.extract",
                &serde_json::json!({
                    "path": "D:\\Games\\pack.zip",
                    "destDir": "D:\\Games\\maimai\\option",
                    "smart": true,
                    "autoPlace": true,
                    "expires_at": 5
                })
            )
            .unwrap()
            .1,
            HostAction::ArchiveExtract {
                path: "D:\\Games\\pack.zip".into(),
                dest_dir: Some("D:\\Games\\maimai\\option".into()),
                conflict: DownloadConflict::Skip,
                password: None,
                smart: true,
                auto_place: true,
            }
        );
        assert_eq!(
            parse_host_action(
                "host.archive.smartApply",
                &serde_json::json!({
                    "taskId": "arc_1",
                    "placements": [
                        { "packageId": "pkg_0", "destDir": "D:\\Games\\maimai\\option", "folderName": "A001" }
                    ],
                    "conflict": "overwrite",
                    "cleanup": true,
                    "expires_at": 5
                })
            )
            .unwrap()
            .1,
            HostAction::ArchiveSmartApply {
                task_id: "arc_1".into(),
                placements: vec![SmartPlacement {
                    package_id: "pkg_0".into(),
                    dest_dir: "D:\\Games\\maimai\\option".into(),
                    folder_name: Some("A001".into()),
                }],
                conflict: DownloadConflict::Overwrite,
                cleanup: true,
            }
        );
        assert_eq!(
            parse_host_action(
                "host.archive.smartDiscard",
                &serde_json::json!({"taskId": "arc_1", "expires_at": 5})
            )
            .unwrap()
            .1,
            HostAction::ArchiveSmartDiscard {
                task_id: Some("arc_1".into()),
            }
        );
        assert_eq!(
            parse_host_action(
                "host.archive.status",
                &serde_json::json!({"taskId": "arc_1", "expires_at": 5})
            )
            .unwrap()
            .1,
            HostAction::ArchiveStatus {
                task_id: Some("arc_1".into()),
            }
        );
        assert_eq!(
            parse_host_action(
                "host.archive.cancel",
                &serde_json::json!({"taskId": "arc_1", "expires_at": 5})
            )
            .unwrap()
            .1,
            HostAction::ArchiveCancel {
                task_id: Some("arc_1".into()),
            }
        );

        assert_eq!(
            parse_host_action(
                "host.update.apply",
                &serde_json::json!({"path": "D:\\Games\\prism-launcher.exe", "force": true, "expires_at": 5})
            )
            .unwrap()
            .1,
            HostAction::UpdateApply {
                path: Some("D:\\Games\\prism-launcher.exe".into()),
                url: None,
                sha256: None,
                signature: None,
                force: true,
            }
        );
        let hex64 = "A".repeat(64);
        assert_eq!(
            parse_host_action(
                "host.update.apply",
                &serde_json::json!({"url": "https://cdn.example/prism-launcher.exe", "sha256": hex64, "signature": "sig1", "expires_at": 5})
            )
            .unwrap()
            .1,
            HostAction::UpdateApply {
                path: None,
                url: Some("https://cdn.example/prism-launcher.exe".into()),
                sha256: Some("a".repeat(64)),
                signature: Some("sig1".into()),
                force: false,
            }
        );
        assert!(parse_host_action("host.update.apply", &serde_json::json!({"expires_at": 5})).is_err());
        assert!(parse_host_action("host.update.apply", &serde_json::json!({"path": "D:\\a.exe", "url": "https://a/b.exe", "expires_at": 5})).is_err());
        assert!(parse_host_action("host.update.apply", &serde_json::json!({"path": "D:\\a.exe", "sha256": "bad", "expires_at": 5})).is_err());
    }
}
