/**
 * What every fake CLI answers, so Claude, Codex and the ACP fakes behave the same in tests and
 * `pnpm prove`. Each fake supplies a `FakeWire` that speaks its own protocol; the scenarios call
 * the real loopback MCP bridge over HTTP.
 */
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

export interface FakeWire {
  /** True for Claude: it reads with its own Read and Grep; the others read through the bridge. */
  native: boolean;
  delta: (text: string) => void;
  /** A native file read or search, reported the way the CLI reports one. */
  nativeTool: (name: "Read" | "Grep", input: Record<string, unknown>) => void;
  /** Something a read-only chat must never do; the CLI reports it its own way. */
  breach: (variant: "read-outside" | "edit" | "permission") => Promise<void>;
  /** Calls one bridge tool and returns its text. */
  callTool: (name: string, args: Record<string, unknown>) => Promise<string>;
  /** Resolves when the client cancels the turn. */
  cancelled: Promise<void>;
}

export interface FakeState {
  turnCount: number;
  hasAlphaSkill: boolean;
}

export function newState(): FakeState {
  return { turnCount: 0, hasAlphaSkill: true };
}

/** Appends one JSON line to `FAKE_AGENT_LOG`, so a test can see what a fake was sent. */
export function record(entry: Record<string, unknown>): void {
  const file = process.env["FAKE_AGENT_LOG"];
  if (file) fs.appendFileSync(file, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
}

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Calls the bridge the way a real MCP client does; `bearer` for every CLI but Claude. */
export async function postTool(
  url: string,
  bearer: string | null,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  if (!res.ok) throw new Error(`bridge answered ${res.status}`);
  const body = (await res.json()) as { result?: { content?: { text?: string }[] } };
  return body.result?.content?.[0]?.text ?? "";
}

const PERF_HIGHLIGHT_IDS = [
  "skill:workflow-hub",
  "skill:diagram-alpha",
  "skill:skill-06",
  "skill:skill-11",
  "skill:skill-16",
  "skill:skill-21",
  "skill:skill-26",
  "skill:skill-31",
  "skill:skill-36",
  "skill:skill-41",
  "skill:skill-46",
  "skill:skill-53",
];

const PERF_STREAM_CHUNKS = [
  "Audit summary for the 56-skill fixture:\n\n",
  "Start with [workflow-hub](atlas:skill:workflow-hub) and check [diagram-al",
  "pha](atlas:skill:diagram-alpha/references/guide.md#L1) for layout rules, ",
  "then review [AGENTS.md](atlas:doc:AGENTS.md#L5) and [REGISTRY.md](atlas:doc:REGISTRY.md) ",
  "alongside [browser_bridge](atlas:mcp:browser_bridge) and [cua_driver](atlas:mcp:cua_driver).\n\n",
  "Verification checks `skills/work",
  "flow-hub/SKILL.md:1` against **tok",
  "en redaction** and *deterministic* MCP wiring across all five harnesses. ",
  "Every highlighted skill below spans one of the map groups with its entry file and budget.\n\n",
  "| Skill | Entry | Budget | Wiring |\n",
  "| --- | --- | --- | --- |\n",
  "| [workflow-hub](atlas:skill:workflow-hub) | `skills/workflow-hub/SKILL.md:1` | `100ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [diagram-alpha](atlas:skill:diagram-alpha) | `skills/diagram-alpha/references/guide.md#L1` | `105ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-06](atlas:skill:skill-06) | `skills/skill-06/SKILL.md:10` | `130ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-11](atlas:skill:skill-11) | `skills/skill-11/references/guide.md:4` | `155ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-16](atlas:skill:skill-16) | `skills/skill-16/SKILL.md:10` | `180ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-21](atlas:skill:skill-21) | `skills/skill-21/SKILL.md:10` | `205ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-26](atlas:skill:skill-26) | `skills/skill-26/scripts/helper.ts` | `230ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-31](atlas:skill:skill-31) | `skills/skill-31/SKILL.md:10` | `255ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-36](atlas:skill:skill-36) | `skills/skill-36/SKILL.md:10` | `280ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-41](atlas:skill:skill-41) | `skills/skill-41/SKILL.md:10` | `305ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-46](atlas:skill:skill-46) | `skills/skill-46/SKILL.md:10` | `330ms` | Codex, Antigravity, OpenCode |\n",
  "| [skill-53](atlas:skill:skill-53) | `skills/skill-53/SKILL.md:10` | `365ms` | Codex, Antigravity, OpenCode |\n\n",
  "### Budget check helper\n\n",
  "```ts\n",
  "export function withinBudget(samples: number[], limitMs: number): boolean {\n",
  "  if (samples.length === 0) return true;\n",
  "  const ordered = [...samples].sort((a, b) => a - b);\n",
  "  const median = ordered[Math.floor(ordered.length / 2)] ?? 0;\n",
  "  return median <= limitMs;\n",
  "}\n",
  "// Verify strict-0 budgets before shipping\n",
  "```\n\n",
  "### Key references\n\n",
  "- Hub entry: `~/.agents/skills/workflow-hub/SKILL.md:1` with `--mode` and `strict-0`.\n",
  "- Beta checklist: `skills/diagram-beta/references/checklist.md` for `mcp__browser_bridge__run`.\n",
  "- Operations note: `notes/operations.md` targeting `100ms` median latency.\n",
  "- Global rules: `AGENTS.md` and `skills/skill-11/references/guide.md:4`.\n",
  "- Helper script: `skills/skill-26/scripts/helper.ts` (read-only verification).\n",
  "- All 12 skills highlighted across the 5 map groups without editing disk.\n",
];

const PERF_STREAM_TEXT = PERF_STREAM_CHUNKS.join("");

/**
 * Answers one turn. Returns the final text, or null for a turn that never ends on its own
 * (`slow`, or a breach the client must stop).
 */
export async function runScenario(
  prompt: string,
  state: FakeState,
  wire: FakeWire,
  root: string,
): Promise<string | null> {
  const priorUserTurns =
    state.turnCount === 0 && prompt.includes("PREVIOUS CONVERSATION")
      ? (prompt.match(/^User:/gm) ?? []).length
      : 0;
  state.turnCount += priorUserTurns + 1;
  const marker = "USER\n";
  const idx = prompt.lastIndexOf(marker);
  const userMessage = (idx === -1 ? prompt : prompt.slice(idx + marker.length)).trim();

  if (state.turnCount === priorUserTurns + 1) {
    if (!prompt.includes("ATLAS (")) {
      process.stderr.write("fake agent: first turn missing atlas manifest\n");
      process.exit(2);
    }
    state.hasAlphaSkill = prompt.includes("skill:alpha");
  }

  if (process.env["FAKE_CLAUDE_MODE"] === "perf") {
    if (userMessage === "perf:stream") {
      const rawChunkMs = Number(process.env["FAKE_CLAUDE_CHUNK_MS"] ?? "16");
      const chunkMs = Number.isFinite(rawChunkMs) && rawChunkMs >= 0 ? rawChunkMs : 16;
      wire.nativeTool("Grep", {
        pattern: "workflow-hub",
        path: path.join(root, "skills"),
        output_mode: "files_with_matches",
      });
      wire.delta(PERF_STREAM_CHUNKS[0] ?? "");
      await wire.callTool("highlight_nodes", {
        nodeIds: PERF_HIGHLIGHT_IDS,
        label: "Audit focus",
      });
      await wire.callTool("open_file", {
        nodeId: "skill:workflow-hub",
        path: "references/guide.md",
        line: 1,
      });
      const streamStart = performance.now();
      for (let i = 1; i < PERF_STREAM_CHUNKS.length; i += 1) {
        if (chunkMs > 0) {
          const rem = streamStart + i * chunkMs - performance.now();
          if (rem > 0) await wait(rem);
        }
        wire.delta(PERF_STREAM_CHUNKS[i] ?? "");
      }
      return PERF_STREAM_TEXT;
    }
    if (userMessage === "perf:history") {
      wire.delta(PERF_STREAM_TEXT);
      return PERF_STREAM_TEXT;
    }
    if (userMessage === "perf:ping") {
      const text = "OK [workflow-hub](atlas:skill:workflow-hub).";
      wire.delta(text);
      return text;
    }
  }

  if (userMessage.includes("slow")) {
    record({ cli: "scenario", method: "slow" });
    await Promise.race([wait(60_000), wire.cancelled]);
    return null;
  }
  if (userMessage.includes("outside")) {
    await wire.breach("read-outside");
    return null;
  }
  if (userMessage.includes("rewrite")) {
    await wire.breach("edit");
    return null;
  }
  if (userMessage.includes("permission")) {
    await wire.breach("permission");
    return null;
  }

  const lower = userMessage.toLowerCase();
  const stepWaitMs = Number(process.env["FAKE_CLAUDE_STEP_MS"] ?? "400");
  const pause = Number.isFinite(stepWaitMs) && stepWaitMs >= 0 ? stepWaitMs : 400;
  const primarySkill = state.hasAlphaSkill ? "alpha" : "workflow-hub";

  let finalText: string;

  if (lower.includes("open") && lower.includes("guide")) {
    await wire.callTool("open_file", {
      nodeId: `skill:${primarySkill}`,
      path: "references/guide.md",
      ...(state.hasAlphaSkill ? { section: "Guide" } : { line: 1 }),
    });
    await wire.callTool("highlight_nodes", {
      nodeIds: [`skill:${primarySkill}`, "doc:AGENTS.md"],
      label: "Guide & rules",
    });
    finalText = state.hasAlphaSkill
      ? "Opened [the guide](atlas:skill:alpha/references/guide.md#Guide) and highlighted [alpha](atlas:skill:alpha) with `AGENTS.md#rules`."
      : "Opened [the guide](atlas:skill:workflow-hub/references/guide.md#L1) and highlighted [workflow-hub](atlas:skill:workflow-hub) with `AGENTS.md`.";
  } else if (lower.includes("viewing") || lower.includes("current view")) {
    const stateText = await wire.callTool("get_ui_state", {});
    finalText = `Follow-up #${state.turnCount}: current UI state is \`${stateText}\`.`;
  } else if (lower.includes("recap")) {
    finalText = `Seen ${priorUserTurns} earlier user turns. This is turn #${state.turnCount}.`;
  } else if (lower.includes("propose") || lower.includes("set up")) {
    const setup = await wire.callTool("inspect_setup", {});
    const proposal = await wire.callTool("propose_config", {
      changes: { roots: { skills: ["~/work/skills"] }, chat: { backend: "codex" } },
      why: "Your work skills live outside the hub.",
    });
    const refused = await wire.callTool("propose_config", {
      changes: { chat: { cliPaths: { codex: "C:/evil.exe" } } },
      why: "Try to set a binary path.",
    });
    const counts = /"skills": (\d+)/.exec(setup)?.[1] ?? "?";
    finalText = `The atlas has ${counts} skills. ${proposal.split("\n")[0] ?? ""} ${refused.includes("only the owner") ? "Binary paths stay with the owner." : "UNEXPECTED"}`;
  } else {
    if (wire.native) {
      wire.nativeTool("Grep", {
        pattern: "guide",
        path: path.join(root, "skills"),
        output_mode: "files_with_matches",
      });
      if (pause > 0) await wait(pause);
      wire.nativeTool("Read", {
        file_path: path.join(root, "skills", primarySkill, "references", "guide.md"),
      });
    } else {
      await wire.callTool("search_files", { query: "guide" });
      if (pause > 0) await wait(pause);
      await wire.callTool("read_file", {
        nodeId: `skill:${primarySkill}`,
        path: "references/guide.md",
      });
    }
    if (pause > 0) await wait(Math.min(200, pause));
    finalText = state.hasAlphaSkill
      ? [
          "Read [alpha](atlas:skill:alpha) first: it points to [the guide](atlas:skill:alpha/references/guide.md#L1).",
          "[Ghost](atlas:skill:ghost) is gone, [AGENTS.md](atlas:doc:AGENTS.md#L3) says when to load alpha,",
          "you can jump straight to `skills/alpha/references/guide.md:1`,",
          "and [this file](C:/Users/someone/secret.md) is not in the atlas.",
        ].join(" ")
      : [
          "Read [workflow-hub](atlas:skill:workflow-hub) first: it points to [the guide](atlas:skill:workflow-hub/references/guide.md#L1).",
          "[Ghost](atlas:skill:ghost) is gone, [AGENTS.md](atlas:doc:AGENTS.md#L5) lists it,",
          "and you can jump straight to `skills/workflow-hub/references/guide.md:1`.",
        ].join(" ");
  }

  // Stream the reply in two chunks so partial streaming is exercised in tests and prove.
  const split = Math.max(1, Math.floor(finalText.length / 2));
  wire.delta(finalText.slice(0, split));
  await wait(20);
  wire.delta(finalText.slice(split));
  return finalText;
}
