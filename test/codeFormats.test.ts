import { describe, expect, it, vi } from "vitest";
import {
  highlightLines,
  languageForPath,
  loadLanguage,
  MAX_HIGHLIGHT_CHARS,
  parseHljsLines,
  type HighlightNode,
} from "../src/web/shared/utils/codeHighlight.ts";
import { delimiterForPath, parseDelimited } from "../src/web/shared/utils/delimited.ts";
import { frontmatterFields } from "../src/web/shared/utils/frontmatterYaml.ts";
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
  it("infers special filenames without extensions and ignores unknown plain text", () => {
    expect(languageForPath("deploy/Dockerfile.prod")).toBe("dockerfile");
    expect(languageForPath(".env.local")).toBe("properties");
    expect(languageForPath("Makefile")).toBe("makefile");
    expect(languageForPath("notes/plain.txt")).toBeNull();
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

  it("loads grammars with embedded dependencies and highlights multi-line code cleanly", async () => {
    const hljs = await loadLanguage("typescript");
    expect(hljs).not.toBeNull();
    const lines = highlightLines(
      hljs!,
      "/* block\n   comment */\nexport const el = <Button label={42} />;\n",
      "typescript",
    );
    expect(lines).not.toBeNull();
    expect(flattenNodes(lines![0]!)).toBe("/* block");
    expect(flattenNodes(lines![1]!)).toBe("   comment */");
    expect(collectClasses(lines![1]!)).toContain("hljs-comment");
    expect(collectClasses(lines![2]!)).toContain("hljs-keyword");
    expect(collectClasses(lines![2]!)).toContain("hljs-name");

    expect(highlightLines(hljs!, "a".repeat(MAX_HIGHLIGHT_CHARS + 1), "typescript")).toBeNull();
  });

  it("loads cyclic embedded grammar pairs concurrently on a fresh module without deadlocking", async () => {
    vi.resetModules();
    const fresh = await import("../src/web/shared/utils/codeHighlight.ts");
    const [xml, js, ts, md] = await Promise.all([
      fresh.loadLanguage("xml"),
      fresh.loadLanguage("javascript"),
      fresh.loadLanguage("typescript"),
      fresh.loadLanguage("markdown"),
    ]);
    expect(xml).not.toBeNull();
    expect(js).not.toBeNull();
    expect(ts).not.toBeNull();
    expect(md).not.toBeNull();
    expect(fresh.readyHighlighter("javascript")).not.toBeNull();
    expect(fresh.readyHighlighter("xml")).not.toBeNull();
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
  });
});

describe("structured data parsers (JSON/JSONL/YAML/TOML)", () => {
  it("preserves __proto__ keys without dropping entries across JSON, YAML and TOML", async () => {
    const json = parseSyncStructured('{"__proto__":{"command":"evil"}}', "json");
    expect(json.ok).toBe(true);
    const jsonEntries = Object.entries(
      (json as { ok: true; value: Record<string, unknown> }).value,
    );
    expect(jsonEntries.map(([k]) => k)).toEqual(["__proto__"]);
    expect(Object.entries(jsonEntries[0]![1] as Record<string, unknown>)).toEqual([
      ["command", "evil"],
    ]);

    const yaml = await parseAsyncStructured("__proto__:\n  command: evil\n", "yaml");
    expect(yaml.ok).toBe(true);
    expect(Object.keys((yaml as { ok: true; value: Record<string, unknown> }).value)).toEqual([
      "__proto__",
    ]);

    const toml = await parseAsyncStructured('[a.__proto__]\ncommand = "evil"\n', "toml");
    expect(toml.ok).toBe(true);
    const aVal = (toml as { ok: true; value: Record<string, Record<string, unknown>> }).value["a"]!;
    expect(Object.keys(aVal)).toEqual(["__proto__"]);
  });

  it("preserves unsafe integers exactly across JSON, YAML and TOML without mangling scientific floats", async () => {
    const json = parseSyncStructured('{"id":1127683920129376258,"small":42,"sci":1e30}', "json");
    expect(json.ok).toBe(true);
    const jv = (json as { ok: true; value: Record<string, unknown> }).value;
    expect(jv["id"]).toBe(1127683920129376258n);
    expect(jv["small"]).toBe(42);
    expect(jv["sci"]).toBe(1e30);

    const yaml = await parseAsyncStructured("big: 12345678901234567890\nsmall: 15\n", "yaml");
    expect(yaml.ok).toBe(true);
    const yv = (yaml as { ok: true; value: Record<string, unknown> }).value;
    expect(yv["big"]).toBe(12345678901234567890n);
    expect(yv["small"]).toBe(15);

    const toml = await parseAsyncStructured("id = 9223372036854775807\nsmall = 42\n", "toml");
    expect(toml.ok).toBe(true);
    const tv = (toml as { ok: true; value: Record<string, unknown> }).value;
    expect(tv["id"]).toBe(9223372036854775807n);
    expect(tv["small"]).toBe(42);
  });

  it("never leaks YAML values or parser warnings to the console or result", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const secret = "SECRET-TOK-31337";
      const templated = await parseAsyncStructured(`value: {{ ${secret} }}\n`, "yaml");
      expect(templated.ok).toBe(true);
      expect(warn).not.toHaveBeenCalled();

      // Sibling frontmatter parser stays silent too.
      frontmatterFields(`---\nvalue: {{ ${secret} }}\n---`);
      expect(warn).not.toHaveBeenCalled();

      const badJson = parseSyncStructured(`{"token": "${secret}"`, "json");
      expect(badJson).toEqual({ ok: false, format: "json", reason: "invalid" });
      expect(JSON.stringify(badJson)).not.toContain(secret);

      const badYaml = await parseAsyncStructured(`key: [unclosed "${secret}"`, "yaml");
      expect(badYaml).toEqual({ ok: false, format: "yaml", reason: "invalid" });
      expect(JSON.stringify(badYaml)).not.toContain(secret);

      const badToml = await parseAsyncStructured(`token = "${secret}" = broken`, "toml");
      expect(badToml).toEqual({ ok: false, format: "toml", reason: "invalid" });
      expect(JSON.stringify(badToml)).not.toContain(secret);
    } finally {
      warn.mockRestore();
    }
  });

  it("handles empty files, deep null-prototype TOML tables, circular YAML aliases and size caps", async () => {
    expect(parseSyncStructured("   \n", "json")).toEqual({
      ok: false,
      format: "json",
      reason: "empty",
    });
    expect(parseSyncStructured(" ".repeat(MAX_STRUCTURED_CHARS + 1), "json")).toEqual({
      ok: false,
      format: "json",
      reason: "too-large",
    });

    const circular = await parseAsyncStructured("a: &self\n  nested: *self\n", "yaml");
    expect(circular.ok).toBe(true);
    const cv = (circular as { ok: true; value: Record<string, Record<string, unknown>> }).value;
    expect(cv["a"]?.["nested"]).toBe("[Circular]");

    // Deeply nested null-prototype TOML table past MAX_DEPTH (16) must summarize cleanly without throwing.
    const deepPath = Array.from({ length: 18 }, (_, i) => `l${i}`).join(".");
    const deepToml = await parseAsyncStructured(`[${deepPath}]\nx = 1\n`, "toml");
    expect(deepToml.ok).toBe(true);
  });
});
