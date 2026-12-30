import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { rootsFor } from "../src/server/shared/plan.ts";
import type { Roots } from "../src/server/shared/model.ts";

/** Strings that must never appear in anything the scanner returns. */
export const SECRETS = ["SECRET-ARG-123", "SECRET-ENV-456", "SECRET-QUERY-789"];

const FILES: Record<string, string> = {
  ".agents/AGENTS.md": [
    "# Rules",
    "",
    "See `REGISTRY.md`. Before UI work, load `alpha`.",
    "Machine setup lives in [the setup note](notes/setup.md).",
    "",
  ].join("\n"),
  ".agents/notes/setup.md": "# Setup\n\nKeep the shared folder on this PC in sync.\n",
  ".agents/REGISTRY.md": [
    "# Registry",
    "",
    "## Skills",
    "",
    "| Skill | Group | Customized | Source and notes |",
    "| --- | --- | --- | --- |",
    "| [beta](skills/beta/SKILL.md) | Coding workflow / Plan | No | Upstream; user-invoked only |",
    "| [alpha](skills/alpha/SKILL.md) | Coding workflow / Build | Yes | Local workflow |",
    "| [ghost](skills/ghost/SKILL.md) | Retired | Yes | Removed long ago |",
    "| [delta](skills/delta/SKILL.md) | Research | Yes | Local workflow |",
    "",
    "## MCPs",
    "",
    "| Server ID | Customization | Source | Location |",
    "| --- | --- | --- | --- |",
    "| demo_mcp | Local project | example/demo | `mcp/demo` |",
    "| paper_mcp | Hosted service | example/paper | `https://example.com` |",
    "| app_repl | Built in | Example app | `~/.codex/config.toml` |",
    "",
  ].join("\n"),
  ".agents/skills/.mac-sync": "# mirrored\nalpha\nvanished\n",
  ".agents/skills/alpha/SKILL.md": [
    "---",
    "name: alpha",
    "description: Does alpha things. Use when alpha is needed.",
    "---",
    "",
    "# Alpha",
    "",
    "2026-11-02",
    "",
    "Read `~/.agents/skills/beta/SKILL.md` first, then follow [the guide](references/guide.md).",
    "The [old guide](references/missing.md) is gone, and `~/.agents/skills/nope/SKILL.md` never existed.",
    "Call `mcp__demo_mcp__do_thing` and run `scripts/run.ps1`.",
    "The app's own `mcp__app_repl__js` is there too.",
    "",
    "```sh",
    "echo [not a link](references/nowhere.md)",
    "```",
    "",
  ].join("\n"),
  ".agents/skills/alpha/references/guide.md": "# Guide\n\nBack to [the skill](../SKILL.md).\n",
  ".agents/skills/alpha/references/orphan.md": "# Nobody links here\n",
  ".agents/skills/alpha/scripts/tool.ps1": "Write-Output 'hi'\n",
  ".agents/skills/beta/SKILL.md": [
    "---",
    "name: beta",
    "description: Does beta things.",
    "disable-model-invocation: true",
    "---",
    "",
    "# Beta",
    "",
    "Works with gamma-skill when asked.",
    "",
  ].join("\n"),
  // Gamma shows what the reader draws: nested frontmatter, a table, inline code, a web link and a
  // flowchart with a loop, edge labels and a subgraph.
  ".agents/skills/gamma-skill/SKILL.md": [
    "---",
    "name: gamma-skill",
    "description: Standalone.",
    'argument-hint: "[topic]"',
    "disable-model-invocation: false",
    "metadata:",
    "  version: 1.2.0",
    "  tags: [demo, fixture]",
    "---",
    "",
    "# Gamma",
    "",
    "Pass `--dry-run` first. The format is on [the spec site](https://example.com/spec).",
    "",
    "| Option | Meaning |",
    "| --- | --- |",
    "| `--dry-run` | Shows the plan and changes nothing |",
    "| `--force` | Skips the confirmation |",
    "",
    "```mermaid",
    "flowchart TD",
    "  Draft([Draft]) --> Checks{Checks pass?}",
    "  Checks -- no --> Repair[Repair the cause]",
    "  Repair --> Checks",
    "  Checks -- yes --> Merge[Merge]",
    "  subgraph Release [Release]",
    "    Merge -- tagged --> Watch[Watch the rollout]",
    "  end",
    "```",
    "",
  ].join("\n"),
  // Delta's files are reached in ways that are not a plain link or code span.
  ".agents/skills/delta/SKILL.md": [
    "---",
    "name: delta",
    "description: Does delta things.",
    "---",
    "",
    "# Delta",
    "",
    "Run `node <this skill's folder>/scripts/audit.mjs`, then follow [the examples](references/examples/).",
    "In a pull request body, write `![before](./shot.png)`.",
    "",
    "```sh",
    'python "<skill-dir>/scripts/search.py" query',
    "```",
    "",
  ].join("\n"),
  ".agents/skills/delta/references/examples/README.md": "# Examples\n",
  ".agents/skills/delta/references/examples/one.md": "# One\n",
  ".agents/skills/delta/scripts/audit.mjs": 'import { helper } from "./helper.mjs";\nhelper();\n',
  ".agents/skills/delta/scripts/helper.mjs": "export const helper = () => 1;\n",
  ".agents/skills/delta/scripts/search.py": "from core import run\n\nrun()\n",
  ".agents/skills/delta/scripts/core.py": "def run():\n    pass\n",
  ".agents/skills/delta/scripts/tests/test_core.py": "import core\n",
  ".agents/skills/delta/scripts/unused.py": "print('nothing runs this')\n",
  ".agents/tools/helper.ps1": "Write-Output 'tool'\n",
  // Claude's skills folder also holds a plain skill of its own and a cache that is not a skill.
  ".claude/skills/local-only/SKILL.md": "---\nname: local-only\ndescription: Local.\n---\n",
  ".claude/skills/synced/bucket/notes.txt": "cache\n",
  ".claude/CLAUDE.md": "2026-11-03\n\n@../.agents/AGENTS.md\n",
  ".claude.json": JSON.stringify({
    mcpServers: {
      demo_mcp: {
        type: "stdio",
        command: "C:/tools/node.exe",
        args: ["server.js", "--token", SECRETS[0]],
        env: { API_KEY: SECRETS[1] },
      },
    },
  }),
  ".codex/config.toml": [
    "[mcp_servers.demo_mcp]",
    `url = "https://example.com/mcp?key=${SECRETS[2]}"`,
    "",
    "[mcp_servers.app_repl]",
    'command = "C:/app/repl.exe"',
    "",
  ].join("\n"),
};

export interface Fixture {
  roots: Roots;
  home: string;
  write: (relative: string, content: string) => Promise<void>;
  remove: () => Promise<void>;
}

export async function createFixture(): Promise<Fixture> {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "skill-atlas-test-")));
  const write = async (relative: string, content: string) => {
    const target = path.join(home, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, "utf8");
  };
  for (const [relative, content] of Object.entries(FILES)) await write(relative, content);

  // Claude sees alpha through a link, as on the real machine. Beta and gamma-skill are left out.
  await fs.mkdir(path.join(home, ".claude", "skills"), { recursive: true });
  await fs.symlink(
    path.join(home, ".agents", "skills", "alpha"),
    path.join(home, ".claude", "skills", "alpha"),
    "junction",
  );

  return {
    roots: rootsFor(home, path.join(home, "atlas-data")),
    home,
    write,
    remove: () => fs.rm(home, { recursive: true, force: true }),
  };
}

/**
 * A stand-in for an agent CLI that only answers `--version`, installed the way npm installs one:
 * a `.cmd` shim beside its script on Windows, an executable script elsewhere. Returns its path.
 */
export async function writeFakeCli(dir: string, binary: string, version: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const script = `console.log(${JSON.stringify(`${binary} ${version}`)});\n`;
  if (process.platform === "win32") {
    await fs.writeFile(path.join(dir, `${binary}.js`), script, "utf8");
    const shim = path.join(dir, `${binary}.cmd`);
    await fs.writeFile(shim, `@"%~dp0\\node.exe" "%~dp0\\${binary}.js" %*\r\n`, "utf8");
    return shim;
  }
  const scriptFile = path.join(dir, `${binary}.js`);
  await fs.writeFile(scriptFile, script, "utf8");
  const file = path.join(dir, binary);
  await fs.writeFile(file, `#!/bin/sh\nexec "${process.execPath}" "${scriptFile}" "$@"\n`, {
    encoding: "utf8",
    mode: 0o755,
  });
  return file;
}
