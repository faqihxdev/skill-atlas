import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  AGENT_BACKEND_IDS,
  type AgentBackendId,
  type ChatBackendInfo,
} from "../../../../shared/atlas.ts";
import { exists, tildePath } from "../../../shared/files.ts";
import { runBrief, unwrapShim } from "./spawn.ts";
import { BACKENDS, type Command } from "./types.ts";

type Source = NonNullable<ChatBackendInfo["source"]>;

export interface Detection {
  id: AgentBackendId;
  installed: boolean;
  supported: boolean;
  version: string | null;
  command: Command | null;
  /** The file that was found, before its shim was unwrapped. */
  found: string | null;
  source: Source | null;
  /** Extra arguments that start the CLI's ACP mode, when its help names one. */
  acpArgs: string[];
  reason?: string;
}

/** Runs `command args` and returns stdout, or null. Tests pass their own. */
type Probe = (command: Command, args: readonly string[]) => Promise<string | null>;

export interface DetectOptions {
  env: NodeJS.ProcessEnv;
  /** `chat.cliPaths` from the owner's config. */
  cliPaths?: Partial<Record<AgentBackendId, string>>;
  probe?: Probe;
}

const ENV_OVERRIDE: Record<AgentBackendId, string> = {
  claude: "SKILL_ATLAS_CLAUDE",
  codex: "SKILL_ATLAS_CODEX",
  opencode: "SKILL_ATLAS_OPENCODE",
  antigravity: "SKILL_ATLAS_ANTIGRAVITY",
  gemini: "SKILL_ATLAS_GEMINI",
};

const defaultProbe: Probe = (command, args) =>
  runBrief(command, args, { timeoutMs: 3000, maxBytes: 16 * 1024 });

function homeOf(env: NodeJS.ProcessEnv): string {
  return env["USERPROFILE"] ?? env["HOME"] ?? os.homedir();
}

function fileNames(binary: string): string[] {
  return process.platform === "win32"
    ? [`${binary}.exe`, `${binary}.cmd`, `${binary}.bat`]
    : [binary];
}

/** Folders installers use that a login task's short PATH may lack. */
function knownDirs(id: AgentBackendId, env: NodeJS.ProcessEnv): string[] {
  const home = homeOf(env);
  const dirs = [".local/bin", ".bun/bin", ".cargo/bin", ".volta/bin", ".npm-global/bin"].map(
    (dir) => path.join(home, dir),
  );
  if (process.platform === "win32") {
    const appData = env["APPDATA"];
    const local = env["LOCALAPPDATA"];
    if (appData) dirs.push(path.join(appData, "npm"));
    if (local) {
      dirs.push(path.join(local, "pnpm"), path.join(local, "Microsoft", "WinGet", "Links"));
      if (id === "antigravity") dirs.push(path.join(local, "agy", "bin"));
    }
    dirs.push(path.join(home, "scoop", "shims"));
  } else if (process.platform === "darwin") {
    dirs.push("/opt/homebrew/bin", "/usr/local/bin");
  } else {
    dirs.push(
      "/usr/local/bin",
      "/usr/bin",
      "/snap/bin",
      path.join(home, ".linuxbrew", "bin"),
      "/home/linuxbrew/.linuxbrew/bin",
    );
  }
  return dirs;
}

async function firstIn(dirs: readonly string[], names: readonly string[]): Promise<string | null> {
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (await exists(file)) return file;
    }
  }
  return null;
}

interface Located {
  file: string | null;
  source: Source;
}

const SAFE_RELEASE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const t3ActiveSchema = z.object({ releaseId: z.string().regex(SAFE_RELEASE_ID) });

/** T3 Code caches its managed Antigravity ACP binary under `~/.t3/tools/antigravity-acp/<plat>-<arch>`. */
async function t3AntigravityDirs(home: string): Promise<string[]> {
  const base = path.join(
    home,
    ".t3",
    "tools",
    "antigravity-acp",
    `${process.platform}-${process.arch}`,
  );
  const dirs: string[] = [];
  try {
    const parsed = t3ActiveSchema.safeParse(
      JSON.parse(await fs.readFile(path.join(base, "active.json"), "utf8")),
    );
    if (parsed.success) {
      dirs.push(path.join(base, "versions", parsed.data.releaseId));
    }
  } catch {
    // No active.json; fall back to scanning versions below.
  }
  try {
    const versionsDir = path.join(base, "versions");
    const entries = await fs.readdir(versionsDir, { withFileTypes: true });
    const candidates = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && SAFE_RELEASE_ID.test(entry.name))
        .map(async (entry) => {
          const dir = path.join(versionsDir, entry.name);
          const stat = await fs.stat(dir).catch(() => null);
          return { dir, mtimeMs: stat?.mtimeMs ?? 0 };
        }),
    );
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const { dir } of candidates) {
      if (!dirs.includes(dir)) dirs.push(dir);
    }
  } catch {
    // No managed T3 antigravity-acp cache.
  }
  return dirs;
}

/** env override, then config, then PATH, then known install folders; the first hit wins. */
async function locate(id: AgentBackendId, options: DetectOptions): Promise<Located | null> {
  const override = options.env[ENV_OVERRIDE[id]];
  if (override) return { file: (await exists(override)) ? override : null, source: "env" };
  const configured = options.cliPaths?.[id];
  if (configured) return { file: (await exists(configured)) ? configured : null, source: "config" };
  const names = fileNames(BACKENDS[id].binary);
  const pathDirs = (options.env["PATH"] ?? options.env["Path"] ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  const onPath = await firstIn(pathDirs, names);
  if (onPath) return { file: onPath, source: "path" };
  const extraDirs = id === "antigravity" ? await t3AntigravityDirs(homeOf(options.env)) : [];
  const known = await firstIn([...knownDirs(id, options.env), ...extraDirs], names);
  return known ? { file: known, source: "known-dir" } : null;
}

/** The command to start a backend, without running it. Missing or unusable gives null. */
export async function resolveCommand(
  id: AgentBackendId,
  options: DetectOptions,
): Promise<Command | null> {
  const located = await locate(id, options);
  if (!located?.file) return null;
  const unwrapped = await unwrapShim(located.file);
  return unwrapped.kind === "ok" ? unwrapped.command : null;
}

export function parseVersion(text: string): string | null {
  return /\d+\.\d+\.\d+/.exec(text)?.[0] ?? null;
}

/** The flag that starts ACP mode, as the CLI's own help spells it. */
export function acpFlag(help: string): string | null {
  return /(?:^|\s)(--[a-z-]*\bacp\b[a-z-]*|--[a-z-]*-acp)(?=[\s,=]|$)/im.exec(help)?.[1] ?? null;
}

async function detectOne(id: AgentBackendId, options: DetectOptions): Promise<Detection> {
  const probe = options.probe ?? defaultProbe;
  const missing: Detection = {
    id,
    installed: false,
    supported: false,
    version: null,
    command: null,
    found: null,
    source: null,
    acpArgs: [],
  };
  const located = await locate(id, options);
  if (!located) return missing;
  if (!located.file) {
    return { ...missing, source: located.source, reason: "The path set for it does not exist." };
  }
  const base = { ...missing, installed: true, found: located.file, source: located.source };
  const unwrapped = await unwrapShim(located.file);
  if (unwrapped.kind === "stale") {
    return { ...base, reason: "The launcher points at a file that is gone." };
  }
  if (unwrapped.kind === "unsupported") {
    return { ...base, reason: "Skill Atlas cannot start this kind of file without a shell." };
  }
  const command = unwrapped.command;
  const version = parseVersion((await probe(command, ["--version"])) ?? "");
  if (id === "gemini") {
    const flag = acpFlag((await probe(command, ["--help"])) ?? "");
    if (!flag) {
      return {
        ...base,
        command,
        version,
        reason: "This version has no ACP mode, which Skill Atlas needs.",
      };
    }
    return { ...base, command, version, supported: true, acpArgs: [flag] };
  }
  return { ...base, command, version, supported: true };
}

export function detectBackends(options: DetectOptions): Promise<Detection[]> {
  return Promise.all(AGENT_BACKEND_IDS.map((id) => detectOne(id, options)));
}

export function backendInfo(detection: Detection, env: NodeJS.ProcessEnv): ChatBackendInfo {
  const meta = BACKENDS[detection.id];
  return {
    id: detection.id,
    label: meta.label,
    installed: detection.installed,
    supported: detection.supported,
    version: detection.version,
    testedVersion: meta.testedVersion,
    source: detection.source,
    command: detection.found ? tildePath(detection.found, homeOf(env)) : null,
    readOnly: meta.readOnly,
    keepsLocalLogs: meta.keepsLocalLogs,
    models: meta.models,
    ...(detection.reason ? { reason: detection.reason } : {}),
  };
}
