import { describe, expect, it } from "vitest";
import type { AtlasNode, DocNode, NodeKind, SkillNode } from "../src/shared/atlas.ts";
import { duplicateCardOrigins } from "../src/web/features/graph/model.ts";
import { groupSkills } from "../src/web/shared/utils/skillGroups.ts";
import {
  computeLayout,
  FRAME_PAD,
  GROUP_HEAD,
  type Layout,
  type LayoutEdge,
  type LayoutGroup,
  type LayoutNode,
} from "../src/web/features/graph/layout.ts";

function node(id: string, kind: NodeKind, bucket?: number, isNote?: boolean): LayoutNode {
  return {
    id,
    kind,
    name: id,
    w: kind === "skill" ? 248 : 192,
    h: 40,
    ...(bucket === undefined ? {} : { bucket }),
    ...(isNote ? { isNote } : {}),
  };
}

function group(id: string, subgroups: [string | null, string[]][], collapsed = false): LayoutGroup {
  return { id, collapsed, subgroups: subgroups.map(([name, ids]) => ({ name, ids })) };
}

const STAGES = ["Plan", "Build", "Check", "Prove", "Review", "Ship"];
const stageSkills = STAGES.map((stage) => `s-${stage.toLowerCase()}`);

const nodes: LayoutNode[] = [
  node("claude", "provider"),
  node("agents", "doc", 0),
  node("registry", "doc", 1),
  node("note-a", "doc", 2, true),
  ...stageSkills.map((id) => node(id, "skill")),
  node("s-ship-2", "skill"),
  node("tool-a", "skill"),
  node("tool-b", "skill"),
  node("tool-c", "skill"),
  node("tool-d", "skill"),
  node("loose", "skill"),
  node("mcp-a", "mcp"),
  node("mcp-b", "mcp"),
  node("helper", "tool"),
];

const groups: LayoutGroup[] = [
  group("group:workflow", [
    ...STAGES.slice(0, 5).map((stage): [string, string[]] => [stage, [`s-${stage.toLowerCase()}`]]),
    ["Ship", ["s-ship", "s-ship-2"]],
  ]),
  group("group:tools", [[null, ["tool-a", "tool-b", "tool-c", "tool-d"]]]),
  group("group:", [[null, ["loose"]]]),
];

const edges: LayoutEdge[] = [
  { source: "agents", target: "tool-d" },
  { source: "note-a", target: "s-plan" },
  { source: "registry", target: "tool-d" },
  { source: "tool-d", target: "mcp-a" },
  { source: "s-plan", target: "mcp-b" },
  { source: "s-plan", target: "helper" },
];

const at = (layout: Layout, id: string) =>
  layout.positions.get(id) ?? { x: Number.NaN, y: Number.NaN };
const frame = (layout: Layout, id: string) => layout.frames.find((item) => item.id === id);

function expectNoOverlap(layout: Layout, list: LayoutNode[]): void {
  const boxes = list
    .filter((item) => layout.positions.has(item.id))
    .map((item) => ({ ...item, ...at(layout, item.id) }));
  for (const first of boxes) {
    for (const second of boxes) {
      if (first.id >= second.id) continue;
      const apart =
        first.x + first.w <= second.x ||
        second.x + second.w <= first.x ||
        first.y + first.h <= second.y ||
        second.y + second.h <= first.y;
      expect(apart, `${first.id} overlaps ${second.id}`).toBe(true);
    }
  }
}

describe("computeLayout with groups", () => {
  const layout = computeLayout(nodes, edges, { framed: true, groups });

  it("places every card without overlaps, lanes left to right", () => {
    expect([...layout.positions.keys()].sort()).toEqual(nodes.map((item) => item.id).sort());
    expectNoOverlap(layout, nodes);
    const lane = frame(layout, "group:workflow");
    expect(at(layout, "agents").x + 192).toBeLessThan(lane?.x ?? 0);
    expect(at(layout, "mcp-a").x).toBeGreaterThan((lane?.x ?? 0) + (lane?.w ?? 0));
  });

  it("stacks group frames down the Skills lane, each holding its skills", () => {
    expect(layout.frames.map((item) => item.id)).toEqual(groups.map((item) => item.id));
    for (const [index, current] of layout.frames.entries()) {
      const next = layout.frames[index + 1] ?? { y: Number.POSITIVE_INFINITY };
      expect(next.y).toBeGreaterThan(current.y + current.h);
      expect(current.x).toBe(layout.frames[0]?.x);
      expect(current.w).toBe(layout.frames[0]?.w);
      const members = groups[index]?.subgroups.flatMap((item) => item.ids) ?? [];
      for (const id of members) {
        const place = at(layout, id);
        expect(place.x).toBeGreaterThanOrEqual(current.x);
        expect(place.x + 248).toBeLessThanOrEqual(current.x + current.w);
        expect(place.y).toBeGreaterThanOrEqual(current.y + GROUP_HEAD);
        expect(place.y + 40).toBeLessThanOrEqual(current.y + current.h);
      }
    }
  });

  it("wraps six sub-groups into two rows of three columns, in the given order", () => {
    const columns = [...new Set(stageSkills.map((id) => at(layout, id).x))];
    expect(columns).toHaveLength(3);
    const [plan, build, check, prove, review, ship] = stageSkills.map((id) => at(layout, id));
    expect(plan?.x).toBeLessThan(build?.x ?? 0);
    expect(build?.x).toBeLessThan(check?.x ?? 0);
    expect(prove?.x).toBe(plan?.x);
    expect(review?.x).toBe(build?.x);
    expect(ship?.x).toBe(check?.x);
    expect(prove?.y).toBeGreaterThan((plan?.y ?? 0) + 40);
    // The second skill of a sub-group sits under the first.
    expect(at(layout, "s-ship-2")).toEqual({ x: ship?.x, y: (ship?.y ?? 0) + 50 });
    const names = layout.labels
      .filter((label) => label.level === "subgroup")
      .map((label) => label.text);
    expect(names).toEqual(STAGES);
  });

  it("splits a group without sub-groups into columns read downward, with no names", () => {
    const [a, b, c, d] = ["tool-a", "tool-b", "tool-c", "tool-d"].map((id) => at(layout, id));
    expect(b).toEqual({ x: a?.x, y: (a?.y ?? 0) + 50 });
    expect(c?.y).toBe(a?.y);
    expect(c?.x).toBeGreaterThan(a?.x ?? 0);
    expect(d?.x).toBe(c?.x);
    expect(layout.labels.some((label) => label.id.startsWith("group:tools/"))).toBe(false);
  });

  it("folds a group to a compact bar, shrinks the lane when all fold, and moves groups below up", () => {
    const folded = computeLayout(nodes, edges, {
      framed: true,
      groups: groups.map((item) => ({ ...item, collapsed: item.id === "group:workflow" })),
    });
    const bar = frame(folded, "group:workflow");
    expect(bar?.h).toBe(GROUP_HEAD);
    // It ends where the first column of the open groups below ends, so its links have the gutter.
    expect((bar?.x ?? 0) + (bar?.w ?? 0)).toBe(at(folded, "tool-a").x + 248);
    expect(at(folded, "tool-c").x).toBeGreaterThan((bar?.x ?? 0) + (bar?.w ?? 0));
    for (const id of [...stageSkills, "s-ship-2"]) expect(folded.positions.has(id)).toBe(false);
    expect(folded.labels.some((label) => label.level === "subgroup")).toBe(false);
    expect(frame(folded, "group:tools")?.y).toBeLessThan(frame(layout, "group:tools")?.y ?? 0);
    // Folding all groups collapses the Skills lane to compact width and pulls MCP servers left.
    const allFolded = computeLayout(nodes, edges, {
      framed: true,
      groups: groups.map((item) => ({ ...item, collapsed: true })),
    });
    expect(allFolded.frames.every((item) => item.w === FRAME_PAD + 248)).toBe(true);
    expect(at(allFolded, "mcp-a").x).toBeLessThan(at(layout, "mcp-a").x);
    // Folding reorders no other column.
    const order = (result: Layout, ids: string[]) =>
      [...ids].sort((a, b) => at(result, a).y - at(result, b).y);
    expect(order(folded, ["agents", "registry"])).toEqual(order(layout, ["agents", "registry"]));
    expect(order(folded, ["mcp-a", "mcp-b"])).toEqual(order(layout, ["mcp-a", "mcp-b"]));
  });

  it("keeps notes below instructions and MCP servers above tools even when links pull across them", () => {
    expect(at(layout, "mcp-a").x).toBe(at(layout, "helper").x);
    expect(at(layout, "helper").y).toBeGreaterThan(
      Math.max(at(layout, "mcp-a").y, at(layout, "mcp-b").y) + 40,
    );
    expect(at(layout, "agents").y).toBeLessThan(at(layout, "registry").y);
    expect(at(layout, "registry").y + 40).toBeLessThan(at(layout, "note-a").y);
    expect(
      layout.labels
        .filter((label) => label.level === "lane")
        .map((label) => [label.id, label.count]),
    ).toEqual([
      ["lane:providers", 1],
      ["lane:docs", 2],
      ["lane:notes", 1],
      ["lane:skills", 12],
      ["lane:mcps", 2],
      ["lane:tools", 1],
    ]);
  });
});

describe("computeLayout without groups", () => {
  it("draws no frames and splits the skills into up to three columns", () => {
    const skills = ["a", "b", "c", "d", "e", "f", "g"];
    const layout = computeLayout(
      [node("agents", "doc"), ...skills.map((id) => node(id, "skill")), node("mcp", "mcp")],
      [],
      { framed: false, groups: [group("group:", [[null, skills]])] },
    );
    expect(layout.frames).toEqual([]);
    expect(new Set(skills.map((id) => at(layout, id).x)).size).toBe(3);
    expect(at(layout, "a").y).toBe(0);
    expect(at(layout, "b").y).toBe(50);
    expect(layout.labels.map((label) => label.id)).toEqual([
      "lane:docs",
      "lane:skills",
      "lane:mcps",
    ]);
  });
});

function skill(name: string, row: number | null, path: string | null): SkillNode {
  const [group, subgroup] = path?.split(" / ") ?? [];
  return {
    id: `skill:${name}`,
    kind: "skill",
    name,
    path: "",
    description: "",
    frontmatter: {},
    userInvoked: false,
    linkTarget: null,
    registry:
      row === null
        ? null
        : {
            label: name,
            customized: null,
            notes: "",
            group: group ?? null,
            subgroup: subgroup ?? null,
            order: row,
          },
    group:
      row === null || !group
        ? null
        : { name: group, subgroup: subgroup ?? null, order: row, source: "registry" },
    macSynced: false,
    visibility: {},
    files: [],
    bytes: 0,
    skillTokens: 0,
    descriptionTokens: 0,
    lastDated: null,
    modifiedAt: "",
  };
}

describe("groupSkills", () => {
  const lane = groupSkills([
    skill("zeta", 0, "Coding workflow / Plan"),
    skill("unlisted-b", null, null),
    skill("alpha", 1, "Coding workflow / Build"),
    skill("listed-loose", 2, null),
    skill("meta", 3, "Meta"),
    skill("beta", 4, "coding workflow / plan"),
    skill("odd", 5, "Coding workflow"),
    skill("unlisted-a", null, null),
  ] satisfies AtlasNode[]);

  it("keeps the registry's order for groups, sub-groups and skills, with Ungrouped last", () => {
    expect(lane.framed).toBe(true);
    expect(lane.groups.map((item) => item.name)).toEqual(["Coding workflow", "Meta", "Ungrouped"]);
    expect(lane.groups[0]?.subgroups).toEqual([
      { name: "Plan", ids: ["skill:zeta", "skill:beta"] },
      { name: "Build", ids: ["skill:alpha"] },
      { name: "Other", ids: ["skill:odd"] },
    ]);
    expect(lane.groups[1]?.subgroups).toEqual([{ name: null, ids: ["skill:meta"] }]);
    expect(lane.groups[2]?.ids).toEqual([
      "skill:listed-loose",
      "skill:unlisted-a",
      "skill:unlisted-b",
    ]);
  });

  it("puts every skill in one unframed group when none has a group", () => {
    const plain = groupSkills([skill("b", 1, null), skill("a", null, null), skill("c", 0, null)]);
    expect(plain.framed).toBe(false);
    expect(plain.groups).toHaveLength(1);
    expect(plain.groups[0]?.subgroups).toEqual([
      { name: null, ids: ["skill:c", "skill:b", "skill:a"] },
    ]);
  });
});

function docNode(id: string, name: string, path: string): DocNode {
  return {
    id,
    kind: "doc",
    role: "instructions",
    name,
    path,
    files: [],
    lastDated: null,
    modifiedAt: "",
  };
}

describe("duplicateCardOrigins", () => {
  const docs: AtlasNode[] = [
    docNode("doc:AGENTS.md", "AGENTS.md", "/home/u/.agents/AGENTS.md"),
    docNode("doc:@opencode/AGENTS.md", "AGENTS.md", "/home/u/.config/opencode/AGENTS.md"),
    docNode("doc:@portal/AGENTS.md", "AGENTS.md", "/code/portal/AGENTS.md"),
    docNode("doc:@portal/README.md", "README.md", "/code/portal/README.md"),
  ];

  it("tags project vs global duplicates by real path, never mislabeling global @provider docs", () => {
    const origins = duplicateCardOrigins(docs, {
      id: "portal",
      name: "customer-portal-web",
      path: "/code/portal",
    });
    expect(Object.fromEntries(origins)).toEqual({
      "doc:AGENTS.md": "Global",
      "doc:@opencode/AGENTS.md": "Global",
      "doc:@portal/AGENTS.md": "customer-portal-web",
    });
  });

  it("adds no origin tags in Global scope", () => {
    const origins = duplicateCardOrigins(docs.slice(0, 2), {
      id: "global",
      name: "Global",
      path: null,
    });
    expect(origins.size).toBe(0);
  });
});
