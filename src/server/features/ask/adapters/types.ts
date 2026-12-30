import type { AgentBackendId, ChatBackendInfo } from "../../../../shared/atlas.ts";

/** How to start a CLI: a real executable, or Node with a script. Never a `.cmd` or `.bat`. */
export interface Command {
  file: string;
  args: string[];
}

/** What a backend may read and where the loopback tool server is, fixed for one process. */
export interface SessionInit {
  /** The process's working folder: the hub for Claude, an empty session folder otherwise. */
  cwd: string;
  /** Folders native read tools may open. Provider homes, which hold credentials, are never here. */
  readRoots: readonly string[];
  model: string | null;
  systemPrompt: string;
  bridge: {
    /** Claude's form: the secret is part of the path. */
    pathUrl: string;
    /** Every other CLI: this URL plus `Authorization: Bearer <secret>`. */
    headerUrl: string;
    secret: string;
    /** `{"mcpServers":{"atlas":{…}}}` for Claude's `--mcp-config`. */
    claudeConfigJson: string;
  };
  /** MCP servers the owner registered for this CLI, by name only, so they can be switched off. */
  userMcpServerNames: readonly string[];
}

/** A tool call as the CLI reported it, reduced to what the read-only policy needs. */
export interface NormalizedTool {
  family: "read" | "search" | "list" | "bridge" | "foreign";
  /** As the CLI named it, for the log only. */
  name: string;
  /** Every path the call names. */
  paths: string[];
  pattern?: string;
  /** Checked against the policy but adds no step: a later report of a call already shown. */
  silent?: boolean;
}

/** What an adapter turns the CLI's wire events into. */
export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool"; tool: NormalizedTool }
  /** The turn ended with an answer; null text means use the streamed text. */
  | { type: "done"; text: string | null }
  /** The turn ended without one. `detail` is redacted before it is logged. */
  | { type: "failed"; kind: "auth" | "error"; detail: string; subtype?: string };

/** One running CLI process for one chat session. */
export interface AgentProcess {
  /** Starts one turn. Never called while a turn runs. */
  send: (prompt: string) => void;
  /**
   * Stops the running turn without ending the process. Resolves true once no more output for it
   * can arrive, false when the CLI did not stop in time and must be killed.
   */
  interrupt?: () => Promise<boolean>;
  /** Ends the process tree. Idempotent. */
  close: () => void;
  readonly exited: Promise<AgentExit>;
  /** The model the CLI reported it is using, when it says. */
  readonly model?: string | null;
}

export interface AgentExit {
  code: number | null;
  /** The end of stderr, for the server log only. */
  stderr: string;
}

interface AgentStartOptions {
  init: SessionInit;
  onEvent: (event: AgentEvent) => void;
}

/** Spawns a CLI and completes its handshake; resolves when it can take a prompt. */
export type AgentStarter = (options: AgentStartOptions) => Promise<AgentProcess>;

/** The CLI could not be found. */
export class AgentMissingError extends Error {}

/** The CLI needs the owner to sign in first. */
export class AgentAuthError extends Error {}

/** The CLI answered in a way this adapter does not understand. */
export class AgentProtocolError extends Error {}

export interface ModelOption {
  id: string;
  label: string;
}

/** Facts about a backend that do not depend on what is installed. */
export interface BackendMeta {
  id: AgentBackendId;
  label: string;
  /** How sentences name it: "Claude stopped…". */
  short: string;
  /** What the owner runs to sign in. */
  login: string;
  /** The executable's base name. */
  binary: string;
  testedVersion: string | null;
  readOnly: ChatBackendInfo["readOnly"];
  keepsLocalLogs: boolean;
  models: ChatBackendInfo["models"];
}

export const BACKENDS: Readonly<Record<AgentBackendId, BackendMeta>> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    short: "Claude",
    login: "claude",
    binary: "claude",
    testedVersion: "2.1.352",
    readOnly: "enforced",
    keepsLocalLogs: false,
    models: "list",
  },
  codex: {
    id: "codex",
    label: "Codex",
    short: "Codex",
    login: "codex login",
    binary: "codex",
    testedVersion: "0.178.0",
    readOnly: "enforced",
    keepsLocalLogs: false,
    models: "list",
  },
  opencode: {
    id: "opencode",
    label: "OpenCode",
    short: "OpenCode",
    login: "opencode auth login",
    binary: "opencode",
    testedVersion: "2.6.6",
    readOnly: "gated",
    keepsLocalLogs: true,
    models: "list",
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity",
    short: "Antigravity",
    login: "agy",
    binary: "agy",
    testedVersion: null,
    readOnly: "gated",
    keepsLocalLogs: true,
    models: "list",
  },
  gemini: {
    id: "gemini",
    label: "Gemini CLI",
    short: "Gemini",
    login: "gemini",
    binary: "gemini",
    testedVersion: null,
    readOnly: "gated",
    keepsLocalLogs: true,
    models: "free-text",
  },
};
