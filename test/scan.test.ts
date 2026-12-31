import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { audit, type RawFinding } from "../src/server/features/audit/checks.ts";
import { ScanCache } from "../src/server/features/scan/cache.ts";
import { parseRegistry } from "../src/server/features/scan/registry.ts";
import { scan } from "../src/server/features/scan/scan.ts";
import { scanWorkspace } from "../src/server/features/scan/workspace.ts";
import { isInside, readTree, type FileStatSignature } from "../src/server/shared/files.ts";
import type { ScanResult } from "../src/server/shared/model.ts";
import { buildPlan, rootsFor } from "../src/server/shared/plan.ts";
import { EMPTY_CONFIG } from "../src/shared/config.ts";
import { RULE_IDS } from "../src/shared/rules.ts";
import { createFixture, SECRETS, type Fixture } from "./fixture.ts";

let fixture: Fixture;
let result: ScanResult;
let findings: RawFinding[];

beforeAll(async () => {
  fixture = await createFixture();
  result = await scan(fixture.roots);
  findings = audit(result);
});

afterAll(async () => {
  await fixture.remove();
});

function edge(source: string, target: string, kind: string) {
  return result.edges.find(
    (candidate) =>
      candidate.source === source && candidate.target === target && candidate.kind === kind,
  );
}

function finding(rule: string, nodeId: string) {
  return findings.filter((candidate) => candidate.rule === rule && candidate.nodeId === nodeId);
}

describe("scan", () => {
  it("finds every kind of node", () => {
    const ids = result.nodes.map((node) => node.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "skill:alpha",
        "skill:beta",
        "skill:gamma-skill",
        "doc:AGENTS.md",
        "doc:REGISTRY.md",
        "doc:.mac-sync",
        "doc:CLAUDE.md",
        "mcp:demo_mcp",
        "mcp:paper_mcp",
        "tool:helper.ps1",
        "provider:claude",
        "provider:codex",
      ]),
    );
  });

  it("reads frontmatter and registry rows into skills", () => {
    const beta = result.nodes.find((node) => node.id === "skill:beta");
    expect(beta).toMatchObject({
      kind: "skill",
      userInvoked: true,
      description: "Does beta things.",
      registry: { label: "beta", customized: false },
    });
    const alpha = result.nodes.find((node) => node.id === "skill:alpha");
    expect(alpha).toMatchObject({ macSynced: true, lastDated: "2026-11-02" });
  });

  it("reads each skill's group, sub-group and registry row order", () => {
    const registry = (id: string) =>
      result.nodes.find((node) => node.id === id && node.kind === "skill");
    expect(registry("skill:beta")).toMatchObject({
      registry: { group: "Coding workflow", subgroup: "Plan", order: 0 },
    });
    expect(registry("skill:alpha")).toMatchObject({
      registry: { group: "Coding workflow", subgroup: "Build", order: 1 },
    });
    expect(registry("skill:delta")).toMatchObject({
      registry: { group: "Research", subgroup: null, order: 3 },
    });
    expect(registry("skill:gamma-skill")).toMatchObject({ registry: null });
  });

  it("links skills by path, by name and to MCP servers", () => {
    expect(edge("skill:alpha", "skill:beta", "references")).toMatchObject({
      explicit: true,
      sourceFile: "SKILL.md",
      targetFile: "SKILL.md",
    });
    expect(edge("skill:beta", "skill:gamma-skill", "references")).toMatchObject({
      explicit: false,
    });
    expect(edge("skill:alpha", "mcp:demo_mcp", "uses-mcp")).toBeDefined();
    expect(edge("doc:AGENTS.md", "skill:alpha", "references")).toBeDefined();
  });

  it("links files inside a skill in both directions", () => {
    const refs = result.edges.filter(
      (candidate) => candidate.kind === "file-ref" && candidate.source === "skill:alpha",
    );
    expect(refs.map((ref) => `${ref.sourceFile} -> ${ref.targetFile}`).sort()).toEqual([
      "SKILL.md -> references/guide.md",
      "references/guide.md -> SKILL.md",
    ]);
  });

  it("links a skill's files through placeholders, folder links, quoted names and imports", () => {
    const refs = result.edges.filter(
      (candidate) => candidate.kind === "file-ref" && candidate.source === "skill:delta",
    );
    expect(refs.map((ref) => `${ref.sourceFile} -> ${ref.targetFile}`).sort()).toEqual([
      "SKILL.md -> references/examples/README.md",
      "SKILL.md -> references/examples/one.md",
      "SKILL.md -> scripts/audit.mjs",
      "SKILL.md -> scripts/search.py",
      "scripts/audit.mjs -> scripts/helper.mjs",
      "scripts/search.py -> scripts/core.py",
      "scripts/tests/test_core.py -> scripts/core.py",
    ]);
  });

  it("does not read a link inside a code span as a link", () => {
    expect(result.facts.brokenRefs.map((ref) => ref.raw)).not.toContain("./shot.png");
  });

  it("records what each provider loads and registers", () => {
    expect(edge("provider:claude", "doc:AGENTS.md", "loads")).toBeDefined();
    expect(edge("provider:claude", "skill:alpha", "loads")).toBeDefined();
    expect(edge("provider:claude", "skill:beta", "loads")).toBeUndefined();
    expect(edge("provider:codex", "mcp:demo_mcp", "registers")).toBeDefined();
    expect(edge("doc:REGISTRY.md", "skill:alpha", "lists")).toBeDefined();
  });

  it("describes MCP servers without their arguments, env values or URL queries", () => {
    const demo = result.nodes.find((node) => node.id === "mcp:demo_mcp");
    expect(demo).toMatchObject({ target: "node.exe", registeredIn: ["claude", "codex"] });
    const serialised = JSON.stringify(result);
    for (const secret of SECRETS) expect(serialised).not.toContain(secret);
  });

  it("leaves out MCP servers the registry marks as built in", () => {
    expect(result.nodes.map((node) => node.id)).not.toContain("mcp:app_repl");
    expect(result.facts.mcpConfigs.codex).toEqual(["demo_mcp"]);
    expect(result.facts.registryMcps.map((row) => row.id)).not.toContain("app_repl");
    expect(JSON.stringify(findings)).not.toContain("app_repl");
  });

  it("finds the same connections when the home folder is a relative path", async () => {
    const relative = path.relative(process.cwd(), fixture.home);
    const scanned = await scan(rootsFor(relative, fixture.roots.dataDir));
    expect(scanned.edges).toEqual(result.edges);
  });

  it("keeps the first 600 files of a folder in depth-first name order", async () => {
    const names = Array.from({ length: 300 }, (_, index) => `${index}.txt`).toSorted((a, b) =>
      a.localeCompare(b),
    );
    const inOrder = [
      ...names.map((name) => `a/${name}`),
      "b.txt",
      ...names.map((name) => `c/d/${name}`),
      "e.txt",
    ];
    const root = path.join(fixture.home, "many-files");
    await fs.mkdir(path.join(root, "a"), { recursive: true });
    await fs.mkdir(path.join(root, "c", "d"), { recursive: true });
    await Promise.all(inOrder.map((file) => fs.writeFile(path.join(root, file), "")));

    const read = await readTree(root);
    expect(read.map((entry) => entry.file.path).toSorted()).toEqual(
      inOrder.slice(0, 600).toSorted(),
    );
  });

  it("ignores links inside code fences", () => {
    expect(result.facts.brokenRefs.map((ref) => ref.raw)).not.toContain("references/nowhere.md");
  });
});

describe("registry groups", () => {
  const rows = (lines: string[]) =>
    parseRegistry(lines.join("\n")).skills.map(({ label, group, subgroup, customized, notes }) => ({
      label,
      group,
      subgroup,
      customized,
      notes,
    }));

  it("reads columns by header name, in any order", () => {
    expect(
      rows([
        "| Source and notes | Group | Skill | Customized |",
        "| --- | --- | --- | --- |",
        "| Local | `Coding workflow` /  Build  | [one](skills/one/SKILL.md) | Yes |",
        "| Upstream | Meta | [two](skills/two/SKILL.md) | No |",
      ]),
    ).toEqual([
      {
        label: "one",
        group: "Coding workflow",
        subgroup: "Build",
        customized: true,
        notes: "Local",
      },
      { label: "two", group: "Meta", subgroup: null, customized: false, notes: "Upstream" },
    ]);
  });

  it("treats an empty group, a dash or a bare slash as no group", () => {
    const groups = rows([
      "| Skill | Group | Customized | Notes |",
      "| --- | --- | --- | --- |",
      "| [a](skills/a/SKILL.md) |  | Yes | x |",
      "| [b](skills/b/SKILL.md) | - | Yes | x |",
      "| [c](skills/c/SKILL.md) | — | Yes | x |",
      "| [d](skills/d/SKILL.md) | / Build | Yes | x |",
      "| [e](skills/e/SKILL.md) | Tools / — | Yes | x |",
    ]).map(({ group, subgroup }) => [group, subgroup]);
    expect(groups).toEqual([
      [null, null],
      [null, null],
      [null, null],
      [null, null],
      ["Tools", null],
    ]);
  });

  it("still reads a table without a Group column", () => {
    expect(
      rows([
        "| Skill | Customized | Source and notes |",
        "| --- | --- | --- |",
        "| [a](skills/a/SKILL.md) | No | Upstream |",
      ]),
    ).toEqual([{ label: "a", group: null, subgroup: null, customized: false, notes: "Upstream" }]);
  });
});

describe("audit", () => {
  it("reports broken references in a skill", () => {
    expect(finding("broken-skill-reference", "skill:alpha")).toHaveLength(1);
    expect(finding("broken-link", "skill:alpha")[0]).toMatchObject({
      severity: "warning",
      file: "SKILL.md",
      line: 11,
    });
    expect(finding("broken-file-reference", "skill:alpha")[0]?.detail).toContain("scripts/run.ps1");
  });

  it("reports files nothing points to", () => {
    const files = finding("unreferenced-file", "skill:alpha").map((item) => item.file);
    expect(files.sort()).toEqual(["references/orphan.md", "scripts/tool.ps1"]);
  });

  it("leaves out tests and files reached another way", () => {
    const files = finding("unreferenced-file", "skill:delta").map((item) => item.file);
    expect(files).toEqual(["scripts/unused.py"]);
  });

  it("reports a Claude-only skill, and not a folder that is no skill", () => {
    const details = finding("claude-only-skill", "provider:claude").map((item) => item.detail);
    expect(details).toHaveLength(1);
    expect(details[0]).toContain("local-only");
  });

  it("compares the registry and the sync list with disk", () => {
    expect(finding("registry-stale-row", "doc:REGISTRY.md")[0]?.detail).toContain("ghost");
    expect(finding("registry-missing-row", "skill:gamma-skill")).toHaveLength(1);
    expect(finding("mac-sync-unknown", "doc:.mac-sync")[0]?.detail).toContain("vanished");
  });

  it("reports provider gaps", () => {
    expect(finding("claude-link-missing", "skill:beta")).toHaveLength(1);
    expect(finding("claude-link-missing", "skill:alpha")).toHaveLength(0);
    expect(finding("invocation-mismatch", "skill:beta")[0]?.title).toContain("on its own in Codex");
    expect(finding("provider-wiring", "provider:codex")).toHaveLength(1);
    expect(finding("provider-wiring", "provider:codex")[0]?.detail).toBe(
      "~/.codex/AGENTS.md is missing",
    );
    expect(finding("mcp-not-configured", "mcp:paper_mcp")).toHaveLength(1);
  });

  it("reports a config it cannot parse without quoting it or guessing from it", async () => {
    const broken = await createFixture();
    await broken.write(".codex/config.toml", `[mcp_servers.demo_mcp\nkey = "${SECRETS[0]}"\n`);
    await broken.write(".claude.json", `{ "token": ${SECRETS[1]} }`);
    const scanned = await scan(broken.roots);
    const found = audit(scanned);
    await broken.remove();

    const rules = (id: string) =>
      found.filter((item) => item.nodeId === id).map((item) => item.rule);
    expect(rules("provider:codex")).toContain("unreadable-config");
    expect(rules("provider:claude")).toContain("unreadable-config");
    expect(found.some((item) => item.rule === "mcp-not-configured")).toBe(false);
    const output = JSON.stringify([found, scanned]);
    for (const secret of SECRETS) expect(output).not.toContain(secret);
  });

  it("gives a finding the same ID when only its line moves", async () => {
    const before = finding("broken-link", "skill:alpha")[0]?.id;
    const skillFile = ".agents/skills/alpha/SKILL.md";
    const original = await fs.readFile(path.join(fixture.home, skillFile), "utf8");
    await fixture.write(skillFile, original.replace("# Alpha", "# Alpha\n\nA new paragraph."));
    const after = audit(await scan(fixture.roots)).find(
      (candidate) => candidate.rule === "broken-link" && candidate.nodeId === "skill:alpha",
    );
    await fixture.write(skillFile, original);
    expect(after?.line).toBe(13);
    expect(after?.id).toBe(before);
  });

  it("keeps ScanCache free of OpenCode instruction URL tokens, handles >1 MiB root docs, and refreshes case-only renames", async () => {
    const isolated = await createFixture();
    try {
      const secretQuery = "UNIQUE_OPENCODE_URL_TOKEN_991";
      await isolated.write(
        ".config/opencode/opencode.json",
        JSON.stringify({
          instructions: [
            path.join(isolated.roots.agentsRoot, "AGENTS.md"),
            `https://rules.example.com/shared.md?token=${secretQuery}`,
          ],
          mcp: {},
        }),
      );
      const padding = `\n${" ".repeat(1024 * 1024 + 64)}\n`;
      for (const rel of [".agents/REGISTRY.md", ".agents/skills/.mac-sync", ".claude/CLAUDE.md"]) {
        const cur = await fs.readFile(path.join(isolated.home, rel), "utf8");
        await isolated.write(rel, `${cur}${padding}`);
      }

      const cache = new ScanCache();
      const first = await scan(isolated.roots, { cache });

      // OpenCode config cache stores only redacted MCPs and the shared-instructions boolean.
      const cachedOpencode = cache.getConfig(isolated.roots.opencodeConfig, "opencode");
      expect(cachedOpencode?.value).toEqual({ mcp: [], listsSharedAgents: true });
      expect(JSON.stringify(cachedOpencode?.value)).not.toContain(secretQuery);

      // Large (>1 MiB) REGISTRY.md, .mac-sync and CLAUDE.md keep full semantics.
      const alpha = first.nodes.find((n) => n.id === "skill:alpha");
      expect(alpha && alpha.kind === "skill" ? alpha.registry?.group : null).toBe(
        "Coding workflow",
      );
      expect(alpha && alpha.kind === "skill" ? alpha.macSynced : false).toBe(true);
      const claude = first.nodes.find((n) => n.id === "provider:claude");
      expect(
        claude && claude.kind === "provider"
          ? claude.wiring.find((w) => w.label === "Instructions")?.ok
          : false,
      ).toBe(true);
      expect(first.nodes.some((n) => n.id === "mcp:app_repl")).toBe(false);

      // Case-only folder rename after cache warm updates file.abs casing.
      await new Promise((resolve) => setTimeout(resolve, 120));
      await scan(isolated.roots, { cache });
      const skillsDir = isolated.roots.skillsRoot;
      await fs.rename(path.join(skillsDir, "alpha"), path.join(skillsDir, "alpha-tmp-case"));
      await fs.rename(path.join(skillsDir, "alpha-tmp-case"), path.join(skillsDir, "ALPHA"));
      const renamed = await scan(isolated.roots, { cache });
      const upper = renamed.nodes.find((n) => n.id === "skill:ALPHA");
      expect(upper && upper.kind === "skill" ? upper.path : "").toMatch(/[\\/]ALPHA$/);
      expect(upper && upper.kind === "skill" ? upper.files[0]?.abs : "").toMatch(
        /[\\/]ALPHA[\\/]SKILL\.md$/,
      );
    } finally {
      await isolated.remove();
    }
  });
});

describe("rescan with a cache", () => {
  /** Waits until what was just written is old enough for the cache to trust. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 120));

  type Step = (at: (relative: string) => string) => Promise<unknown>;

  const restoredTime = new Date("2026-01-01");

  const relink = async (link: string, target: string) => {
    await fs.rm(link, { force: true });
    await fs.symlink(target, link, "junction");
  };

  const changes: { change: string; prepare?: Step; apply: Step }[] = [
    {
      change: "a new file",
      apply: (at) => fs.writeFile(at("delta/references/examples/two.md"), "# Two\n"),
    },
    {
      change: "a new file under a restored folder time",
      prepare: (at) => fs.utimes(at("delta/scripts"), restoredTime, restoredTime),
      apply: async (at) => {
        await fs.writeFile(at("delta/scripts/new.py"), "pass\n");
        await fs.utimes(at("delta/scripts"), restoredTime, restoredTime);
      },
    },
    { change: "a deleted file", apply: (at) => fs.rm(at("delta/scripts/unused.py")) },
    {
      change: "a renamed file",
      apply: (at) => fs.rename(at("delta/scripts/unused.py"), at("delta/scripts/used.py")),
    },
    {
      change: "a file renamed in case only",
      apply: (at) => fs.rename(at("delta/scripts/core.py"), at("delta/scripts/Core.py")),
    },
    {
      change: "an edit that keeps the file's length",
      apply: (at) => fs.writeFile(at("delta/references/examples/one.md"), "# Two\n"),
    },
    {
      change: "a new folder",
      apply: async (at) => {
        await fs.mkdir(at("delta/extra/deep"), { recursive: true });
        await fs.writeFile(at("delta/extra/deep/note.md"), "# Note\n");
      },
    },
    {
      change: "a deleted folder",
      apply: (at) => fs.rm(at("delta/references"), { recursive: true }),
    },
    {
      change: "a renamed folder",
      apply: (at) => fs.rename(at("delta/references"), at("delta/reference")),
    },
    {
      change: "a folder replaced by a link",
      apply: async (at) => {
        await fs.rename(at("delta/references"), at("../references"));
        await relink(at("delta/references"), at("../references"));
      },
    },
    {
      change: "a skill moved to the path of another",
      apply: async (at) => {
        await fs.rm(at("delta"), { recursive: true });
        await fs.rename(at("beta"), at("delta"));
      },
    },
    {
      change: "a linked skill pointed elsewhere",
      prepare: async (at) => {
        await relink(at("linked"), at("delta"));
        await relink(at("../../.claude/skills/linked"), at("linked"));
      },
      apply: (at) => relink(at("linked"), at("beta")),
    },
    {
      change: "a link added for Claude",
      apply: (at) => relink(at("../../.claude/skills/beta"), at("beta")),
    },
    { change: "a link removed", apply: (at) => fs.rm(at("../../.claude/skills/alpha")) },
    {
      change: "a link pointed at another skill",
      apply: (at) => relink(at("../../.claude/skills/alpha"), at("beta")),
    },
    {
      change: "a link pointed at a hard-linked twin",
      apply: async (at) => {
        await fs.mkdir(at("../twin"));
        await fs.link(at("alpha/SKILL.md"), at("../twin/SKILL.md"));
        await relink(at("../../.claude/skills/alpha"), at("../twin"));
      },
    },
    {
      change: "the target of a link deleted",
      apply: (at) => fs.rm(at("alpha"), { recursive: true }),
    },
    {
      change: "the target of a link put back",
      prepare: (at) => fs.rename(at("alpha"), at("../alpha")),
      apply: (at) => fs.rename(at("../alpha"), at("alpha")),
    },
  ];

  it.concurrent.each(changes)("notices $change", async ({ prepare, apply }) => {
    const home = await createFixture();
    try {
      const { skillsRoot, claudeDir } = home.roots;
      const at = (relative: string) => path.join(skillsRoot, relative);
      await prepare?.(at);
      await settle();
      const cache = new ScanCache();
      const before = await scan(home.roots, { cache });

      await apply(at);
      const after = await scan(home.roots, { cache });
      expect(after).not.toEqual(before);
      expect(after).toEqual(await scan(home.roots));

      const links = (after.facts.providerSkills.claude ?? []).filter((entry) => entry.isLink);
      for (const { name, target } of links) {
        const onDisk = await fs.realpath(path.join(claudeDir, "skills", name)).catch(() => null);
        expect(target).toBe(onDisk);
      }
    } finally {
      await home.remove();
    }
  });

  it("lists only folders that changed and resolves no link to a skill it has read", async () => {
    const home = await createFixture();
    const readdir = vi.spyOn(fs, "readdir");
    const realpath = vi.spyOn(fs, "realpath");
    try {
      const { skillsRoot } = home.roots;
      const at = (relative: string) => path.join(skillsRoot, relative);
      // A link can become a plain folder without a trace in the times of the folder that holds it.
      await relink(at("beta/linked"), at("delta"));
      await settle();
      const cache = new ScanCache();
      await scan(home.roots, { cache });

      const rescan = async () => {
        readdir.mockClear();
        realpath.mockClear();
        const scanned = await scan(home.roots, { cache });
        const listed = readdir.mock.calls.map(([folder]) => String(folder));
        return { scanned, listed: listed.filter((folder) => isInside(skillsRoot, folder)) };
      };
      const { scanned, listed } = await rescan();
      expect(listed).toEqual([at("beta")]);
      // One call per skills folder, to know where it really is; none for the skills inside it.
      expect(realpath.mock.calls.map(([folder]) => String(folder)).toSorted()).toEqual(
        [skillsRoot, path.join(home.roots.claudeDir, "skills")].toSorted(),
      );
      const cold = await scan(home.roots);
      expect(JSON.stringify([scanned, audit(scanned)])).toBe(JSON.stringify([cold, audit(cold)]));

      await fs.writeFile(at("delta/references/new.md"), "# New\n");
      expect((await rescan()).listed.toSorted()).toEqual([at("beta"), at("delta/references")]);
    } finally {
      vi.restoreAllMocks();
      await home.remove();
    }
  });

  it("trusts a folder's times only once settled and on the volume of the user's profile", async () => {
    const readAt = Date.now();
    const now = BigInt(readAt) * 1_000_000n;
    const { dev, ino, size } = await fs.stat(fixture.home, { bigint: true });
    const settled = { mtimeNs: now - 10n ** 9n, ctimeNs: now - 10n ** 9n, dev, ino, size };
    const trusted = (change: Partial<FileStatSignature>) => {
      const cache = new ScanCache();
      cache.setFolder("folder", { ...settled, ...change }, [], readAt);
      return cache.getFolder("folder")?.safeToTrust;
    };
    expect(trusted({})).toBe(true);
    expect(trusted({ mtimeNs: now })).toBe(false);
    expect(trusted({ ctimeNs: now })).toBe(false);
    expect(trusted({ dev: dev + 1n })).toBe(false);
  });
});

describe("portable setups", () => {
  const LINK = process.platform === "win32" ? "junction" : "dir";
  const skillText = (name: string, extra = "") =>
    `---\nname: ${name}\ndescription: The ${name} skill for tests.\n${extra}---\n\n# ${name}\n`;

  it("names every rule checks.ts can raise", async () => {
    const source = await fs.readFile(
      path.join(import.meta.dirname, "../src/server/features/audit/checks.ts"),
      "utf8",
    );
    const raised = [...source.matchAll(/\.add\(\s*"([a-z-]+)"/g)].map((match) => match[1]!);
    expect(raised.length).toBeGreaterThan(30);
    expect(raised.filter((rule) => !RULE_IDS.has(rule))).toEqual([]);
  });

  it("reads extra skill folders first, one node per real folder, and flags a name clash", async () => {
    const home = await createFixture();
    try {
      const extra = path.join(home.home, "team-skills");
      await home.write("team-skills/team-only/SKILL.md", skillText("team-only"));
      await home.write("team-skills/beta/SKILL.md", skillText("beta"));
      await fs.symlink(path.join(home.roots.skillsRoot, "alpha"), path.join(extra, "alpha"), LINK);
      const plan = await buildPlan(home.roots, {
        config: { version: 1, roots: { skills: [extra] } },
      });
      expect(plan.skillRoots.map((root) => root.id)).toEqual(["root-1", "hub"]);
      const scanned = await scan(plan);
      const ids = scanned.nodes.filter((node) => node.kind === "skill").map((node) => node.id);
      expect(ids.filter((id) => id.endsWith("/alpha") || id === "skill:alpha")).toEqual([
        "skill:alpha",
      ]);
      expect(ids).toContain("skill:team-only");
      expect(ids).toContain("skill:beta");
      expect(ids).toContain("skill:@hub/beta");
      const clash = audit(scanned).find((item) => item.rule === "skill-name-clash");
      expect(clash?.nodeId).toBe("skill:@hub/beta");
    } finally {
      await home.remove();
    }
  });

  it("turns rules off without changing other findings' IDs", async () => {
    const plan = await buildPlan(fixture.roots, {
      config: {
        version: 1,
        audit: { disabledRules: ["unreferenced-file", "claude-link-missing"] },
      },
    });
    const quiet = audit(await scan(plan));
    expect(quiet.some((item) => item.rule === "unreferenced-file")).toBe(false);
    expect(quiet.some((item) => item.rule === "claude-link-missing")).toBe(false);
    const kept = findings
      .filter((item) => item.rule !== "unreferenced-file" && item.rule !== "claude-link-missing")
      .map((item) => item.id);
    expect(quiet.map((item) => item.id).toSorted()).toEqual(kept.toSorted());
  });

  it("groups from REGISTRY.md first, then config.json, then frontmatter", async () => {
    const home = await createFixture();
    try {
      await home.write(
        ".agents/skills/zeta/SKILL.md",
        skillText("zeta", "metadata:\n  group: Frontmatter / Sub\n"),
      );
      const plan = await buildPlan(home.roots, {
        config: { version: 1, groups: { "gamma-*": "Ops / Tools", alpha: "Ignored" } },
      });
      const skills = new Map(
        (await scan(plan)).nodes.flatMap((node) =>
          node.kind === "skill" ? [[node.id, node]] : [],
        ),
      );
      expect(skills.get("skill:alpha")?.group).toMatchObject({
        name: "Coding workflow",
        source: "registry",
      });
      expect(skills.get("skill:gamma-skill")?.group).toMatchObject({
        name: "Ops",
        subgroup: "Tools",
        source: "config",
      });
      expect(skills.get("skill:zeta")?.group).toMatchObject({
        name: "Frontmatter",
        subgroup: "Sub",
        source: "frontmatter",
      });
    } finally {
      await home.remove();
    }
  });

  it("hints at a broken config.json and at many ungrouped skills", async () => {
    const plan = await buildPlan(fixture.roots, {
      config: EMPTY_CONFIG,
      configError: {
        file: "~/data/config.json",
        issues: [{ path: "roots.skills", code: "invalid_type", message: "Expected array" }],
      },
    });
    const hint = audit(await scan(plan)).find((item) => item.rule === "setup-config-invalid");
    expect(hint?.detail).toContain("roots.skills");

    const home = await createFixture();
    try {
      await fs.rm(home.roots.agentsRoot, { recursive: true, force: true });
      for (let i = 0; i < 13; i += 1) {
        await home.write(`.claude/skills/s${i}/SKILL.md`, skillText(`s${i}`));
      }
      const flat = await scan(await buildPlan(home.roots, { config: EMPTY_CONFIG }));
      const rules = audit(flat).map((item) => item.rule);
      expect(rules).toContain("setup-ungrouped-skills");
      for (const hubRule of ["registry-missing-row", "mac-sync-mismatch", "claude-only-skill"]) {
        expect(rules).not.toContain(hubRule);
      }
      const grouped = await scan(
        await buildPlan(home.roots, { config: { version: 1, groups: { "s*": "Mine" } } }),
      );
      expect(audit(grouped).map((item) => item.rule)).not.toContain("setup-ungrouped-skills");
    } finally {
      await home.remove();
    }
  });

  it("lays a project's skills, rules and MCP servers over the global map", async () => {
    const project = path.join(fixture.home, "code", "app");
    await fixture.write("code/app/AGENTS.md", "# App\n");
    await fixture.write("code/app/.claude/skills/app-skill/SKILL.md", skillText("app-skill"));
    await fixture.write(
      "code/app/.mcp.json",
      JSON.stringify({ mcpServers: { app_db: { command: "pg-mcp", args: [SECRETS[0]] } } }),
    );
    const layer = await scanWorkspace(result, {
      id: "app",
      name: "app",
      path: project,
      source: "config",
      exists: true,
    });
    const ids = new Set(layer.result.nodes.map((node) => node.id));
    for (const node of result.nodes) expect(ids.has(node.id)).toBe(true);
    expect(ids.has("skill:@app/app-skill")).toBe(true);
    expect(ids.has("doc:@app/AGENTS.md")).toBe(true);
    expect(ids.has("mcp:app_db")).toBe(true);
    const appSkill = layer.result.nodes.find((node) => node.id === "skill:@app/app-skill");
    expect(appSkill?.kind === "skill" && appSkill.visibility.claude).toBeTruthy();
    const text = JSON.stringify([layer.result, audit(layer.result)]);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    const globalIds = new Set(findings.map((item) => item.id));
    const layerIds = new Set(audit(layer.result).map((item) => item.id));
    for (const id of globalIds) expect(layerIds.has(id)).toBe(true);
  });

  it("merges a project's link to a shared folder into the global skill it already maps", async () => {
    const home = await createFixture();
    try {
      await home.write("shared/skills/shared/SKILL.md", skillText("shared"));
      await home.write("code/app/AGENTS.md", "# App\n");
      const target = path.join(home.home, "shared", "skills");
      const globalRoot = path.join(home.home, "team-skills");
      const project = path.join(home.home, "code", "app");
      await fs.mkdir(path.join(project, ".claude"), { recursive: true });
      await fs.symlink(target, globalRoot, LINK);
      await fs.symlink(target, path.join(project, ".claude", "skills"), LINK);
      const global = await scan(
        await buildPlan(home.roots, { config: { version: 1, roots: { skills: [globalRoot] } } }),
      );
      const shared = (nodes: typeof global.nodes) =>
        nodes.filter((node) => node.kind === "skill" && node.name === "shared");
      const [before] = shared(global.nodes);
      expect(before?.id).toBe("skill:shared");
      expect(before?.kind === "skill" && before.visibility.claude).toBe("missing");
      const layer = await scanWorkspace(global, {
        id: "app",
        name: "app",
        path: project,
        source: "config",
        exists: true,
      });
      expect(shared(layer.result.nodes).map((node) => node.id)).toEqual(["skill:shared"]);
      const [after] = shared(layer.result.nodes);
      expect(after?.kind === "skill" && after.visibility.claude).not.toBe("missing");
    } finally {
      await home.remove();
    }
  });

  it("exempts Skill Atlas's bundled installed skill-atlas-setup copy from registry, link and example-path warnings", async () => {
    const home = await createFixture();
    try {
      await home.write(
        ".agents/skills/skill-atlas-setup/SKILL.md",
        "---\nname: skill-atlas-setup\ndescription: Setup.\n---\n\nRun `skill-atlas config set /roots/skills '[\"~/dotfiles/skills\"]'`.\n",
      );
      await home.write(
        ".agents/skills/skill-atlas-setup/.skill-atlas-install.json",
        JSON.stringify({ version: "0.1.0", files: {} }),
      );
      const scanned = await scan(await buildPlan(home.roots, { config: { version: 1 } }));
      const setupNode = scanned.nodes.find((node) => node.id === "skill:skill-atlas-setup");
      expect(setupNode?.kind === "skill" && setupNode.bundled).toBe(true);
      const setupFindings = audit(scanned).filter(
        (item) => item.nodeId === "skill:skill-atlas-setup",
      );
      expect(setupFindings).toEqual([]);
    } finally {
      await home.remove();
    }
  });

  it("excludes bundled skill-atlas-setup from ungrouped skill counts while keeping user skills counted", async () => {
    const home = await createFixture();
    try {
      await fs.rm(path.join(home.home, ".agents"), { recursive: true, force: true });
      for (let i = 1; i <= 12; i += 1) {
        const name = `skill-${String(i).padStart(2, "0")}`;
        await home.write(`.agents/skills/${name}/SKILL.md`, skillText(name));
      }
      await home.write(".agents/skills/skill-atlas-setup/SKILL.md", skillText("skill-atlas-setup"));
      await home.write(
        ".agents/skills/skill-atlas-setup/.skill-atlas-install.json",
        JSON.stringify({ version: "0.1.0", files: {} }),
      );
      const scanned = await scan(await buildPlan(home.roots, { config: { version: 1 } }));
      expect(audit(scanned).some((f) => f.rule === "setup-ungrouped-skills")).toBe(false);

      await home.write(".agents/skills/skill-13/SKILL.md", skillText("skill-13"));
      const scanned13 = await scan(await buildPlan(home.roots, { config: { version: 1 } }));
      const hint = audit(scanned13).find((f) => f.rule === "setup-ungrouped-skills");
      expect(hint?.title).toBe("13 skills and no groups");
    } finally {
      await home.remove();
    }
  });

  it("keeps provider skills mapped in auto mode when ~/.agents/skills holds only bundled skill-atlas-setup", async () => {
    const home = await createFixture();
    try {
      await fs.rm(path.join(home.home, ".agents"), { recursive: true, force: true });
      await home.write(".claude/skills/notes/SKILL.md", skillText("notes"));
      await home.write(".claude/skills/pdf-tools/SKILL.md", skillText("pdf-tools"));
      await home.write(".agents/skills/skill-atlas-setup/SKILL.md", skillText("skill-atlas-setup"));
      await home.write(
        ".agents/skills/skill-atlas-setup/.skill-atlas-install.json",
        JSON.stringify({ version: "0.1.0", files: {} }),
      );
      await home.write(".claude/skills/skill-atlas-setup/SKILL.md", skillText("skill-atlas-setup"));
      await home.write(
        ".claude/skills/skill-atlas-setup/.skill-atlas-install.json",
        JSON.stringify({ version: "0.1.0", files: {} }),
      );
      const scanned = await scan(await buildPlan(home.roots, { config: { version: 1 } }));
      const skillNames = scanned.nodes
        .filter((n) => n.kind === "skill")
        .map((n) => n.name)
        .sort();
      expect(skillNames).toContain("notes");
      expect(skillNames).toContain("pdf-tools");
      expect(audit(scanned).filter((f) => f.rule === "skill-name-clash")).toEqual([]);
    } finally {
      await home.remove();
    }
  });

  it("does not emit provider-only-skill findings when there is no hub and only an extra config root", async () => {
    const home = await createFixture();
    try {
      await fs.rm(path.join(home.home, ".agents"), { recursive: true, force: true });
      await home.write("extra-skills/shared-one/SKILL.md", skillText("shared-one"));
      await home.write(".claude/skills/notes/SKILL.md", skillText("notes"));
      const scanned = await scan(
        await buildPlan(home.roots, {
          config: { version: 1, roots: { skills: ["~/extra-skills"] } },
        }),
      );
      expect(audit(scanned).filter((f) => f.rule === "claude-only-skill")).toEqual([]);
    } finally {
      await home.remove();
    }
  });
});
