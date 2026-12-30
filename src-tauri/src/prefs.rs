//! Desktop shell preferences kept inside the active Skill Atlas data folder (`desktop.json`)
//! so isolated runs using `SKILL_ATLAS_DATA` never read or overwrite the owner's settings.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

const FILE_NAME: &str = "desktop.json";
const CURRENT_VERSION: u32 = 1;
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPrefs {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub keep_in_tray: bool,
}

fn default_version() -> u32 {
    CURRENT_VERSION
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self { version: CURRENT_VERSION, keep_in_tray: false }
    }
}

/// Reads `<data_dir>/desktop.json`, falling back to defaults when missing or unreadable.
pub fn load(data_dir: &Path) -> DesktopPrefs {
    let Ok(raw) = fs::read_to_string(data_dir.join(FILE_NAME)) else {
        return DesktopPrefs::default();
    };
    let Ok(parsed) = serde_json::from_str::<DesktopPrefs>(&raw) else {
        return DesktopPrefs::default();
    };
    if parsed.version != CURRENT_VERSION {
        return DesktopPrefs::default();
    }
    parsed
}

/// Atomically writes `<data_dir>/desktop.json`.
pub fn save(data_dir: &Path, prefs: &DesktopPrefs) -> Result<(), String> {
    fs::create_dir_all(data_dir)
        .map_err(|error| format!("could not create the data folder: {error}"))?;
    let body = serde_json::to_string_pretty(&DesktopPrefs {
        version: CURRENT_VERSION,
        keep_in_tray: prefs.keep_in_tray,
    })
    .map_err(|error| format!("could not encode desktop preferences: {error}"))?;
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp = data_dir.join(format!("{FILE_NAME}.tmp.{}.{seq}", std::process::id()));
    let dest = data_dir.join(FILE_NAME);
    fs::write(&temp, format!("{body}\n"))
        .map_err(|error| format!("could not write desktop preferences: {error}"))?;
    if let Err(error) = fs::rename(&temp, &dest) {
        let _ = fs::remove_file(&temp);
        return Err(format!("could not save desktop preferences: {error}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_dir(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "skill-atlas-prefs-{label}-{}-{}",
            std::process::id(),
            TEMP_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_and_corrupt_files_fall_back_to_defaults() {
        let dir = scratch_dir("defaults");
        assert_eq!(load(&dir), DesktopPrefs::default());

        fs::write(dir.join(FILE_NAME), "{not json").unwrap();
        assert_eq!(load(&dir), DesktopPrefs::default());

        fs::write(dir.join(FILE_NAME), r#"{"version":99,"keepInTray":true}"#).unwrap();
        assert_eq!(load(&dir), DesktopPrefs::default());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_and_load_round_trip() {
        let dir = scratch_dir("roundtrip");
        let saved = DesktopPrefs { version: 1, keep_in_tray: true };
        save(&dir, &saved).unwrap();

        let raw = fs::read_to_string(dir.join(FILE_NAME)).unwrap();
        assert!(raw.contains("\"keepInTray\": true"));
        assert_eq!(load(&dir), saved);

        let updated = DesktopPrefs { version: 1, keep_in_tray: false };
        save(&dir, &updated).unwrap();
        assert_eq!(load(&dir), updated);

        let _ = fs::remove_dir_all(&dir);
    }
}
