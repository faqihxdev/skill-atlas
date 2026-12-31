import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { describe, expect, it } from "vitest";
import { frontmatterFields } from "../src/web/shared/utils/frontmatterYaml.ts";
import {
  markBodyLinePlugin,
  parseSimpleFrontmatter,
  resolveMarkdownLine,
  splitFrontmatter,
} from "../src/web/shared/utils/markdownLines.ts";
import { remarkGfmParse } from "../src/web/shared/utils/remarkGfmParse.ts";
import {
  findTermSpans,
  primarySpanIndex,
  queryTerms,
} from "../src/web/shared/utils/searchHighlight.ts";
import {
  splitMarkdownBlocks,
  streamingSafeMarkdown,
} from "../src/web/shared/utils/streamingMarkdown.ts";

function renderMarked(
  markdown: string,
  sourceLine: number,
  mark: "true" | "words" = "true",
  insertFindingSlot = false,
): string {
  const split = splitFrontmatter(markdown);
  const target = resolveMarkdownLine(split, sourceLine);
  const plugins =
    target.kind === "body" ? [markBodyLinePlugin(target.bodyLine, mark, insertFindingSlot)] : [];
  return renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      {
        remarkPlugins: [remarkGfmParse],
        rehypePlugins: plugins,
      },
      split.body,
    ),
  );
}

describe("splitFrontmatter and resolveMarkdownLine", () => {
  it("preserves exact 1-based line offsets across LF and CRLF frontmatter", () => {
    const lf = "---\nname: alpha\ndescription: demo\n---\n\n# Alpha\n\nBody.\n";
    const splitLf = splitFrontmatter(lf);
    expect(splitLf.frontmatterLines).toBe(4);
    expect(splitLf.lineOffset).toBe(4);
    expect(resolveMarkdownLine(splitLf, 1)).toEqual({ kind: "frontmatter", line: 1 });
    expect(resolveMarkdownLine(splitLf, 4)).toEqual({ kind: "frontmatter", line: 4 });
    expect(resolveMarkdownLine(splitLf, 6)).toEqual({ kind: "body", bodyLine: 2, line: 6 });

    const crlf = lf.replaceAll("\n", "\r\n");
    const splitCrlf = splitFrontmatter(crlf);
    expect(splitCrlf.frontmatterLines).toBe(4);
    expect(resolveMarkdownLine(splitCrlf, 6)).toEqual({ kind: "body", bodyLine: 2, line: 6 });
  });

  it("handles files without frontmatter and frontmatter-only files", () => {
    const plain = "# Rules\n\nLine three.\n";
    const splitPlain = splitFrontmatter(plain);
    expect(splitPlain.frontmatter).toBeNull();
    expect(splitPlain.lineOffset).toBe(0);
    expect(resolveMarkdownLine(splitPlain, 3)).toEqual({ kind: "body", bodyLine: 3, line: 3 });

    const onlyFm = "---\nname: local\n---";
    const splitOnly = splitFrontmatter(onlyFm);
    expect(splitOnly.frontmatterLines).toBe(3);
    expect(splitOnly.body).toBe("");
    expect(resolveMarkdownLine(splitOnly, 2)).toEqual({ kind: "frontmatter", line: 2 });
  });
});

/** A frontmatter block holding these lines, as `splitFrontmatter` returns it. */
function block(...lines: string[]): string {
  return ["---", ...lines, "---"].join("\n");
}

describe("parseSimpleFrontmatter", () => {
  it("reads flat fields in file order, across LF and CRLF and past blank lines", () => {
    const text = [
      "---",
      "name: alpha",
      "description: Use it's (own) words, [brackets] and a - dash.",
      'argument-hint: "[topic]"',
      "",
      "disable-model-invocation: false",
      "license:",
      "---",
      "",
      "# Alpha",
    ].join("\n");
    const expected = [
      ["name", "alpha"],
      ["description", "Use it's (own) words, [brackets] and a - dash."],
      ["argument-hint", "[topic]"],
      ["disable-model-invocation", false],
      ["license", null],
    ];
    for (const file of [text, text.replaceAll("\n", "\r\n")]) {
      const frontmatter = splitFrontmatter(file).frontmatter ?? "";
      expect(parseSimpleFrontmatter(frontmatter)).toEqual(expected);
      expect(frontmatterFields(frontmatter)).toEqual(expected);
    }
    expect(parseSimpleFrontmatter(block())).toEqual([]);
    expect(parseSimpleFrontmatter("")).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["plain", "plain"],
    ["  spaces  kept inside  ", "spaces  kept inside"],
    ["C#", "C#"],
    ["1.2.0", "1.2.0"],
    ["2026-12-16", "2026-12-16"],
    ["yes", "yes"],
    ["nULL", "nULL"],
    ["名前 😀", "名前 😀"],
    ["0", 0],
    ["-7", -7],
    ["1.50", 1.5],
    ["true", true],
    ["FALSE", false],
    ["", null],
    ["~", null],
    ["Null", null],
    ['""', ""],
    ['"a: b # c"  ', "a: b # c"],
    ['"say \\"hi\\"\\n\\u00e9\\/"', 'say "hi"\né/'],
    ["''", ""],
    ["'it''s: [1] \\n'", "it's: [1] \\n"],
    ['"true"', "true"],
    ["'12'", "12"],
  ])("reads %j the way YAML does", (source, value) => {
    expect(parseSimpleFrontmatter(block(`key: ${source}`))).toEqual([["key", value]]);
    expect(frontmatterFields(block(`key: ${source}`))).toEqual([["key", value]]);
  });

  it.each<[string, string[], [string, unknown][] | null]>([
    ["nested mappings", ["a:", "  b: 1"], [["a", { b: 1 }]]],
    ["block lists", ["a:", "- b"], [["a", ["b"]]]],
    ["flow lists", ["a: [b, c]"], [["a", ["b", "c"]]]],
    ["flow mappings", ["a: {b: c}"], [["a", { b: "c" }]]],
    ["literal blocks", ["a: |", "  b", "  c"], [["a", "b\nc\n"]]],
    ["folded blocks", ["a: >-", "  b", "  c"], [["a", "b c"]]],
    ["text folded over lines", ["a: b", "  c"], [["a", "b c"]]],
    [
      "anchors and aliases",
      ["a: &x 1", "b: *x"],
      [
        ["a", 1],
        ["b", 1],
      ],
    ],
    ["tags", ["a: !!str 1"], [["a", "1"]]],
    ["comments", ["# note", "a: b # note"], [["a", "b"]]],
    ["a value that is only a comment", ["a: #b"], [["a", null]]],
    ["a colon in plain text", ["a: http://b.c"], [["a", "http://b.c"]]],
    ["a second mapping on one line", ["a: b: c"], null],
    ["no space after the colon", ["a:b"], null],
    ["a line without a colon", ["a"], null],
    ["duplicate keys", ["a: 1", "a: 2"], null],
    ["quoted keys", ['"a b": 1'], [["a b", 1]]],
    [
      "keys that are not text",
      ["null: 1", "True: 2"],
      [
        ["", 1],
        ["true", 2],
      ],
    ],
    [
      "keys JavaScript reorders",
      ["b: 1", "1: 2"],
      [
        ["1", 2],
        ["b", 1],
      ],
    ],
    ["keys too long for YAML", [`${"k".repeat(1025)}: 1`], null],
    ["escapes only YAML has", ['a: "\\x41\\e"'], [["a", "A\u001b"]]],
    ["unclosed quotes", ['a: "b'], null],
    ["text after a closing quote", ["a: 'b' c"], null],
    ["reserved characters", ["a: @b"], null],
    ["a tab after the colon", ["a:\tb"], [["a", "b"]]],
    ["a space that is not the ASCII one", ["a: \u00a0b"], [["a", "\u00a0b"]]],
    [
      "padded, signed and scientific numbers",
      ["a: 007", "b: +1", "c: 1e3"],
      [
        ["a", 7],
        ["b", 1],
        ["c", 1000],
      ],
    ],
    [
      "hexadecimal and octal numbers",
      ["a: 0x1F", "b: 0o17"],
      [
        ["a", 31],
        ["b", 15],
      ],
    ],
    [
      "infinity and not-a-number",
      ["a: -.inf", "b: .NaN"],
      [
        ["a", -Infinity],
        ["b", Number.NaN],
      ],
    ],
  ])("leaves %s to the YAML parser", (_what, lines, value) => {
    expect(parseSimpleFrontmatter(block(...lines))).toBe("complex");
    expect(frontmatterFields(block(...lines))).toEqual(value);
  });

  it("never reads a block differently from the YAML parser", () => {
    const marks = [..."-?:,[]{}#&*!|>'\"%@`~<=+.\\/ \t\r\u0085\u00a0\u2028\ufeff"];
    const words = `a 0 12 1.5 .5 e3 x1F null true inf nan 'b' "b"`.split(" ");
    const parts = ["", ...marks, ...words];
    let read = 0;
    for (const first of parts) {
      for (const second of parts) {
        for (const value of [first + second, `${first} ${second}`, `${first}${second}a`]) {
          const frontmatter = block(`k: ${value}`, "next: 1");
          const fields = parseSimpleFrontmatter(frontmatter);
          if (fields === "complex") continue;
          read += 1;
          expect(fields, `k: ${value}`).toEqual(frontmatterFields(frontmatter));
        }
      }
    }
    expect(read).toBeGreaterThan(1000);
  });
});

describe("frontmatterFields", () => {
  it("reads fields in file order, nested mappings and lists included, across LF and CRLF", () => {
    const text = [
      "---",
      "name: gamma",
      "disable-model-invocation: false",
      "metadata:",
      "  version: 1.2.0",
      "  tags: [demo, fixture]",
      "---",
      "",
      "# Gamma",
    ].join("\n");
    const expected = [
      ["name", "gamma"],
      ["disable-model-invocation", false],
      ["metadata", { version: "1.2.0", tags: ["demo", "fixture"] }],
    ];
    expect(frontmatterFields(splitFrontmatter(text).frontmatter ?? "")).toEqual(expected);
    const crlf = splitFrontmatter(text.replaceAll("\n", "\r\n")).frontmatter ?? "";
    expect(frontmatterFields(crlf)).toEqual(expected);
  });

  it("returns null for YAML that does not parse to a mapping, so the raw block shows instead", () => {
    expect(frontmatterFields("---\nname: a\nname: b\n---")).toBeNull();
    expect(frontmatterFields('---\ndescription: "unclosed\n---')).toBeNull();
    expect(frontmatterFields("---\n- one\n- two\n---")).toBeNull();
    expect(frontmatterFields("---\na: &a\n  self: *a\n---")).toBeNull();
    expect(frontmatterFields("---\nts: !!timestamp 2026-12-20\n---")).toBeNull();
    expect(frontmatterFields("---\ns: !!set\n  ? a\n---")).toBeNull();
    expect(frontmatterFields("---\nbase: &b\n  x: 1\ncopy: *b\n---")).toEqual([
      ["base", { x: 1 }],
      ["copy", { x: 1 }],
    ]);
    expect(frontmatterFields("---\n---")).toEqual([]);
  });
});

describe("markBodyLinePlugin", () => {
  const doc = [
    "---", // 1
    "name: alpha", // 2
    "description: test", // 3
    "---", // 4
    "", // 5
    "# Alpha", // 6
    "", // 7
    "First paragraph", // 8
    "second line.", // 9
    "", // 10
    "- outer one", // 11
    "- outer two", // 12
    "  - nested item", // 13
    "", // 14
    "| Name | Value |", // 15
    "| --- | --- |", // 16
    "| row-a | 1 |", // 17
    "| row-b | 2 |", // 18
    "", // 19
    "```sh", // 20
    "echo hi", // 21
    "```", // 22
    "", // 23
    "> quoted text", // 24
  ].join("\n");

  it("marks the exact heading, paragraph, nested list item, table row, code block and quote", () => {
    expect(renderMarked(doc, 6)).toContain('<h1 data-line-mark="true" aria-current="location"');
    expect(renderMarked(doc, 9)).toContain(
      '<p data-line-mark="true" aria-current="location" tabindex="-1">First paragraph\nsecond line.</p>',
    );

    const nested = renderMarked(doc, 13);
    expect(nested).toContain(
      '<li data-line-mark="true" aria-current="location" tabindex="-1">nested item</li>',
    );
    expect(nested.match(/data-line-mark="true"/g)).toHaveLength(1);

    const tableRow = renderMarked(doc, 18);
    expect(tableRow).toContain(
      '<tr data-line-mark="true" aria-current="location" tabindex="-1"><td>row-b</td><td>2</td></tr>',
    );
    expect(tableRow).not.toContain(
      'data-line-mark="true" aria-current="location" tabindex="-1"><td>row-a',
    );

    const codeBlock = renderMarked(doc, 21);
    expect(codeBlock).toContain('<code class="language-sh" data-line-mark="true">echo hi\n</code>');

    const quote = renderMarked(doc, 24);
    expect(quote).toContain(
      '<blockquote>\n<p data-line-mark="true" aria-current="location" tabindex="-1">quoted text</p>\n</blockquote>',
    );
  });

  it("falls back to the next block on blank or separator lines and to the last block past EOF", () => {
    expect(renderMarked(doc, 7)).toContain(
      '<p data-line-mark="true" aria-current="location" tabindex="-1">First paragraph',
    );
    expect(renderMarked(doc, 16)).toContain(
      '<tr data-line-mark="true" aria-current="location" tabindex="-1"><td>row-a</td><td>1</td></tr>',
    );
    expect(renderMarked(doc, 999)).toContain(
      '<p data-line-mark="true" aria-current="location" tabindex="-1">quoted text</p>',
    );
  });

  it("supports words mode without applying the block mark value", () => {
    expect(renderMarked(doc, 9, "words")).toContain(
      '<p data-line-mark="words" aria-current="location" tabindex="-1">First paragraph\nsecond line.</p>',
    );
    expect(renderMarked(doc, 21, "words")).toContain(
      '<code class="language-sh" data-line-mark="words">echo hi\n</code>',
    );
  });

  it("inserts an inline finding slot right before paragraphs, list items and table rows", () => {
    const para = renderMarked(doc, 9, "true", true);
    expect(para).toContain(
      '<div data-finding-callout-slot="true"></div><p data-line-mark="true" aria-current="location"',
    );

    const listItem = renderMarked(doc, 13, "true", true);
    expect(listItem).toContain(
      '<li data-finding-callout-item="true"><div data-finding-callout-slot="true"></div></li><li data-line-mark="true"',
    );

    const row = renderMarked(doc, 18, "true", true);
    expect(row).toContain(
      '<tr data-finding-callout-row="true"><td colSpan="2" data-finding-callout-cell="true"><div data-finding-callout-slot="true"></div></td></tr><tr data-line-mark="true"',
    );
  });
});

describe("findTermSpans", () => {
  it("marks phrases, individual words, overlapping terms and length-changing Unicode case folds", () => {
    const line = "In a pull request body, pull another request and Body.";
    const spans = findTermSpans(line, queryTerms("Pull Request BODY"));
    expect(spans.map(([start, end]) => line.slice(start, end))).toEqual([
      "pull request body",
      "pull",
      "request",
      "Body",
    ]);

    const overlap = "Skills and skill sets";
    const merged = findTermSpans(overlap, queryTerms("skill skills"));
    expect(merged.map(([start, end]) => overlap.slice(start, end))).toEqual(["Skills", "skill"]);

    // U+0130 ("İ") expands from 1 UTF-16 code unit to 2 ("i\u0307") under toLowerCase().
    const unicode = "İstanbul and İzmir hold TargetWord twice: TARGETWORD.";
    const unicodeSpans = findTermSpans(unicode, queryTerms("targetword"));
    expect(unicodeSpans.map(([start, end]) => unicode.slice(start, end))).toEqual([
      "TargetWord",
      "TARGETWORD",
    ]);

    // Short words (<= 3 chars) never highlight inside longer words; longer words prefer whole words
    // when present and fall back to substrings only when no whole-word occurrence exists.
    const shortLine = "Continuing the UI review in ui-ux.";
    expect(
      findTermSpans(shortLine, queryTerms("ui")).map(([s, e]) => shortLine.slice(s, e)),
    ).toEqual(["UI", "ui"]);
    expect(findTermSpans("Continuing the build guide.", queryTerms("ui"))).toEqual([]);

    const mixedWork = "Do work inside a worktree.";
    expect(
      findTermSpans(mixedWork, queryTerms("work")).map(([s, e]) => mixedWork.slice(s, e)),
    ).toEqual(["work"]);
    const subOnlyWork = "Create a worktree first.";
    expect(
      findTermSpans(subOnlyWork, queryTerms("work")).map(([s, e]) => subOnlyWork.slice(s, e)),
    ).toEqual(["work"]);

    // primarySpanIndex must not count `ui` inside `build` as a distinct match for `build ui`.
    const code = `pnpm build && pnpm build:cli\n${"filler line\n".repeat(10)}build the ui\n`;
    const terms = queryTerms("build ui");
    const codeSpans = findTermSpans(code, terms);
    const primary = codeSpans[primarySpanIndex(code, codeSpans, terms)];
    expect(primary?.[0]).toBeGreaterThanOrEqual(code.indexOf("build the ui"));
  });
});

describe("streamingSafeMarkdown", () => {
  it("holds back incomplete trailing links, bold markers and backticks while leaving complete syntax intact", () => {
    expect(streamingSafeMarkdown("Read [alpha](atlas:skill:al")).toBe("Read ");
    expect(streamingSafeMarkdown("Read [alpha")).toBe("Read ");
    expect(streamingSafeMarkdown("Read **bo")).toBe("Read ");
    expect(streamingSafeMarkdown("Open `AGENTS.md")).toBe("Open ");
    expect(streamingSafeMarkdown("Read [alpha](atlas:skill:alpha) and **bold** `code`.")).toBe(
      "Read [alpha](atlas:skill:alpha) and **bold** `code`.",
    );
    expect(streamingSafeMarkdown("Use `**` for bold text.")).toBe("Use `**` for bold text.");
    expect(streamingSafeMarkdown("```ts\nconst x = `open")).toBe("```ts\nconst x = `open");
  });
});

describe("splitMarkdownBlocks", () => {
  it("cuts after each finished block and keeps every character", () => {
    const blocks = [
      "## Two skills need work\n\n",
      "Start with [alpha](atlas:skill:alpha).\nThen `beta`.\n\n\n",
      "> Quoted\n> twice.\n\n",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n",
      "| File | Lines |\n| --- | --- |\n| `a.md` | 12 |\n\n",
      "- one\n- two\n\n- three\n\n",
      "Windows line ends.\r\n\r\n",
      "Still being wri",
    ];
    expect(splitMarkdownBlocks(blocks.join(""))).toEqual(blocks);
    expect(splitMarkdownBlocks("")).toEqual([""]);
  });

  it.each([
    ["a code block that is still open", "```ts\nconst a = 1;\n\nconst b"],
    ["a longer fence around shorter ones", "````md\n```\n\nin\n\n```\n\nstill\n````"],
    [
      "a list with code and gaps",
      "1. Run:\n\n   ```sh\n   pnpm i\n\n   pnpm dev\n   ```\n\n2. Open.",
    ],
    ["a list item of several paragraphs", "- one\n\n  more of one\n\n- two"],
    ["a link defined below its use", "See [the guide].\n\nMore.\n\n[the guide]: https://a.example"],
    ["a footnote", "A claim.[^1]\n\nMore.\n\n[^1]: Its source."],
    ["HTML that may run on", "<pre>\none\n\ntwo\n</pre>\n\nAfter."],
    ["a block starting with an embedded BOM", "See excerpt.\n\n\uFEFF# title"],
  ])("leaves %s whole", (_what, text) => {
    expect(splitMarkdownBlocks(text)).toEqual([text]);
  });

  it("draws each stage of a streamed reply as one parse of the whole does", () => {
    const reply = [
      "## Two skills need work",
      "Start with [alpha](atlas:skill:alpha), then `~/.agents/AGENTS.md:3`.",
      "1. Check it:",
      "   ```sh\n   pnpm check\n\n   pnpm prove\n   ```",
      "2. Read **both** files.",
      "| File | Lines |\n| --- | --: |\n| `a.md` | 12 |",
      "> It works here.",
      "~~~~md\n```\n\n```\n~~~~",
      "- [ ] one\n- [x] two",
      "Done.",
    ].join("\n\n");
    const render = (text: string) =>
      renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfmParse] }, text));
    for (let length = 1; length <= reply.length; length += 1) {
      const text = streamingSafeMarkdown(reply.slice(0, length));
      expect(splitMarkdownBlocks(text).map(render).join("\n")).toBe(render(text));
    }
  });
});
