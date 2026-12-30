import fs from "node:fs/promises";
import path from "node:path";
import type {
  AtlasEdge,
  AtlasNode,
  DocNode,
  McpNode,
  ProviderId,
  ProviderNode,
  SkillNode,
  Visibility,
  Workspace,
} from "../../../shared/atlas.ts";
import { CATALOG } from "../../shared/catalog.ts";
import { mapPool, pathKey, readSingle, resolveLinkTarget, toPosix } from "../../shared/files.ts";
import { reportUnlessMissing } from "../../shared/log.ts";
import type {
  PlannedSkillRoot,
  ScannedFileText,
  ScanResult,
  UnreadableConfig,
} from "../../shared/model.ts";
import type { ScanCache } from "./cache.ts";
import { pickServers, readClaudeJson, readConfig, type McpEntry } from "./providers.ts";
import { latestDate } from "./references.ts";
import { listSkillDir, scanSkill, type ScannedSkill } from "./skills.ts";

/** Rule files read from fixed paths under the project root, never by walking the repo. */
const RULE_FOLDERS: readonly { dir: string; ext: RegExp; provider: ProviderId }[] = [
  { dir: ".claude/rules", ext: /\.md$/i, provider: "claude" },
  { dir: ".agents/rules", ext: /\.md$/i, provider: "antigravity" },
  { dir: ".cursor/rules", ext: /\.mdc$/i, provider: "cursor" },
];
const MAX_RULE_FILES = 200;

/** Files and folders a watcher of the project must follow, never the whole repo. */
export interface WatchSpec {
  path: string;
  recursive: boolean;
}

export interface WorkspaceLayer {
  workspace: Workspace;
  /** The global scan with the project's skills, rules and servers added to it. */
  result: ScanResult;
  watch: WatchSpec[];
}

function modeFor(
  provider: ProviderId,
  skill: SkillNode,
  codexImplicit: boolean | null,
): Visibility {
  if (provider === "codex") return codexImplicit === false ? "manual" : "auto";
  if (!skill.userInvoked) return "auto";
  return provider === "antigravity" ? "hidden" : "manual";
}

async function listRules(root: string): Promise<{ rel: string; provider: ProviderId }[]> {
  const found: { rel: string; provider: ProviderId }[] = [];
  for (const folder of RULE_FOLDERS) {
    const abs = path.join(root, folder.dir);
    let names: string[];
    try {
      names = (await fs.readdir(abs, { recursive: true })).map((name) => toPosix(String(name)));
    } catch (error) {
      reportUnlessMissing("read-folder", error, { folder: abs });
      continue;
    }
    for (const name of names.sort()) {
      if (!folder.ext.test(name) || name.split("/").length > 3) continue;
      if (found.length >= MAX_RULE_FILES) break;
      found.push({ rel: `${folder.dir}/${name}`, provider: folder.provider });
    }
  }
  return found;
}

/** Which of the project's top-level rule files each provider loads, following each one's rules. */
function loadedRules(present: ReadonlySet<string>): Partial<Record<ProviderId, string[]>> {
  const has = (rel: string) => present.has(rel);
  const claudeOwn = ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"].filter(has);
  const noClaudeMd = !has("CLAUDE.md") && !has("CLAUDE.local.md");
  return {
    claude: [...claudeOwn, ...(noClaudeMd && has("AGENTS.md") ? ["AGENTS.md"] : [])],
    codex: has("AGENTS.override.md")
      ? ["AGENTS.override.md"]
      : has("AGENTS.md")
        ? ["AGENTS.md"]
        : [],
    antigravity: ["AGENTS.md", "GEMINI.md", ".agents/AGENTS.md"].filter(has),
    gemini: ["GEMINI.md"].filter(has),
    opencode: has("AGENTS.md") ? ["AGENTS.md"] : has("CLAUDE.md") ? ["CLAUDE.md"] : [],
    cursor: ["AGENTS.md"].filter(has),
  };
}

/**
 * What an agent started at the project root sees on top of the user's own setup: the project's
 * skills, rule files and MCP servers. Reads fixed paths only, so a large repo costs nothing.
 */
export async function scanWorkspace(
  global: ScanResult,
  workspace: Workspace,
  cache?: ScanCache,
): Promise<WorkspaceLayer> {
  const { plan } = global;
  const root = workspace.path;
  const ws = workspace.id;
  const enabled = CATALOG.filter((spec) => plan.enabled.has(spec.id));
  const edges: AtlasEdge[] = [];
  const addEdge = (source: string, target: string, kind: AtlasEdge["kind"]) => {
    edges.push({
      id: [source, "", kind, target, ""].join("|"),
      source,
      target,
      kind,
      sourceFile: null,
      targetFile: null,
      explicit: true,
      evidence: [],
    });
  };
  const watch: WatchSpec[] = [{ path: root, recursive: false }];

  // Skills: each folder, with the providers that read it.
  const readers = new Map<string, Set<ProviderId>>();
  for (const spec of enabled) {
    for (const rel of spec.projectSkillDirs) {
      let set = readers.get(rel);
      if (!set) {
        set = new Set();
        readers.set(rel, set);
      }
      set.add(spec.id);
    }
  }
  const globalSkills = global.nodes.filter((node): node is SkillNode => node.kind === "skill");
  // The folder that holds a skill can itself be a link, so its real place is what identifies it.
  const realFolders = new Map<string, string>();
  const globalByIdentity = new Map<string, SkillNode>();
  for (const node of globalSkills) {
    if (node.linkTarget !== null) {
      globalByIdentity.set(pathKey(node.linkTarget), node);
      continue;
    }
    const folder = path.dirname(node.path);
    const real = realFolders.get(folder) ?? (await resolveLinkTarget(folder)) ?? folder;
    realFolders.set(folder, real);
    globalByIdentity.set(pathKey(path.join(real, path.basename(node.path))), node);
  }
  const overrides = new Map<string, SkillNode>();
  const projectSkills = new Map<string, ScannedSkill>();
  const sees = new Map<string, Set<ProviderId>>();
  const takenNames = new Set<string>();
  for (const [rel, providers] of readers) {
    const dir = path.join(root, rel);
    const entries = await listSkillDir(dir, { managed: [], checkSkillFile: true });
    if (entries.length > 0) watch.push({ path: dir, recursive: true });
    const skillRoot: PlannedSkillRoot = {
      id: ws,
      path: dir,
      label: rel,
      origin: "workspace",
      requireSkillFile: true,
      managed: [],
    };
    for (const entry of entries) {
      if (entry.identity === null || !entry.hasSkillFile) continue;
      const loadingReaders = [...providers].filter(
        (id) => !(entry.isLink && CATALOG.find((spec) => spec.id === id)?.realFoldersOnly),
      );
      const shared = globalByIdentity.get(entry.identity);
      if (shared) {
        const copy = overrides.get(shared.id) ?? {
          ...shared,
          visibility: { ...shared.visibility },
        };
        for (const provider of loadingReaders) {
          copy.visibility[provider] = modeFor(
            provider,
            copy,
            global.facts.codexImplicit[copy.name] ?? null,
          );
        }
        overrides.set(shared.id, copy);
        continue;
      }
      let skill = projectSkills.get(entry.identity);
      if (!skill) {
        let id = `skill:@${ws}/${entry.name}`;
        for (let n = 2; takenNames.has(id); n += 1) id = `skill:@${ws}/${entry.name}~${n}`;
        takenNames.add(id);
        skill = await scanSkill(entry, id, skillRoot, cache);
        projectSkills.set(entry.identity, skill);
      }
      const seen = sees.get(skill.identity) ?? new Set<ProviderId>();
      for (const provider of loadingReaders) seen.add(provider);
      sees.set(skill.identity, seen);
    }
  }
  const shadowed: ScanResult["facts"]["shadowed"] = [];
  for (const skill of projectSkills.values()) {
    const seen = sees.get(skill.identity) ?? new Set<ProviderId>();
    for (const spec of enabled) {
      const mode = seen.has(spec.id)
        ? modeFor(spec.id, skill.node, skill.codexImplicit)
        : "missing";
      skill.node.visibility[spec.id] = mode;
      if (mode === "missing") continue;
      addEdge(`provider:${spec.id}`, skill.node.id, "loads");
      const user = globalSkills.find(
        (node) => node.name === skill.node.name && node.visibility[spec.id] !== "missing",
      );
      if (user) {
        shadowed.push({ nodeId: skill.node.id, provider: spec.id, other: user.id });
      }
    }
  }

  // Rule files.
  const ruleFiles = [...new Set(enabled.flatMap((spec) => spec.projectRules))].map((rel) => ({
    rel,
  }));
  const folderRules = await listRules(root);
  const wantedDocs = [
    ...ruleFiles,
    ...folderRules.filter((rule) => plan.enabled.has(rule.provider)),
  ];
  const readDocs = await mapPool(wantedDocs, 8, async ({ rel }) => {
    const read = await readSingle(path.join(root, ...rel.split("/")), cache);
    return read ? { rel, read } : null;
  });
  const docs: DocNode[] = [];
  const files: ScannedFileText[] = [];
  const present = new Set<string>();
  for (const doc of readDocs) {
    if (!doc) continue;
    present.add(doc.rel);
    const node: DocNode = {
      id: `doc:@${ws}/${doc.rel}`,
      kind: "doc",
      name: doc.rel,
      path: doc.read.file.abs,
      role: doc.rel.endsWith("AGENTS.md") ? "instructions" : "provider-rules",
      files: [doc.read.file],
      lastDated: latestDate(doc.read.text ?? ""),
      modifiedAt: doc.read.file.modifiedAt,
    };
    docs.push(node);
    if (doc.read.text !== null) {
      files.push({
        nodeId: node.id,
        nodeName: node.name,
        nodeKind: "doc",
        path: doc.read.file.path,
        kind: doc.read.file.kind,
        text: doc.read.text,
      });
    }
  }
  for (const folder of RULE_FOLDERS)
    watch.push({ path: path.join(root, folder.dir), recursive: true });
  for (const dir of [".claude", ".agents", ".cursor", ".codex", ".gemini", ".opencode"]) {
    watch.push({ path: path.join(root, dir), recursive: false });
  }
  const loaded = loadedRules(present);
  for (const rule of folderRules) {
    if (present.has(rule.rel)) (loaded[rule.provider] ??= []).push(rule.rel);
  }

  // MCP servers the project's own config files register.
  const registrations = new Map<string, NonNullable<McpNode["registrations"]>>();
  const projectServers = new Map<string, McpEntry>();
  const unreadable: UnreadableConfig[] = [];
  const perProvider: Partial<Record<ProviderId, string[]>> = {};
  const register = (
    provider: ProviderId,
    entry: McpEntry,
    scope: "project" | "local",
    file: string,
  ) => {
    projectServers.set(entry.id, projectServers.get(entry.id) ?? entry);
    const list = registrations.get(entry.id) ?? [];
    list.push({ provider, scope, file });
    registrations.set(entry.id, list);
    (perProvider[provider] ??= []).push(entry.id);
  };
  await Promise.all(
    enabled.flatMap((spec) =>
      spec.projectMcp.map(async (source) => {
        const abs = path.join(root, ...source.file.split("/"));
        const config = await readConfig(
          abs,
          source.format,
          `workspace-${source.pick}`,
          (raw) => pickServers(raw, source.pick),
          cache,
        );
        if (config.state === "unreadable") {
          unreadable.push({
            provider: spec.id,
            file: `${workspace.name}/${source.file}`,
            reason: config.reason,
            affects: ["Project MCP servers"],
          });
        }
        if (config.state !== "ok") return;
        for (const entry of config.value) register(spec.id, entry, "project", source.file);
      }),
    ),
  );
  if (plan.enabled.has("claude")) {
    const claude = await readClaudeJson(plan.roots.claudeJson, cache);
    if (claude.state === "ok") {
      for (const entry of claude.value.projects[pathKey(root)] ?? []) {
        register("claude", entry, "local", "~/.claude.json");
      }
    }
  }
  const mcpNodes = new Map<string, McpNode>();
  for (const node of global.nodes) if (node.kind === "mcp") mcpNodes.set(node.name, node);
  const newMcps: McpNode[] = [];
  const mcpOverrides = new Map<string, McpNode>();
  for (const [id, regs] of registrations) {
    const existing = mcpNodes.get(id);
    const entry = projectServers.get(id);
    const userRegs = (existing?.registeredIn ?? []).map((provider) => ({
      provider,
      scope: "user" as const,
      file: "",
    }));
    const node: McpNode = existing
      ? { ...existing, registeredIn: [...existing.registeredIn] }
      : {
          id: `mcp:${id}`,
          kind: "mcp",
          name: id,
          transport: entry?.transport ?? null,
          target: entry?.target ?? null,
          registeredIn: [],
          registry: null,
        };
    for (const reg of regs) {
      if (!node.registeredIn.includes(reg.provider)) node.registeredIn.push(reg.provider);
    }
    node.registrations = [...userRegs, ...regs];
    if (existing) mcpOverrides.set(node.id, node);
    else newMcps.push(node);
  }

  // Provider rows gain what the project adds.
  const providerOverrides = new Map<string, ProviderNode>();
  for (const node of global.nodes) {
    if (node.kind !== "provider") continue;
    const rules = loaded[node.provider] ?? [];
    const servers = perProvider[node.provider] ?? [];
    const rows = [...node.wiring];
    if (rules.length > 0) {
      rows.push({ label: "Project rules", detail: rules.join(", "), ok: true });
      for (const rel of rules) addEdge(node.id, `doc:@${ws}/${rel}`, "loads");
    }
    if (servers.length > 0) {
      const trust =
        node.provider === "codex" || node.provider === "claude"
          ? " Loads only once the project is trusted."
          : "";
      rows.push({
        label: "Project MCP servers",
        detail: `${servers.length} in the project.${trust}`,
        ok: true,
      });
      for (const id of servers) addEdge(node.id, `mcp:${id}`, "registers");
    }
    if (rows.length !== node.wiring.length)
      providerOverrides.set(node.id, { ...node, wiring: rows });
  }

  for (const skill of projectSkills.values()) {
    for (const file of skill.node.files) {
      const text = skill.texts.get(file.path);
      if (text === undefined) continue;
      files.push({
        nodeId: skill.node.id,
        nodeName: skill.node.name,
        nodeKind: "skill",
        path: file.path,
        kind: file.kind,
        text,
      });
    }
  }

  const replaced = (node: AtlasNode): AtlasNode =>
    overrides.get(node.id) ?? mcpOverrides.get(node.id) ?? providerOverrides.get(node.id) ?? node;
  const merged: AtlasNode[] = [
    ...global.nodes.filter((node) => node.kind === "provider" || node.kind === "doc").map(replaced),
    ...docs,
    ...global.nodes.filter((node) => node.kind === "skill").map(replaced),
    ...[...projectSkills.values()].map((skill) => skill.node),
    ...global.nodes.filter((node) => node.kind === "mcp").map(replaced),
    ...newMcps,
    ...global.nodes.filter((node) => node.kind === "tool"),
  ];
  const mcpConfigs = { ...global.facts.mcpConfigs };
  for (const [provider, ids] of Object.entries(perProvider) as [ProviderId, string[]][]) {
    mcpConfigs[provider] = [...new Set([...(mcpConfigs[provider] ?? []), ...ids])];
  }
  const codexImplicit = { ...global.facts.codexImplicit };
  for (const skill of projectSkills.values())
    codexImplicit[skill.node.name] ??= skill.codexImplicit;

  return {
    workspace,
    watch,
    result: {
      ...global,
      nodes: merged,
      edges: [...global.edges, ...edges],
      facts: {
        ...global.facts,
        codexImplicit,
        mcpConfigs,
        unreadableConfigs: [...global.facts.unreadableConfigs, ...unreadable],
        shadowed,
      },
      files: [...global.files, ...files],
    },
  };
}
