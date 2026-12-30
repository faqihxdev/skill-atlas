import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AtlasService } from "../src/server/app/service.ts";
import { findHeadingLine, listHeadings, slugifyHeading } from "../src/shared/markdownHeadings.ts";
import { buildIndex, type AtlasIndex } from "../src/web/shared/utils/atlasIndex.ts";
import {
  parsePathReference,
  resolveFileHref,
  resolvePathTarget,
} from "../src/web/shared/utils/pathTargets.ts";
import { createFixture, type Fixture } from "./fixture.ts";

describe("markdown heading anchors", () => {
  const sample = [
    "---",
    "name: demo",
    "description: '# Not a heading'",
    "---",
    "",
    "# Main Title",
    "",
    "```sh",
    "# Not a heading inside code",
    "```",
    "",
    "## `Setup` & [Config](other.md)",
    "",
    "### Notes",
    "First notes section.",
    "",
    "### Notes",
    "Second notes section.",
    "",
    "   ## Indented Heading",
    "",
    "Setext Title",
    "------------",
  ].join("\n");

  it("slugifies headings in GFM style and ignores frontmatter and fenced code", () => {
    expect(slugifyHeading("`Setup` & [Config](other.md)")).toBe("setup--config");
    expect(listHeadings(sample)).toEqual([
      { line: 6, level: 1, text: "Main Title", slug: "main-title" },
      { line: 12, level: 2, text: "Setup & Config", slug: "setup--config" },
      { line: 14, level: 3, text: "Notes", slug: "notes" },
      { line: 17, level: 3, text: "Notes", slug: "notes-1" },
      { line: 20, level: 2, text: "Indented Heading", slug: "indented-heading" },
      { line: 22, level: 2, text: "Setext Title", slug: "setext-title" },
    ]);
  });

  it("resolves anchors by GFM slug, collapsed hyphen fallback, duplicate suffix, or heading text", () => {
    expect(findHeadingLine(sample, "#main-title")).toBe(6);
    expect(findHeadingLine(sample, "#setup--config")).toBe(12);
    expect(findHeadingLine(sample, "setup-config")).toBe(12);
    expect(findHeadingLine(sample, "Setup & Config")).toBe(12);
    expect(findHeadingLine(sample, "notes")).toBe(14);
    expect(findHeadingLine(sample, "notes-1")).toBe(17);
    expect(findHeadingLine(sample, "indented-heading")).toBe(20);
    expect(findHeadingLine(sample, "setext-title")).toBe(22);
    expect(findHeadingLine(sample, "not-a-heading")).toBeNull();
  });
});

describe("clickable path resolution", () => {
  let fixture: Fixture;
  let index: AtlasIndex;

  beforeAll(async () => {
    fixture = await createFixture();
    const service = new AtlasService(fixture.roots);
    await service.start();
    index = buildIndex(service.atlas());
  });

  afterAll(async () => {
    await fixture.remove();
  });

  it("parses path references and rejects non-path inline code tokens", () => {
    expect(parsePathReference("~/.agents/skills/alpha/SKILL.md:10")).toEqual({
      rawPath: "~/.agents/skills/alpha/SKILL.md",
      line: 10,
      section: null,
    });
    expect(parsePathReference("references/guide.md#usage")).toEqual({
      rawPath: "references/guide.md",
      line: null,
      section: "usage",
    });
    expect(parsePathReference("AGENTS.md#L3")).toEqual({
      rawPath: "AGENTS.md",
      line: 3,
      section: null,
    });
    expect(parsePathReference("--dry-run")).toBeNull();
    expect(parsePathReference("alpha")).toBeNull();
    expect(parsePathReference("https://example.com/a.md")).toBeNull();
    expect(parsePathReference("echo a/b | cat")).toBeNull();
  });

  it("resolves home, relative, agents-root and unique paths to atlas targets", () => {
    const alpha = index.nodes.get("skill:alpha");
    const alphaSkill = alpha && "files" in alpha ? alpha.files[0] : null;
    expect(resolvePathTarget(index, "~/.agents/skills/beta/SKILL.md")).toEqual({
      nodeId: "skill:beta",
      path: "SKILL.md",
      line: null,
    });
    expect(resolvePathTarget(index, "references/guide.md#guide", alphaSkill)).toEqual({
      nodeId: "skill:alpha",
      path: "references/guide.md",
      line: null,
      section: "guide",
    });
    expect(resolvePathTarget(index, "REGISTRY.md")).toEqual({
      nodeId: "doc:REGISTRY.md",
      path: "REGISTRY.md",
      line: null,
    });
    expect(resolvePathTarget(index, "skills/alpha/references/guide.md:1")).toEqual({
      nodeId: "skill:alpha",
      path: "references/guide.md",
      line: 1,
    });
    // Ambiguous bare SKILL.md outside a file context stays unlinked; missing files stay unlinked.
    expect(resolvePathTarget(index, "SKILL.md")).toBeNull();
    expect(resolvePathTarget(index, "~/.agents/skills/nope/SKILL.md")).toBeNull();
    expect(
      resolveFileHref(
        index,
        "../SKILL.md#alpha",
        alpha && "files" in alpha ? alpha.files[1] : null,
      ),
    ).toEqual({
      nodeId: "skill:alpha",
      path: "SKILL.md",
      line: null,
      section: "alpha",
    });
  });

  it("resolves folders, and endings that only one file has, in the scan at hand", () => {
    const file = (path: string) => ({ nodeId: "skill:delta", path, line: null });
    expect(resolvePathTarget(index, "delta/SKILL.md")).toEqual(file("SKILL.md"));
    expect(resolvePathTarget(index, "Examples\\One.md")).toEqual(
      file("references/examples/one.md"),
    );
    expect(resolvePathTarget(index, "skills/delta/references/examples/")).toEqual(
      file("references/examples/README.md"),
    );
    expect(resolvePathTarget(index, "~/.agents/skills/delta/")).toEqual({
      nodeId: "skill:delta",
      path: null,
      line: null,
    });

    const nodes = index.atlas.nodes.filter((node) => node.id !== "skill:delta");
    const rescanned = buildIndex({ ...index.atlas, nodes });
    expect(resolvePathTarget(rescanned, "delta/SKILL.md")).toBeNull();
  });
});
