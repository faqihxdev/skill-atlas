//! Signed in-app update checks and installation through `tauri-plugin-updater`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

const CHECK_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Default)]
pub struct PendingUpdate {
    cached: Mutex<Option<(Update, Arc<AtomicBool>)>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfoDto {
    pub version: String,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatusDto {
    pub configured: bool,
    pub current_version: String,
    pub available: Option<UpdateInfoDto>,
}

/// True only when `plugins.updater` in `tauri.conf.json` has both a non-empty signing public key
/// and at least one release endpoint URL.
pub fn is_configured_value(config: Option<&serde_json::Value>) -> bool {
    let Some(obj) = config.and_then(|v| v.as_object()) else {
        return false;
    };
    let has_pubkey = obj
        .get("pubkey")
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty());
    let has_endpoint = obj
        .get("endpoints")
        .and_then(|v| v.as_array())
        .is_some_and(|list| list.iter().any(|u| u.as_str().is_some_and(|s| !s.trim().is_empty())));
    has_pubkey && has_endpoint
}

fn is_configured(app: &AppHandle) -> bool {
    is_configured_value(app.config().plugins.0.get("updater"))
}

fn log_error(app: &AppHandle, message: &str) {
    let line = format!("updater: {message}");
    if let Ok(dir) = app.path().app_log_dir() {
        crate::sidecar::append_log(&dir.join("server.log"), line.as_bytes());
    } else {
        eprintln!("{line}");
    }
}

fn build_updater(
    app: &AppHandle,
) -> Result<(tauri_plugin_updater::Updater, Arc<AtomicBool>), String> {
    let exit_handle = app.clone();
    let exited_for_install = Arc::new(AtomicBool::new(false));
    let exited_flag = exited_for_install.clone();
    let updater = app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .on_before_exit(move || {
            exited_flag.store(true, Ordering::SeqCst);
            crate::stop_owned_sidecar(&exit_handle);
            exit_handle.cleanup_before_exit();
        })
        .build()
        .map_err(|error| {
            log_error(app, &format!("init failed: {error}"));
            "Could not initialize the updater.".to_string()
        })?;
    Ok((updater, exited_for_install))
}

fn to_info(update: &Update) -> UpdateInfoDto {
    UpdateInfoDto {
        version: update.version.clone(),
        notes: update.body.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
        pub_date: update.date.map(|d| d.to_string()),
    }
}

pub async fn check(app: &AppHandle) -> Result<UpdateStatusDto, String> {
    let current_version = app.package_info().version.to_string();
    if !is_configured(app) {
        return Ok(UpdateStatusDto {
            configured: false,
            current_version,
            available: None,
        });
    }
    let (updater, exited_flag) = build_updater(app)?;
    let found = updater.check().await.map_err(|error| {
        log_error(app, &format!("check failed: {error}"));
        "Could not check for updates. Try again later.".to_string()
    })?;
    let available = found.as_ref().map(to_info);
    if let Ok(mut guard) = app.state::<PendingUpdate>().cached.lock() {
        *guard = found.map(|update| (update, exited_flag));
    }
    Ok(UpdateStatusDto {
        configured: true,
        current_version,
        available,
    })
}

pub async fn install(app: &AppHandle) -> Result<(), String> {
    if !is_configured(app) {
        return Err("In-app updates are not configured for this build.".to_string());
    }
    let cached = app
        .state::<PendingUpdate>()
        .cached
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    let (update, exited_flag) = match cached {
        Some(pair) => pair,
        None => {
            let (updater, exited_flag) = build_updater(app)?;
            let found = updater
                .check()
                .await
                .map_err(|error| {
                    log_error(app, &format!("check failed before install: {error}"));
                    "Could not check for updates. Try again later.".to_string()
                })?
                .ok_or_else(|| "Skill Atlas is already up to date.".to_string())?;
            (found, exited_flag)
        }
    };
    if let Err(error) = update.download_and_install(|_, _| {}, || {}).await {
        log_error(app, &format!("install failed: {error}"));
        // On Windows, on_before_exit already stopped the sidecar and tore down the tray/window
        // before spawning the installer. If launching the installer failed, restart cleanly so
        // the app is never stranded invisible and disconnected.
        if exited_flag.load(Ordering::SeqCst) {
            app.request_restart();
        }
        return Err(
            "Could not install the update. Try again or download the latest installer.".to_string(),
        );
    }
    // On macOS and Linux, stop our owned sidecar cleanly and request a restart into the new bundle.
    crate::stop_owned_sidecar(app);
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn requires_both_pubkey_and_endpoint_to_report_configured() {
        assert!(!is_configured_value(None));
        assert!(!is_configured_value(Some(&json!({
            "pubkey": "",
            "endpoints": ["https://github.com/faqihxdev/skill-atlas/releases/latest/download/latest.json"]
        }))));
        assert!(!is_configured_value(Some(&json!({
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IHB1YmtleQo=",
            "endpoints": []
        }))));
        assert!(is_configured_value(Some(&json!({
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IHB1YmtleQo=",
            "endpoints": ["https://github.com/faqihxdev/skill-atlas/releases/latest/download/latest.json"]
        }))));
    }

    #[test]
    fn serializes_update_status_in_camel_case() {
        let dto = UpdateStatusDto {
            configured: true,
            current_version: "0.1.0".into(),
            available: Some(UpdateInfoDto {
                version: "0.2.0".into(),
                notes: Some("Faster scans".into()),
                pub_date: Some("2026-12-29T00:00:00Z".into()),
            }),
        };
        let encoded = serde_json::to_value(dto).unwrap();
        assert_eq!(encoded["configured"], true);
        assert_eq!(encoded["currentVersion"], "0.1.0");
        assert_eq!(encoded["available"]["version"], "0.2.0");
        assert_eq!(encoded["available"]["pubDate"], "2026-12-29T00:00:00Z");
    }
}
