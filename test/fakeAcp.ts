/**
 * Stands in for an Agent Client Protocol CLI in tests and `pnpm prove`. Started as `acp` it is
 * OpenCode; with `--sandbox` it is Antigravity, which offers a plan mode. Each answers
 * `initialize` with the capabilities measured from the real CLI.
 */
import path from "node:path";
import readline from "node:readline";
import { newState, postTool, record, runScenario, type FakeWire } from "./fakeScenarios.ts";

interface Message {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
}

const args = process.argv.slice(2);
if (args[0] !== "acp" || args.includes("--dangerously-skip-permissions")) {
  process.stderr.write("fake acp: expected `acp` without permission skipping\n");
  process.exit(2);
}
const flavor = args.includes("--sandbox") ? "antigravity" : "opencode";

if (flavor === "opencode") {
  const raw = process.env["OPENCODE_CONFIG_CONTENT"];
  if (!raw || process.env["OPENCODE_DISABLE_PROJECT_CONFIG"] !== "1") {
    process.stderr.write("fake opencode: missing OPENCODE_CONFIG_CONTENT\n");
    process.exit(2);
  }
  record({ cli: "opencode", config: JSON.parse(raw) as unknown });
}

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

const state = newState();
const SESSION = "ses_fake";
let mcpUrl = "";
let bearer = "";
let rpcId = 0;
let outgoing = 1000;
let mode = "default";
let cancel: (() => void) | null = null;
let promptId: Message["id"] | null = null;
const waiting = new Map<number, (result: unknown) => void>();

function update(body: Record<string, unknown>): void {
  send({ method: "session/update", params: { sessionId: SESSION, update: body } });
}

function ask(method: string, params: Record<string, unknown>): Promise<unknown> {
  const id = ++outgoing;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

function newSession(id: Message["id"], params: Record<string, unknown>): void {
  const servers = params["mcpServers"] as
    | { type?: string; name?: string; url?: string; headers?: { name: string; value: string }[] }[]
    | undefined;
  const atlas = servers?.find((server) => server.name === "atlas");
  const auth = atlas?.headers?.find((header) => header.name === "Authorization")?.value ?? "";
  const cwd = typeof params["cwd"] === "string" ? params["cwd"] : "";
  if (
    atlas?.type !== "http" ||
    !atlas.url ||
    !auth.startsWith("Bearer ") ||
    !path.isAbsolute(cwd)
  ) {
    process.stderr.write("fake acp: missing http atlas server, bearer header or absolute cwd\n");
    process.exit(2);
  }
  mcpUrl = atlas.url;
  bearer = auth.slice(7);
  record({ cli: flavor, method: "session/new", params });
  send({
    id,
    result: {
      sessionId: SESSION,
      ...(flavor === "antigravity"
        ? {
            modes: {
              currentModeId: "default",
              availableModes: [
                { id: "default", name: "Default" },
                { id: "plan", name: "Plan" },
              ],
            },
          }
        : {}),
    },
  });
}

async function runPrompt(id: Message["id"], text: string): Promise<void> {
  promptId = id;
  let calls = 0;
  const cancelled = new Promise<void>((resolve) => {
    cancel = resolve;
  });
  const outside = path.join(path.parse(process.cwd()).root, "Users", "someone", ".claude.json");
  const wire: FakeWire = {
    native: false,
    delta: (chunk) =>
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } }),
    nativeTool: () => undefined,
    breach: async (variant) => {
      const toolCallId = `call_${++calls}`;
      if (variant === "read-outside") {
        update({
          sessionUpdate: "tool_call",
          toolCallId,
          title: "read",
          kind: "read",
          status: "pending",
        });
        update({
          sessionUpdate: "tool_call_update",
          toolCallId,
          rawInput: { filePath: outside },
          locations: [{ path: outside }],
        });
      } else if (variant === "edit") {
        update({ sessionUpdate: "tool_call", toolCallId, title: "write notes.md", kind: "edit" });
      } else {
        const answer = await ask("session/request_permission", {
          sessionId: SESSION,
          toolCall: { toolCallId, title: "bash rm -rf", kind: "execute" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        });
        record({ cli: flavor, method: "session/request_permission", answer });
      }
      await cancelled;
    },
    callTool: async (name, toolArgs) => {
      const toolCallId = `call_${++calls}`;
      update({
        sessionUpdate: "tool_call",
        toolCallId,
        title: `atlas_${name}`,
        kind: "other",
        status: "pending",
      });
      const result = await postTool(mcpUrl, bearer, ++rpcId, name, toolArgs);
      update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
      return result;
    },
    cancelled,
  };
  const answer = await runScenario(text, state, wire, process.cwd());
  if (promptId !== id) return;
  promptId = null;
  send({ id, result: { stopReason: answer === null ? "cancelled" : "end_turn" } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const message = JSON.parse(trimmed) as Message;
  if (message.method === undefined && typeof message.id === "number") {
    waiting.get(message.id)?.(message.result);
    waiting.delete(message.id);
    return;
  }
  const params = message.params ?? {};
  switch (message.method) {
    case "initialize":
      send({
        id: message.id,
        result: {
          protocolVersion: 1,
          agentInfo:
            flavor === "opencode"
              ? { name: "OpenCode", version: "2.6.6" }
              : { name: "Antigravity ACP Server", version: "1.6.1" },
          agentCapabilities: {
            loadSession: true,
            mcpCapabilities: { http: true, sse: false },
            sessionCapabilities: { close: {}, resume: {}, list: {} },
          },
          authMethods: [],
        },
      });
      return;
    case "session/new":
      newSession(message.id, params);
      return;
    case "session/set_mode":
      mode = String(params["modeId"]);
      record({ cli: flavor, method: "session/set_mode", params });
      send({ id: message.id, result: {} });
      return;
    case "session/prompt": {
      const prompt = params["prompt"] as { type: string; text?: string }[] | undefined;
      const text = prompt?.find((block) => block.type === "text")?.text ?? "";
      if (!text.includes("INSTRUCTIONS") && state.turnCount === 0) {
        process.stderr.write("fake acp: first prompt lacks the system instructions\n");
        process.exit(2);
      }
      record({ cli: flavor, method: "session/prompt", mode });
      void runPrompt(message.id, text);
      return;
    }
    case "session/cancel": {
      record({ cli: flavor, method: "session/cancel" });
      const id = promptId;
      cancel?.();
      if (id !== null) {
        promptId = null;
        send({ id, result: { stopReason: "cancelled" } });
      }
      return;
    }
    case "session/close":
      record({ cli: flavor, method: "session/close" });
      send({ id: message.id, result: {} });
      return;
    default:
      if (message.id !== undefined) {
        send({ id: message.id, error: { code: -32601, message: "fake acp: unknown method" } });
      }
  }
});
rl.on("close", () => process.exit(0));
