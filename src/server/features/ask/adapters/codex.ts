import { z } from "zod";
import { JsonRpcPeer, METHOD_NOT_FOUND, RpcError } from "./jsonRpc.ts";
import { spawnStdio } from "./spawn.ts";
import {
  AgentAuthError,
  AgentMissingError,
  AgentProtocolError,
  type AgentEvent,
  type AgentStarter,
  type Command,
  type ModelOption,
  type SessionInit,
} from "./types.ts";

const HANDSHAKE_MS = 30_000;
const INTERRUPT_MS = 1500;
const CLIENT_INFO = { name: "skill_atlas", title: "Skill Atlas", version: "1.0.0" };

/**
 * Features that would let Codex run commands, browse, drive the desktop or load plugins and hooks.
 * With them off, Codex reads files only through the atlas tools.
 */
const DISABLED_FEATURES = [
  "shell_tool",
  "unified_exec",
  // Both start helper processes (a PowerShell snapshot, a code host) even when no tool uses them.
  "shell_snapshot",
  "code_mode_host",
  "browser_use",
  "in_app_browser",
  "computer_use",
  "apps",
  "plugins",
  "hooks",
  "memories",
  "view_image",
  "image_generation",
];

/** Thread items that mean Codex did something other than read and answer. */
const FORBIDDEN_ITEMS = new Set([
  "commandExecution",
  "fileChange",
  "webSearch",
  "imageView",
  "imageGeneration",
  "dynamicToolCall",
  "collabAgentToolCall",
  "subAgentActivity",
]);

/** Requests Codex makes when it wants to act; each one is declined and stops the chat. */
const APPROVALS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "applyPatchApproval",
  "execCommandApproval",
]);

const AUTH_HINT = /\b(?:auth|login|log in|sign in|unauthori[sz]ed|401|api key)\b/i;

export function codexArgs(): string[] {
  return [
    "app-server",
    "--listen",
    "stdio://",
    ...DISABLED_FEATURES.flatMap((f) => ["--disable", f]),
  ];
}

/** `thread/start`: read-only sandbox, no approvals, nothing saved, only the atlas MCP server. */
export function codexThreadParams(init: SessionInit): Record<string, unknown> {
  const disabled = Object.fromEntries(
    init.userMcpServerNames
      .filter((name) => name !== "atlas")
      .map((name) => [name, { enabled: false }]),
  );
  return {
    cwd: init.cwd,
    sandbox: "read-only",
    approvalPolicy: "never",
    ephemeral: true,
    developerInstructions: init.systemPrompt,
    ...(init.model ? { model: init.model } : {}),
    config: {
      // The owner's turn-end hook runs outside the sandbox; a Skill Atlas chat must not trigger it.
      notify: [],
      mcp_servers: {
        ...disabled,
        atlas: {
          url: init.bridge.headerUrl,
          http_headers: { Authorization: `Bearer ${init.bridge.secret}` },
        },
      },
    },
  };
}

const threadStartedSchema = z.object({
  thread: z.object({ id: z.string() }),
  model: z.string().nullish(),
});
const turnRefSchema = z.object({ turn: z.object({ id: z.string() }) });
const turnCompletedSchema = z.object({
  turn: z.object({
    id: z.string(),
    status: z.string(),
    error: z.object({ message: z.string().optional() }).nullish(),
  }),
});
const deltaSchema = z.object({ turnId: z.string(), delta: z.string() });
const itemSchema = z.object({
  turnId: z.string(),
  item: z.object({
    type: z.string(),
    text: z.string().optional(),
    server: z.string().optional(),
    tool: z.string().optional(),
  }),
});

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function handshakeError(error: unknown): Error {
  if (error instanceof z.ZodError) return new AgentProtocolError(errorText(error));
  return AUTH_HINT.test(errorText(error)) ? new AgentAuthError(errorText(error)) : (error as Error);
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function delay(ms: number): Promise<false> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(false), ms).unref();
  });
}

/** Codex CLI over `codex app-server`: one thread per process, one turn at a time. */
export function codexStarter(resolve: () => Promise<Command | null>): AgentStarter {
  return async ({ init, onEvent }) => {
    const command = await resolve();
    if (!command) throw new AgentMissingError("Codex CLI not found");

    let threadId = "";
    let turnId: string | null = null;
    let inTurn = false;
    let turnKnown = deferred();
    let turnEnded = deferred();
    let answer: string[] = [];

    const endTurn = () => {
      inTurn = false;
      turnId = null;
      turnEnded.resolve();
    };

    const onNotification = (method: string, params: unknown) => {
      if (method === "turn/started" && inTurn && turnId === null) {
        const parsed = turnRefSchema.safeParse(params);
        if (parsed.success) {
          turnId = parsed.data.turn.id;
          turnKnown.resolve();
        }
        return;
      }
      if (method === "item/agentMessage/delta") {
        const parsed = deltaSchema.safeParse(params);
        if (parsed.success && parsed.data.turnId === turnId && parsed.data.delta !== "") {
          onEvent({ type: "text", delta: parsed.data.delta });
        }
        return;
      }
      if (method === "item/started" || method === "item/completed") {
        const parsed = itemSchema.safeParse(params);
        if (!parsed.success || parsed.data.turnId !== turnId) return;
        const item = parsed.data.item;
        if (FORBIDDEN_ITEMS.has(item.type)) {
          onEvent({ type: "tool", tool: { family: "foreign", name: item.type, paths: [] } });
        } else if (item.type === "mcpToolCall" && item.server !== "atlas") {
          const name = `${item.server ?? "?"}/${item.tool ?? "?"}`;
          onEvent({ type: "tool", tool: { family: "foreign", name, paths: [] } });
        } else if (method === "item/completed" && item.type === "agentMessage" && item.text) {
          answer.push(item.text);
        }
        return;
      }
      if (method === "turn/completed") {
        const parsed = turnCompletedSchema.safeParse(params);
        if (!parsed.success || parsed.data.turn.id !== turnId) return;
        const { status, error } = parsed.data.turn;
        const text = answer.join("\n\n");
        endTurn();
        if (status === "completed") {
          onEvent({ type: "done", text: text.trim() !== "" ? text : null });
        } else if (status !== "interrupted") {
          const detail = error?.message ?? status;
          onEvent({
            type: "failed",
            kind: AUTH_HINT.test(detail) ? "auth" : "error",
            detail,
            subtype: status,
          });
        }
      }
    };

    const onRequest = async (method: string): Promise<unknown> => {
      if (APPROVALS.has(method)) {
        // The refusal is written before the chat stops Codex for asking.
        setImmediate(() =>
          onEvent({ type: "tool", tool: { family: "foreign", name: method, paths: [] } }),
        );
        if (method === "applyPatchApproval" || method === "execCommandApproval") {
          return { decision: "denied" };
        }
        if (method === "item/permissions/requestApproval") {
          throw new RpcError(-32000, "Skill Atlas grants no permissions.");
        }
        return { decision: "decline" };
      }
      if (method === "mcpServer/elicitation/request") {
        return { action: "decline", content: null, _meta: null };
      }
      throw new RpcError(METHOD_NOT_FOUND, `Skill Atlas does not handle ${method}.`);
    };

    let peer: JsonRpcPeer | null = null;
    const proc = spawnStdio({
      command,
      args: codexArgs(),
      cwd: init.cwd,
      onLine: (line) => peer?.handleLine(line),
    });
    peer = new JsonRpcPeer(proc.write, { onNotification, onRequest }, { tagged: false });
    const rpc = peer;
    void proc.exited
      .then(() => {
        rpc.fail(new Error("Codex exited"));
        turnEnded.resolve();
      })
      .catch((error: unknown) => {
        rpc.fail(error instanceof Error ? error : new Error(String(error)));
        turnEnded.resolve();
      });

    let model: string | null = init.model;
    try {
      await rpc.request(
        "initialize",
        {
          clientInfo: CLIENT_INFO,
          capabilities: { experimentalApi: false, requestAttestation: false },
        },
        HANDSHAKE_MS,
      );
      rpc.notify("initialized", undefined);
      const started = threadStartedSchema.parse(
        await rpc.request("thread/start", codexThreadParams(init), HANDSHAKE_MS),
      );
      threadId = started.thread.id;
      model = started.model ?? model;
    } catch (error) {
      proc.close();
      throw handshakeError(error);
    }

    return {
      model,
      exited: proc.exited,
      close: proc.close,
      send: (prompt) => {
        inTurn = true;
        turnId = null;
        answer = [];
        turnKnown = deferred();
        turnEnded = deferred();
        const known = turnKnown;
        rpc
          .request(
            "turn/start",
            { threadId, input: [{ type: "text", text: prompt, text_elements: [] }] },
            HANDSHAKE_MS,
          )
          .then((result) => {
            const parsed = turnRefSchema.safeParse(result);
            if (parsed.success && turnId === null && inTurn && known === turnKnown) {
              turnId = parsed.data.turn.id;
              known.resolve();
            }
          })
          .catch((error: unknown) => {
            if (known !== turnKnown) return;
            const detail = errorText(error);
            endTurn();
            const failed: AgentEvent = {
              type: "failed",
              kind: AUTH_HINT.test(detail) ? "auth" : "error",
              detail,
              subtype: "turn/start",
            };
            onEvent(failed);
          });
      },
      interrupt: async () => {
        if (!inTurn) return true;
        const ended = turnEnded.promise.then(() => true as const);
        void turnKnown.promise.then(() => {
          if (turnId === null) return;
          rpc.request("turn/interrupt", { threadId, turnId }, INTERRUPT_MS).catch(() => undefined);
        });
        return Promise.race([ended, delay(INTERRUPT_MS)]);
      },
    };
  };
}

const modelListSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      displayName: z.string().optional(),
      hidden: z.boolean().optional(),
      isDefault: z.boolean().optional(),
    }),
  ),
});

/** Asks a short-lived app-server for its models; nothing is sent to a model. */
export async function listCodexModels(
  command: Command,
  cwd: string,
  timeoutMs: number,
): Promise<{ models: ModelOption[]; default: string | null }> {
  let peer: JsonRpcPeer | null = null;
  const proc = spawnStdio({
    command,
    args: codexArgs(),
    cwd,
    onLine: (line) => peer?.handleLine(line),
  });
  peer = new JsonRpcPeer(
    proc.write,
    {
      onNotification: () => undefined,
      onRequest: (method) => Promise.reject(new RpcError(METHOD_NOT_FOUND, method)),
    },
    { tagged: false },
  );
  const rpc = peer;
  void proc.exited.then(
    () => rpc.fail(new Error("Codex exited")),
    () => rpc.fail(new Error("Codex could not start")),
  );
  try {
    await rpc.request(
      "initialize",
      {
        clientInfo: CLIENT_INFO,
        capabilities: { experimentalApi: false, requestAttestation: false },
      },
      timeoutMs,
    );
    rpc.notify("initialized", undefined);
    const list = modelListSchema.parse(await rpc.request("model/list", {}, timeoutMs));
    const shown = list.data.filter((model) => model.hidden !== true);
    return {
      models: shown.map((model) => ({ id: model.id, label: model.displayName ?? model.id })),
      default: shown.find((model) => model.isDefault === true)?.id ?? null,
    };
  } finally {
    proc.close();
  }
}
