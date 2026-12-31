#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod cli_path;
mod prefs;
mod sidecar;
mod updater;

use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, RunEvent, Url, WebviewUrl,
    WebviewWindowBuilder, WindowEvent, Wry,
};
use tauri_plugin_opener::OpenerExt;

const BRIDGE: &str = include_str!("bridge.js");
const ALLOWED_PROVIDERS: &[&str] = &["agents", "claude", "codex", "antigravity", "opencode", "cursor"];

#[derive(Clone)]
struct RuntimePaths {
    /// Executable registered for login startup; uses the outer AppImage path on Linux.
    login_exe: PathBuf,
    /// Folder next to the actual running executable, where the bundled Node sidecar sits.
    exe_dir: PathBuf,
    resources: PathBuf,
    log_file: PathBuf,
}

struct TrayItems {
    status: MenuItem<Wry>,
    quit: MenuItem<Wry>,
}

#[derive(Default)]
struct Backend {
    url: Arc<Mutex<Option<Url>>>,
    data_dir: Mutex<Option<PathBuf>>,
    paths: Mutex<Option<RuntimePaths>>,
    tray_items: Mutex<Option<TrayItems>>,
    /// Only a server this shell started. An attached server keeps running after quit.
    owned: Mutex<Option<sidecar::Sidecar>>,
    ready: AtomicBool,
    attached: AtomicBool,
    keep_in_tray: AtomicBool,
    quitting: AtomicBool,
    /// Serializes desktop autostart, CLI PATH, agent install, and server ownership changes.
    ops: Mutex<()>,
}

impl Backend {
    fn should_hide_on_close(&self) -> bool {
        self.ready.load(Ordering::SeqCst)
            && self.keep_in_tray.load(Ordering::SeqCst)
            && !self.quitting.load(Ordering::SeqCst)
    }

    fn owns_server(&self) -> bool {
        self.ready.load(Ordering::SeqCst) && !self.attached.load(Ordering::SeqCst)
    }

    fn has_owned_child(&self) -> bool {
        self.owned.lock().is_ok_and(|guard| guard.is_some())
    }

    /// True only when no owned child is held, so a recovering owned sidecar is never misclassified
    /// as an external attached server.
    fn can_attach_external(&self) -> bool {
        Self::should_attach_external(self.owns_server(), self.has_owned_child())
    }

    fn should_attach_external(owns_server: bool, has_owned_child: bool) -> bool {
        !owns_server && !has_owned_child
    }

    /// Applies an HTTP health probe for a live owned sidecar; returns `(running, tray_changed)`.
    fn sync_owned_health(&self, healthy: bool) -> (bool, bool) {
        let was_ready = self.ready.swap(healthy, Ordering::SeqCst);
        let was_attached = self.attached.swap(false, Ordering::SeqCst);
        (healthy, was_ready != healthy || was_attached)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopStateDto {
    owns_server: bool,
    server_running: bool,
    keep_in_tray: bool,
    start_at_login: bool,
    standalone_autostart: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentConnectionsDto {
    cli: cli_path::CliPathStatus,
    providers: Vec<sidecar::ProviderSkillStatus>,
}

fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    }
}

/// Test-only placement in physical pixels, e.g. `SKILL_ATLAS_WINDOW_POS=-2400,800`.
fn pair_from_env(name: &str) -> Option<(i32, i32)> {
    let raw = std::env::var(name).ok()?;
    let mut parts = raw.split(',').map(|part| part.trim().parse::<i32>());
    match (parts.next(), parts.next(), parts.next()) {
        (Some(Ok(a)), Some(Ok(b)), None) => Some((a, b)),
        _ => None,
    }
}

fn focus(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn server_url(app: &AppHandle) -> Option<Url> {
    app.state::<Backend>().url.lock().ok()?.clone()
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port() == b.port()
}

fn update_tray_chrome(app: &AppHandle) {
    let backend = app.state::<Backend>();
    let (tip, status_label, quit_label) = if !backend.ready.load(Ordering::SeqCst) {
        ("Skill Atlas (Local server stopped)", "Local server stopped", "Quit")
    } else if backend.attached.load(Ordering::SeqCst) {
        (
            "Skill Atlas (Connected to a separate server · Quit closes this window)",
            "Connected to separate server",
            "Quit window",
        )
    } else if backend.keep_in_tray.load(Ordering::SeqCst) {
        (
            "Skill Atlas (Running in tray · Quit stops the local server)",
            "Running in tray",
            "Quit and stop server",
        )
    } else {
        ("Skill Atlas (Quit stops the local server)", "Running in this app", "Quit and stop server")
    };
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(tip));
    }
    if let Ok(guard) = backend.tray_items.lock() {
        if let Some(items) = guard.as_ref() {
            let _ = items.status.set_text(status_label);
            let _ = items.quit.set_text(quit_label);
        }
    };
}

fn show_failure(app: &AppHandle, message: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let text = serde_json::to_string(&format!("Skill Atlas could not start: {message}."))
            .unwrap_or_default();
        let _ = window.eval(format!("document.querySelector('p').textContent = {text}"));
    }
    focus(app);
}

fn runtime_context(app: &AppHandle) -> Result<(RuntimePaths, PathBuf), String> {
    let backend = app.state::<Backend>();
    let paths = backend
        .paths
        .lock()
        .map_err(|_| "desktop state lock failed".to_string())?
        .clone()
        .ok_or_else(|| "Skill Atlas is still starting".to_string())?;
    let data_dir = backend
        .data_dir
        .lock()
        .map_err(|_| "desktop state lock failed".to_string())?
        .clone()
        .ok_or_else(|| "Skill Atlas is still starting".to_string())?;
    Ok((paths, data_dir))
}

fn sync_server_liveness(app: &AppHandle) -> bool {
    let backend = app.state::<Backend>();
    let mut owned_alive = false;
    let mut owned_died = false;
    if let Ok(mut guard) = backend.owned.lock() {
        if let Some(child) = guard.as_mut() {
            if child.is_alive() {
                owned_alive = true;
            } else {
                guard.take();
                owned_died = true;
            }
        }
    }
    if owned_alive {
        let healthy = server_url(app).is_some_and(|url| sidecar::health_ok(url.as_str()));
        let (running, changed) = backend.sync_owned_health(healthy);
        if changed {
            update_tray_chrome(app);
        }
        return running;
    }
    if owned_died {
        backend.ready.store(false, Ordering::SeqCst);
        backend.attached.store(false, Ordering::SeqCst);
        update_tray_chrome(app);
        return false;
    }
    if backend.attached.load(Ordering::SeqCst) {
        let alive = server_url(app).is_some_and(|url| sidecar::health_ok(url.as_str()));
        let was_ready = backend.ready.swap(alive, Ordering::SeqCst);
        // Keep `attached` set across transient outages (such as `autostart restart`) so recovery
        // notices as soon as the external server answers again.
        if was_ready != alive {
            update_tray_chrome(app);
        }
        return alive;
    }
    backend.ready.load(Ordering::SeqCst)
}

fn collect_desktop_state(app: &AppHandle) -> Result<DesktopStateDto, String> {
    let (paths, data_dir) = runtime_context(app)?;
    let task_name = autostart::standalone_task_name()?;
    let start_at_login = autostart::is_enabled()?;
    let standalone_autostart = sidecar::standalone_autostart_installed(
        &paths.exe_dir,
        &paths.resources,
        &data_dir,
        &task_name,
        &paths.log_file,
    )?;
    let server_running = sync_server_liveness(app);
    let backend = app.state::<Backend>();
    Ok(DesktopStateDto {
        owns_server: backend.owns_server(),
        server_running,
        keep_in_tray: backend.keep_in_tray.load(Ordering::SeqCst),
        start_at_login,
        standalone_autostart,
    })
}

fn collect_agent_connections(app: &AppHandle) -> Result<AgentConnectionsDto, String> {
    let (paths, _) = runtime_context(app)?;
    let cli = cli_path::status(&paths.exe_dir)?;
    let providers = sidecar::skill_status(&paths.exe_dir, &paths.resources, &paths.log_file)?;
    Ok(AgentConnectionsDto { cli, providers })
}

fn validate_provider<'a>(provider: &'a str, allow_all: bool) -> Result<&'a str, String> {
    if allow_all && provider == "all" {
        return Ok("all");
    }
    ALLOWED_PROVIDERS
        .iter()
        .copied()
        .find(|allowed| *allowed == provider)
        .ok_or_else(|| "Unsupported agent name.".to_string())
}

fn rollback_tray_login(
    app: &AppHandle,
    data_dir: &std::path::Path,
    prev_keep_in_tray: bool,
    was_login_enabled: bool,
) {
    if !was_login_enabled {
        let _ = autostart::disable();
    }
    let backend = app.state::<Backend>();
    if backend.keep_in_tray.load(Ordering::SeqCst) != prev_keep_in_tray {
        let _ = prefs::save(
            data_dir,
            &prefs::DesktopPrefs { version: 1, keep_in_tray: prev_keep_in_tray },
        );
        backend.keep_in_tray.store(prev_keep_in_tray, Ordering::SeqCst);
        update_tray_chrome(app);
    }
}

fn enable_tray_and_login(
    app: &AppHandle,
    paths: &RuntimePaths,
    data_dir: &std::path::Path,
) -> Result<(bool, bool), String> {
    let backend = app.state::<Backend>();
    let prev_keep_in_tray = backend.keep_in_tray.load(Ordering::SeqCst);
    let was_login_enabled = autostart::is_enabled()?;
    autostart::enable(&paths.login_exe)?;
    if !prev_keep_in_tray {
        if let Err(error) =
            prefs::save(data_dir, &prefs::DesktopPrefs { version: 1, keep_in_tray: true })
        {
            if !was_login_enabled {
                let _ = autostart::disable();
            }
            return Err(error);
        }
        backend.keep_in_tray.store(true, Ordering::SeqCst);
        update_tray_chrome(app);
    }
    Ok((prev_keep_in_tray, was_login_enabled))
}

fn spawn_owned_sidecar(app: &AppHandle, paths: &RuntimePaths) -> Result<(), String> {
    let backend = app.state::<Backend>();
    let started = sidecar::start(&paths.exe_dir, &paths.resources, &paths.log_file, false);
    let started = match started {
        Ok((child, sidecar::Ready::Failed(_))) => {
            child.stop();
            std::thread::sleep(Duration::from_millis(300));
            sidecar::start(&paths.exe_dir, &paths.resources, &paths.log_file, false)
        }
        other => other,
    };

    let mark_stopped = || {
        backend.ready.store(false, Ordering::SeqCst);
        backend.attached.store(false, Ordering::SeqCst);
        update_tray_chrome(app);
    };

    let (child, ready) = match started {
        Ok(pair) => pair,
        Err(error) => {
            mark_stopped();
            return Err(error);
        }
    };

    match ready {
        sidecar::Ready::Listening { url, data_dir: _, attached } => {
            if attached {
                child.stop();
                mark_stopped();
                return Err("Another Skill Atlas server is still serving this data folder.".into());
            }
            let Ok(parsed) = Url::parse(&url) else {
                child.stop();
                mark_stopped();
                return Err("the local server sent an unreadable address".into());
            };
            let old_url = server_url(app);
            if let Ok(mut guard) = backend.url.lock() {
                *guard = Some(parsed.clone());
            }
            if let Ok(mut guard) = backend.owned.lock() {
                if let Some(prev) = guard.replace(child) {
                    prev.stop();
                }
            }
            backend.attached.store(false, Ordering::SeqCst);
            backend.ready.store(true, Ordering::SeqCst);
            update_tray_chrome(app);

            if old_url.as_ref().is_none_or(|prev| !same_origin(prev, &parsed)) {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.navigate(parsed);
                }
            }
            Ok(())
        }
        sidecar::Ready::Failed(message) => {
            child.stop();
            mark_stopped();
            Err(message)
        }
    }
}

#[tauri::command]
async fn desktop_state(app: AppHandle) -> Result<DesktopStateDto, String> {
    tauri::async_runtime::spawn_blocking(move || collect_desktop_state(&app))
        .await
        .map_err(|error| format!("could not read desktop settings: {error}"))?
}

#[tauri::command]
async fn set_keep_in_tray(app: AppHandle, enabled: bool) -> Result<DesktopStateDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let backend = app.state::<Backend>();
        let _guard = backend.ops.lock().map_err(|_| "desktop settings busy".to_string())?;
        let (_, data_dir) = runtime_context(&app)?;
        prefs::save(&data_dir, &prefs::DesktopPrefs { version: 1, keep_in_tray: enabled })?;
        backend.keep_in_tray.store(enabled, Ordering::SeqCst);
        update_tray_chrome(&app);
        collect_desktop_state(&app)
    })
    .await
    .map_err(|error| format!("could not update tray setting: {error}"))?
}

#[tauri::command]
async fn set_start_at_login(app: AppHandle, enabled: bool) -> Result<DesktopStateDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let backend = app.state::<Backend>();
        let _guard = backend.ops.lock().map_err(|_| "desktop settings busy".to_string())?;
        let (paths, data_dir) = runtime_context(&app)?;
        let task_name = autostart::standalone_task_name()?;

        if enabled {
            let standalone = sidecar::standalone_autostart_installed(
                &paths.exe_dir,
                &paths.resources,
                &data_dir,
                &task_name,
                &paths.log_file,
            )?;
            if standalone && !backend.owns_server() && !backend.has_owned_child() {
                return Err(
                    "Skill Atlas is running from a separate login task. Use Switch to tray app instead."
                        .into(),
                );
            }
            let (prev_keep_in_tray, was_login_enabled) =
                enable_tray_and_login(&app, &paths, &data_dir)?;
            if standalone {
                if let Err(error) = sidecar::remove_standalone_autostart(
                    &paths.exe_dir,
                    &paths.resources,
                    &data_dir,
                    &task_name,
                    true,
                    &paths.log_file,
                ) {
                    rollback_tray_login(&app, &data_dir, prev_keep_in_tray, was_login_enabled);
                    return Err(error);
                }
            }
        } else {
            autostart::disable()?;
        }

        collect_desktop_state(&app)
    })
    .await
    .map_err(|error| format!("could not update login startup: {error}"))?
}

/// Starts or restarts only the owned local server, without altering tray or login settings.
#[tauri::command]
async fn start_local_server(app: AppHandle) -> Result<DesktopStateDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let backend = app.state::<Backend>();
        let _guard = backend.ops.lock().map_err(|_| "desktop settings busy".to_string())?;
        let (paths, _) = runtime_context(&app)?;
        // Never kill a healthy owned server or spawn `--no-attach` while a healthy external server answers.
        if sync_server_liveness(&app)
            && server_url(&app).is_some_and(|url| sidecar::health_ok(url.as_str()))
        {
            return collect_desktop_state(&app);
        }
        if backend.can_attach_external()
            && server_url(&app).is_some_and(|url| sidecar::health_ok(url.as_str()))
        {
            backend.attached.store(true, Ordering::SeqCst);
            backend.ready.store(true, Ordering::SeqCst);
            update_tray_chrome(&app);
            return collect_desktop_state(&app);
        }
        if let Some(prev) = backend.owned.lock().ok().and_then(|mut guard| guard.take()) {
            prev.stop();
        }
        spawn_owned_sidecar(&app, &paths)?;
        collect_desktop_state(&app)
    })
    .await
    .map_err(|error| format!("could not start the local server: {error}"))?
}

#[tauri::command]
async fn switch_to_tray_owner(app: AppHandle) -> Result<DesktopStateDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let backend = app.state::<Backend>();
        let _guard = backend.ops.lock().map_err(|_| "desktop settings busy".to_string())?;
        let (paths, data_dir) = runtime_context(&app)?;
        let task_name = autostart::standalone_task_name()?;
        let standalone = sidecar::standalone_autostart_installed(
            &paths.exe_dir,
            &paths.resources,
            &data_dir,
            &task_name,
            &paths.log_file,
        )?;
        sync_server_liveness(&app);

        if backend.owns_server() {
            let (prev_keep_in_tray, was_login_enabled) =
                enable_tray_and_login(&app, &paths, &data_dir)?;
            if standalone {
                if let Err(error) = sidecar::remove_standalone_autostart(
                    &paths.exe_dir,
                    &paths.resources,
                    &data_dir,
                    &task_name,
                    true,
                    &paths.log_file,
                ) {
                    rollback_tray_login(&app, &data_dir, prev_keep_in_tray, was_login_enabled);
                    return Err(error);
                }
            }
            return collect_desktop_state(&app);
        }

        let server_was_running = backend.ready.load(Ordering::SeqCst);
        if server_was_running && !standalone {
            return Err(
                "No separate login task was found. Stop the other Skill Atlas server first.".into(),
            );
        }

        let (prev_keep_in_tray, was_login_enabled) =
            enable_tray_and_login(&app, &paths, &data_dir)?;

        let mut removal_warning: Option<String> = None;
        if standalone {
            let prev_url = server_url(&app);
            if let Err(error) = sidecar::remove_standalone_autostart(
                &paths.exe_dir,
                &paths.resources,
                &data_dir,
                &task_name,
                !server_was_running,
                &paths.log_file,
            ) {
                let still_alive = server_was_running
                    && prev_url.as_ref().is_some_and(|url| sidecar::health_ok(url.as_str()));
                if still_alive {
                    rollback_tray_login(&app, &data_dir, prev_keep_in_tray, was_login_enabled);
                    return Err(error);
                }
                if !was_login_enabled {
                    let _ = autostart::disable();
                }
                removal_warning = Some(error);
            } else if server_was_running {
                std::thread::sleep(Duration::from_millis(150));
            }
        }

        if let Some(prev) = backend.owned.lock().ok().and_then(|mut guard| guard.take()) {
            prev.stop();
        }
        spawn_owned_sidecar(&app, &paths)?;
        if let Some(error) = removal_warning {
            return Err(format!(
                "Skill Atlas started its own server, but the old login task could not be removed: {error}"
            ));
        }
        collect_desktop_state(&app)
    })
    .await
    .map_err(|error| format!("could not switch to tray app: {error}"))?
}

#[tauri::command]
async fn agent_connections(app: AppHandle) -> Result<AgentConnectionsDto, String> {
    tauri::async_runtime::spawn_blocking(move || collect_agent_connections(&app))
        .await
        .map_err(|error| format!("could not inspect agent connections: {error}"))?
}

#[tauri::command]
async fn connect_agent(
    app: AppHandle,
    provider: String,
    force: Option<bool>,
) -> Result<AgentConnectionsDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let backend = app.state::<Backend>();
        let _guard = backend.ops.lock().map_err(|_| "desktop settings busy".to_string())?;
        let allowed = validate_provider(&provider, true)?;
        let (paths, _) = runtime_context(&app)?;
        sidecar::install_agent_skill(
            &paths.exe_dir,
            &paths.resources,
            allowed,
            force.unwrap_or(false),
            &paths.log_file,
        )?;
        collect_agent_connections(&app)
    })
    .await
    .map_err(|error| format!("could not connect agent: {error}"))?
}

#[tauri::command]
async fn disconnect_agent(app: AppHandle, provider: String) -> Result<AgentConnectionsDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let backend = app.state::<Backend>();
        let _guard = backend.ops.lock().map_err(|_| "desktop settings busy".to_string())?;
        let allowed = validate_provider(&provider, false)?;
        let (paths, _) = runtime_context(&app)?;
        sidecar::uninstall_agent_skill(&paths.exe_dir, &paths.resources, allowed, &paths.log_file)?;
        collect_agent_connections(&app)
    })
    .await
    .map_err(|error| format!("could not disconnect agent: {error}"))?
}

#[tauri::command]
async fn set_cli_in_path(app: AppHandle, enabled: bool) -> Result<AgentConnectionsDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let backend = app.state::<Backend>();
        let _guard = backend.ops.lock().map_err(|_| "desktop settings busy".to_string())?;
        let (paths, _) = runtime_context(&app)?;
        if enabled {
            cli_path::install(&paths.exe_dir, &paths.resources)?;
        } else {
            cli_path::remove(&paths.exe_dir)?;
        }
        collect_agent_connections(&app)
    })
    .await
    .map_err(|error| format!("could not update CLI command: {error}"))?
}

fn build_window(
    app: &AppHandle,
    url: Arc<Mutex<Option<Url>>>,
    start_minimized: bool,
) -> tauri::Result<()> {
    let placed = pair_from_env("SKILL_ATLAS_WINDOW_POS");
    let opener = app.clone();
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Skill Atlas")
        .inner_size(1280.0, 840.0)
        .min_inner_size(800.0, 520.0)
        .initialization_script(BRIDGE.replace("__PLATFORM__", platform()))
        .visible(!start_minimized && placed.is_none())
        .on_navigation(move |target| {
            let server = url.lock().ok().and_then(|guard| guard.clone());
            let local = matches!(target.scheme(), "tauri")
                || target.host_str() == Some("tauri.localhost");
            if local || server.is_some_and(|server| same_origin(&server, target)) {
                return true;
            }
            if matches!(target.scheme(), "http" | "https") {
                let _ = opener.opener().open_url(target.as_str(), None::<&str>);
            }
            false
        });
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Undecorated with a shadow keeps Windows 11's rounded corners and resize border.
        builder = builder.decorations(false).shadow(true);
    }
    if placed.is_none() {
        builder = builder.center();
    }
    let window = builder.build()?;
    let app_for_close = app.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            let backend = app_for_close.state::<Backend>();
            if backend.should_hide_on_close() {
                api.prevent_close();
                if let Some(win) = app_for_close.get_webview_window("main") {
                    let _ = win.hide();
                }
            }
        }
    });
    if let Some((x, y)) = placed {
        window.set_position(PhysicalPosition::new(x, y))?;
        if let Some((width, height)) = pair_from_env("SKILL_ATLAS_WINDOW_SIZE") {
            window.set_size(PhysicalSize::new(width.max(1) as u32, height.max(1) as u32))?;
        }
        if !start_minimized {
            window.show()?;
        }
    }
    Ok(())
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", "Starting…", false, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "Open Skill Atlas", true, None::<&str>)?;
    let browser = MenuItem::with_id(app, "browser", "Open in browser", true, None::<&str>)?;
    let rescan = MenuItem::with_id(app, "rescan", "Rescan", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&status, &sep1, &open, &browser, &rescan, &sep2, &quit])?;
    if let Ok(mut guard) = app.state::<Backend>().tray_items.lock() {
        *guard = Some(TrayItems { status, quit });
    }
    // On Windows left-click restores the window; macOS opens the menu bar menu and Linux uses the menu.
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("Skill Atlas")
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                focus(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => focus(app),
            "browser" => {
                if let Some(url) = server_url(app) {
                    let _ = app.opener().open_url(url.as_str(), None::<&str>);
                }
            }
            "rescan" => {
                if let Some(url) = server_url(app) {
                    std::thread::spawn(move || sidecar::rescan(url.as_str()));
                }
            }
            "quit" => {
                app.state::<Backend>().quitting.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

fn start_backend(app: AppHandle) {
    let started = (|| -> Result<_, String> {
        let exe = std::env::current_exe().map_err(|error| error.to_string())?;
        #[cfg(target_os = "linux")]
        let login_exe = tauri::process::current_binary(&app.env()).unwrap_or_else(|_| exe.clone());
        #[cfg(not(target_os = "linux"))]
        let login_exe = exe.clone();
        let exe_dir = exe.parent().ok_or("no executable folder")?.to_path_buf();
        let resources = app.path().resource_dir().map_err(|error| error.to_string())?;
        let log_file = app
            .path()
            .app_log_dir()
            .map_err(|error| error.to_string())?
            .join("server.log");
        let paths = RuntimePaths {
            login_exe,
            exe_dir: exe_dir.clone(),
            resources: resources.clone(),
            log_file: log_file.clone(),
        };
        if let Ok(mut guard) = app.state::<Backend>().paths.lock() {
            *guard = Some(paths);
        }
        sidecar::start(&exe_dir, &resources, &log_file, true)
    })();
    match started {
        Ok((child, sidecar::Ready::Listening { url, data_dir, attached })) => {
            let Ok(parsed) = Url::parse(&url) else {
                child.stop();
                show_failure(&app, "the server sent an unreadable address");
                return;
            };
            let backend = app.state::<Backend>();
            if let Ok(mut guard) = backend.url.lock() {
                *guard = Some(parsed.clone());
            }
            if !data_dir.is_empty() {
                let dir = PathBuf::from(&data_dir);
                let loaded = prefs::load(&dir);
                backend.keep_in_tray.store(loaded.keep_in_tray, Ordering::SeqCst);
                if let Ok(mut guard) = backend.data_dir.lock() {
                    *guard = Some(dir);
                }
            }
            backend.attached.store(attached, Ordering::SeqCst);
            backend.ready.store(true, Ordering::SeqCst);
            if attached {
                // The CLI exits after reporting the running server; nothing here to stop later.
                child.stop();
            } else if let Ok(mut guard) = backend.owned.lock() {
                *guard = Some(child);
            }
            update_tray_chrome(&app);
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.navigate(parsed);
            }
        }
        Ok((child, sidecar::Ready::Failed(message))) => {
            child.stop();
            show_failure(&app, &message);
        }
        Err(message) => show_failure(&app, &message),
    }
}

pub(crate) fn stop_owned_sidecar(app: &AppHandle) {
    let owned = app.state::<Backend>().owned.lock().ok().and_then(|mut guard| guard.take());
    if let Some(sidecar) = owned {
        sidecar.stop();
    }
}

#[tauri::command]
async fn check_for_update(app: AppHandle) -> Result<updater::UpdateStatusDto, String> {
    updater::check(&app).await
}

#[tauri::command]
async fn install_update(app: AppHandle) -> Result<(), String> {
    updater::install(&app).await
}

const UNINSTALL_CLEANUP_ARG: &str = "--uninstall-cleanup";

fn main() {
    if std::env::args().any(|arg| arg == UNINSTALL_CLEANUP_ARG) {
        let result = std::env::current_exe()
            .map_err(|error| format!("could not resolve executable path: {error}"))
            .and_then(|exe| {
                let exe_dir = exe.parent().ok_or_else(|| "no executable folder".to_string())?;
                cli_path::uninstall_cleanup(exe_dir)
            });
        if let Err(error) = result {
            eprintln!("skill-atlas uninstall cleanup failed: {error}");
            std::process::exit(1);
        }
        return;
    }
    let start_minimized = std::env::args().any(|arg| arg == autostart::MINIMIZED_ARG);
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if !argv.iter().any(|arg| arg == autostart::MINIMIZED_ARG) {
                focus(app);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Backend::default())
        .manage(updater::PendingUpdate::default())
        .invoke_handler(tauri::generate_handler![
            desktop_state,
            set_keep_in_tray,
            set_start_at_login,
            switch_to_tray_owner,
            start_local_server,
            agent_connections,
            connect_agent,
            disconnect_agent,
            set_cli_in_path,
            check_for_update,
            install_update,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let url = handle.state::<Backend>().url.clone();
            build_window(&handle, url, start_minimized)?;
            build_tray(&handle)?;
            std::thread::spawn(move || start_backend(handle));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Skill Atlas could not create its window")
        .run(|app, event| match event {
            RunEvent::Exit => stop_owned_sidecar(app),
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => focus(app),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owned_liveness_reflects_health_and_tray_transitions() {
        let backend = Backend::default();
        backend.keep_in_tray.store(true, Ordering::SeqCst);

        // Initial healthy probe marks server ready and requests tray chrome update.
        assert_eq!(backend.sync_owned_health(true), (true, true));
        assert!(backend.owns_server());
        assert!(backend.should_hide_on_close());

        // Repeated healthy probe keeps state with no redundant tray update.
        assert_eq!(backend.sync_owned_health(true), (true, false));

        // Hung (alive but unresponsive) owned server flips ready off and updates tray chrome.
        assert_eq!(backend.sync_owned_health(false), (false, true));
        assert!(!backend.owns_server());
        assert!(!backend.should_hide_on_close());

        // Subsequent failed polls do not churn tray chrome.
        assert_eq!(backend.sync_owned_health(false), (false, false));

        // If the server recovers on its own, ownership and readiness return cleanly.
        assert_eq!(backend.sync_owned_health(true), (true, true));
        assert!(backend.owns_server());
        assert!(backend.should_hide_on_close());

        // If `attached` was ever set while an owned child existed, syncing owned health clears it.
        backend.attached.store(true, Ordering::SeqCst);
        assert_eq!(backend.sync_owned_health(true), (true, true));
        assert!(!backend.attached.load(Ordering::SeqCst));
        assert!(backend.owns_server());
    }

    #[test]
    fn held_owned_child_never_falls_into_external_attach_even_when_unready() {
        assert!(!Backend::should_attach_external(false, true));
        assert!(!Backend::should_attach_external(true, true));
        assert!(!Backend::should_attach_external(true, false));
        assert!(Backend::should_attach_external(false, false));

        let backend = Backend::default();
        assert!(backend.can_attach_external());
        backend.ready.store(true, Ordering::SeqCst);
        assert!(!backend.can_attach_external());
    }
}
