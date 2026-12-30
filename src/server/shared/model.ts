import type {
  AtlasEdge,
  AtlasNode,
  ConfigError,
  FileKind,
  ProviderId,
  SkillRoot,
} from "../../shared/atlas.ts";
import type { AtlasConfig } from "../../shared/config.ts";

/** Every location the scanner reads. Tests point these at a fixture folder. */
export interface Roots {
  home: string;
  /** The shared hub folder, `~/.agents` unless config.json moves it. */
  agentsRoot: string;
  skillsRoot: string;
  claudeDir: string;
  claudeJson: string;
  codexDir: string;
  geminiDir: string;
  opencodeDir: string;
  opencodeConfig: string;
  cursorDir: string;
  cursorMcp: string;
  /** Where dismissed findings and config.json are kept. */
  dataDir: string;
  /** Provider environment variables the scanner honours; empty for a fixture home. */
  env: Readonly<Record<string, string | undefined>>;
}

export interface PlannedProvider {
  id: ProviderId;
  /** One of its marker files or folders exists. */
  detected: boolean;
  /** Detected, or switched on in config.json, and not switched off there. */
  enabled: boolean;
  /** Takes part in the checks that compare providers with each other. */
  core: boolean;
  home: string;
  homeSource: "default" | "env" | "config";
}

export interface PlannedSkillRoot extends SkillRoot {
  /** Outside the hub and config roots, a folder is a skill only when it holds SKILL.md. */
  requireSkillFile: boolean;
  /** Provider-managed folders inside it, which are never skills. */
  managed: readonly string[];
}

export interface HubPlan {
  dir: string;
  skillsDir: string;
  /** Each is the file's path when it exists, else null. */
  agentsMd: string | null;
  registry: string | null;
  syncList: string | null;
  skillsDirExists: boolean;
}

export interface AuditOptions {
  core: ReadonlySet<ProviderId>;
  disabled: ReadonlySet<string>;
  descriptionChars: number;
  skillLines: number;
  /** A registry note that claims a skill is in the sync list. */
  syncNote: RegExp;
  syncNoteText: string;
  configError: ConfigError | null;
}

/** Everything one scan reads, resolved from the home folder, the environment and config.json. */
export interface ScanPlan {
  roots: Roots;
  hub: HubPlan | null;
  providers: PlannedProvider[];
  enabled: ReadonlySet<ProviderId>;
  /** Folders whose skills are nodes, in the order that names a skill. */
  skillRoots: PlannedSkillRoot[];
  /** Folders each enabled provider loads user skills from, in its own order. */
  providerSkillDirs: Partial<Record<ProviderId, string[]>>;
  /** Each provider's own skills folder, where an entry no shared root holds is reported. */
  ownSkillDirs: Partial<Record<ProviderId, string>>;
  notesDirs: { prefix: string; path: string }[];
  toolsDirs: { prefix: string; path: string }[];
  groups: Readonly<Record<string, string>>;
  audit: AuditOptions;
  config: AtlasConfig;
}

export type BrokenRefKind =
  | "missing-skill"
  | "missing-file"
  | "missing-link"
  | "missing-path"
  | "unknown-mcp";

export interface BrokenRef {
  kind: BrokenRefKind;
  nodeId: string;
  file: string;
  line: number;
  /** The reference as written. */
  raw: string;
  /** The target lies inside the shared agents folder, so it is certainly meant for this machine. */
  inAgents: boolean;
}

export interface RegistrySkillRow {
  label: string;
  folder: string | null;
  customized: boolean | null;
  notes: string;
  group: string | null;
  subgroup: string | null;
  line: number;
}

export interface RegistryMcpRow {
  id: string;
  customization: string;
  source: string;
  location: string;
  line: number;
}

export interface ProviderSkillEntry {
  name: string;
  isLink: boolean;
  /** Resolved target, or null when the link is dangling. */
  target: string | null;
  /** `~`-relative path of the entry, for findings. */
  shown: string;
  /** The entry is a skill some canonical hub or config root holds. */
  shared: boolean;
}

export interface UnreadableConfig {
  provider: ProviderId;
  /** Path as shown to the owner, starting with `~`. */
  file: string;
  reason: string;
  /** Labels of the provider's wiring rows this leaves unknown. */
  affects: string[];
}

interface ScanFacts {
  registryFound: boolean;
  registrySkills: RegistrySkillRow[];
  registryMcps: RegistryMcpRow[];
  macSync: { name: string; line: number }[];
  syncListFound: boolean;
  /** Skills the hub's skills folder names, which the registry and sync list describe. */
  hubSkillIds: string[];
  /** Skills in the hub or a config root: the shared set providers are compared on. */
  sharedSkillIds: string[];
  /** Entries of each enabled provider's own skills folder. */
  providerSkills: Partial<Record<ProviderId, ProviderSkillEntry[]>>;
  /** Project skills that share a name with a user skill one provider also loads. */
  shadowed: { nodeId: string; provider: ProviderId; other: string }[];
  /** Skills that took an `@root/` ID because an earlier root already used the name. */
  nameClashes: { nodeId: string; name: string; rootId: string; firstPath: string }[];
  /** `allow_implicit_invocation` from each skill's agents/openai.yaml; null when unset. */
  codexImplicit: Record<string, boolean | null>;
  mcpConfigs: Partial<Record<ProviderId, string[]>>;
  unreadableConfigs: UnreadableConfig[];
  brokenRefs: BrokenRef[];
}

/** Text of one atlas-listed file, kept in memory for search and never exposed in /api/atlas. */
export interface ScannedFileText {
  nodeId: string;
  nodeName: string;
  nodeKind: "skill" | "doc";
  path: string;
  kind: FileKind;
  text: string;
}

export interface ScanResult {
  roots: Roots;
  plan: ScanPlan;
  nodes: AtlasNode[];
  edges: AtlasEdge[];
  facts: ScanFacts;
  files: ScannedFileText[];
  /** Targets of linked skill folders, including links whose target is temporarily missing. */
  linkedFolders: string[];
}
