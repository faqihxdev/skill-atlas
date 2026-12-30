import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { parse as parseToml } from "smol-toml";
import type { ProviderId, ProviderNode, Wiring } from "../../../shared/atlas.ts";
import { PROVIDER_NAMES } from "../../../shared/providers.ts";
import { sharedSkillsDir, type McpPicker } from "../../shared/catalog.ts";
import {
  exists,
  foldCase,
  linkTarget,
  pathKey,
  samePath,
  sameStat,
  tildePath,
  type FileStatSignature,
} from "../../shared/files.ts";
import { isMissing, reportError } from "../../shared/log.ts";
import type { ScanPlan, UnreadableConfig } from "../../shared/model.ts";
import type { ScanCache } from "./cache.ts";

export interface McpEntry {
  id: string;
  transport: "stdio" | "http" | null;
  /** Executable name or URL origin only. */
  target: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads only what identifies a server. Arguments, headers and env values can hold
 * tokens, so they never leave this function.
 */
function describeServer(id: string, config: unknown): McpEntry {
  if (!isRecord(config)) return { id, transport: null, target: null };
  const url = config["url"] ?? config["serverUrl"] ?? config["httpUrl"];
  if (typeof url === "string") {
    let origin: string | null = null;
    try {
      origin = new URL(url).origin;
    } catch {
      origin = null;
    }
    return { id, transport: "http", target: origin };
  }
  const command = Array.isArray(config["command"]) ? config["command"][0] : config["command"];
  if (typeof command === "string") {
    return { id, transport: "stdio", target: path.basename(command.replaceAll("\\", "/")) };
  }
  return { id, transport: null, target: null };
}

function describeServers(servers: unknown): McpEntry[] {
  if (!isRecord(servers)) return [];
  return Object.entries(servers).map(([id, config]) => describeServer(id, config));
}

function opencodeServers(raw: Record<string, unknown>): McpEntry[] {
  if (!isRecord(raw["mcp"])) return [];
  const mcp = raw["mcp"];
  const nested = mcp["servers"];
  const looksLikeServer = isRecord(nested) && ("command" in nested || "url" in nested);
  return describeServers(isRecord(nested) && !looksLikeServer ? nested : mcp);
}

/** The servers a config file names, by the shape its harness uses. */
export function pickServers(raw: Record<string, unknown>, picker: McpPicker): McpEntry[] {
  switch (picker) {
    case "mcpServers":
      return describeServers(raw["mcpServers"]);
    case "mcp_servers":
      return describeServers(raw["mcp_servers"]);
    case "opencode":
      return opencodeServers(raw);
  }
}

export type ParsedConfig<T> =
  | { state: "missing" }
  | { state: "ok"; value: T }
  | { state: "unreadable"; reason: string };

type ConfigFormat = "JSON" | "JSONC" | "TOML";

const REREAD_MS = 200;
const UNOPENABLE = "The file could not be opened.";

/** Drops `//` and `/* *\/` comments and trailing commas outside strings, as JSONC allows. */
export function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (inString) {
      out += char;
      if (char === "\\") {
        out += next ?? "";
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
    } else if (char === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
    } else if (char === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
    } else {
      out += char;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** Parser messages quote the line they stopped at, which can hold a token, so they are dropped. */
function parseConfig(text: string, format: ConfigFormat): Record<string, unknown> | null {
  try {
    const value: unknown =
      format === "TOML"
        ? parseToml(text)
        : JSON.parse(format === "JSONC" ? stripJsonComments(text) : text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

export async function readConfig<T>(
  abs: string,
  format: ConfigFormat,
  kind: string,
  extract: (raw: Record<string, unknown>) => T,
  cache?: ScanCache,
): Promise<ParsedConfig<T>> {
  if (cache) {
    const cached = cache.getConfig<T>(abs, kind);
    if (cached?.safeToTrust) {
      try {
        const stat = await fs.stat(abs, { bigint: true });
        if (stat.isFile() && sameStat(cached.sig, stat)) {
          return { state: "ok", value: cached.value };
        }
      } catch (error) {
        cache.deleteConfig(abs);
        if (isMissing(error)) return { state: "missing" };
        reportError("read-config", error, { file: abs });
        return { state: "unreadable", reason: UNOPENABLE };
      }
    }
  }

  const readStartedAt = cache ? Date.now() : 0;
  const readOnce = async (): Promise<{ text: string; sig: FileStatSignature | null }> => {
    if (!cache) return { text: await fs.readFile(abs, "utf8"), sig: null };
    const handle = await fs.open(abs, "r");
    try {
      const stat = await handle.stat({ bigint: true });
      const text = (await handle.readFile()).toString("utf8");
      return { text, sig: stat };
    } finally {
      await handle.close();
    }
  };

  const shown = format === "JSONC" ? "JSON" : format;
  try {
    let attempt = await readOnce();
    let raw = parseConfig(attempt.text, format);
    if (raw === null) {
      // The app that owns the file may have been halfway through writing it.
      await setTimeout(REREAD_MS);
      attempt = await readOnce();
      raw = parseConfig(attempt.text, format);
    }
    if (raw !== null) {
      const value = extract(raw);
      if (cache && attempt.sig) cache.setConfig(abs, kind, attempt.sig, value, readStartedAt);
      return { state: "ok", value };
    }
    cache?.deleteConfig(abs);
    reportError("read-config", `not valid ${shown}`, { file: abs });
    return { state: "unreadable", reason: `It is not valid ${shown}.` };
  } catch (error) {
    cache?.deleteConfig(abs);
    if (isMissing(error)) return { state: "missing" };
    reportError("read-config", error, { file: abs });
    return { state: "unreadable", reason: UNOPENABLE };
  }
}

function opencodeInstructions(raw: Record<string, unknown>): string[] {
  return Array.isArray(raw["instructions"])
    ? raw["instructions"].filter((item): item is string => typeof item === "string")
    : [];
}

export interface AntigravitySkills {
  /** Folders listed in skills.json. */
  entries: { path: string; exclude: string[] }[];
  configFound: boolean;
}

function antigravitySkills(raw: Record<string, unknown>): AntigravitySkills {
  if (!Array.isArray(raw["entries"])) return { entries: [], configFound: false };
  const entries = raw["entries"].flatMap((entry) => {
    if (!isRecord(entry) || typeof entry["path"] !== "string") return [];
    const exclude = Array.isArray(entry["exclude"])
      ? entry["exclude"].filter((name): name is string => typeof name === "string")
      : [];
    return [{ path: path.resolve(entry["path"]), exclude }];
  });
  return { entries, configFound: true };
}

/** `~/.claude.json`: user servers, and each project's local servers keyed by its path. */
export interface ClaudeServers {
  user: McpEntry[];
  projects: Record<string, McpEntry[]>;
}

function claudeServers(raw: Record<string, unknown>): ClaudeServers {
  const projects: Record<string, McpEntry[]> = {};
  if (isRecord(raw["projects"])) {
    for (const [where, project] of Object.entries(raw["projects"])) {
      if (!isRecord(project) || !path.isAbsolute(where)) continue;
      const servers = describeServers(project["mcpServers"]);
      if (servers.length > 0) projects[pathKey(where)] = servers;
    }
  }
  return { user: describeServers(raw["mcpServers"]), projects };
}

export function readClaudeJson(
  abs: string,
  cache?: ScanCache,
): Promise<ParsedConfig<ClaudeServers>> {
  return readConfig(abs, "JSON", "claude-mcp", claudeServers, cache);
}

interface GeminiSettings {
  mcp: McpEntry[];
  /** `skills.disabled`: names Gemini CLI does not load. */
  disabledSkills: string[];
}

function geminiSettings(raw: Record<string, unknown>): GeminiSettings {
  const skills = raw["skills"];
  const disabled =
    isRecord(skills) && Array.isArray(skills["disabled"])
      ? skills["disabled"].filter((name): name is string => typeof name === "string")
      : [];
  return { mcp: describeServers(raw["mcpServers"]), disabledSkills: disabled };
}

async function linkWiring(
  label: string,
  linkPath: string,
  wanted: string,
  home: string,
): Promise<Wiring> {
  const shown = tildePath(linkPath, home);
  const link = await linkTarget(linkPath);
  if (link.isLink && link.target && samePath(link.target, wanted)) {
    return { label, detail: `${shown} links to the shared AGENTS.md`, ok: true };
  }
  if (!(await exists(linkPath))) {
    return { label, detail: `${shown} is missing`, ok: false };
  }
  return {
    label,
    detail: `${shown} is not a link to the shared AGENTS.md`,
    ok: false,
  };
}

/** Redacted provider I/O, read for enabled providers only. */
export interface ProviderData {
  claude: { config: ParsedConfig<ClaudeServers> } | null;
  codex: { config: ParsedConfig<McpEntry[]>; wiring: Wiring | null } | null;
  antigravity: {
    mcpConfig: ParsedConfig<McpEntry[]>;
    skillsConfig: ParsedConfig<AntigravitySkills>;
    wiring: Wiring | null;
  } | null;
  gemini: { settings: ParsedConfig<GeminiSettings> } | null;
  opencode: {
    config: ParsedConfig<{ mcp: McpEntry[]; listsSharedAgents: boolean }>;
    where: string;
  } | null;
  cursor: { config: ParsedConfig<McpEntry[]> } | null;
}

/** Reads every enabled provider's config concurrently with skills and docs. */
export async function readProviderData(plan: ScanPlan, cache?: ScanCache): Promise<ProviderData> {
  const { roots, enabled } = plan;
  const sharedAgents = plan.hub?.agentsMd ?? null;
  const when = <T>(id: ProviderId, read: () => Promise<T>): Promise<T | null> =>
    enabled.has(id) ? read() : Promise.resolve(null);
  const [claude, codex, antigravity, gemini, opencode, cursor] = await Promise.all([
    when("claude", async () => ({ config: await readClaudeJson(roots.claudeJson, cache) })),
    when("codex", async () => {
      const [config, wiring] = await Promise.all([
        readConfig(
          path.join(roots.codexDir, "config.toml"),
          "TOML",
          "codex-mcp",
          (raw) => describeServers(raw["mcp_servers"]),
          cache,
        ),
        sharedAgents === null
          ? null
          : linkWiring(
              "Instructions",
              path.join(roots.codexDir, "AGENTS.md"),
              sharedAgents,
              roots.home,
            ),
      ]);
      return { config, wiring };
    }),
    when("antigravity", async () => {
      const configDir = path.join(roots.geminiDir, "config");
      const [mcpConfig, skillsConfig, wiring] = await Promise.all([
        readConfig(
          path.join(configDir, "mcp_config.json"),
          "JSON",
          "gemini-mcp",
          (raw) => describeServers(raw["mcpServers"]),
          cache,
        ),
        readConfig(
          path.join(configDir, "skills.json"),
          "JSON",
          "gemini-skills",
          antigravitySkills,
          cache,
        ),
        sharedAgents === null
          ? null
          : linkWiring(
              "Instructions",
              path.join(roots.geminiDir, "AGENTS.md"),
              sharedAgents,
              roots.home,
            ),
      ]);
      return { mcpConfig, skillsConfig, wiring };
    }),
    when("gemini", async () => ({
      settings: await readConfig(
        path.join(roots.geminiDir, "settings.json"),
        "JSON",
        "gemini-settings",
        geminiSettings,
        cache,
      ),
    })),
    when("opencode", async () => {
      const jsonc = path.join(roots.opencodeDir, "opencode.jsonc");
      const file =
        !(await exists(roots.opencodeConfig)) && (await exists(jsonc))
          ? jsonc
          : roots.opencodeConfig;
      const config = await readConfig(
        file,
        "JSONC",
        "opencode",
        (raw) => ({
          mcp: opencodeServers(raw),
          listsSharedAgents:
            sharedAgents !== null &&
            opencodeInstructions(raw).some((item) => samePath(item, sharedAgents)),
        }),
        cache,
      );
      return { config, where: tildePath(file, roots.home) };
    }),
    when("cursor", async () => ({
      config: await readConfig(
        roots.cursorMcp,
        "JSON",
        "cursor-mcp",
        (raw) => describeServers(raw["mcpServers"]),
        cache,
      ),
    })),
  ]);
  return { claude, codex, antigravity, gemini, opencode, cursor };
}

/** What the scan learned elsewhere that the provider rows describe. */
export interface ProviderFacts {
  claudeMdText: string | null;
  hasGeminiMd: boolean;
  /** Skills in the hub's skills folder, and how many each provider loads. */
  hubSkillCount: number;
  hubVisible: Partial<Record<ProviderId, number>>;
  /** Skills each provider loads from any folder. */
  visible: Partial<Record<ProviderId, number>>;
  /** Provider-scoped doc files that exist, as absolute paths, keyed by the provider that loads them. */
  providerDocs: Partial<Record<ProviderId, string[]>>;
  docExists: (abs: string) => boolean;
  opencodeAgentsMd: boolean;
}

export interface ProviderScan {
  nodes: ProviderNode[];
  mcp: Partial<Record<ProviderId, McpEntry[]>>;
  antigravity: AntigravitySkills;
  /** Instruction files each provider loads, as absolute paths. */
  instructionFiles: Partial<Record<ProviderId, string[]>>;
  unreadableConfigs: UnreadableConfig[];
}

const MCP_LABEL = "MCP servers";

export function antigravityEntries(data: ProviderData): AntigravitySkills {
  const config = data.antigravity?.skillsConfig;
  return config?.state === "ok" ? config.value : { entries: [], configFound: false };
}

export function geminiDisabledSkills(data: ProviderData): string[] {
  const settings = data.gemini?.settings;
  return settings?.state === "ok" ? settings.value.disabledSkills : [];
}

export function buildProviderScan(
  plan: ScanPlan,
  data: ProviderData,
  /** Servers that ship with a provider's own app; they are dropped from every config. */
  builtInMcps: ReadonlySet<string>,
  facts: ProviderFacts,
): ProviderScan {
  const { roots } = plan;
  const home = roots.home;
  const sharedAgents = plan.hub?.agentsMd ?? null;
  const hubSkills = plan.hub?.skillsDirExists ? plan.hub.skillsDir : null;
  const hubIsDefault = hubSkills !== null && samePath(hubSkills, sharedSkillsDir(roots));
  const own = (entries: McpEntry[]) => entries.filter((entry) => !builtInMcps.has(entry.id));
  const scan: ProviderScan = {
    nodes: [],
    mcp: {},
    antigravity: antigravityEntries(data),
    instructionFiles: {},
    unreadableConfigs: [],
  };
  const add = (provider: ProviderId, wiring: Wiring[]) => {
    scan.nodes.push({
      id: `provider:${provider}`,
      kind: "provider",
      name: PROVIDER_NAMES[provider],
      provider,
      wiring,
    });
  };
  const unreadable = (label: string, where: string): Wiring => ({
    label,
    detail: `${where} could not be read`,
    ok: false,
  });
  const note = (
    provider: ProviderId,
    config: ParsedConfig<unknown>,
    where: string,
    affects: string[],
  ) => {
    if (config.state !== "unreadable") return;
    scan.unreadableConfigs.push({ provider, file: where, reason: config.reason, affects });
  };
  /** An unreadable config leaves the provider's servers unknown, which is not the same as none. */
  const addServers = (
    provider: ProviderId,
    config: ParsedConfig<unknown>,
    entries: McpEntry[],
    where: string,
    affects: string[] = [MCP_LABEL],
  ): Wiring => {
    note(provider, config, where, affects);
    if (config.state === "unreadable") return unreadable(MCP_LABEL, where);
    const kept = own(entries);
    scan.mcp[provider] = kept;
    const count = kept.length === 0 ? "None" : String(kept.length);
    return { label: MCP_LABEL, detail: `${count} registered in ${where}`, ok: true };
  };
  /** Without a shared AGENTS.md there is nothing to wire up, so the row only says what is read. */
  const ownRules = (abs: string): Wiring => {
    const shown = tildePath(abs, home);
    return {
      label: "Instructions",
      detail: facts.docExists(abs) ? `Reads ${shown}` : `No ${shown}`,
      ok: true,
    };
  };
  const docsOf = (provider: ProviderId) => facts.providerDocs[provider] ?? [];
  const visibleRow = (provider: ProviderId, where: string): Wiring => ({
    label: "Skills",
    detail: `${facts.visible[provider] ?? 0} skills load from ${where}`,
    ok: true,
  });

  if (data.claude) {
    const { config } = data.claude;
    const claudeMd = path.join(roots.claudeDir, "CLAUDE.md");
    const skillsShown = tildePath(path.join(roots.claudeDir, "skills"), home);
    const imports = [...(facts.claudeMdText ?? "").matchAll(/^@(\S+)\s*$/gm)].map((match) =>
      path.resolve(roots.claudeDir, match[1] ?? ""),
    );
    const importsShared =
      sharedAgents !== null && imports.some((target) => samePath(target, sharedAgents));
    scan.instructionFiles.claude = [
      claudeMd,
      ...(importsShared && sharedAgents ? [sharedAgents] : []),
      ...docsOf("claude"),
    ];
    const linked = facts.hubVisible.claude ?? 0;
    add("claude", [
      sharedAgents === null
        ? ownRules(claudeMd)
        : {
            label: "Instructions",
            detail: importsShared
              ? `${tildePath(claudeMd, home)} imports the shared AGENTS.md`
              : `${tildePath(claudeMd, home)} does not import the shared AGENTS.md`,
            ok: importsShared,
          },
      hubSkills === null
        ? visibleRow("claude", skillsShown)
        : {
            label: "Skills",
            detail: `${linked} of ${facts.hubSkillCount} shared skills are linked into ${skillsShown}`,
            ok: linked === facts.hubSkillCount,
          },
      addServers(
        "claude",
        config,
        config.state === "ok" ? config.value.user : [],
        tildePath(roots.claudeJson, home),
      ),
    ]);
  }

  if (data.codex) {
    const { config, wiring } = data.codex;
    const codexShared = sharedSkillsDir(roots);
    scan.instructionFiles.codex = [
      ...(wiring?.ok && sharedAgents ? [sharedAgents] : []),
      ...docsOf("codex"),
    ];
    add("codex", [
      wiring ?? ownRules(path.join(roots.codexDir, "AGENTS.md")),
      hubSkills === null
        ? visibleRow("codex", tildePath(codexShared, home))
        : hubIsDefault
          ? { label: "Skills", detail: `Reads ${tildePath(codexShared, home)} directly`, ok: true }
          : { label: "Skills", detail: `Does not read ${tildePath(hubSkills, home)}`, ok: false },
      addServers(
        "codex",
        config,
        config.state === "ok" ? config.value : [],
        tildePath(path.join(roots.codexDir, "config.toml"), home),
      ),
    ]);
  }

  if (data.antigravity) {
    const { mcpConfig, skillsConfig, wiring } = data.antigravity;
    const geminiMd = path.join(roots.geminiDir, "GEMINI.md");
    const mcpWhere = tildePath(path.join(roots.geminiDir, "config", "mcp_config.json"), home);
    const skillsWhere = tildePath(path.join(roots.geminiDir, "config", "skills.json"), home);
    note("antigravity", skillsConfig, skillsWhere, ["Skills"]);
    scan.instructionFiles.antigravity = [
      ...(wiring?.ok && sharedAgents ? [sharedAgents] : []),
      ...(facts.hasGeminiMd ? [geminiMd] : []),
      ...docsOf("antigravity"),
    ];
    const listsShared =
      hubSkills !== null &&
      scan.antigravity.entries.some((entry) => samePath(entry.path, hubSkills));
    let skillsRow: Wiring;
    if (skillsConfig.state === "unreadable") skillsRow = unreadable("Skills", skillsWhere);
    else if (hubSkills === null) skillsRow = visibleRow("antigravity", skillsWhere);
    else if (listsShared || !hubIsDefault) {
      skillsRow = {
        label: "Skills",
        detail: `${skillsWhere} ${listsShared ? "lists" : "does not list"} the shared skills folder`,
        ok: listsShared,
      };
    } else {
      skillsRow = {
        label: "Skills",
        detail: `Reads ${tildePath(hubSkills, home)} by default`,
        ok: true,
      };
    }
    add("antigravity", [
      wiring ?? ownRules(geminiMd),
      skillsRow,
      addServers(
        "antigravity",
        mcpConfig,
        mcpConfig.state === "ok" ? mcpConfig.value : [],
        mcpWhere,
      ),
    ]);
  }

  if (data.gemini) {
    const { settings } = data.gemini;
    const geminiMd = path.join(roots.geminiDir, "GEMINI.md");
    scan.instructionFiles.gemini = [...(facts.hasGeminiMd ? [geminiMd] : []), ...docsOf("gemini")];
    add("gemini", [
      ownRules(geminiMd),
      visibleRow(
        "gemini",
        `${tildePath(sharedSkillsDir(roots), home)} and ${tildePath(path.join(roots.geminiDir, "skills"), home)}`,
      ),
      addServers(
        "gemini",
        settings,
        settings.state === "ok" ? settings.value.mcp : [],
        tildePath(path.join(roots.geminiDir, "settings.json"), home),
      ),
    ]);
  }

  if (data.opencode) {
    const { config, where } = data.opencode;
    const listsShared = config.state === "ok" && config.value.listsSharedAgents;
    const agentsMd = path.join(roots.opencodeDir, "AGENTS.md");
    const fallback =
      !facts.opencodeAgentsMd && roots.env["OPENCODE_DISABLE_CLAUDE_CODE_PROMPT"] !== "1";
    scan.instructionFiles.opencode = [
      ...(listsShared && sharedAgents ? [sharedAgents] : []),
      ...docsOf("opencode"),
      ...(fallback ? [path.join(roots.claudeDir, "CLAUDE.md")] : []),
    ];
    let rules: Wiring;
    if (config.state === "unreadable") rules = unreadable("Instructions", where);
    else if (sharedAgents !== null) {
      rules = {
        label: "Instructions",
        detail: `${path.basename(where)} ${listsShared ? "lists" : "does not list"} the shared AGENTS.md`,
        ok: listsShared,
      };
    } else if (facts.opencodeAgentsMd) rules = ownRules(agentsMd);
    else {
      rules = {
        label: "Instructions",
        detail: `No ${tildePath(agentsMd, home)}, so it reads ${tildePath(path.join(roots.claudeDir, "CLAUDE.md"), home)}`,
        ok: true,
      };
    }
    add("opencode", [
      rules,
      addServers("opencode", config, config.state === "ok" ? config.value.mcp : [], where, [
        "Instructions",
        MCP_LABEL,
      ]),
    ]);
  }

  if (data.cursor) {
    const { config } = data.cursor;
    add("cursor", [
      addServers(
        "cursor",
        config,
        config.state === "ok" ? config.value : [],
        tildePath(roots.cursorMcp, home),
      ),
    ]);
  }

  return scan;
}

/** A stable text of what a config says about servers, to tell a real change from churn. */
export function serverDigest(config: ParsedConfig<ClaudeServers>): string {
  if (config.state !== "ok") return config.state;
  const projects = Object.keys(config.value.projects)
    .sort()
    .map((key) => [foldCase(key), config.value.projects[key]]);
  return JSON.stringify([config.value.user, projects]);
}
