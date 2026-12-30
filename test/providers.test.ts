import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { audit } from "../src/server/features/audit/checks.ts";
import { stripJsonComments } from "../src/server/features/scan/providers.ts";
import { scan } from "../src/server/features/scan/scan.ts";
import { CATALOG } from "../src/server/shared/catalog.ts";
import { pathKey } from "../src/server/shared/files.ts";
import { buildPlan, configFileFor, dataDirFor, rootsFor } from "../src/server/shared/plan.ts";
import { providerIdSchema, type ProviderId } from "../src/shared/atlas.ts";
import { EMPTY_CONFIG } from "../src/shared/config.ts";
import { PROVIDER_NAMES } from "../src/shared/providers.ts";
import { RULE_IDS } from "../src/shared/rules.ts";

const SECRET = "SECRET-PROVIDER-TOKEN";
const homes: string[] = [];

async function homeWith(files: Record<string, string>) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skill-atlas-prov-")));
  homes.push(home);
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(home, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf8");
  }
  return rootsFor(home, path.join(home, "data"));
}

afterEach(async () => {
  for (const home of homes.splice(0)) await fs.rm(home, { recursive: true, force: true });
});

const skill = (name: string) =>
  `---\nname: ${name}\ndescription: A ${name} skill for tests.\n---\n\n# ${name}\n`;

/** One home per provider, with only that provider's files: its skill and its MCP server. */
const PER_PROVIDER: Record<ProviderId, Record<string, string>> = {
  claude: {
    ".claude/skills/claude-skill/SKILL.md": skill("claude-skill"),
    ".claude.json": JSON.stringify({
      mcpServers: { "claude-mcp": { command: "npx", args: [SECRET] } },
    }),
  },
  codex: {
    ".codex/skills/codex-skill/SKILL.md": skill("codex-skill"),
    ".codex/config.toml": `[mcp_servers.codex-mcp]\ncommand = "uvx"\nargs = ["${SECRET}"]\n`,
  },
  antigravity: {
    ".gemini/config/skills/antigravity-skill/SKILL.md": skill("antigravity-skill"),
    ".gemini/config/mcp_config.json": JSON.stringify({
      mcpServers: { "antigravity-mcp": { serverUrl: `https://mcp.example.com/x?key=${SECRET}` } },
    }),
  },
  gemini: {
    ".gemini/skills/gemini-skill/SKILL.md": skill("gemini-skill"),
    ".gemini/settings.json": JSON.stringify({
      mcpServers: { "gemini-mcp": { httpUrl: `https://g.example.com/?t=${SECRET}` } },
    }),
  },
  opencode: {
    ".config/opencode/skills/opencode-skill/SKILL.md": skill("opencode-skill"),
    ".config/opencode/opencode.json": [
      "{",
      "  // comments and trailing commas are allowed here",
      `  "mcp": { "opencode-mcp": { "type": "local", "command": ["bunx", "${SECRET}"], }, },`,
      "}",
    ].join("\n"),
  },
  cursor: {
    ".cursor/skills/cursor-skill/SKILL.md": skill("cursor-skill"),
    ".cursor/mcp.json": JSON.stringify({
      mcpServers: { "cursor-mcp": { command: "node", env: { TOKEN: SECRET } } },
    }),
  },
};

describe("every provider", () => {
  it("has a name, a catalogue entry and its own rules", () => {
    for (const id of providerIdSchema.options) {
      expect(PROVIDER_NAMES[id]).toBeTruthy();
      expect(CATALOG.filter((spec) => spec.id === id)).toHaveLength(1);
      expect(RULE_IDS.has(`${id}-dangling-link`)).toBe(true);
    }
    expect(CATALOG).toHaveLength(providerIdSchema.options.length);
  });

  it.each(providerIdSchema.options)(
    "%s alone: detected, its skill and MCP server mapped, no secret kept",
    async (id) => {
      const roots = await homeWith(PER_PROVIDER[id]);
      const plan = await buildPlan(roots, { config: EMPTY_CONFIG });
      expect([...plan.enabled]).toEqual([id]);
      const result = await scan(plan);
      const ids = result.nodes.map((node) => node.id);
      expect(ids).toContain(`provider:${id}`);
      const node = result.nodes.find((candidate) => candidate.id === `skill:${id}-skill`);
      expect(node?.kind === "skill" ? node.visibility[id] : null).toBeTruthy();
      expect(ids).toContain(`mcp:${id}-mcp`);
      const text = JSON.stringify([result, audit(result)]);
      expect(text).not.toContain(SECRET);
      // No hub here, so no rule about the hub's files fires.
      const rules = new Set(audit(result).map((finding) => finding.rule));
      for (const rule of ["registry-missing-row", "mac-sync-mismatch", "claude-link-missing"]) {
        expect(rules.has(rule)).toBe(false);
      }
    },
  );

  it("keeps Gemini CLI and Antigravity apart", async () => {
    const gemini = await buildPlan(await homeWith(PER_PROVIDER.gemini), { config: EMPTY_CONFIG });
    expect(gemini.enabled.has("antigravity")).toBe(false);
    const both = await buildPlan(
      await homeWith({ ...PER_PROVIDER.gemini, ...PER_PROVIDER.antigravity }),
      { config: EMPTY_CONFIG },
    );
    expect([...both.enabled].toSorted()).toEqual(["antigravity", "gemini"]);
  });

  it("can be switched off, or on without its folder", async () => {
    const roots = await homeWith(PER_PROVIDER.claude);
    const plan = await buildPlan(roots, {
      config: { version: 1, providers: { claude: { enabled: "off" }, codex: { enabled: "on" } } },
    });
    expect([...plan.enabled]).toEqual(["codex"]);
  });
});

describe("OS paths", () => {
  it("folds case only where the file system does", () => {
    expect(pathKey("/Users/A/Skills", "darwin")).toBe(pathKey("/users/a/skills", "darwin"));
    expect(pathKey("/home/a/Skills", "linux")).not.toBe(pathKey("/home/a/skills", "linux"));
  });

  it("puts app data where each OS expects it", () => {
    const real = path.join(os.tmpdir(), "no-such-home-for-test");
    expect(dataDirFor(4717, { LOCALAPPDATA: "C:/Local" }, "win32", real)).toBe(
      path.join("C:/Local", "skill-atlas"),
    );
    expect(dataDirFor(4717, {}, "darwin", real)).toBe(
      path.join(real, "Library", "Application Support", "skill-atlas"),
    );
    expect(dataDirFor(5000, { XDG_DATA_HOME: "/xdg" }, "linux", real)).toBe(
      path.join("/xdg", "skill-atlas-5000"),
    );
    expect(dataDirFor(5000, {}, "linux", real)).toBe(
      path.join(real, ".local", "share", "skill-atlas-5000"),
    );
    expect(dataDirFor(4717, { SKILL_ATLAS_DATA: "/elsewhere" }, "linux", real)).toBe(
      path.resolve("/elsewhere"),
    );
  });

  it("treats a config file outside the data folder as read-only", () => {
    const dataDir = path.resolve("/data/skill-atlas");
    expect(configFileFor(dataDir, {})).toEqual({
      file: path.join(dataDir, "config.json"),
      managed: false,
    });
    expect(configFileFor(dataDir, { SKILL_ATLAS_CONFIG: "/dotfiles/atlas.json" }).managed).toBe(
      true,
    );
  });

  it("strips JSONC comments and trailing commas but not text inside strings", () => {
    const text = '{ "a": "http://x//y", /* c */ "b": [1, 2,], // end\n }';
    expect(JSON.parse(stripJsonComments(text))).toEqual({ a: "http://x//y", b: [1, 2] });
  });
});
