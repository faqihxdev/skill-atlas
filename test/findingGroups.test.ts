import { describe, expect, it } from "vitest";
import type { Finding } from "../src/shared/atlas.ts";
import { groupFindings } from "../src/web/shared/utils/findingGroups.ts";

function finding(
  id: string,
  rule: string,
  severity: Finding["severity"],
  title: string,
  dismissed = false,
): Finding {
  return {
    id,
    rule,
    severity,
    title,
    detail: `detail ${id}`,
    nodeId: `skill:${id}`,
    file: null,
    line: null,
    dismissed,
  };
}

describe("groupFindings", () => {
  it("groups by check and wording, errors first, then in order of first arrival", () => {
    const groups = groupFindings([
      finding("a", "frontmatter-name", "error", "Frontmatter has no name"),
      finding("b", "claude-link-missing", "warning", "Not linked into Claude Code"),
      finding("c", "frontmatter-name", "warning", "Name differs from the folder"),
      finding("d", "claude-link-missing", "warning", "Not linked into Claude Code"),
      finding("e", "unreferenced-file", "info", "Nothing points to this file"),
      finding("f", "missing-path", "error", "Path not found on this PC"),
    ]);
    expect(
      groups.map((group) => [group.title, group.findings.map((item) => item.id).join("")]),
    ).toEqual([
      ["Frontmatter has no name", "a"],
      ["Path not found on this PC", "f"],
      ["Not linked into Claude Code", "bd"],
      ["Name differs from the folder", "c"],
      ["Nothing points to this file", "e"],
    ]);
  });

  it("holds a group's place in the scan order when its first finding is dismissed", () => {
    const scan = [
      finding("b", "claude-link-missing", "warning", "Not linked into Claude Code"),
      finding("c", "registry-missing-row", "warning", "Not listed in REGISTRY.md"),
      finding("d", "claude-link-missing", "warning", "Not linked into Claude Code"),
    ];
    const open = scan.filter((item) => item.id !== "b");
    expect(groupFindings(open, scan).map((group) => group.title)).toEqual([
      "Not linked into Claude Code",
      "Not listed in REGISTRY.md",
    ]);
  });

  it("keeps one check's severities apart, so a group never mixes them", () => {
    const groups = groupFindings([
      finding("a", "missing-path", "warning", "Path not found on this PC"),
      finding("b", "missing-path", "info", "Path not found on this PC"),
    ]);
    expect(groups.map((group) => group.severity)).toEqual(["warning", "info"]);
  });
});
