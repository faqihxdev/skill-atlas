import * as z from "zod/mini";

export const providerIdSchema = z.enum([
  "claude",
  "codex",
  "antigravity",
  "gemini",
  "opencode",
  "cursor",
]);
export type ProviderId = z.infer<typeof providerIdSchema>;

const fileKindSchema = z.enum(["skill", "reference", "script", "agent", "data", "other"]);
export type FileKind = z.infer<typeof fileKindSchema>;

const atlasFileSchema = z.object({
  /** Path inside the node's folder, with forward slashes. */
  path: z.string(),
  abs: z.string(),
  kind: fileKindSchema,
  bytes: z.number(),
  /** Null for binary files and files too large to read. */
  lines: z.nullable(z.number()),
  tokens: z.nullable(z.number()),
  modifiedAt: z.string(),
});
export type AtlasFile = z.infer<typeof atlasFileSchema>;

/** How one provider sees one skill. */
const visibilitySchema = z.enum(["auto", "manual", "hidden", "missing"]);
export type Visibility = z.infer<typeof visibilitySchema>;

const skillGroupSchema = z.object({
  name: z.string(),
  subgroup: z.nullable(z.string()),
  /** Position used to order groups and skills on the map. */
  order: z.number(),
  /** REGISTRY.md wins, config.json fills the gaps, then the skill's own `metadata.group`. */
  source: z.enum(["registry", "config", "frontmatter"]),
});
export type SkillGroup = z.infer<typeof skillGroupSchema>;

const skillNodeSchema = z.object({
  id: z.string(),
  kind: z.literal("skill"),
  name: z.string(),
  path: z.string(),
  description: z.string(),
  frontmatter: z.record(z.string(), z.string()),
  userInvoked: z.boolean(),
  /** True for Skill Atlas's own bundled setup skill installed by `install-skill`. */
  bundled: z.optional(z.boolean()),
  /** Folder is a junction or symlink to this target. */
  linkTarget: z.nullable(z.string()),
  registry: z.nullable(
    z.object({
      label: z.string(),
      customized: z.nullable(z.boolean()),
      notes: z.string(),
      /** From the registry's Group column, written "Group / Sub-group" or "Group". */
      group: z.nullable(z.string()),
      subgroup: z.nullable(z.string()),
      /** Where its row sits among the registry's skill rows, so the map keeps that order. */
      order: z.number(),
    }),
  ),
  group: z.nullable(skillGroupSchema),
  macSynced: z.boolean(),
  visibility: z.partialRecord(providerIdSchema, visibilitySchema),
  files: z.array(atlasFileSchema),
  bytes: z.number(),
  /** Tokens an agent reads when the skill loads: SKILL.md. */
  skillTokens: z.number(),
  /** Tokens every session pays: the frontmatter description. */
  descriptionTokens: z.number(),
  lastDated: z.nullable(z.string()),
  modifiedAt: z.string(),
});
export type SkillNode = z.infer<typeof skillNodeSchema>;

const mcpNodeSchema = z.object({
  id: z.string(),
  kind: z.literal("mcp"),
  name: z.string(),
  transport: z.nullable(z.enum(["stdio", "http"])),
  /** Executable name or URL origin. Arguments, headers and env values are never read out. */
  target: z.nullable(z.string()),
  registeredIn: z.array(providerIdSchema),
  registry: z.nullable(
    z.object({ customization: z.string(), source: z.string(), location: z.string() }),
  ),
  /** Set in a workspace view: which config registers the server, and at what scope. */
  registrations: z.optional(
    z.array(
      z.object({
        provider: providerIdSchema,
        scope: z.enum(["user", "project", "local"]),
        /** `~`-relative, or relative to the project. */
        file: z.string(),
      }),
    ),
  ),
});
export type McpNode = z.infer<typeof mcpNodeSchema>;

const toolNodeSchema = z.object({
  id: z.string(),
  kind: z.literal("tool"),
  name: z.string(),
  path: z.string(),
  isFolder: z.boolean(),
  bytes: z.number(),
  fileCount: z.number(),
});
export type ToolNode = z.infer<typeof toolNodeSchema>;

const docRoleSchema = z.enum(["instructions", "registry", "sync-list", "provider-rules", "note"]);
export type DocRole = z.infer<typeof docRoleSchema>;

const docNodeSchema = z.object({
  id: z.string(),
  kind: z.literal("doc"),
  name: z.string(),
  path: z.string(),
  role: docRoleSchema,
  files: z.array(atlasFileSchema),
  lastDated: z.nullable(z.string()),
  modifiedAt: z.string(),
});
export type DocNode = z.infer<typeof docNodeSchema>;

const wiringSchema = z.object({
  label: z.string(),
  detail: z.string(),
  ok: z.boolean(),
});
export type Wiring = z.infer<typeof wiringSchema>;

const providerNodeSchema = z.object({
  id: z.string(),
  kind: z.literal("provider"),
  name: z.string(),
  provider: providerIdSchema,
  wiring: z.array(wiringSchema),
});
export type ProviderNode = z.infer<typeof providerNodeSchema>;

const atlasNodeSchema = z.discriminatedUnion("kind", [
  skillNodeSchema,
  mcpNodeSchema,
  toolNodeSchema,
  docNodeSchema,
  providerNodeSchema,
]);
export type AtlasNode = z.infer<typeof atlasNodeSchema>;
export type NodeKind = AtlasNode["kind"];

const evidenceSchema = z.object({
  file: z.string(),
  line: z.number(),
  text: z.string(),
});
export type Evidence = z.infer<typeof evidenceSchema>;

const edgeKindSchema = z.enum([
  /** A file names another skill, doc or file. */
  "references",
  "uses-mcp",
  "uses-tool",
  /** One file in a node points at another file in the same node. */
  "file-ref",
  /** A provider loads a skill or an instruction file. */
  "loads",
  /** A provider has an MCP server in its config. */
  "registers",
  /** The registry or sync list has a row for the target. */
  "lists",
]);
export type EdgeKind = z.infer<typeof edgeKindSchema>;

const atlasEdgeSchema = z.object({
  id: z.string(),
  source: z.string(),
  target: z.string(),
  kind: edgeKindSchema,
  /** File in the source node that holds the reference. */
  sourceFile: z.nullable(z.string()),
  /** File in the target node, when the reference names one. */
  targetFile: z.nullable(z.string()),
  /** A path or link, as opposed to a mention by name. */
  explicit: z.boolean(),
  evidence: z.array(evidenceSchema),
});
export type AtlasEdge = z.infer<typeof atlasEdgeSchema>;

const severitySchema = z.enum(["error", "warning", "info"]);
export type Severity = z.infer<typeof severitySchema>;

const findingSchema = z.object({
  id: z.string(),
  rule: z.string(),
  severity: severitySchema,
  title: z.string(),
  detail: z.string(),
  nodeId: z.string(),
  file: z.nullable(z.string()),
  line: z.nullable(z.number()),
  dismissed: z.boolean(),
});
export type Finding = z.infer<typeof findingSchema>;

const issueSchema = z.object({
  /** Dotted path of the field, never its value. */
  path: z.string(),
  code: z.string(),
  message: z.string(),
});
export type ConfigIssue = z.infer<typeof issueSchema>;

const configErrorSchema = z.object({
  /** Where the file is, starting with `~` when it is under home. */
  file: z.string(),
  issues: z.array(issueSchema),
  /** True when the app booted into a broken/newer config and has no earlier working copy in memory. */
  usingDefaults: z.optional(z.boolean()),
  status: z.optional(z.enum(["invalid", "unsupported"])),
});
export type ConfigError = z.infer<typeof configErrorSchema>;

const skillRootSchema = z.object({
  id: z.string(),
  /** Absolute path of the folder. */
  path: z.string(),
  /** `~`-relative, for display. */
  label: z.string(),
  origin: z.union([z.enum(["hub", "config", "workspace"]), providerIdSchema]),
});
export type SkillRoot = z.infer<typeof skillRootSchema>;

const workspaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  source: z.enum(["config", "cli"]),
  exists: z.boolean(),
});
export type Workspace = z.infer<typeof workspaceSchema>;

export const atlasSchema = z.object({
  generatedAt: z.string(),
  /** Folder the server moved unreadable saved dismissals to when it started, or null. */
  damagedCopy: z.nullable(z.string()),
  home: z.string(),
  agentsRoot: z.string(),
  nodes: z.array(atlasNodeSchema),
  edges: z.array(atlasEdgeSchema),
  findings: z.array(findingSchema),
  /** Folders skills are read from, in the order that names a skill. */
  skillRoots: z.optional(z.array(skillRootSchema)),
  /** `global`, or the workspace whose project layer this atlas includes. */
  scope: z.optional(z.object({ id: z.string(), name: z.string(), path: z.nullable(z.string()) })),
  workspaces: z.optional(z.array(workspaceSchema)),
  /** Where a browser opens until someone picks a workspace in it: an ID above, or `global`. */
  defaultWorkspace: z.optional(z.string()),
  /** config.json could not be used as written; the atlas runs on the last good config. */
  configError: z.optional(z.nullable(configErrorSchema)),
});
export type Atlas = z.infer<typeof atlasSchema>;

export const fileContentSchema = z.object({
  text: z.string(),
  truncated: z.boolean(),
});
export type FileContent = z.infer<typeof fileContentSchema>;

export const clientErrorSchema = z.object({
  operation: z.string().check(z.maxLength(100)),
  message: z.string().check(z.maxLength(1000)),
  stack: z.string().check(z.maxLength(4000)),
});

export const SEARCH_MIN_LENGTH = 2;
export const SEARCH_MAX_LENGTH = 200;

export const searchQuerySchema = z.object({
  q: z
    .string()
    .check(
      z.maxLength(SEARCH_MAX_LENGTH * 2),
      z.trim(),
      z.minLength(SEARCH_MIN_LENGTH),
      z.maxLength(SEARCH_MAX_LENGTH),
    ),
});

const searchHighlightSchema = z.tuple([
  z.int().check(z.nonnegative()),
  z.int().check(z.positive()),
]);
export type SearchHighlight = z.infer<typeof searchHighlightSchema>;

const searchHitSchema = z.object({
  nodeId: z.string(),
  nodeName: z.string(),
  nodeKind: z.enum(["skill", "doc"]),
  path: z.string(),
  line: z.int().check(z.positive()),
  snippet: z.string(),
  /** Character ranges `[start, end)` in `snippet` that matched the query. */
  highlights: z.array(searchHighlightSchema),
  /** Matching lines in this file beyond `line`. */
  moreLines: z.int().check(z.nonnegative()),
});
export type SearchHit = z.infer<typeof searchHitSchema>;

export const searchResponseSchema = z.object({
  hits: z.array(searchHitSchema),
  truncated: z.boolean(),
});
export type SearchResponse = z.infer<typeof searchResponseSchema>;

export const CHAT_MIN_LENGTH = 1;
export const CHAT_MAX_LENGTH = 2000;

/** The agent CLIs Chat can drive, in the order a fresh install tries them. */
export const AGENT_BACKEND_IDS = ["claude", "codex", "opencode", "antigravity", "gemini"] as const;
export const agentBackendIdSchema = z.enum(AGENT_BACKEND_IDS);
export type AgentBackendId = z.infer<typeof agentBackendIdSchema>;

/** A model name passed to a CLI as one argument; it may not start with `-`, so it is never a flag. */
export const CHAT_MODEL_NAME = /^\w[\w./:-]{0,119}$/;

/** The built-in Claude model ID sent when neither config.json nor the environment picks one. */
export const DEFAULT_CLAUDE_MODEL = "claude-sonnet-5-6";

const chatUiStateSchema = z.object({
  selectedId: z.nullable(z.string()),
  tab: z.enum(["read", "details", "findings"]),
  openFile: z.nullable(
    z.object({
      path: z.string(),
      line: z.nullable(z.int().check(z.positive())),
      section: z.optional(z.nullable(z.string())),
    }),
  ),
  lens: z.nullable(providerIdSchema),
  highlight: z.enum(["all", "problems"]),
  highlightedNodeIds: z.array(z.string()).check(z.maxLength(200)),
  findingFilter: z.enum(["all", "error", "warning", "info"]),
  foldedGroups: z.array(z.string()).check(z.maxLength(100)),
});
export type ChatUiState = z.infer<typeof chatUiStateSchema>;

const chatHistoryEntrySchema = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string().check(z.maxLength(4000)),
});
export type ChatHistoryEntry = z.infer<typeof chatHistoryEntrySchema>;

export const chatRequestSchema = z.object({
  sessionId: z.optional(z.string().check(z.regex(/^[a-zA-Z0-9_-]{8,64}$/))),
  message: z
    .string()
    .check(
      z.maxLength(CHAT_MAX_LENGTH * 2),
      z.trim(),
      z.minLength(CHAT_MIN_LENGTH),
      z.maxLength(CHAT_MAX_LENGTH),
    ),
  uiState: z.optional(chatUiStateSchema),
  /** Client-supplied prior transcript used only when seeding a fresh session after Undo. */
  history: z.optional(z.array(chatHistoryEntrySchema).check(z.maxLength(20))),
  /** The CLI to answer with; the configured or first installed one when left out. */
  backend: z.optional(agentBackendIdSchema),
  model: z.optional(z.string().check(z.regex(CHAT_MODEL_NAME))),
});
export type ChatRequest = z.infer<typeof chatRequestSchema>;

export const chatActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("select_node"),
    nodeId: z.string(),
    nodeName: z.string(),
    nodeKind: z.enum(["skill", "mcp", "tool", "doc", "provider"]),
    tab: z.optional(z.enum(["read", "details", "findings"])),
    label: z.string(),
  }),
  z.object({
    type: z.literal("open_file"),
    nodeId: z.string(),
    nodeName: z.string(),
    nodeKind: z.enum(["skill", "doc"]),
    path: z.string(),
    line: z.nullable(z.int().check(z.positive())),
    section: z.optional(z.nullable(z.string())),
    source: z.optional(z.boolean()),
    label: z.string(),
  }),
  z.object({
    type: z.literal("open_summary"),
    severity: z.optional(z.enum(["all", "error", "warning", "info"])),
    showDismissed: z.optional(z.boolean()),
    label: z.string(),
  }),
  z.object({
    type: z.literal("highlight_nodes"),
    nodeIds: z.array(z.string()).check(z.minLength(1), z.maxLength(200)),
    label: z.string(),
  }),
  z.object({
    type: z.literal("clear_highlight"),
    label: z.string(),
  }),
  z.object({
    type: z.literal("set_highlight"),
    mode: z.enum(["all", "problems"]),
    label: z.string(),
  }),
  z.object({
    type: z.literal("set_lens"),
    provider: z.nullable(providerIdSchema),
    label: z.string(),
  }),
  z.object({
    type: z.literal("set_group_folded"),
    groupId: z.string(),
    folded: z.boolean(),
    label: z.string(),
  }),
  z.object({
    type: z.literal("fit_map"),
    label: z.string(),
  }),
  /** A config change the agent suggests. The server only stores it; nothing is written. */
  z.object({
    type: z.literal("propose_config"),
    proposalId: z.string(),
    /** The config it was made for; it applies to no other. */
    baseEtag: z.optional(z.string()),
    summary: z.string(),
    changes: z.array(z.string()).check(z.maxLength(50)),
    why: z.string(),
    label: z.string(),
  }),
]);
export type ChatAction = z.infer<typeof chatActionSchema>;

export const chatSessionSchema = z.object({ sessionId: z.string() });

export const chatStatusSchema = z.object({
  text: z.string(),
  /** Files or UI tools Claude has called so far in this turn. */
  steps: z.int().check(z.nonnegative()),
});
export type ChatStatus = z.infer<typeof chatStatusSchema>;

export const chatDeltaSchema = z.object({ text: z.string() });
export type ChatDelta = z.infer<typeof chatDeltaSchema>;

export const chatResultSchema = z.object({
  sessionId: z.string(),
  model: z.string(),
  /** Markdown whose `atlas:` links the server has checked against the scan. */
  answer: z.string(),
  actions: z.array(chatActionSchema),
  steps: z.array(z.string()),
  seconds: z.number().check(z.nonnegative()),
  backend: z.optional(agentBackendIdSchema),
});
export type ChatResult = z.infer<typeof chatResultSchema>;

const chatBackendInfoSchema = z.object({
  id: agentBackendIdSchema,
  label: z.string(),
  installed: z.boolean(),
  /** Installed, and this version can run Chat. */
  supported: z.boolean(),
  version: z.nullable(z.string()),
  /** The version Skill Atlas was proven with; null until one was. */
  testedVersion: z.nullable(z.string()),
  source: z.nullable(z.enum(["env", "config", "path", "known-dir"])),
  /** Where the command was found, starting with `~` inside the home folder. */
  command: z.nullable(z.string()),
  /** `enforced`: the CLI itself cannot write or run commands. `gated`: Skill Atlas stops it if it tries. */
  readOnly: z.enum(["enforced", "gated"]),
  /** The CLI keeps its own copy of each conversation on this PC. */
  keepsLocalLogs: z.boolean(),
  models: z.enum(["list", "free-text", "none"]),
  reason: z.optional(z.string()),
});
export type ChatBackendInfo = z.infer<typeof chatBackendInfoSchema>;

export const chatBackendsSchema = z.object({
  backends: z.array(chatBackendInfoSchema),
  active: z.object({
    backend: z.nullable(agentBackendIdSchema),
    model: z.nullable(z.string()),
  }),
});
export type ChatBackends = z.infer<typeof chatBackendsSchema>;

export const chatModelsSchema = z.object({
  models: z.array(z.object({ id: z.string(), label: z.string() })),
  default: z.nullable(z.string()),
  reason: z.optional(z.string()),
});
export type ChatModels = z.infer<typeof chatModelsSchema>;

export const chatErrorSchema = z.object({ message: z.string() });

export function hasFiles(node: AtlasNode): node is SkillNode | DocNode {
  return node.kind === "skill" || node.kind === "doc";
}
