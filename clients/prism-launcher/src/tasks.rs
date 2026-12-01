//! Bounded process-local task history. Retry arguments never leave the Launcher.
use std::sync::{Mutex, OnceLock};
use serde_json::{Value, json};
use crate::protocol::{HostAction, current_time_millis};
const LIMIT: usize = 30;
static TASKS: OnceLock<Mutex<Vec<Entry>>> = OnceLock::new();
struct Entry { id: String, snapshot: Value, retry: Option<HostAction> }
fn entries() -> &'static Mutex<Vec<Entry>> { TASKS.get_or_init(|| Mutex::new(Vec::new())) }
fn active(status: &str) -> bool { matches!(status, "downloading" | "extracting" | "awaiting_confirm" | "placing" | "checking" | "captcha_required") }
pub fn record(kind: &str, mut task: Value) {
    let Some(id) = task["taskId"].as_str().map(str::to_string) else { return };
    if let Some(obj) = task.as_object_mut() { obj.remove("files"); }
    let Ok(mut entries) = entries().lock() else { return };
    if let Some(entry) = entries.iter_mut().find(|e| e.id == id) {
        entry.snapshot["task"] = task;
        return;
    }
    if entries.len() >= LIMIT {
        if let Some(i) = entries.iter().position(|e| !active(e.snapshot["task"]["status"].as_str().unwrap_or(""))) { entries.remove(i); }
        else { return; }
    }
    entries.push(Entry { id, snapshot: json!({"kind":kind,"startedAt":current_time_millis(),"task":task}), retry: None });
}
pub fn remember(task: &Value, action: HostAction) {
    if let Ok(mut entries) = entries().lock() {
        if let Some(entry) = entries.iter_mut().find(|e| Some(e.id.as_str()) == task["taskId"].as_str()) { entry.retry = Some(action); }
    }
}
pub fn retry(id: &str) -> Result<HostAction, String> {
    let entries = entries().lock().map_err(|_| "任务中心锁定失败")?;
    let entry = entries.iter().find(|e| e.id == id).ok_or("任务已过期或不存在")?;
    if !matches!(entry.snapshot["task"]["status"].as_str(), Some("failed" | "cancelled")) { return Err("只能重试失败或取消的任务".into()); }
    entry.retry.clone().ok_or("任务需要重新填写参数".into())
}
pub fn remove(id: &str) -> Result<(), String> {
    // Manager snapshots must be cleared first, otherwise the next poll restores the entry.
    crate::downloader::forget(id)?;
    crate::archive::forget(id)?;
    let mut entries = entries().lock().map_err(|_| "任务中心锁定失败")?;
    if let Some(index) = entries.iter().position(|entry| entry.id == id) {
        if active(entries[index].snapshot["task"]["status"].as_str().unwrap_or("")) { return Err("不能删除进行中的任务".into()); }
        entries.remove(index);
    }
    Ok(())
}
pub fn list() -> Value {
    let entries = entries().lock().unwrap_or_else(|e| e.into_inner());
    Value::Array(entries.iter().rev().map(|e| {
        let mut value = e.snapshot.clone();
        value["canRetry"] = json!(e.retry.is_some() && matches!(value["task"]["status"].as_str(), Some("failed" | "cancelled")));
        value
    }).collect())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retry_requires_terminal_status_and_keeps_arguments_private() {
        record("download", json!({"taskId":"test-task", "status":"downloading", "files":["private"]}));
        remember(&json!({"taskId":"test-task"}), HostAction::UpdateCheck);
        assert!(retry("test-task").is_err());
        record("download", json!({"taskId":"test-task", "status":"failed"}));
        assert_eq!(retry("test-task").unwrap(), HostAction::UpdateCheck);
        assert!(!list().to_string().contains("private"));
        assert!(retry("missing").is_err());
        assert!(remove("active-test-remove").is_ok());
        record("update", json!({"taskId":"remove-me", "status":"checking"}));
        assert!(remove("remove-me").is_err());
        record("update", json!({"taskId":"remove-me", "status":"failed"}));
        remember(&json!({"taskId":"remove-me"}), HostAction::UpdateCheck);
        remove("remove-me").unwrap();
        assert!(retry("remove-me").is_err());
        assert!(!list().to_string().contains("remove-me"));
        record("download", json!({"taskId":"active-test", "status":"downloading"}));
        for n in 0..60 { record("archive", json!({"taskId":format!("history-{n}"),"status":"completed"})); }
        let list = list();
        assert!(list.as_array().unwrap().len() <= LIMIT);
        assert!(list.as_array().unwrap().iter().any(|e| e["task"]["taskId"] == "active-test"));
    }
}

pub struct WorkerGuard<'a>(pub &'a std::sync::atomic::AtomicBool);
impl Drop for WorkerGuard<'_> {
    fn drop(&mut self) { self.0.store(false, std::sync::atomic::Ordering::Release); }
}
