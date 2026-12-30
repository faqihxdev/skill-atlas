/** What autostart runs: this Node, this CLI file and `serve` flags. */
export interface Launch {
  node: string;
  cli: string;
  args: readonly string[];
  /** Server output is appended here. */
  logFile: string;
}

const XML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => XML_ESCAPES[char] ?? char);
}

/** cmd.exe quoting: paths with spaces in double quotes; the values here never hold quotes. */
function cmdQuote(value: string): string {
  if (value.includes('"')) throw new Error(`A path for the scheduled task holds a quote: ${value}`);
  return `"${value}"`;
}

/**
 * Task Scheduler XML for `schtasks /Create /XML`. At logon, for this user only, no time limit, one
 * copy at a time. `conhost --headless` runs the console program with no window, and `cmd` appends
 * its output to the log.
 */
export function windowsTaskXml(launch: Launch, userId: string, description: string): string {
  const command = [launch.node, launch.cli, ...launch.args].map(cmdQuote).join(" ");
  const shell = `--headless cmd.exe /d /s /c "${command} >> ${cmdQuote(launch.logFile)} 2>&1"`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${escapeXml(description)}</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${escapeXml(userId)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${escapeXml(userId)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>${escapeXml(shell)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

/** A per-user LaunchAgent: starts at login and again if it crashes, not after a clean stop. */
export function launchdPlist(label: string, launch: Launch): string {
  const args = [launch.node, launch.cli, ...launch.args]
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${escapeXml(launch.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(launch.logFile)}</string>
</dict>
</plist>
`;
}

/** systemd quoting: each word in double quotes with `\` and `"` escaped, `%` doubled. */
function systemdQuote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
}

export function systemdUnit(description: string, launch: Launch): string {
  const exec = [launch.node, launch.cli, ...launch.args].map(systemdQuote).join(" ");
  return `[Unit]
Description=${description}

[Service]
ExecStart=${exec}
Restart=on-failure
StandardOutput=append:${launch.logFile}
StandardError=append:${launch.logFile}

[Install]
WantedBy=default.target
`;
}
