import { describe, expect, it } from "vitest";
import type { AtlasNode, DocRole, SkillNode } from "../src/shared/atlas.ts";
import { focusOrder, nextFocusStep } from "../src/web/features/graph/focusOrder.ts";
import { buildIndex } from "../src/web/shared/utils/atlasIndex.ts";

const AT = "2026-12-24T00:00:00Z";

function skill(name: string, group: string, subgroup: string | null, order: number): SkillNode {
  return {
    id: `skill:${name}`,
    kind: "skill",
    name,
    path: `C:/fake/${name}/SKILL.md`,
    description: name,
    frontmatter: {},
    userInvoked: false,
    linkTarget: null,
    registry: { label: name, customized: null, notes: "", group, subgroup, order },
    group: { name: group, subgroup, order, source: "registry" },
    macSynced: false,
    visibility: {},
    files: [],
    bytes: 10,
    skillTokens: 2,
    descriptionTokens: 1,
    lastDated: null,
    modifiedAt: AT,
  };
}

function doc(name: string, role: DocRole): AtlasNode {
  return {
    id: `doc:${name}`,
    kind: "doc",
    name,
    path: `C:/fake/${name}`,
    role,
    files: [],
    lastDated: null,
    modifiedAt: AT,
  };
}

function mcp(name: string): AtlasNode {
  const id = `mcp:${name}`;
  return { id, kind: "mcp", name, transport: null, target: null, registeredIn: [], registry: null };
}

/** Listed in no useful order, as a scan may find them. */
const index = buildIndex({
  generatedAt: AT,
  damagedCopy: null,
  home: "C:/fake",
  agentsRoot: "C:/fake/.agents",
  nodes: [
    mcp("server"),
    skill("ship", "Coding", "Ship", 2),
    skill("build-b", "Coding", "Build", 1),
    doc("notes/setup.md", "note"),
    skill("build-a", "Coding", "Build", 0),
    skill("search", "Research", null, 3),
    doc("AGENTS.md", "instructions"),
    {
      id: "provider:claude",
      kind: "provider",
      name: "Claude Code",
      provider: "claude",
      wiring: [],
    },
  ],
  edges: [],
  findings: [],
});

const chat = (...nodeIds: string[]) => ({ kind: "chat" as const, nodeIds, label: "Picked" });
const everything = chat(...index.nodes.keys());

describe("stepping through a focus", () => {
  it("goes lane by lane from the left and down each lane, whatever order Chat named them in", () => {
    expect(focusOrder(index, everything)).toEqual([
      "provider:claude",
      "doc:AGENTS.md",
      "doc:notes/setup.md",
      // Sub-groups stand side by side, so the first row of both comes before the second row.
      "skill:build-a",
      "skill:ship",
      "skill:build-b",
      "skill:search",
      "mcp:server",
    ]);
    expect(focusOrder(index, chat("mcp:server", "skill:gone", "doc:AGENTS.md"))).toEqual([
      "doc:AGENTS.md",
      "mcp:server",
    ]);
  });

  it("starts at either end and goes round", () => {
    const picked = chat("mcp:server", "skill:ship", "doc:AGENTS.md");
    expect(nextFocusStep(index, picked, null, 1)).toBe("doc:AGENTS.md");
    expect(nextFocusStep(index, picked, null, -1)).toBe("mcp:server");
    expect(nextFocusStep(index, picked, "skill:ship", 1)).toBe("mcp:server");
    expect(nextFocusStep(index, picked, "mcp:server", 1)).toBe("doc:AGENTS.md");
    expect(nextFocusStep(index, picked, "doc:AGENTS.md", -1)).toBe("mcp:server");
  });

  it("has nowhere to go without a focus, under a lens or with one card", () => {
    expect(nextFocusStep(index, null, null, 1)).toBeNull();
    expect(nextFocusStep(index, { kind: "lens", provider: "claude" }, null, 1)).toBeNull();
    expect(nextFocusStep(index, { kind: "problems" }, null, 1)).toBeNull();
    expect(nextFocusStep(index, chat("mcp:server"), null, 1)).toBeNull();
  });
});
