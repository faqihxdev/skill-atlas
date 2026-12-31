import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { audit } from "../src/server/features/audit/checks.ts";
import { scan } from "../src/server/features/scan/scan.ts";
import type { AtlasNode, Finding, Severity } from "../src/shared/atlas.ts";
import {
  buildLedger,
  findingTarget,
  lanesOpenAtFirst,
  orderedSummaryFindings,
  type LedgerLane,
} from "../src/web/shared/utils/ledger.ts";
import { createFixture, type Fixture } from "./fixture.ts";

let fixture: Fixture;
let nodes: ReadonlyMap<string, AtlasNode>;
let scanned: Finding[];

beforeAll(async () => {
  fixture = await createFixture();
  const result = await scan(fixture.roots);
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
        ["invocation-mismatch", null],
        ["claude-link-missing", null],
      ]),
    );
  });
});
