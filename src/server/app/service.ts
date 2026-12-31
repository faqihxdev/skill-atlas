import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  agentBackendIdSchema,
  hasFiles,
  type AgentBackendId,
  type Atlas,
  type AtlasEdge,
  type AtlasFile,
  type AtlasNode,
  type ChatBackends,
  type ChatModels,
  type ChatRequest,
  type ChatResult,
  type ConfigError,
  type FileContent,
  type Finding,
  type SearchResponse,
  type SkillRoot,
  type Workspace,
} from "../../shared/atlas.ts";
import { configJsonSchema, RESERVED_WORKSPACE_IDS, type AtlasConfig } from "../../shared/config.ts";
import { PROVIDER_NAMES } from "../../shared/providers.ts";
import { RULE_IDS, RULES } from "../../shared/rules.ts";
import { runBrief, unwrapShim } from "../features/ask/adapters/spawn.ts";
import { BACKENDS } from "../features/ask/adapters/types.ts";
import {
  askConfigFromEnv,
  ChatManager,
  type AskConfig,
  type ChatCallbacks,
} from "../features/ask/ask.ts";
import { applyChanges } from "../features/ask/setup.ts";
import { audit, type RawFinding } from "../features/audit/checks.ts";
import { configChecks, PROJECT_MARKERS } from "../features/config/checks.ts";
import {
  ConfigStore,
  type ResetResult,
  type WriteRefusal,
  type WriteResult,
} from "../features/config/store.ts";
import { DismissalStore } from "../features/dismissals/store.ts";
import { ScanCache } from "../features/scan/cache.ts";
import {
  pickServers,
  readClaudeJson,
  readConfig,
  serverDigest,
} from "../features/scan/providers.ts";
import { scan } from "../features/scan/scan.ts";
import { scanWorkspace, type WatchSpec as ScanWatchSpec } from "../features/scan/workspace.ts";
import { SearchIndex } from "../features/search/search.ts";
import { CATALOG } from "../shared/catalog.ts";
import {
  exists,
  expandTilde,
  folderOverlap,
  leadsTooBroad,
  MAX_TEXT_BYTES,
  samePath,
  tildePath,
} from "../shared/files.ts";
import { reportError, reportUnlessMissing } from "../shared/log.ts";
import type { Roots, ScannedFileText, ScanPlan, ScanResult } from "../shared/model.ts";
import { buildPlan } from "../shared/plan.ts";
import { watchSpecsFor, type WatchSpec } from "./watch.ts";

const RESCAN_DELAY_MS = 250;
/** Cap debounce deferral so a continuous stream of watcher events cannot starve rescans. */
const MAX_RESCAN_WAIT_MS = 1500;
/** Workspace layers kept in memory besides those with an open event stream, which are watched. */
const MAX_LAYERS = 3;
const UTF8 = new TextEncoder();
const GLOBAL = "global";
const NO_ETAG: WriteRefusal = {
  ok: false,
  status: 428,
  error: "Send the config's etag in If-Match",
};

/** The file names a settings page may save for each CLI; it may name no other executable. */
function cliNames(backend: AgentBackendId): string[] {
  const binary = BACKENDS[backend].binary;
  return backend === "claude"
    ? [binary, `${binary}.exe`]
    : [binary, `${binary}.exe`, `${binary}.cmd`];
}

function sameFiles(a: readonly ScannedFileText[], b: readonly ScannedFileText[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.nodeId !== y.nodeId ||
      x.nodeName !== y.nodeName ||
      x.nodeKind !== y.nodeKind ||
      x.path !== y.path ||
      x.kind !== y.kind ||
      x.text !== y.text
    ) {
      return false;
    }
  }
  return true;
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function slug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return /^[a-z0-9]/.test(base) ? base : `p-${base}`.slice(0, 36);
}

export interface ServiceOptions {
  ask?: AskConfig;
  rescanDelayMs?: number;
  maxRescanWaitMs?: number;
  /** Where config.json is; `<dataDir>/config.json` unless the server was told otherwise. */
  configFile?: { file: string; managed: boolean };
  /** Projects named on the command line, for this run only. */
  projects?: readonly string[];
  /** Where the chat CLIs are looked for; the server's own environment unless a test says. */
  env?: NodeJS.ProcessEnv;
}

interface LayerState {
  workspace: Workspace;
  result: ScanResult;
  findings: RawFinding[];
  resolved: Finding[];
  edges: AtlasEdge[];
  json: Uint8Array<ArrayBuffer> | null;
  watch: ScanWatchSpec[];
  /** The global content version it was built on. */
  builtOn: number;
  dirty: boolean;
  cache: ScanCache;
  /** Made when this workspace is first searched. */
  search: SearchIndex | null;
}

interface ProbeSuggestion {
  path: string;
  kind: "skills-folder" | "project";
  skills: number;
  reason: string;
}

export type ProbeResult =
  | { ok: false; status: 400 | 404; error: string }
  | {
      ok: true;
      path: string;
      skills: number;
      docs: number;
      mcp: number;
      markers: string[];
      kind: "skills-folder" | "project" | "folder";
      suggestion?: ProbeSuggestion;
    };

export class AtlasService {
  private result: ScanResult | null = null;
  private plan: ScanPlan | null = null;
  private atlasEdges: AtlasEdge[] = [];
  private findings: RawFinding[] = [];
  private resolvedFindings: Finding[] = [];
  private searchIndex = new SearchIndex([]);
  private generatedAt = new Date(0).toISOString();
  private contentVersion = 0;
  private atlasBodyJson: string | null = null;
  private cachedAtlasJson: Uint8Array<ArrayBuffer> | null = null;
  private readonly scanCache = new ScanCache();
  private readonly listeners = new Map<() => void, string>();
  private readonly refreshListeners = new Set<() => void>();
  private running: Promise<void> | null = null;
  private queued = false;
  private timer: NodeJS.Timeout | null = null;
  private pendingSince: number | null = null;
  private readonly roots: Roots;
  private readonly store: DismissalStore;
  private readonly config: ConfigStore;
  private readonly chatManager: ChatManager;
  private readonly rescanDelayMs: number;
  private readonly maxRescanWaitMs: number;
  private readonly projects: readonly string[];
  private workspaceList: Workspace[] = [];
  private readonly layers = new Map<string, LayerState>();
  private readonly building = new Map<
    string,
    { number: number; epoch: number; layer: Promise<LayerState> }
  >();
  private builds = 0;
  /** Counts the events that may have changed a project's files, so a build that began before one is not trusted. */
  private layerEpoch = 0;
  private claudeDigest: string | null = null;
  /** Where chat runs; found on each scan so a chat claims its slot without waiting. */
  private chatRoot: string;

  constructor(roots: Roots, options: ServiceOptions = {}) {
    this.roots = roots;
    this.store = new DismissalStore(roots.dataDir);
    const configFile = options.configFile ?? {
      file: path.join(roots.dataDir, "config.json"),
      managed: false,
    };
    this.config = new ConfigStore(configFile.file, configFile.managed);
    this.chatManager = new ChatManager(
      options.ask ??
        askConfigFromEnv({ ...(options.env ?? process.env) }, () => this.config.current.chat),
    );
    this.rescanDelayMs = options.rescanDelayMs ?? RESCAN_DELAY_MS;
    this.maxRescanWaitMs = options.maxRescanWaitMs ?? MAX_RESCAN_WAIT_MS;
    this.projects = options.projects ?? [];
    this.chatRoot = roots.agentsRoot;
  }

  async start(): Promise<void> {
    await this.store.load();
    await this.config.load();
    if (this.config.snapshot().status !== "missing") await this.writeSchema();
    await this.refresh();
    await this.guardDataDir();
  }

  /** Editors read this beside config.json to check and complete it. */
  private async writeSchema(): Promise<void> {
    if (this.config.managed) return;
    const file = path.join(path.dirname(this.config.file), "config.schema.json");
    const text = `${JSON.stringify(configJsonSchema(), null, 2)}\n`;
    const current = await fs.readFile(file, "utf8").catch(() => null);
    if (current === text) return;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text, "utf8");
  }

  /** The app writes only to its data folder, so that folder must not be one it audits. */
  private async guardDataDir(): Promise<void> {
    const plan = this.plan;
    if (!plan) return;
    const watched = [
      ...(plan.hub ? [plan.hub.dir] : []),
      ...plan.skillRoots.filter((root) => root.origin === "config").map((root) => root.path),
      ...plan.notesDirs.map((dir) => dir.path),
      ...plan.toolsDirs.map((dir) => dir.path),
    ];
    const dataDir = this.roots.dataDir;
    for (const dir of watched) {
      const overlap = await folderOverlap(dir, dataDir);
      if (overlap !== "same" && overlap !== "contains") continue;
      throw new Error(
        `The data folder ${dataDir} is inside ${dir}, which Skill Atlas audits. Set SKILL_ATLAS_DATA to a folder outside it.`,
      );
    }
  }

  get scannedAt(): string {
    return this.generatedAt;
  }

  get version(): number {
    return this.contentVersion;
  }

  /** Folders the watcher should follow beyond the ones the plan names. */
  linkedFolders(): string[] {
    return this.result?.linkedFolders ?? [];
  }

  /** Every folder to watch: the plan's, config.json's, and each workspace someone has open. */
  watchSpecs(): WatchSpec[] {
    if (!this.plan) return [];
    const specs = watchSpecsFor(this.plan, this.config.file);
    for (const layer of this.layers.values()) {
      if (!this.isWatched(layer.workspace.id)) continue;
      for (const spec of layer.watch)
        specs.push({ ...spec, kind: { workspace: layer.workspace.id } });
    }
    return specs;
  }

  private resolveFindings(raw: readonly RawFinding[]): Finding[] {
    return raw.map((finding) => ({
      ...finding,
      dismissed: this.store.isDismissed(finding.id),
    }));
  }

  private skillRoots(plan: ScanPlan | null): SkillRoot[] {
    return (plan?.skillRoots ?? []).map(({ id, path: rootPath, label, origin }) => ({
      id,
      path: rootPath,
      label,
      origin,
    }));
  }

  private configError(): ConfigError | null {
    const snapshot = this.config.snapshot();
    if (snapshot.status !== "invalid" && snapshot.status !== "unsupported") return null;
    return {
      file: tildePath(snapshot.file, this.roots.home),
      issues: snapshot.issues,
      usingDefaults: snapshot.usingDefaults,
      status: snapshot.status,
    };
  }

  displayPath(target: string): string {
    return tildePath(target, this.roots.home);
  }

  private serializeBody(
    nodes: readonly AtlasNode[],
    edges: readonly AtlasEdge[],
    findings: readonly Finding[],
    scope: Atlas["scope"],
  ): string {
    return JSON.stringify({
      damagedCopy: this.store.damagedCopy,
      home: this.roots.home,
      agentsRoot: this.plan?.roots.agentsRoot ?? this.roots.agentsRoot,
      nodes,
      edges,
      findings,
      skillRoots: this.skillRoots(this.plan),
      scope,
      workspaces: this.workspaceList,
      defaultWorkspace: this.defaultWorkspace(),
      configError: this.configError(),
    });
  }

  private serializeAtlasBody(
    nodes: readonly AtlasNode[],
    edges: readonly AtlasEdge[],
    findings: readonly Finding[],
  ): string {
    return this.serializeBody(nodes, edges, findings, { id: GLOBAL, name: "Global", path: null });
  }

  private async listWorkspaces(config: AtlasConfig): Promise<Workspace[]> {
    const list: Workspace[] = [];
    const taken = new Set<string>(RESERVED_WORKSPACE_IDS);
    for (const entry of config.workspaces ?? []) {
      const abs = expandTilde(entry.path, this.roots.home);
      taken.add(entry.id);
      list.push({
        id: entry.id,
        name: entry.name ?? path.basename(abs),
        path: abs,
        source: "config",
        exists: await exists(abs),
      });
    }
    for (const raw of this.projects) {
      const abs = expandTilde(raw, this.roots.home);
      if (list.some((workspace) => samePath(workspace.path, abs))) continue;
      const base = slug(path.basename(abs)) || "project";
      let id = base;
      for (let n = 2; taken.has(id) || /^root-\d+$/.test(id); n += 1) id = `${base}-${n}`;
      taken.add(id);
      list.push({
        id,
        name: path.basename(abs),
        path: abs,
        source: "cli",
        exists: await exists(abs),
      });
    }
    return list;
  }

  refresh(): Promise<void> {
    if (this.running) {
      this.queued = true;
      return this.running;
    }
    this.running = (async () => {
      let changed = false;
      try {
        do {
          this.queued = false;
          const config = this.config.current;
          const plan = await buildPlan(this.roots, { config, configError: this.configError() });
          const result = await scan(plan, { cache: this.scanCache });
          const findings = audit(result);
          // Intra-node file-ref edges feed audit() only; neither the map nor Ask uses them.
          const atlasEdges = result.edges.filter((edge) => edge.kind !== "file-ref");
          const resolvedFindings = this.resolveFindings(findings);
          this.plan = plan;
          this.chatRoot = await this.findChatRoot();
          this.setWorkspaces(await this.listWorkspaces(config));
          this.layerEpoch += 1;
          for (const layer of this.layers.values()) layer.dirty = true;
          const bodyJson = this.serializeAtlasBody(result.nodes, atlasEdges, resolvedFindings);
          const prev = this.result;
          const filesChanged = prev === null || !sameFiles(prev.files, result.files);
          const linksChanged =
            prev === null || !sameStrings(prev.linkedFolders, result.linkedFolders);
          const isChanged =
            prev === null || bodyJson !== this.atlasBodyJson || filesChanged || linksChanged;

          this.generatedAt = new Date().toISOString();
          this.cachedAtlasJson = null;

          if (isChanged) {
            changed = true;
            this.result = result;
            this.findings = findings;
            this.resolvedFindings = resolvedFindings;
            this.atlasEdges = atlasEdges;
            this.atlasBodyJson = bodyJson;
            if (filesChanged) this.searchIndex = new SearchIndex(result.files);
            this.contentVersion += 1;
          }
        } while (this.queued);
      } finally {
        this.running = null;
      }
      for (const listener of this.refreshListeners) listener();
      if (changed) this.notify(null);
    })();
    return this.running;
  }

  scheduleRefresh(): void {
    const now = Date.now();
    this.pendingSince ??= now;
    const remaining = this.maxRescanWaitMs - (now - this.pendingSince);
    if (remaining <= 0 && this.timer) return;
    if (this.timer) clearTimeout(this.timer);
    const delay = Math.min(this.rescanDelayMs, Math.max(0, remaining));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pendingSince = null;
      void this.refresh().catch((error: unknown) => {
        reportError("rescan", error);
      });
    }, delay);
  }

  /** `~/.claude.json` churns with every session; rescan only when its servers changed. */
  async probeClaudeJson(): Promise<boolean> {
    const plan = this.plan;
    if (!plan?.enabled.has("claude")) return false;
    const digest = serverDigest(await readClaudeJson(plan.roots.claudeJson));
    const before = this.claudeDigest;
    this.claudeDigest = digest;
    if (before === null || before === digest) return false;
    this.scheduleRefresh();
    return true;
  }

  /** config.json changed on disk; an edit this server made itself is ignored. */
  async reloadConfig(): Promise<void> {
    if (!(await this.config.load())) return;
    this.atlasBodyJson = null;
    await this.refresh();
  }

  /** Fires on every completed scan (even when content is unchanged) so watchers can reattach. */
  onRefresh(listener: () => void): () => void {
    this.refreshListeners.add(listener);
    return () => this.refreshListeners.delete(listener);
  }

  /** Listens for changes to one scope; a workspace stream also hears global changes. */
  subscribe(listener: () => void, workspace: string = GLOBAL): () => void {
    const first = !this.isWatched(workspace);
    this.listeners.set(listener, workspace);
    if (workspace !== GLOBAL) {
      for (const refresh of this.refreshListeners) refresh();
      if (first) this.distrust(workspace);
    }
    return () => {
      if (!this.listeners.delete(listener) || workspace === GLOBAL) return;
      if (!this.isWatched(workspace)) {
        this.distrust(workspace);
        this.dropIdleLayers();
      }
      for (const refresh of this.refreshListeners) refresh();
    };
  }

  /** Someone has this scope open, so its folders are watched and it is told of each change. */
  private isWatched(workspace: string): boolean {
    return [...this.listeners.values()].includes(workspace);
  }

  /** The project's files may have changed since its layer, or one being built, read them. */
  private distrust(workspace: string): void {
    this.layerEpoch += 1;
    const layer = this.layers.get(workspace);
    if (!layer) return;
    layer.dirty = true;
    layer.json = null;
  }

  private dropIdleLayers(): void {
    const idle = [...this.layers.keys()].filter((id) => !this.isWatched(id));
    for (const id of idle.slice(0, -MAX_LAYERS)) this.layers.delete(id);
  }

  private notify(workspace: string | null): void {
    for (const [listener, scope] of this.listeners) {
      if (workspace === null || scope === workspace) listener();
    }
  }

  atlas(): Atlas {
    return {
      generatedAt: this.generatedAt,
      damagedCopy: this.store.damagedCopy,
      home: this.roots.home,
      agentsRoot: this.plan?.roots.agentsRoot ?? this.roots.agentsRoot,
      nodes: this.result?.nodes ?? [],
      edges: this.atlasEdges,
      findings: this.resolvedFindings,
      skillRoots: this.skillRoots(this.plan),
      scope: { id: GLOBAL, name: "Global", path: null },
      workspaces: this.workspaceList,
      defaultWorkspace: this.defaultWorkspace(),
      configError: this.configError(),
    };
  }

  /** Serialized UTF-8 JSON bytes for `GET /api/atlas`, invalidated on scan or dismissal changes. */
  atlasJson(): Uint8Array<ArrayBuffer> {
    if (!this.cachedAtlasJson) {
      this.atlasBodyJson ??= this.serializeAtlasBody(
        this.result?.nodes ?? [],
        this.atlasEdges,
        this.resolvedFindings,
      );
      const full = `{"generatedAt":"${this.generatedAt}",${this.atlasBodyJson.slice(1)}`;
      this.cachedAtlasJson = UTF8.encode(full);
    }
    return this.cachedAtlasJson;
  }

  /** The workspace a browser opens on until someone picks another there. */
  private defaultWorkspace(): string {
    const preferred = this.config.current.preferences?.defaultWorkspace ?? GLOBAL;
    return this.workspaceList.some((workspace) => workspace.id === preferred && workspace.exists)
      ? preferred
      : GLOBAL;
  }

  workspaces(): { active: string; workspaces: Workspace[] } {
    return { active: this.defaultWorkspace(), workspaces: this.workspaceList };
  }

  hasWorkspace(id: string): boolean {
    return id === GLOBAL || this.workspaceList.some((workspace) => workspace.id === id);
  }

  private isListed({ id, path: root }: Workspace): boolean {
    return this.workspaceList.some((item) => item.id === id && samePath(item.path, root));
  }

  /** A workspace that is gone takes its layer with it, so none of its files can be read again. */
  private setWorkspaces(list: Workspace[]): void {
    this.workspaceList = list;
    for (const [id, layer] of this.layers) {
      if (this.isListed(layer.workspace)) layer.json = null;
      else this.layers.delete(id);
    }
  }

  /** A workspace's atlas: the global one plus the project's layer, scanned when first asked for. */
  async workspaceAtlasJson(id: string): Promise<Uint8Array<ArrayBuffer> | null> {
    if (id === GLOBAL) return this.atlasJson();
    const layer = await this.layer(id);
    if (!layer) return null;
    if (!layer.json) {
      const body = this.serializeBody(layer.result.nodes, layer.edges, layer.resolved, {
        id: layer.workspace.id,
        name: layer.workspace.name,
        path: layer.workspace.path,
      });
      layer.json = UTF8.encode(`{"generatedAt":"${this.generatedAt}",${body.slice(1)}`);
    }
    return layer.json;
  }

  /**
   * Nothing reports an edit to a project nobody has open, so its layer is read again each time: only
   * a build that began after `since`, when this was asked for, will do. Unchanged files come from
   * its scan cache.
   */
  private async layer(id: string, since = this.builds): Promise<LayerState | null> {
    const workspace = this.workspaceList.find((candidate) => candidate.id === id);
    if (!workspace || !this.result) return null;
    const current = this.layers.get(id);
    if (
      current &&
      this.isWatched(id) &&
      !current.dirty &&
      current.builtOn === this.contentVersion
    ) {
      this.layers.delete(id);
      this.layers.set(id, current);
      return current;
    }
    const pending = this.building.get(id);
    if (pending) {
      const layer = await pending.layer;
      const fresh =
        pending.epoch === this.layerEpoch && (this.isWatched(id) || pending.number > since);
      return fresh ? layer : this.layer(id, since);
    }
    this.builds += 1;
    const building = {
      number: this.builds,
      epoch: this.layerEpoch,
      layer: this.buildLayer(workspace, current?.cache ?? new ScanCache()).finally(() =>
        this.building.delete(id),
      ),
    };
    this.building.set(id, building);
    const layer = await building.layer;
    return this.isListed(workspace) ? layer : null;
  }

  private async buildLayer(workspace: Workspace, cache: ScanCache): Promise<LayerState> {
    const global = this.result;
    if (!global) throw new Error("No scan to build a workspace on");
    const builtOn = this.contentVersion;
    const epoch = this.layerEpoch;
    cache.beginScan();
    let built;
    try {
      built = await scanWorkspace(global, workspace, cache);
    } finally {
      cache.endScan();
    }
    const findings = audit(built.result);
    const state: LayerState = {
      workspace,
      result: built.result,
      findings,
      resolved: this.resolveFindings(findings),
      edges: built.result.edges.filter((edge) => edge.kind !== "file-ref"),
      json: null,
      watch: built.watch,
      builtOn,
      dirty: epoch !== this.layerEpoch,
      cache,
      search: null,
    };
    this.layers.delete(workspace.id);
    if (!this.isListed(workspace)) return state;
    this.layers.set(workspace.id, state);
    this.dropIdleLayers();
    if (this.isWatched(workspace.id)) for (const refresh of this.refreshListeners) refresh();
    return state;
  }

  /** Something in an open workspace changed: rebuild its layer and tell its streams. */
  markWorkspaceChanged(id: string): void {
    this.distrust(id);
    if (this.layers.has(id)) this.notify(id);
  }

  /**
   * Files are looked up in the scan, never built from request input, so no path can escape it.
   * Explicit `global` reads only global nodes; a named workspace reads its layer; when omitted, a
   * project node's `@<id>/` prefix names its own workspace layer.
   */
  private async file(
    nodeId: string,
    filePath: string,
    workspace?: string,
  ): Promise<AtlasFile | undefined> {
    const withId = (nodes: readonly AtlasNode[]) => nodes.find((node) => node.id === nodeId);
    let node: AtlasNode | undefined;
    if (workspace === GLOBAL) {
      node = withId(this.result?.nodes ?? []);
    } else if (workspace !== undefined) {
      node = withId((await this.layer(workspace))?.result.nodes ?? []);
    } else {
      node = withId(this.result?.nodes ?? []);
      const scope = node ? undefined : /^(?:skill|doc):@([^/]+)\//.exec(nodeId)?.[1];
      if (scope !== undefined) {
        node = withId((await this.layer(scope))?.result.nodes ?? []);
      }
    }
    if (!node || !hasFiles(node)) return undefined;
    return node.files.find((file) => file.path === filePath);
  }

  async fileContent(
    nodeId: string,
    filePath: string,
    workspace?: string,
  ): Promise<FileContent | null> {
    const file = await this.file(nodeId, filePath, workspace);
    if (!file || file.lines === null) return null;
    try {
      const handle = await fs.open(file.abs, "r");
      try {
        // The file may have grown since the scan, so its size then would cut it short.
        const { size } = await handle.stat();
        const buffer = Buffer.alloc(Math.min(size, MAX_TEXT_BYTES));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return {
          text: buffer.subarray(0, bytesRead).toString("utf8"),
          truncated: size > MAX_TEXT_BYTES,
        };
      } finally {
        await handle.close();
      }
    } catch (error) {
      reportUnlessMissing("read-file", error, { file: file.abs });
      return null;
    }
  }

  search(query: string): SearchResponse {
    return this.searchIndex.search(query);
  }

  /** The global files plus the project's own; null for a workspace that is not listed. */
  async searchWorkspace(id: string, query: string): Promise<SearchResponse | null> {
    if (id === GLOBAL) return this.search(query);
    const layer = await this.layer(id);
    if (!layer) return null;
    layer.search ??= new SearchIndex(layer.result.files);
    return layer.search.search(query);
  }

  canChat(sessionId?: string): boolean {
    return this.chatManager.canChat(sessionId);
  }

  /**
   * Chat runs in the hub; with no hub, in the first mapped folder that exists. With nothing mapped
   * it gets an empty folder of its own, never the home folder: an agent may read where it runs.
   */
  private async findChatRoot(): Promise<string> {
    const plan = this.plan;
    const mapped = plan
      ? [
          ...(plan.hub ? [plan.hub.dir] : []),
          ...[...plan.skillRoots, ...plan.notesDirs, ...plan.toolsDirs].map((root) => root.path),
        ]
      : [];
    for (const root of mapped) if (await exists(root)) return root;
    const empty = path.join(this.roots.dataDir, "chat-empty");
    await fs
      .mkdir(empty, { recursive: true, mode: 0o700 })
      .catch((error: unknown) => reportError("chat-root", error, { folder: empty }));
    return empty;
  }

  chat(request: ChatRequest, callbacks: ChatCallbacks): Promise<ChatResult> {
    const atlas = this.atlas();
    const index = this.searchIndex;
    const agentsRoot = this.chatRoot;
    return this.chatManager.send(
      request,
      {
        generatedAt: atlas.generatedAt,
        contentVersion: this.contentVersion,
        nodes: atlas.nodes,
        edges: atlas.edges,
        findings: atlas.findings,
        files: this.result?.files ?? [],
        search: (query) => index.search(query),
        agentsRoot,
        roots: this.plan?.roots ?? this.roots,
        configEtag: this.config.snapshot().etag,
      },
      callbacks,
    );
  }

  chatBackends(refresh: boolean): Promise<ChatBackends> {
    return this.chatManager.backends(refresh);
  }

  chatModels(backend: AgentBackendId): Promise<ChatModels> {
    return this.chatManager.models(backend, this.roots.dataDir);
  }

  closeChatSession(sessionId: string): Promise<boolean> {
    return this.chatManager.closeSession(sessionId);
  }

  close(): Promise<void> {
    return this.chatManager.closeAll();
  }

  async setDismissed(findingId: string, dismissed: boolean): Promise<boolean> {
    const known =
      this.findings.some((finding) => finding.id === findingId) ||
      [...this.layers.values()].some((layer) =>
        layer.findings.some((finding) => finding.id === findingId),
      );
    if (!known) return false;
    await this.store.setDismissed(findingId, dismissed);
    const current = this.store.isDismissed(findingId);
    const published =
      this.resolvedFindings.find((finding) => finding.id === findingId)?.dismissed ??
      [...this.layers.values()]
        .flatMap((layer) => layer.resolved)
        .find((finding) => finding.id === findingId)?.dismissed ??
      false;
    if (published !== current) {
      this.resolvedFindings = this.resolveFindings(this.findings);
      this.atlasBodyJson = this.serializeAtlasBody(
        this.result?.nodes ?? [],
        this.atlasEdges,
        this.resolvedFindings,
      );
      this.cachedAtlasJson = null;
      for (const layer of this.layers.values()) {
        layer.resolved = this.resolveFindings(layer.findings);
        layer.json = null;
      }
      this.contentVersion += 1;
      for (const layer of this.layers.values()) layer.builtOn = this.contentVersion;
      this.notify(null);
    }
    return true;
  }

  // Settings

  /** What `GET /api/config` returns: the file, its state and the plan it resolves to. */
  configView(): { etag: string } & Record<string, unknown> {
    const snapshot = this.config.snapshot();
    const plan = this.plan;
    const home = this.roots.home;
    const unknownRules = (snapshot.config.audit?.disabledRules ?? []).filter(
      (id) => !RULE_IDS.has(id),
    );
    return {
      config: snapshot.config,
      status: snapshot.status,
      usingDefaults: snapshot.usingDefaults,
      etag: snapshot.etag,
      managed: snapshot.managed,
      file: tildePath(snapshot.file, home),
      issues: snapshot.issues,
      warnings: unknownRules.map((id) => `audit.disabledRules: no rule is called "${id}"`),
      canRevert: this.config.canRevert,
      rules: RULES,
      effective: plan
        ? {
            hub: plan.hub
              ? {
                  path: tildePath(plan.hub.dir, home),
                  agentsMd: plan.hub.agentsMd !== null,
                  registry: plan.hub.registry !== null,
                  syncList: plan.hub.syncList !== null,
                  skills: plan.hub.skillsDirExists,
                }
              : null,
            skillRoots: plan.skillRoots.map((root) => ({
              id: root.id,
              path: root.label,
              origin: root.origin,
            })),
            providers: plan.providers.map((provider) => ({
              id: provider.id,
              name: PROVIDER_NAMES[provider.id],
              detected: provider.detected,
              enabled: provider.enabled,
              core: provider.core,
              home: tildePath(provider.home, home),
              homeSource: provider.homeSource,
            })),
            workspaces: this.workspaceList.map((workspace) => ({
              ...workspace,
              path: tildePath(workspace.path, home),
            })),
          }
        : null,
    };
  }

  private refuse(field: string, error: string): WriteResult {
    return { ok: false, status: 400, error, field };
  }

  private checks() {
    return configChecks({
      home: this.roots.home,
      dataDir: this.roots.dataDir,
      runWorkspaceIds: this.workspaceList
        .filter((workspace) => workspace.source === "cli")
        .map((workspace) => workspace.id),
    });
  }

  private async afterWrite(
    result: WriteResult,
    previous: AtlasConfig,
  ): Promise<WriteResult & { rescan?: boolean }> {
    if (!result.ok || !result.changed)
      return { ...result, ...(result.ok ? { rescan: false } : {}) };
    await this.writeSchema().catch((error: unknown) => reportError("write-schema", error));
    const { preferences: _a, chat: _b, ...nextRest } = result.config;
    const { preferences: _c, chat: _d, ...prevRest } = previous;
    const rescan = JSON.stringify(nextRest) !== JSON.stringify(prevRest);
    if (rescan) await this.refresh();
    else {
      this.setWorkspaces(await this.listWorkspaces(result.config));
      this.atlasBodyJson = null;
      this.cachedAtlasJson = null;
      this.notify(null);
    }
    return { ...result, rescan };
  }

  async patchConfig(
    body: unknown,
    ifMatch: string | null,
  ): Promise<WriteResult & { rescan?: boolean }> {
    const previous = this.config.current;
    const result = await this.config.patch(body, ifMatch, this.checks());
    return this.afterWrite(result, previous);
  }

  /**
   * Applies a change Chat proposed, once: the proposal is used up even if the page asks twice. It
   * passes the same etag and folder checks as any settings change and can be undone the same way.
   * A proposal replaces whole lists, so one made for an older config is refused and used up.
   */
  async applyConfigProposal(
    proposalId: string,
    ifMatch: string | null,
  ): Promise<(WriteResult & { rescan?: boolean }) | { ok: false; status: 404; error: string }> {
    if (ifMatch === null) return NO_ETAG;
    const proposal = this.chatManager.takeProposal(proposalId);
    if (!proposal) {
      return { ok: false, status: 404, error: "That proposal was applied already or has expired" };
    }
    const previous = this.config.current;
    let result: WriteResult;
    try {
      result = await this.config.update(
        (current) => applyChanges(current, proposal.changes),
        // Both etags must name the file as it is, so two that differ can match nothing.
        ifMatch === proposal.baseEtag ? ifMatch : "",
        this.checks(),
      );
    } catch (error) {
      this.chatManager.restoreProposal(proposalId, proposal);
      throw error;
    }
    if (!result.ok) {
      if (result.status === 412 && this.config.snapshot().etag !== proposal.baseEtag) {
        return { ok: false, status: 412, error: "Config changed since this was proposed" };
      }
      this.chatManager.restoreProposal(proposalId, proposal);
    }
    return this.afterWrite(result, previous);
  }

  async revertConfig(ifMatch: string | null): Promise<WriteResult & { rescan?: boolean }> {
    const previous = this.config.current;
    return this.afterWrite(await this.config.revert(ifMatch), previous);
  }

  async resetConfig(ifMatch: string | null): Promise<ResetResult> {
    const result = await this.config.reset(ifMatch);
    if (result.ok) await this.refresh();
    return result;
  }

  /**
   * The one way a page can name an executable: the file must be that CLI by name, and answer
   * `--version`, before it is saved. A `.cmd` shim is unwrapped and never run through a shell.
   */
  async setCliPath(
    rawBackend: unknown,
    raw: unknown,
    ifMatch: string | null,
  ): Promise<WriteResult> {
    if (ifMatch === null) return NO_ETAG;
    if (ifMatch !== this.config.snapshot().etag) {
      return { ok: false, status: 412, error: "config.json changed. Reload and try again." };
    }
    const backend = agentBackendIdSchema.safeParse(rawBackend ?? "claude");
    if (!backend.success) return this.refuse("backend", "Unknown backend");
    if (typeof raw !== "string" && raw !== null) {
      return this.refuse("path", "Send a path, or null to forget it");
    }
    let saved: string | null = null;
    if (typeof raw === "string") {
      const abs = expandTilde(raw.trim(), os.homedir());
      if (!path.isAbsolute(abs)) return this.refuse("path", "Use an absolute path");
      const names = cliNames(backend.data);
      if (!names.includes(path.basename(abs).toLowerCase())) {
        return this.refuse("path", `The file must be named ${names.join(", ")}`);
      }
      const stat = await fs.stat(abs).catch(() => null);
      if (!stat?.isFile()) return this.refuse("path", "No such file");
      const unwrapped = await unwrapShim(abs);
      if (unwrapped.kind !== "ok") return this.refuse("path", "It could not be started");
      const version = await runBrief(unwrapped.command, ["--version"], {
        timeoutMs: 10_000,
        maxBytes: 16 * 1024,
      });
      if (version === null) return this.refuse("path", "It did not run with --version");
      if (!/\d+\.\d+/.test(version)) return this.refuse("path", "It did not report a version");
      saved = abs;
    }
    const previous = this.config.current;
    const result = await this.config.patch(
      { chat: { cliPaths: { [backend.data]: saved } } },
      ifMatch,
      async () => null,
      { allowFileOnly: true },
    );
    return this.afterWrite(result, previous);
  }

  /** Read-only look at a folder someone is about to add, so the settings page can say what is there. */
  async probePath(raw: unknown): Promise<ProbeResult> {
    if (typeof raw !== "string" || raw.trim() === "" || raw.length > 1024) {
      return { ok: false, status: 400, error: "Send a folder path" };
    }
    const abs = expandTilde(raw.trim(), this.roots.home);
    if (!path.isAbsolute(abs)) return { ok: false, status: 400, error: "Use an absolute path" };
    if (await leadsTooBroad(abs, this.roots.home)) {
      return { ok: false, status: 400, error: "That is a whole drive or your home folder" };
    }
    const stat = await fs.stat(abs).catch(() => null);
    if (!stat?.isDirectory()) return { ok: false, status: 404, error: "No such folder" };
    const hasSkill = async (dir: string) => {
      const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
      const found = await Promise.all(
        entries
          .filter(
            (entry) =>
              !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()),
          )
          .map(async (entry) => {
            const skillDir = path.join(dir, entry.name);
            if (!(await exists(path.join(skillDir, "SKILL.md")))) return false;
            if (
              entry.name === "skill-atlas-setup" &&
              (await exists(path.join(skillDir, ".skill-atlas-install.json")))
            ) {
              return false;
            }
            return true;
          }),
      );
      return found.filter(Boolean).length;
    };
    const ownSkills = await hasSkill(abs);
    const projectDirs = [...new Set(CATALOG.flatMap((spec) => spec.projectSkillDirs))];
    const projectSkills = (
      await Promise.all(projectDirs.map((rel) => hasSkill(path.join(abs, ...rel.split("/")))))
    ).reduce((sum, count) => sum + count, 0);
    const rules = [...new Set(CATALOG.flatMap((spec) => spec.projectRules))];
    const docs = (
      await Promise.all(rules.map((rel) => exists(path.join(abs, ...rel.split("/")))))
    ).filter(Boolean).length;
    let mcp = 0;
    for (const spec of CATALOG) {
      for (const source of spec.projectMcp) {
        const config = await readConfig(
          path.join(abs, ...source.file.split("/")),
          source.format,
          "probe",
          (value) => pickServers(value, source.pick),
        );
        if (config.state === "ok") mcp += config.value.length;
      }
    }
    const markers = (
      await Promise.all(
        PROJECT_MARKERS.map(async (name) => ((await exists(path.join(abs, name))) ? name : null)),
      )
    ).filter((name): name is string => name !== null);
    const safeSuggestion = async (candidate: string): Promise<boolean> => {
      if (await leadsTooBroad(candidate, this.roots.home)) return false;
      const overlap = await folderOverlap(candidate, this.roots.dataDir);
      return overlap === null;
    };
    let suggestion: ProbeSuggestion | undefined;
    if (ownSkills === 0 && markers.length === 0) {
      // Single skill folder picked instead of its parent skills directory.
      if (await exists(path.join(abs, "SKILL.md"))) {
        const parent = path.dirname(abs);
        if (parent !== abs && (await safeSuggestion(parent))) {
          const parentSkills = await hasSkill(parent);
          if (parentSkills > 0) {
            suggestion = {
              path: tildePath(parent, this.roots.home),
              kind: "skills-folder",
              skills: parentSkills,
              reason: "This is one skill; add its parent folder instead",
            };
          }
        }
      }
      // Common nested skills directory one level down (for example ~/dotfiles/skills).
      if (!suggestion) {
        for (const rel of [
          "skills",
          ".agents/skills",
          ".claude/skills",
          ".codex/skills",
          ".cursor/skills",
        ]) {
          const child = path.join(abs, ...rel.split("/"));
          if (!(await safeSuggestion(child))) continue;
          const nested = await hasSkill(child);
          if (nested > 0) {
            suggestion = {
              path: tildePath(child, this.roots.home),
              kind: "skills-folder",
              skills: nested,
              reason: `Found ${nested} ${nested === 1 ? "skill" : "skills"} in ${rel}`,
            };
            break;
          }
        }
      }
    }
    return {
      ok: true,
      path: tildePath(abs, this.roots.home),
      skills: ownSkills + projectSkills,
      docs,
      mcp,
      markers,
      kind: ownSkills > 0 ? "skills-folder" : markers.length > 0 ? "project" : "folder",
      ...(suggestion ? { suggestion } : {}),
    };
  }

  /** What the server sees, for a bug report: paths and states only, never a config value or env. */
  doctor(): Record<string, unknown> {
    const plan = this.plan;
    const home = this.roots.home;
    const snapshot = this.config.snapshot();
    const shown = (abs: string) => tildePath(abs, home);
    const nodes = this.result?.nodes ?? [];
    return {
      app: "skill-atlas",
      scannedAt: this.generatedAt,
      os: { platform: process.platform, release: os.release(), arch: process.arch },
      node: process.version,
      dataDir: shown(this.roots.dataDir),
      config: {
        file: shown(snapshot.file),
        status: snapshot.status,
        managed: snapshot.managed,
        issues: snapshot.issues,
      },
      hub: plan?.hub
        ? {
            path: shown(plan.hub.dir),
            agentsMd: plan.hub.agentsMd !== null,
            registry: plan.hub.registry !== null,
            syncList: plan.hub.syncList !== null,
            skillsFolder: plan.hub.skillsDirExists,
          }
        : null,
      providers: (plan?.providers ?? []).map((provider) => ({
        id: provider.id,
        detected: provider.detected,
        enabled: provider.enabled,
        core: provider.core,
        home: shown(provider.home),
        homeFrom: provider.homeSource,
        skillFolders: (plan?.providerSkillDirs[provider.id] ?? []).map(shown),
      })),
      skillRoots: (plan?.skillRoots ?? []).map((root) => ({
        id: root.id,
        path: root.label,
        origin: root.origin,
        exists: existsSync(root.path),
      })),
      workspaces: this.workspaceList.map((workspace) => ({
        id: workspace.id,
        path: shown(workspace.path),
        source: workspace.source,
        exists: workspace.exists,
        loaded: this.layers.has(workspace.id),
      })),
      scan: {
        nodes: nodes.length,
        skills: nodes.filter((node) => node.kind === "skill").length,
        findings: this.findings.length,
        unreadableConfigs: (this.result?.facts.unreadableConfigs ?? []).map(
          (config) => config.file,
        ),
      },
      watched: this.watchSpecs().map((spec) => ({
        path: shown(spec.path),
        recursive: spec.recursive,
      })),
    };
  }
}
