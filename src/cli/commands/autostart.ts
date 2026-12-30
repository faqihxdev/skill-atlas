import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { API_PORT } from "../../shared/ports.ts";
import type { Command } from "../args.ts";
import { launchdPlist, systemdUnit, windowsTaskXml, type Launch } from "../autostart/templates.ts";
import { health, liveInstance, requestShutdown, waitForInstance } from "../instance.ts";
import { BlockedError, EXIT, print, printJson, type ExitCode } from "../output.ts";
import { CLI_FILE, runsFromNpxCache } from "../paths.ts";

type AutostartCommand = Extract<Command, { name: "autostart" }>;

interface Ran {
  code: number;
  stdout: string;
}

type RunFn = (file: string, args: readonly string[]) => Promise<Ran>;

interface MechanismDeps {
  run?: RunFn;
  removeFile?: (file: string) => Promise<void>;
}

function run(file: string, args: readonly string[]): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true }, (error, stdout) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resolve({ code, stdout: String(stdout) });
    });
  });
}

function mustWith(exec: RunFn) {
  return async (file: string, args: readonly string[]): Promise<string> => {
    const ran = await exec(file, args);
    if (ran.code !== 0) {
      throw new Error(`${file} ${args[0] ?? ""} failed with exit code ${ran.code}.`);
    }
    return ran.stdout;
  };
}

interface Mechanism {
  kind: "scheduled-task" | "launch-agent" | "systemd-user";
  /** The registered command line, or null when not installed. */
  installed(): Promise<string | null>;
  install(launch: Launch): Promise<void>;
  start(): Promise<void>;
  /** Ends the registration's process tree where the OS can, after the graceful stop. */
  end(): Promise<void>;
  remove(options?: { keepRunning?: boolean }): Promise<void>;
}

function windows(name: string, deps?: MechanismDeps): Mechanism {
  const exec = deps?.run ?? run;
  const mustExec = mustWith(exec);
  return {
    kind: "scheduled-task",
    async installed() {
      const ran = await exec("schtasks", ["/Query", "/TN", name, "/XML"]);
      if (ran.code !== 0) return null;
      const args = /<Arguments>([\s\S]*?)<\/Arguments>/.exec(ran.stdout)?.[1] ?? "";
      return args
        .replaceAll("&quot;", '"')
        .replaceAll("&apos;", "'")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&amp;", "&");
    },
    async install(launch) {
      const user = `${process.env["USERDOMAIN"] ?? os.hostname()}\\${os.userInfo().username}`;
      const xml = windowsTaskXml(launch, user, `Serves Skill Atlas from ${launch.cli}.`);
      const temp = path.join(os.tmpdir(), `skill-atlas-task-${process.pid}.xml`);
      // schtasks reads task XML as UTF-16 with a byte order mark.
      await fs.writeFile(temp, Buffer.from(`\ufeff${xml}`, "utf16le"));
      try {
        await mustExec("schtasks", ["/Create", "/XML", temp, "/TN", name, "/F"]);
      } finally {
        await fs.rm(temp, { force: true });
      }
    },
    start: () => mustExec("schtasks", ["/Run", "/TN", name]).then(() => undefined),
    end: () => exec("schtasks", ["/End", "/TN", name]).then(() => undefined),
    remove: () => mustExec("schtasks", ["/Delete", "/TN", name, "/F"]).then(() => undefined),
  };
}

function macos(name: string, deps?: MechanismDeps): Mechanism {
  const exec = deps?.run ?? run;
  const mustExec = mustWith(exec);
  const removeFile = deps?.removeFile ?? ((target: string) => fs.rm(target, { force: true }));
  const label = name === "skill-atlas" ? "dev.skillatlas.server" : `dev.skillatlas.${name}`;
  const file = path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
  const domain = `gui/${process.getuid?.() ?? 0}`;
  return {
    kind: "launch-agent",
    async installed() {
      try {
        return await fs.readFile(file, "utf8");
      } catch {
        return null;
      }
    },
    async install(launch) {
      await exec("launchctl", ["bootout", `${domain}/${label}`]);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, launchdPlist(label, launch));
    },
    start: async () => {
      const loaded = await exec("launchctl", ["print", `${domain}/${label}`]);
      if (loaded.code === 0) await mustExec("launchctl", ["kickstart", `${domain}/${label}`]);
      else await mustExec("launchctl", ["bootstrap", domain, file]);
    },
    end: () => exec("launchctl", ["bootout", `${domain}/${label}`]).then(() => undefined),
    remove: async (options) => {
      // Skip bootout under --keep-running so launchd does not terminate a live server.
      if (!options?.keepRunning) await exec("launchctl", ["bootout", `${domain}/${label}`]);
      await removeFile(file);
    },
  };
}

function linux(name: string, deps?: MechanismDeps): Mechanism {
  const exec = deps?.run ?? run;
  const mustExec = mustWith(exec);
  const removeFile = deps?.removeFile ?? ((target: string) => fs.rm(target, { force: true }));
  const unit = `${name}.service`;
  const configHome = process.env["XDG_CONFIG_HOME"] ?? path.join(os.homedir(), ".config");
  const file = path.join(configHome, "systemd", "user", unit);
  return {
    kind: "systemd-user",
    async installed() {
      try {
        return await fs.readFile(file, "utf8");
      } catch {
        return null;
      }
    },
    async install(launch) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, systemdUnit("Skill Atlas", launch));
      await mustExec("systemctl", ["--user", "daemon-reload"]);
      await mustExec("systemctl", ["--user", "enable", unit]);
    },
    start: () => mustExec("systemctl", ["--user", "restart", unit]).then(() => undefined),
    end: () => exec("systemctl", ["--user", "stop", unit]).then(() => undefined),
    remove: async (options) => {
      const disableArgs = options?.keepRunning
        ? ["--user", "disable", unit]
        : ["--user", "disable", "--now", unit];
      await exec("systemctl", disableArgs);
      await removeFile(file);
      await exec("systemctl", ["--user", "daemon-reload"]);
    },
  };
}

export function mechanismFor(
  platform: NodeJS.Platform,
  name: string,
  deps?: MechanismDeps,
): Mechanism {
  if (platform === "win32") return windows(name, deps);
  if (platform === "darwin") return macos(name, deps);
  return linux(name, deps);
}

/** Stops the server through its control token. A server too old to have one must be stopped by hand. */
async function stopServer(dataDir: string, port: number): Promise<void> {
  const instance = await liveInstance(dataDir);
  if (instance !== null) {
    if (!(await requestShutdown(instance))) {
      throw new BlockedError(
        "STOP_FAILED",
        `The server at ${instance.url} did not stop within 5 s.`,
      );
    }
    return;
  }
  const answer = await health(`http://127.0.0.1:${port}`);
  if (answer !== null && answer.dataDirId === undefined && port === API_PORT) {
    throw new BlockedError(
      "LEGACY_SERVER",
      `An older Skill Atlas without a control token serves port ${port}. Stop that node process, then run this again.`,
    );
  }
}

export async function runAutostart(command: AutostartCommand, dataDir: string): Promise<ExitCode> {
  const name = command.taskName ?? "skill-atlas";
  const mechanism = mechanismFor(process.platform, name);
  const registered = await mechanism.installed();

  if (command.action === "status") {
    const running = await liveInstance(dataDir);
    const status = {
      installed: registered !== null,
      mechanism: mechanism.kind,
      command: registered,
      pointsAtThisInstall: registered?.includes(CLI_FILE) ?? false,
      running: running !== null,
      url: running?.url ?? null,
    };
    if (command.common.json) printJson(status);
    else {
      print(
        status.installed
          ? `Installed (${status.mechanism})${status.pointsAtThisInstall ? "" : ", for another copy of the CLI"}.`
          : "Not installed.",
      );
      print(status.running ? `Running at ${status.url}` : "Not running.");
    }
    return EXIT.ok;
  }

  if (command.action === "remove") {
    if (!command.keepRunning) await stopServer(dataDir, command.port);
    if (registered !== null) {
      if (!command.keepRunning) await mechanism.end();
      await mechanism.remove({ keepRunning: command.keepRunning });
    }
    print(
      registered === null
        ? "Autostart was not installed."
        : "Skill Atlas no longer starts at login.",
    );
    return EXIT.ok;
  }

  if (command.action === "install") {
    if (runsFromNpxCache()) {
      throw new BlockedError(
        "NPX_CACHE",
        "This CLI runs from the npx cache, which npm may clear. Install it first: npm i -g skill-atlas",
      );
    }
    const args = ["serve", "--port", String(command.port), "--no-open", "--no-attach"];
    if (command.common.dataDir !== undefined || process.env["SKILL_ATLAS_DATA"] !== undefined) {
      args.push("--data-dir", dataDir);
    }
    // `--home` has already been copied into SKILL_ATLAS_HOME.
    const home = process.env["SKILL_ATLAS_HOME"];
    if (home !== undefined) args.push("--home", path.resolve(home));
    await fs.mkdir(dataDir, { recursive: true });
    await stopServer(dataDir, command.port);
    await mechanism.install({
      node: process.execPath,
      cli: CLI_FILE,
      args,
      logFile: path.join(dataDir, "server.log"),
    });
  } else {
    if (registered === null) {
      throw new BlockedError(
        "NOT_INSTALLED",
        "Autostart is not installed. Run: skill-atlas autostart install",
      );
    }
    await stopServer(dataDir, command.port);
    await mechanism.end();
  }

  await mechanism.start();
  const running = await waitForInstance(dataDir, 20_000);
  if (running === null) {
    throw new BlockedError(
      "START_FAILED",
      `Skill Atlas did not start within 20 s. See ${path.join(dataDir, "server.log")}`,
    );
  }
  if (command.common.json)
    printJson({ installed: true, mechanism: mechanism.kind, url: running.url });
  else print(`Skill Atlas is running at ${running.url} and starts at login.`);
  return EXIT.ok;
}
