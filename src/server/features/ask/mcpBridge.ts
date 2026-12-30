import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { z } from "zod";
import {
  hasFiles,
  type AtlasNode,
  type ChatAction,
  type ChatUiState,
  type ProviderId,
} from "../../../shared/atlas.ts";
import { findHeadingLine } from "../../../shared/markdownHeadings.ts";
import { isInside, toPosix } from "../../shared/files.ts";
import { reportError } from "../../shared/log.ts";
import type { AskSources } from "./context.ts";
import { LinkChecker } from "./links.ts";

const MAX_BODY_BYTES = 128 * 1024;
const MCP_SERVER_NAME = "atlas";
const READ_LIMIT_DEFAULT = 200;
const READ_LIMIT_MAX = 400;
const LIST_NODES_MAX = 400;
/** MCP revisions this server speaks; a newer dated one is answered as itself. */
const KNOWN_PROTOCOLS = ["2025-03-26", "2025-06-18"];

const UI_TOOL_NAMES = [
  "get_ui_state",
  "open_node",
  "open_file",
  "highlight_nodes",
  "clear_highlights",
  "set_lens",
  "set_problems_highlight",
  "open_summary",
  "set_group_folded",
  "fit_map",
] as const;
const FILE_TOOL_NAMES = ["list_files", "read_file", "search_files"] as const;
const SETUP_TOOL_NAMES = ["inspect_setup", "propose_config"] as const;

/** Every tool the loopback server offers, by its bare name. */
const BRIDGE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ...UI_TOOL_NAMES,
  ...FILE_TOOL_NAMES,
  ...SETUP_TOOL_NAMES,
]);

/** Exact MCP tool names Claude Code exposes for the loopback atlas server. */
export const CLAUDE_BRIDGE_TOOLS: ReadonlySet<string> = new Set(
  [...BRIDGE_TOOL_NAMES].map((name) => `mcp__${MCP_SERVER_NAME}__${name}`),
);

/**
 * The bridge tool a CLI's tool name refers to, whatever prefix the CLI puts on server tools
 * (`mcp__atlas__`, `atlas_`, `atlas/`, `atlas.`), or null for any other tool.
 */
export function bridgeToolName(name: string): string | null {
  const bare = name.trim().replace(/^(?:mcp__atlas__|atlas__|atlas[_./:-])/i, "");
  return BRIDGE_TOOL_NAMES.has(bare) ? bare : null;
}

const PROVIDER_NAMES: Record<ProviderId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  opencode: "OpenCode",
  cursor: "Cursor",
};

const MCP_TOOLS = [
  {
    name: "get_ui_state",
    description:
      "Read what the user currently has open in Skill Atlas: selected node, active tab, open file/line, active provider lens, map highlight and finding filter.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "open_node",
    description:
      "Select a node in the sidebar and pan the map to reveal it. Use exact node IDs from the atlas (e.g. skill:alpha, doc:AGENTS.md, mcp:demo_mcp, provider:claude).",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string", description: "Exact node ID from the atlas." },
        tab: {
          type: "string",
          enum: ["read", "details", "findings"],
          description: "Optional sidebar tab to open.",
        },
      },
      required: ["nodeId"],
      additionalProperties: false,
    },
  },
  {
    name: "open_file",
    description:
      "Open a specific file of a skill or doc in the sidebar, optionally scrolled to a 1-based line number or Markdown heading section.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string", description: "Exact node ID from the atlas." },
        path: {
          type: "string",
          description:
            "File path relative to the node folder (e.g. SKILL.md, references/guide.md).",
        },
        line: { type: "integer", minimum: 1, description: "Optional 1-based line number." },
        section: {
          type: "string",
          description: "Optional heading text or slug to jump to (e.g. 'Run' or 'quick-start').",
        },
        source: {
          type: "boolean",
          description: "Set true to open in Source mode instead of Rendered Markdown.",
        },
      },
      required: ["nodeId", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "highlight_nodes",
    description:
      "Highlight a specific set of nodes on the map (dims all other cards and pans to show them). Use when answering which items match a query.",
    inputSchema: {
      type: "object",
      properties: {
        nodeIds: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Exact node IDs to keep highlighted on the map.",
        },
        label: {
          type: "string",
          description: "Short label shown on the map highlight banner (e.g. 'Uses demo_mcp').",
        },
      },
      required: ["nodeIds"],
      additionalProperties: false,
    },
  },
  {
    name: "clear_highlights",
    description:
      "Clear any active chat highlight, problems highlight and provider lens on the map.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "set_lens",
    description:
      "Switch the map's provider lens to show how one provider sees the setup, or null to show all providers.",
    inputSchema: {
      type: "object",
      properties: {
        provider: {
          type: ["string", "null"],
          enum: ["claude", "codex", "antigravity", "opencode", "cursor", null],
        },
      },
      required: ["provider"],
      additionalProperties: false,
    },
  },
  {
    name: "set_problems_highlight",
    description: "Toggle highlighting only cards with errors or warnings on the map.",
    inputSchema: {
      type: "object",
      properties: { enabled: { type: "boolean" } },
      required: ["enabled"],
      additionalProperties: false,
    },
  },
  {
    name: "open_summary",
    description:
      "Close any open node details and show the Audit Summary / Findings panel, optionally filtering by severity.",
    inputSchema: {
      type: "object",
      properties: {
        severity: { type: "string", enum: ["all", "error", "warning", "info"] },
        showDismissed: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "set_group_folded",
    description:
      "Fold or unfold a skill group frame on the map (by group name or group:<name> ID).",
    inputSchema: {
      type: "object",
      properties: {
        group: { type: "string", description: "Group name (e.g. 'Research') or 'group:research'." },
        folded: { type: "boolean" },
      },
      required: ["group", "folded"],
      additionalProperties: false,
    },
  },
  {
    name: "fit_map",
    description: "Zoom and pan to fit the whole map into view.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_files",
    description:
      "List the files of one skill or doc in the atlas, or with no nodeId, every node that has files. Read-only: served from the scan, never from disk.",
    inputSchema: {
      type: "object",
      properties: { nodeId: { type: "string", description: "Exact node ID from the atlas." } },
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description:
      "Read a text file of a skill or doc, with line numbers. Use this to read files; it reads only what the atlas scanned.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string", description: "Exact node ID from the atlas." },
        path: { type: "string", description: "File path inside the node (e.g. SKILL.md)." },
        offset: { type: "integer", minimum: 1, description: "First line to read (1-based)." },
        limit: { type: "integer", minimum: 1, maximum: READ_LIMIT_MAX },
      },
      required: ["nodeId", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "search_files",
    description:
      "Search the text of every scanned skill and doc file, optionally within one node. Returns node ID, path, line and the matching line.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 2, maxLength: 200 },
        nodeId: { type: "string" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "inspect_setup",
    description:
      "Describe how Skill Atlas is set up on this PC: the folders it scans, the providers it found, the chat backends that are installed and the scan's size. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "propose_config",
    description:
      "Suggest a Skill Atlas config change. Nothing is written: the owner sees the proposal as a card and decides. Paths must be absolute or start with ~/.",
    inputSchema: {
      type: "object",
      properties: {
        changes: {
          type: "object",
          description:
            "Partial config: { roots?: { hub?: string|null, skills?: string[], notes?: string[], tools?: string[] }, workspaces?: { id: string, path: string, name?: string }[] (added, or replaced by ID), groups?: { [folderOrPrefix*]: 'Group / Sub-group' | null }, audit?: { disabledRules: string[] } (replaces the list), chat?: { backend?: 'claude'|'codex'|'opencode'|'antigravity'|'gemini', model?: string|null } }. Program paths (chat.cliPaths) are never accepted.",
        },
        why: { type: "string", description: "One sentence the owner reads on the card." },
      },
      required: ["changes", "why"],
      additionalProperties: false,
    },
  },
].map((tool) => ({ ...tool, annotations: { readOnlyHint: true, openWorldHint: false } }));

/** Answers `inspect_setup` and `propose_config`; the service supplies it so the bridge reads no config. */
export interface SetupTools {
  /** JSON text describing the setup, with paths shown `~`-relative and no MCP values. */
  inspect: () => string;
  propose: (
    args: Record<string, unknown>,
  ) => Promise<
    | { ok: true; action: Extract<ChatAction, { type: "propose_config" }> }
    | { ok: false; errors: string[] }
  >;
}

export interface TurnToolContext {
  sources: AskSources;
  uiState: ChatUiState | null;
  onAction: (action: ChatAction) => void;
  /** The status line for each tool call, whatever CLI made it. */
  onStep?: (text: string) => void;
  setup?: SetupTools;
}

const rpcSchema = z.object({
  jsonrpc: z.string().optional(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

function skillGroups(nodes: readonly AtlasNode[]): Map<string, string> {
  const framed = nodes.some((node) => node.kind === "skill" && Boolean(node.registry?.group));
  const groups = new Map<string, string>();
  if (!framed) return groups;
  for (const node of nodes) {
    if (node.kind !== "skill") continue;
    const raw = node.registry?.group ?? null;
    const id = raw === null ? "group:" : `group:${raw.toLowerCase()}`;
    if (!groups.has(id)) groups.set(id, raw ?? "Ungrouped");
  }
  return groups;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function asPositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

type ToolResult = { isError?: boolean; content: { type: "text"; text: string }[] };

function toolOk(text: string): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text }] };
}

function toolErr(text: string): { isError: true; content: { type: "text"; text: string }[] } {
  return { isError: true, content: [{ type: "text", text }] };
}

/** Executes one read-only UI tool call against the current scan and emits its validated action. */
export function executeUiTool(
  name: string,
  rawArgs: Record<string, unknown>,
  ctx: TurnToolContext,
): ToolResult {
  const { sources, uiState, onAction } = ctx;
  const byId = new Map(sources.nodes.map((node) => [node.id, node]));

  switch (name) {
    case "get_ui_state": {
      if (!uiState) return toolOk("No current UI snapshot was provided by the browser.");
      return toolOk(JSON.stringify(uiState));
    }
    case "open_node": {
      const nodeId = asString(rawArgs["nodeId"]);
      if (!nodeId) return toolErr("Missing nodeId.");
      const node = byId.get(nodeId);
      if (!node)
        return toolErr(`Unknown nodeId "${nodeId}". Copy an exact node ID from the atlas.`);
      const rawTab = rawArgs["tab"];
      const tab =
        rawTab === "read" || rawTab === "details" || rawTab === "findings" ? rawTab : undefined;
      const action: ChatAction = {
        type: "select_node",
        nodeId: node.id,
        nodeName: node.name,
        nodeKind: node.kind,
        ...(tab ? { tab } : {}),
        label: tab ? `Open ${node.name} (${tab})` : `Open ${node.name}`,
      };
      onAction(action);
      return toolOk(`Opened ${node.name} (${node.id})${tab ? ` on the ${tab} tab` : ""}.`);
    }
    case "open_file": {
      const nodeId = asString(rawArgs["nodeId"]);
      const rawPath = asString(rawArgs["path"]);
      if (!nodeId || !rawPath) return toolErr("Both nodeId and path are required.");
      const checker = new LinkChecker(sources.nodes, sources.files);
      const rawLine = asPositiveInt(rawArgs["line"]);
      const rawSection = asString(rawArgs["section"]);
      const resolved = checker.resolve(nodeId, rawPath, rawLine, rawSection);
      if (!resolved || !hasFiles(resolved.node) || !resolved.path) {
        return toolErr(`Could not find file "${rawPath}" on "${nodeId}".`);
      }
      let line = resolved.line;
      let section = line === null ? (resolved.section ?? rawSection) : null;
      if (line === null && section) {
        const fileText = sources.files.find(
          (item) => item.nodeId === resolved.node.id && item.path === resolved.path,
        )?.text;
        if (fileText) {
          const found = findHeadingLine(fileText, section);
          if (found !== null) {
            line = found;
            section = null;
          }
        }
      }
      const source = rawArgs["source"] === true ? true : undefined;
      const suffix = line !== null ? `:${line}` : section ? `#${section}` : "";
      const displayPath =
        resolved.node.kind === "doc"
          ? `${resolved.node.name}${suffix}`
          : `${resolved.node.name} / ${resolved.path}${suffix}`;
      const action: ChatAction = {
        type: "open_file",
        nodeId: resolved.node.id,
        nodeName: resolved.node.name,
        nodeKind: resolved.node.kind,
        path: resolved.path,
        line,
        ...(section ? { section } : {}),
        ...(source ? { source } : {}),
        label: displayPath,
      };
      onAction(action);
      return toolOk(`Opened ${displayPath}${source ? " (source)" : ""}.`);
    }
    case "highlight_nodes": {
      const rawIds = rawArgs["nodeIds"];
      if (!Array.isArray(rawIds)) return toolErr("nodeIds must be an array of node IDs.");
      const valid: string[] = [];
      const seen = new Set<string>();
      for (const item of rawIds) {
        if (typeof item !== "string") continue;
        const id = item.trim();
        if (byId.has(id) && !seen.has(id)) {
          seen.add(id);
          valid.push(id);
        }
      }
      if (valid.length === 0) return toolErr("None of those nodeIds exist in the atlas.");
      const customLabel = asString(rawArgs["label"])?.slice(0, 80);
      const label =
        customLabel ?? `Highlighted ${valid.length} ${valid.length === 1 ? "item" : "items"}`;
      onAction({ type: "highlight_nodes", nodeIds: valid, label });
      return toolOk(`Highlighted ${valid.length} node(s) on the map: ${valid.join(", ")}.`);
    }
    case "clear_highlights": {
      onAction({ type: "clear_highlight", label: "Show everything" });
      return toolOk("Cleared map highlights and provider lens.");
    }
    case "set_lens": {
      const raw = rawArgs["provider"];
      if (raw === null) {
        onAction({ type: "set_lens", provider: null, label: "All providers" });
        return toolOk("Cleared provider lens.");
      }
      const provider =
        raw === "claude" ||
        raw === "codex" ||
        raw === "antigravity" ||
        raw === "opencode" ||
        raw === "cursor"
          ? raw
          : null;
      if (!provider) return toolErr("Invalid provider.");
      const installed = sources.nodes.some(
        (node) => node.kind === "provider" && node.provider === provider,
      );
      if (!installed) return toolErr(`Provider "${provider}" is not in the atlas.`);
      onAction({ type: "set_lens", provider, label: `Lens: ${PROVIDER_NAMES[provider]}` });
      return toolOk(`Switched map lens to ${PROVIDER_NAMES[provider]}.`);
    }
    case "set_problems_highlight": {
      const enabled = rawArgs["enabled"] === true;
      onAction({
        type: "set_highlight",
        mode: enabled ? "problems" : "all",
        label: enabled ? "Highlight errors & warnings" : "Show all cards",
      });
      return toolOk(
        enabled ? "Highlighted cards with errors or warnings." : "Cleared problems highlight.",
      );
    }
    case "open_summary": {
      const rawSeverity = rawArgs["severity"];
      const severity =
        rawSeverity === "all" ||
        rawSeverity === "error" ||
        rawSeverity === "warning" ||
        rawSeverity === "info"
          ? rawSeverity
          : undefined;
      const showDismissed =
        typeof rawArgs["showDismissed"] === "boolean" ? rawArgs["showDismissed"] : undefined;
      const sevLabel =
        severity && severity !== "all"
          ? ` (${severity === "info" ? "notes" : `${severity}s`})`
          : "";
      onAction({
        type: "open_summary",
        ...(severity ? { severity } : {}),
        ...(showDismissed !== undefined ? { showDismissed } : {}),
        label: `Findings summary${sevLabel}`,
      });
      return toolOk(`Opened Audit Summary${sevLabel}.`);
    }
    case "set_group_folded": {
      const rawGroup = asString(rawArgs["group"]);
      const folded = rawArgs["folded"] === true;
      if (!rawGroup) return toolErr("Missing group name or ID.");
      const groups = skillGroups(sources.nodes);
      const lower = rawGroup.toLowerCase();
      let matchedId: string | null = null;
      let matchedName: string | null = null;
      for (const [id, groupName] of groups) {
        if (id === lower || groupName.toLowerCase() === lower) {
          matchedId = id;
          matchedName = groupName;
          break;
        }
      }
      if (!matchedId || !matchedName) {
        const names = [...groups.values()].join(", ");
        return toolErr(
          names
            ? `Unknown group "${rawGroup}". Available groups: ${names}.`
            : "This map has no skill groups.",
        );
      }
      onAction({
        type: "set_group_folded",
        groupId: matchedId,
        folded,
        label: `${folded ? "Fold" : "Unfold"} ${matchedName}`,
      });
      return toolOk(`${folded ? "Folded" : "Unfolded"} group "${matchedName}".`);
    }
    case "fit_map": {
      onAction({ type: "fit_map", label: "Fit map" });
      return toolOk("Fitted the whole map into view.");
    }
    default:
      return toolErr(`Unknown tool "${name}".`);
  }
}

function nodeFileLabel(nodeId: string, filePath: string, sources: AskSources): string {
  const node = sources.nodes.find((item) => item.id === nodeId);
  const abs =
    node && hasFiles(node) ? node.files.find((file) => file.path === filePath)?.abs : null;
  if (abs && isInside(sources.agentsRoot, abs)) {
    return toPosix(path.relative(sources.agentsRoot, abs));
  }
  return node?.kind === "doc" ? node.name : `${node?.name ?? nodeId}/${filePath}`;
}

function flatShort(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** The status line for a bridge tool call, the same whichever CLI made it. */
function bridgeStepText(name: string, args: Record<string, unknown>, ctx: TurnToolContext): string {
  switch (name) {
    case "get_ui_state":
      return "Checking current view";
    case "open_node":
    case "open_file":
      return "Opening in sidebar";
    case "highlight_nodes":
    case "set_problems_highlight":
    case "clear_highlights":
      return "Highlighting on map";
    case "set_lens":
      return "Switching provider lens";
    case "open_summary":
      return "Opening audit summary";
    case "set_group_folded":
      return "Updating skill group";
    case "fit_map":
      return "Fitting map";
    case "list_files": {
      const nodeId = asString(args["nodeId"]);
      return nodeId ? `Listing ${flatShort(nodeId, 80)}` : "Listing atlas files";
    }
    case "read_file": {
      const nodeId = asString(args["nodeId"]);
      const filePath = asString(args["path"]);
      if (!nodeId || !filePath) return "Reading a file";
      return `Reading ${flatShort(nodeFileLabel(nodeId, filePath, ctx.sources), 120)}`;
    }
    case "search_files":
      return `Searching for “${flatShort(asString(args["query"]) ?? "", 60)}”`;
    case "inspect_setup":
      return "Checking setup";
    case "propose_config":
      return "Preparing a config proposal";
    default:
      return "Updating view";
  }
}

function numbered(text: string, offset: number, limit: number): string {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const from = Math.min(offset, Math.max(1, lines.length));
  const slice = lines.slice(from - 1, from - 1 + limit);
  const body = slice.map((line, at) => `${from + at}\t${line}`).join("\n");
  const to = from - 1 + slice.length;
  const more = to < lines.length ? ` Call again with offset ${to + 1} for more.` : "";
  return `${body}\n\n(lines ${slice.length > 0 ? `${from}-${to}` : "none"} of ${lines.length}.${more})`;
}

/** Atlas file tools: every answer comes from the scan already in memory, never from disk. */
export function executeFileTool(
  name: string,
  rawArgs: Record<string, unknown>,
  sources: AskSources,
): ToolResult {
  const byId = new Map(sources.nodes.map((node) => [node.id, node]));
  switch (name) {
    case "list_files": {
      const nodeId = asString(rawArgs["nodeId"]);
      if (!nodeId) {
        const rows = sources.nodes
          .filter(hasFiles)
          .slice(0, LIST_NODES_MAX)
          .map((node) => `${node.id} | ${node.kind} "${node.name}" | ${node.files.length} files`);
        return toolOk(rows.length > 0 ? rows.join("\n") : "The atlas has no files yet.");
      }
      const node = byId.get(nodeId);
      if (!node || !hasFiles(node)) {
        return toolErr(`Unknown nodeId "${nodeId}", or it has no files.`);
      }
      const rows = node.files.map(
        (file) =>
          `${file.path}${file.lines === null ? " (binary or too large)" : ` (${file.lines} lines)`}`,
      );
      return toolOk(`${node.id} files:\n${rows.join("\n")}`);
    }
    case "read_file": {
      const nodeId = asString(rawArgs["nodeId"]);
      const filePath = asString(rawArgs["path"]);
      if (!nodeId || !filePath) return toolErr("Both nodeId and path are required.");
      const node = byId.get(nodeId);
      if (!node || !hasFiles(node)) {
        return toolErr(`Unknown nodeId "${nodeId}", or it has no files.`);
      }
      const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
      const file = sources.files.find(
        (item) => item.nodeId === node.id && item.path === normalized,
      );
      if (!file) {
        return toolErr(
          `"${filePath}" is not a text file of ${node.id}. Call list_files with this nodeId to see its files.`,
        );
      }
      const offset = asPositiveInt(rawArgs["offset"]) ?? 1;
      const limit = Math.min(asPositiveInt(rawArgs["limit"]) ?? READ_LIMIT_DEFAULT, READ_LIMIT_MAX);
      return toolOk(numbered(file.text, offset, limit));
    }
    case "search_files": {
      const query = asString(rawArgs["query"]);
      if (!query || query.length < 2 || query.length > 200) {
        return toolErr("query must be 2 to 200 characters.");
      }
      const nodeId = asString(rawArgs["nodeId"]);
      const response = sources.search(query);
      const hits = response.hits.filter((hit) => !nodeId || hit.nodeId === nodeId);
      if (hits.length === 0) return toolOk("No matches.");
      const rows = hits.map(
        (hit) =>
          `${hit.nodeId} / ${hit.path}:${hit.line}: ${flatShort(hit.snippet, 200)}${hit.moreLines > 0 ? ` (+${hit.moreLines} more lines)` : ""}`,
      );
      return toolOk(`${rows.join("\n")}${response.truncated ? "\n(more matches not shown)" : ""}`);
    }
    default:
      return toolErr(`Unknown tool "${name}".`);
  }
}

const FILE_TOOLS: ReadonlySet<string> = new Set(FILE_TOOL_NAMES);

/** Runs any bridge tool by its bare name and reports its step. */
async function executeBridgeTool(
  name: string,
  rawArgs: Record<string, unknown>,
  ctx: TurnToolContext,
): Promise<ToolResult> {
  if (!BRIDGE_TOOL_NAMES.has(name)) return toolErr(`Unknown tool "${name}".`);
  ctx.onStep?.(bridgeStepText(name, rawArgs, ctx));
  if (FILE_TOOLS.has(name)) return executeFileTool(name, rawArgs, ctx.sources);
  if (name === "inspect_setup") {
    return ctx.setup ? toolOk(ctx.setup.inspect()) : toolErr("Setup details are not available.");
  }
  if (name === "propose_config") {
    if (!ctx.setup) return toolErr("Config proposals are not available.");
    const outcome = await ctx.setup.propose(rawArgs);
    if (!outcome.ok) {
      return toolErr(`The proposal was not valid:\n- ${outcome.errors.join("\n- ")}`);
    }
    ctx.onAction(outcome.action);
    return toolOk(
      `Proposal ${outcome.action.proposalId} is shown to the owner as a card. Nothing was written. Changes:\n- ${outcome.action.changes.join("\n- ")}`,
    );
  }
  return executeUiTool(name, rawArgs, ctx);
}

export interface McpBridge {
  /** Claude's form, with the secret in the path. */
  readonly url: string;
  /** For clients that send headers: no secret in the URL, `Authorization: Bearer <secret>` instead. */
  readonly headerUrl: string;
  readonly secret: string;
  readonly configJson: string;
  setContext: (ctx: TurnToolContext | null) => void;
  close: () => Promise<void>;
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function protocolFor(requested: unknown): string {
  const oldest = KNOWN_PROTOCOLS[0] ?? "2025-03-26";
  if (typeof requested !== "string") return oldest;
  if (KNOWN_PROTOCOLS.includes(requested)) return requested;
  // A later dated revision is backward compatible for the tools-only subset served here.
  const newest = KNOWN_PROTOCOLS.at(-1) ?? oldest;
  return /^\d{4}-\d{2}-\d{2}$/.test(requested) && requested > newest ? requested : oldest;
}

/**
 * Starts a loopback-only Streamable HTTP MCP endpoint for one chat session so a CLI can call
 * validated read-only UI, file and setup tools mid-turn, isolated from disk and other apps.
 * Claude passes the secret in the path; other CLIs send it as a bearer header.
 */
export async function startMcpBridge(): Promise<McpBridge> {
  const token = crypto.randomBytes(24).toString("hex");
  const tag = crypto.randomBytes(6).toString("hex");
  const secretPath = `/mcp/${token}`;
  const headerPath = `/mcp/${tag}`;
  let currentCtx: TurnToolContext | null = null;
  let boundPort = 0;

  const server = http.createServer((req, res) => {
    const host = (req.headers.host ?? "").toLowerCase();
    if (
      (host !== `127.0.0.1:${boundPort}` && host !== `localhost:${boundPort}`) ||
      req.headers.origin !== undefined
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.url === headerPath) {
      const given = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
      if (!sameSecret(given, token)) {
        res.writeHead(401).end();
        return;
      }
    } else if (req.url !== secretPath) {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    const contentType = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") {
      res.writeHead(415).end();
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_BODY_BYTES) {
        res.writeHead(413).end();
        return;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.writeHead(400).end();
        return;
      }
      const rpc = rpcSchema.safeParse(parsedJson);
      if (!rpc.success) {
        res.writeHead(400).end();
        return;
      }
      const { id, method, params } = rpc.data;
      if (method.startsWith("notifications/") || id === undefined) {
        res.writeHead(202).end();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      const reply = (body: Record<string, unknown>) =>
        res.end(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
      if (method === "initialize") {
        res.setHeader("Mcp-Session-Id", tag);
        reply({
          result: {
            protocolVersion: protocolFor(params?.["protocolVersion"]),
            capabilities: { tools: {} },
            serverInfo: { name: "skill-atlas-ui", version: "1.0.0" },
          },
        });
        return;
      }
      if (method === "ping") {
        reply({ result: {} });
        return;
      }
      if (method === "tools/list") {
        reply({ result: { tools: MCP_TOOLS } });
        return;
      }
      if (method === "tools/call") {
        const toolName = typeof params?.["name"] === "string" ? params["name"] : "";
        const rawArgs =
          typeof params?.["arguments"] === "object" && params["arguments"] !== null
            ? (params["arguments"] as Record<string, unknown>)
            : {};
        if (!currentCtx) {
          reply({ result: toolErr("No active chat turn.") });
          return;
        }
        executeBridgeTool(bridgeToolName(toolName) ?? toolName, rawArgs, currentCtx).then(
          (result) => reply({ result }),
          (error: unknown) => {
            reportError("ask-tool", error, { tool: toolName });
            reply({ result: toolErr("The tool failed. The server log says why.") });
          },
        );
        return;
      }
      reply({ error: { code: -32601, message: `Method not found: ${method}` } });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const addr = server.address();
      if (addr && typeof addr !== "string") boundPort = addr.port;
      resolve();
    });
  });
  if (boundPort === 0) {
    server.close();
    throw new Error("Could not bind loopback MCP bridge");
  }
  const url = `http://127.0.0.1:${boundPort}${secretPath}`;
  const configJson = JSON.stringify({
    mcpServers: {
      [MCP_SERVER_NAME]: { type: "http", url },
    },
  });

  return {
    url,
    headerUrl: `http://127.0.0.1:${boundPort}${headerPath}`,
    secret: token,
    configJson,
    setContext: (ctx) => {
      currentCtx = ctx;
    },
    close: () =>
      new Promise<void>((resolve) => {
        currentCtx = null;
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
