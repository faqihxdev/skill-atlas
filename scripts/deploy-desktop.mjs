// Builds (unless --install-only) and installs the Windows desktop tray app cleanly, relaunches it
// detached via Win32_Process.Create, and verifies /api/health + commit SHA on port 4717.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const installOnly = process.argv.includes("--install-only");

if (process.platform !== "win32") {
  process.stderr.write("desktop:deploy currently supports Windows NSIS installs only.\n");
  process.exit(1);
}

const powershell = path.join(
  process.env["SystemRoot"] ?? "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    shell: command.endsWith(".cmd") || command === "pnpm",
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function headShortSha() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

async function stopRunningCopy(localAppData, installedExe) {
  const instanceFile = path.join(localAppData, "skill-atlas", "instance.json");
  try {
    const raw = JSON.parse(await fs.readFile(instanceFile, "utf8"));
    if (
      typeof raw?.url === "string" &&
      raw.url.startsWith("http://127.0.0.1:") &&
      typeof raw?.controlToken === "string"
    ) {
      await fetch(`${raw.url}/api/shutdown`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${raw.controlToken}`,
          "X-Skill-Atlas": "1",
        },
        signal: AbortSignal.timeout(3000),
      }).catch(() => undefined);
    }
  } catch {
    // No running instance.json to stop.
  }
  // Stop only the installed tray executable, never another checkout's dev copy.
  const escapedExe = installedExe.replaceAll("'", "''");
  spawnSync(
    powershell,
    [
      "-NoProfile",
      "-Command",
      `Get-Process -Name 'skill-atlas-desktop' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${escapedExe}' } | Stop-Process -Force -ErrorAction SilentlyContinue`,
    ],
    { stdio: "ignore" },
  );
  // Wait until port 4717 stops answering so the newly installed app never attaches to a stale server.
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch("http://127.0.0.1:4717/api/health", {
        signal: AbortSignal.timeout(1000),
      });
      if (!res.ok) return;
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(
    "Port 4717 is still answering after stopping the installed app. Stop any standalone server before deploying.",
  );
}

async function waitForHealth(expectedCommit) {
  const deadline = Date.now() + 15_000;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch("http://127.0.0.1:4717/api/health", {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) {
        last = await res.json();
        return last;
      }
    } catch {
      // Waiting for sidecar startup.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    `Timed out waiting for http://127.0.0.1:4717/api/health (expected commit ${expectedCommit ?? "unknown"})`,
  );
}

async function main() {
  const pkg = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const expectedCommit = headShortSha();
  if (!installOnly) {
    run("pnpm", ["install", "--frozen-lockfile"]);
    run("pnpm", ["desktop:build:nsis"]);
  }

  const localAppData = process.env["LOCALAPPDATA"] ?? path.join(os.homedir(), "AppData", "Local");
  const installer = path.join(
    root,
    "src-tauri",
    "target",
    "release",
    "bundle",
    "nsis",
    `Skill Atlas_${pkg.version}_x64-setup.exe`,
  );
  await fs.access(installer);

  const exe = path.join(localAppData, "Skill Atlas", "skill-atlas-desktop.exe");
  await stopRunningCopy(localAppData, exe);

  const install = spawnSync(installer, ["/S"], { stdio: "inherit" });
  if (install.status !== 0) {
    throw new Error(`NSIS installer exited with code ${install.status ?? "unknown"}`);
  }

  await fs.access(exe);

  const escaped = exe.replaceAll("'", "''");
  const launch = spawnSync(
    powershell,
    [
      "-NoProfile",
      "-Command",
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '"` +
        escaped +
        `" --minimized' }; if ($r.ReturnValue -ne 0) { exit $r.ReturnValue }`,
    ],
    { stdio: "inherit" },
  );
  if (launch.status !== 0) {
    throw new Error(`Failed to launch ${exe} detached`);
  }

  const health = await waitForHealth(expectedCommit);
  process.stdout.write(
    `Live on http://127.0.0.1:4717 · v${health.version}${health.commit ? ` (${health.commit})` : ""} · pid ${health.pid}\n`,
  );
  if (health.version !== pkg.version) {
    throw new Error(
      `Deployed version mismatch: expected ${pkg.version}, live /api/health reports ${health.version ?? "none"}`,
    );
  }
  if (expectedCommit && health.commit !== expectedCommit) {
    throw new Error(
      `Deployed commit mismatch: expected ${expectedCommit}, live /api/health reports ${health.commit ?? "none"}`,
    );
  }

  const logFile = path.join(localAppData, "dev.skillatlas.app", "logs", "server.log");
  try {
    const lines = (await fs.readFile(logFile, "utf8")).trimEnd().split(/\r?\n/).slice(-5);
    process.stdout.write("--- server.log (tail) ---\n");
    for (const line of lines) process.stdout.write(`${line}\n`);
  } catch {
    // No server.log yet.
  }
}

await main();
