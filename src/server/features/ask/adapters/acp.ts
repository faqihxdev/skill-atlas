import { z } from "zod";
import { bridgeToolName } from "../mcpBridge.ts";
import { JsonRpcPeer, METHOD_NOT_FOUND, RpcError } from "./jsonRpc.ts";
import { spawnStdio } from "./spawn.ts";
import {
  AgentAuthError,
  AgentMissingError,
  AgentProtocolError,
  type AgentStarter,
  type Command,
  type NormalizedTool,
  type SessionInit,
} from "./types.ts";

const HANDSHAKE_MS = 30_000;
const INTERRUPT_MS = 1500;
const GOODBYE_MS = 600;
const ACP_PROTOCOL = 1;
/** ACP's code for "sign in first". */
const AUTH_REQUIRED = -32000;
const AUTH_HINT = /\b(?:auth|login|log in|sign in|unauthori[sz]ed|401|api key|credential)/i;

export type AcpFlavor = "opencode" | "antigravity" | "gemini";

/** Starts the CLI's ACP server. Antigravity runs sandboxed; permission skipping is never passed. */
export function acpArgs(flavor: AcpFlavor, acpFlag: readonly string[]): string[] {
  if (flavor === "opencode") return ["acp"];
  if (flavor === "antigravity") return ["acp", "--sandbox", "--disable-telemetry"];
  return [...acpFlag];
}

/**
 * OpenCode reads extra config from the environment: every write, shell and web tool is denied,
 * reads outside the working folder are denied, and the owner's own MCP servers are switched off.
 */
export function opencodeConfig(init: SessionInit): Record<string, unknown> {
  return {
    permission: {
      edit: "deny",
      bash: "deny",
      webfetch: "deny",
      external_directory: "deny",
      // OpenCode 2 hides MCP tools behind a JavaScript `execute` tool unless Code Mode is denied.
      execute: "deny",
    },
    mcp: Object.fromEntries(
      init.userMcpServerNames
        .filter((name) => name !== "atlas")
        // OpenCode 2 drops an entry that only says `enabled`; a whole entry replaces the owner's
        // command too, so the server cannot start even where `enabled` is ignored.
        .map((name) => [
          name,
          { type: "local", command: ["skill-atlas-disabled"], enabled: false },
        ]),
    ),
  };
}

function acpEnv(flavor: AcpFlavor, init: SessionInit): Record<string, string> | undefined {
  if (flavor !== "opencode") return undefined;
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify(opencodeConfig(init)),
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
  };
}

/** `session/new`: the empty session folder, and the atlas server behind a bearer header. */
function acpSessionParams(init: SessionInit): Record<string, unknown> {
  return {
    cwd: init.cwd,
    mcpServers: [
      {
        type: "http",
        name: "atlas",
        url: init.bridge.headerUrl,
        headers: [{ name: "Authorization", value: `Bearer ${init.bridge.secret}` }],
      },
    ],
  };
}

const initializeSchema = z.object({
  protocolVersion: z.number(),
  agentCapabilities: z
    .object({
      sessionCapabilities: z
        .object({ close: z.unknown().optional(), delete: z.unknown().optional() })
        .nullish(),
    })
    .nullish(),
});
const modeSchema = z.object({ id: z.string(), name: z.string().optional() });
const sessionSchema = z.object({
  sessionId: z.string(),
  modes: z
    .object({ currentModeId: z.string().nullish(), availableModes: z.array(modeSchema) })
    .nullish(),
  models: z
    .object({
      currentModelId: z.string().nullish(),
      availableModels: z.array(z.object({ modelId: z.string() })).optional(),
    })
    .nullish(),
  configOptions: z
    .array(
      z.object({ id: z.string(), category: z.string().nullish(), name: z.string().optional() }),
    )
    .nullish(),
});
const promptResultSchema = z.object({ stopReason: z.string() });
const toolCallSchema = z.object({
  toolCallId: z.string().optional(),
  title: z.string().nullish(),
  kind: z.string().nullish(),
  rawInput: z.unknown().optional(),
  locations: z.array(z.object({ path: z.string() })).nullish(),
});
const updateSchema = z.object({
  sessionId: z.string(),
  update: z.object({
    sessionUpdate: z.string(),
    content: z.object({ type: z.string(), text: z.string().optional() }).optional(),
  }),
});
const permissionSchema = z.object({
  sessionId: z.string(),
  toolCall: toolCallSchema,
  options: z.array(z.object({ optionId: z.string(), kind: z.string() })),
});

type ToolCall = z.infer<typeof toolCallSchema>;

const PATH_KEY = /path|file|dir|root|cwd|location/i;
const BLOCKED_KINDS = new Set(["edit", "delete", "move", "execute", "fetch", "switch_mode"]);

function pathsIn(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
  const found: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (!PATH_KEY.test(key)) continue;
    if (typeof value === "string" && value.trim() !== "") found.push(value);
    if (Array.isArray(value)) {
      for (const item of value)
        if (typeof item === "string" && item.trim() !== "") found.push(item);
    }
  }
  return found;
}

function patternIn(raw: unknown): string | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  for (const key of ["pattern", "query", "glob", "include"]) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

/** A bridge tool named anywhere in the title or input, as `atlas_read_file`, `atlas/read_file`… */
function bridgeIn(call: ToolCall): string | null {
  const title = call.title ?? "";
  const direct = bridgeToolName(title);
  if (direct) return direct;
  const match = /(?:^|[^a-z0-9_])(?:mcp__)?atlas(?:__|[_./: -]+)([a-z_]+)/i.exec(title);
  if (match?.[1]) return bridgeToolName(match[1]);
  const raw = call.rawInput;
  if (typeof raw === "object" && raw !== null && "name" in raw && typeof raw.name === "string") {
    return bridgeToolName(raw.name);
  }
  return null;
}

/** Reduces an ACP tool call to what the policy checks; null while it says too little. */
export function acpToolCall(call: ToolCall): NormalizedTool | null {
  const name = call.title ?? call.kind ?? "tool";
  const bridge = bridgeIn(call);
  if (bridge) return { family: "bridge", name: bridge, paths: [] };
  const kind = call.kind ?? null;
  if (kind === null || kind === "think") return null;
  if (BLOCKED_KINDS.has(kind) || (kind !== "read" && kind !== "search")) {
    return { family: "foreign", name: `${kind}:${name}`, paths: [] };
  }
  const paths = [...(call.locations ?? []).map((item) => item.path), ...pathsIn(call.rawInput)];
  if (kind === "read") return { family: "read", name, paths };
  const pattern = patternIn(call.rawInput) ?? "";
  const family = /glob|list|\bls\b/i.test(name) ? "list" : "search";
  return { family, name, paths, pattern };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAuth(error: unknown): boolean {
  return (
    (error instanceof RpcError && error.code === AUTH_REQUIRED) || AUTH_HINT.test(errorText(error))
  );
}

function delay(ms: number): Promise<false> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(false), ms).unref();
  });
}

/**
 * A CLI speaking the Agent Client Protocol (OpenCode, Antigravity, Gemini CLI). Its native read
 * tools stay on, so every tool call and permission request goes through the read-only gate.
 */
export function acpStarter(
  flavor: AcpFlavor,
  resolve: () => Promise<{ command: Command; acpFlag: string[] } | null>,
): AgentStarter {
  return async ({ init, onEvent }) => {
    const found = await resolve();
    if (!found) throw new AgentMissingError(`${flavor} CLI not found`);

    let sessionId = "";
    let prompting = false;
    let promptEnded: Promise<void> = Promise.resolve();
    let introduced = false;
    const tools = new Map<string, ToolCall>();
    const stepped = new Set<string>();

    /** The first report of a call adds a step; later updates are only checked. */
    const report = (call: ToolCall) => {
      const id = call.toolCallId;
      const merged: ToolCall = id ? { ...tools.get(id), ...call } : call;
      if (id) tools.set(id, merged);
      const tool = acpToolCall(merged);
      if (!tool || tool.family === "bridge") return;
      const silent = id !== undefined && stepped.has(id);
      if (id) stepped.add(id);
      onEvent({ type: "tool", tool: silent ? { ...tool, silent: true } : tool });
    };

    const onNotification = (method: string, params: unknown) => {
      if (method !== "session/update" || !prompting) return;
      const parsed = updateSchema.safeParse(params);
      if (!parsed.success || parsed.data.sessionId !== sessionId) return;
      const update = parsed.data.update;
      if (update.sessionUpdate === "agent_message_chunk") {
        const text = update.content?.type === "text" ? (update.content.text ?? "") : "";
        if (text !== "") onEvent({ type: "text", delta: text });
        return;
      }
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        const call = toolCallSchema.safeParse((params as { update: unknown }).update);
        if (call.success) report(call.data);
      }
    };

    const onRequest = async (method: string, params: unknown): Promise<unknown> => {
      if (method === "session/request_permission") {
        const parsed = permissionSchema.safeParse(params);
        if (!parsed.success || !prompting || parsed.data.sessionId !== sessionId) {
          return { outcome: { outcome: "cancelled" } };
        }
        const tool = acpToolCall(parsed.data.toolCall);
        const options = parsed.data.options;
        if (tool?.family === "bridge") {
          const allow = options.find((option) => option.kind === "allow_once");
          if (allow) return { outcome: { outcome: "selected", optionId: allow.optionId } };
        }
        // A read inside the mapped folders is turned down without ending the chat; anything else
        // asking for permission is a breach. The refusal is written before the chat stops it.
        const verdict: NormalizedTool =
          tool && (tool.family === "read" || tool.family === "search" || tool.family === "list")
            ? { ...tool, silent: true }
            : {
                family: "foreign",
                name: parsed.data.toolCall.title ?? parsed.data.toolCall.kind ?? "permission",
                paths: [],
              };
        setImmediate(() => onEvent({ type: "tool", tool: verdict }));
        const reject =
          options.find((option) => option.kind === "reject_once") ??
          options.find((option) => option.kind === "reject_always");
        return reject
          ? { outcome: { outcome: "selected", optionId: reject.optionId } }
          : { outcome: { outcome: "cancelled" } };
      }
      if (method.startsWith("fs/write") || method.startsWith("terminal/")) {
        onEvent({ type: "tool", tool: { family: "foreign", name: method, paths: [] } });
      }
      throw new RpcError(METHOD_NOT_FOUND, `Skill Atlas does not handle ${method}.`);
    };

    let peer: JsonRpcPeer | null = null;
    const env = acpEnv(flavor, init);
    const proc = spawnStdio({
      command: found.command,
      args: acpArgs(flavor, found.acpFlag),
      cwd: init.cwd,
      ...(env ? { env } : {}),
      onLine: (line) => peer?.handleLine(line),
    });
    peer = new JsonRpcPeer(proc.write, { onNotification, onRequest }, { tagged: true });
    const rpc = peer;
    const gone = (error: unknown) => {
      rpc.fail(error instanceof Error ? error : new Error(`${flavor} exited`));
    };
    void proc.exited.then(() => gone(new Error(`${flavor} exited`)), gone);

    let model: string | null = init.model;
    let canClose = false;
    let canDelete = false;
    try {
      const hello = initializeSchema.parse(
        await rpc.request(
          "initialize",
          {
            protocolVersion: ACP_PROTOCOL,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "skill-atlas", title: "Skill Atlas", version: "1.0.0" },
          },
          HANDSHAKE_MS,
        ),
      );
      if (hello.protocolVersion !== ACP_PROTOCOL) {
        throw new AgentProtocolError(`ACP protocol ${hello.protocolVersion}`);
      }
      const capabilities = hello.agentCapabilities?.sessionCapabilities;
      canClose = capabilities?.close !== undefined && capabilities.close !== null;
      canDelete = capabilities?.delete !== undefined && capabilities.delete !== null;
      const session = sessionSchema.parse(
        await rpc.request("session/new", acpSessionParams(init), HANDSHAKE_MS),
      );
      sessionId = session.sessionId;
      const readMode = session.modes?.availableModes.find((mode) =>
        /plan|read/i.test(`${mode.id} ${mode.name ?? ""}`),
      );
      if (readMode && readMode.id !== session.modes?.currentModeId) {
        await rpc.request("session/set_mode", { sessionId, modeId: readMode.id }, HANDSHAKE_MS);
      }
      model = session.models?.currentModelId ?? model;
      if (init.model) {
        const option = session.configOptions?.find(
          (item) => item.category === "model" || item.id === "model",
        );
        if (option) {
          await rpc.request(
            "session/set_config_option",
            { sessionId, configId: option.id, value: init.model },
            HANDSHAKE_MS,
          );
        } else if (session.models) {
          await rpc.request("session/set_model", { sessionId, modelId: init.model }, HANDSHAKE_MS);
        }
        model = init.model;
      }
    } catch (error) {
      proc.close();
      if (error instanceof z.ZodError) throw new AgentProtocolError(errorText(error));
      if (isAuth(error)) throw new AgentAuthError(errorText(error));
      throw error;
    }

    let closing = false;
    return {
      model,
      exited: proc.exited,
      send: (prompt) => {
        const text = introduced ? prompt : `INSTRUCTIONS\n${init.systemPrompt}\n\n${prompt}`;
        introduced = true;
        prompting = true;
        tools.clear();
        stepped.clear();
        promptEnded = rpc
          .request(
            "session/prompt",
            { sessionId, prompt: [{ type: "text", text }] },
            24 * 60 * 60_000,
          )
          .then(
            (result) => {
              prompting = false;
              const stop = promptResultSchema.safeParse(result);
              const reason = stop.success ? stop.data.stopReason : "unknown";
              if (reason === "cancelled") return;
              if (reason === "refusal") {
                onEvent({ type: "failed", kind: "error", detail: "refusal", subtype: reason });
              } else {
                onEvent({ type: "done", text: null });
              }
            },
            (error: unknown) => {
              prompting = false;
              onEvent({
                type: "failed",
                kind: isAuth(error) ? "auth" : "error",
                detail: errorText(error),
                subtype: "session/prompt",
              });
            },
          );
      },
      interrupt: async () => {
        if (!prompting) return true;
        rpc.notify("session/cancel", { sessionId });
        return Promise.race([promptEnded.then(() => true as const), delay(INTERRUPT_MS)]);
      },
      close: () => {
        if (closing) return;
        closing = true;
        if (!canClose && !canDelete) {
          proc.close();
          return;
        }
        const goodbye = async () => {
          if (canClose)
            await rpc.request("session/close", { sessionId }, GOODBYE_MS).catch(() => undefined);
          if (canDelete)
            await rpc.request("session/delete", { sessionId }, GOODBYE_MS).catch(() => undefined);
        };
        void Promise.race([goodbye(), delay(GOODBYE_MS * 2)]).finally(proc.close);
      },
    };
  };
}
