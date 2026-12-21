//! Rotating file + Windows debug output logger, matching `hinata-io`'s logging style.
//!
//! The file survives restarts and crashes: every line is flushed as it is written,
//! each start writes a session banner, and panics are logged before the process
//! unwinds or dies. `read_tail` hands the newest part back to the platform.
use log::LevelFilter;
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_LOG_BYTES: u64 = 512 * 1024;
const BACKUP_COUNT: usize = 2;
/// Upper bound of one `host.log.read` reply, matching the file transfer limit.
pub const MAX_TAIL_BYTES: usize = crate::host_ops::MAX_FILE_BYTES;

static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();

struct RotatingWriter {
    path: PathBuf,
    lock: Mutex<()>,
}

impl RotatingWriter {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            lock: Mutex::new(()),
        }
    }

    fn rotate_if_needed(&self) {
        let Ok(meta) = fs::metadata(&self.path) else {
            return;
        };
        if meta.len() < MAX_LOG_BYTES {
            return;
        }
        for i in (1..=BACKUP_COUNT).rev() {
            let dst = backup_path(&self.path, i);
            if i == BACKUP_COUNT {
                let _ = fs::remove_file(&dst);
            }
            let src = if i == 1 {
                self.path.clone()
            } else {
                backup_path(&self.path, i - 1)
            };
            if src.exists() {
                let _ = fs::rename(src, dst);
            }
        }
    }

    fn append(&self, bytes: &[u8]) {
        let _guard = self.lock.lock().ok();
        self.rotate_if_needed();
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&self.path) {
            let _ = file.write_all(bytes);
            let _ = file.flush();
        }
    }
}

fn backup_path(base: &Path, index: usize) -> PathBuf {
    let mut name = base.as_os_str().to_os_string();
    name.push(format!(".{index}"));
    PathBuf::from(name)
}

impl Write for RotatingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        #[cfg(windows)]
        {
            use windows::Win32::System::Diagnostics::Debug::OutputDebugStringW;
            use windows::Win32::System::SystemInformation::GetLocalTime;
            use windows::core::PCWSTR;

            let text = String::from_utf8_lossy(buf);
            let mut wide: Vec<u16> = text.encode_utf16().collect();
            wide.push(0);
            unsafe { OutputDebugStringW(PCWSTR(wide.as_ptr())) };

            let ts = unsafe { GetLocalTime() };
            let prefix = format!(
                "[{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}] ",
                ts.wYear, ts.wMonth, ts.wDay, ts.wHour, ts.wMinute, ts.wSecond, ts.wMilliseconds
            );
            let mut line = Vec::with_capacity(prefix.len() + buf.len());
            line.extend_from_slice(prefix.as_bytes());
            line.extend_from_slice(buf);
            self.append(&line);
        }
        #[cfg(not(windows))]
        {
            self.append(buf);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub fn init_logger(log_path: PathBuf) {
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = LOG_PATH.set(log_path.clone());
    env_logger::builder()
        .filter_level(LevelFilter::Info)
        .filter_module("reqwest", LevelFilter::Warn)
        .target(env_logger::Target::Pipe(Box::new(RotatingWriter::new(log_path))))
        .format(|f, record| writeln!(f, "LAUNCHER {} {}", record.level(), record.args()))
        .try_init()
        .ok();
    install_panic_hook();
}

/// A GUI-subsystem process has no stderr, so without this a panic leaves no trace at all.
fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "未知位置".to_string());
        log::error!(
            "PANIC 线程 {} 于 {location}: {}",
            thread.name().unwrap_or("<unnamed>"),
            panic_message(info.payload())
        );
        previous(info);
    }));
}

pub fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "未知 panic".to_string()
    }
}

/// Banner separating one run from the next, so the previous session is easy to find.
pub fn log_session_start(version: &str) {
    log::info!(
        "===== PRiSM Launcher v{version} 启动 (pid {}) =====",
        std::process::id()
    );
}

/// Newest `MAX_TAIL_BYTES` of the log across rotated files, oldest line first.
pub fn read_tail() -> Result<Value, String> {
    let path = LOG_PATH.get().ok_or_else(|| "日志尚未初始化".to_string())?;
    Ok(read_tail_from(path, MAX_TAIL_BYTES))
}

fn read_tail_from(path: &Path, max_bytes: usize) -> Value {
    let mut newest_first: Vec<Vec<u8>> = Vec::new();
    let mut total: u64 = 0;
    let mut kept = 0usize;
    let files = std::iter::once(path.to_path_buf())
        .chain((1..=BACKUP_COUNT).map(|i| backup_path(path, i)));
    for file in files {
        let Ok(bytes) = fs::read(&file) else { continue };
        total += bytes.len() as u64;
        if kept < max_bytes {
            let take = bytes.len().min(max_bytes - kept);
            kept += take;
            newest_first.push(bytes[bytes.len() - take..].to_vec());
        }
    }
    let mut tail: Vec<u8> = newest_first.into_iter().rev().flatten().collect();
    let truncated = total > tail.len() as u64;
    if truncated {
        // Drop the partial first line left by cutting in the middle of a file.
        if let Some(pos) = tail.iter().position(|b| *b == b'\n') {
            tail.drain(..=pos);
        }
    }
    json!({
        "path": path.to_string_lossy(),
        "content": String::from_utf8_lossy(&tail),
        "size": total,
        "truncated": truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tail_joins_rotated_files_oldest_first_and_trims_partial_line() {
        let dir = std::env::temp_dir().join(format!("prism-log-tail-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("launcher.log");

        let empty = read_tail_from(&path, 1024);
        assert_eq!(empty["content"], "");
        assert_eq!(empty["truncated"], false);

        fs::write(backup_path(&path, 2), "oldest 上上次\n").unwrap();
        fs::write(backup_path(&path, 1), "previous 上次\n").unwrap();
        fs::write(&path, "current 本次\n").unwrap();

        let all = read_tail_from(&path, 1024);
        assert_eq!(all["content"], "oldest 上上次\nprevious 上次\ncurrent 本次\n");
        assert_eq!(all["truncated"], false);
        assert_eq!(all["size"], all["content"].as_str().unwrap().len());

        // Cuts inside "previous 上次": the broken line is dropped, the rest stays whole.
        let cut = read_tail_from(&path, "current 本次\n".len() + 4);
        assert_eq!(cut["content"], "current 本次\n");
        assert_eq!(cut["truncated"], true);

        let _ = fs::remove_dir_all(&dir);
    }
}
