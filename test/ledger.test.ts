import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { audit } from "../src/server/features/audit/checks.ts";
import { scan } from "../src/server/features/scan/scan.ts";
import { scanWorkspace } from "../src/server/features/scan/workspace.ts";
import type { ScanResult } from "../src/server/shared/model.ts";
import type { AtlasNode, Finding, Severity } from "../src/shared/atlas.ts";
import {
  buildLedger,
  findingTarget,
  lanesOpenAtFirst,
  orderedSummaryFindings,
  sharedNameFolders,
  summaryFindings,
  type LedgerLane,
} from "../src/web/shared/utils/ledger.ts";
import { findingLabels } from "../src/web/shared/utils/findingLabels.ts";
import { createFixture, type Fixture } from "./fixture.ts";

let fixture: Fixture;
let nodes: ReadonlyMap<string, AtlasNode>;
let scanned: Finding[];
let result: ScanResult;

beforeAll(async () => {
  fixture = await createFixture();
  await fixture.write(
    ".agents/skills/delta/references/ab`cd.md",
    "# Notes\n\nSee `~/nowhere/gone.txt`, [this](missing.md) and `mcp__absent_mcp__run`.\n",
  );
  await fixture.write("code/app/.claude/skills/alpha/SKILL.md", "---\nname: alpha\n---\n");
  await fixture.write("code/app/AGENTS.md", "# App\n");
  result = await scan(fixture.roots);
  nodes = new Map(result.nodes.map((node) => [node.id, node]));
  scanned = audit(result).map((finding) => ({ ...finding, dismissed: false }));
});

afterAll(async () => {
  await fixture.remove();
});

function finding(id: string, severity: Severity, nodeId: string, dismissed = false): Finding {
  return {
    id,
    rule: "missing-path",
    severity,
    title: id,
    detail: id,
    nodeId,
    file: null,
    line: null,
    dismissed,
  };
}

/** Each lane's items with the ids they show, dismissed ones in brackets. */
function drawn(lanes: readonly LedgerLane[]): Record<string, string[]> {
  return Object.fromEntries(
    lanes
      .filter((lane) => lane.items.length > 0)
      .map((lane) => [
        lane.id,
        lane.items.map(
          (item) =>
            `${item.node.id} ${[
              ...item.open.map((open) => open.id),
              ...item.dismissed.map((dismissed) => `(${dismissed.id})`),
            ].join(" ")}`,
        ),
      ]),
  );
}

const MIXED = [
  finding("beta-warning", "warning", "skill:beta"),
  finding("beta-note", "info", "skill:beta"),
  finding("alpha-note", "info", "skill:alpha"),
  finding("delta-error", "error", "skill:delta"),
  finding("setup-note", "info", "doc:notes/setup.md"),
];

describe("buildLedger", () => {
  it("lists lanes in map order, note files apart from instructions, and leaves out empty lanes", () => {
    const lanes = buildLedger(nodes, [], "all", false);
    expect(lanes.map((lane) => `${lane.label} ${lane.nodes.length}`)).toEqual([
      "Providers 2",
      "Instructions 4",
      "Note files 1",
      "Skills 4",
      "MCP servers 2",
      "Tools 1",
    ]);
    const withoutTools = new Map([...nodes].filter(([, node]) => node.kind !== "tool"));
    expect(buildLedger(withoutTools, [], "all", false).map((lane) => lane.id)).not.toContain(
      "tool",
    );
    expect(buildLedger(new Map(), [], "all", false)).toEqual([]);
  });

  it("puts items by their worst finding, then scan order", () => {
    expect(drawn(buildLedger(nodes, MIXED, "all", false))).toEqual({
      note: ["doc:notes/setup.md setup-note"],
      skill: [
        "skill:delta delta-error",
        "skill:beta beta-warning beta-note",
        "skill:alpha alpha-note",
      ],
    });
  });

  it("holds an item's place as its findings are dismissed, and shows them last on request", () => {
    const some = MIXED.map((item) => ({
      ...item,
      dismissed: item.id === "delta-error" || item.id === "beta-warning",
    }));
    expect(drawn(buildLedger(nodes, some, "all", false))["skill"]).toEqual([
      "skill:beta beta-note",
      "skill:alpha alpha-note",
    ]);
    expect(drawn(buildLedger(nodes, some, "all", true))["skill"]).toEqual([
      "skill:delta (delta-error)",
      "skill:beta beta-note (beta-warning)",
      "skill:alpha alpha-note",
    ]);
  });

  it("does not call a lane clean when the severity filter is all that empties it", () => {
    const lanes = buildLedger(nodes, MIXED, "error", false);
    expect(drawn(lanes)).toEqual({ skill: ["skill:delta delta-error"] });
    expect(lanes.filter((lane) => lane.clean).map((lane) => lane.id)).toEqual([
      "provider",
      "doc",
      "mcp",
      "tool",
    ]);
  });
});

describe("lanesOpenAtFirst", () => {
  const openAtFirst = (findings: Finding[]) => [
    ...lanesOpenAtFirst(buildLedger(nodes, findings, "all", false), findings.length),
  ];

  it("opens every lane while three or fewer findings are open", () => {
    expect(openAtFirst(MIXED.slice(2))).toEqual(expect.arrayContaining(["note", "skill"]));
  });

  it("otherwise opens the first lane with an error, or the first with anything open", () => {
    expect(openAtFirst(MIXED)).toEqual(["skill"]);
    const calm = [
      ...MIXED.filter((item) => item.severity !== "error"),
      finding("beta-second-note", "info", "skill:beta"),
    ];
    expect(openAtFirst(calm)).toEqual(["note"]);
  });
});

describe("orderedSummaryFindings", () => {
  const ids = (findings: readonly Finding[]) => findings.map((item) => item.id);

  it("runs in the order the summary shows, without dismissed findings", () => {
    const some = [...MIXED, finding("gone", "error", "provider:claude", true)];
    expect(ids(orderedSummaryFindings(nodes, some, "all"))).toEqual([
      "setup-note",
      "delta-error",
      "beta-warning",
      "beta-note",
      "alpha-note",
    ]);
    expect(ids(orderedSummaryFindings(nodes, some, "warning"))).toEqual(["beta-warning"]);
  });

  it("falls back to every finding when the filtered severity has none left", () => {
    const calm = MIXED.filter((item) => item.severity !== "error");
    expect(orderedSummaryFindings(nodes, calm, "error")).toHaveLength(calm.length);
  });
});

describe("findingTarget", () => {
  it("reads the path or name out of what the audit really says", () => {
    const targets = scanned.map((item) => [item.rule, findingTarget(item)]);
    expect(targets).toEqual(
      expect.arrayContaining([
        ["mac-sync-unknown", "vanished"],
        ["broken-skill-reference", "skills/ghost/SKILL.md"],
        ["registry-stale-row", "ghost"],
        ["broken-link", "references/missing.md"],
        ["broken-file-reference", "scripts/run.ps1"],
        ["unreferenced-file", "references/orphan.md"],
        ["unreferenced-file", "references/ab`cd.md"],
        ["missing-path", "~/nowhere/gone.txt"],
        ["unknown-mcp-server", "absent_mcp"],
        ["invocation-mismatch", null],
        ["claude-link-missing", null],
        ["provider-wiring", "~/.codex/AGENTS.md"],
        ["claude-only-skill", "~/.claude/skills/local-only"],
      ]),
    );
  });

  it("hides setup-config-invalid from the summary while the config error banner is showing", () => {
    const configFinding = {
      ...finding("cfg", "info", "provider:claude"),
      rule: "setup-config-invalid",
    };
    const all = [configFinding, ...MIXED];
    expect(summaryFindings({ findings: all })).toHaveLength(all.length);
    expect(
      summaryFindings({
        findings: all,
        configError: {
          status: "invalid",
          file: "config.json",
          usingDefaults: true,
          issues: [{ path: "", code: "invalid", message: "bad json" }],
        },
      }).map((item) => item.id),
    ).not.toContain("cfg");
  });

  it("keeps a backtick that is part of the path", () => {
    const item = {
      ...finding("x", "warning", "skill:alpha"),
      rule: "broken-link",
      detail: "The link to `a`b`c.md` leads nowhere.",
    };
    expect(findingTarget(item)).toBe("a`b`c.md");
  });

  it("keeps spaces in provider paths instead of cutting at the first space", () => {
    const item = {
      ...finding("space", "info", "provider:claude"),
      rule: "claude-only-skill",
      detail:
        "~/.claude/skills/my local skill has no counterpart in the shared skills folder. Only Claude Code loads it.",
    };
    expect(findingTarget(item)).toBe("~/.claude/skills/my local skill");
  });
});

describe("findingLabels", () => {
  it("names the source file only when it is not the item's main file", () => {
    const source = (nodeId: string, file: string | null) =>
      findingLabels(nodes.get(nodeId), { ...finding("x", "warning", nodeId), file, line: 3 })
        .source;
    expect(source("skill:alpha", "references/guide.md")).toBe("guide.md");
    expect(source("skill:alpha", "SKILL.md")).toBeNull();
    expect(source("doc:REGISTRY.md", "REGISTRY.md")).toBeNull();
    expect(source("doc:notes/setup.md", "setup.md")).toBeNull();
    expect(source("skill:alpha", null)).toBeNull();
  });
});

describe("sharedNameFolders", () => {
  it("tells items of one name apart by folder, and leaves unique names alone", async () => {
    const path = `${fixture.home}/code/app`;
    const layer = await scanWorkspace(result, {
      id: "app",
      name: "app",
      path,
      source: "config",
      exists: true,
    });
    const atlas = { home: fixture.home, scope: { id: "app", name: "app", path } };
    const skills = layer.result.nodes.filter((node) => node.kind === "skill");
    expect(Object.fromEntries(sharedNameFolders(skills, atlas))).toEqual({
      "skill:alpha": "~/.agents/skills",
      "skill:@app/alpha": "app/.claude/skills",
    });
    const docs = layer.result.nodes.filter((node) => node.kind === "doc");
    expect(Object.fromEntries(sharedNameFolders(docs, atlas))).toEqual({
      "doc:AGENTS.md": "~/.agents",
      "doc:@app/AGENTS.md": "app",
    });
  });
});
