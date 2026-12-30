import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Roots } from "../src/server/shared/model.ts";
import { rootsFor } from "../src/server/shared/plan.ts";

export interface PerfFixture {
  home: string;
  roots: Roots;
  skills: number;
  files: number;
  remove: () => Promise<void>;
}

const COMPLEX_MERMAID = [
  "```mermaid",
  "flowchart TD",
  "  Start([Start change]) --> Scope{In scope?}",
  "  Scope -- no --> Backlog[Log in backlog]",
  "  Scope -- yes --> Branch[Create isolated worktree]",
  "  Branch --> Edit[Implement smallest fix]",
  "  Edit --> Check{pnpm check passes?}",
  "  Check -- no --> Repair[Fix root cause]",
  "  Repair --> Check",
  "  Check -- yes --> Prove{Browser proof passes?}",
  "  Prove -- no --> Inspect[Inspect screenshots]",
  "  Inspect --> Edit",
  "  Prove -- yes --> Review{Cross-model review clean?}",
  "  Review -- findings --> Edit",
  "  subgraph Ship [Delivery]",
  "    Review -- approved --> Merge[Merge to main]",
  "    Merge --> CI{CI green?}",
  "    CI -- yes --> Deploy[Deploy & verify live]",
  "    CI -- no --> Rollback[Revert & investigate]",
  "  end",
  "```",
].join("\n");

function mediumMermaid(idx: number): string {
  return [
    "```mermaid",
    "flowchart TD",
    `  A${idx}([Request ${idx}]) --> B${idx}{Cache hit?}`,
    `  B${idx} -- yes --> C${idx}[Return cached]`,
    `  B${idx} -- no --> D${idx}[Scan files]`,
    `  D${idx} --> E${idx}{Valid schema?}`,
    `  E${idx} -- no --> F${idx}[Quarantine copy]`,
    `  E${idx} -- yes --> G${idx}[Update index]`,
    `  G${idx} --> H${idx}[Notify SSE clients]`,
    "```",
  ].join("\n");
}

function smallMermaid(idx: number): string {
  return [
    "```mermaid",
    "flowchart LR",
    `  S${idx}([Input ${idx}]) --> V${idx}{Checks pass?}`,
    `  V${idx} -- yes --> O${idx}[Emit artifact]`,
    `  V${idx} -- no --> R${idx}[Retry once]`,
    `  R${idx} --> V${idx}`,
    "```",
  ].join("\n");
}

const GROUPS = [
  "Coding workflow / Plan",
  "Coding workflow / Build",
  "Coding workflow / Ship",
  "Research / Web",
  "Research / Audit",
  "Design / UI",
  "Design / Docs",
  "Operations",
  "",
] as const;

const MCPS = [
  "browser_bridge",
  "cua_driver",
  "figma_mcp",
  "workspace_mcp",
  "mobile_mcp",
  "metrics_mcp",
  "deploy_mcp",
  "search_mcp",
  "trace_mcp",
  "docs_mcp",
] as const;

const TOOLS = [
  "sync-mac-skills.ps1",
  "profile-check.mjs",
  "capture-shots.mjs",
  "audit-links.mjs",
  "clean-cache.ps1",
  "bench-parse.mjs",
] as const;

export const SKILL_COUNT = 56;

export function skillName(i: number): string {
  if (i === 0) return "workflow-hub";
  if (i === 1) return "diagram-alpha";
  if (i === 2) return "diagram-beta";
  if (i === 3) return "diagram-gamma";
  return `skill-${String(i).padStart(2, "0")}`;
}

/** Deterministic realistic-scale synthetic setup (56 skills, 252 files, 85 nodes, 780 edges, 16 flowcharts). */
export async function createPerfFixture(): Promise<PerfFixture> {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skill-atlas-perf-")));
  let fileCount = 0;

  const write = async (relative: string, content: string) => {
    const target = path.join(home, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf8");
    fileCount += 1;
  };

  const registryRows: string[] = [];
  const syncLines = ["# mirrored skills"];

  for (let i = 0; i < SKILL_COUNT; i += 1) {
    const name = skillName(i);
    const group =
      i < 4
        ? "Coding workflow / Build"
        : i < 14
          ? (GROUPS[i % 3] ?? "")
          : i >= 52
            ? ""
            : (GROUPS[3 + (i % 5)] ?? "");
    registryRows.push(
      `| [${name}](skills/${name}/SKILL.md) | ${group} | ${i % 3 === 0 ? "No" : "Yes"} | Synthetic fixture skill ${i} |`,
    );
    if (i < 40) syncLines.push(name);
  }
  registryRows.push("| [retired-ghost](skills/retired-ghost/SKILL.md) | Retired | Yes | Missing |");
  syncLines.push("vanished-sync");

  const mcpRows = MCPS.map(
    (id, idx) =>
      `| ${id} | ${idx % 2 === 0 ? "Local project" : "Hosted service"} | example/${id} | \`mcp/${id}\` |`,
  );

  await write(
    ".agents/REGISTRY.md",
    [
      "# Agent registry",
      "",
      "## Skills",
      "",
      "| Skill | Group | Customized | Source and notes |",
      "| --- | --- | --- | --- |",
      ...registryRows,
      "",
      "## MCPs",
      "",
      "| Server ID | Customization | Source | Location |",
      "| --- | --- | --- | --- |",
      ...mcpRows,
      "",
    ].join("\n"),
  );

  await write(".agents/skills/.mac-sync", `${syncLines.join("\n")}\n`);

  await write(
    ".agents/AGENTS.md",
    [
      "# Global instructions",
      "",
      "2026-12-16",
      "",
      "Track skills in `REGISTRY.md`. Start major changes with `workflow-hub`, check `diagram-alpha`, and follow [operations note](notes/operations.md) and [verification note](notes/verification.md).",
      "For deployments read [release checklist](notes/release.md) and invoke `mcp__deploy_mcp__ship`.",
      "",
    ].join("\n"),
  );

  await write(".claude/CLAUDE.md", "2026-12-16\n\n@../.agents/AGENTS.md\n");
  await write(".gemini/GEMINI.md", "2026-12-16\n\nSee `~/.agents/AGENTS.md` and `workflow-hub`.\n");

  await write(
    ".agents/notes/operations.md",
    "# Operations\n\nRun `sync-mac-skills.ps1` after updating `workflow-hub` or `diagram-beta`.\n",
  );
  await write(
    ".agents/notes/verification.md",
    "# Verification\n\nUse `capture-shots.mjs` and `mcp__browser_bridge__snapshot` for browser checks.\n",
  );
  await write(
    ".agents/notes/release.md",
    "# Release checklist\n\nVerify `skill-04`, `skill-08`, and `mcp__metrics_mcp__report` before tagging.\n",
  );

  for (const tool of TOOLS) {
    await write(`.agents/tools/${tool}`, `// Synthetic tool ${tool}\nexport const ok = true;\n`);
  }

  for (let i = 0; i < SKILL_COUNT; i += 1) {
    const name = skillName(i);
    const nextA = skillName((i + 1) % SKILL_COUNT);
    const nextB = skillName((i + 7) % SKILL_COUNT);
    const nextC = skillName((i + 13) % SKILL_COUNT);
    const hubMention = i > 0 && i % 4 === 0 ? " Also coordinate with `workflow-hub`." : "";
    const mcpA = MCPS[i % MCPS.length] ?? "browser_bridge";
    const mcpB = MCPS[(i + 3) % MCPS.length] ?? "cua_driver";
    const toolName = TOOLS[i % TOOLS.length] ?? "sync-mac-skills.ps1";

    const extraHubLinks =
      i === 0
        ? Array.from({ length: 12 }, (_, k) => {
            const target = skillName(k + 1);
            return `- Step ${k + 1}: load [\`${target}\`](../${target}/SKILL.md) and verify output.`;
          }).join("\n")
        : "";

    const diagramBlock =
      i === 0
        ? COMPLEX_MERMAID
        : i >= 1 && i <= 5
          ? mediumMermaid(i)
          : i >= 6 && i <= 15
            ? smallMermaid(i)
            : "";

    const brokenLine =
      i % 15 === 1 ? "Broken legacy link: [old spec](references/missing-doc.md).\n" : "";

    const bodyLines = [
      "---",
      `name: ${name}`,
      `description: Synthetic skill ${name} for deterministic performance benchmarking of graph, search, and reader workflows.`,
      i % 9 === 0 ? "disable-model-invocation: true" : "disable-model-invocation: false",
      "---",
      "",
      `# ${name}`,
      "",
      "2026-12-16",
      "",
      `Primary workflow for \`${name}\`. Read \`~/.agents/skills/${nextA}/SKILL.md\`, then consult [reference guide](references/guide.md) and [checklist](references/checklist.md).${hubMention}`,
      `Cross-references ${nextB} and ${nextC} for validation. Calls \`mcp__${mcpA}__run\` and \`mcp__${mcpB}__inspect\`, and invokes \`~/.agents/tools/${toolName}\` and \`scripts/helper.ts\`.`,
      brokenLine,
      extraHubLinks,
      "",
      "| Parameter | Value | Purpose |",
      "| --- | --- | --- |",
      `| \`--mode\` | \`strict-${i}\` | Deterministic validation marker for search queries |`,
      `| \`--budget\` | \`${100 + i * 5}ms\` | Target latency threshold for ${name} |`,
      `| \`--retries\` | \`2\` | Retry policy on transient loopback timeout |`,
      "",
      diagramBlock,
      "",
      "## Detailed guidance",
      "",
      `Keep outputs reproducible across runs for ${name}. When auditing configuration drift, verify frontmatter fields, relative reference links, and MCP server registration parity across Claude Code, Codex, Antigravity, OpenCode, and Cursor. Token redaction happens strictly inside describeServer before scan results reach the browser UI.`,
      "",
    ];

    await write(`.agents/skills/${name}/SKILL.md`, bodyLines.join("\n"));
    await write(
      `.agents/skills/${name}/references/guide.md`,
      [
        `# ${name} guide`,
        "",
        `Return to [SKILL.md](../SKILL.md) or inspect [checklist](checklist.md).`,
        "",
        `This reference explains throughput tuning, layout stability, and cache invalidation for ${name}. Search sentinel: \`latency-budget-${i}\` and \`deterministic-benchmark-token\`.`,
        "",
        "```ts",
        `export function measure_${i}(items: number[]): number {`,
        "  return items.reduce((sum, item) => sum + item, 0);",
        "}",
        "```",
        "",
      ].join("\n"),
    );
    await write(
      `.agents/skills/${name}/references/checklist.md`,
      [
        `# ${name} checklist`,
        "",
        `- Confirm \`${nextA}\` link resolves.`,
        `- Confirm \`mcp__${mcpA}__run\` is registered.`,
        `- Confirm zero warnings in \`pnpm check\` for ${name}.`,
        "",
      ].join("\n"),
    );
    await write(
      `.agents/skills/${name}/scripts/helper.ts`,
      `export const SKILL_ID = "${name}";\nexport const INDEX = ${i};\n`,
    );
    if (i % 7 === 0) {
      await write(
        `.agents/skills/${name}/references/orphan-${i}.md`,
        `# Unreferenced note ${i}\n\nKept to test orphan detection.\n`,
      );
    }
  }

  // Provider configs (5 harnesses, no secrets)
  const claudeMcp: Record<string, { type: string; command: string; args: string[] }> = {};
  for (const id of MCPS.slice(0, 8)) {
    claudeMcp[id] = { type: "stdio", command: `C:/tools/${id}.exe`, args: ["--serve"] };
  }
  await write(".claude.json", JSON.stringify({ mcpServers: claudeMcp }, null, 2));

  const codexToml = MCPS.slice(0, 7)
    .map((id) => `[mcp_servers.${id}]\ncommand = "C:/tools/${id}.exe"\n`)
    .join("\n");
  await write(".codex/config.toml", codexToml);

  const geminiMcp: Record<string, { serverUrl: string }> = {};
  for (const id of MCPS.slice(2, 9)) {
    geminiMcp[id] = { serverUrl: `https://${id}.example.com/mcp` };
  }
  await write(".gemini/config/mcp_config.json", JSON.stringify({ mcpServers: geminiMcp }, null, 2));
  await write(
    ".gemini/config/skills.json",
    JSON.stringify(
      { entries: [{ path: path.join(home, ".agents", "skills"), exclude: [] }] },
      null,
      2,
    ),
  );

  const opencodeMcp: Record<string, { command: string[] }> = {};
  for (const id of MCPS.slice(0, 5)) {
    opencodeMcp[id] = { command: [`C:/tools/${id}.exe`] };
  }
  await write(".config/opencode/opencode.json", JSON.stringify({ mcp: opencodeMcp }, null, 2));
  await write(".cursor/mcp.json", JSON.stringify({ mcpServers: claudeMcp }, null, 2));

  // Junction links for Claude skills (first 44 skills wired, rest unlinked for realistic lens dimming)
  await fs.mkdir(path.join(home, ".claude", "skills"), { recursive: true });
  for (let i = 0; i < 44; i += 1) {
    const name = skillName(i);
    await fs.symlink(
      path.join(home, ".agents", "skills", name),
      path.join(home, ".claude", "skills", name),
      "junction",
    );
  }

  return {
    home,
    roots: rootsFor(home, path.join(home, "atlas-data")),
    skills: SKILL_COUNT,
    files: fileCount,
    remove: () => fs.rm(home, { recursive: true, force: true }),
  };
}
