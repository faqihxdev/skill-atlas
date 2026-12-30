import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AGENT_BACKEND_IDS,
  agentBackendIdSchema,
  CHAT_MODEL_NAME,
  type AgentBackendId,
  type ChatAction,
  type ChatBackendInfo,
  type ChatBackends,
  type ChatDelta,
  type ChatModels,
  type ChatRequest,
  type ChatResult,
  type ChatStatus,
  type ProviderId,
} from "../../../shared/atlas.ts";
import type { AtlasConfig } from "../../../shared/config.ts";
import { exists, expandTilde, tildePath } from "../../shared/files.ts";
import { log, reportError, reportUnlessMissing } from "../../shared/log.ts";
import { claudeSpawner, claudeStarter, type ClaudeSpawner } from "./adapters/claude.ts";
import { createBackends, firstSupported, type BackendDetector } from "./adapters/registry.ts";
import {
  AgentAuthError,
  AgentMissingError,
  AgentProtocolError,
  BACKENDS,
  type AgentEvent,
  type AgentExit,
  type AgentProcess,
  type AgentStarter,
} from "./adapters/types.ts";
import { buildTurnPrompt, chatSystemPrompt, type AskSources } from "./context.ts";
import { LinkChecker } from "./links.ts";
import { startMcpBridge, type McpBridge } from "./mcpBridge.ts";
import { ToolPolicy } from "./policy.ts";
import { ProposalRegistry, setupTools, type Proposal } from "./setup.ts";

/** A failure the owner can act on; `message` is safe to show in the browser. */
export class AskError extends Error {}

export interface AskConfig {
  /** Starts Claude Code; tests and `pnpm prove` pass a stand-in. */
  spawner: ClaudeSpawner;
  /** Claude's model when the request names none. */
  model: string;
  timeoutMs: number;
  idleTtlMs?: number;
  /** How long a CLI may take to start and finish its handshake. */
  startTimeoutMs?: number;
  /** The other CLIs. Chat offers only Claude without them. */
  agents?: Partial<Record<Exclude<AgentBackendId, "claude">, AgentStarter>>;
  /** The backend a new chat uses when the request names none. */
  backend?: AgentBackendId;
  detector?: BackendDetector;
  /** Read for system folders when a config proposal is checked. */
  env?: NodeJS.ProcessEnv;
  /** Read at each turn and backend list, so a config.json change needs no restart. */
  live?: () => LiveChatSettings;
}

/** The chat settings in effect now: config.json's, under any environment override. */
export interface LiveChatSettings {
  backend?: AgentBackendId;
  /** A model and the backend it is for. */
  model?: { backend: AgentBackendId; name: string };
  /** Absolute paths. */
  cliPaths?: Partial<Record<AgentBackendId, string>>;
}

type ChatConfig = AtlasConfig["chat"];

const MAX_SESSIONS = 4;
const MAX_ACTIVE_TURNS = 2;
const MAX_HISTORY_ENTRIES = 12;
const DEFAULT_IDLE_TTL_MS = 15 * 60_000;
const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_CLAUDE_MODEL = "claude-sonnet-5-6";

/** Which provider's MCP registrations belong to each CLI, so they can be switched off in Chat. */
const MCP_OWNER: Record<AgentBackendId, ProviderId | null> = {
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
  antigravity: "antigravity",
  gemini: null,
};

const ENV_NAME: Record<AgentBackendId, string> = {
  claude: "SKILL_ATLAS_CLAUDE",
  codex: "SKILL_ATLAS_CODEX",
  opencode: "SKILL_ATLAS_OPENCODE",
  antigravity: "SKILL_ATLAS_ANTIGRAVITY",
  gemini: "SKILL_ATLAS_GEMINI",
};

/**
 * The real CLIs. `chat` returns config.json's chat settings each time it is called; environment
 * variables win over them, so tests and the dev server stay hermetic.
 */
export function askConfigFromEnv(
  env: NodeJS.ProcessEnv,
  chat: () => ChatConfig = () => undefined,
): AskConfig {
  const requested = env["SKILL_ATLAS_ASK_MODEL"];
  const envModel = requested && CHAT_MODEL_NAME.test(requested) ? requested : null;
  const model = envModel ?? DEFAULT_CLAUDE_MODEL;
  const envBackend = agentBackendIdSchema.safeParse(env["SKILL_ATLAS_CHAT_BACKEND"]);
  const cliPaths = (): Partial<Record<AgentBackendId, string>> => {
    const paths: Partial<Record<AgentBackendId, string>> = {};
    for (const id of AGENT_BACKEND_IDS) {
      const raw = chat()?.cliPaths?.[id];
      if (raw) paths[id] = expandTilde(raw, os.homedir());
    }
    return paths;
  };
  const { agents, detector } = createBackends(env, model, cliPaths);
  return {
    spawner: claudeSpawner(env, () => cliPaths().claude),
    model,
    timeoutMs: 90_000,
    idleTtlMs: DEFAULT_IDLE_TTL_MS,
    agents,
    detector,
    env,
    live: () => {
      const settings = chat();
      const backend = envBackend.success ? envBackend.data : settings?.backend;
      const modelFor = settings?.backend ?? "claude";
      const pinned = envModel !== null && modelFor === "claude";
      return {
        ...(backend ? { backend } : {}),
        ...(settings?.model && !pinned
          ? { model: { backend: modelFor, name: settings.model } }
          : {}),
        cliPaths: cliPaths(),
      };
    },
  };
}

/**
 * Stderr and error results can quote a config line or a request, so values after key-like
 * words, the password in a URL, and long mixed letters and digits are cut before logging.
 */
export function redact(text: string): string {
  return text
    .replace(/\b(bearer|basic)\s+[^\s"',;]+/gi, "$1 [hidden]")
    .replace(
      /(^|[\s"'([{,;/_-])(token|secret|password|passwd|pwd|api[_-]?key|key|auth|authorization|cookie|session)(["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;]+)/gi,
      "$1$2$3[hidden]",
    )
    .replace(/(\/\/)[^\s/@]+@/g, "$1[hidden]@")
    .replace(/(?=[\w+/=.-]*\d)(?=[\w+/=.-]*[A-Za-z])[\w+/=.-]{12,}/g, "[hidden]")
    .slice(-600);
}

export interface ChatCallbacks {
  signal: AbortSignal;
  onSession: (sessionId: string) => void;
  onStatus: (status: ChatStatus) => void;
  onDelta: (delta: ChatDelta) => void;
  onAction: (action: ChatAction) => void;
}

type StopReason = "cancelled" | "timeout" | "outside";

interface ActiveTurn {
  started: number;
  message: string;
  sources: AskSources;
  callbacks: ChatCallbacks;
  policy: ToolPolicy;
  /** The folders named when a tool reaches outside them. */
  placeLabel: string;
  steps: string[];
  actions: ChatAction[];
  streamedText: string;
  stop: StopReason | null;
  refused: string | null;
  settled: boolean;
  timer: NodeJS.Timeout;
  resolve: (result: ChatResult) => void;
  reject: (error: Error) => void;
}

interface ChatSession {
  id: string;
  backend: AgentBackendId;
  /** Null means the CLI's own default (Claude: the configured model). */
  model: string | null;
  process: AgentProcess | null;
  processToken: symbol | null;
  /** The model and CLI path the process started with. */
  spawnedWith: string | null;
  bridge: McpBridge | null;
  /** An interrupted turn still winding down; the next turn waits for it. */
  settling: Promise<void> | null;
  /** The empty folder a non-Claude CLI runs in, deleted with the session. */
  workDir: string | null;
  atlasVersion: string | number | null;
  history: { role: "user" | "assistant"; text: string }[];
  busy: boolean;
  cancelTurn: (() => void) | null;
  turnDone: Promise<void> | null;
  activeTurn: ActiveTurn | null;
  lastUsedAt: number;
}

interface Workspace {
  cwd: string;
  readRoots: string[];
  workDir: string | null;
  home: string;
}

/** Folders the chat may read: the one it runs in, which holds the skills when it is the hub. */
async function readRootsOf(sources: AskSources): Promise<string[]> {
  return (await exists(sources.agentsRoot)) ? [sources.agentsRoot] : [];
}

/** Manages persistent multi-turn chat sessions, each on one CLI, with loopback MCP tools. */
export class ChatManager {
  private readonly config: AskConfig;
  private readonly sessions = new Map<string, ChatSession>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly proposals = new ProposalRegistry();
  private readonly starters: Partial<Record<AgentBackendId, AgentStarter>>;
  private lastBackends: ChatBackendInfo[] | null = null;
  private activeTurns = 0;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(config: AskConfig) {
    this.config = config;
    this.starters = { ...config.agents, claude: claudeStarter(config.spawner, config.model) };
  }

  canChat(sessionId?: string): boolean {
    if (sessionId && this.sessions.get(sessionId)?.busy) return true;
    return this.activeTurns < MAX_ACTIVE_TURNS;
  }

  private async detected(refresh = false): Promise<ChatBackendInfo[] | null> {
    if (!this.config.detector) return null;
    const list = await this.config.detector.list(refresh);
    this.lastBackends = list;
    return list;
  }

  private live(): LiveChatSettings {
    return this.config.live?.() ?? {};
  }

  /** The model a new process on `backend` gets when the chat names none; null is the CLI's own. */
  private defaultModel(backend: AgentBackendId): string | null {
    const configured = this.live().model;
    if (configured?.backend === backend) return configured.name;
    return backend === "claude" ? this.config.model : null;
  }

  /** What a running process was started with; a change in config.json means a fresh one. */
  private fingerprint(session: ChatSession): string {
    const model = session.model ?? this.defaultModel(session.backend);
    return JSON.stringify([model, this.live().cliPaths?.[session.backend] ?? null]);
  }

  /** Takes a proposal out for applying; a second request for the same one finds nothing. */
  takeProposal(id: string): Proposal | null {
    return this.proposals.take(id);
  }

  restoreProposal(id: string, proposal: Proposal): void {
    this.proposals.restore(id, proposal);
  }

  /** The configured backend, else the first installed one in Skill Atlas's order. */
  private async defaultBackend(): Promise<AgentBackendId> {
    const configured = this.live().backend ?? this.config.backend;
    if (configured) return configured;
    const list = await this.detected().catch((error: unknown) => {
      reportError("ask-detect", error);
      return null;
    });
    if (!list) return "claude";
    return firstSupported(list, (id) => this.starters[id] !== undefined) ?? "claude";
  }

  async backends(refresh: boolean): Promise<ChatBackends> {
    const list = (await this.detected(refresh)) ?? [];
    const backend = await this.defaultBackend();
    return {
      backends: list.map((item) =>
        this.starters[item.id]
          ? item
          : {
              ...item,
              supported: false,
              reason: item.reason ?? "This build of Skill Atlas cannot run it.",
            },
      ),
      active: { backend, model: this.defaultModel(backend) },
    };
  }

  async models(id: AgentBackendId, dataDir: string): Promise<ChatModels> {
    const configured = this.live().model;
    if (!this.config.detector) {
      const fallback = this.defaultModel(id);
      return fallback !== null
        ? { models: [], default: fallback }
        : { models: [], default: null, reason: `${BACKENDS[id].label} is not available.` };
    }
    const listed = await this.config.detector.models(id, dataDir);
    return configured?.backend === id ? { ...listed, default: configured.name } : listed;
  }

  private ensureSweep(): void {
    if (this.sweepTimer) return;
    const ttl = this.config.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    const interval = Math.max(1000, Math.min(60_000, Math.floor(ttl / 2)));
    this.sweepTimer = setInterval(() => {
      const now = Date.now();
      let anyWarm = false;
      for (const session of this.sessions.values()) {
        if (!session.busy && !session.activeTurn && now - session.lastUsedAt >= ttl) {
          if (session.process || session.bridge) void this.releaseIdleResources(session);
        } else if (session.process || session.bridge || session.busy) {
          anyWarm = true;
        }
      }
      if (!anyWarm && this.sweepTimer) {
        clearInterval(this.sweepTimer);
        this.sweepTimer = null;
      }
    }, interval);
    this.sweepTimer.unref();
  }

  private killProcess(session: ChatSession): AgentProcess | null {
    const proc = session.process;
    session.process = null;
    session.processToken = null;
    session.atlasVersion = null;
    session.bridge?.setContext(null);
    proc?.close();
    return proc;
  }

  private async releaseIdleResources(session: ChatSession): Promise<void> {
    const proc = this.killProcess(session);
    const bridge = session.bridge;
    session.bridge = null;
    if (bridge) await bridge.close();
    if (proc) await this.waitExit(proc);
  }

  private async waitExit(proc: AgentProcess): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      proc.exited.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1500);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  async closeSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);
    const prior = this.closing.get(sessionId);
    const cleanup = (async () => {
      session.cancelTurn?.();
      const pendingTurn = session.turnDone;
      const turn = session.activeTurn;
      if (turn && !turn.settled) {
        turn.settled = true;
        clearTimeout(turn.timer);
        session.activeTurn = null;
        turn.reject(new AskError("The chat session was closed."));
      }
      const proc = this.killProcess(session);
      const bridge = session.bridge;
      session.bridge = null;
      if (bridge) await bridge.close();
      if (proc) await this.waitExit(proc);
      if (pendingTurn) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          pendingTurn,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1500);
            timer.unref();
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      if (prior) await prior;
      if (session.workDir) {
        await fs
          .rm(session.workDir, { recursive: true, force: true, maxRetries: 3 })
          .catch((error: unknown) => reportUnlessMissing("ask-workdir", error));
      }
    })();
    this.closing.set(sessionId, cleanup);
    try {
      await cleanup;
    } finally {
      if (this.closing.get(sessionId) === cleanup) this.closing.delete(sessionId);
    }
    return true;
  }

  async closeAll(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.closeSession(id)));
  }

  private evictOldestIdle(): void {
    if (this.sessions.size < MAX_SESSIONS) return;
    let oldest: ChatSession | null = null;
    for (const session of this.sessions.values()) {
      if (session.busy || session.activeTurn) continue;
      if (!oldest || session.lastUsedAt < oldest.lastUsedAt) oldest = session;
    }
    if (oldest) void this.closeSession(oldest.id);
  }

  private getOrCreateSession(request: ChatRequest, backend: AgentBackendId): ChatSession {
    if (request.sessionId) {
      const existing = this.sessions.get(request.sessionId);
      if (existing) {
        existing.lastUsedAt = Date.now();
        return existing;
      }
    }
    this.evictOldestIdle();
    const id = request.sessionId ?? crypto.randomBytes(12).toString("hex");
    const session: ChatSession = {
      id,
      backend,
      model: request.model ?? null,
      process: null,
      processToken: null,
      spawnedWith: null,
      bridge: null,
      settling: null,
      workDir: null,
      atlasVersion: null,
      history: [],
      busy: false,
      cancelTurn: null,
      turnDone: null,
      activeTurn: null,
      lastUsedAt: Date.now(),
    };
    this.sessions.set(id, session);
    this.ensureSweep();
    return session;
  }

  private async workspace(session: ChatSession, sources: AskSources): Promise<Workspace> {
    const home = sources.roots?.home ?? path.dirname(sources.agentsRoot);
    const readRoots = await readRootsOf(sources);
    if (session.backend === "claude" && readRoots[0] !== undefined) {
      return { cwd: readRoots[0], readRoots, workDir: null, home };
    }
    // Wait for any prior close of this session ID so its async rm cannot delete the recreated dir.
    const prior = this.closing.get(session.id);
    if (prior) await prior;
    const dataDir = sources.roots?.dataDir ?? path.join(os.tmpdir(), "skill-atlas");
    const workDir = path.join(dataDir, "chat", session.id);
    await fs.mkdir(workDir, { recursive: true });
    session.workDir = workDir;
    return { cwd: workDir, readRoots, workDir, home };
  }

  private onAgentEvent(session: ChatSession, event: AgentEvent): void {
    const turn = session.activeTurn;
    if (!turn || turn.settled) return;
    switch (event.type) {
      case "text": {
        if (event.delta === "") return;
        turn.streamedText += event.delta;
        turn.callbacks.onDelta({ text: event.delta });
        return;
      }
      case "tool": {
        // Bridge tools report their own steps, whatever the CLI calls them.
        if (event.tool.family === "bridge") return;
        const text = turn.policy.check(event.tool);
        if (text === null) {
          turn.refused ??= event.tool.name;
          this.abortTurn(session, turn, "outside");
          return;
        }
        if (event.tool.silent) return;
        turn.steps.push(text);
        turn.callbacks.onStatus({ text, steps: turn.steps.length });
        return;
      }
      case "done": {
        this.finishTurn(session, turn, event.text);
        return;
      }
      case "failed": {
        this.failTurn(session, turn, event);
        return;
      }
    }
  }

  private settle(session: ChatSession, turn: ActiveTurn): void {
    turn.settled = true;
    clearTimeout(turn.timer);
    session.activeTurn = null;
    session.bridge?.setContext(null);
  }

  private modelOf(session: ChatSession): string {
    return (
      session.process?.model ?? session.model ?? this.defaultModel(session.backend) ?? "default"
    );
  }

  private failTurn(
    session: ChatSession,
    turn: ActiveTurn,
    event: Extract<AgentEvent, { type: "failed" }>,
  ): void {
    if (turn.settled) return;
    this.settle(session, turn);
    session.lastUsedAt = Date.now();
    const meta = BACKENDS[session.backend];
    reportError(`ask-${session.backend}`, `${meta.short} ended without an answer`, {
      model: this.modelOf(session),
      code: 0,
      subtype: event.subtype ?? "none",
      result: redact(event.detail),
      stderr: "",
    });
    this.killProcess(session);
    turn.reject(
      new AskError(
        event.kind === "auth"
          ? `${meta.label} needs you to sign in. Run ${meta.login} in a terminal, then try again.`
          : `${meta.short} stopped before answering. The server log says why.`,
      ),
    );
  }

  private finishTurn(session: ChatSession, turn: ActiveTurn, finalText: string | null): void {
    if (turn.settled) return;
    this.settle(session, turn);
    session.lastUsedAt = Date.now();

    const rawText = finalText !== null && finalText.trim() !== "" ? finalText : turn.streamedText;
    const links = new LinkChecker(turn.sources.nodes, turn.sources.files);
    const checkedAnswer = links.answer(rawText.trim());
    const seconds = Math.round((performance.now() - turn.started) / 100) / 10;

    session.history.push(
      { role: "user", text: turn.message },
      { role: "assistant", text: checkedAnswer },
    );
    if (session.history.length > MAX_HISTORY_ENTRIES) {
      session.history.splice(0, session.history.length - MAX_HISTORY_ENTRIES);
    }

    const model = this.modelOf(session);
    log("chat", {
      backend: session.backend,
      model,
      seconds,
      steps: turn.steps.length,
      actions: turn.actions.length,
    });
    turn.resolve({
      sessionId: session.id,
      model,
      answer: checkedAnswer,
      actions: turn.actions,
      steps: turn.steps,
      seconds,
      backend: session.backend,
    });
  }

  /** Stops a turn. A cancel interrupts a CLI that can; anything else ends the process. */
  private abortTurn(session: ChatSession, turn: ActiveTurn, reason: StopReason): void {
    if (turn.settled) return;
    turn.stop ??= reason;
    this.settle(session, turn);
    const proc = session.process;
    if (reason === "cancelled" && proc?.interrupt) {
      const settling: Promise<void> = proc
        .interrupt()
        .then(
          (stopped) => stopped,
          () => false,
        )
        .then((stopped) => {
          if (!stopped && session.process === proc) this.killProcess(session);
          if (session.settling === settling) session.settling = null;
        });
      session.settling = settling;
    } else {
      this.killProcess(session);
    }
    const meta = BACKENDS[session.backend];

    if (reason === "outside") {
      reportError("ask-outside", `${meta.short} tried to reach outside the mapped folders`, {
        backend: session.backend,
        model: this.modelOf(session),
        tool: turn.refused ?? "",
      });
      void this.closeSession(session.id);
      turn.reject(
        new AskError(
          `${meta.short} tried to reach outside ${turn.placeLabel}, so the chat was stopped.`,
        ),
      );
      return;
    }
    if (reason === "cancelled") {
      turn.reject(new AskError("The message was cancelled."));
      return;
    }
    turn.reject(
      new AskError(
        `${meta.short} took longer than ${this.config.timeoutMs / 1000} s. Try again, or ask a narrower question.`,
      ),
    );
  }

  private handleUnexpectedExit(session: ChatSession, exit: AgentExit): void {
    const turn = session.activeTurn;
    session.process = null;
    session.atlasVersion = null;
    session.bridge?.setContext(null);
    if (!turn || turn.settled) return;
    this.settle(session, turn);
    reportError(
      `ask-${session.backend}`,
      `${BACKENDS[session.backend].short} ended without an answer`,
      {
        model: this.modelOf(session),
        code: exit.code ?? -1,
        subtype: "exit",
        result: "",
        stderr: redact(exit.stderr),
      },
    );
    turn.reject(
      new AskError(
        `${BACKENDS[session.backend].short} stopped before answering. The server log says why.`,
      ),
    );
  }

  private startError(session: ChatSession, error: unknown): AskError {
    if (error instanceof AskError) return error;
    const meta = BACKENDS[session.backend];
    if (error instanceof AgentMissingError) {
      return new AskError(
        `${meta.label} was not found on this PC. Install it, or set ${ENV_NAME[session.backend]} to its path.`,
      );
    }
    if (error instanceof AgentAuthError) {
      reportError("ask-start", redact(error.message), { backend: session.backend });
      return new AskError(
        `${meta.label} needs you to sign in. Run ${meta.login} in a terminal, then try again.`,
      );
    }
    if (error instanceof AgentProtocolError) {
      reportError("ask-protocol", redact(error.message), { backend: session.backend });
      return new AskError(
        `This version of ${meta.label} speaks a protocol Skill Atlas does not know yet (tested with ${meta.testedVersion ?? "none so far"}). The server log says why.`,
      );
    }
    reportError("ask-start", error instanceof Error ? redact(error.message) : error, {
      backend: session.backend,
      model: this.modelOf(session),
    });
    return new AskError(`${meta.short} could not start. The server log says why.`);
  }

  /** Spawns and handshakes, giving up after the start budget. */
  private async startAgent(
    starter: AgentStarter,
    options: Parameters<AgentStarter>[0],
    label: string,
  ): Promise<AgentProcess> {
    const budget = this.config.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const starting = starter(options);
    try {
      return await Promise.race([
        starting,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            starting.then((proc) => proc.close()).catch(() => undefined);
            reject(new AskError(`${label} took longer than ${budget / 1000} s to start.`));
          }, budget);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async send(
    request: ChatRequest,
    sources: AskSources,
    callbacks: ChatCallbacks,
  ): Promise<ChatResult> {
    if (callbacks.signal.aborted) throw new AskError("The message was cancelled.");
    // A turn that names no agent or model gets the default in effect now, which can change mid-chat.
    const backend = request.backend ?? (await this.defaultBackend());
    const session = this.getOrCreateSession(request, backend);

    // If a client stopped or superseded an earlier turn on this session, cancel it and wait for
    // its cleanup before starting the next turn so abort-then-send never races a stale busy lock.
    while (session.busy && session.turnDone) {
      session.cancelTurn?.();
      await session.turnDone;
      if (callbacks.signal.aborted) throw new AskError("The message was cancelled.");
      if (this.sessions.get(session.id) !== session) {
        throw new AskError("The chat session was closed.");
      }
    }
    // An interrupted turn may still be flushing output; it must end before the next one starts.
    while (session.settling) await session.settling;
    if (callbacks.signal.aborted) throw new AskError("The message was cancelled.");
    if (this.sessions.get(session.id) !== session) {
      throw new AskError("The chat session was closed.");
    }

    // A different backend or model mid-chat: end this process; the next one is seeded below.
    const model = request.model ?? null;
    if (backend !== session.backend || model !== session.model) {
      this.killProcess(session);
      session.backend = backend;
      session.model = model;
    }
    // A default model or CLI path changed in config.json since the process started.
    if (session.process && session.spawnedWith !== this.fingerprint(session)) {
      this.killProcess(session);
    }

    this.ensureSweep();

    let finishTurn!: () => void;
    const turnDone = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    let turnCancelled = false;
    const cancelThisTurn = () => {
      turnCancelled = true;
      if (session.activeTurn) this.abortTurn(session, session.activeTurn, "cancelled");
    };
    const isStopped = () =>
      turnCancelled || callbacks.signal.aborted || this.sessions.get(session.id) !== session;
    const stoppedError = () =>
      new AskError(
        this.sessions.get(session.id) !== session
          ? "The chat session was closed."
          : "The message was cancelled.",
      );

    callbacks.signal.addEventListener("abort", cancelThisTurn, { once: true });
    session.busy = true;
    session.turnDone = turnDone;
    session.cancelTurn = cancelThisTurn;
    session.lastUsedAt = Date.now();
    this.activeTurns += 1;
    const meta = BACKENDS[session.backend];

    try {
      callbacks.onSession(session.id);
      callbacks.onStatus({ text: "Reading the atlas", steps: 0 });

      const starter = this.starters[session.backend];
      if (!starter) throw new AskError(`${meta.label} is not available in this build.`);

      if (!session.bridge) {
        const bridge = await startMcpBridge();
        if (isStopped()) {
          await bridge.close();
          throw stoppedError();
        }
        session.bridge = bridge;
      }
      if (isStopped()) throw stoppedError();

      const place = await this.workspace(session, sources);
      if (isStopped()) throw stoppedError();

      let spawnedFresh = false;
      if (!session.process) {
        spawnedFresh = true;
        if (session.backend !== "claude") {
          callbacks.onStatus({ text: `Starting ${meta.label}`, steps: 0 });
        }
        const spawnToken = Symbol(session.backend);
        session.processToken = spawnToken;
        session.spawnedWith = this.fingerprint(session);
        const bridge = session.bridge;
        const owner = MCP_OWNER[session.backend];
        const proc = await this.startAgent(
          starter,
          {
            init: {
              cwd: place.cwd,
              readRoots: place.readRoots,
              model: session.model ?? this.defaultModel(session.backend),
              systemPrompt: chatSystemPrompt(session.backend),
              bridge: {
                pathUrl: bridge.url,
                headerUrl: bridge.headerUrl,
                secret: bridge.secret,
                claudeConfigJson: bridge.configJson,
              },
              userMcpServerNames: owner
                ? sources.nodes.flatMap((node) =>
                    node.kind === "mcp" && node.registeredIn.includes(owner) ? [node.name] : [],
                  )
                : [],
            },
            onEvent: (event) => {
              if (session.processToken === spawnToken) this.onAgentEvent(session, event);
            },
          },
          meta.label,
        );
        if (isStopped() || session.processToken !== spawnToken) {
          proc.close();
          await this.waitExit(proc);
          throw stoppedError();
        }
        session.process = proc;
        void proc.exited
          .then((exit) => {
            if (session.processToken === spawnToken && session.process === proc) {
              this.handleUnexpectedExit(session, exit);
            }
          })
          .catch((error: unknown) => {
            if (session.processToken !== spawnToken || session.process !== proc) return;
            session.process = null;
            session.processToken = null;
            const turn = session.activeTurn;
            if (!turn || turn.settled) return;
            this.settle(session, turn);
            reportError("ask-start", error, { backend: session.backend });
            turn.reject(new AskError(`${meta.short} could not start. The server log says why.`));
          });
      }

      const version = sources.contentVersion ?? sources.generatedAt;
      const atlasChanged = session.atlasVersion !== null && session.atlasVersion !== version;
      const includeManifest = spawnedFresh || atlasChanged;
      session.atlasVersion = version;
      if (
        spawnedFresh &&
        session.history.length === 0 &&
        request.history &&
        request.history.length > 0
      ) {
        session.history.push(...request.history.slice(-MAX_HISTORY_ENTRIES));
      }

      const prompt = buildTurnPrompt({
        sources,
        message: request.message,
        includeManifest,
        manifestUpdated: !spawnedFresh && atlasChanged,
        uiState: request.uiState ?? null,
        ...(spawnedFresh && session.history.length > 0 ? { priorHistory: session.history } : {}),
      });

      const policyRoots = place.workDir ? [place.workDir, ...place.readRoots] : place.readRoots;
      const placeLabel =
        place.readRoots.length === 1 && place.readRoots[0] !== undefined
          ? tildePath(place.readRoots[0], place.home)
          : "the folders Skill Atlas maps";

      return await new Promise<ChatResult>((resolve, reject) => {
        const turn: ActiveTurn = {
          started: performance.now(),
          message: request.message,
          sources,
          callbacks,
          policy: new ToolPolicy(policyRoots, place.home),
          placeLabel,
          steps: [],
          actions: [],
          streamedText: "",
          stop: null,
          refused: null,
          settled: false,
          timer: setTimeout(() => this.abortTurn(session, turn, "timeout"), this.config.timeoutMs),
          resolve,
          reject,
        };
        session.activeTurn = turn;
        session.bridge?.setContext({
          sources,
          uiState: request.uiState ?? null,
          onAction: (action) => {
            if (turn.settled) return;
            turn.actions.push(action);
            callbacks.onAction(action);
          },
          onStep: (text) => {
            if (turn.settled) return;
            turn.steps.push(text);
            callbacks.onStatus({ text, steps: turn.steps.length });
          },
          setup: setupTools({
            sources,
            roots: sources.roots ?? null,
            backends: this.lastBackends,
            active: { backend: session.backend, model: session.model },
            proposals: this.proposals,
            env: this.config.env ?? process.env,
          }),
        });
        if (isStopped()) {
          this.abortTurn(session, turn, "cancelled");
          return;
        }
        session.process?.send(prompt);
      });
    } catch (error) {
      throw this.startError(session, error);
    } finally {
      callbacks.signal.removeEventListener("abort", cancelThisTurn);
      if (session.cancelTurn === cancelThisTurn) session.cancelTurn = null;
      if (session.turnDone === turnDone) session.turnDone = null;
      session.busy = false;
      this.activeTurns -= 1;
      finishTurn();
    }
  }
}
