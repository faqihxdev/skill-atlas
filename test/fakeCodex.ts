/**
 * Stands in for `codex app-server` in tests and `pnpm prove`: JSON-RPC over stdio without the
 * `jsonrpc` member, as Codex writes it, with the methods and notifications Skill Atlas uses.
 */
import readline from "node:readline";
import { newState, postTool, record, runScenario, type FakeWire } from "./fakeScenarios.ts";

interface Message {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
}

const args = process.argv.slice(2);
if (args[0] !== "app-server" || !args.includes("shell_tool") || !args.includes("unified_exec")) {
  process.stderr.write("fake codex: expected app-server with shell tools disabled\n");
  process.exit(2);
}

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const state = newState();
const THREAD = "thr_fake";
let mcpUrl = "";
let bearer = "";
let turnCounter = 0;
let rpcId = 0;
let cancel: (() => void) | null = null;
let currentTurn: string | null = null;

function notify(method: string, params: Record<string, unknown>): void {
  send({ method, params });
}

function startThread(id: Message["id"], params: Record<string, unknown>): void {
  const config = params["config"] as
    | { mcp_servers?: Record<string, { url?: string; http_headers?: Record<string, string> }> }
    | undefined;
  const atlas = config?.mcp_servers?.["atlas"];
  const auth = atlas?.http_headers?.["Authorization"] ?? "";
  if (!atlas?.url || !auth.startsWith("Bearer ") || atlas.url.includes(auth.slice(7))) {
    process.stderr.write("fake codex: missing atlas MCP server with a bearer header\n");
    process.exit(2);
  }
  mcpUrl = atlas.url;
  bearer = auth.slice(7);
  record({
    cli: "codex",
    method: "thread/start",
    params: { ...params, developerInstructions: "…" },
  });
  send({
    id,
    result: {
      thread: { id: THREAD },
      model: typeof params["model"] === "string" ? params["model"] : "gpt-fake",
      cwd: params["cwd"],
    },
  });
}

async function runTurn(turnId: string, prompt: string): Promise<void> {
  let itemCounter = 0;
  const cancelled = new Promise<void>((resolve) => {
    cancel = resolve;
  });
  const wire: FakeWire = {
    native: false,
    delta: (text) =>
      notify("item/agentMessage/delta", { threadId: THREAD, turnId, itemId: "msg", delta: text }),
    nativeTool: () => undefined,
    breach: async () => {
      notify("item/started", {
        threadId: THREAD,
        turnId,
        startedAtMs: Date.now(),
        item: {
          type: "commandExecution",
          id: `cmd_${++itemCounter}`,
          command: "cat ~/.claude.json",
        },
      });
      await cancelled;
    },
    callTool: async (name, toolArgs) => {
      notify("item/started", {
        threadId: THREAD,
        turnId,
        startedAtMs: Date.now(),
        item: { type: "mcpToolCall", id: `mcp_${++itemCounter}`, server: "atlas", tool: name },
      });
      return postTool(mcpUrl, bearer, ++rpcId, name, toolArgs);
    },
    cancelled,
  };
  const text = await runScenario(prompt, state, wire, process.cwd());
  if (currentTurn !== turnId) return;
  currentTurn = null;
  if (text === null) {
    notify("turn/completed", {
      threadId: THREAD,
      turn: { id: turnId, status: "interrupted", items: [], error: null },
    });
    return;
  }
  notify("item/completed", {
    threadId: THREAD,
    turnId,
    item: { type: "agentMessage", id: "msg", text },
  });
  notify("turn/completed", {
    threadId: THREAD,
    turn: { id: turnId, status: "completed", items: [], error: null },
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const message = JSON.parse(trimmed) as Message;
  const params = message.params ?? {};
  switch (message.method) {
    case "initialize":
      send({ id: message.id, result: { userAgent: "fake-codex/0.178.0" } });
      return;
    case "initialized":
      return;
    case "thread/start":
      startThread(message.id, params);
      return;
    case "turn/start": {
      const turnId = `turn_${++turnCounter}`;
      currentTurn = turnId;
      send({ id: message.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
      notify("turn/started", { threadId: THREAD, turn: { id: turnId, status: "inProgress" } });
      const input = params["input"] as { type: string; text?: string }[] | undefined;
      void runTurn(turnId, input?.find((item) => item.type === "text")?.text ?? "");
      return;
    }
    case "turn/interrupt": {
      record({ cli: "codex", method: "turn/interrupt", params });
      send({ id: message.id, result: {} });
      const turnId = currentTurn;
      cancel?.();
      if (turnId !== null) {
        currentTurn = null;
        notify("turn/completed", {
          threadId: THREAD,
          turn: { id: turnId, status: "interrupted", items: [], error: null },
        });
      }
      return;
    }
    case "model/list":
      send({
        id: message.id,
        result: {
          data: [
            { id: "gpt-fake", displayName: "GPT Fake", hidden: false, isDefault: true },
            { id: "gpt-hidden", displayName: "Hidden", hidden: true, isDefault: false },
          ],
          nextCursor: null,
        },
      });
      return;
    default:
      if (message.id !== undefined) {
        send({ id: message.id, error: { code: -32601, message: "fake codex: unknown method" } });
      }
  }
});
rl.on("close", () => process.exit(0));
