import path from "node:path";
import {
  hasFiles,
  type AgentBackendId,
  type AtlasEdge,
  type AtlasFile,
  type AtlasNode,
  type ChatUiState,
  type Finding,
  type SearchResponse,
} from "../../../shared/atlas.ts";
import { isInside, toPosix } from "../../shared/files.ts";
import type { Roots, ScannedFileText } from "../../shared/model.ts";

/** What the scan knows, handed in by the service. Provider configs are not part of it. */
export interface AskSources {
  generatedAt: string;
  /** Changes only when scanned content or dismissals change; falls back to `generatedAt`. */
  contentVersion?: string | number;
  nodes: AtlasNode[];
  edges: AtlasEdge[];
  findings: Finding[];
  files: ScannedFileText[];
  search: (query: string) => SearchResponse;
  agentsRoot: string;
  /** Where the scanner looks and where the app keeps its data; tests may leave it out. */
  roots?: Roots;
  /** The config in effect when the turn began; without it no config change can be proposed. */
  configEtag?: string;
}

const MAX_FILES_LISTED = 24;
const MAX_LINKS_LISTED = 40;
const MAX_FINDINGS_LISTED = 8;
const MAX_KEYWORDS = 6;
const MAX_HINTS = 14;
/** A title sits at the top of a file; a heading further down names a section. */
const HEADING_LINES = 30;
const HEADING_CHARS = 50;

const STOP_WORDS = new Set(
  (
    "the a an and or of to in on for with is are was were be been what which who whom how why " +
    "where when does do did can could should would will i my me we our you your it its this that " +
    "these those there their them they from by at as about into than then so if not no yes any all " +
    "some more most use used using uses tell show give find list get have has had any each one " +
    "anything something everything nothing information info detail details agents agent folder " +
    "folders file files skill skills"
  ).split(" "),
);

function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** Where a node lives, relative to `~/.agents` so Claude can open it there. */
function folderOf(node: AtlasNode, agentsRoot: string): string | null {
  if (!("path" in node)) return null;
  const abs = node.kind === "doc" ? path.dirname(node.path) : node.path;
  if (isInside(agentsRoot, abs)) return toPosix(path.relative(agentsRoot, abs));
  if (path.resolve(abs).toLowerCase() === path.resolve(agentsRoot).toLowerCase()) return ".";
  return "outside ~/.agents";
}

function describeNode(node: AtlasNode, agentsRoot: string): string[] {
  const folder = folderOf(node, agentsRoot);
  const where = folder ? `, folder ${folder}` : "";
  switch (node.kind) {
    case "skill": {
      const group = node.registry?.group
        ? `, group ${node.registry.group}${node.registry.subgroup ? ` / ${node.registry.subgroup}` : ""}`
        : "";
      const seen = Object.entries(node.visibility)
        .map(([provider, visibility]) => `${provider} ${visibility}`)
        .join(", ");
      const lines = [
        `${node.id} | skill "${node.name}"${group}${where}${node.userInvoked ? ", user-invoked only" : ""}`,
        `  description: ${oneLine(node.description, 400)}`,
      ];
      if (seen) lines.push(`  providers: ${seen}`);
      if (node.registry?.notes)
        lines.push(`  registry notes: ${oneLine(node.registry.notes, 200)}`);
      return lines;
    }
    case "doc":
      return [`${node.id} | ${node.role} file "${node.name}"${where}`];
    case "mcp": {
      const registry = node.registry
        ? `, registry: ${oneLine(`${node.registry.customization}; ${node.registry.source}`, 160)}`
        : ", not in the registry";
      const registered = node.registeredIn.length > 0 ? node.registeredIn.join(", ") : "nobody";
      return [
        `${node.id} | MCP server "${node.name}", ${node.transport ?? "unknown transport"}, registered in ${registered}${registry}`,
      ];
    }
    case "tool":
      return [`${node.id} | tool "${node.name}"${where}, ${node.isFolder ? "folder" : "file"}`];
    case "provider": {
      const wiring = node.wiring
        .map((row) => `${row.label}${row.ok ? "" : " (problem)"}`)
        .join("; ");
      return [
        `${node.id} | provider "${node.name}"${wiring ? `, wiring: ${oneLine(wiring, 300)}` : ""}`,
      ];
    }
  }
}

function fileKey(nodeId: string, filePath: string): string {
  return `${nodeId}\n${filePath}`;
}

interface SearchableFile {
  nodeId: string;
  path: string;
  lowerPath: string;
  stem: string;
}

interface IndexedFiles {
  len: number;
  byKey: Map<string, ScannedFileText>;
  searchable: SearchableFile[];
}

interface IndexedNodes {
  len: number;
  byId: Map<string, AtlasNode>;
  fileAbs: Map<string, string>;
}

interface ManifestCacheEntry {
  nodesLen: number;
  edges: readonly AtlasEdge[];
  edgesLen: number;
  files: readonly ScannedFileText[];
  filesLen: number;
  agentsRoot: string;
  findingsKey: string;
  manifest: string;
}

const FILE_INDEX_CACHE = new WeakMap<readonly ScannedFileText[], IndexedFiles>();
const NODE_INDEX_CACHE = new WeakMap<readonly AtlasNode[], IndexedNodes>();
const MANIFEST_CACHE = new WeakMap<readonly AtlasNode[], ManifestCacheEntry>();

function indexFiles(files: readonly ScannedFileText[]): IndexedFiles {
  const cached = FILE_INDEX_CACHE.get(files);
  if (cached && cached.len === files.length) return cached;
  const byKey = new Map<string, ScannedFileText>();
  const searchable: SearchableFile[] = [];
  for (const file of files) {
    byKey.set(fileKey(file.nodeId, file.path), file);
    if (file.kind === "data") continue;
    const lowerPath = file.path.toLowerCase();
    const base = path.posix.basename(lowerPath);
    const stem = base.slice(0, base.length - path.posix.extname(base).length);
    searchable.push({ nodeId: file.nodeId, path: file.path, lowerPath, stem });
  }
  const indexed: IndexedFiles = { len: files.length, byKey, searchable };
  FILE_INDEX_CACHE.set(files, indexed);
  return indexed;
}

function indexNodes(nodes: readonly AtlasNode[]): IndexedNodes {
  const cached = NODE_INDEX_CACHE.get(nodes);
  if (cached && cached.len === nodes.length) return cached;
  const byId = new Map<string, AtlasNode>();
  const fileAbs = new Map<string, string>();
  for (const node of nodes) {
    byId.set(node.id, node);
    if (!hasFiles(node)) continue;
    for (const file of node.files) {
      fileAbs.set(fileKey(node.id, file.path), file.abs);
    }
  }
  const indexed: IndexedNodes = { len: nodes.length, byId, fileAbs };
  NODE_INDEX_CACHE.set(nodes, indexed);
  return indexed;
}

function openFindingsKey(findings: readonly Finding[]): string {
  let key = "";
  for (const finding of findings) {
    if (finding.dismissed) continue;
    key += `${finding.id}\u0000${finding.severity}\u0000${finding.nodeId}\u0000${finding.title}\u0000${finding.file ?? ""}\u0000${finding.line ?? ""}\n`;
  }
  return key;
}

function lineAt(text: string, targetLine: number): string {
  if (targetLine < 1) return "";
  let start = 0;
  let current = 1;
  while (current < targetLine) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) return "";
    start = nl + 1;
    current += 1;
  }
  let end = text.indexOf("\n", start);
  if (end === -1) end = text.length;
  if (end > start && text.charCodeAt(end - 1) === 13) end -= 1;
  return text.slice(start, end);
}

/** The first heading near the top of a Markdown file, past its frontmatter and code blocks. */
function firstHeading(text: string): string | null {
  const lines = text.split(/\r?\n/, HEADING_LINES);
  let from = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((line, at) => at > 0 && line.trim() === "---");
    if (end !== -1) from = end + 1;
  }
  let fenced = false;
  for (const line of lines.slice(from)) {
    if (/^\s*(?:```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (match?.[1]) return oneLine(match[1].replace(/[`*]/g, ""), HEADING_CHARS);
  }
  return null;
}

/** `name (lines: heading)`, so Claude knows what a secondary file holds before opening it. */
function describeFile(file: AtlasFile, text: string | undefined): string {
  const isNote = /\.md$/i.test(file.path) && path.posix.basename(file.path) !== "SKILL.md";
  const heading = isNote && text !== undefined ? firstHeading(text) : null;
  if (file.lines === null) return file.path;
  return `${file.path} (${file.lines} lines${heading ? `: ${heading}` : ""})`;
}

/**
 * One compact block per node: what it is, its files, what it links to and its open findings.
 * A provider's links leave out the skills it loads: each skill's `providers:` line says so.
 */
function buildManifest(sources: AskSources): string {
  const findingsKey = openFindingsKey(sources.findings);
  const cached = MANIFEST_CACHE.get(sources.nodes);
  if (
    cached &&
    cached.nodesLen === sources.nodes.length &&
    cached.edges === sources.edges &&
    cached.edgesLen === sources.edges.length &&
    cached.files === sources.files &&
    cached.filesLen === sources.files.length &&
    cached.agentsRoot === sources.agentsRoot &&
    cached.findingsKey === findingsKey
  ) {
    return cached.manifest;
  }

  const nodeIndex = indexNodes(sources.nodes);
  const links = new Map<string, Set<string>>();
  for (const edge of sources.edges) {
    if (edge.source === edge.target) continue;
    if (
      nodeIndex.byId.get(edge.source)?.kind === "provider" &&
      nodeIndex.byId.get(edge.target)?.kind === "skill"
    ) {
      continue;
    }
    let set = links.get(edge.source);
    if (!set) links.set(edge.source, (set = new Set()));
    set.add(`${edge.target} (${edge.kind})`);
  }
  const findings = new Map<string, Finding[]>();
  for (const finding of sources.findings) {
    if (finding.dismissed) continue;
    const list = findings.get(finding.nodeId) ?? [];
    list.push(finding);
    findings.set(finding.nodeId, list);
  }
  const fileIndex = indexFiles(sources.files);

  const blocks: string[] = [];
  for (const node of sources.nodes) {
    const lines = describeNode(node, sources.agentsRoot);
    if (hasFiles(node) && node.files.length > 0) {
      const shown = node.files
        .slice(0, MAX_FILES_LISTED)
        .map((file) => describeFile(file, fileIndex.byKey.get(fileKey(node.id, file.path))?.text));
      const more = node.files.length - shown.length;
      lines.push(`  files: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`);
    }
    const out = [...(links.get(node.id) ?? [])];
    if (out.length > 0) {
      const more = out.length - MAX_LINKS_LISTED;
      lines.push(
        `  links to: ${out.slice(0, MAX_LINKS_LISTED).join(", ")}${more > 0 ? `, and ${more} more` : ""}`,
      );
    }
    for (const finding of (findings.get(node.id) ?? []).slice(0, MAX_FINDINGS_LISTED)) {
      const at = finding.file ? ` at ${finding.file}${finding.line ? `:${finding.line}` : ""}` : "";
      lines.push(`  ${finding.severity}: ${oneLine(finding.title, 160)}${at}`);
    }
    blocks.push(lines.join("\n"));
  }
  const manifest = blocks.join("\n");
  MANIFEST_CACHE.set(sources.nodes, {
    nodesLen: sources.nodes.length,
    edges: sources.edges,
    edgesLen: sources.edges.length,
    files: sources.files,
    filesLen: sources.files.length,
    agentsRoot: sources.agentsRoot,
    findingsKey,
    manifest,
  });
  return manifest;
}

export function keywords(query: string): string[] {
  const words = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_.-]+/u)
    .map((word) => word.replace(/^[.-]+|[.-]+$/g, ""))
    .filter((word) => word.length >= 3 && !STOP_WORDS.has(word));
  return [...new Set(words)].slice(0, MAX_KEYWORDS);
}

interface FileHits {
  nodeId: string;
  path: string;
  lines: Set<number>;
  score: number;
}

/** Files matching the question's words by content or filename, highest-scoring first. */
function rankHits(sources: AskSources, query: string, fileIndex: IndexedFiles): FileHits[] {
  const files = new Map<string, FileHits>();
  const entryFor = (nodeId: string, filePath: string): FileHits => {
    const key = fileKey(nodeId, filePath);
    let entry = files.get(key);
    if (!entry) {
      entry = { nodeId, path: filePath, lines: new Set(), score: 0 };
      files.set(key, entry);
    }
    return entry;
  };
  const add = (response: SearchResponse, weight: number) => {
    for (const hit of response.hits) {
      const entry = entryFor(hit.nodeId, hit.path);
      entry.lines.add(hit.line);
      entry.score += weight;
    }
  };
  add(sources.search(query), 3);
  for (const word of keywords(query)) {
    add(sources.search(word), 1);
    // Content search caps at 20 hits, so a file named like the word, such as PROFILE.md, is
    // scored here too and never crowded out.
    for (const file of fileIndex.searchable) {
      if (file.stem === word || file.lowerPath.includes(word)) {
        const entry = entryFor(file.nodeId, file.path);
        entry.lines.add(1);
        entry.score += file.stem === word ? 5 : 3;
      }
    }
  }
  return [...files.values()].sort((a, b) => b.score - a.score);
}

/** Places to start reading: files in `~/.agents` that match the question, with the matching line. */
function buildHints(sources: AskSources, query: string): string {
  const lines: string[] = [];
  const fileIndex = indexFiles(sources.files);
  const nodeIndex = indexNodes(sources.nodes);
  for (const hits of rankHits(sources, query, fileIndex)) {
    const key = fileKey(hits.nodeId, hits.path);
    const file = fileIndex.byKey.get(key);
    const abs = nodeIndex.fileAbs.get(key);
    // Claude may read only ~/.agents, so files elsewhere are no place to start.
    if (!file || !abs || !isInside(sources.agentsRoot, abs)) continue;
    for (const line of [...hits.lines].sort((a, b) => a - b).slice(0, 2)) {
      lines.push(`${hits.nodeId} / ${hits.path}:${line}: ${oneLine(lineAt(file.text, line), 160)}`);
    }
    if (lines.length >= MAX_HINTS) break;
  }
  return lines.join("\n");
}

function describeUiState(uiState: ChatUiState | null | undefined): string {
  if (!uiState) return "";
  const parts: string[] = [];
  if (uiState.selectedId) {
    const filePart = uiState.openFile
      ? `, file ${uiState.openFile.path}${uiState.openFile.line ? `:${uiState.openFile.line}` : uiState.openFile.section ? `#${uiState.openFile.section}` : ""}`
      : "";
    parts.push(`sidebar: ${uiState.selectedId} (${uiState.tab} tab${filePart})`);
  } else {
    parts.push(`sidebar: Audit Summary (filter: ${uiState.findingFilter})`);
  }
  if (uiState.lens) parts.push(`lens: ${uiState.lens}`);
  if (uiState.highlight === "problems") parts.push("map highlight: problems");
  if (uiState.highlightedNodeIds.length > 0) {
    parts.push(`chat highlight: ${uiState.highlightedNodeIds.join(", ")}`);
  }
  if (uiState.foldedGroups.length > 0) {
    parts.push(`folded groups: ${uiState.foldedGroups.join(", ")}`);
  }
  return parts.join(" | ");
}

const LINK_RULES = `- Link every skill, file, MCP server, tool or provider you mention inline using exact atlas links:
  [name](atlas:<node id>) for a node
  [file:line](atlas:<node id>#L<line>) or [section](atlas:<node id>#<heading-slug>) for a line or heading in its main file
  [file:line](atlas:<node id>/<file path>#L<line>) or [section](atlas:<node id>/<file path>#<heading-slug>) for another file in a skill
  Copy node IDs exactly as written in the atlas. Never link to paths outside the atlas.`;

const TOOL_RULES = `- Call UI tools when the user asks to open, show, go to, jump to, highlight, filter, switch lens, fold/unfold or fit something. For purely factual questions where the user did not ask to change the view, answer with clickable atlas links without moving their sidebar or map.
- inspect_setup describes how Skill Atlas is set up. propose_config suggests a config change; it writes nothing, the owner decides.`;

/** Kept short so it stays well under Windows' command-line limit when passed via `--system-prompt`. */
export const CHAT_SYSTEM_PROMPT = `You are Skill Atlas's read-only assistant for the owner's AI agent setup (skills, instruction files, MCP servers, tools, providers and audit findings).

How to answer:
- Be concise and direct (a few short sentences or a tight list). No filler or closing offers.
- Answer from the atlas manifest when it settles the question; use Read, Glob or Grep whenever file contents matter instead of guessing.
- Your working directory is ~/.agents. Read and search only inside it: never "..", "~", env vars or any other folder. Only read; never change files.
${LINK_RULES}
- You have read-only tools (mcp__atlas__*) to navigate and highlight inside Skill Atlas: open_node, open_file, highlight_nodes, clear_highlights, set_lens, set_problems_highlight, open_summary, set_group_folded, fit_map, get_ui_state.
${TOOL_RULES}`;

/** For CLIs whose own file tools Skill Atlas cannot confine: they read through the atlas server. */
const AGENT_SYSTEM_PROMPT = `You are Skill Atlas's read-only assistant for the owner's AI agent setup (skills, instruction files, MCP servers, tools, providers and audit findings).

How to answer:
- Be concise and direct (a few short sentences or a tight list). No filler or closing offers.
- Answer from the atlas manifest when it settles the question. When file contents matter, read them with the atlas server's tools: list_files, read_file and search_files. They serve every file the atlas scanned.
- Never use your own file, shell, web or edit tools, and never ask for permissions: reading anything else stops the chat. Only read; never change files.
${LINK_RULES}
- The atlas server also has read-only UI tools to navigate and highlight inside Skill Atlas: open_node, open_file, highlight_nodes, clear_highlights, set_lens, set_problems_highlight, open_summary, set_group_folded, fit_map, get_ui_state.
${TOOL_RULES}
- If the atlas tools are not available, answer from the manifest with atlas links.`;

export function chatSystemPrompt(backend: AgentBackendId): string {
  return backend === "claude" ? CHAT_SYSTEM_PROMPT : AGENT_SYSTEM_PROMPT;
}

export interface TurnPromptOptions {
  sources: AskSources;
  message: string;
  includeManifest: boolean;
  manifestUpdated?: boolean;
  uiState?: ChatUiState | null;
  priorHistory?: readonly { role: "user" | "assistant"; text: string }[];
}

/** Builds one turn's user message for the persistent CLI process. */
export function buildTurnPrompt({
  sources,
  message,
  includeManifest,
  manifestUpdated = false,
  uiState,
  priorHistory,
}: TurnPromptOptions): string {
  const parts: string[] = [];
  if (includeManifest) {
    const label = manifestUpdated
      ? "ATLAS UPDATED (latest scan after disk changes)"
      : "ATLAS (one block per node: ID | what it is, then its files, links and open findings)";
    parts.push(`${label}\n${buildManifest(sources)}`);
  }
  if (priorHistory && priorHistory.length > 0) {
    const transcript = priorHistory
      .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.text}`)
      .join("\n\n");
    parts.push(`PREVIOUS CONVERSATION\n${transcript}`);
  }
  const view = describeUiState(uiState);
  if (view) parts.push(`CURRENT VIEW\n${view}`);
  const hints = buildHints(sources, message);
  if (hints) parts.push(`PLACES TO START (files matching this message)\n${hints}`);
  parts.push(`USER\n${message}`);
  return parts.join("\n\n");
}
