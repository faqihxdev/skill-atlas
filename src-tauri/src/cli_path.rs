//! Installs or removes a user-level `skill-atlas` CLI launcher shim backed by the desktop app's
//! bundled Node sidecar and `cli.mjs`, so external terminal agents can run `skill-atlas` without
//! a separate npm install.

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

const CMD_MARKER: &str = ":: skill-atlas-managed-launcher";
const SH_MARKER: &str = "# skill-atlas-managed-launcher";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliPathStatus {
    pub installed: bool,
    pub on_path: bool,
    pub command_path: String,
}

fn node_exe_path(exe_dir: &Path) -> PathBuf {
    if cfg!(windows) {
        exe_dir.join("skill-atlas-node.exe")
    } else {
        exe_dir.join("skill-atlas-node")
    }
}

fn cli_mjs_path(resources: &Path) -> PathBuf {
    resources.join("cli.mjs")
}

fn check_safe_path(path: &Path) -> Result<&str, String> {
    let raw = path
        .to_str()
        .ok_or_else(|| "the application path is not valid UTF-8".to_string())?;
    if raw.is_empty() || raw.contains(['"', '\r', '\n', '\0']) {
        return Err("the application path contains unsupported characters".into());
    }
    Ok(raw)
}

fn strip_win_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(raw) = path.to_str() {
            if let Some(stripped) = raw.strip_prefix(r"\\?\") {
                return PathBuf::from(stripped);
            }
        }
    }
    path.to_path_buf()
}

fn same_path(a: &Path, b: &Path) -> bool {
    let a = strip_win_prefix(a);
    let b = strip_win_prefix(b);
    if cfg!(windows) {
        a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())
    } else {
        a == b
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn windows_cmd_shim(bin_dir: &Path, node_exe: &Path, cli_mjs: &Path) -> Result<String, String> {
    let node_clean = strip_win_prefix(node_exe);
    let cli_clean = strip_win_prefix(cli_mjs);
    let bin_clean = strip_win_prefix(bin_dir);
    let relative = node_clean.parent().zip(cli_clean.parent()).is_some_and(|(np, cp)| {
        bin_clean
            .parent()
            .is_some_and(|bp| same_path(bp, np) && same_path(bp, cp))
    });
    if relative {
        // `%~dp0` avoids OEM code page corruption on non-ASCII user paths and `%` expansion.
        let node_name = node_clean
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("invalid sidecar filename")?;
        let cli_name = cli_clean
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or("invalid CLI filename")?;
        return Ok(format!(
            "@echo off\r\n{CMD_MARKER}\r\n\"%~dp0..\\{node_name}\" \"%~dp0..\\{cli_name}\" %*\r\n"
        ));
    }
    let node = check_safe_path(&node_clean)?.replace('%', "%%");
    let cli = check_safe_path(&cli_clean)?.replace('%', "%%");
    Ok(format!("@echo off\r\n{CMD_MARKER}\r\n\"{node}\" \"{cli}\" %*\r\n"))
}

pub fn posix_sh_shim(node_exe: &Path, cli_mjs: &Path) -> Result<String, String> {
    let escape = |value: &str| value.replace('\'', "'\\''");
    let node = escape(check_safe_path(node_exe)?);
    let cli = escape(check_safe_path(cli_mjs)?);
    Ok(format!("#!/usr/bin/env sh\n{SH_MARKER}\nexec '{node}' '{cli}' \"$@\"\n"))
}

/// Pure PATH-entry add/remove helper (case-insensitive on Windows).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn update_path_list(current: &str, dir: &str, add: bool, case_insensitive: bool) -> String {
    let sep = if case_insensitive { ';' } else { ':' };
    let norm = |value: &str| -> String {
        let trimmed = value.trim().trim_end_matches(['\\', '/']);
        if case_insensitive {
            trimmed.to_ascii_lowercase()
        } else {
            trimmed.to_string()
        }
    };
    let target = norm(dir);
    let mut kept: Vec<String> = current
        .split(sep)
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .filter(|entry| norm(entry) != target)
        .map(str::to_string)
        .collect();
    if add && !target.is_empty() {
        kept.push(dir.trim().to_string());
    }
    kept.join(&sep.to_string())
}

pub fn path_contains(path_env: &str, dir: &str, case_insensitive: bool) -> bool {
    let sep = if case_insensitive { ';' } else { ':' };
    let norm = |value: &str| -> String {
        let trimmed = value.trim().trim_end_matches(['\\', '/']);
        if case_insensitive {
            trimmed.to_ascii_lowercase()
        } else {
            trimmed.to_string()
        }
    };
    let target = norm(dir);
    !target.is_empty() && path_env.split(sep).any(|entry| norm(entry) == target)
}

/// True only when `path` is a regular file (never a symlink) containing `marker`.
fn is_managed_launcher(path: &Path, marker: &str) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return false;
    }
    fs::read_to_string(path).is_ok_and(|content| content.lines().any(|line| line.trim() == marker))
}

fn ensure_can_write_launcher(path: &Path, marker: &str) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("could not inspect existing launcher: {error}")),
        Ok(_) if is_managed_launcher(path, marker) => Ok(()),
        Ok(_) => Err(format!(
            "Another skill-atlas command already exists at {}, so Skill Atlas left it untouched.",
            path.display()
        )),
    }
}

fn write_file_atomic(target: &Path, content: &str, executable: bool) -> Result<(), String> {
    let parent = target.parent().ok_or("launcher path has no parent directory")?;
    let name = target.file_name().and_then(|n| n.to_str()).unwrap_or("skill-atlas");
    let tmp = parent.join(format!(".{name}.tmp.{}", std::process::id()));
    fs::write(&tmp, content).map_err(|error| format!("could not write launcher: {error}"))?;
    #[cfg(unix)]
    if executable {
        use std::os::unix::fs::PermissionsExt;
        if let Err(error) = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755)) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("could not mark launcher executable: {error}"));
        }
    }
    #[cfg(not(unix))]
    let _ = executable;
    if let Err(error) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("could not install launcher: {error}"));
    }
    Ok(())
}

#[cfg(debug_assertions)]
fn test_bin_dir() -> Option<PathBuf> {
    std::env::var("SKILL_ATLAS_TEST_CLI_BIN_DIR")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

#[cfg(not(debug_assertions))]
fn test_bin_dir() -> Option<PathBuf> {
    None
}

#[cfg(windows)]
fn is_dir_writable(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".skill-atlas-write-probe.{}", std::process::id()));
    match fs::write(&probe, b"") {
        Ok(()) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

#[cfg(windows)]
fn candidate_bin_dirs(exe_dir: &Path) -> Vec<PathBuf> {
    if let Some(custom) = test_bin_dir() {
        return vec![custom];
    }
    let sibling = strip_win_prefix(exe_dir).join("bin");
    let mut dirs = vec![sibling.clone()];
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let fallback = PathBuf::from(local).join("Skill Atlas").join("bin");
        if !same_path(&fallback, &sibling) {
            dirs.push(fallback);
        }
    }
    dirs
}

#[cfg(windows)]
fn bin_dir(exe_dir: &Path, create_if_needed: bool) -> PathBuf {
    let candidates = candidate_bin_dirs(exe_dir);
    for candidate in &candidates {
        if is_managed_launcher(&candidate.join("skill-atlas.cmd"), CMD_MARKER) {
            return candidate.clone();
        }
    }
    if create_if_needed {
        for candidate in &candidates {
            if is_dir_writable(candidate) {
                return candidate.clone();
            }
        }
    }
    candidates.into_iter().next().unwrap_or_else(|| exe_dir.join("bin"))
}

#[cfg(windows)]
mod win_env {
    use super::{path_contains, update_path_list};
    use std::io;
    use std::path::PathBuf;
    use winreg::enums::{RegType, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_EXPAND_SZ, REG_SZ};
    use winreg::types::{FromRegValue, ToRegValue};
    use winreg::{RegKey, RegValue};

    const HWND_BROADCAST: isize = 0xffff;
    const WM_SETTINGCHANGE: u32 = 0x001A;
    const SMTO_ABORTIFHUNG: u32 = 0x0002;

    extern "system" {
        fn SendMessageTimeoutW(
            h_wnd: isize,
            msg: u32,
            w_param: usize,
            l_param: *const u16,
            fu_flags: u32,
            u_timeout: u32,
            lpdw_result: *mut usize,
        ) -> isize;
    }

    pub fn broadcast_environment_change() {
        let mut wide: Vec<u16> = "Environment".encode_utf16().collect();
        wide.push(0);
        let mut result: usize = 0;
        // SAFETY: `wide` is NUL-terminated UTF-16; `result` is a valid aligned pointer.
        unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                0,
                wide.as_ptr(),
                SMTO_ABORTIFHUNG,
                1000,
                &mut result,
            );
        }
    }

    /// Reads `Path` from `env_key` preserving its exact `RegType` and full UTF-16 Unicode.
    /// Only `NotFound` maps to `Ok(None)`; any other registry error fails closed.
    pub fn read_path_from_key(env_key: &RegKey) -> Result<Option<(String, RegType)>, String> {
        match env_key.get_raw_value("Path") {
            Ok(raw) => {
                let text = String::from_reg_value(&raw)
                    .map_err(|error| format!("could not decode user PATH value: {error}"))?;
                Ok(Some((text, raw.vtype)))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("could not read user PATH from registry: {error}")),
        }
    }

    pub fn write_path_to_key(
        env_key: &RegKey,
        next_value: &str,
        vtype: RegType,
    ) -> Result<(), String> {
        let target_type = match vtype {
            REG_SZ => REG_SZ,
            _ => REG_EXPAND_SZ,
        };
        let encoded = next_value.to_reg_value();
        let typed = RegValue { bytes: encoded.bytes, vtype: target_type };
        env_key
            .set_raw_value("Path", &typed)
            .map_err(|error| format!("could not save user PATH to registry: {error}"))
    }

    pub fn update_key_path(env_key: &RegKey, dir: &str, add: bool) -> Result<bool, String> {
        let existing = read_path_from_key(env_key)?;
        let (current, vtype) = match existing {
            Some(pair) => pair,
            None => (String::new(), REG_EXPAND_SZ),
        };
        if !add && !path_contains(&current, dir, true) {
            return Ok(false);
        }
        let next = update_path_list(&current, dir, add, true);
        if next == current {
            return Ok(false);
        }
        write_path_to_key(env_key, &next, vtype)?;
        Ok(true)
    }

    pub fn read_user_path() -> Result<Option<(String, RegType)>, String> {
        let env = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags("Environment", KEY_READ)
            .map_err(|error| format!("could not open HKCU\\Environment: {error}"))?;
        read_path_from_key(&env)
    }

    pub fn update_user_path(dir: &str, add: bool) -> Result<(), String> {
        let env = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags("Environment", KEY_READ | KEY_WRITE)
            .map_err(|error| format!("could not open HKCU\\Environment for writing: {error}"))?;
        if update_key_path(&env, dir, add)? {
            broadcast_environment_change();
        }
        Ok(())
    }

    pub fn remove_dirs_from_key(env_key: &RegKey, dirs: &[PathBuf]) -> Result<bool, String> {
        let mut changed = false;
        for dir in dirs {
            if update_key_path(env_key, &dir.to_string_lossy(), false)? {
                changed = true;
            }
        }
        Ok(changed)
    }

    pub fn remove_user_paths(dirs: &[PathBuf]) -> Result<(), String> {
        if dirs.is_empty() {
            return Ok(());
        }
        let env = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags("Environment", KEY_READ | KEY_WRITE)
            .map_err(|error| format!("could not open HKCU\\Environment for writing: {error}"))?;
        if remove_dirs_from_key(&env, dirs)? {
            broadcast_environment_change();
        }
        Ok(())
    }
}

#[cfg(windows)]
pub fn status(exe_dir: &Path) -> Result<CliPathStatus, String> {
    let dir = bin_dir(exe_dir, false);
    let cmd = dir.join("skill-atlas.cmd");
    let managed = is_managed_launcher(&cmd, CMD_MARKER);
    let on_path = if test_bin_dir().is_some() {
        managed
    } else {
        let current = win_env::read_user_path()?.map(|(text, _)| text).unwrap_or_default();
        path_contains(&current, &dir.to_string_lossy(), true)
    };
    Ok(CliPathStatus {
        installed: managed && on_path,
        on_path,
        command_path: cmd.to_string_lossy().into_owned(),
    })
}

#[cfg(windows)]
pub fn install(exe_dir: &Path, resources: &Path) -> Result<CliPathStatus, String> {
    let dir = bin_dir(exe_dir, true);
    let node_exe = node_exe_path(exe_dir);
    let cli_mjs = cli_mjs_path(resources);
    fs::create_dir_all(&dir)
        .map_err(|error| format!("could not create CLI bin folder: {error}"))?;
    let cmd_file = dir.join("skill-atlas.cmd");
    let sh_file = dir.join("skill-atlas");
    ensure_can_write_launcher(&cmd_file, CMD_MARKER)?;
    ensure_can_write_launcher(&sh_file, SH_MARKER)?;
    write_file_atomic(&cmd_file, &windows_cmd_shim(&dir, &node_exe, &cli_mjs)?, false)?;
    write_file_atomic(&sh_file, &posix_sh_shim(&node_exe, &cli_mjs)?, false)?;
    if test_bin_dir().is_none() {
        win_env::update_user_path(&dir.to_string_lossy(), true)?;
    }
    Ok(CliPathStatus {
        installed: true,
        on_path: true,
        command_path: cmd_file.to_string_lossy().into_owned(),
    })
}

#[cfg(windows)]
fn is_reparse_point(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    fs::symlink_metadata(path).is_ok_and(|meta| {
        meta.file_type().is_symlink() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    })
}

#[cfg(windows)]
fn remove_managed_launchers_in(dir: &Path) {
    let cmd_file = dir.join("skill-atlas.cmd");
    let sh_file = dir.join("skill-atlas");
    if is_managed_launcher(&cmd_file, CMD_MARKER) {
        let _ = fs::remove_file(&cmd_file);
    }
    if is_managed_launcher(&sh_file, SH_MARKER) {
        let _ = fs::remove_file(&sh_file);
    }
}

/// Cleans managed launchers from each candidate `bin` folder, removes real (non-reparse) folders
/// only when empty, and returns only folders that no longer exist on disk so unrelated or
/// user-owned `PATH` entries are never dropped.
#[cfg(windows)]
fn cleanup_candidate_dirs(dirs: &[PathBuf]) -> Vec<PathBuf> {
    let mut removed_dirs = Vec::new();
    for dir in dirs {
        if is_reparse_point(dir) {
            continue;
        }
        remove_managed_launchers_in(dir);
        let _ = fs::remove_dir(dir);
        if matches!(
            fs::symlink_metadata(dir),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound
        ) {
            removed_dirs.push(dir.clone());
        }
    }
    removed_dirs
}

#[cfg(windows)]
pub fn remove(exe_dir: &Path) -> Result<CliPathStatus, String> {
    let dir = bin_dir(exe_dir, false);
    if !is_reparse_point(&dir) {
        remove_managed_launchers_in(&dir);
        let _ = fs::remove_dir(&dir);
    }
    if test_bin_dir().is_none() {
        win_env::remove_user_paths(&[dir.clone()])?;
    }
    Ok(CliPathStatus {
        installed: false,
        on_path: false,
        command_path: dir.join("skill-atlas.cmd").to_string_lossy().into_owned(),
    })
}

/// Invoked by the Windows NSIS pre-uninstall hook (`--uninstall-cleanup`) to clean up managed CLI
/// launchers and user `PATH` entries across all candidate bin locations without touching foreign
/// files or unrelated `PATH` entries.
#[cfg(windows)]
pub fn uninstall_cleanup(exe_dir: &Path) -> Result<(), String> {
    let dirs = candidate_bin_dirs(exe_dir);
    let gone = cleanup_candidate_dirs(&dirs);
    if test_bin_dir().is_none() {
        win_env::remove_user_paths(&gone)?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn bin_dir(_exe_dir: &Path) -> Result<PathBuf, String> {
    if let Some(custom) = test_bin_dir() {
        return Ok(custom);
    }
    let home = std::env::var_os("HOME").ok_or("HOME is not set")?;
    Ok(PathBuf::from(home).join(".local").join("bin"))
}

#[cfg(not(windows))]
fn is_appimage() -> bool {
    std::env::var_os("APPIMAGE").is_some_and(|value| !value.is_empty())
}

#[cfg(not(windows))]
pub fn status(exe_dir: &Path) -> Result<CliPathStatus, String> {
    let dir = bin_dir(exe_dir)?;
    let shim = dir.join("skill-atlas");
    if is_appimage() {
        return Ok(CliPathStatus {
            installed: false,
            on_path: false,
            command_path: shim.to_string_lossy().into_owned(),
        });
    }
    let installed = is_managed_launcher(&shim, SH_MARKER);
    let path_env = std::env::var("PATH").unwrap_or_default();
    let on_path = path_contains(&path_env, &dir.to_string_lossy(), false);
    Ok(CliPathStatus {
        installed,
        on_path,
        command_path: shim.to_string_lossy().into_owned(),
    })
}

#[cfg(not(windows))]
pub fn install(exe_dir: &Path, resources: &Path) -> Result<CliPathStatus, String> {
    if is_appimage() {
        return Err(
            "AppImage runs from a temporary mount, so a persistent CLI launcher cannot point inside it."
                .into(),
        );
    }
    let dir = bin_dir(exe_dir)?;
    let node_exe = node_exe_path(exe_dir);
    let cli_mjs = cli_mjs_path(resources);
    fs::create_dir_all(&dir)
        .map_err(|error| format!("could not create ~/.local/bin: {error}"))?;
    let shim = dir.join("skill-atlas");
    ensure_can_write_launcher(&shim, SH_MARKER)?;
    write_file_atomic(&shim, &posix_sh_shim(&node_exe, &cli_mjs)?, true)?;
    status(exe_dir)
}

#[cfg(not(windows))]
pub fn remove(exe_dir: &Path) -> Result<CliPathStatus, String> {
    let dir = bin_dir(exe_dir)?;
    let shim = dir.join("skill-atlas");
    if is_managed_launcher(&shim, SH_MARKER) {
        match fs::remove_file(&shim) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("could not remove skill-atlas launcher: {error}")),
        }
    }
    status(exe_dir)
}

#[cfg(not(windows))]
pub fn uninstall_cleanup(exe_dir: &Path) -> Result<(), String> {
    remove(exe_dir).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn generates_relative_windows_cmd_shims() {
        let base = Path::new(r"C:\Users\José\AppData\Local\Skill Atlas");
        // Tauri's resource_dir() returns a `\\?\` canonical path while current_exe() does not.
        let cmd = windows_cmd_shim(
            &base.join("bin"),
            &base.join("skill-atlas-node.exe"),
            Path::new(r"\\?\C:\Users\José\AppData\Local\Skill Atlas\cli.mjs"),
        )
        .unwrap();
        assert!(cmd.contains(CMD_MARKER));
        assert!(cmd.contains("\"%~dp0..\\skill-atlas-node.exe\" \"%~dp0..\\cli.mjs\" %*"));

        let fallback = windows_cmd_shim(
            Path::new(r"C:\Users\me\AppData\Local\Skill Atlas\bin"),
            Path::new(r"C:\Program Files\Skill Atlas\skill-atlas-node.exe"),
            Path::new(r"C:\Program Files\Skill Atlas\cli.mjs"),
        )
        .unwrap();
        assert!(fallback.contains(CMD_MARKER));
        assert!(fallback.contains(r"C:\Program Files\Skill Atlas\skill-atlas-node.exe"));
    }

    #[test]
    fn generates_managed_posix_sh_shim() {
        let sh = posix_sh_shim(
            Path::new("/Applications/Skill's Atlas.app/MacOS/skill-atlas-node"),
            Path::new("/Applications/Skill's Atlas.app/Resources/cli.mjs"),
        )
        .unwrap();
        assert!(sh.contains(SH_MARKER));
        assert!(sh.contains("exec '/Applications/Skill'\\''s Atlas.app/MacOS/skill-atlas-node'"));
    }

    #[test]
    fn path_list_deduplicates_and_removes_cleanly() {
        let added = update_path_list(r"C:\Tools;C:\Users\me\bin\", r"c:\users\me\bin", true, true);
        assert_eq!(added, r"C:\Tools;c:\users\me\bin");
        assert!(path_contains(&added, r"C:\Users\me\bin\", true));

        let removed = update_path_list(&added, r"C:\Users\me\bin", false, true);
        assert_eq!(removed, r"C:\Tools");
        assert!(!path_contains(&removed, r"C:\Users\me\bin", true));
    }

    #[test]
    fn managed_launcher_refuses_to_overwrite_foreign_file() {
        let dir = std::env::temp_dir().join(format!("skill-atlas-cli-guard-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let foreign = dir.join("skill-atlas");
        fs::write(&foreign, "#!/usr/bin/env sh\necho custom\n").unwrap();
        assert!(!is_managed_launcher(&foreign, SH_MARKER));
        assert!(ensure_can_write_launcher(&foreign, SH_MARKER).is_err());

        let managed = dir.join("skill-atlas-managed");
        write_file_atomic(&managed, &format!("#!/usr/bin/env sh\n{SH_MARKER}\n"), false).unwrap();
        assert!(is_managed_launcher(&managed, SH_MARKER));
        assert!(ensure_can_write_launcher(&managed, SH_MARKER).is_ok());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_registry_preserves_expand_sz_and_unicode() {
        use winreg::enums::{HKEY_CURRENT_USER, REG_EXPAND_SZ};
        use winreg::RegKey;

        let subkey_path = format!(r"Software\SkillAtlasTest\CliPath-{}", std::process::id());
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = hkcu.create_subkey(&subkey_path).unwrap();

        let original = r"%USERPROFILE%\AppData\Local\Microsoft\WindowsApps;C:\Program Files\HWiNFO® 64";
        win_env::write_path_to_key(&key, original, REG_EXPAND_SZ).unwrap();

        let added = win_env::update_key_path(&key, r"C:\Users\José\Skill Atlas\bin", true).unwrap();
        assert!(added);
        let (after_add, kind_after_add) = win_env::read_path_from_key(&key).unwrap().unwrap();
        assert_eq!(kind_after_add, REG_EXPAND_SZ);
        assert!(after_add.contains(r"%USERPROFILE%\AppData\Local\Microsoft\WindowsApps"));
        assert!(after_add.contains("HWiNFO® 64"));
        assert!(after_add.contains(r"C:\Users\José\Skill Atlas\bin"));

        let removed = win_env::update_key_path(&key, r"C:\Users\José\Skill Atlas\bin", false).unwrap();
        assert!(removed);
        let (after_rm, kind_after_rm) = win_env::read_path_from_key(&key).unwrap().unwrap();
        assert_eq!(kind_after_rm, REG_EXPAND_SZ);
        assert_eq!(after_rm, original);

        // Fail closed when the stored Path value cannot be decoded as a string (never erase PATH).
        let bad = winreg::RegValue {
            bytes: vec![1, 2, 3, 4].into(),
            vtype: winreg::enums::REG_BINARY,
        };
        key.set_raw_value("Path", &bad).unwrap();
        assert!(win_env::update_key_path(&key, r"C:\Users\José\Skill Atlas\bin", true).is_err());
        assert_eq!(key.get_raw_value("Path").unwrap().bytes.as_ref(), &[1, 2, 3, 4]);

        let _ = hkcu.delete_subkey_all(&subkey_path);
        let _ = hkcu.delete_subkey(r"Software\SkillAtlasTest");
    }

    #[cfg(windows)]
    #[test]
    fn uninstall_cleanup_removes_only_managed_empty_bins_and_preserves_foreign_or_unmatched_paths() {
        use std::process::Command;
        use winreg::enums::{HKEY_CURRENT_USER, REG_EXPAND_SZ};
        use winreg::RegKey;

        let base = std::env::temp_dir().join(format!("skill-atlas-uninst-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let managed_bin = base.join("install").join("bin");
        let foreign_bin = base.join("fallback").join("bin");
        let tools_bin = base.join("tools").join("bin");
        let junction_target = base.join("junction-target");
        let junction_bin = base.join("junction").join("bin");
        fs::create_dir_all(&managed_bin).unwrap();
        fs::create_dir_all(&foreign_bin).unwrap();
        fs::create_dir_all(&tools_bin).unwrap();
        fs::create_dir_all(&junction_target).unwrap();
        fs::create_dir_all(junction_bin.parent().unwrap()).unwrap();

        let cmd = managed_bin.join("skill-atlas.cmd");
        let sh = managed_bin.join("skill-atlas");
        fs::write(&cmd, format!("@echo off\r\n{CMD_MARKER}\r\n")).unwrap();
        fs::write(&sh, format!("#!/usr/bin/env sh\n{SH_MARKER}\n")).unwrap();

        let foreign = foreign_bin.join("skill-atlas.cmd");
        fs::write(&foreign, "@echo off\r\necho custom\r\n").unwrap();

        let mytool = tools_bin.join("mytool.exe");
        fs::write(&mytool, "tool").unwrap();

        let junction_file = junction_target.join("keep.txt");
        fs::write(&junction_file, "keep").unwrap();
        let mklink = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &junction_bin.to_string_lossy(),
                &junction_target.to_string_lossy(),
            ])
            .status()
            .unwrap();
        assert!(mklink.success());
        assert!(is_reparse_point(&junction_bin));

        let gone = cleanup_candidate_dirs(&[
            managed_bin.clone(),
            foreign_bin.clone(),
            tools_bin.clone(),
            junction_bin.clone(),
        ]);

        // Managed shims and their empty bin folder are removed; foreign files, user tool folders,
        // and directory junctions stay intact and are excluded from PATH removal.
        assert!(!cmd.exists());
        assert!(!sh.exists());
        assert!(!managed_bin.exists());
        assert!(foreign.exists());
        assert!(foreign_bin.exists());
        assert!(mytool.exists());
        assert!(tools_bin.exists());
        assert!(is_reparse_point(&junction_bin));
        assert!(junction_file.exists());
        assert_eq!(gone, vec![managed_bin.clone()]);

        // Only removed bins are dropped from PATH; foreign/tools/junction entries and REG_EXPAND_SZ
        // remain intact.
        let subkey_path = format!(r"Software\SkillAtlasTest\UninstPath-{}", std::process::id());
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = hkcu.create_subkey(&subkey_path).unwrap();
        let initial = format!(
            r"%USERPROFILE%\Tools;{};{};{};{};C:\KeepMe",
            managed_bin.display(),
            foreign_bin.display(),
            tools_bin.display(),
            junction_bin.display(),
        );
        win_env::write_path_to_key(&key, &initial, REG_EXPAND_SZ).unwrap();
        let changed = win_env::remove_dirs_from_key(&key, &gone).unwrap();
        assert!(changed);
        let (after, kind) = win_env::read_path_from_key(&key).unwrap().unwrap();
        assert_eq!(kind, REG_EXPAND_SZ);
        assert_eq!(
            after,
            format!(
                r"%USERPROFILE%\Tools;{};{};{};C:\KeepMe",
                foreign_bin.display(),
                tools_bin.display(),
                junction_bin.display(),
            )
        );
        assert!(!win_env::remove_dirs_from_key(&key, &gone).unwrap());

        // When no candidate matches, PATH is not rewritten or normalized at all.
        let messy = r"C:\A;;C:\B ;C:\C;";
        win_env::write_path_to_key(&key, messy, REG_EXPAND_SZ).unwrap();
        assert!(!win_env::remove_dirs_from_key(&key, &[managed_bin]).unwrap());
        let (after_messy, _) = win_env::read_path_from_key(&key).unwrap().unwrap();
        assert_eq!(after_messy, messy);

        let _ = fs::remove_dir(&junction_bin);
        let _ = hkcu.delete_subkey_all(&subkey_path);
        let _ = hkcu.delete_subkey(r"Software\SkillAtlasTest");
        let _ = fs::remove_dir_all(&base);
    }
}
