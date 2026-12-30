//! Runs `cli.mjs serve` on the bundled Node, reads its one ready line and stops it on quit.
//! When another Skill Atlas server already owns the data folder, the CLI prints
//! `"attached": true` and exits, so the shell never owns, and never stops, that server.

use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub struct Sidecar {
    child: Child,
    #[cfg(windows)]
    _job: win32job::Job,
}

pub enum Ready {
    Listening { url: String, data_dir: String, attached: bool },
    Failed(String),
}

fn node_name() -> &'static str {
    if cfg!(windows) {
        "skill-atlas-node.exe"
    } else {
        "skill-atlas-node"
    }
}

fn hide_window(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = command;
}

pub(crate) fn append_log(log_file: &Path, text: &[u8]) {
    if text.is_empty() {
        return;
    }
    if let Some(parent) = log_file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_file) {
        let _ = file.write_all(text);
        if !text.ends_with(b"\n") {
            let _ = file.write_all(b"\n");
        }
    }
}

/// Starts the server and returns once it prints its ready or error line.
pub fn start(
    exe_dir: &Path,
    resources: &Path,
    log_file: &Path,
    allow_attach: bool,
) -> Result<(Sidecar, Ready), String> {
    let mut command = Command::new(exe_dir.join(node_name()));
    command
        .arg(resources.join("cli.mjs"))
        .args(["serve", "--no-open", "--json-ready", "--exit-with-stdin", "--web-dir"])
        .arg(resources.join("web"));
    if !allow_attach {
        command.arg("--no-attach");
    }
    command.stdin(Stdio::piped()).stdout(Stdio::piped());
    if let Some(parent) = log_file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    match OpenOptions::new().create(true).append(true).open(log_file) {
        Ok(file) => command.stderr(file),
        Err(_) => command.stderr(Stdio::null()),
    };
    hide_window(&mut command);
    let mut child = command.spawn().map_err(|error| format!("could not start the server: {error}"))?;

    #[cfg(windows)]
    let job = {
        // The server dies with the shell, even when the shell is killed.
        use std::os::windows::io::AsRawHandle;
        let job = win32job::Job::create().map_err(|error| error.to_string())?;
        let mut info = job.query_extended_limit_info().map_err(|error| error.to_string())?;
        info.limit_kill_on_job_close();
        job.set_extended_limit_info(&info).map_err(|error| error.to_string())?;
        job.assign_process(child.as_raw_handle() as isize).map_err(|error| error.to_string())?;
        job
    };

    let stdout = child.stdout.take().ok_or("the server has no stdout")?;
    let mut ready = Ready::Failed("the server exited before it was ready".into());
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        let Ok(event) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        match event["event"].as_str() {
            Some("ready") => {
                let url = event["url"].as_str().unwrap_or_default().to_string();
                let data_dir = event["dataDir"].as_str().unwrap_or_default().to_string();
                let attached = event["attached"].as_bool().unwrap_or(false);
                ready = Ready::Listening { url, data_dir, attached };
                break;
            }
            Some("error") => {
                let code = event["code"].as_str().unwrap_or("UNKNOWN");
                ready = Ready::Failed(format!("the server could not start ({code})"));
                break;
            }
            _ => {}
        }
    }
    Ok((Sidecar { child, #[cfg(windows)] _job: job }, ready))
}

fn cli_error(stdout: &[u8], stderr: &[u8], log_file: &Path, fallback: &str) -> String {
    append_log(log_file, stderr);
    if let Ok(value) = serde_json::from_slice::<serde_json::Value>(stdout) {
        if let Some(message) = value["error"]["message"].as_str() {
            if !message.trim().is_empty() {
                return message.trim().to_string();
            }
        }
    }
    fallback.to_string()
}

/// Checks whether a standalone CLI autostart registration exists for `task_name`.
pub fn standalone_autostart_installed(
    exe_dir: &Path,
    resources: &Path,
    data_dir: &Path,
    task_name: &str,
    log_file: &Path,
) -> Result<bool, String> {
    let mut command = Command::new(exe_dir.join(node_name()));
    command
        .arg(resources.join("cli.mjs"))
        .args(["autostart", "status", "--json", "--name", task_name, "--data-dir"])
        .arg(data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_window(&mut command);
    let output = command
        .output()
        .map_err(|error| format!("could not inspect standalone autostart: {error}"))?;
    if !output.status.success() {
        return Err(cli_error(
            &output.stdout,
            &output.stderr,
            log_file,
            "Could not inspect the standalone login task.",
        ));
    }
    let parsed = serde_json::from_slice::<serde_json::Value>(&output.stdout)
        .map_err(|_| "standalone autostart status returned unreadable JSON".to_string())?;
    Ok(parsed["installed"].as_bool().unwrap_or(false))
}

/// Removes a standalone CLI autostart registration, optionally keeping the current server alive.
pub fn remove_standalone_autostart(
    exe_dir: &Path,
    resources: &Path,
    data_dir: &Path,
    task_name: &str,
    keep_running: bool,
    log_file: &Path,
) -> Result<(), String> {
    let mut command = Command::new(exe_dir.join(node_name()));
    command
        .arg(resources.join("cli.mjs"))
        .args(["autostart", "remove", "--json", "--name", task_name, "--data-dir"])
        .arg(data_dir);
    if keep_running {
        command.arg("--keep-running");
    }
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    hide_window(&mut command);
    let output = command
        .output()
        .map_err(|error| format!("could not remove standalone autostart: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    Err(cli_error(
        &output.stdout,
        &output.stderr,
        log_file,
        "Could not remove the standalone login task. See server.log for details.",
    ))
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSkillStatus {
    pub id: String,
    pub detected: bool,
    pub target_dir: String,
    pub status: String,
}

/// Reads per-provider setup skill installation status via the bundled CLI.
pub fn skill_status(
    exe_dir: &Path,
    resources: &Path,
    log_file: &Path,
) -> Result<Vec<ProviderSkillStatus>, String> {
    let mut command = Command::new(exe_dir.join(node_name()));
    command
        .arg(resources.join("cli.mjs"))
        .args(["skill", "status", "--json"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_window(&mut command);
    let output = command
        .output()
        .map_err(|error| format!("could not inspect agent skills: {error}"))?;
    if !output.status.success() {
        return Err(cli_error(
            &output.stdout,
            &output.stderr,
            log_file,
            "Could not check connected agents. See server.log for details.",
        ));
    }
    let parsed = serde_json::from_slice::<serde_json::Value>(&output.stdout)
        .map_err(|_| "agent skill status returned unreadable JSON".to_string())?;
    serde_json::from_value::<Vec<ProviderSkillStatus>>(parsed["providers"].clone())
        .map_err(|_| "agent skill status list was unreadable".to_string())
}

/// Installs the bundled setup skill for one allowlisted provider (or `all`).
pub fn install_agent_skill(
    exe_dir: &Path,
    resources: &Path,
    provider: &str,
    force: bool,
    log_file: &Path,
) -> Result<(), String> {
    let mut command = Command::new(exe_dir.join(node_name()));
    command
        .arg(resources.join("cli.mjs"))
        .args(["install-skill", "--provider", provider, "--json"]);
    if force {
        command.arg("--force");
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_window(&mut command);
    let output = command
        .output()
        .map_err(|error| format!("could not connect agent: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    if let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&output.stdout) {
        if let Some(rows) = parsed["results"].as_array() {
            let any_kept = rows.iter().any(|row| row["status"] == "kept");
            let any_ok = rows
                .iter()
                .any(|row| row["status"] == "installed" || row["status"] == "unchanged");
            if any_kept {
                if provider == "all" && any_ok {
                    return Ok(());
                }
                return Err(
                    "You edited this skill copy, so Skill Atlas left it untouched.".into(),
                );
            }
        }
    }
    Err(cli_error(
        &output.stdout,
        &output.stderr,
        log_file,
        "Could not connect that agent. See server.log for details.",
    ))
}

/// Removes an untouched bundled setup skill for one allowlisted provider.
pub fn uninstall_agent_skill(
    exe_dir: &Path,
    resources: &Path,
    provider: &str,
    log_file: &Path,
) -> Result<(), String> {
    let mut command = Command::new(exe_dir.join(node_name()));
    command
        .arg(resources.join("cli.mjs"))
        .args(["uninstall-skill", "--provider", provider, "--json"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_window(&mut command);
    let output = command
        .output()
        .map_err(|error| format!("could not disconnect agent: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    if let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&output.stdout) {
        if parsed["results"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["status"] == "kept"))
        {
            return Err(
                "You edited this skill copy, so Skill Atlas did not delete it.".into(),
            );
        }
    }
    Err(cli_error(
        &output.stdout,
        &output.stderr,
        log_file,
        "Could not disconnect that agent. See server.log for details.",
    ))
}

/// Checks whether a local Skill Atlas HTTP server still answers `/api/health`.
pub fn health_ok(url: &str) -> bool {
    let host = url.trim_start_matches("http://").trim_end_matches('/');
    let Ok(mut stream) = TcpStream::connect(host) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    if write!(
        stream,
        "GET /api/health HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"
    )
    .is_err()
    {
        return false;
    }
    let mut status = [0u8; 12];
    stream.read_exact(&mut status).is_ok() && status.starts_with(b"HTTP/1.1 200")
}

impl Sidecar {
    pub fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// Closing stdin lets the server finish writes and exit; a kill follows only after 3 s.
    pub fn stop(mut self) {
        drop(self.child.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// `POST /api/rescan` without an Origin header, as the server's write guard expects.
pub fn rescan(url: &str) -> Result<(), String> {
    let host = url.trim_start_matches("http://").trim_end_matches('/');
    let mut stream = TcpStream::connect(host).map_err(|error| error.to_string())?;
    stream.set_read_timeout(Some(Duration::from_secs(30))).map_err(|error| error.to_string())?;
    write!(
        stream,
        "POST /api/rescan HTTP/1.1\r\nHost: {host}\r\nx-skill-atlas: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
    .map_err(|error| error.to_string())?;
    let mut status = [0u8; 12];
    stream.read_exact(&mut status).map_err(|error| error.to_string())?;
    if status.starts_with(b"HTTP/1.1 200") {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&status).into_owned())
    }
}
