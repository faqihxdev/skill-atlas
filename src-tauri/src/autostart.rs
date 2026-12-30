//! Per-user login startup for the desktop app (`<exe> --minimized`), separate from the standalone
//! CLI autostart task. Supports optional env overrides so tests never touch the owner's entries.

use std::path::Path;

#[cfg(windows)]
const WINDOWS_RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

pub const MINIMIZED_ARG: &str = "--minimized";

fn validate_entry_name(raw: &str, allow_spaces: bool) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("autostart name must be 1 to 64 characters".into());
    }
    if trimmed.starts_with('.') || trimmed.ends_with('.') || trimmed.contains("..") {
        return Err("autostart name cannot start or end with a dot".into());
    }
    let valid = trimmed.chars().all(|ch| {
        ch.is_ascii_alphanumeric()
            || matches!(ch, '.' | '-' | '_')
            || (allow_spaces && ch == ' ')
    });
    if !valid {
        return Err("autostart name holds unsupported characters".into());
    }
    Ok(trimmed.to_string())
}

pub fn desktop_entry_name() -> Result<String, String> {
    if let Ok(custom) = std::env::var("SKILL_ATLAS_DESKTOP_AUTOSTART_NAME") {
        return validate_entry_name(&custom, cfg!(windows));
    }
    Ok(if cfg!(windows) {
        "Skill Atlas".into()
    } else if cfg!(target_os = "macos") {
        "dev.skillatlas.desktop".into()
    } else {
        "skill-atlas".into()
    })
}

pub fn standalone_task_name() -> Result<String, String> {
    if let Ok(custom) = std::env::var("SKILL_ATLAS_STANDALONE_TASK_NAME") {
        return validate_entry_name(&custom, false);
    }
    Ok("skill-atlas".into())
}

fn exe_str(exe: &Path) -> Result<&str, String> {
    let raw = exe
        .to_str()
        .ok_or_else(|| "the desktop executable path is not valid UTF-8".to_string())?;
    if raw.is_empty() || raw.contains(['"', '\r', '\n', '\0']) {
        return Err("the desktop executable path contains unsupported characters".into());
    }
    Ok(raw)
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn windows_run_command(exe: &Path) -> Result<String, String> {
    Ok(format!("\"{}\" {MINIMIZED_ARG}", exe_str(exe)?))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn macos_plist(label: &str, exe: &Path) -> Result<String, String> {
    let escape_xml = |value: &str| {
        value
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&apos;")
    };
    let exe = escape_xml(exe_str(exe)?);
    let label = escape_xml(label);
    Ok(format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
  <key>Label</key>\n\
  <string>{label}</string>\n\
  <key>ProgramArguments</key>\n\
  <array>\n\
    <string>{exe}</string>\n\
    <string>{MINIMIZED_ARG}</string>\n\
  </array>\n\
  <key>RunAtLoad</key>\n\
  <true/>\n\
  <key>ProcessType</key>\n\
  <string>Interactive</string>\n\
</dict>\n\
</plist>\n"
    ))
}

#[cfg_attr(any(windows, target_os = "macos"), allow(dead_code))]
pub fn linux_desktop_entry(exe: &Path) -> Result<String, String> {
    // Desktop entries unescape string values (\\ -> \) before parsing Exec double-quoted args
    // (\, ", $, `) and field codes (% -> %%).
    let mut escaped = String::new();
    for ch in exe_str(exe)?.chars() {
        match ch {
            '\\' => escaped.push_str(r"\\\\"),
            '$' => escaped.push_str(r"\\$"),
            '`' => escaped.push_str(r"\\`"),
            '%' => escaped.push_str("%%"),
            other => escaped.push(other),
        }
    }
    Ok(format!(
        "[Desktop Entry]\n\
Type=Application\n\
Name=Skill Atlas\n\
Exec=\"{escaped}\" {MINIMIZED_ARG}\n\
X-GNOME-Autostart-enabled=true\n"
    ))
}

#[cfg(windows)]
fn run_reg(args: &[&str]) -> Result<std::process::Output, String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    Command::new("reg")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|error| format!("could not run reg.exe: {error}"))
}

#[cfg(windows)]
fn is_enabled_for(name: &str) -> Result<bool, String> {
    let output = run_reg(&["query", WINDOWS_RUN_KEY, "/v", name])?;
    if !output.status.success() {
        return Ok(false);
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(stdout.lines().any(|line| {
        let trimmed = line.trim_start();
        trimmed.starts_with(name) && trimmed.contains("REG_SZ")
    }))
}

#[cfg(windows)]
fn enable_for(name: &str, exe: &Path) -> Result<(), String> {
    let command = windows_run_command(exe)?;
    let output = run_reg(&["add", WINDOWS_RUN_KEY, "/v", name, "/t", "REG_SZ", "/d", &command, "/f"])?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Err(if stderr.is_empty() {
        "could not register Skill Atlas at login".into()
    } else {
        format!("could not register Skill Atlas at login: {stderr}")
    })
}

#[cfg(windows)]
fn disable_for(name: &str) -> Result<(), String> {
    if !is_enabled_for(name)? {
        return Ok(());
    }
    let output = run_reg(&["delete", WINDOWS_RUN_KEY, "/v", name, "/f"])?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Err(if stderr.is_empty() {
        "could not remove Skill Atlas from login startup".into()
    } else {
        format!("could not remove Skill Atlas from login startup: {stderr}")
    })
}

#[cfg(windows)]
pub fn is_enabled() -> Result<bool, String> {
    is_enabled_for(&desktop_entry_name()?)
}

#[cfg(windows)]
pub fn enable(exe: &Path) -> Result<(), String> {
    enable_for(&desktop_entry_name()?, exe)
}

#[cfg(windows)]
pub fn disable() -> Result<(), String> {
    disable_for(&desktop_entry_name()?)
}

#[cfg(target_os = "macos")]
fn plist_path() -> Result<(String, std::path::PathBuf), String> {
    let label = desktop_entry_name()?;
    let home = std::env::var_os("HOME").ok_or("HOME is not set")?;
    let path = std::path::PathBuf::from(home)
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{label}.plist"));
    Ok((label, path))
}

#[cfg(target_os = "macos")]
pub fn is_enabled() -> Result<bool, String> {
    let (_, path) = plist_path()?;
    Ok(path.is_file())
}

#[cfg(target_os = "macos")]
pub fn enable(exe: &Path) -> Result<(), String> {
    let (label, path) = plist_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("could not create LaunchAgents folder: {error}"))?;
    }
    std::fs::write(&path, macos_plist(&label, exe)?)
        .map_err(|error| format!("could not write login item: {error}"))
}

#[cfg(target_os = "macos")]
pub fn disable() -> Result<(), String> {
    let (_, path) = plist_path()?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("could not remove login item: {error}")),
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn desktop_entry_path() -> Result<std::path::PathBuf, String> {
    let name = desktop_entry_name()?;
    let base = match std::env::var_os("XDG_CONFIG_HOME") {
        Some(dir) if !dir.is_empty() => std::path::PathBuf::from(dir),
        _ => std::path::PathBuf::from(std::env::var_os("HOME").ok_or("HOME is not set")?)
            .join(".config"),
    };
    Ok(base.join("autostart").join(format!("{name}.desktop")))
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn is_enabled() -> Result<bool, String> {
    Ok(desktop_entry_path()?.is_file())
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn enable(exe: &Path) -> Result<(), String> {
    let path = desktop_entry_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("could not create autostart folder: {error}"))?;
    }
    std::fs::write(&path, linux_desktop_entry(exe)?)
        .map_err(|error| format!("could not write desktop autostart entry: {error}"))
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn disable() -> Result<(), String> {
    let path = desktop_entry_path()?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("could not remove desktop autostart entry: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_command_quotes_paths_with_spaces_and_rejects_quotes() {
        let cmd = windows_run_command(Path::new(r"C:\Users\example\AppData\Local\Skill Atlas\skill-atlas-desktop.exe")).unwrap();
        assert_eq!(
            cmd,
            "\"C:\\Users\\example\\AppData\\Local\\Skill Atlas\\skill-atlas-desktop.exe\" --minimized"
        );
        assert!(windows_run_command(Path::new("C:\\bad\"path\\app.exe")).is_err());
    }

    #[test]
    fn macos_plist_escapes_xml_and_starts_minimized() {
        let xml = macos_plist("dev.skillatlas.desktop", Path::new("/Applications/Skill & Atlas.app/MacOS/app")).unwrap();
        assert!(xml.contains("<string>dev.skillatlas.desktop</string>"));
        assert!(xml.contains("<string>/Applications/Skill &amp; Atlas.app/MacOS/app</string>"));
        assert!(xml.contains("<string>--minimized</string>"));
        assert!(xml.contains("<key>RunAtLoad</key>"));
        assert!(!xml.contains("KeepAlive"));
    }

    #[test]
    fn linux_desktop_entry_escapes_exec() {
        let entry = linux_desktop_entry(Path::new(r"/opt/Skill $Atlas `100%\app/skill-atlas")).unwrap();
        assert!(entry.contains(r#"Exec="/opt/Skill \\$Atlas \\`100%%\\\\app/skill-atlas" --minimized"#));
        assert!(entry.contains("X-GNOME-Autostart-enabled=true"));
    }

    #[test]
    fn validates_override_names() {
        assert_eq!(validate_entry_name("Skill Atlas Test", true).unwrap(), "Skill Atlas Test");
        assert!(validate_entry_name("Skill Atlas Test", false).is_err());
        assert!(validate_entry_name("../evil", true).is_err());
        assert!(validate_entry_name("", true).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn windows_registry_round_trip_preserves_quoted_exe_path() {
        struct Cleanup(String);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = disable_for(&self.0);
            }
        }
        let name = format!("Skill Atlas Test {}", std::process::id());
        let _cleanup = Cleanup(name.clone());
        let exe = Path::new(r"C:\Users\example\AppData\Local\Skill Atlas\skill-atlas-desktop.exe");
        assert!(!is_enabled_for(&name).unwrap());
        enable_for(&name, exe).unwrap();
        assert!(is_enabled_for(&name).unwrap());

        let output = run_reg(&["query", WINDOWS_RUN_KEY, "/v", &name]).unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            stdout.contains(r#""C:\Users\example\AppData\Local\Skill Atlas\skill-atlas-desktop.exe" --minimized"#),
            "unexpected reg query output: {stdout}"
        );

        disable_for(&name).unwrap();
        assert!(!is_enabled_for(&name).unwrap());
        // Disabling a second time stays idempotent.
        disable_for(&name).unwrap();
    }
}
