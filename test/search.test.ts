import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/server/app/http.ts";
import { AtlasService } from "../src/server/app/service.ts";
import { SearchIndex } from "../src/server/features/search/search.ts";
import { MAX_TEXT_BYTES } from "../src/server/shared/files.ts";
import type { ScannedFileText } from "../src/server/shared/model.ts";
import { searchResponseSchema } from "../src/shared/atlas.ts";
import { API_PORT } from "../src/shared/ports.ts";
import { createFixture, SECRETS, type Fixture } from "./fixture.ts";

function makeFile(
  overrides: Partial<ScannedFileText> & Pick<ScannedFileText, "path" | "text">,
): ScannedFileText {
  return {
    nodeId: "skill:demo",
    nodeName: "demo",
    nodeKind: "skill",
    kind: "other",
    ...overrides,
  };
}

describe("content search ranking", () => {
  it("ranks exact phrase before all words on one line before spread words", () => {
    const index = new SearchIndex([
      makeFile({
        nodeId: "skill:spread",
        nodeName: "spread",
        path: "SKILL.md",
        kind: "skill",
        text: "First line mentions alpha.\nSecond line mentions beta.\n",
      }),
      makeFile({
        nodeId: "skill:same-line",
        nodeName: "same-line",
        path: "SKILL.md",
        kind: "skill",
        text: "Line with beta before alpha together.\n",
      }),
      makeFile({
        nodeId: "skill:phrase",
        nodeName: "phrase",
        path: "SKILL.md",
        kind: "skill",
        text: "Line with exact ALPHA BETA match.\n",
      }),
      makeFile({
        nodeId: "skill:partial",
        nodeName: "partial",
        path: "SKILL.md",
        kind: "skill",
        text: "Only alpha appears in this file.\n",
      }),
    ]);

    const result = index.search("alpha beta");
    expect(result.hits.map((hit) => hit.nodeId)).toEqual([
      "skill:phrase",
      "skill:same-line",
      "skill:spread",
    ]);
    expect(result.hits[0]?.moreLines).toBe(0);
    expect(result.hits[2]?.moreLines).toBe(1);
  });

  it("ranks markdown before scripts and scripts before data files", () => {
    const index = new SearchIndex([
      makeFile({
        nodeId: "skill:csv",
        nodeName: "csv-holder",
        path: "data/fonts.csv",
        kind: "data",
        text: "Inter,sans,Display\nRoboto,sans,Body\nLato,sans,UI\n",
      }),
      makeFile({
        nodeId: "skill:script",
        nodeName: "script-holder",
        path: "scripts/build.py",
        kind: "script",
        text: 'font = "sans"\n',
      }),
      makeFile({
        nodeId: "skill:ref",
        nodeName: "ref-holder",
        path: "references/type.md",
        kind: "reference",
        text: "Pick a sans face.\n",
      }),
      makeFile({
        nodeId: "doc:AGENTS.md",
        nodeName: "AGENTS.md",
        nodeKind: "doc",
        path: "AGENTS.md",
        kind: "other",
        text: "Use sans for body copy.\n",
      }),
      makeFile({
        nodeId: "skill:main",
        nodeName: "main-holder",
        path: "SKILL.md",
        kind: "skill",
        text: "A clean sans pairing.\n",
      }),
    ]);

    const result = index.search("sans");
    expect(result.hits.map((hit) => `${hit.nodeId}/${hit.path}`)).toEqual([
      "doc:AGENTS.md/AGENTS.md",
      "skill:main/SKILL.md",
      "skill:ref/references/type.md",
      "skill:script/scripts/build.py",
      "skill:csv/data/fonts.csv",
    ]);
    expect(result.hits.at(-1)?.moreLines).toBe(2);
  });

  it("caps results at 20 files and flags truncation accurately", () => {
    const files: ScannedFileText[] = [];
    for (let i = 0; i < 25; i += 1) {
      files.push(
        makeFile({
          nodeId: `skill:s-${String(i).padStart(2, "0")}`,
          nodeName: `s-${String(i).padStart(2, "0")}`,
          path: "SKILL.md",
          kind: "skill",
          text: `Shared keyword needle in skill ${i}.\n`,
        }),
      );
    }
    const index = new SearchIndex(files);
    const capped = index.search("needle");
    expect(capped.hits).toHaveLength(20);
    expect(capped.truncated).toBe(true);

    const exact = index.search("skill 15");
    expect(exact.hits).toHaveLength(1);
    expect(exact.truncated).toBe(false);
  });

  it("ranks whole-word matches above substring matches even across file tiers", () => {
    const index = new SearchIndex([
      makeFile({
        nodeId: "skill:md-sub",
        nodeName: "a-md-sub",
        path: "SKILL.md",
        kind: "skill",
        text: "Always work in a clean worktree.\n",
      }),
      makeFile({
        nodeId: "skill:md-only-sub",
        nodeName: "a-md-only-sub",
        path: "SKILL.md",
        kind: "skill",
        text: "Create a git worktree before editing.\n",
      }),
      makeFile({
        nodeId: "skill:script-whole",
        nodeName: "z-script-whole",
        path: "scripts/run.sh",
        kind: "script",
        text: "# Do the work here\n",
      }),
    ]);

    const result = index.search("work");
    expect(result.hits.map((hit) => hit.nodeId)).toEqual([
      "skill:md-sub",
      "skill:script-whole",
      "skill:md-only-sub",
    ]);
    // On a line with both whole-word and substring occurrences, highlight only the whole word.
    const mixed = result.hits[0]!;
    expect(mixed.highlights.map(([s, e]) => mixed.snippet.slice(s, e))).toEqual(["work"]);
    // On a substring-only hit, still highlight the matched substring so the user sees why it matched.
    const subOnly = result.hits[2]!;
    expect(subOnly.highlights.map(([s, e]) => subOnly.snippet.slice(s, e))).toEqual(["work"]);
  });

  it("omits substring-only matches for short words (3 chars or fewer) and highlights whole words only", () => {
    const index = new SearchIndex([
      makeFile({
        nodeId: "skill:noise",
        nodeName: "noise",
        path: "SKILL.md",
        kind: "skill",
        text: "Continuing the build guide requires quick checks.\n",
      }),
      makeFile({
        nodeId: "skill:real-ui",
        nodeName: "real-ui",
        path: "SKILL.md",
        kind: "skill",
        text: "Continuing the ui-ux review.\nPolishing UI details.\n",
      }),
      makeFile({
        nodeId: "skill:multi-noise",
        nodeName: "multi-noise",
        path: "SKILL.md",
        kind: "skill",
        text: "Continuing design work.\n",
      }),
      makeFile({
        nodeId: "skill:multi-real",
        nodeName: "multi-real",
        path: "SKILL.md",
        kind: "skill",
        text: "UI design work.\n",
      }),
    ]);

    const shortSingle = index.search("ui");
    expect(shortSingle.hits.map((hit) => hit.nodeId)).toEqual([
      "skill:real-ui",
      "skill:multi-real",
    ]);
    expect(shortSingle.hits[0]?.moreLines).toBe(1);
    expect(
      shortSingle.hits[0]?.highlights.map(([s, e]) => shortSingle.hits[0]?.snippet.slice(s, e)),
    ).toEqual(["ui"]);

    const shortMulti = index.search("ui design");
    expect(shortMulti.hits.map((hit) => hit.nodeId)).toEqual(["skill:multi-real"]);
  });

  it("does not stop early on 20 substring markdown hits when a script has a whole-word match", () => {
    const files: ScannedFileText[] = [];
    for (let i = 0; i < 22; i += 1) {
      files.push(
        makeFile({
          nodeId: `skill:sub-${String(i).padStart(2, "0")}`,
          nodeName: `sub-${String(i).padStart(2, "0")}`,
          path: "SKILL.md",
          kind: "skill",
          text: `Isolated worktree ${i}.\n`,
        }),
      );
    }
    files.push(
      makeFile({
        nodeId: "skill:whole-script",
        nodeName: "whole-script",
        path: "scripts/work.ts",
        kind: "script",
        text: "// Run work here\n",
      }),
    );
    const result = new SearchIndex(files).search("work");
    expect(result.hits[0]?.nodeId).toBe("skill:whole-script");
    expect(result.truncated).toBe(true);
  });

  it("does not let an earlier substring phrase hide whole-word matches later in the same file", () => {
    const workUi = new SearchIndex([
      makeFile({
        nodeId: "skill:spread",
        nodeName: "a-spread",
        path: "SKILL.md",
        kind: "skill",
        text: `work\n${"filler\n".repeat(10)}ui\n`,
      }),
      makeFile({
        nodeId: "skill:same-line-whole",
        nodeName: "b-same-line-whole",
        path: "SKILL.md",
        kind: "skill",
        text: "the network ui\nDo the work in the ui.\n",
      }),
    ]).search("work ui");
    expect(workUi.hits.map((hit) => hit.nodeId)).toEqual(["skill:same-line-whole", "skill:spread"]);
    expect(workUi.hits[0]?.line).toBe(2);

    const workGuide = new SearchIndex([
      makeFile({
        nodeId: "skill:spread",
        nodeName: "a-spread",
        path: "SKILL.md",
        kind: "skill",
        text: "work\nx\nguide\n",
      }),
      makeFile({
        nodeId: "skill:same-line-plus-whole",
        nodeName: "b-same-line-plus-whole",
        path: "SKILL.md",
        kind: "skill",
        text: "worktree for the guide\nwork\n",
      }),
    ]).search("work guide");
    expect(workGuide.hits.map((hit) => hit.nodeId)).toEqual([
      "skill:same-line-plus-whole",
      "skill:spread",
    ]);

    // Underscores act as word separators so short tokens like `mcp` match `mcp_servers`.
    const underscore = new SearchIndex([
      makeFile({
        nodeId: "skill:cfg",
        nodeName: "cfg",
        path: "SKILL.md",
        kind: "skill",
        text: "Configure [mcp_servers.demo] here.\n",
      }),
    ]).search("mcp");
    expect(underscore.hits.map((hit) => hit.nodeId)).toEqual(["skill:cfg"]);
  });

  it("does not turn a sliced word tail on a long line into a fake whole-word short highlight", () => {
    const pad = "z ".repeat(126);
    const line = `xxx gui ${pad}real ui match ${pad}end\n`;
    const index = new SearchIndex([
      makeFile({
        nodeId: "skill:long-ui",
        nodeName: "long-ui",
        path: "SKILL.md",
        kind: "skill",
        text: line,
      }),
    ]);
    const hit = index.search("ui").hits[0];
    expect(hit?.snippet).toContain("real ui match");
    expect(hit?.highlights.map(([s, e]) => hit.snippet.slice(s, e))).toEqual(["ui"]);
  });

  it("ranks an exact whole-word phrase ahead of a substring phrase even when words appear whole elsewhere", () => {
    const pair = new SearchIndex([
      makeFile({
        nodeId: "skill:a-substring-phrase",
        nodeName: "a-substring-phrase",
        path: "SKILL.md",
        kind: "skill",
        text: "the network ui\nwork\nui\n",
      }),
      makeFile({
        nodeId: "skill:z-exact-phrase",
        nodeName: "z-exact-phrase",
        path: "SKILL.md",
        kind: "skill",
        text: "Do work ui now\n",
      }),
    ]).search("work ui");
    expect(pair.hits.map((hit) => hit.nodeId)).toEqual([
      "skill:z-exact-phrase",
      "skill:a-substring-phrase",
    ]);

    const files: ScannedFileText[] = [];
    for (let i = 0; i < 20; i += 1) {
      files.push(
        makeFile({
          nodeId: `skill:sub-${String(i).padStart(2, "0")}`,
          nodeName: `sub-${String(i).padStart(2, "0")}`,
          path: "SKILL.md",
          kind: "skill",
          text: `the network ui ${i}\nwork\nui\n`,
        }),
      );
    }
    files.push(
      makeFile({
        nodeId: "skill:exact-script",
        nodeName: "exact-script",
        path: "scripts/ui.ts",
        kind: "script",
        text: "// Do work ui now\n",
      }),
    );
    const twenty = new SearchIndex(files).search("work ui");
    expect(twenty.hits[0]?.nodeId).toBe("skill:exact-script");
  });

  it("keeps the match visible and highlighted inside long unbroken tokens", () => {
    const cases = [
      { query: "work", text: `data ${"Q".repeat(300)}work${"Q".repeat(400)} end\n`, want: "work" },
      { query: "work", text: `data: work${"Q".repeat(600)} end\n`, want: "work" },
      { query: "deadbeef", text: `key=${"deadbeef".repeat(100)}\n`, want: "deadbeef" },
      {
        query: "ab-cdef",
        text: `data: ab-cdef${"Q".repeat(600)} end\n`,
        want: "ab-cdef",
      },
    ];
    for (const entry of cases) {
      const hit = new SearchIndex([
        makeFile({
          nodeId: "skill:blob",
          nodeName: "blob",
          path: "SKILL.md",
          kind: "skill",
          text: entry.text,
        }),
      ]).search(entry.query).hits[0];
      expect(hit?.snippet).toContain(entry.want);
      expect(hit?.highlights.length).toBeGreaterThan(0);
      expect(hit?.highlights.some(([s, e]) => hit.snippet.slice(s, e).includes(entry.want))).toBe(
        true,
      );
    }
  });
});

describe("positions and snippets", () => {
  it("keeps line numbers and highlight offsets accurate when lowercasing changes length", () => {
    // U+0130 ("İ") expands from 1 UTF-16 code unit to 2 ("i\u0307") under toLowerCase().
    const index = new SearchIndex([
      makeFile({
        nodeId: "skill:unicode",
        nodeName: "unicode",
        path: "SKILL.md",
        kind: "skill",
        text: "İstanbul guide\r\nİzmir has TargetWord here\r\nAnother TargetWord line\r\n",
      }),
    ]);

    const hit = index.search("targetword").hits[0];
    expect(hit).toBeDefined();
    expect(hit?.line).toBe(2);
    expect(hit?.snippet).toBe("İzmir has TargetWord here");
    expect(hit?.moreLines).toBe(1);
    expect(hit?.highlights).toHaveLength(1);
    const [start, end] = hit?.highlights[0] ?? [0, 0];
    expect(hit?.snippet.slice(start, end)).toBe("TargetWord");
  });

  it("windows long lines around the match and keeps highlight spans aligned", () => {
    const lead = "prefix words ".repeat(60);
    const tail = " suffix words".repeat(60);
    const cases = [
      {
        text: `${lead}FindMeNow and AlsoHere${tail}\n`,
        query: "findmenow alsohere",
        want: ["FindMeNow", "AlsoHere"],
      },
      { text: `İ${lead}FindMeNow${tail}\n`, query: "findmenow", want: ["FindMeNow"] },
    ];
    for (const entry of cases) {
      const index = new SearchIndex([
        makeFile({
          nodeId: "skill:long",
          nodeName: "long",
          path: "SKILL.md",
          kind: "skill",
          text: entry.text,
        }),
      ]);

      const hit = index.search(entry.query).hits[0];
      expect(hit).toBeDefined();
      expect(hit?.snippet.startsWith("…")).toBe(true);
      expect(hit?.snippet.endsWith("…")).toBe(true);
      expect(hit?.snippet.length ?? 999).toBeLessThanOrEqual(150);
      const marked = (hit?.highlights ?? []).map(([s, e]) => hit?.snippet.slice(s, e));
      expect(marked).toEqual(entry.want);
    }
  });
});

describe("search API boundary and validation", () => {
  const HOST = `127.0.0.1:${API_PORT}`;
  let fixture: Fixture;
  let service: AtlasService;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    fixture = await createFixture();
    // Add a binary file and an oversize file inside a listed skill to verify both are skipped.
    await fs.writeFile(
      path.join(fixture.home, ".agents/skills/alpha/binary.dat"),
      Buffer.from([0x00, 0x01, ...Buffer.from("BINARY-TOKEN-XYZ")]),
    );
    await fs.writeFile(
      path.join(fixture.home, ".agents/skills/alpha/oversize.txt"),
      `${"x".repeat(MAX_TEXT_BYTES + 10)} OVERSIZE-TOKEN-XYZ\n`,
      "utf8",
    );
    service = new AtlasService(fixture.roots);
    await service.start();
    app = createApp(service, null);
  });

  afterAll(async () => {
    await fixture.remove();
  });

  function get(url: string) {
    return app.request(url, { headers: { host: HOST } });
  }

  it("never searches provider configs, tools, binary files or files over the size limit", async () => {
    const forbidden = [
      ...SECRETS,
      "Write-Output 'tool'",
      "BINARY-TOKEN-XYZ",
      "OVERSIZE-TOKEN-XYZ",
      "local-only",
    ];
    for (const term of forbidden) {
      const response = await get(`/api/search?q=${encodeURIComponent(term)}`);
      expect(response.status).toBe(200);
      const body = searchResponseSchema.parse(await response.json());
      expect(body.hits, `unexpected hit for ${term}`).toEqual([]);
    }
  });

  it("finds text inside listed skill and doc files and updates after rescan", async () => {
    const response = await get(`/api/search?q=${encodeURIComponent("pull request body")}`);
    expect(response.status).toBe(200);
    const body = searchResponseSchema.parse(await response.json());
    expect(body.hits[0]).toMatchObject({
      nodeId: "skill:delta",
      path: "SKILL.md",
      line: 9,
    });

    await fixture.write(
      ".agents/skills/gamma-skill/SKILL.md",
      "---\nname: gamma-skill\ndescription: Standalone.\n---\n\n# Gamma\n\nFreshlyAddedPhrase\n",
    );
    await service.refresh();
    const after = searchResponseSchema.parse(
      await (await get("/api/search?q=freshlyaddedphrase")).json(),
    );
    expect(after.hits[0]).toMatchObject({
      nodeId: "skill:gamma-skill",
      path: "SKILL.md",
      line: 8,
    });
  });

  it("validates query length and never logs queries", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect((await get("/api/search")).status).toBe(400);
      expect((await get("/api/search?q=a")).status).toBe(400);
      expect((await get("/api/search?q=%20%20%20")).status).toBe(400);
      expect((await get(`/api/search?q=${"a".repeat(201)}`)).status).toBe(400);
      expect((await get("/api/search?q=PrivateQueryProbe")).status).toBe(200);

      const output = [...logSpy.mock.calls, ...errSpy.mock.calls].flat().join(" ");
      expect(output).not.toContain("PrivateQueryProbe");
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
