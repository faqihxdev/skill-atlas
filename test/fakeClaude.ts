/**
 * Stands in for Claude Code in `pnpm prove` and unit tests, speaking the persistent
 * `--input-format stream-json --output-format stream-json --include-partial-messages` protocol
 * and calling the real loopback MCP bridge over HTTP when asked to navigate or highlight.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { newState, postTool, record, runScenario, wait, type FakeWire } from "./fakeScenarios.ts";

const root = process.cwd();
const args = process.argv.slice(2);
const pids = process.env["FAKE_CLAUDE_PIDS"];
if (pids) fs.appendFileSync(pids, `${process.pid}\n`);

function flag(name: string): string | null {
  const at = args.indexOf(name);
  return at !== -1 ? (args[at + 1] ?? null) : null;
}

function readMcpUrl(): string | null {
  const raw = flag("--mcp-config");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { mcpServers?: { atlas?: { url?: string } } };
    return parsed.mcpServers?.atlas?.url ?? null;
  } catch {
    return null;
  }
}

const mcpUrl = readMcpUrl();
if (!mcpUrl || !flag("--system-prompt")) {
  process.stderr.write("fake claude: missing --mcp-config or --system-prompt\n");
  process.exit(2);
}
record({
  cli: "claude",
  cwd: root,
  addDirs: args.flatMap((arg, at) => (arg === "--add-dir" ? [args[at + 1]] : [])),
});

function emit(event: unknown): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

let toolCounter = 0;
function emitToolUse(name: string, input: unknown): void {
  emit({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: `toolu_${++toolCounter}`, name, input }],
    },
  });
}

const ALL_TOOLS = [
  "Glob",
  "Grep",
  "Read",
  ...[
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
    "list_files",
    "read_file",
    "search_files",
    "inspect_setup",
    "propose_config",
  ].map((name) => `mcp__atlas__${name}`),
];

const state = newState();
let rpcId = 0;

async function handleTurn(prompt: string): Promise<void> {
  emit({
    type: "system",
    subtype: "init",
    cwd: root,
    tools: ALL_TOOLS,
    mcp_servers: [{ name: "atlas", status: "connected" }],
    model: flag("--model"),
  });
  const wire: FakeWire = {
    native: true,
    delta: (text) =>
      emit({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      }),
    nativeTool: emitToolUse,
    breach: async () => {
      emitToolUse("Read", { file_path: path.join(path.dirname(root), ".claude.json") });
      await wait(5000);
    },
    callTool: async (name, toolArgs) => {
      emitToolUse(`mcp__atlas__${name}`, toolArgs);
      return postTool(mcpUrl ?? "", null, ++rpcId, name, toolArgs);
    },
    cancelled: new Promise(() => undefined),
  };
  const text = await runScenario(prompt, state, wire, root);
  if (text === null) return;
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: state.turnCount,
    result: text,
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  chain = chain.then(async () => {
    const parsed = JSON.parse(trimmed) as { message?: { content?: string } };
    const content = parsed.message?.content ?? "";
    await handleTurn(content);
  });
});
rl.on("close", () => {
  void chain.finally(() => process.exit(0));
});
