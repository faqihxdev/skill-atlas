import { describe, expect, it } from "vitest";
import { extractMentions, latestDate } from "../src/server/features/scan/references.ts";
import { parseRegistry } from "../src/server/features/scan/registry.ts";

const known = {
  skills: new Set(["notify", "ui-ux-loop", "research"]),
  mcps: new Set(["browser_bridge"]),
};

function values(text: string, markdown = true): string[] {
  return extractMentions(text, known, markdown).map(
    (mention) => `${mention.type}:${mention.value}`,
  );
}

describe("extractMentions", () => {
  it("reads home paths and trims the sentence punctuation after them", () => {
    expect(values("Follow ~/.agents/skills/notify/SKILL.md.")).toEqual([
      "home-path:~/.agents/skills/notify/SKILL.md",
    ]);
  });

  it("skips paths with placeholders and PATH-style lists", () => {
    expect(values("Use ~/.claude/skills/<name>/SKILL.md or $HOME/.local/bin:$PATH")).toEqual([]);
  });

  it("reads the path after a placeholder, in prose and in a code fence", () => {
    expect(values("Run `node <this skill's folder>/scripts/audit.mjs` first.")).toEqual([
      "skill-path:scripts/audit.mjs",
    ]);
    expect(values('```sh\npython "<skill-dir>/scripts/search.py" query\n```')).toEqual([
      "skill-path:scripts/search.py",
    ]);
  });

  it("reads quoted file names and Python imports in a script", () => {
    expect(values("& $Node (Join-Path $PSScriptRoot 'mcp-check.mjs')", false)).toEqual([
      "skill-path:mcp-check.mjs",
    ]);
    expect(values("from core import run\nimport design_system", false)).toEqual([
      "skill-path:core.py",
      "skill-path:design_system.py",
    ]);
  });

  it("does not read a link inside a code span as a link", () => {
    expect(values("Write `![before](./shot.png)` in the body.")).toEqual([
      "code:![before](./shot.png)",
    ]);
  });

  it("matches hyphenated names in prose, and plain words only in code or after a slash", () => {
    expect(values("Run ui-ux-loop, then do some research and notify the owner.")).toEqual([
      "name:ui-ux-loop",
    ]);
    expect(values("Alert with `notify`, or type /research to start.")).toEqual([
      "code:notify",
      "name:research",
    ]);
  });

  it("does not match a name inside a longer token or a path", () => {
    expect(values("See tools/ui-ux-loop/run and ui-ux-loop-v2 and ui-ux-loop.exe")).toEqual([]);
  });

  it("reads the server out of an MCP tool name", () => {
    expect(values("Call mcp__browser_bridge__browser_open here.")).toEqual([
      "mcp-tool:browser_bridge",
    ]);
  });

  it("reads relative Markdown links and leaves web links alone", () => {
    expect(values("[a](references/a.md) [b](https://example.com) [c](#top)")).toEqual([
      "link:references/a.md",
    ]);
  });

  it("reads only paths, tool names and names from files that are not Markdown", () => {
    expect(values("# [x](y.md) `notify` ui-ux-loop", false)).toEqual(["name:ui-ux-loop"]);
  });
});

describe("latestDate", () => {
  it("returns the newest stamp", () => {
    expect(latestDate("2026-10-28\ntext\n2026-11-16\n2026-01-02")).toBe("2026-11-16");
    expect(latestDate("no dates, and 2026-13-40 is not one")).toBeNull();
  });
});

describe("parseRegistry", () => {
  it("reads the skill and MCP tables", () => {
    const registry = parseRegistry(
      [
        "| Skill | Customized | Source and notes |",
        "| ----- | ---------- | ---------------- |",
        "| [desktop-automation](skills/cua-driver/SKILL.md) | No | `trycua/cua` |",
        "",
        "| Server ID | Customization | Source | Location |",
        "| --- | --- | --- | --- |",
        "| [google_workspace](mcp/google_workspace/README.md) | Modified upstream | `a/b` | `mcp/google_workspace/source` |",
      ].join("\n"),
    );
    expect(registry.skills).toEqual([
      {
        label: "desktop-automation",
        folder: "cua-driver",
        customized: false,
        notes: "`trycua/cua`",
        group: null,
        subgroup: null,
        line: 3,
      },
    ]);
    expect(registry.mcps[0]).toMatchObject({
      id: "google_workspace",
      source: "a/b",
      location: "mcp/google_workspace/source",
    });
  });
});
