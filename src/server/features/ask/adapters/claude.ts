import { z } from "zod";
import { CLAUDE_BRIDGE_TOOLS } from "../mcpBridge.ts";
import { resolveCommand } from "./detect.ts";
import { spawnStdio } from "./spawn.ts";
import {
  AgentMissingError,
  type AgentEvent,
  type AgentExit,
  type AgentStarter,
  type NormalizedTool,
} from "./types.ts";

interface ClaudeSpawnOptions {
  args: string[];
  cwd: string;
  /** Each line Claude prints on stdout: one JSON event with `--output-format stream-json`. */
  onLine: (line: string) => void;
}

/** A persistent multi-turn Claude CLI process speaking `stream-json` on stdin and stdout. */
export interface ClaudeProcess {
  /** Writes one user message turn to stdin. */
  send: (content: string) => void;
  /** Kills the process tree immediately. */
  close: () => void;
  readonly exited: Promise<AgentExit>;
}

/** Spawns a persistent Claude process. Tests and `pnpm prove` pass their own stand-in. */
export type ClaudeSpawner = (options: ClaudeSpawnOptions) => Promise<ClaudeProcess>;

/** The real CLI, found again when a session starts so an install or update needs no restart. */
export function claudeSpawner(
  env: NodeJS.ProcessEnv,
  cliPath?: () => string | undefined,
): ClaudeSpawner {
  return async (options) => {
    const configured = cliPath?.();
    const command = await resolveCommand("claude", {
      env,
      ...(configured ? { cliPaths: { claude: configured } } : {}),
    });
    if (!command) throw new AgentMissingError("Claude Code CLI not found");
    const proc = spawnStdio({
      command,
      args: options.args,
      cwd: options.cwd,
      onLine: options.onLine,
    });
    return {
      send: (content) =>
        proc.write(JSON.stringify({ type: "user", message: { role: "user", content } })),
      close: proc.close,
      exited: proc.exited,
    };
  };
}

/** The only built-in file tools Claude may use. */
const FILE_TOOLS = new Set(["Read", "Glob", "Grep"]);

/**
 * `--restricted` drops tools that run commands, ignores the owner's settings and confines file
 * tools to the working folder and every `--add-dir`; `--strict-mcp-config` loads only Skill
 * Atlas's loopback server.
 */
export function claudeChatArgs(
  model: string,
  mcpConfigJson: string,
  systemPrompt: string,
  addDirs: readonly string[] = [],
): string[] {
  return [
    "-p",
    "--restricted",
    "--strict-mcp-config",
    "--mcp-config",
    mcpConfigJson,
    "--no-session-persistence",
    "--permission-mode",
    "dontAsk",
    "--tools",
    [...FILE_TOOLS].join(","),
    "--allowedTools",
    [...FILE_TOOLS, ...CLAUDE_BRIDGE_TOOLS].join(","),
    ...addDirs.flatMap((dir) => ["--add-dir", dir]),
    "--system-prompt",
    systemPrompt,
    "--model",
    model,
    "--effort",
    "low",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
  ];
}

const eventSchema = z.object({
  type: z.string(),
  subtype: z.string().optional(),
  /** On `system` `init`: the tools Claude started with. */
  tools: z.array(z.string()).optional(),
  /** An object on `assistant` events, a string on some `system` ones. */
  message: z.unknown().optional(),
  /** On `stream_event`: Anthropic streaming event payload. */
  event: z.unknown().optional(),
  is_error: z.boolean().optional(),
  result: z.unknown().optional(),
});
type ClaudeEvent = z.infer<typeof eventSchema>;

const contentSchema = z.object({ content: z.array(z.unknown()) });
const toolUseSchema = z.object({
  type: z.literal("tool_use"),
  name: z.string(),
  input: z.record(z.string(), z.unknown()),
});

const textDeltaSchema = z.object({
  type: z.literal("content_block_delta"),
  delta: z.object({
    type: z.literal("text_delta"),
    text: z.string(),
  }),
});

export function parseEvent(line: string): ClaudeEvent | null {
  try {
    const parsed = eventSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function inputText(input: Record<string, unknown>, key: string): string | null {
  const value = input[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** Reduces one Claude `tool_use` to what the read-only policy checks. */
export function claudeToolCall(use: {
  name: string;
  input: Record<string, unknown>;
}): NormalizedTool {
  if (CLAUDE_BRIDGE_TOOLS.has(use.name)) return { family: "bridge", name: use.name, paths: [] };
  if (!FILE_TOOLS.has(use.name)) return { family: "foreign", name: use.name, paths: [] };
  const place = inputText(use.input, use.name === "Read" ? "file_path" : "path");
  const paths = place === null ? [] : [place];
  if (use.name === "Read") return { family: "read", name: use.name, paths };
  const pattern = inputText(use.input, "pattern") ?? "";
  return { family: use.name === "Glob" ? "list" : "search", name: use.name, paths, pattern };
}

function eventsOf(event: ClaudeEvent): AgentEvent[] {
  if (event.type === "system" && event.subtype === "init") {
    return (event.tools ?? [])
      .filter((tool) => !FILE_TOOLS.has(tool) && !CLAUDE_BRIDGE_TOOLS.has(tool))
      .map((tool) => ({ type: "tool", tool: { family: "foreign", name: tool, paths: [] } }));
  }
  if (event.type === "stream_event") {
    const parsed = textDeltaSchema.safeParse(event.event);
    return parsed.success && parsed.data.delta.text !== ""
      ? [{ type: "text", delta: parsed.data.delta.text }]
      : [];
  }
  if (event.type === "result") {
    const text = typeof event.result === "string" ? event.result : "";
    if (event.is_error === true || event.subtype !== "success") {
      return [{ type: "failed", kind: "error", detail: text, subtype: event.subtype ?? "none" }];
    }
    return [{ type: "done", text: text.trim() !== "" ? text : null }];
  }
  if (event.type !== "assistant") return [];
  const message = contentSchema.safeParse(event.message);
  if (!message.success) return [];
  return message.data.content.flatMap((item): AgentEvent[] => {
    const use = toolUseSchema.safeParse(item);
    return use.success ? [{ type: "tool", tool: claudeToolCall(use.data) }] : [];
  });
}

/** Claude Code over persistent `stream-json`. Cancelling kills it: stream-json has no interrupt. */
export function claudeStarter(spawner: ClaudeSpawner, defaultModel: string): AgentStarter {
  return async ({ init, onEvent }) => {
    const model = init.model ?? defaultModel;
    const addDirs = init.readRoots.filter((root) => root !== init.cwd);
    const proc = await spawner({
      args: claudeChatArgs(model, init.bridge.claudeConfigJson, init.systemPrompt, addDirs),
      cwd: init.cwd,
      onLine: (line) => {
        const event = parseEvent(line);
        if (event) for (const item of eventsOf(event)) onEvent(item);
      },
    });
    return { send: proc.send, close: proc.close, exited: proc.exited, model };
  };
}
