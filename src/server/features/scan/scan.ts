import fs from "node:fs/promises";
import path from "node:path";
import type {
  AtlasNode,
  DocNode,
  DocRole,
  McpNode,
  ProviderId,
  SkillGroup,
  ToolNode,
} from "../../../shared/atlas.ts";
import { EMPTY_CONFIG } from "../../../shared/config.ts";
import { groupParts } from "../../../shared/groups.ts";
import {
  folderSize,
  linkTarget,
  mapPool,
  readSingle,
  readTextIfExists,
  samePath,
} from "../../shared/files.ts";
import { reportUnlessMissing } from "../../shared/log.ts";
import type { Roots, ScannedFileText, ScanPlan, ScanResult } from "../../shared/model.ts";
import { buildPlan } from "../../shared/plan.ts";
import type { ScanCache } from "./cache.ts";
import {
  antigravityEntries,
  buildProviderScan,
  geminiDisabledSkills,
  readProviderData,
  type McpEntry,
} from "./providers.ts";
import { extractMentions, latestDate } from "./references.ts";
import { parseRegistry, type Registry } from "./registry.ts";
import { PathIndex, Resolver, type Source } from "./resolve.ts";
import { scanSkillRoots, type ScannedSkill } from "./skills.ts";
import { applyVisibility } from "./visibility.ts";

const MARKDOWN = new Set([".md", ".mdx", ".markdown"]);
const SCANNED = new Set([
  ...MARKDOWN,
  ".txt",
  ".yaml",
  ".yml",
  ".toml",
  ".ps1",
  ".sh",
  ".bat",
  ".cmd",
  ".mjs",
  ".js",
  ".ts",
  ".py",
  ".xml",
]);

interface ScannedDoc {
  node: DocNode;
  text: string | null;
  /** The provider that loads this file on its own, for provider-scoped rules. */
  loadedBy: ProviderId | null;
}

interface WantedDoc {
  abs: string;
  id: string;
  name: string;
  role: DocRole;
  loadedBy: ProviderId | null;
}

async function scanDoc(wanted: WantedDoc, cache?: ScanCache): Promise<ScannedDoc | null> {
  const read = await readSingle(wanted.abs, cache);
  if (!read) return null;
  let lastDated = cache?.getDocDate(read);
  if (lastDated === undefined) {
    lastDated = latestDate(read.text ?? "");
    cache?.setDocDate(read, lastDated);
  }
  return {
    node: {
      id: wanted.id,
      kind: "doc",
      name: wanted.name,
      path: wanted.abs,
      role: wanted.role,
      files: [read.file],
      lastDated,
      modifiedAt: read.file.modifiedAt,
    },
    text: read.text,
    loadedBy: wanted.loadedBy,
  };
}

async function markdownIn(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir))
      .filter((name) => MARKDOWN.has(path.extname(name).toLowerCase()))
      .sort();
  } catch (error) {
    reportUnlessMissing("read-folder", error, { folder: dir });
    return [];
  }
}

async function scanDocs(plan: ScanPlan, cache?: ScanCache): Promise<ScannedDoc[]> {
  const { roots, hub, enabled } = plan;
  const wanted: WantedDoc[] = [];
  const want = (
    abs: string | null,
    id: string,
    name: string,
    role: DocRole,
    loadedBy: ProviderId | null = null,
  ) => {
    if (abs !== null) wanted.push({ abs, id, name, role, loadedBy });
  };
  want(hub?.agentsMd ?? null, "doc:AGENTS.md", "AGENTS.md", "instructions");
  want(hub?.registry ?? null, "doc:REGISTRY.md", "REGISTRY.md", "registry");
  want(hub?.syncList ?? null, "doc:.mac-sync", ".mac-sync", "sync-list");
  want(path.join(roots.claudeDir, "CLAUDE.md"), "doc:CLAUDE.md", "CLAUDE.md", "provider-rules");
  want(path.join(roots.geminiDir, "GEMINI.md"), "doc:GEMINI.md", "GEMINI.md", "provider-rules");

  const listings = await Promise.all(plan.notesDirs.map((dir) => markdownIn(dir.path)));
  for (const [index, dir] of plan.notesDirs.entries()) {
    for (const name of listings[index] ?? []) {
      want(path.join(dir.path, name), `doc:${dir.prefix}notes/${name}`, `notes/${name}`, "note");
    }
  }

  // Provider-scoped rule files take an `@provider/` ID so they never collide with the hub's.
  if (enabled.has("claude")) {
    const dir = path.join(roots.claudeDir, "rules");
    for (const name of await markdownIn(dir)) {
      want(
        path.join(dir, name),
        `doc:@claude/rules/${name}`,
        `rules/${name}`,
        "provider-rules",
        "claude",
      );
    }
  }
  if (enabled.has("codex")) {
    const override = path.join(roots.codexDir, "AGENTS.override.md");
    want(
      override,
      "doc:@codex/AGENTS.override.md",
      "AGENTS.override.md",
      "provider-rules",
      "codex",
    );
    const own = path.join(roots.codexDir, "AGENTS.md");
    if (!hub?.agentsMd && !(await linkTarget(own)).isLink) {
      want(own, "doc:@codex/AGENTS.md", "AGENTS.md", "provider-rules", "codex");
    }
  }
  if (enabled.has("antigravity")) {
    const config = path.join(roots.geminiDir, "config");
    for (const name of ["AGENTS.md", "GEMINI.md"]) {
      want(
        path.join(config, name),
        `doc:@antigravity/config/${name}`,
        name,
        "provider-rules",
        "antigravity",
      );
    }
    const rules = path.join(config, "rules");
    for (const name of await markdownIn(rules)) {
      want(
        path.join(rules, name),
        `doc:@antigravity/config/rules/${name}`,
        `rules/${name}`,
        "provider-rules",
        "antigravity",
      );
    }
  }
  if (enabled.has("opencode")) {
    want(
      path.join(roots.opencodeDir, "AGENTS.md"),
      "doc:@opencode/AGENTS.md",
      "AGENTS.md",
      "provider-rules",
      "opencode",
    );
  }

  const scanned = await mapPool(wanted, 8, (doc) => scanDoc(doc, cache));
  return scanned.filter((doc): doc is ScannedDoc => doc !== null);
}

async function scanTools(plan: ScanPlan): Promise<ToolNode[]> {
  const perDir = await Promise.all(
    plan.toolsDirs.map(async ({ prefix, path: dir }) => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (error) {
        reportUnlessMissing("read-folder", error, { folder: dir });
        return [];
      }
      const visible = entries
        .filter((entry) => !entry.name.startsWith("."))
        .sort((a, b) => a.name.localeCompare(b.name));
      const scanned = await mapPool(visible, 8, async (entry): Promise<ToolNode | null> => {
        const abs = path.join(dir, entry.name);
        const id = `tool:${prefix}${entry.name}`;
        if (entry.isDirectory()) {
          const size = await folderSize(abs);
          return { id, kind: "tool", name: entry.name, path: abs, isFolder: true, ...size };
        }
        if (entry.isFile()) {
          const stat = await fs.stat(abs);
          return {
            id,
            kind: "tool",
            name: entry.name,
            path: abs,
            isFolder: false,
            bytes: stat.size,
            fileCount: 1,
          };
        }
        return null;
      });
      return scanned.filter((tool): tool is ToolNode => tool !== null);
    }),
  );
  return perDir.flat();
}

function buildMcpNodes(
  configs: Partial<Record<ProviderId, McpEntry[]>>,
  registry: Registry,
): McpNode[] {
  const nodes = new Map<string, McpNode>();
  const ensure = (id: string): McpNode => {
    let node = nodes.get(id);
    if (!node) {
      node = {
        id: `mcp:${id}`,
        kind: "mcp",
        name: id,
        transport: null,
        target: null,
        registeredIn: [],
        registry: null,
      };
      nodes.set(id, node);
    }
    return node;
  };
  for (const [provider, entries] of Object.entries(configs) as [ProviderId, McpEntry[]][]) {
    for (const entry of entries) {
      const node = ensure(entry.id);
      node.registeredIn.push(provider);
      node.transport ??= entry.transport;
      node.target ??= entry.target;
    }
  }
  for (const row of registry.mcps) {
    ensure(row.id).registry = {
      customization: row.customization,
      source: row.source,
      location: row.location,
    };
  }
  return [...nodes.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Position of groups that only a skill's own frontmatter names: after every explicit one. */
const FRONTMATTER_ORDER = 1_000_000;

function groupFrom(label: string, order: number, source: SkillGroup["source"]): SkillGroup | null {
  const { group, subgroup } = groupParts(label);
  return group === null ? null : { name: group, subgroup, order, source };
}

/** `config.groups` matches a folder name exactly, or by the longest `prefix*` key. */
function configGroup(
  name: string,
  groups: Readonly<Record<string, string>>,
  base: number,
): SkillGroup | null {
  const keys = Object.keys(groups);
  const exact = keys.indexOf(name);
  if (exact !== -1) return groupFrom(groups[name] ?? "", base + exact, "config");
  let best = -1;
  for (const [index, key] of keys.entries()) {
    if (!key.endsWith("*") || !name.startsWith(key.slice(0, -1))) continue;
    if (best === -1 || key.length > (keys[best]?.length ?? 0)) best = index;
  }
  if (best === -1) return null;
  return groupFrom(groups[keys[best] ?? ""] ?? "", base + best, "config");
}

export interface ScanOptions {
  cache?: ScanCache;
}

function isPlan(input: Roots | ScanPlan): input is ScanPlan {
  return "skillRoots" in input;
}

export async function scan(
  input: Roots | ScanPlan,
  options: ScanOptions = {},
): Promise<ScanResult> {
  const plan = isPlan(input) ? input : await buildPlan(input, { config: EMPTY_CONFIG });
  const { roots, hub } = plan;
  const { cache } = options;
  cache?.beginScan();
  try {
    const [skillScan, docs, tools, providerData] = await Promise.all([
      scanSkillRoots(plan.skillRoots, cache),
      scanDocs(plan, cache),
      scanTools(plan),
      readProviderData(plan, cache),
    ]);
    const { skills, linkedFolders } = skillScan;
    const visibility = await applyVisibility({
      plan,
      skills,
      listings: skillScan.listings,
      antigravity: antigravityEntries(providerData),
      geminiDisabled: geminiDisabledSkills(providerData),
    });
    const skillNames = [...new Set(skills.map((skill) => skill.node.name))];
    const docById = new Map(docs.map((doc) => [doc.node.id, doc.text]));
    const fullDocText = async (id: string, abs: string | null): Promise<string | null> => {
      if (abs === null || !docById.has(id)) return null;
      return docById.get(id) ?? (await readTextIfExists(abs));
    };
    const [registryText, claudeMdText, macSyncText] = await Promise.all([
      fullDocText("doc:REGISTRY.md", hub?.registry ?? null),
      fullDocText("doc:CLAUDE.md", path.join(roots.claudeDir, "CLAUDE.md")),
      fullDocText("doc:.mac-sync", hub?.syncList ?? null),
    ]);
    let registry: Registry;
    if (registryText === null) {
      registry = { skills: [], mcps: [], builtInMcps: [] };
    } else {
      const cachedRegistry = cache?.getRegistry(registryText);
      if (cachedRegistry) {
        registry = cachedRegistry;
      } else {
        registry = parseRegistry(registryText);
        cache?.setRegistry(registryText, registry);
      }
    }
    const builtInMcps = new Set(registry.builtInMcps);
    const providerDocs: Partial<Record<ProviderId, string[]>> = {};
    for (const doc of docs) {
      if (doc.loadedBy) (providerDocs[doc.loadedBy] ??= []).push(doc.node.path);
    }
    const providers = buildProviderScan(plan, providerData, builtInMcps, {
      claudeMdText,
      hasGeminiMd: docById.has("doc:GEMINI.md"),
      hubSkillCount: skills.filter((skill) => skill.rootOrigin === "hub").length,
      hubVisible: visibility.hubVisible,
      visible: visibility.visible,
      providerDocs,
      docExists: (abs) => docs.some((doc) => samePath(doc.node.path, abs)),
      opencodeAgentsMd: docById.has("doc:@opencode/AGENTS.md"),
    });
    const mcps = buildMcpNodes(providers.mcp, registry);

    const macSync = (macSyncText ?? "").split("\n").flatMap((raw, index) => {
      const name = raw.trim();
      return name === "" || name.startsWith("#") ? [] : [{ name, line: index + 1 }];
    });
    const macSyncNames = new Set(macSync.map((entry) => entry.name));

    const registryByFolder = new Map<string, { row: Registry["skills"][number]; order: number }>();
    for (const [order, row] of registry.skills.entries()) {
      if (row.folder !== null && !registryByFolder.has(row.folder)) {
        registryByFolder.set(row.folder, { row, order });
      }
    }

    const codexImplicit: Record<string, boolean | null> = {};
    for (const skill of skills) {
      const node = skill.node;
      // Only the hub's registry describes hub skills; a skill elsewhere with the same name is another.
      const hit = skill.rootOrigin === "hub" ? registryByFolder.get(node.name) : undefined;
      if (hit) {
        node.registry = {
          label: hit.row.label,
          customized: hit.row.customized,
          notes: hit.row.notes,
          group: hit.row.group,
          subgroup: hit.row.subgroup,
          order: hit.order,
        };
      }
      node.group =
        (hit?.row.group
          ? {
              name: hit.row.group,
              subgroup: hit.row.subgroup,
              order: hit.order,
              source: "registry",
            }
          : null) ??
        configGroup(node.name, plan.groups, registry.skills.length) ??
        (skill.metadataGroup
          ? groupFrom(skill.metadataGroup, FRONTMATTER_ORDER, "frontmatter")
          : null);
      node.macSynced = macSyncNames.has(node.name);
      codexImplicit[node.name] ??= skill.codexImplicit;
    }

    const nodes: AtlasNode[] = [
      ...providers.nodes,
      ...docs.map((doc) => doc.node),
      ...skills.map((skill) => skill.node),
      ...mcps,
      ...tools,
    ];

    const index = new PathIndex();
    for (const skill of skills) {
      index.addFolder(skill.node.path, skill.node.id);
      if (skill.node.linkTarget) index.addFolder(skill.node.linkTarget, skill.node.id);
      for (const file of skill.node.files) index.addFile(file.abs, skill.node.id, file.path);
    }
    for (const doc of docs)
      index.addFile(doc.node.path, doc.node.id, doc.node.files[0]?.path ?? "");
    for (const tool of tools) {
      if (tool.isFolder) index.addFolder(tool.path, tool.id);
      else index.addFile(tool.path, tool.id, tool.name);
    }
    if (hub) {
      for (const row of registry.mcps) {
        for (const match of row.location.matchAll(/(?:^|[\s;])mcp\/([^/\s;]+)/g)) {
          if (match[1]) index.addFolder(path.join(hub.dir, "mcp", match[1]), `mcp:${row.id}`);
        }
      }
    }

    const known = {
      skills: new Set(skillNames),
      mcps: new Set(mcps.map((mcp) => mcp.name)),
    };
    if (cache) {
      const knownKey = `${skillNames.join("\u0000")}\u0001${mcps.map((mcp) => mcp.name).join("\u0000")}`;
      cache.prepareMentions(knownKey);
    }
    const sharedRoots = plan.skillRoots
      .filter((root) => root.origin === "hub" || root.origin === "config")
      .map((root) => root.path);
    const resolver = new Resolver(
      {
        home: roots.home,
        skillRoots: sharedRoots,
        ownedRoots: [...(hub ? [hub.dir] : []), ...sharedRoots],
      },
      index,
      nodes,
      known.skills,
      known.mcps,
      builtInMcps,
    );

    const resolveText = async (source: Source, text: string) => {
      const ext = path.extname(source.fileAbs).toLowerCase();
      const isMarkdown = MARKDOWN.has(ext);
      let mentions = cache?.getMentions(source.fileAbs, text, isMarkdown);
      if (!mentions) {
        mentions = extractMentions(text, known, isMarkdown);
        cache?.setMentions(source.fileAbs, text, isMarkdown, mentions);
      }
      for (const mention of mentions) {
        const lookup = resolver.resolve(source, mention);
        if (lookup) await lookup;
      }
    };

    const skillIdByName = new Map<string, string>();
    for (const skill of skills) {
      if (!skillIdByName.has(skill.node.name)) skillIdByName.set(skill.node.name, skill.node.id);
    }
    for (const skill of skills) {
      await scanSkillText(skill, resolveText);
    }
    for (const doc of docs) {
      const file = doc.node.files[0];
      if (!file) continue;
      const source: Source = {
        node: doc.node,
        root: path.dirname(doc.node.path),
        fileAbs: doc.node.path,
        fileRel: file.path,
      };
      if (doc.node.role === "sync-list") {
        for (const entry of macSync) {
          const target = skillIdByName.get(entry.name);
          if (target) {
            resolver.addEdge(doc.node.id, target, "lists", {
              sourceFile: file.path,
              explicit: true,
              evidence: { file: file.path, line: entry.line, text: entry.name },
            });
          }
        }
      } else if (doc.text !== null) {
        await resolveText(source, doc.text);
      }
    }

    for (const provider of providers.nodes) {
      for (const abs of providers.instructionFiles[provider.provider] ?? []) {
        const doc = docs.find((candidate) => samePath(candidate.node.path, abs));
        if (doc) resolver.addEdge(provider.id, doc.node.id, "loads", { explicit: true });
      }
      for (const entry of providers.mcp[provider.provider] ?? []) {
        resolver.addEdge(provider.id, `mcp:${entry.id}`, "registers", { explicit: true });
      }
      for (const skill of skills) {
        const seen = skill.node.visibility[provider.provider];
        if (seen === "auto" || seen === "manual") {
          resolver.addEdge(provider.id, skill.node.id, "loads", { explicit: true });
        }
      }
    }

    const mcpConfigs: Partial<Record<ProviderId, string[]>> = {};
    for (const [provider, entries] of Object.entries(providers.mcp) as [ProviderId, McpEntry[]][]) {
      mcpConfigs[provider] = entries.map((entry) => entry.id);
    }

    const files: ScannedFileText[] = [];
    for (const doc of docs) {
      const file = doc.node.files[0];
      if (file && doc.text !== null) {
        files.push({
          nodeId: doc.node.id,
          nodeName: doc.node.name,
          nodeKind: "doc",
          path: file.path,
          kind: file.kind,
          text: doc.text,
        });
      }
    }
    for (const skill of skills) {
      for (const file of skill.node.files) {
        const text = skill.texts.get(file.path);
        if (text !== undefined) {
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
    }

    return {
      roots,
      plan,
      nodes,
      edges: [...resolver.edges.values()],
      facts: {
        registryFound: registryText !== null,
        registrySkills: registry.skills,
        registryMcps: registry.mcps,
        macSync,
        syncListFound: macSyncText !== null,
        providerSkills: visibility.providerSkills,
        nameClashes: skillScan.nameClashes,
        shadowed: [],
        hubSkillIds: skills
          .filter((skill) => skill.rootOrigin === "hub")
          .map((skill) => skill.node.id),
        sharedSkillIds: skills
          .filter((skill) => skill.rootOrigin === "hub" || skill.rootOrigin === "config")
          .map((skill) => skill.node.id),
        codexImplicit,
        mcpConfigs,
        unreadableConfigs: providers.unreadableConfigs,
        brokenRefs: resolver.brokenRefs,
      },
      files,
      linkedFolders,
    };
  } finally {
    cache?.endScan();
  }
}

async function scanSkillText(
  skill: ScannedSkill,
  resolveText: (source: Source, text: string) => Promise<void>,
): Promise<void> {
  for (const file of skill.node.files) {
    if (file.kind === "data") continue;
    if (!SCANNED.has(path.extname(file.path).toLowerCase())) continue;
    const text = skill.texts.get(file.path);
    if (text === undefined) continue;
    await resolveText(
      { node: skill.node, root: skill.node.path, fileAbs: file.abs, fileRel: file.path },
      text,
    );
  }
}
