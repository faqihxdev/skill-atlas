import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ConfigError, ProviderId } from "../../shared/atlas.ts";
import type { AtlasConfig } from "../../shared/config.ts";
import { API_PORT } from "../../shared/ports.ts";
import { CATALOG } from "./catalog.ts";
import { exists, expandTilde, pathKey, samePath, tildePath } from "./files.ts";
import type {
  AuditOptions,
  HubPlan,
  PlannedProvider,
  PlannedSkillRoot,
  Roots,
  ScanPlan,
} from "./model.ts";

type Env = Readonly<Record<string, string | undefined>>;

const DEFAULT_CORE: readonly ProviderId[] = ["claude", "codex", "antigravity"];
const DEFAULT_SYNC_NOTE = "synced";
const DESCRIPTION_CHARS = 1024;
const SKILL_LINES = 500;

/** Where per-user app data lives on each OS. */
function dataHome(env: Env, platform: NodeJS.Platform, realHome: string): string {
  if (platform === "win32") return env["LOCALAPPDATA"] ?? path.join(realHome, "AppData", "Local");
  if (platform === "darwin") return path.join(realHome, "Library", "Application Support");
  const xdg = env["XDG_DATA_HOME"];
  return xdg && path.isAbsolute(xdg) ? xdg : path.join(realHome, ".local", "share");
}

/**
 * Only the owner's port gets the owner's data; a server on any other port has its own folder. The
 * real home is used, never `SKILL_ATLAS_HOME`, so scanning a fixture never writes into it.
 */
export function dataDirFor(
  port: number,
  env: Env,
  platform: NodeJS.Platform,
  realHome: string,
): string {
  const override = env["SKILL_ATLAS_DATA"];
  if (override) return path.resolve(override);
  const folder = port === API_PORT ? "skill-atlas" : `skill-atlas-${port}`;
  const preferred = path.join(dataHome(env, platform, realHome), folder);
  // macOS users of the old `~/.local/share` fallback keep their dismissals.
  const legacy = path.join(realHome, ".local", "share", folder);
  return !existsSync(preferred) && legacy !== preferred && existsSync(legacy) ? legacy : preferred;
}

/** A config file outside the data folder is read and watched, never written. */
export function configFileFor(dataDir: string, env: Env): { file: string; managed: boolean } {
  const override = env["SKILL_ATLAS_CONFIG"];
  if (!override) return { file: path.join(dataDir, "config.json"), managed: false };
  const file = path.resolve(override);
  return { file, managed: !samePath(path.dirname(file), dataDir) };
}

export function rootsFor(home: string, dataDir: string, env: Env = {}): Roots {
  const agentsRoot = path.join(home, ".agents");
  const claudeEnv = env["CLAUDE_CONFIG_DIR"];
  const claudeDir = claudeEnv ? path.resolve(claudeEnv) : path.join(home, ".claude");
  const geminiParent = env["GEMINI_CLI_HOME"] ? path.resolve(env["GEMINI_CLI_HOME"]) : home;
  const xdgConfig = env["XDG_CONFIG_HOME"];
  const opencodeDir = env["OPENCODE_CONFIG_DIR"]
    ? path.resolve(env["OPENCODE_CONFIG_DIR"])
    : path.join(
        xdgConfig && path.isAbsolute(xdgConfig) ? xdgConfig : path.join(home, ".config"),
        "opencode",
      );
  const cursorDir = path.join(home, ".cursor");
  return {
    home,
    agentsRoot,
    skillsRoot: path.join(agentsRoot, "skills"),
    claudeDir,
    claudeJson: claudeEnv ? path.join(claudeDir, ".claude.json") : path.join(home, ".claude.json"),
    codexDir: env["CODEX_HOME"] ? path.resolve(env["CODEX_HOME"]) : path.join(home, ".codex"),
    geminiDir: path.join(geminiParent, ".gemini"),
    opencodeDir,
    opencodeConfig: path.join(opencodeDir, "opencode.json"),
    cursorDir,
    cursorMcp: path.join(cursorDir, "mcp.json"),
    dataDir,
    env,
  };
}

const PROVIDER_ENV = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GEMINI_CLI_HOME",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_DISABLE_CLAUDE_CODE",
  "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT",
  "XDG_CONFIG_HOME",
];

export function homeDir(): string {
  return process.env["SKILL_ATLAS_HOME"] ?? os.homedir();
}

export function defaultDataDir(port: number | null): string {
  return dataDirFor(port ?? API_PORT, process.env, process.platform, os.homedir());
}

/**
 * The server's own locations for an explicit `dataDir`. With `SKILL_ATLAS_HOME` set the scanner
 * reads a copy or a fixture, so provider environment variables are ignored.
 */
export function defaultRootsForDataDir(dataDir: string): Roots {
  const fixtureHome = process.env["SKILL_ATLAS_HOME"];
  const home = fixtureHome ?? os.homedir();
  const env: Record<string, string | undefined> = {};
  if (fixtureHome === undefined) {
    for (const name of PROVIDER_ENV) env[name] = process.env[name];
  }
  return rootsFor(home, dataDir, env);
}

const HOME_ENV: Partial<Record<ProviderId, string>> = {
  claude: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
  gemini: "GEMINI_CLI_HOME",
  antigravity: "GEMINI_CLI_HOME",
  opencode: "OPENCODE_CONFIG_DIR",
};

function homeOf(roots: Roots, id: ProviderId): string {
  switch (id) {
    case "claude":
      return roots.claudeDir;
    case "codex":
      return roots.codexDir;
    case "antigravity":
    case "gemini":
      return roots.geminiDir;
    case "opencode":
      return roots.opencodeDir;
    case "cursor":
      return roots.cursorDir;
  }
}

/** Applies config.json's hub and provider homes on top of the defaults and the environment. */
function effectiveRoots(base: Roots, config: AtlasConfig): Roots {
  const roots = { ...base };
  const hub = config.roots?.hub;
  if (typeof hub === "string") {
    roots.agentsRoot = expandTilde(hub, base.home);
    roots.skillsRoot = path.join(roots.agentsRoot, "skills");
  }
  const homeFor = (id: ProviderId) => {
    const value = config.providers?.[id]?.home;
    return value === undefined ? null : expandTilde(value, base.home);
  };
  const claude = homeFor("claude");
  if (claude) {
    roots.claudeDir = claude;
    roots.claudeJson = path.join(claude, ".claude.json");
  }
  const codex = homeFor("codex");
  if (codex) roots.codexDir = codex;
  const gemini = homeFor("gemini") ?? homeFor("antigravity");
  if (gemini) roots.geminiDir = gemini;
  const opencode = homeFor("opencode");
  if (opencode) {
    roots.opencodeDir = opencode;
    roots.opencodeConfig = path.join(opencode, "opencode.json");
  }
  const cursor = homeFor("cursor");
  if (cursor) {
    roots.cursorDir = cursor;
    roots.cursorMcp = path.join(cursor, "mcp.json");
  }
  return roots;
}

async function existing(file: string): Promise<string | null> {
  return (await exists(file)) ? file : null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const BUNDLED_SETUP_SKILL = "skill-atlas-setup";
const BUNDLED_INSTALL_MARKER = ".skill-atlas-install.json";

/**
 * True when `~/.agents/skills` holds at least one real skill beyond Skill Atlas's own bundled setup
 * skill. Connecting Shared creates `~/.agents/skills/skill-atlas-setup`, which must not hide a
 * user's Claude/Codex skills in `providerSkills: "auto"` mode.
 */
async function hubHasUserSkills(skillsDir: string): Promise<boolean> {
  let entries;
  try {
    entries = await fs.readdir(skillsDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (
      entry.name === BUNDLED_SETUP_SKILL &&
      existsSync(path.join(skillsDir, entry.name, BUNDLED_INSTALL_MARKER))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

export interface PlanInput {
  config: AtlasConfig;
  configError?: ConfigError | null;
}

export async function buildPlan(base: Roots, input: PlanInput): Promise<ScanPlan> {
  const { config } = input;
  const roots = effectiveRoots(base, config);
  const hubOff = config.roots?.hub === null;

  const [hub, detections] = await Promise.all([
    (async (): Promise<HubPlan | null> => {
      if (hubOff) return null;
      const registryPath = config.roots?.registry;
      const syncPath = config.roots?.syncList;
      const [agentsMd, registry, syncList, skillsDirExists] = await Promise.all([
        existing(path.join(roots.agentsRoot, "AGENTS.md")),
        registryPath === null
          ? null
          : existing(
              registryPath === undefined
                ? path.join(roots.agentsRoot, "REGISTRY.md")
                : expandTilde(registryPath, roots.home),
            ),
        syncPath === null
          ? null
          : existing(
              syncPath === undefined
                ? path.join(roots.skillsRoot, ".mac-sync")
                : expandTilde(syncPath, roots.home),
            ),
        exists(roots.skillsRoot),
      ]);
      return {
        dir: roots.agentsRoot,
        skillsDir: roots.skillsRoot,
        agentsMd,
        registry,
        syncList,
        skillsDirExists,
      };
    })(),
    Promise.all(
      CATALOG.map(async (spec) => {
        const found = await Promise.all(spec.markers(roots).map((marker) => exists(marker)));
        return found.some(Boolean);
      }),
    ),
  ]);

  const curated = hub?.agentsMd !== null && hub !== null;
  const providers: PlannedProvider[] = CATALOG.map((spec, index) => {
    const override = config.providers?.[spec.id];
    const detected = detections[index] ?? false;
    const switchedOn = override?.enabled ?? "auto";
    const enabled = switchedOn === "on" || (switchedOn === "auto" && detected);
    const envName = HOME_ENV[spec.id];
    return {
      id: spec.id,
      detected,
      enabled,
      core: enabled && (override?.core ?? (curated && DEFAULT_CORE.includes(spec.id))),
      home: homeOf(roots, spec.id),
      homeSource:
        override?.home !== undefined ? "config" : envName && roots.env[envName] ? "env" : "default",
    };
  });
  const enabled = new Set(providers.filter((p) => p.enabled).map((p) => p.id));

  const skillRoots: PlannedSkillRoot[] = [];
  const seen = new Set<string>();
  const addRoot = (root: PlannedSkillRoot) => {
    const key = pathKey(root.path);
    if (seen.has(key)) return;
    seen.add(key);
    skillRoots.push(root);
  };
  for (const [index, raw] of (config.roots?.skills ?? []).entries()) {
    const abs = expandTilde(raw, roots.home);
    addRoot({
      id: `root-${index + 1}`,
      path: abs,
      label: tildePath(abs, roots.home),
      origin: "config",
      requireSkillFile: false,
      managed: [],
    });
  }
  if (hub) {
    addRoot({
      id: "hub",
      path: hub.skillsDir,
      label: tildePath(hub.skillsDir, roots.home),
      origin: "hub",
      requireSkillFile: false,
      managed: [],
    });
  }
  const mode = config.roots?.providerSkills ?? "auto";
  const includeProviderRoots =
    mode === "include" ||
    (mode === "auto" && !(hub?.skillsDirExists && (await hubHasUserSkills(hub.skillsDir))));
  const providerSkillDirs: ScanPlan["providerSkillDirs"] = {};
  const ownSkillDirs: ScanPlan["ownSkillDirs"] = {};
  for (const spec of CATALOG) {
    if (!enabled.has(spec.id)) continue;
    providerSkillDirs[spec.id] = spec.userSkillDirs(roots);
    const own = spec.ownSkillDir(roots);
    ownSkillDirs[spec.id] = own;
    if (includeProviderRoots) {
      addRoot({
        id: spec.id,
        path: own,
        label: tildePath(own, roots.home),
        origin: spec.id,
        requireSkillFile: true,
        managed: spec.managed,
      });
    }
  }

  const extraDirs = (list: readonly string[] | undefined, prefix: string) =>
    (list ?? []).map((raw, index) => ({
      prefix: `@${prefix}-${index + 1}/`,
      path: expandTilde(raw, roots.home),
    }));
  const notesDirs = [
    ...(hub ? [{ prefix: "", path: path.join(hub.dir, "notes") }] : []),
    ...extraDirs(config.roots?.notes, "notes"),
  ];
  const toolsDirs = [
    ...(hub ? [{ prefix: "", path: path.join(hub.dir, "tools") }] : []),
    ...extraDirs(config.roots?.tools, "tools"),
  ];

  const syncNoteText = config.audit?.syncList?.notePattern ?? DEFAULT_SYNC_NOTE;
  const audit: AuditOptions = {
    core: new Set(providers.filter((p) => p.core).map((p) => p.id)),
    disabled: new Set(config.audit?.disabledRules ?? []),
    descriptionChars: config.audit?.thresholds?.descriptionChars ?? DESCRIPTION_CHARS,
    skillLines: config.audit?.thresholds?.skillLines ?? SKILL_LINES,
    syncNote: new RegExp(`(?<!not )${escapeRegExp(syncNoteText)}`, "i"),
    syncNoteText,
    configError: input.configError ?? null,
  };

  return {
    roots,
    hub,
    providers,
    enabled,
    skillRoots,
    providerSkillDirs,
    ownSkillDirs,
    notesDirs,
    toolsDirs,
    groups: config.groups ?? {},
    audit,
    config,
  };
}
