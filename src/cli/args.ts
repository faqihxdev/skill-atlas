import { parseArgs, type ParseArgsConfig } from "node:util";
import { API_PORT } from "../shared/ports.ts";
import { UsageError } from "./output.ts";

/** `auto`: the owner's port when free, else any. A number is strict. 0 always asks the system. */
export type PortChoice = { kind: "auto" } | { kind: "fixed"; port: number };

/** Flags every command takes. */
interface Common {
  home: string | undefined;
  dataDir: string | undefined;
  json: boolean;
}

interface ServeFlags {
  port: PortChoice | undefined;
  host: string;
  projects: string[];
  open: boolean | undefined;
  webDir: string | undefined;
  jsonReady: boolean;
  exitWithStdin: boolean;
  attach: boolean;
  dev: boolean;
}

type ConfigAction = "path" | "show" | "schema" | "validate" | "get" | "set" | "revert";
type AutostartAction = "install" | "remove" | "restart" | "status";

export type Command =
  | { name: "help"; topic: string | undefined }
  | { name: "version" }
  | { name: "serve"; common: Common; flags: ServeFlags }
  | { name: "doctor"; common: Common }
  | {
      name: "config";
      common: Common;
      action: ConfigAction;
      args: string[];
      dryRun: boolean;
      ifMatch: string | undefined;
    }
  | { name: "skill-path"; common: Common }
  | { name: "skill-status"; common: Common }
  | {
      name: "install-skill";
      common: Common;
      provider: string;
      target: string | undefined;
      dryRun: boolean;
      force: boolean;
    }
  | {
      name: "uninstall-skill";
      common: Common;
      provider: string;
      target: string | undefined;
      force: boolean;
    }
  | {
      name: "autostart";
      common: Common;
      action: AutostartAction;
      port: number;
      taskName: string | undefined;
      keepRunning: boolean;
    };

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

const COMMON = {
  home: { type: "string" },
  "data-dir": { type: "string" },
  json: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
} as const satisfies ParseArgsConfig["options"];

export function parsePort(raw: string): PortChoice {
  if (raw === "auto") return { kind: "auto" };
  const port = Number(raw);
  if (Number.isInteger(port) && (port === 0 || (port >= 1024 && port <= 65535))) {
    return { kind: "fixed", port };
  }
  throw new UsageError(`--port takes auto, 0 or a number from 1024 to 65535, not "${raw}".`);
}

function read<O extends NonNullable<ParseArgsConfig["options"]>>(args: string[], options: O) {
  try {
    return parseArgs({
      args,
      options: { ...COMMON, ...options },
      allowPositionals: true,
      allowNegative: true,
      strict: true,
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

function common(values: { home?: string; "data-dir"?: string; json?: boolean }): Common {
  return { home: values.home, dataDir: values["data-dir"], json: values.json ?? false };
}

function oneOf<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  what: string,
): T {
  const match = allowed.find((item) => item === value);
  if (match === undefined) {
    throw new UsageError(
      `${what} must be one of ${allowed.join(", ")}${value ? `, not "${value}"` : ""}.`,
    );
  }
  return match;
}

function noExtra(positionals: string[], from: number): void {
  if (positionals.length > from) {
    throw new UsageError(`Unexpected argument "${positionals[from]}".`);
  }
}

export function parseCommand(argv: readonly string[]): Command {
  const [first, ...rest] = argv;
  if (first === "--version" || first === "-v" || first === "version") return { name: "version" };
  if (first === "help" || first === "--help" || first === "-h") {
    return { name: "help", topic: rest[0] };
  }
  const isFlag = first === undefined || first.startsWith("-");
  const name = isFlag ? "serve" : first;
  const args = isFlag ? [...argv] : rest;

  switch (name) {
    case "serve": {
      const { values, positionals } = read(args, {
        port: { type: "string" },
        host: { type: "string", default: "127.0.0.1" },
        project: { type: "string", multiple: true },
        open: { type: "boolean" },
        "web-dir": { type: "string" },
        "json-ready": { type: "boolean", default: false },
        "exit-with-stdin": { type: "boolean", default: false },
        attach: { type: "boolean", default: true },
        dev: { type: "boolean", default: false },
      });
      if (values.help) return { name: "help", topic: "serve" };
      noExtra(positionals, 0);
      if (!LOOPBACK.has(values.host)) {
        throw new UsageError(
          `--host must be 127.0.0.1, ::1 or localhost. The API serves file contents, so it never listens beyond this computer.`,
        );
      }
      return {
        name: "serve",
        common: common(values),
        flags: {
          port: values.port === undefined ? undefined : parsePort(values.port),
          host: values.host === "localhost" ? "127.0.0.1" : values.host,
          projects: values.project ?? [],
          open: values.open,
          webDir: values["web-dir"],
          jsonReady: values["json-ready"],
          exitWithStdin: values["exit-with-stdin"],
          attach: values.attach,
          dev: values.dev,
        },
      };
    }
    case "doctor": {
      const { values, positionals } = read(args, {});
      if (values.help) return { name: "help", topic: "doctor" };
      noExtra(positionals, 0);
      return { name: "doctor", common: common(values) };
    }
    case "config": {
      const { values, positionals } = read(args, {
        "dry-run": { type: "boolean", default: false },
        "if-match": { type: "string" },
      });
      if (values.help) return { name: "help", topic: "config" };
      const action = oneOf(
        positionals[0],
        ["path", "show", "schema", "validate", "get", "set", "revert"],
        "config",
      );
      const limits: Record<ConfigAction, [number, number]> = {
        path: [0, 0],
        show: [0, 0],
        schema: [0, 0],
        validate: [0, 1],
        get: [0, 1],
        set: [1, 2],
        revert: [0, 0],
      };
      const [min, max] = limits[action];
      const extra = positionals.slice(1);
      if (extra.length < min || extra.length > max) {
        throw new UsageError(
          `config ${action} takes ${min === max ? min : `${min} to ${max}`} argument(s).`,
        );
      }
      return {
        name: "config",
        common: common(values),
        action,
        args: extra,
        dryRun: values["dry-run"],
        ifMatch: values["if-match"],
      };
    }
    case "skill": {
      const { values, positionals } = read(args, {});
      if (values.help) return { name: "help", topic: "skill" };
      const sub = oneOf(positionals[0], ["path", "status"], "skill");
      noExtra(positionals, 1);
      return { name: sub === "status" ? "skill-status" : "skill-path", common: common(values) };
    }
    case "install-skill": {
      const { values, positionals } = read(args, {
        provider: { type: "string", default: "agents" },
        target: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
      });
      if (values.help) return { name: "help", topic: "install-skill" };
      noExtra(positionals, 0);
      return {
        name: "install-skill",
        common: common(values),
        provider: values.provider,
        target: values.target,
        dryRun: values["dry-run"],
        force: values.force,
      };
    }
    case "uninstall-skill": {
      const { values, positionals } = read(args, {
        provider: { type: "string", default: "agents" },
        target: { type: "string" },
        force: { type: "boolean", default: false },
      });
      if (values.help) return { name: "help", topic: "install-skill" };
      noExtra(positionals, 0);
      return {
        name: "uninstall-skill",
        common: common(values),
        provider: values.provider,
        target: values.target,
        force: values.force,
      };
    }
    case "autostart": {
      const { values, positionals } = read(args, {
        port: { type: "string" },
        name: { type: "string" },
        "keep-running": { type: "boolean", default: false },
      });
      if (values.help) return { name: "help", topic: "autostart" };
      const action = oneOf(positionals[0], ["install", "remove", "restart", "status"], "autostart");
      noExtra(positionals, 1);
      if (values["keep-running"] && action !== "remove") {
        throw new UsageError("--keep-running is only valid with autostart remove.");
      }
      const port =
        values.port === undefined ? { kind: "fixed", port: API_PORT } : parsePort(values.port);
      if (port.kind !== "fixed" || port.port === 0) {
        throw new UsageError("autostart needs a fixed --port, so bookmarks keep working.");
      }
      if (values.name !== undefined && !/^[\w.-]{1,64}$/.test(values.name)) {
        throw new UsageError("--name may hold letters, digits, dots, dashes and underscores.");
      }
      return {
        name: "autostart",
        common: common(values),
        action,
        port: port.port,
        taskName: values.name,
        keepRunning: values["keep-running"],
      };
    }
    default:
      throw new UsageError(`Unknown command "${name}". Run "skill-atlas help".`);
  }
}

export const HELP: Record<string, string> = {
  main: `skill-atlas: map and audit your agent skills, instruction files and MCP servers.

Usage
  skill-atlas [serve] [flags]          start the app, or join the one already running
  skill-atlas doctor [--json]          check this computer's setup
  skill-atlas config <action>          path | show | schema | validate [file] | get [pointer] | set ... | revert
  skill-atlas skill path               where the bundled skill-atlas-setup skill is
  skill-atlas install-skill            copy that skill into an agent's skills folder
  skill-atlas autostart <action>       install | remove | restart | status
  skill-atlas help <command>           more about one command

Every command takes --home <dir> (the home folder to map) and --data-dir <dir>.
Exit codes: 0 ok, 1 usage error, 2 a check failed, 3 blocked.`,
  serve: `skill-atlas serve [flags]

  --port auto|0|<n>     auto (default): 4717 when free, else any free port. A number is strict.
  --host <addr>         127.0.0.1 (default), ::1 or localhost only
  --open, --no-open     open the browser once it answers (default: when run in a terminal)
  --data-dir <dir>      where dismissals, config.json and instance.json live
  --web-dir <dir>       the built UI (default: next to this CLI)
  --project <path>      a project folder to map for this session (repeatable)
  --json-ready          print one JSON line on stdout when listening, logs go to stderr
  --exit-with-stdin     stop gracefully when stdin closes (used by the desktop app)
  --no-attach           exit 3 instead of joining a server that already owns the data folder
  --dev                 development server on 4719 with its own data folder`,
  doctor: `skill-atlas doctor [--json]

Read-only checks: Node, the built UI, the data folder, config.json, the running instance,
port 4717, agent folders and autostart. With --json it also lists the providers, skill folders,
workspaces and chat CLIs that the app would use. Exit 2 when any check fails. Prints paths,
versions and states only, never values from config files or the environment.`,
  config: `skill-atlas config <action>

  path                    the config file, and whether it is managed (read-only)
  show                    the whole config with its status, etag and issues
  schema                  the JSON Schema
  validate [file|-]       check the live file or a candidate; exit 2 with pointer-located issues
  get [pointer]           one value, e.g. /roots/skills
  set <pointer> <json>    replace one value
  set <merge-patch|@file|->   apply a JSON Merge Patch (RFC 7396)
     --dry-run            print the change without writing it
     --if-match <etag>    refuse when the file changed since you read it
  revert                  undo the last change made by set or the app's settings page
     --if-match <etag>    refuse when the file changed since you read it

set checks the schema and that folders it adds exist and are safe to scan.`,
  skill: `skill-atlas skill path | status [--json]

  path    where the bundled skill-atlas-setup skill is
  status  which agent skill folders currently have skill-atlas-setup installed`,
  "install-skill": `skill-atlas install-skill [--provider <id|all>] [--target <dir>] [--dry-run] [--force]

Copies the bundled skill-atlas-setup skill into an agent's skills folder.
  --provider   agents (default, ~/.agents/skills), claude, codex, antigravity, opencode, cursor,
               or all (every one whose folder exists)
  --target     any other skills folder
  --force      replace a copy that was changed after it was installed`,
  autostart: `skill-atlas autostart install|remove|restart|status [--port <n>] [--json]

Starts Skill Atlas at login: a Scheduled Task on Windows, a LaunchAgent on macOS, a systemd
user unit on Linux. Run it from an installed copy (npm i -g skill-atlas), not from npx.
  --port          the fixed port it serves on (default 4717)
  --keep-running  with remove, unregister login startup without stopping the live server`,
};
