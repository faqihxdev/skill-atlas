import { describe, expect, it } from "vitest";
import {
  highlightLines,
  languageForPath,
  loadLanguage,
  MAX_HIGHLIGHT_CHARS,
  normalizeLanguage,
  parseHljsLines,
  type HighlightNode,
} from "../src/web/shared/utils/codeHighlight.ts";
import { delimiterForPath, parseDelimited } from "../src/web/shared/utils/delimited.ts";
import {
  fileRenderFormat,
  hasRenderedView,
  supportsRenderedLineJump,
} from "../src/web/shared/utils/files.ts";
import {
  MAX_STRUCTURED_CHARS,
  parseAsyncStructured,
  parseSyncStructured,
} from "../src/web/shared/utils/structuredData.ts";

function flattenNodes(nodes: readonly HighlightNode[]): string {
  return nodes
    .map((node) => (typeof node === "string" ? node : flattenNodes(node.children)))
    .join("");
}

function collectClasses(nodes: readonly HighlightNode[], out = new Set<string>()): Set<string> {
  for (const node of nodes) {
    if (typeof node === "string") continue;
    out.add(node.className);
    collectClasses(node.children, out);
  }
  return out;
}

describe("code highlighting", () => {
  it.each([
    ["ts", "typescript"],
    ["TSX", "typescript"],
    ["py", "python"],
    ["rs", "rust"],
    ["go", "go"],
    ["c++", "cpp"],
    ["cs", "csharp"],
    ["ps1", "powershell"],
    ["pwsh", "powershell"],
    ["sh", "bash"],
    ["yml", "yaml"],
    ["toml", "ini"],
    ["svg", "xml"],
    ["patch", "diff"],
    ["txt", null],
    ["unknownlang", null],
  ])("normalizes fence tag %j to %j", (raw, expected) => {
    expect(normalizeLanguage(raw)).toBe(expected);
  });

  it.each([
    ["scripts/run.ps1", "powershell"],
    ["src/main.rs", "rust"],
    ["app/components/Card.tsx", "typescript"],
    ["data/config.toml", "ini"],
    ["deploy/Dockerfile", "dockerfile"],
    ["deploy/Dockerfile.prod", "dockerfile"],
    [".env.local", "properties"],
    ["Makefile", "makefile"],
    ["notes/plain.txt", null],
  ])("infers language for path %j as %j", (filePath, expected) => {
    expect(languageForPath(filePath)).toBe(expected);
  });

  it("splits multi-line highlight spans across line breaks and decodes entities", () => {
    const html =
      '<span class="hljs-comment">/* first\nsecond &lt;tag&gt; &amp; &quot;q&quot; */</span>\n' +
      '<span class="hljs-string">`hi <span class="hljs-subst">${<span class="hljs-variable">x</span>}</span>`</span>';
    const lines = parseHljsLines(html);
    expect(lines).toHaveLength(3);
    expect(flattenNodes(lines[0]!)).toBe("/* first");
    expect(flattenNodes(lines[1]!)).toBe('second <tag> & "q" */');
    expect(flattenNodes(lines[2]!)).toBe("`hi ${x}`");
    expect(collectClasses(lines[0]!)).toContain("hljs-comment");
    expect(collectClasses(lines[1]!)).toContain("hljs-comment");
    expect(collectClasses(lines[2]!)).toEqual(
      new Set(["hljs-string", "hljs-subst", "hljs-variable"]),
    );
  });

  it("loads grammars lazily and highlights real multi-line code", async () => {
    const hljs = await loadLanguage("typescript");
    expect(hljs).not.toBeNull();
    const lines = highlightLines(
      hljs!,
      "/* block\n   comment */\nexport const count = 42;\n",
      "typescript",
    );
    expect(lines).not.toBeNull();
    expect(flattenNodes(lines![0]!)).toBe("/* block");
    expect(flattenNodes(lines![1]!)).toBe("   comment */");
    expect(collectClasses(lines![1]!)).toContain("hljs-comment");
    expect(collectClasses(lines![2]!)).toContain("hljs-keyword");
    expect(collectClasses(lines![2]!)).toContain("hljs-number");

    const py = await loadLanguage("python");
    const pyLines = highlightLines(py!, 'def greet(name: str):\n    return f"hi {name}"', "python");
    expect(collectClasses(pyLines![0]!)).toContain("hljs-keyword");
    expect(collectClasses(pyLines![1]!)).toContain("hljs-string");

    // Skips oversized blobs instead of stalling the UI thread.
    expect(highlightLines(hljs!, "a".repeat(MAX_HIGHLIGHT_CHARS + 1), "typescript")).toBeNull();
  });
});

describe("delimited table parser (CSV/TSV)", () => {
  it("parses RFC 4180 quotes, doubled quotes, BOM, CRLF and embedded newlines with accurate line spans", () => {
    const csv = [
      "\uFEFFname,notes,count",
      'alpha,"line 1',
      'line ""2"", still alpha",10',
      "beta,plain,20",
      "",
    ].join("\r\n");

    const parsed = parseDelimited(csv, delimiterForPath("data/items.csv", csv));
    expect(parsed.formatLabel).toBe("CSV");
    expect(parsed.columnCount).toBe(3);
    expect(parsed.header).toEqual({
      startLine: 1,
      endLine: 1,
      cells: ["name", "notes", "count"],
    });
    expect(parsed.rows).toEqual([
      { startLine: 2, endLine: 3, cells: ["alpha", 'line 1\nline "2", still alpha', "10"] },
      { startLine: 4, endLine: 4, cells: ["beta", "plain", "20"] },
    ]);
  });

  it("detects TSV/TAB and semicolon-separated CSVs", () => {
    expect(delimiterForPath("metrics.tsv")).toBe("\t");
    expect(delimiterForPath("metrics.tab")).toBe("\t");
    expect(delimiterForPath("eu.csv", "a;b;c\n1;2;3")).toBe(";");
    expect(delimiterForPath("std.csv", "a,b;c\n1,2")).toBe(",");

    const tsv = parseDelimited("key\tvalue\nmode\tfast\n", delimiterForPath("data.tsv"));
    expect(tsv.formatLabel).toBe("TSV");
    expect(tsv.rows).toEqual([{ startLine: 2, endLine: 2, cells: ["mode", "fast"] }]);
  });
});

describe("structured data parsers (JSON/JSONL/YAML/TOML)", () => {
  it("parses JSON, JSONL, YAML and TOML cleanly and never leaks raw parse errors", async () => {
    const json = parseSyncStructured('{"ok": true, "n": 3}', "json");
    expect(json).toEqual({ ok: true, format: "json", value: { ok: true, n: 3 } });

    const jsonl = parseSyncStructured('{"id":1}\n\n{"id":2}\n', "jsonl");
    expect(jsonl).toEqual({ ok: true, format: "jsonl", value: [{ id: 1 }, { id: 2 }] });

    const yaml = await parseAsyncStructured("name: atlas\ntags:\n  - fast\n  - local\n", "yaml");
    expect(yaml).toEqual({
      ok: true,
      format: "yaml",
      value: { name: "atlas", tags: ["fast", "local"] },
    });

    const toml = await parseAsyncStructured(
      'title = "Atlas"\nreleased = 2026-12-31T00:00:00Z\n[server]\nport = 4717\n',
      "toml",
    );
    expect(toml).toEqual({
      ok: true,
      format: "toml",
      value: { title: "Atlas", released: "2026-12-31T00:00:00.000Z", server: { port: 4717 } },
    });

    // Invalid inputs carrying secret tokens must never echo raw parser text.
    const secret = "SECRET-TOKEN-999";
    const badJson = parseSyncStructured(`{"token": "${secret}"`, "json");
    expect(badJson).toEqual({ ok: false, format: "json", reason: "invalid" });
    expect(JSON.stringify(badJson)).not.toContain(secret);

    const badYaml = await parseAsyncStructured(`key: [unclosed "${secret}"`, "yaml");
    expect(badYaml).toEqual({ ok: false, format: "yaml", reason: "invalid" });
    expect(JSON.stringify(badYaml)).not.toContain(secret);

    const badToml = await parseAsyncStructured(`token = "${secret}" = broken`, "toml");
    expect(badToml).toEqual({ ok: false, format: "toml", reason: "invalid" });
    expect(JSON.stringify(badToml)).not.toContain(secret);

    expect(parseSyncStructured(" ".repeat(MAX_STRUCTURED_CHARS + 1), "json")).toEqual({
      ok: false,
      format: "json",
      reason: "too-large",
    });
  });

  it("handles circular YAML aliases without throwing", async () => {
    const circular = "a: &self\n  nested: *self\n";
    const res = await parseAsyncStructured(circular, "yaml");
    expect(res).toEqual({ ok: true, format: "yaml", value: { a: { nested: "[Circular]" } } });
  });
});

describe("file render classification", () => {
  it("routes renderable formats and line-jump defaults accurately", () => {
    expect(fileRenderFormat("SKILL.md")).toBe("markdown");
    expect(fileRenderFormat("data/styles.csv")).toBe("table");
    expect(fileRenderFormat("data/items.tsv")).toBe("table");
    expect(fileRenderFormat("data/items.tab")).toBe("table");
    expect(fileRenderFormat("config.json")).toBe("data");
    expect(fileRenderFormat("events.jsonl")).toBe("data");
    expect(fileRenderFormat("workflow.yml")).toBe("data");
    expect(fileRenderFormat("Cargo.toml")).toBe("data");
    expect(fileRenderFormat("logo.svg")).toBe("svg");
    expect(fileRenderFormat("scripts/run.py")).toBeNull();

    expect(hasRenderedView("data/styles.csv")).toBe(true);
    expect(hasRenderedView("scripts/run.py")).toBe(false);
    expect(supportsRenderedLineJump("SKILL.md")).toBe(true);
    expect(supportsRenderedLineJump("data/styles.csv")).toBe(true);
    expect(supportsRenderedLineJump("config.json")).toBe(false);
    expect(supportsRenderedLineJump("logo.svg")).toBe(false);
  });
});
