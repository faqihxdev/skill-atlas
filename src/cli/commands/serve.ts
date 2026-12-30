import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { PortInUseError, startServer } from "../../server/app/serve.ts";
import { log, reportError, sendLogsToStderr } from "../../server/shared/log.ts";
import { defaultDataDir, defaultRootsForDataDir } from "../../server/shared/plan.ts";
import { API_PORT, DEV_API_PORT, DEV_WEB_PORT, portFrom, urlHost } from "../../shared/ports.ts";
import type { Command, PortChoice } from "../args.ts";
import {
  acquireLock,
  dataDirId,
  health,
  liveInstance,
  waitForInstance,
  writeInstance,
  type Instance,
} from "../instance.ts";
import { BlockedError, EXIT, note, print, type ExitCode } from "../output.ts";
import { API_VERSION, BUILD_COMMIT, findWebDir, VERSION } from "../paths.ts";

type ServeCommand = Extract<Command, { name: "serve" }>;

function openBrowser(url: string): void {
  const command =
    process.platform === "win32"
      ? { file: "cmd", args: ["/c", "start", "", url] }
      : { file: process.platform === "darwin" ? "open" : "xdg-open", args: [url] };
  spawn(command.file, command.args, { detached: true, stdio: "ignore" }).unref();
}

/** Flag, then `SKILL_ATLAS_PORT`, then auto (or 4719 for a dev server). */
export function choosePort(
  flag: PortChoice | undefined,
  env: string | undefined,
  dev: boolean,
): PortChoice {
  if (flag !== undefined) return flag;
  if (env !== undefined)
    return { kind: "fixed", port: portFrom("SKILL_ATLAS_PORT", env, API_PORT) };
  return dev ? { kind: "fixed", port: DEV_API_PORT } : { kind: "auto" };
}

/**
 * `--data-dir`, then `SKILL_ATLAS_DATA`, then the owner's folder. A dev server or one given
 * `SKILL_ATLAS_PORT` keeps a folder per port, as agents and tests rely on.
 */
export function chooseDataDir(flag: string | undefined, port: PortChoice, dev: boolean): string {
  if (flag !== undefined) return path.resolve(flag);
  const perPort = dev || process.env["SKILL_ATLAS_PORT"] !== undefined;
  return path.resolve(defaultDataDir(perPort && port.kind === "fixed" ? port.port : null));
}

interface Ready {
  url: string;
  port: number;
  pid: number;
  dataDir: string;
  attached: boolean;
}

function announce(ready: Ready, jsonReady: boolean): void {
  if (jsonReady) {
    print(
      JSON.stringify({
        event: "ready",
        app: "skill-atlas",
        version: VERSION,
        apiVersion: API_VERSION,
        ...ready,
      }),
    );
  } else if (ready.attached) {
    note(`Skill Atlas is already running at ${ready.url}`);
  }
}

function fail(code: string, message: string, jsonReady: boolean): never {
  if (jsonReady) print(JSON.stringify({ event: "error", code, message }));
  throw new BlockedError(code, message);
}

/** A port answering as Skill Atlas for this data folder, including a copy too old to say so. */
async function ownerCopyOn(
  port: number,
  dataDir: string,
  host = "127.0.0.1",
): Promise<Instance | null> {
  const url = `http://${urlHost(host)}:${port}`;
  const answer = await health(url);
  if (answer === null) return null;
  const id = dataDirId(dataDir);
  // A copy from before /api/health named its data folder used the owner's folder on 4717.
  const legacyOwner =
    answer.dataDirId === undefined && port === API_PORT && id === dataDirId(defaultDataDir(null));
  if (answer.dataDirId !== id && !legacyOwner) return null;
  return {
    app: "skill-atlas",
    version: answer.version ?? "unknown",
    apiVersion: answer.apiVersion ?? 0,
    pid: answer.pid ?? 0,
    port,
    url,
    startedAt: "",
    controlToken: "",
    dataDirId: id,
  };
}

export async function runServe(command: ServeCommand): Promise<ExitCode> {
  const { flags } = command;
  if (flags.jsonReady) sendLogsToStderr();
  process.on("uncaughtExceptionMonitor", (error) => reportError("crash", error));

  const port = choosePort(flags.port, process.env["SKILL_ATLAS_PORT"], flags.dev);
  const dataDir = chooseDataDir(command.common.dataDir, port, flags.dev);
  const shouldOpen = flags.open ?? (process.stdout.isTTY && !flags.jsonReady);
  const webDir = findWebDir(flags.webDir ?? process.env["SKILL_ATLAS_DIST"]);
  if (flags.webDir !== undefined && webDir === null) {
    fail("WEB_MISSING", `No index.html in ${flags.webDir}.`, flags.jsonReady);
  }

  const join = (instance: Instance): ExitCode => {
    if (!flags.attach) {
      fail(
        "ALREADY_RUNNING",
        `Skill Atlas already serves this data folder at ${instance.url}.`,
        flags.jsonReady,
      );
    }
    announce(
      { url: instance.url, port: instance.port, pid: instance.pid, dataDir, attached: true },
      flags.jsonReady,
    );
    if (shouldOpen) openBrowser(instance.url);
    return EXIT.ok;
  };

  if (!flags.dev) {
    const running = await liveInstance(dataDir);
    if (running !== null) return join(running);
  }

  const lock = await acquireLock(dataDir);
  if (!lock.held) {
    const running = await waitForInstance(dataDir);
    if (running !== null && !flags.dev) return join(running);
    fail(
      "DATA_DIR_LOCKED",
      `Another Skill Atlas server holds ${dataDir}. Stop it, or pass --data-dir.`,
      flags.jsonReady,
    );
  }

  const ports = port.kind === "auto" ? [API_PORT, 0] : [port.port];
  if (!flags.dev && port.kind === "auto") {
    const owner = await ownerCopyOn(API_PORT, dataDir);
    if (owner !== null) {
      await lock.release();
      return join(owner);
    }
  }

  const token = randomBytes(24).toString("base64url");
  let stopping: Promise<void> | null = null;
  let server: Awaited<ReturnType<typeof startServer>>;
  const shutdown = () => {
    stopping ??= (async () => {
      log("stopping", {});
      await server.close().catch((error: unknown) => reportError("shutdown", error));
      await lock.release().catch((error: unknown) => reportError("shutdown", error));
      process.exit(0);
    })();
  };

  try {
    server = await startServer({
      roots: defaultRootsForDataDir(dataDir),
      host: flags.host,
      ports,
      webDir,
      projects: flags.projects,
      devWebPort: flags.dev
        ? portFrom("SKILL_ATLAS_WEB_PORT", process.env["SKILL_ATLAS_WEB_PORT"], DEV_WEB_PORT)
        : null,
      info: {
        version: VERSION,
        commit: BUILD_COMMIT,
        apiVersion: API_VERSION,
        dataDirId: dataDirId(dataDir),
        pid: process.pid,
      },
      control: { token, shutdown },
    });
  } catch (error) {
    await lock.release();
    if (error instanceof PortInUseError) {
      const owner = flags.dev
        ? null
        : await ownerCopyOn(error.ports[0] ?? API_PORT, dataDir, flags.host);
      if (owner !== null) return join(owner);
      fail(
        "PORT_IN_USE",
        `${error.message} Pick another with --port, or --port auto.`,
        flags.jsonReady,
      );
    }
    throw error;
  }

  if (port.kind === "auto" && server.port !== API_PORT) {
    log("port-busy", { wanted: API_PORT, using: server.port });
  }
  await writeInstance(dataDir, {
    app: "skill-atlas",
    version: VERSION,
    apiVersion: API_VERSION,
    pid: process.pid,
    port: server.port,
    url: server.url,
    startedAt: new Date().toISOString(),
    controlToken: token,
    dataDirId: dataDirId(dataDir),
  });

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (flags.exitWithStdin) {
    process.stdin.on("end", shutdown);
    process.stdin.on("close", shutdown);
    process.stdin.resume();
  }

  announce(
    { url: server.url, port: server.port, pid: process.pid, dataDir, attached: false },
    flags.jsonReady,
  );
  if (shouldOpen && webDir !== null) openBrowser(server.url);
  // The server keeps the process alive; shutdown() exits it.
  return new Promise<ExitCode>(() => undefined);
}
