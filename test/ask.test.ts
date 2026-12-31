import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app/http.ts";
import { AtlasService } from "../src/server/app/service.ts";
import {
  claudeChatArgs,
  claudeSpawner,
  claudeToolCall,
  parseEvent,
  type ClaudeProcess,
  type ClaudeSpawner,
} from "../src/server/features/ask/adapters/claude.ts";
import type { AgentExit as ClaudeExit } from "../src/server/features/ask/adapters/types.ts";
import { acpArgs, acpToolCall, opencodeConfig } from "../src/server/features/ask/adapters/acp.ts";
import { codexArgs, codexThreadParams } from "../src/server/features/ask/adapters/codex.ts";
import {
  acpFlag,
  backendInfo,
  detectBackends,
  parseVersion,
  resolveCommand,
} from "../src/server/features/ask/adapters/detect.ts";
import { createBackends } from "../src/server/features/ask/adapters/registry.ts";
import { unwrapShim } from "../src/server/features/ask/adapters/spawn.ts";
import { AskError, redact, type AskConfig } from "../src/server/features/ask/ask.ts";
import {
  applyChanges,
  ProposalRegistry,
  unsafeRoot,
  validateProposal,
} from "../src/server/features/ask/setup.ts";
import {
  buildTurnPrompt,
  CHAT_SYSTEM_PROMPT,
  keywords,
} from "../src/server/features/ask/context.ts";
import { LinkChecker } from "../src/server/features/ask/links.ts";
import {
  bridgeToolName,
  CLAUDE_BRIDGE_TOOLS,
  executeFileTool,
  executeUiTool,
  startMcpBridge,
} from "../src/server/features/ask/mcpBridge.ts";
import { ToolPolicy } from "../src/server/features/ask/policy.ts";
import {
  chatBackendsSchema,
  chatModelsSchema,
  chatResultSchema,
  type AgentBackendId,
  type ChatAction,
  type ChatDelta,
  type ChatHistoryEntry,
  type ChatStatus,
  type ChatUiState,
} from "../src/shared/atlas.ts";
import { atlasHref, parseAtlasHref } from "../src/shared/atlasLinks.ts";
import { API_PORT } from "../src/shared/ports.ts";
import { createFixture, SECRETS, type Fixture } from "./fixture.ts";

const HOST = `127.0.0.1:${API_PORT}`;
const FAKE = path.join(import.meta.dirname, "fakeClaude.ts");

interface SpawnRecord {
  args: string[];
  cwd: string;
  sent: string[];
  closed: boolean;
}

type TurnHandler = (
  content: string,
  emit: (line: string) => void,
  exit: (result: ClaudeExit) => void,
  record: SpawnRecord,
) => void;

let fixture: Fixture;
let service: AtlasService;
let app: ReturnType<typeof createApp>;
let spawns: SpawnRecord[] = [];
let onTurn: TurnHandler;

function event(value: unknown): string {
  return JSON.stringify(value);
}

function toolUse(name: string, input: unknown): string {
  return event({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name, input }] },
  });
}

const INIT = event({
  type: "system",
  subtype: "init",
  tools: ["Glob", "Grep", "Read", ...CLAUDE_BRIDGE_TOOLS],
});

function deltaLine(text: string): string {
  return event({
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
  });
}

function resultLine(answer: string): string {
  return event({
    type: "result",
    subtype: "success",
    is_error: false,
    result: answer,
  });
}

function replies(answer: string): TurnHandler {
  return (_content, emit) => {
    emit(INIT);
    emit("not json");
    emit(deltaLine(answer));
    emit(resultLine(answer));
  };
}

const hangs: TurnHandler = (_content, emit) => {
  emit(INIT);
};

const stubSpawner: ClaudeSpawner = async (options) => {
  const record: SpawnRecord = { args: options.args, cwd: options.cwd, sent: [], closed: false };
  spawns.push(record);
  let resolveExit!: (exit: ClaudeExit) => void;
  const exited = new Promise<ClaudeExit>((resolve) => {
    resolveExit = resolve;
  });
  const finish = (result: ClaudeExit) => {
    if (record.closed) return;
    record.closed = true;
    resolveExit(result);
  };
  const proc: ClaudeProcess = {
    send: (content) => {
      record.sent.push(content);
      queueMicrotask(() => {
        if (!record.closed) onTurn(content, options.onLine, finish, record);
      });
    },
    close: () => finish({ code: null, stderr: "" }),
    exited,
  };
  return proc;
};

const config: AskConfig = { spawner: stubSpawner, model: "test-model", timeoutMs: 2000 };

/** Everything the server logs as an error, kept out of the test output and checked for tokens. */
const logged: string[] = [];

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    logged.push(parts.map(String).join(" "));
  });
  fixture = await createFixture();
  service = new AtlasService(fixture.roots, { ask: config });
  await service.start();
  app = createApp(service, null);
});

afterEach(async () => {
  await service.close();
});

afterAll(async () => {
  vi.restoreAllMocks();
  await fixture.remove();
});

beforeEach(() => {
  spawns = [];
  onTurn = replies("Fine.");
});

function postChat(body: unknown, headers: Record<string, string> = {}) {
  return app.request("/api/chat", {
    method: "POST",
    headers: { host: HOST, "content-type": "application/json", "x-skill-atlas": "1", ...headers },
    body: JSON.stringify(body),
  });
}

function frames(text: string): { event: string; data: unknown }[] {
  return text
    .split("\n\n")
    .filter((frame) => frame.trim())
    .map((frame) => {
      const lines = frame.split("\n");
      const name = lines.find((line) => line.startsWith("event: "))?.slice(7) ?? "";
      const data = lines
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice(6))
        .join("\n");
      return { event: name, data: JSON.parse(data) as unknown };
    });
}

function sendChat(
  message: string,
  options: {
    sessionId?: string;
    uiState?: ChatUiState;
    signal?: AbortSignal;
    on?: AtlasService;
    backend?: AgentBackendId;
    model?: string;
    history?: ChatHistoryEntry[];
  } = {},
) {
  const statuses: ChatStatus[] = [];
  const deltas: ChatDelta[] = [];
  const actions: ChatAction[] = [];
  const sessions: string[] = [];
  const target = options.on ?? service;
  const done = target.chat(
    {
      message,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.uiState ? { uiState: options.uiState } : {}),
      ...(options.backend ? { backend: options.backend } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.history ? { history: options.history } : {}),
    },
    {
      signal: options.signal ?? new AbortController().signal,
      onSession: (id) => sessions.push(id),
      onStatus: (status) => statuses.push(status),
      onDelta: (delta) => deltas.push(delta),
      onAction: (action) => actions.push(action),
    },
  );
  return { statuses, deltas, actions, sessions, done };
}

function firstSpawn(): SpawnRecord {
  const record = spawns[0];
  if (!record) throw new Error("Claude was not started");
  return record;
}

/** The manifest's blocks: a node's line, then its indented lines. */
function blocks(prompt: string): string[] {
  const atlas = prompt.slice(prompt.indexOf("ATLAS ("), prompt.indexOf("\n\nPLACES TO START"));
  return atlas.split(/\n(?! )/).slice(1);
}

describe("chat with Claude", () => {
  it("starts Claude read-only in ~/.agents with the atlas, loopback MCP config and no secrets", async () => {
    const result = await sendChat("where is the guide?").done;
    const spawn = firstSpawn();
    const prompt = spawn.sent[0] ?? "";
    expect(spawn.cwd).toBe(fixture.roots.agentsRoot);
    expect(prompt).toContain('skill:alpha | skill "alpha", group Coding workflow / Build');
    expect(prompt).toContain("folder skills/alpha");
    expect(prompt).toContain("files: SKILL.md (");
    expect(prompt).toMatch(/links to: .*mcp:demo_mcp/);
    expect(prompt).toMatch(/warning: .+ at SKILL\.md:11/);
    expect(prompt).toContain("PLACES TO START");
    expect(prompt).toContain("skill:alpha / references/guide.md:1: # Guide");
    expect(prompt.trimEnd().endsWith("USER\nwhere is the guide?")).toBe(true);
    for (const secret of SECRETS) expect(prompt).not.toContain(secret);

    const flag = (name: string) => spawn.args[spawn.args.indexOf(name) + 1];
    expect(spawn.args.slice(0, 3)).toEqual(["-p", "--restricted", "--strict-mcp-config"]);
    expect(spawn.args).toEqual(
      expect.arrayContaining([
        "--no-session-persistence",
        "--include-partial-messages",
        "--verbose",
      ]),
    );
    expect(flag("--permission-mode")).toBe("dontAsk");
    expect(flag("--tools")).toBe("Read,Glob,Grep");
    expect(flag("--allowedTools")).toContain("mcp__atlas__open_file");
    expect(flag("--model")).toBe("test-model");
    expect(flag("--effort")).toBe("low");
    expect(flag("--input-format")).toBe("stream-json");
    expect(flag("--output-format")).toBe("stream-json");
    expect(flag("--system-prompt")).toBe(CHAT_SYSTEM_PROMPT);
    expect(JSON.parse(flag("--mcp-config") ?? "")).toMatchObject({
      mcpServers: {
        atlas: { type: "http", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) },
      },
    });
    expect(result.sessionId).toMatch(/^[a-zA-Z0-9_-]{8,64}$/);
  });

  it("reuses one persistent process across follow-up turns without repeating the manifest", async () => {
    const first = await sendChat("where is the guide?").done;
    expect(spawns).toHaveLength(1);
    const second = await sendChat("tell me more", { sessionId: first.sessionId }).done;
    expect(spawns).toHaveLength(1);
    expect(second.sessionId).toBe(first.sessionId);
    expect(firstSpawn().sent).toHaveLength(2);
    expect(firstSpawn().sent[0]).toContain("ATLAS (");
    expect(firstSpawn().sent[1]).not.toContain("ATLAS (");
    expect(firstSpawn().sent[1]).toContain("USER\ntell me more");
  });

  it("skips manifest re-send after an unchanged rescan and re-sends after a dismissal change", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-atlas-ask-"));
    const svc = new AtlasService({ ...fixture.roots, dataDir }, { ask: config });
    await svc.start();
    try {
      const turn1 = await sendChat("where is the guide?", { on: svc }).done;
      expect(spawns).toHaveLength(1);
      expect(firstSpawn().sent[0]).toContain("ATLAS (");

      // Unchanged rescan updates scannedAt without bumping contentVersion.
      await svc.refresh();
      await sendChat("still the same?", { sessionId: turn1.sessionId, on: svc }).done;
      expect(spawns).toHaveLength(1);
      expect(firstSpawn().sent[1]).not.toContain("ATLAS (");
      expect(firstSpawn().sent[1]).not.toContain("ATLAS UPDATED");

      // Dismissing an open finding updates contentVersion and triggers an updated manifest.
      const target = svc.atlas().findings.find((f) => !f.dismissed);
      expect(target).toBeDefined();
      await svc.setDismissed(target!.id, true);
      await sendChat("what changed?", { sessionId: turn1.sessionId, on: svc }).done;
      expect(spawns).toHaveLength(1);
      expect(firstSpawn().sent[2]).toContain("ATLAS UPDATED");
      expect(firstSpawn().sent[2]).not.toContain(
        `${target!.severity}: ${target!.title}${target!.file ? ` at ${target!.file}${target!.line ? `:${target!.line}` : ""}` : ""}`,
      );
    } finally {
      await svc.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("invalidates the cached manifest when findings change or are mutated in place", () => {
    const atlas = service.atlas();
    const firstFinding = atlas.findings[0];
    expect(firstFinding).toBeDefined();
    const findings = atlas.findings.map((finding) => ({ ...finding }));
    const sources = {
      generatedAt: atlas.generatedAt,
      nodes: atlas.nodes,
      edges: atlas.edges,
      findings,
      files: [],
      search: () => ({ hits: [], truncated: false }),
      agentsRoot: fixture.roots.agentsRoot,
    };

    const before = buildTurnPrompt({ sources, message: "check", includeManifest: true });
    expect(before).toContain(firstFinding!.title);

    // Mutating dismissed in place invalidates the manifest cache immediately.
    findings[0]!.dismissed = true;
    const afterMute = buildTurnPrompt({ sources, message: "check", includeManifest: true });
    expect(afterMute).not.toBe(before);

    // Passing a fresh findings array with a new entry on the same nodes array invalidates too.
    const added = {
      ...firstFinding!,
      id: "ffffffffffff",
      title: "Brand new unique finding marker",
      dismissed: false,
    };
    const afterAdd = buildTurnPrompt({
      sources: { ...sources, findings: [...findings, added] },
      message: "check",
      includeManifest: true,
    });
    expect(afterAdd).toContain("Brand new unique finding marker");
  });

  it("keeps the manifest lean: providers list no skills, files carry their headings", async () => {
    await sendChat("what loads alpha?").done;
    const prompt = firstSpawn().sent[0] ?? "";
    const providers = blocks(prompt).filter((block) => block.includes('| provider "'));
    expect(providers.length).toBeGreaterThan(0);
    for (const block of providers) expect(block).not.toMatch(/skill:/);
    expect(providers.join("\n")).toMatch(/links to: .*doc:AGENTS\.md \(loads\)/);
    const alpha = blocks(prompt).find((block) => block.startsWith("skill:alpha |")) ?? "";
    expect(alpha).toMatch(/providers: .*claude/);
    expect(alpha).toMatch(/references\/guide\.md \(\d+ lines: Guide\)/);
    expect(alpha).not.toMatch(/SKILL\.md \(\d+ lines: /);

    const atlas = service.atlas();
    const sources = {
      generatedAt: atlas.generatedAt,
      nodes: atlas.nodes,
      findings: [],
      files: [],
      search: () => ({ hits: [], truncated: false }),
      agentsRoot: fixture.roots.agentsRoot,
    };
    const skills = atlas.nodes.filter((node) => node.kind === "skill");
    const fanOut = atlas.nodes
      .filter((node) => node.kind === "provider")
      .flatMap((provider) =>
        skills.map((skill) => ({
          id: `${provider.id}>${skill.id}`,
          source: provider.id,
          target: skill.id,
          kind: "loads" as const,
          sourceFile: null,
          targetFile: null,
          explicit: true,
          evidence: [],
        })),
      );
    expect(
      buildTurnPrompt({
        sources: { ...sources, edges: [...atlas.edges, ...fanOut] },
        message: "q",
        includeManifest: true,
      }),
    ).toBe(
      buildTurnPrompt({
        sources: { ...sources, edges: atlas.edges },
        message: "q",
        includeManifest: true,
      }),
    );
  });

  it("streams native file steps and partial text deltas; bridge tools report their own steps", async () => {
    const root = fixture.roots.agentsRoot;
    onTurn = (_content, emit) => {
      emit(INIT);
      emit(toolUse("Grep", { pattern: "guide", path: path.join(root, "skills") }));
      emit(toolUse("Glob", { pattern: "**/SKILL.md" }));
      emit(toolUse("Grep", { pattern: fixture.home.replaceAll("\\", "\\\\") }));
      emit(
        toolUse("Read", {
          file_path: path.join(root, "skills", "alpha", "references", "guide.md"),
        }),
      );
      emit(
        toolUse("mcp__atlas__open_file", { nodeId: "skill:alpha", path: "references/guide.md" }),
      );
      emit(deltaLine("Part 1 "));
      emit(deltaLine("Part 2."));
      emit(resultLine("Part 1 Part 2."));
    };
    const { statuses, deltas, done } = sendChat("where is the guide?");
    const result = await done;
    expect(statuses).toEqual([
      { text: "Reading the atlas", steps: 0 },
      { text: "Searching for “guide” in skills", steps: 1 },
      { text: "Listing **/SKILL.md", steps: 2 },
      { text: "Searching for “~”", steps: 3 },
      { text: "Reading skills/alpha/references/guide.md", steps: 4 },
    ]);
    expect(deltas.map((d) => d.text)).toEqual(["Part 1 ", "Part 2."]);
    expect(result.answer).toBe("Part 1 Part 2.");
    expect(result.steps).toHaveLength(4);
  });

  it("executes read-only UI MCP tools with validation and emits typed actions", () => {
    const atlas = service.atlas();
    const emitted: ChatAction[] = [];
    const ctx = {
      sources: {
        generatedAt: atlas.generatedAt,
        nodes: atlas.nodes,
        edges: atlas.edges,
        findings: atlas.findings,
        files: [
          {
            nodeId: "skill:alpha",
            nodeName: "alpha",
            nodeKind: "skill" as const,
            path: "references/guide.md",
            kind: "reference" as const,
            text: "# Guide\n\nBack to [the skill](../SKILL.md).\n",
          },
        ],
        search: (q: string) => service.search(q),
        agentsRoot: fixture.roots.agentsRoot,
      },
      uiState: {
        selectedId: "skill:alpha",
        tab: "read" as const,
        openFile: { path: "SKILL.md", line: 10 },
        lens: null,
        highlight: "all" as const,
        highlightedNodeIds: [],
        findingFilter: "all" as const,
        foldedGroups: [],
      },
      onAction: (action: ChatAction) => emitted.push(action),
    };

    expect(executeUiTool("get_ui_state", {}, ctx).content[0]?.text).toContain(
      '"selectedId":"skill:alpha"',
    );
    expect(executeUiTool("open_node", { nodeId: "skill:nope" }, ctx).isError).toBe(true);
    expect(
      executeUiTool("open_node", { nodeId: "skill:alpha", tab: "findings" }, ctx).isError,
    ).toBeUndefined();
    expect(
      executeUiTool(
        "open_file",
        { nodeId: "skill:alpha", path: "references/guide.md", section: "guide" },
        ctx,
      ).isError,
    ).toBeUndefined();
    expect(
      executeUiTool(
        "highlight_nodes",
        { nodeIds: ["skill:alpha", "skill:ghost"], label: "Matches" },
        ctx,
      ).isError,
    ).toBeUndefined();
    expect(executeUiTool("set_lens", { provider: "claude" }, ctx).isError).toBeUndefined();
    expect(
      executeUiTool("set_group_folded", { group: "Research", folded: true }, ctx).isError,
    ).toBeUndefined();
    expect(executeUiTool("open_summary", { severity: "warning" }, ctx).isError).toBeUndefined();
    expect(executeUiTool("fit_map", {}, ctx).isError).toBeUndefined();

    expect(emitted).toEqual([
      {
        type: "select_node",
        nodeId: "skill:alpha",
        nodeName: "alpha",
        nodeKind: "skill",
        tab: "findings",
        label: "Open alpha (findings)",
      },
      {
        type: "open_file",
        nodeId: "skill:alpha",
        nodeName: "alpha",
        nodeKind: "skill",
        path: "references/guide.md",
        line: 1,
        label: "alpha / references/guide.md:1",
      },
      {
        type: "highlight_nodes",
        nodeIds: ["skill:alpha"],
        label: "Matches",
      },
      {
        type: "set_lens",
        provider: "claude",
        label: "Lens: Claude Code",
      },
      {
        type: "set_group_folded",
        groupId: "group:research",
        folded: true,
        label: "Fold Research",
      },
      {
        type: "open_summary",
        severity: "warning",
        label: "Findings summary (warnings)",
      },
      {
        type: "fit_map",
        label: "Fit map",
      },
    ]);
  });

  it("knows when a tool call names a place outside ~/.agents", () => {
    const root = fixture.roots.agentsRoot;
    const outside = [
      { name: "Read", input: { file_path: path.join(fixture.home, ".claude.json") } },
      { name: "Read", input: { file_path: "../.claude.json" } },
      { name: "Read", input: { file_path: "skills/../../.codex/config.toml" } },
      { name: "Read", input: { file_path: "~/.ssh/id_rsa" } },
      { name: "Read", input: { file_path: "$HOME/.codex/config.toml" } },
      { name: "Read", input: { file_path: "${env:USERPROFILE}/x" } },
      { name: "Read", input: { file_path: "%USERPROFILE%\\.codex\\config.toml" } },
      { name: "Glob", input: { pattern: "../**/*.json" } },
      { name: "Glob", input: { pattern: "{..,skills}/**" } },
      { name: "Glob", input: { pattern: "~/**" } },
      { name: "Grep", input: { pattern: "token", path: fixture.home } },
      ...(process.platform === "win32"
        ? [
            { name: "Read", input: { file_path: "\\\\server\\share\\x" } },
            { name: "Read", input: { file_path: "D:secret.txt" } },
            { name: "Read", input: { file_path: "\\Users" } },
          ]
        : []),
    ];
    const policy = new ToolPolicy([root]);
    const stepText = (use: { name: string; input: Record<string, unknown> }) =>
      policy.check(claudeToolCall(use));
    expect(outside.filter((use) => stepText(use) !== null)).toEqual([]);

    const inside = [
      { name: "Read", input: { file_path: "AGENTS.md" } },
      { name: "Read", input: { file_path: path.join(root, "skills", "alpha", "SKILL.md") } },
      { name: "Glob", input: { pattern: "skills/**/*.md" } },
      { name: "Grep", input: { pattern: "guide", path: "skills", glob: "**/*.md" } },
    ];
    expect(inside.filter((use) => stepText(use) === null)).toEqual([]);
    expect(stepText({ name: "Bash", input: { command: "ls" } })).toBeNull();
    expect(stepText({ name: "mcp__atlas__read_file", input: {} })).toBeNull();
  });

  it("stops a session whose tool reaches outside ~/.agents or offers a disallowed tool", async () => {
    onTurn = (_content, emit) => {
      emit(INIT);
      emit(toolUse("Read", { file_path: path.join(fixture.home, ".claude.json") }));
    };
    await expect(sendChat("anything").done).rejects.toThrow(/outside ~\/\.agents/);
    expect(firstSpawn().closed).toBe(true);
    expect(logged.some((line) => line.includes("error ask-outside"))).toBe(true);

    onTurn = (_content, emit) => {
      emit(event({ type: "system", subtype: "init", tools: ["Read", "Bash"] }));
    };
    await expect(sendChat("anything").done).rejects.toThrow(/outside ~\/\.agents/);

    onTurn = (_content, emit) => {
      emit(INIT);
      emit(toolUse("Bash", { command: "echo hi" }));
    };
    await expect(sendChat("anything").done).rejects.toThrow(/outside ~\/\.agents/);
    expect(spawns.every((spawn) => spawn.closed)).toBe(true);
  });

  it("checks links, resolves #section anchors to lines, and strips paths outside the atlas", async () => {
    onTurn = replies(
      "See [alpha](atlas:skill:alpha), [guide heading](atlas:skill:alpha/references/guide.md#guide), [Ghost](atlas:skill:ghost), [far](atlas:skill:alpha/SKILL.md#L999), [web](https://example.com/x) and [disk](C:/Users/x/secret.md).",
    );
    const result = await sendChat("links").done;
    expect(result.answer).toBe(
      "See [alpha](atlas:skill:alpha), [guide heading](atlas:skill:alpha/references/guide.md#L1), [Ghost](atlas:skill:ghost), [far](atlas:skill:alpha/SKILL.md), [web](https://example.com/x) and disk.",
    );
  });

  it("keeps links to nodes that are gone, but never a path on disk behind the atlas scheme", () => {
    const checker = new LinkChecker(service.atlas().nodes);
    expect(
      checker.answer(
        "[Ghost](atlas:skill:ghost/SKILL.md#L3), [old](<atlas:doc:notes/old (1).md>) and <atlas:mcp:gone>",
      ),
    ).toBe(
      "[Ghost](atlas:skill:ghost/SKILL.md#L3), [old](atlas:doc:notes/old%20%281%29.md) and [mcp:gone](atlas:mcp:gone)",
    );
    expect(checker.answer("[Ghost][1]\n\n[1]: atlas:skill:ghost")).toBe(
      "[Ghost][1]\n\n[1]: atlas:skill:ghost",
    );
    expect(checker.answer("[Ghost](atlas:skill:ghost#C:/Users/x/secret.md)")).toBe(
      "[Ghost](atlas:skill:ghost)",
    );
    const places = [
      "C:/Users/x/secret.md",
      "C:secret.md",
      "/etc/passwd",
      "//server/share/x",
      "~/.ssh/id_rsa",
      ".ssh/id_rsa",
      ".codex/config.toml",
      "etc/passwd",
      "$HOME/.ssh/id_rsa",
      "%USERPROFILE%/.claude.json",
      "file:///C:/Users/x/secret.md",
      "doc:C:/Users/x/secret.md",
      "doc:C%3A%5CUsers%5Cx%5Csecret.md",
      "doc:/etc/passwd",
      "doc:%2Fetc%2Fpasswd",
      "doc:~/.ssh/id_rsa",
      "doc:../.codex/config.toml",
      "skill:ghost/C:/Users/x/secret.md",
      "skill:ghost//server/share/x",
      "skill:ghost/../../.claude.json",
      "skill:ghost\\..\\..\\.claude.json",
    ];
    const inline = places.map((place) => checker.answer(`[disk](<atlas:${place}>)`));
    expect(inline).toEqual(places.map(() => "disk"));
    const defined = places.map((place) => checker.answer(`[disk][1]\n\n[1]: atlas:${place}`));
    expect(defined).toEqual(places.map(() => "[disk][1]\n\n"));
  });

  it("reads node IDs with slashes and #section fragments in atlas links", () => {
    const known = new Set(["doc:notes/a b.md", "skill:alpha"]);
    expect(parseAtlasHref("atlas:doc:notes/a%20b.md#L4", (id) => known.has(id))).toEqual({
      nodeId: "doc:notes/a b.md",
      path: null,
      line: 4,
    });
    expect(
      parseAtlasHref("atlas:skill:alpha/references/guide.md#usage", (id) => known.has(id)),
    ).toEqual({
      nodeId: "skill:alpha",
      path: "references/guide.md",
      line: null,
      section: "usage",
    });
    const odd = { nodeId: "doc:notes/c#1 (x).md", path: null, line: 2 };
    expect(parseAtlasHref(atlasHref(odd), (id) => id === odd.nodeId)).toEqual(odd);
    const checker = new LinkChecker(service.atlas().nodes);
    expect(checker.answer("[x][2]\n\n[2]: javascript:alert(1)")).toBe("[x][2]\n\n");
  });

  it("talks to fakeClaude over stream-json and invokes real loopback MCP tools across turns", async () => {
    const real = new AtlasService(fixture.roots, {
      ask: { ...config, spawner: claudeSpawner({ SKILL_ATLAS_CLAUDE: FAKE }) },
    });
    await real.start();
    try {
      const turn1 = sendChat("where is the guide?", { on: real });
      const res1 = await turn1.done;
      expect(turn1.deltas.length).toBeGreaterThanOrEqual(2);
      expect(res1.answer).toContain("[the guide](atlas:skill:alpha/references/guide.md#L1)");

      const turn2 = sendChat("open the guide and highlight alpha", {
        sessionId: res1.sessionId,
        on: real,
      });
      const res2 = await turn2.done;
      expect(res2.sessionId).toBe(res1.sessionId);
      expect(res2.actions.map((a) => a.type)).toEqual(["open_file", "highlight_nodes"]);
      expect(res2.actions[0]).toMatchObject({
        type: "open_file",
        nodeId: "skill:alpha",
        path: "references/guide.md",
        line: 1,
      });

      const turn3 = sendChat("what am i viewing?", {
        sessionId: res1.sessionId,
        uiState: {
          selectedId: "skill:alpha",
          tab: "read",
          openFile: { path: "references/guide.md", line: 1 },
          lens: null,
          highlight: "all",
          highlightedNodeIds: ["skill:alpha"],
          findingFilter: "all",
          foldedGroups: [],
        },
        on: real,
      });
      const res3 = await turn3.done;
      expect(res3.answer).toContain("Follow-up #3");
      expect(res3.answer).toContain("references/guide.md");
    } finally {
      await real.close();
    }
  });

  it("kills Claude on cancel or timeout and seamlessly respawns with prior history on the next turn", async () => {
    const first = await sendChat("first question").done;
    onTurn = hangs;
    const controller = new AbortController();
    const pending = sendChat("slow question", {
      sessionId: first.sessionId,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await expect(pending.done).rejects.toThrow("The message was cancelled.");
    expect(firstSpawn().closed).toBe(true);

    onTurn = replies("Recovered cleanly.");
    const resumed = await sendChat("try again", { sessionId: first.sessionId }).done;
    expect(spawns).toHaveLength(2);
    expect(spawns[1]?.sent[0]).toContain("PREVIOUS CONVERSATION");
    expect(spawns[1]?.sent[0]).toContain("first question");
    expect(resumed.answer).toBe("Recovered cleanly.");

    const quick = new AtlasService(fixture.roots, { ask: { ...config, timeoutMs: 50 } });
    await quick.start();
    onTurn = hangs;
    try {
      await expect(sendChat("anything", { on: quick }).done).rejects.toThrow(/longer than 0.05 s/);
    } finally {
      await quick.close();
    }
  });

  it("explains a missing CLI, and finds it in ~/.local/bin when PATH lacks it", async () => {
    const empty = path.join(fixture.home, "empty-home");
    const withSpawner = async (spawner: ClaudeSpawner) => {
      const other = new AtlasService(fixture.roots, { ask: { ...config, spawner } });
      await other.start();
      try {
        return await sendChat("anything", { on: other }).done;
      } finally {
        await other.close();
      }
    };
    await fs.mkdir(empty, { recursive: true });
    const home = { PATH: empty, USERPROFILE: empty, HOME: empty };
    await expect(
      withSpawner(claudeSpawner({ SKILL_ATLAS_CLAUDE: path.join(empty, "no-claude.exe") })),
    ).rejects.toThrow(/Claude Code was not found/);
    await expect(withSpawner(claudeSpawner(home))).rejects.toThrow(/Claude Code was not found/);
  });

  it("keeps Claude failures in the log with tokens redacted", async () => {
    onTurn = (_content, _emit, exit) => {
      exit({ code: 1, stderr: "auth failed for token SECRET-ENV-456" });
    };
    const error = await sendChat("anything").done.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AskError);
    expect((error as Error).message).toBe(
      "Claude stopped before answering. The server log says why.",
    );
    expect(logged.some((line) => line.includes("error ask-claude"))).toBe(true);
    for (const secret of SECRETS) expect(logged.join("\n")).not.toContain(secret);
    expect(redact('config line key = "SECRET-ARG-123"')).not.toContain("SECRET-ARG-123");
    expect(parseEvent(INIT)).toMatchObject({ type: "system", subtype: "init" });
    expect(parseEvent("not json")).toBeNull();
    expect(keywords("Which skills handle the browser bridge?")).toEqual([
      "handle",
      "browser",
      "bridge",
    ]);
    expect(claudeChatArgs("m", "{}", "sys")).toContain("--restricted");
  });
});

describe("POST /api/chat and DELETE /api/chat/:id", () => {
  it("refuses requests without the app header or with invalid messages", async () => {
    expect((await postChat({ message: "hello" }, { "x-skill-atlas": "0" })).status).toBe(403);
    expect((await postChat({ message: "hello" }, { origin: "http://evil.example" })).status).toBe(
      403,
    );
    expect((await postChat({ message: "" })).status).toBe(400);
    expect((await postChat({ message: "a".repeat(2001) })).status).toBe(400);
    expect((await postChat({})).status).toBe(400);
    expect(spawns).toHaveLength(0);
  });

  it("streams session, status, delta and result events, then closes via DELETE", async () => {
    onTurn = (_content, emit) => {
      emit(INIT);
      emit(toolUse("Grep", { pattern: "alpha", path: "skills" }));
      emit(deltaLine("[alpha](atlas:skill:alpha)"));
      emit(resultLine("[alpha](atlas:skill:alpha)"));
    };
    const response = await postChat({ message: "  what is alpha?  " });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const list = frames(await response.text());
    expect(list.map((frame) => frame.event)).toEqual([
      "session",
      "status",
      "status",
      "delta",
      "result",
    ]);
    const result = chatResultSchema.parse(list.at(-1)?.data);
    expect(result.answer).toBe("[alpha](atlas:skill:alpha)");
    expect(result.model).toBe("test-model");

    const del = await app.request(`/api/chat/${result.sessionId}`, {
      method: "DELETE",
      headers: { host: HOST, "x-skill-atlas": "1" },
    });
    expect(del.status).toBe(200);
    expect(firstSpawn().closed).toBe(true);
  });

  it("ignores late output from a killed process and supersedes a running turn cleanly", async () => {
    let firstEmit: ((line: string) => void) | null = null;
    let firstClosed = false;
    let spawnCount = 0;
    const delayedKillSpawner: ClaudeSpawner = async (options) => {
      spawnCount += 1;
      const num = spawnCount;
      let resolveExit!: (exit: ClaudeExit) => void;
      const exited = new Promise<ClaudeExit>((resolve) => {
        resolveExit = resolve;
      });
      if (num === 1) firstEmit = options.onLine;
      return {
        send: (content) => {
          queueMicrotask(() => {
            options.onLine(INIT);
            if (num >= 2) {
              // Simulate the old killed child still flushing buffered stdout during turn 2.
              firstEmit?.(deltaLine("STALE-FROM-FIRST"));
              firstEmit?.(resultLine("STALE-ANSWER-FROM-FIRST"));
              const answer = content.includes("SECOND") ? "CLEAN-SECOND" : "CLEAN-THIRD";
              options.onLine(deltaLine(answer));
              options.onLine(resultLine(answer));
            }
          });
        },
        close: () => {
          if (num === 1) firstClosed = true;
          setTimeout(() => resolveExit({ code: null, stderr: "" }), 20);
        },
        exited,
      };
    };

    const isolated = new AtlasService(fixture.roots, {
      ask: { ...config, spawner: delayedKillSpawner },
    });
    await isolated.start();
    try {
      const first = sendChat("FIRST", { on: isolated });
      await new Promise((resolve) => setTimeout(resolve, 15));
      const sid = first.sessions[0] ?? "";
      expect(sid).toBeTruthy();

      // Send SECOND on the same session while FIRST is still active (simulates rapid stop/send).
      const second = sendChat("SECOND", { sessionId: sid, on: isolated });
      await expect(first.done).rejects.toThrow("The message was cancelled.");
      const res2 = await second.done;
      expect(firstClosed).toBe(true);
      expect(second.deltas.map((d) => d.text).join("")).toBe("CLEAN-SECOND");
      expect(res2.answer).toBe("CLEAN-SECOND");

      const res3 = await sendChat("THIRD", { sessionId: sid, on: isolated }).done;
      expect(res3.answer).toBe("CLEAN-THIRD");
    } finally {
      await isolated.close();
    }
  });

  it("closes a process spawned after closeSession and keeps history across idle sweeps", async () => {
    let spawnedProcClosed = false;
    let resolveSpawn!: () => void;
    const slowSpawner: ClaudeSpawner = async (options) => {
      await new Promise<void>((resolve) => {
        resolveSpawn = resolve;
      });
      let resolveExit!: (exit: ClaudeExit) => void;
      const exited = new Promise<ClaudeExit>((resolve) => {
        resolveExit = resolve;
      });
      return {
        send: () => {
          options.onLine(INIT);
          options.onLine(resultLine("unexpected"));
        },
        close: () => {
          spawnedProcClosed = true;
          resolveExit({ code: null, stderr: "" });
        },
        exited,
      };
    };

    const slowSvc = new AtlasService(fixture.roots, { ask: { ...config, spawner: slowSpawner } });
    await slowSvc.start();
    try {
      const pending = sendChat("hello", { on: slowSvc });
      await new Promise((resolve) => setTimeout(resolve, 15));
      const sid = pending.sessions[0];
      expect(sid).toBeTruthy();
      const closing = slowSvc.closeChatSession(sid ?? "");
      resolveSpawn();
      await expect(pending.done).rejects.toThrow("The chat session was closed.");
      await closing;
      expect(spawnedProcClosed).toBe(true);
    } finally {
      await slowSvc.close();
    }

    // Idle sweep releases the warm process without forgetting conversation history.
    const idleSvc = new AtlasService(fixture.roots, {
      ask: { ...config, idleTtlMs: 40 },
    });
    await idleSvc.start();
    try {
      spawns = [];
      onTurn = replies("Remembered.");
      const t1 = await sendChat("first fact", { on: idleSvc }).done;
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(spawns[0]?.closed).toBe(true);

      const t2 = await sendChat("follow up", { sessionId: t1.sessionId, on: idleSvc }).done;
      expect(spawns).toHaveLength(2);
      expect(spawns[1]?.sent[0]).toContain("PREVIOUS CONVERSATION");
      expect(spawns[1]?.sent[0]).toContain("first fact");
      expect(t2.answer).toBe("Remembered.");
    } finally {
      await idleSvc.close();
    }
  });

  it("seeds a fresh session from client-supplied history after an Undo restore", async () => {
    onTurn = replies("Restored follow-up.");
    const res = await postChat({
      message: "what did we talk about?",
      history: [
        { role: "user", text: "tell me about alpha" },
        { role: "assistant", text: "Alpha links to guide.md." },
      ],
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("Restored follow-up.");
    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.sent[0]).toContain("PREVIOUS CONVERSATION");
    expect(spawns[0]?.sent[0]).toContain("tell me about alpha");
    expect(spawns[0]?.sent[0]).toContain("Alpha links to guide.md.");
  });

  it("rejects foreign Host, Origin and non-JSON requests on the loopback MCP bridge", async () => {
    const bridge = await startMcpBridge();
    try {
      const parsed = new URL(bridge.url);
      const { default: http } = await import("node:http");
      const rawPost = (headers: Record<string, string>) =>
        new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port: Number(parsed.port),
              path: parsed.pathname,
              method: "POST",
              headers,
            },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on("error", reject);
          req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
        });

      expect(await rawPost({ host: "evil.example", "content-type": "application/json" })).toBe(403);
      expect(
        await rawPost({
          host: parsed.host,
          origin: "http://evil.example",
          "content-type": "application/json",
        }),
      ).toBe(403);
      expect(await rawPost({ host: parsed.host, "content-type": "text/plain" })).toBe(415);
      expect(await rawPost({ host: parsed.host, "content-type": "application/json" })).toBe(200);
    } finally {
      await bridge.close();
    }
  });

  it("turns away a third concurrent chat while two run", async () => {
    onTurn = hangs;
    const first = new AbortController();
    const second = new AbortController();
    const one = sendChat("one", { signal: first.signal });
    const two = sendChat("two", { signal: second.signal });
    expect((await postChat({ message: "three" })).status).toBe(429);
    first.abort();
    second.abort();
    await Promise.allSettled([one.done, two.done]);
    expect(service.canChat()).toBe(true);
  });
});

const FAKE_DIR = import.meta.dirname;
const FAKE_ENV = {
  SKILL_ATLAS_CLAUDE: path.join(FAKE_DIR, "fakeClaude.ts"),
  SKILL_ATLAS_CODEX: path.join(FAKE_DIR, "fakeCodex.ts"),
  SKILL_ATLAS_OPENCODE: path.join(FAKE_DIR, "fakeAcp.ts"),
  SKILL_ATLAS_ANTIGRAVITY: path.join(FAKE_DIR, "fakeAcp.ts"),
};

interface FakeRecord {
  pid: number;
  cli: string;
  cwd?: string;
  addDirs?: string[];
  method?: string;
  params?: Record<string, unknown>;
  config?: Record<string, unknown>;
  answer?: unknown;
  mode?: string;
}

/** Every CLI is a fake from test/, found through its env override; nothing real is searched. */
function fakeConfig(overrides: Partial<AskConfig> = {}): AskConfig {
  const env = { ...FAKE_ENV, PATH: "", USERPROFILE: fixture.home, HOME: fixture.home };
  const { agents, detector } = createBackends(env, "test-model");
  return {
    spawner: claudeSpawner(env),
    model: "test-model",
    timeoutMs: 15_000,
    agents,
    detector,
    env,
    ...overrides,
  };
}

let agentLog = "";

async function fakeRecords(): Promise<FakeRecord[]> {
  const text = await fs.readFile(agentLog, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeRecord);
}

/** The records written once per process: how many times this CLI was started. */
async function starts(backend: AgentBackendId): Promise<FakeRecord[]> {
  const startMethod: Partial<Record<AgentBackendId, string>> = {
    codex: "thread/start",
    opencode: "session/new",
    antigravity: "session/new",
  };
  return (await fakeRecords()).filter(
    (row) => row.cli === backend && row.method === startMethod[backend],
  );
}

describe.each(["claude", "codex", "opencode", "antigravity"] as const)(
  "chat contract: %s",
  (backend) => {
    let svc: AtlasService;
    const previousLog = process.env["FAKE_AGENT_LOG"];
    const previousStep = process.env["FAKE_CLAUDE_STEP_MS"];

    beforeEach(async () => {
      agentLog = path.join(fixture.home, `agent-${backend}-${Date.now()}.jsonl`);
      process.env["FAKE_AGENT_LOG"] = agentLog;
      process.env["FAKE_CLAUDE_STEP_MS"] = "0";
      svc = new AtlasService(fixture.roots, { ask: fakeConfig() });
      await svc.start();
    });

    afterEach(async () => {
      await svc.close();
      if (previousLog === undefined) delete process.env["FAKE_AGENT_LOG"];
      else process.env["FAKE_AGENT_LOG"] = previousLog;
      if (previousStep === undefined) delete process.env["FAKE_CLAUDE_STEP_MS"];
      else process.env["FAKE_CLAUDE_STEP_MS"] = previousStep;
    });

    it("streams deltas and a result with checked links, and reports each read as a step", async () => {
      const turn = sendChat("where is the guide?", { on: svc, backend });
      const result = await turn.done;
      expect(result.backend).toBe(backend);
      expect(turn.sessions).toEqual([result.sessionId]);
      expect(turn.statuses[0]).toEqual({ text: "Reading the atlas", steps: 0 });
      expect(turn.deltas.length).toBeGreaterThanOrEqual(2);
      expect(result.answer).toContain("[the guide](atlas:skill:alpha/references/guide.md#L1)");
      expect(result.answer).toContain("[Ghost](atlas:skill:ghost)");
      expect(result.answer).not.toContain("secret.md");
      expect(result.steps).toContain("Reading skills/alpha/references/guide.md");
      expect(result.steps.some((step) => step.startsWith("Searching for “guide”"))).toBe(true);
      expect(result.model).toBe(
        backend === "claude" ? "test-model" : backend === "codex" ? "gpt-fake" : "default",
      );
    });

    it("runs UI tools through the bridge and keeps one process across turns", async () => {
      const first = await sendChat("open the guide and highlight alpha", { on: svc, backend }).done;
      expect(first.actions.map((action) => action.type)).toEqual(["open_file", "highlight_nodes"]);
      expect(first.steps).toEqual(["Opening in sidebar", "Highlighting on map"]);
      const second = await sendChat("what am i viewing?", {
        on: svc,
        backend,
        sessionId: first.sessionId,
      }).done;
      expect(second.answer).toContain("Follow-up #2");
      expect(second.steps).toEqual(["Checking current view"]);
      expect(await starts(backend)).toHaveLength(1);
    });

    it("stores a config proposal without writing anything and refuses binary paths", async () => {
      const turn = sendChat("propose a setup for my work skills", { on: svc, backend });
      const result = await turn.done;
      const proposal = result.actions.find((action) => action.type === "propose_config");
      expect(proposal).toMatchObject({
        type: "propose_config",
        changes: ["Scan skills in ~/work/skills", "Answer Chat with Codex"],
        why: "Your work skills live outside the hub.",
      });
      expect(turn.actions).toEqual(result.actions);
      expect(result.steps).toEqual([
        "Checking setup",
        "Preparing a config proposal",
        "Preparing a config proposal",
      ]);
      expect(result.answer).toMatch(/The atlas has \d+ skills\./);
      expect(result.answer).toContain("Binary paths stay with the owner.");
    });

    it("stops and closes the session when the CLI reaches outside the mapped folders", async () => {
      const turn = sendChat("look outside the folder", { on: svc, backend });
      await expect(turn.done).rejects.toThrow(/tried to reach outside ~\/\.agents/);
      const sid = turn.sessions[0] ?? "";
      await expect(
        sendChat("recap", { on: svc, backend, sessionId: sid }).done,
      ).resolves.toMatchObject({ answer: expect.stringContaining("Seen 0 earlier") });
    });

    it("cancels a running turn, then answers the next one with no stale output", async () => {
      const first = await sendChat("first question", { on: svc, backend }).done;
      const controller = new AbortController();
      const slow = sendChat("slow question", {
        on: svc,
        backend,
        sessionId: first.sessionId,
        signal: controller.signal,
      });
      // Cancelled before it begins, the turn would leave nothing to interrupt.
      await vi.waitFor(
        async () => expect((await fakeRecords()).some((row) => row.method === "slow")).toBe(true),
        10_000,
      );
      controller.abort();
      await expect(slow.done).rejects.toThrow("The message was cancelled.");
      const next = sendChat("recap", { on: svc, backend, sessionId: first.sessionId });
      const result = await next.done;
      expect(next.deltas.map((delta) => delta.text).join("")).toBe(result.answer);
      // stream-json has no interrupt: Claude's process is killed and the next one is seeded.
      const killed = backend === "claude";
      const interrupt = backend === "codex" ? "turn/interrupt" : "session/cancel";
      expect(await starts(backend)).toHaveLength(killed ? 2 : 1);
      expect((await fakeRecords()).some((row) => row.method === interrupt)).toBe(!killed);
      expect(result.answer).toContain(killed ? "Seen 1 earlier user turns" : "This is turn #3");
    });

    it("seeds the earlier turns into this backend when the chat switches to it", async () => {
      const other: AgentBackendId = backend === "claude" ? "codex" : "claude";
      const first = await sendChat("first question", { on: svc, backend: other }).done;
      expect(first.backend).toBe(other);
      const switched = await sendChat("recap", {
        on: svc,
        backend,
        sessionId: first.sessionId,
      }).done;
      expect(switched.backend).toBe(backend);
      expect(switched.sessionId).toBe(first.sessionId);
      expect(switched.answer).toContain("Seen 1 earlier user turns");
    });
  },
);

describe("adapter wiring", () => {
  let svc: AtlasService;
  const previousLog = process.env["FAKE_AGENT_LOG"];

  beforeEach(async () => {
    agentLog = path.join(fixture.home, `agent-wiring-${Date.now()}.jsonl`);
    process.env["FAKE_AGENT_LOG"] = agentLog;
    svc = new AtlasService(fixture.roots, { ask: fakeConfig() });
    await svc.start();
  });

  afterEach(async () => {
    await svc.close();
    if (previousLog === undefined) delete process.env["FAKE_AGENT_LOG"];
    else process.env["FAKE_AGENT_LOG"] = previousLog;
  });

  it("starts Codex read-only, ephemeral and without shell tools, with only the atlas MCP server", async () => {
    const result = await sendChat("where is the guide?", { on: svc, backend: "codex" }).done;
    const [start] = await starts("codex");
    const params = start?.params ?? {};
    const workDir = path.join(fixture.roots.dataDir, "chat", result.sessionId);
    expect(params).toMatchObject({
      cwd: workDir,
      sandbox: "read-only",
      approvalPolicy: "never",
      ephemeral: true,
      config: {
        mcp_servers: {
          demo_mcp: { enabled: false },
          atlas: { url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f]{12}$/) },
        },
      },
    });
    expect(params).not.toHaveProperty("model");
    expect(codexArgs()).toEqual(
      expect.arrayContaining([
        "app-server",
        "--disable",
        "shell_tool",
        "unified_exec",
        "shell_snapshot",
        "apps",
      ]),
    );
    await svc.closeChatSession(result.sessionId);
    await expect(fs.access(workDir)).rejects.toThrow(/ENOENT/);
  });

  it("starts ACP backends in an empty session folder with a bearer-guarded atlas server", async () => {
    const opencode = await sendChat("where is the guide?", { on: svc, backend: "opencode" }).done;
    const agy = await sendChat("where is the guide?", { on: svc, backend: "antigravity" }).done;
    const records = await fakeRecords();
    const sessionNew = records.filter((row) => row.method === "session/new");
    expect(sessionNew.map((row) => row.cli).sort()).toEqual(["antigravity", "opencode"]);
    for (const row of sessionNew) {
      const params = row.params as { cwd: string; mcpServers: { headers: unknown[] }[] };
      expect(path.dirname(params.cwd)).toBe(path.join(fixture.roots.dataDir, "chat"));
      expect(params.mcpServers[0]?.headers).toEqual([
        { name: "Authorization", value: expect.stringMatching(/^Bearer [0-9a-f]{48}$/) },
      ]);
    }
    expect(records.find((row) => row.method === "session/set_mode")?.params).toMatchObject({
      modeId: "plan",
    });
    expect(
      records.find((row) => row.cli === "antigravity" && row.method === "session/prompt")?.mode,
    ).toBe("plan");
    const config = records.find((row) => row.cli === "opencode" && row.config)?.config;
    expect(config).toMatchObject({
      permission: { edit: "deny", bash: "deny", webfetch: "deny", external_directory: "deny" },
    });
    expect(acpArgs("antigravity", [])).toEqual(["acp", "--sandbox", "--disable-telemetry"]);
    expect(acpArgs("opencode", [])).not.toContain("--dangerously-skip-permissions");
    await svc.closeChatSession(opencode.sessionId);
    await svc.closeChatSession(agy.sessionId);
    expect((await fakeRecords()).filter((row) => row.method === "session/close")).toHaveLength(2);
  });

  it("refuses an ACP write and a permission request, answering reject_once first", async () => {
    await expect(
      sendChat("rewrite my notes", { on: svc, backend: "opencode" }).done,
    ).rejects.toThrow(/OpenCode tried to reach outside/);
    await expect(
      sendChat("ask for permission", { on: svc, backend: "antigravity" }).done,
    ).rejects.toThrow(/Antigravity tried to reach outside/);
    let asked: Awaited<ReturnType<typeof fakeRecords>>[number] | undefined;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      asked = (await fakeRecords()).find(
        (row) => row.method === "session/request_permission" && row.answer !== undefined,
      );
      if (asked) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(asked?.answer).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    expect(logged.some((line) => line.includes("error ask-outside"))).toBe(true);
  });

  it("names the backend when its CLI is missing, and lists models from the CLI", async () => {
    const env = { ...FAKE_ENV, SKILL_ATLAS_CODEX: path.join(fixture.home, "no-codex.exe") };
    const { agents, detector } = createBackends(env, "test-model");
    const missing = new AtlasService(fixture.roots, {
      ask: { ...fakeConfig(), agents, detector },
    });
    await missing.start();
    try {
      await expect(sendChat("anything", { on: missing, backend: "codex" }).done).rejects.toThrow(
        "Codex was not found on this PC. Install it, or set SKILL_ATLAS_CODEX to its path.",
      );
    } finally {
      await missing.close();
    }
    const models = chatModelsSchema.parse(await svc.chatModels("codex"));
    expect(models).toEqual({
      models: [{ id: "gpt-fake", label: "GPT Fake" }],
      default: "gpt-fake",
    });
    expect((await svc.chatModels("claude")).default).toBe("test-model");
  });

  it("serves backends and models over HTTP and refuses an unknown backend", async () => {
    const app2 = createApp(svc, null);
    const get = (url: string) => app2.request(url, { headers: { host: HOST } });
    const backends = chatBackendsSchema.parse(await (await get("/api/chat/backends")).json());
    expect(backends.active).toEqual({ backend: "claude", model: "test-model" });
    const byId = new Map(backends.backends.map((item) => [item.id, item]));
    expect(byId.get("codex")).toMatchObject({
      installed: true,
      supported: true,
      source: "env",
      readOnly: "enforced",
    });
    expect(byId.get("antigravity")).toMatchObject({
      supported: true,
      keepsLocalLogs: true,
      readOnly: "gated",
    });
    expect(byId.get("gemini")).toMatchObject({ installed: false, supported: false });
    expect(JSON.stringify(backends)).not.toContain(fixture.home.replaceAll("\\", "/"));
    expect((await get("/api/chat/backends/nope/models")).status).toBe(404);
    const models = chatModelsSchema.parse(
      await (await get("/api/chat/backends/codex/models")).json(),
    );
    expect(models.default).toBe("gpt-fake");
    const bad = await app2.request("/api/chat", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", "x-skill-atlas": "1" },
      body: JSON.stringify({ message: "hi", backend: "bogus" }),
    });
    expect(bad.status).toBe(400);
    const flag = await app2.request("/api/chat", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", "x-skill-atlas": "1" },
      body: JSON.stringify({ message: "hi", model: "--dangerously-skip-permissions" }),
    });
    expect(flag.status).toBe(400);
  });
});

describe("loopback bridge tools", () => {
  it("needs the bearer secret on the header URL and keeps it out of that URL", async () => {
    const bridge = await startMcpBridge();
    try {
      const post = (url: string, headers: Record<string, string>, body: unknown) =>
        fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
      const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
      expect(bridge.headerUrl).not.toContain(bridge.secret);
      expect((await post(bridge.headerUrl, {}, list)).status).toBe(401);
      expect((await post(bridge.headerUrl, { authorization: "Bearer wrong" }, list)).status).toBe(
        401,
      );
      const ok = await post(bridge.headerUrl, { authorization: `Bearer ${bridge.secret}` }, list);
      expect(ok.status).toBe(200);
      const tools = (
        (await ok.json()) as { result: { tools: { name: string; annotations: unknown }[] } }
      ).result.tools;
      expect(tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          "read_file",
          "list_files",
          "search_files",
          "inspect_setup",
          "propose_config",
          "open_file",
        ]),
      );
      for (const tool of tools) {
        expect(tool.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
      }
      const init = await post(
        bridge.url,
        {},
        {
          jsonrpc: "2.0",
          id: 2,
          method: "initialize",
          params: { protocolVersion: "1999-01-01" },
        },
      );
      expect(init.headers.get("mcp-session-id")).toMatch(/^[0-9a-f]{12}$/);
      expect(
        ((await init.json()) as { result: { protocolVersion: string } }).result.protocolVersion,
      ).toBe("2025-03-26");
      const unknown = await post(
        bridge.url,
        {},
        { jsonrpc: "2.0", id: 3, method: "resources/list" },
      );
      expect(((await unknown.json()) as { error: { code: number } }).error.code).toBe(-32601);
      const ping = await post(bridge.url, {}, { jsonrpc: "2.0", id: 4, method: "ping" });
      expect(((await ping.json()) as { result: unknown }).result).toEqual({});
    } finally {
      await bridge.close();
    }
  });

  it("serves files only from the scan, with line numbers and a capped page", () => {
    const atlas = service.atlas();
    const lines = Array.from({ length: 900 }, (_, at) => `line ${at + 1}`).join("\n");
    const sources = {
      generatedAt: atlas.generatedAt,
      nodes: atlas.nodes,
      edges: atlas.edges,
      findings: atlas.findings,
      files: [
        {
          nodeId: "skill:alpha",
          nodeName: "alpha",
          nodeKind: "skill" as const,
          path: "references/guide.md",
          kind: "reference" as const,
          text: lines,
        },
      ],
      search: (q: string) => service.search(q),
      // A root that does not exist: any read from disk would fail.
      agentsRoot: path.join(fixture.home, "nowhere"),
    };
    const read = executeFileTool(
      "read_file",
      { nodeId: "skill:alpha", path: "references/guide.md", offset: 10, limit: 5000 },
      sources,
    );
    const text = read.content[0]?.text ?? "";
    expect(text.split("\n")[0]).toBe("10\tline 10");
    expect(text).toContain("(lines 10-409 of 900. Call again with offset 410 for more.)");
    expect(
      executeFileTool("read_file", { nodeId: "skill:alpha", path: "SKILL.md" }, sources).isError,
    ).toBe(true);
    expect(executeFileTool("read_file", { nodeId: "skill:nope", path: "x" }, sources).isError).toBe(
      true,
    );
    expect(
      executeFileTool("list_files", { nodeId: "skill:alpha" }, sources).content[0]?.text,
    ).toContain("references/guide.md (");
    expect(executeFileTool("list_files", {}, sources).content[0]?.text).toContain(
      "skill:alpha | skill",
    );
    expect(executeFileTool("search_files", { query: "guide" }, sources).content[0]?.text).toMatch(
      /skill:alpha \/ .+:\d+: /,
    );
    expect(executeFileTool("search_files", { query: "x" }, sources).isError).toBe(true);
    expect(bridgeToolName("mcp__atlas__read_file")).toBe("read_file");
    expect(bridgeToolName("atlas_open_file")).toBe("open_file");
    expect(bridgeToolName("atlas/fit_map")).toBe("fit_map");
    expect(bridgeToolName("read")).toBeNull();
  });

  it("classifies ACP tool calls for the read-only gate", () => {
    expect(acpToolCall({ title: "atlas_read_file", kind: "other" })).toMatchObject({
      family: "bridge",
    });
    expect(acpToolCall({ title: "bash", kind: "execute" })).toMatchObject({ family: "foreign" });
    expect(acpToolCall({ title: "todowrite", kind: "other" })).toMatchObject({ family: "foreign" });
    expect(acpToolCall({ title: "write", kind: "edit" })).toMatchObject({ family: "foreign" });
    expect(acpToolCall({ title: "read", kind: null })).toBeNull();
    expect(acpToolCall({ title: "read", kind: "read", rawInput: { filePath: "/x/y.md" } })).toEqual(
      {
        family: "read",
        name: "read",
        paths: ["/x/y.md"],
      },
    );
    expect(
      acpToolCall({ title: "glob", kind: "search", rawInput: { pattern: "../**", path: "/x" } }),
    ).toMatchObject({ family: "list", pattern: "../**", paths: ["/x"] });
    const policy = new ToolPolicy(
      [path.join(fixture.home, "work"), fixture.roots.agentsRoot],
      fixture.home,
    );
    expect(
      policy.check({
        family: "read",
        name: "read",
        paths: [path.join(fixture.roots.agentsRoot, "AGENTS.md")],
      }),
    ).toBe("Reading .agents/AGENTS.md");
    expect(
      policy.check({
        family: "read",
        name: "read",
        paths: [path.join(fixture.home, ".claude.json")],
      }),
    ).toBeNull();
    expect(
      policy.check({
        family: "list",
        name: "glob",
        paths: [fixture.roots.agentsRoot],
        pattern: "../**",
      }),
    ).toBeNull();
    expect(opencodeConfig({ userMcpServerNames: ["demo_mcp", "atlas"] } as never)).toMatchObject({
      permission: { bash: "deny", edit: "deny", execute: "deny" },
      mcp: {
        demo_mcp: { type: "local", command: ["skill-atlas-disabled"], enabled: false },
      },
    });
    expect(
      codexThreadParams({
        userMcpServerNames: [],
        cwd: "c",
        model: "m",
        systemPrompt: "s",
        bridge: { headerUrl: "u", secret: "k" },
      } as never),
    ).toMatchObject({
      model: "m",
      config: { mcp_servers: { atlas: { url: "u", http_headers: { Authorization: "Bearer k" } } } },
    });
  });
});

describe("config proposals", () => {
  const home = path.resolve("/home/owner");
  const env = {};

  it("refuses roots that hold sign-ins, whole drives, relative paths and env vars", async () => {
    const reasons = (roots: string[]) =>
      Promise.all(roots.map((root) => unsafeRoot(root, home, env)));
    const refused = [
      "~",
      "/",
      "~/.claude",
      "~/.codex/sessions",
      "~/.ssh/keys",
      "~/.local/share/opencode",
      "relative/skills",
      "$HOME/skills",
      "%USERPROFILE%\\skills",
      "~/work/../.ssh",
      "\\\\server\\share",
      path.dirname(home),
    ];
    const refusals = await reasons(refused);
    expect(refused.filter((_, at) => refusals[at] === null)).toEqual([]);
    const allowed = [
      "~/work/skills",
      "~/.claude/skills",
      "~/.codex/skills",
      path.join(home, "notes"),
    ];
    expect(await reasons(allowed)).toEqual(allowed.map(() => null));
  });

  it("validates a whole proposal, never accepts cliPaths, and keeps it only in memory", async () => {
    expect(
      await validateProposal(
        { changes: { chat: { cliPaths: { codex: "x" } } }, why: "w" },
        home,
        env,
      ),
    ).toMatchObject({
      ok: false,
      errors: [expect.stringContaining("only the owner sets it")],
    });
    for (const refused of [
      { changes: { roots: { skills: ["~/.ssh"] } }, why: "w" },
      { changes: { surprise: true }, why: "w" },
      { changes: {}, why: "w" },
      { changes: { chat: { model: "opus" } }, why: "" },
    ]) {
      expect((await validateProposal(refused, home, env)).ok).toBe(false);
    }
    const ok = await validateProposal(
      {
        changes: { roots: { hub: "~/.agents", skills: [] }, chat: { model: null } },
        why: "Tidy up.",
      },
      home,
      env,
    );
    expect(ok).toMatchObject({
      ok: true,
      lines: [
        "Use ~/.agents as the hub",
        "Scan no skills folders",
        "Use the backend's default model",
      ],
    });
    const registry = new ProposalRegistry();
    const id = registry.add({ chat: { backend: "codex" } }, "why", "etag-1");
    expect(registry.get(id)).toMatchObject({
      changes: { chat: { backend: "codex" } },
      why: "why",
      baseEtag: "etag-1",
    });
    expect(registry.get("missing")).toBeNull();
  });
});

describe("config proposals", () => {
  const ORIGIN = `http://${HOST}`;
  const env = { SystemRoot: "C:\\Windows" };
  let svc: AtlasService;
  let api: ReturnType<typeof createApp>;
  const call = (url: string, headers: Record<string, string> = {}, body?: unknown) =>
    api.request(url, {
      method: "POST",
      headers: {
        host: HOST,
        origin: ORIGIN,
        "content-type": "application/json",
        "x-skill-atlas": "1",
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const view = async () =>
    (await (await api.request("/api/config", { headers: { host: HOST } })).json()) as {
      etag: string;
      canRevert: boolean;
      config: Record<string, unknown>;
    };
  const propose = async () => {
    const result = await sendChat("propose a setup for my work skills", { on: svc }).done;
    const action = result.actions.find((item) => item.type === "propose_config");
    if (action?.type !== "propose_config") throw new Error("No proposal");
    return action;
  };
  const saveByHand = async (text: string) => {
    await fs.writeFile(path.join(fixture.roots.dataDir, "config.json"), text, "utf8");
    await svc.reloadConfig();
  };

  beforeEach(async () => {
    agentLog = path.join(fixture.home, `agent-proposals-${Date.now()}.jsonl`);
    process.env["FAKE_AGENT_LOG"] = agentLog;
    await fs.rm(path.join(fixture.home, "work"), { recursive: true, force: true });
    await fs.rm(path.join(fixture.roots.dataDir, "config.json"), { force: true });
    await fs.rm(path.join(fixture.roots.dataDir, "config.history.json"), { force: true });
    svc = new AtlasService(fixture.roots, { ask: fakeConfig() });
    await svc.start();
    api = createApp(svc, null);
  });

  afterEach(async () => {
    await svc.close();
    delete process.env["FAKE_AGENT_LOG"];
    await fs.rm(path.join(fixture.home, "work"), { recursive: true, force: true });
    await fs.rm(path.join(fixture.roots.dataDir, "config.json"), { force: true });
    await fs.rm(path.join(fixture.roots.dataDir, "config.history.json"), { force: true });
  });

  it("applies a proposal once, behind Origin, the custom header and the etag, and undoes it", async () => {
    const { proposalId: id, baseEtag } = await propose();
    const before = await view();
    expect(baseEtag).toBe(before.etag);
    const url = `/api/config/proposals/${id}/apply`;

    expect((await call(url, { origin: "" })).status).toBe(403);
    const noHeader = await api.request(url, {
      method: "POST",
      headers: { host: HOST, origin: ORIGIN, "if-match": `"${before.etag}"` },
    });
    expect(noHeader.status).toBe(403);
    expect((await call(url)).status).toBe(428);
    expect((await call(url, { "if-match": '"stale"' })).status).toBe(412);
    // The proposed folder does not exist yet; the proposal stays for another try.
    const missing = await call(url, { "if-match": `"${before.etag}"` });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ field: "roots.skills" });

    await fixture.write("work/skills/w1/SKILL.md", "---\nname: w1\ndescription: Work.\n---\n");
    const applied = await call(url, {}, { etag: before.etag });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({
      ok: true,
      rescan: true,
      config: { roots: { skills: ["~/work/skills"] }, chat: { backend: "codex" } },
    });
    expect(svc.atlas().nodes.some((node) => node.name === "w1")).toBe(true);
    const after = await view();
    expect(after.canRevert).toBe(true);
    expect((await call(url, { "if-match": `"${after.etag}"` })).status).toBe(404);
    expect((await call("/api/config/proposals/not-an-id/apply")).status).toBe(404);

    expect((await call("/api/config/revert", {}, { etag: after.etag })).status).toBe(200);
    expect((await view()).etag).toBe(before.etag);
    expect(svc.atlas().nodes.some((node) => node.name === "w1")).toBe(false);
  }, 30_000);

  it("refuses a proposal made for an older config, and drops it", async () => {
    await fixture.write("work/skills/w1/SKILL.md", "---\nname: w1\ndescription: Work.\n---\n");
    const { proposalId, baseEtag = "" } = await propose();
    const url = `/api/config/proposals/${proposalId}/apply`;
    const edited = '{ "version": 1, "groups": { "alpha": "Mine" } }\n';
    await saveByHand(edited);
    const fresh = (await view()).etag;
    expect(fresh).not.toBe(baseEtag);

    const refused = await call(url, { "if-match": `"${baseEtag}"` });
    expect(refused.status).toBe(412);
    expect(await refused.json()).toEqual({ error: "Config changed since this was proposed" });
    expect((await call(url, { "if-match": `"${fresh}"` })).status).toBe(404);
    expect(await fs.readFile(path.join(fixture.roots.dataDir, "config.json"), "utf8")).toBe(edited);
  }, 30_000);

  it("refuses the current etag for a proposal made for an older config", async () => {
    await fixture.write("work/skills/w1/SKILL.md", "---\nname: w1\ndescription: Work.\n---\n");
    const { proposalId } = await propose();
    await saveByHand('{ "version": 1, "groups": { "alpha": "Mine" } }\n');
    const { etag } = await view();
    const url = `/api/config/proposals/${proposalId}/apply`;
    expect((await call(url, { "if-match": `"${etag}"` })).status).toBe(412);
    expect((await view()).etag).toBe(etag);
  }, 30_000);

  it("reverts an applied proposal only while nothing newer was saved", async () => {
    await fixture.write("work/skills/w1/SKILL.md", "---\nname: w1\ndescription: Work.\n---\n");
    const { proposalId, baseEtag = "" } = await propose();
    const applied = await call(`/api/config/proposals/${proposalId}/apply`, {}, { etag: baseEtag });
    const { etag: appliedEtag, config: saved } = (await applied.json()) as {
      etag: string;
      config: Record<string, unknown>;
    };
    await saveByHand(JSON.stringify({ ...saved, groups: { alpha: "Mine" } }));
    const refused = await call("/api/config/revert", { "if-match": `"${appliedEtag}"` });
    expect(refused.status).toBe(412);
    expect((await view()).config).toMatchObject({
      groups: { alpha: "Mine" },
      roots: { skills: ["~/work/skills"] },
    });
  }, 30_000);

  it("says when an applied proposal changed nothing, so nothing offers to undo it", async () => {
    await fixture.write("work/skills/w1/SKILL.md", "---\nname: w1\ndescription: Work.\n---\n");
    const apply = async () => {
      const { proposalId, baseEtag = "" } = await propose();
      const response = await call(
        `/api/config/proposals/${proposalId}/apply`,
        {},
        { etag: baseEtag },
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        etag: string;
        changed: boolean;
        config: Record<string, unknown>;
      };
    };
    const first = await apply();
    expect(first.changed).toBe(true);
    const edited = { ...first.config, groups: { alpha: "Extras" } };
    await saveByHand(`${JSON.stringify(edited, null, 2)}\n`);
    const { etag } = await view();
    const again = await apply();
    expect(again).toMatchObject({ changed: false, etag });
    expect((await view()).config).toMatchObject({ groups: { alpha: "Extras" } });
  }, 30_000);

  it("answers the next turn with the agent an applied proposal chose", async () => {
    await svc.close();
    svc = new AtlasService(fixture.roots, {
      env: { ...FAKE_ENV, PATH: "", USERPROFILE: fixture.home, HOME: fixture.home },
    });
    await svc.start();
    api = createApp(svc, null);
    await fixture.write("work/skills/w1/SKILL.md", "---\nname: w1\ndescription: Work.\n---\n");
    const first = await sendChat("propose a setup for my work skills", { on: svc }).done;
    expect(first.backend).toBe("claude");
    const action = first.actions.find((item) => item.type === "propose_config");
    if (action?.type !== "propose_config") throw new Error("No proposal");
    const url = `/api/config/proposals/${action.proposalId}/apply`;
    expect((await call(url, {}, { etag: action.baseEtag })).status).toBe(200);

    const next = await sendChat("recap", { on: svc, sessionId: first.sessionId }).done;
    expect(next.backend).toBe("codex");
    expect(next.answer).toContain("Seen 1 earlier user turns");
    expect(await starts("codex")).toHaveLength(1);
  }, 60_000);

  it("turns a proposal into the next config without a merge patch's limits", () => {
    const doc = {
      version: 1,
      roots: { hub: "~/.agents", skills: ["~/a"] },
      workspaces: [{ id: "app", path: "~/code/app" }],
      groups: { "ui-*": "Design", alpha: "Coding" },
      chat: { model: "opus", cliPaths: { claude: "C:/claude.exe" } },
    };
    expect(
      applyChanges(doc, {
        roots: { hub: null },
        workspaces: [
          { id: "app", path: "~/code/app2", name: "App" },
          { id: "web", path: "~/code/web" },
        ],
        groups: { alpha: null, "beta*": "Beta" },
        audit: { disabledRules: ["mac-sync-mismatch"] },
        chat: { backend: "codex", model: null },
      }),
    ).toEqual({
      version: 1,
      roots: { hub: null, skills: ["~/a"] },
      workspaces: [
        { id: "app", path: "~/code/app2", name: "App" },
        { id: "web", path: "~/code/web" },
      ],
      groups: { "ui-*": "Design", "beta*": "Beta" },
      audit: { disabledRules: ["mac-sync-mismatch"] },
      chat: { backend: "codex", cliPaths: { claude: "C:/claude.exe" } },
    });
    expect(doc.roots.hub).toBe("~/.agents");
  });

  it("checks workspaces, groups and rules, and refuses unsafe folders and program paths", async () => {
    const home = fixture.home;
    const ok = await validateProposal(
      {
        changes: {
          workspaces: [{ id: "web", path: "~/code/web" }],
          groups: { "ui-*": "Design / UI", old: null },
          audit: { disabledRules: ["mac-sync-mismatch"] },
          chat: { backend: "gemini" },
        },
        why: "Group the UI skills.",
      },
      home,
      env,
    );
    expect(ok).toMatchObject({
      ok: true,
      lines: [
        "Add the workspace web at ~/code/web",
        "Group ui-* under Design / UI",
        "Stop grouping old",
        "Turn off the checks mac-sync-mismatch",
        "Answer Chat with Gemini CLI",
      ],
    });
    const refuse = async (changes: unknown): Promise<{ ok: boolean; errors?: string[] }> =>
      validateProposal({ changes, why: "w" }, home, env);
    for (const bad of ["~", path.parse(home).root, "~/.ssh", "~/.aws/x", "$HOME/code"]) {
      expect((await refuse({ workspaces: [{ id: "x", path: bad }] })).ok).toBe(false);
    }
    expect((await refuse({ workspaces: [{ id: "global", path: "~/code/a" }] })).ok).toBe(false);
    expect(
      (
        await refuse({
          workspaces: [
            { id: "a", path: "~/code/a" },
            { id: "a", path: "~/code/b" },
          ],
        })
      ).errors,
    ).toEqual(["workspaces: each ID may appear once."]);
    expect((await refuse({ audit: { disabledRules: ["no-such-rule"] } })).errors).toEqual([
      'audit.disabledRules: no check is called "no-such-rule".',
    ]);
    expect((await refuse({ providers: { claude: { home: "~/x" } } })).ok).toBe(false);
    expect((await refuse({ chat: { cliPaths: { gemini: "C:/evil.exe" } } })).errors).toEqual([
      expect.stringContaining("only the owner sets it"),
    ]);
    const system = process.platform === "win32" ? "C:\\Windows\\skills" : "/etc/skills";
    expect((await refuse({ workspaces: [{ id: "sys", path: system }] })).ok).toBe(false);
  });

  it("sees through links to folders it refuses, and through a home that is itself a link", async () => {
    const { home } = fixture;
    const { dataDir } = fixture.roots;
    const link = async (name: string, target: string) => {
      await fs.mkdir(target, { recursive: true });
      await fs.mkdir(path.join(home, "aliases"), { recursive: true });
      const at = path.join(home, "aliases", name);
      await fs.symlink(target, at, process.platform === "win32" ? "junction" : "dir");
      return at;
    };
    try {
      const toHome = await link("home", home);
      const toKeys = await link("keys", path.join(home, ".ssh"));
      const refused = [
        toHome,
        await link("data", dataDir),
        toKeys,
        path.join(toKeys, "not-made-yet"),
        path.join(toHome, ".aws"),
        await link("codex", path.join(home, ".codex")),
        dataDir,
        path.join(dataDir, "inner"),
      ];
      const reasons = await Promise.all(
        refused.map((root) => unsafeRoot(root, home, env, dataDir)),
      );
      expect(refused.filter((_, at) => reasons[at] === null)).toEqual([]);
      expect(await unsafeRoot(path.join(home, ".ssh"), toHome, env, dataDir)).not.toBeNull();
      const fine = await link("fine", path.join(home, "work", "skills"));
      expect(await unsafeRoot(fine, home, env, dataDir)).toBeNull();
    } finally {
      await fs.rm(path.join(home, "aliases"), { recursive: true, force: true });
      await fs.rm(path.join(home, ".ssh"), { recursive: true, force: true });
    }
  });

  it("takes a proposal out while it is applied, so a second request finds nothing", () => {
    const registry = new ProposalRegistry();
    const id = registry.add({ chat: { backend: "codex" } }, "why", "etag-1");
    const taken = registry.take(id);
    expect(taken).toMatchObject({ why: "why" });
    expect(registry.take(id)).toBeNull();
    if (taken) registry.restore(id, taken);
    expect(registry.get(id)).toMatchObject({ why: "why" });
  });
});

describe("chat settings from config.json", () => {
  const ORIGIN = `http://${HOST}`;
  let svc: AtlasService;
  let api: ReturnType<typeof createApp>;
  const patch = async (body: Record<string, unknown>) => {
    const view = (await (await api.request("/api/config", { headers: { host: HOST } })).json()) as {
      etag: string;
    };
    return api.request("/api/config", {
      method: "PATCH",
      headers: {
        host: HOST,
        origin: ORIGIN,
        "content-type": "application/json",
        "x-skill-atlas": "1",
        "if-match": `"${view.etag}"`,
      },
      body: JSON.stringify(body),
    });
  };

  beforeEach(async () => {
    agentLog = path.join(fixture.home, `agent-live-${Date.now()}.jsonl`);
    process.env["FAKE_AGENT_LOG"] = agentLog;
    process.env["FAKE_CLAUDE_STEP_MS"] = "0";
    await fs.rm(path.join(fixture.roots.dataDir, "config.json"), { force: true });
    // The real wiring, with the fake CLIs found through their environment overrides.
    svc = new AtlasService(fixture.roots, {
      env: { ...FAKE_ENV, PATH: "", USERPROFILE: fixture.home, HOME: fixture.home },
    });
    await svc.start();
    api = createApp(svc, null);
  });

  afterEach(async () => {
    await svc.close();
    delete process.env["FAKE_AGENT_LOG"];
    delete process.env["FAKE_CLAUDE_STEP_MS"];
    await fs.rm(path.join(fixture.roots.dataDir, "config.json"), { force: true });
    await fs.rm(path.join(fixture.roots.dataDir, "config.history.json"), { force: true });
  });

  it("starts the next turn on the model config.json names, without a restart", async () => {
    expect((await patch({ chat: { model: "model-a" } })).status).toBe(200);
    const first = await sendChat("first question", { on: svc }).done;
    expect(first).toMatchObject({ backend: "claude", model: "model-a" });

    expect((await patch({ chat: { model: "model-b" } })).status).toBe(200);
    const second = await sendChat("recap", { on: svc, sessionId: first.sessionId }).done;
    expect(second.model).toBe("model-b");
    // The process started on model-a was replaced and seeded with the earlier turn.
    expect(await starts("claude")).toHaveLength(2);
    expect(second.answer).toContain("Seen 1 earlier user turns");

    const third = await sendChat("recap", { on: svc, sessionId: first.sessionId }).done;
    expect(third.model).toBe("model-b");
    expect(await starts("claude")).toHaveLength(2);
  }, 60_000);

  it("moves a chat to the default agent chosen mid-conversation, and back", async () => {
    const first = await sendChat("first question", { on: svc }).done;
    expect(first.backend).toBe("claude");
    const { sessionId } = first;
    expect((await patch({ chat: { backend: "codex" } })).status).toBe(200);
    const second = await sendChat("recap", { on: svc, sessionId }).done;
    expect(second.backend).toBe("codex");
    expect(second.answer).toContain("Seen 1 earlier user turns");
    // The tab's own pick still wins over the default.
    const third = await sendChat("recap", { on: svc, sessionId, backend: "claude" }).done;
    expect(third.backend).toBe("claude");
    expect(third.answer).toContain("Seen 2 earlier user turns");
  }, 60_000);

  it("runs in an empty folder of its own, not the home folder, when nothing is mapped", async () => {
    const bare = await createFixture();
    for (const entry of await fs.readdir(bare.home)) {
      await fs.rm(path.join(bare.home, entry), { recursive: true, force: true });
    }
    const empty = new AtlasService(bare.roots, {
      env: { ...FAKE_ENV, PATH: "", USERPROFILE: bare.home, HOME: bare.home },
    });
    await empty.start();
    try {
      expect(empty.atlas().nodes).toEqual([]);
      await sendChat("where is the guide?", { on: empty }).done;
      const cwd = path.join(bare.roots.dataDir, "chat-empty");
      expect(await starts("claude")).toMatchObject([{ cwd, addDirs: [] }]);
      expect(await fs.readdir(cwd)).toEqual([]);
    } finally {
      await empty.close();
      await bare.remove();
    }
  }, 60_000);

  it("starts a new chat on the backend config.json names", async () => {
    expect((await patch({ chat: { backend: "codex" } })).status).toBe(200);
    const result = await sendChat("where is the guide?", { on: svc }).done;
    expect(result.backend).toBe("codex");
  }, 60_000);
});

describe("backend detection", () => {
  const isWindows = process.platform === "win32";

  it("reads versions and ACP flags the way each CLI prints them", () => {
    expect(
      ["2.1.352 (Claude Code)", "codex-cli 0.178.0", "opencode v2.6.6", "1.6.1"].map(parseVersion),
    ).toEqual(["2.1.352", "0.178.0", "2.6.6", "1.6.1"]);
    expect(parseVersion("no version")).toBeNull();
    expect(acpFlag("Options:\n  --experimental-acp  Starts the agent in ACP mode\n")).toBe(
      "--experimental-acp",
    );
    expect(acpFlag("Options:\n  --acp  ACP mode\n")).toBe("--acp");
    expect(acpFlag("Options:\n  --model  pick one\n")).toBeNull();
  });

  it.runIf(isWindows)(
    "unwraps npm .cmd shims and spots launchers whose target is gone",
    async () => {
      const bin = path.join(fixture.home, "shim-bin");
      await fixture.write("shim-bin/node_modules/@openai/codex/bin/codex.js", "// codex\n");
      await fixture.write("shim-bin/node_modules/@opencode/cli/bin/opencode.exe", "");
      await fixture.write(
        "shim-bin/codex.cmd",
        '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      );
      await fixture.write(
        "shim-bin/opencode.cmd",
        '@ECHO off\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n',
      );
      await fixture.write(
        "shim-bin/agy.bat",
        `@echo off\r\n"${path.join(fixture.home, "gone", "agy.exe")}" %*\r\n`,
      );
      expect(await unwrapShim(path.join(bin, "codex.cmd"))).toEqual({
        kind: "ok",
        command: {
          file: process.execPath,
          args: [path.join(bin, "node_modules", "@openai", "codex", "bin", "codex.js")],
        },
      });
      expect(await unwrapShim(path.join(bin, "opencode.cmd"))).toEqual({
        kind: "ok",
        command: {
          file: path.join(bin, "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
          args: [],
        },
      });
      expect(await unwrapShim(path.join(bin, "agy.bat"))).toEqual({ kind: "stale" });

      const options = { env: { PATH: bin, USERPROFILE: fixture.home, HOME: fixture.home } };
      expect((await resolveCommand("codex", options))?.args[0]).toMatch(/codex\.js$/);
      expect(await resolveCommand("antigravity", options)).toBeNull();
      // env beats config, and config beats PATH.
      expect(
        (
          await resolveCommand("codex", {
            ...options,
            cliPaths: { codex: FAKE_ENV.SKILL_ATLAS_CODEX },
          })
        )?.args[0],
      ).toBe(FAKE_ENV.SKILL_ATLAS_CODEX);
      expect(
        (
          await resolveCommand("codex", {
            env: { ...options.env, SKILL_ATLAS_CODEX: FAKE_ENV.SKILL_ATLAS_CLAUDE },
            cliPaths: { codex: FAKE_ENV.SKILL_ATLAS_CODEX },
          })
        )?.args[0],
      ).toBe(FAKE_ENV.SKILL_ATLAS_CLAUDE);

      const found = await detectBackends({
        ...options,
        probe: async (_command, args) => (args[0] === "--version" ? "codex-cli 0.178.0" : null),
      });
      const byId = new Map(found.map((item) => [item.id, item]));
      expect(byId.get("codex")).toMatchObject({
        installed: true,
        supported: true,
        version: "0.178.0",
        source: "path",
      });
      expect(byId.get("antigravity")).toMatchObject({
        installed: true,
        supported: false,
        reason: "The launcher points at a file that is gone.",
      });
      expect(byId.get("gemini")).toMatchObject({ installed: false });
      expect(backendInfo(byId.get("codex")!, options.env).command).toBe("~/shim-bin/codex.cmd");
    },
  );

  it("finds T3 Code's managed agy binary via active.json and ignores traversal releaseIds", async () => {
    const plat = `${process.platform}-${process.arch}`;
    const binName = process.platform === "win32" ? "agy.exe" : "agy";
    const rel = "rev123";
    await fixture.write(
      `.t3/tools/antigravity-acp/${plat}/active.json`,
      JSON.stringify({ releaseId: rel }),
    );
    await fixture.write(`.t3/tools/antigravity-acp/${plat}/versions/${rel}/${binName}`, "stub");
    const env = { PATH: "", USERPROFILE: fixture.home, HOME: fixture.home };
    const found = await detectBackends({
      env,
      probe: async (_command, args) => (args[0] === "--version" ? "1.6.1" : null),
    });
    expect(found.find((item) => item.id === "antigravity")).toMatchObject({
      installed: true,
      supported: true,
      version: "1.6.1",
      source: "known-dir",
    });

    // A traversal releaseId in active.json is ignored rather than escaping versions/.
    await fixture.write(
      `.t3/tools/antigravity-acp/${plat}/active.json`,
      JSON.stringify({ releaseId: "../../evil" }),
    );
    await fixture.write(`.t3/tools/antigravity-acp/${plat}/evil/${binName}`, "stub");
    const safeFound = await detectBackends({
      env,
      probe: async (_command, args) => (args[0] === "--version" ? "1.6.1" : null),
    });
    expect(safeFound.find((item) => item.id === "antigravity")?.found).toContain(
      path.join("versions", rel, binName),
    );
  });
});
