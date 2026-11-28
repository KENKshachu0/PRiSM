//! Fail closed when maintenance state is unreadable: never start a game unexpectedly.
use std::{fs, io::Write, path::PathBuf};
pub struct Maintenance { path: PathBuf, pub enabled: bool }
impl Maintenance {
    pub fn load(path: PathBuf) -> Self {
        let enabled = match fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str::<bool>(&raw).unwrap_or(true),
            Err(e) => e.kind() != std::io::ErrorKind::NotFound,
        };
        Self { path, enabled }
    }
    pub fn set(&mut self, enabled: bool) -> Result<(), String> {
        if let Some(parent) = self.path.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
        let temp = self.path.with_extension("maintenance.tmp");
        let mut file = fs::File::create(&temp).map_err(|e| e.to_string())?;
        file.write_all(if enabled { b"true" } else { b"false" }).and_then(|_| file.sync_all()).map_err(|e| e.to_string())?;
        drop(file);
        fs::rename(&temp, &self.path).map_err(|e| e.to_string())?;
        self.enabled = enabled;
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn survives_restart_and_invalid_state_stays_in_maintenance() {
        let dir = std::env::temp_dir().join(format!("prism-maintenance-{}", std::process::id()));
        let path = dir.join("state.json");
        let mut state = Maintenance::load(path.clone());
        assert!(!state.enabled);
        state.set(true).unwrap();
        assert!(Maintenance::load(path.clone()).enabled);
        state.set(false).unwrap();
        assert!(!Maintenance::load(path.clone()).enabled);
        fs::write(&path, "broken").unwrap();
        assert!(Maintenance::load(path).enabled);
        fs::remove_dir_all(dir).unwrap();
    }
}
