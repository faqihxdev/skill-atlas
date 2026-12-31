import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AtlasService } from "../src/server/app/service.ts";
import { Watcher } from "../src/server/app/watch.ts";
import { createFixture, type Fixture } from "./fixture.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(25);
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

let fixture: Fixture | null = null;
let watcher: Watcher | null = null;

afterEach(async () => {
  watcher?.close();
  watcher = null;
  await fixture?.remove();
  fixture = null;
});

async function mountLinkedSkill(f: Fixture, name: string, body: string) {
  const target = path.join(f.home, ".vendor", "skills", name);
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(
    path.join(target, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${body}\n---\n\n# ${name}\n\n${body}\n`,
    "utf8",
  );
  const linkPath = path.join(f.roots.skillsRoot, name);
  await fs.symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
  return { target, linkPath };
}

describe("Watcher", () => {
  it("stops spinning when a watched linked folder is deleted and keeps watching agentsRoot", async () => {
    fixture = await createFixture();
    const { target } = await mountLinkedSkill(fixture, "linked-ext", "v1");
    const service = new AtlasService(fixture.roots, { rescanDelayMs: 40, maxRescanWaitMs: 200 });
    await service.start();

    let changes = 0;
    watcher = new Watcher(() => {
      changes += 1;
      service.scheduleRefresh();
    });
    watcher.reconfigure(service.watchSpecs());
    watcher.follow(service.linkedFolders());
    service.subscribe(() => watcher?.follow(service.linkedFolders()));

    await fs.rm(target, { recursive: true, force: true });
    await waitFor(() => !service.atlas().nodes.some((n) => n.id === "skill:linked-ext"));

    const countAfterDelete = changes;
    await wait(200);
    // Regression guard: on Windows, a deleted watched folder used to fire ~100k events/sec.
    expect(changes - countAfterDelete).toBeLessThan(20);

    // Other watched folders must still trigger rescans cleanly.
    const beforeScan = service.scannedAt;
    await fs.appendFile(path.join(fixture.roots.agentsRoot, "REGISTRY.md"), "\n", "utf8");
    await waitFor(() => service.scannedAt !== beforeScan);
  });

  it("re-attaches when a linked folder is deleted and recreated later", async () => {
    fixture = await createFixture();
    const { target } = await mountLinkedSkill(fixture, "linked-recreate", "v1");
    const service = new AtlasService(fixture.roots, { rescanDelayMs: 40, maxRescanWaitMs: 200 });
    await service.start();
    expect(service.atlas().nodes.some((n) => n.id === "skill:linked-recreate")).toBe(true);

    watcher = new Watcher(() => service.scheduleRefresh());
    watcher.reconfigure(service.watchSpecs());
    watcher.follow(service.linkedFolders());
    service.subscribe(() => watcher?.follow(service.linkedFolders()));

    await fs.rm(target, { recursive: true, force: true });
    await waitFor(() => !service.atlas().nodes.some((n) => n.id === "skill:linked-recreate"));

    // Recreate after the rescan saw the dangling link.
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(
      path.join(target, "SKILL.md"),
      "---\nname: linked-recreate\ndescription: v2\n---\n\n# linked-recreate\n\nv2\n",
      "utf8",
    );
    await waitFor(() => {
      const node = service.atlas().nodes.find((n) => n.id === "skill:linked-recreate");
      return node?.kind === "skill" && node.description === "v2";
    });

    // Subsequent edits inside the recreated folder must also be watched.
    await fs.writeFile(
      path.join(target, "SKILL.md"),
      "---\nname: linked-recreate\ndescription: v3\n---\n\n# linked-recreate\n\nv3\n",
      "utf8",
    );
    await waitFor(() => {
      const node = service.atlas().nodes.find((n) => n.id === "skill:linked-recreate");
      return node?.kind === "skill" && node.description === "v3";
    });
  });

  it("re-attaches when a linked folder is replaced via rename swap", async () => {
    fixture = await createFixture();
    const { target } = await mountLinkedSkill(fixture, "linked-swap", "v1");
    const service = new AtlasService(fixture.roots, { rescanDelayMs: 40, maxRescanWaitMs: 200 });
    await service.start();

    watcher = new Watcher(() => service.scheduleRefresh());
    watcher.reconfigure(service.watchSpecs());
    watcher.follow(service.linkedFolders());
    service.subscribe(() => watcher?.follow(service.linkedFolders()));

    const parent = path.dirname(target);
    const staging = path.join(parent, "linked-swap-staging");
    const oldDir = path.join(parent, "linked-swap-old");
    await fs.mkdir(staging, { recursive: true });
    await fs.writeFile(
      path.join(staging, "SKILL.md"),
      "---\nname: linked-swap\ndescription: swapped\n---\n\n# linked-swap\n\nswapped\n",
      "utf8",
    );
    await fs.rename(target, oldDir);
    await fs.rename(staging, target);

    await waitFor(() => {
      const node = service.atlas().nodes.find((n) => n.id === "skill:linked-swap");
      return node?.kind === "skill" && node.description === "swapped";
    });

    // Edits to the new folder trigger rescans; edits to the old renamed folder do not.
    const afterSwapScan = service.scannedAt;
    await fs.writeFile(path.join(oldDir, "SKILL.md"), "ignored", "utf8");
    await wait(150);
    expect(service.scannedAt).toBe(afterSwapScan);

    await fs.writeFile(
      path.join(target, "SKILL.md"),
      "---\nname: linked-swap\ndescription: after-swap\n---\n\n# linked-swap\n\nafter-swap\n",
      "utf8",
    );
    await waitFor(() => {
      const node = service.atlas().nodes.find((n) => n.id === "skill:linked-swap");
      return node?.kind === "skill" && node.description === "after-swap";
    });
  });

  it("caps debounce deferral so continuous bursts cannot starve rescans", async () => {
    fixture = await createFixture();
    const service = new AtlasService(fixture.roots, { rescanDelayMs: 80, maxRescanWaitMs: 180 });
    await service.start();

    let scans = 0;
    const originalRefresh = service.refresh.bind(service);
    vi.spyOn(service, "refresh").mockImplementation(async () => {
      await originalRefresh();
      scans += 1;
    });

    const interval = setInterval(() => service.scheduleRefresh(), 20);
    try {
      await waitFor(() => scans >= 2, 1500);
    } finally {
      clearInterval(interval);
    }
    expect(scans).toBeGreaterThanOrEqual(2);
  });

  it("keeps recursive hub watching and provider filtering when folders first appear on an empty home", async () => {
    fixture = await createFixture();
    for (const entry of await fs.readdir(fixture.home)) {
      await fs.rm(path.join(fixture.home, entry), { recursive: true, force: true });
    }
    const service = new AtlasService(fixture.roots, { rescanDelayMs: 40, maxRescanWaitMs: 200 });
    await service.start();
    expect(service.atlas().nodes).toEqual([]);

    watcher = new Watcher(() => service.scheduleRefresh());
    watcher.reconfigure(service.watchSpecs());
    service.subscribe(() => {
      watcher?.reconfigure(service.watchSpecs());
      watcher?.follow(service.linkedFolders());
    });

    // Creating ~/.agents/skills/first on an empty home must attach the recursive hub watcher.
    await fixture.write(
      ".agents/skills/first/SKILL.md",
      "---\nname: first\ndescription: ONE\n---\n\n# first\n",
    );
    await service.refresh();
    await waitFor(() =>
      service
        .atlas()
        .nodes.some((n) => n.kind === "skill" && n.id === "skill:first" && n.description === "ONE"),
    );

    // Subsequent edits and new skills inside ~/.agents/skills must trigger live updates.
    await fixture.write(
      ".agents/skills/first/SKILL.md",
      "---\nname: first\ndescription: EDITED\n---\n\n# first\n",
    );
    await fixture.write(
      ".agents/skills/second/SKILL.md",
      "---\nname: second\ndescription: NEW\n---\n\n# second\n",
    );
    await waitFor(
      () =>
        service
          .atlas()
          .nodes.some(
            (n) => n.kind === "skill" && n.id === "skill:first" && n.description === "EDITED",
          ) &&
        service
          .atlas()
          .nodes.some(
            (n) => n.kind === "skill" && n.id === "skill:second" && n.description === "NEW",
          ),
      4000,
    );

    // Creating ~/.claude must keep CLAUDE.md-only filtering (churn in history.jsonl triggers no rescans).
    await fixture.write(".claude/CLAUDE.md", "# Claude\n");
    await service.refresh();
    await wait(150);
    const beforeChurn = service.scannedAt;
    await fixture.write(".claude/history.jsonl", '{"msg":1}\n');
    await fixture.write(".claude/history.jsonl", '{"msg":2}\n');
    await wait(300);
    expect(service.scannedAt).toBe(beforeChurn);
  });

  it("watches the nearest existing ancestor when a linked folder's parent and grandparent are deleted", async () => {
    fixture = await createFixture();
    const { target } = await mountLinkedSkill(fixture, "linked-parent-del", "v1");
    const parentDir = path.dirname(target);
    const grandDir = path.dirname(parentDir);
    const service = new AtlasService(fixture.roots, { rescanDelayMs: 40, maxRescanWaitMs: 200 });
    await service.start();
    expect(service.atlas().nodes.some((n) => n.id === "skill:linked-parent-del")).toBe(true);

    watcher = new Watcher(() => service.scheduleRefresh());
    watcher.reconfigure(service.watchSpecs());
    watcher.follow(service.linkedFolders());
    service.onRefresh(() => {
      watcher?.reconfigure(service.watchSpecs());
      watcher?.follow(service.linkedFolders());
    });

    // Delete the linked skill's parent directory (~/.vendor/skills), leaving ~/.vendor intact.
    await fs.rm(parentDir, { recursive: true, force: true });
    await waitFor(() => !service.atlas().nodes.some((n) => n.id === "skill:linked-parent-del"));

    // Recreate the parent empty first, wait past any rescan, then recreate the skill inside it.
    await fs.mkdir(parentDir, { recursive: true });
    await wait(200);
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(
      path.join(target, "SKILL.md"),
      "---\nname: linked-parent-del\ndescription: v2\n---\n\n# linked-parent-del\n\nv2\n",
      "utf8",
    );
    await waitFor(() => {
      const node = service.atlas().nodes.find((n) => n.id === "skill:linked-parent-del");
      return node?.kind === "skill" && node.description === "v2";
    });

    // Now delete the grandparent (~/.vendor) so the nearest existing ancestor is home (a rootSpec).
    await fs.rm(grandDir, { recursive: true, force: true });
    await waitFor(() => !service.atlas().nodes.some((n) => n.id === "skill:linked-parent-del"));

    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(
      path.join(target, "SKILL.md"),
      "---\nname: linked-parent-del\ndescription: v3\n---\n\n# linked-parent-del\n\nv3\n",
      "utf8",
    );
    await waitFor(() => {
      const node = service.atlas().nodes.find((n) => n.id === "skill:linked-parent-del");
      return node?.kind === "skill" && node.description === "v3";
    });
  });

  it("watches ~/.config for a new opencode folder and probes ~/.claude.json server changes", async () => {
    fixture = await createFixture();
    await fs.rm(fixture.roots.opencodeDir, { recursive: true, force: true });
    await fs.mkdir(path.dirname(fixture.roots.opencodeDir), { recursive: true });
    const service = new AtlasService(fixture.roots, { rescanDelayMs: 40, maxRescanWaitMs: 200 });
    await service.start();
    await service.probeClaudeJson();

    watcher = new Watcher(() => service.scheduleRefresh(), {
      probe: () => {
        void service.probeClaudeJson();
      },
    });
    const rewatch = () => {
      watcher?.reconfigure(service.watchSpecs());
      watcher?.follow(service.linkedFolders());
    };
    rewatch();
    service.onRefresh(rewatch);

    // Unrelated churn inside ~/.config must not trigger rescans.
    const beforeNoise = service.scannedAt;
    await fixture.write(".config/other-app/state.json", "{}\n");
    await wait(200);
    expect(service.scannedAt).toBe(beforeNoise);

    // Creating ~/.config/opencode later (after ~/.config already existed) must update live.
    await fixture.write(
      ".config/opencode/opencode.json",
      JSON.stringify({ mcp: { live_oc: { type: "local", command: ["node", "oc.js"] } } }),
    );
    await waitFor(() => service.atlas().nodes.some((n) => n.id === "mcp:live_oc"));

    // Unrelated ~/.claude.json churn must not rescan; adding a server must.
    const beforeClaudeNoise = service.scannedAt;
    const rawClaude = JSON.parse(await fs.readFile(fixture.roots.claudeJson, "utf8")) as Record<
      string,
      unknown
    >;
    await fixture.write(
      ".claude.json",
      JSON.stringify({ ...rawClaude, numStartups: 999 }, null, 2),
    );
    await wait(250);
    expect(service.scannedAt).toBe(beforeClaudeNoise);

    const existingServers = (rawClaude["mcpServers"] as Record<string, unknown> | undefined) ?? {};
    await fixture.write(
      ".claude.json",
      JSON.stringify(
        {
          ...rawClaude,
          mcpServers: {
            ...existingServers,
            live_claude: { command: "node", args: ["claude.js"] },
          },
        },
        null,
        2,
      ),
    );
    await waitFor(() => service.atlas().nodes.some((n) => n.id === "mcp:live_claude"));
  });

  it("heals after staged deletion of linked folder, parent, and grandparent", async () => {
    fixture = await createFixture();
    const { target } = await mountLinkedSkill(fixture, "linked-staged", "v1");
    const parentDir = path.dirname(target);
    const grandDir = path.dirname(parentDir);
    const service = new AtlasService(fixture.roots, { rescanDelayMs: 40, maxRescanWaitMs: 200 });
    await service.start();

    watcher = new Watcher(() => service.scheduleRefresh());
    const rewatch = () => {
      watcher?.reconfigure(service.watchSpecs());
      watcher?.follow(service.linkedFolders());
    };
    rewatch();
    service.onRefresh(rewatch);

    // Delete in stages with pauses so each folder's watch drops before its parent is removed.
    await fs.rm(target, { recursive: true, force: true });
    await waitFor(() => !service.atlas().nodes.some((n) => n.id === "skill:linked-staged"));
    await wait(150);
    await fs.rm(parentDir, { recursive: true, force: true });
    await wait(150);
    await fs.rm(grandDir, { recursive: true, force: true });
    await wait(150);

    // Recreate in stages and confirm live watching heals all the way back down to edits.
    await fs.mkdir(grandDir, { recursive: true });
    await wait(150);
    await fs.mkdir(parentDir, { recursive: true });
    await wait(150);
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(
      path.join(target, "SKILL.md"),
      "---\nname: linked-staged\ndescription: v2\n---\n\n# linked-staged\n\nv2\n",
      "utf8",
    );
    await waitFor(() => {
      const node = service.atlas().nodes.find((n) => n.id === "skill:linked-staged");
      return node?.kind === "skill" && node.description === "v2";
    });

    await fs.writeFile(
      path.join(target, "SKILL.md"),
      "---\nname: linked-staged\ndescription: v3\n---\n\n# linked-staged\n\nv3\n",
      "utf8",
    );
    await waitFor(() => {
      const node = service.atlas().nodes.find((n) => n.id === "skill:linked-staged");
      return node?.kind === "skill" && node.description === "v3";
    });
    const finalNode = service.atlas().nodes.find((n) => n.id === "skill:linked-staged");
    expect(finalNode?.kind === "skill" && finalNode.description).toBe("v3");
  });

  it("merges specs sharing ~/.config so config.json, workspace, and opencode creation all work", async () => {
    fixture = await createFixture();
    await fs.rm(fixture.roots.opencodeDir, { recursive: true, force: true });
    const configDir = path.dirname(fixture.roots.opencodeDir);
    await fs.mkdir(configDir, { recursive: true });
    const customConfigFile = path.join(configDir, "skill-atlas.json");
    await fs.writeFile(customConfigFile, '{"version": 1}\n', "utf8");
    await fs.writeFile(path.join(configDir, "AGENTS.md"), "# Config workspace\n", "utf8");

    const service = new AtlasService(fixture.roots, {
      configFile: { file: customConfigFile, managed: true },
      projects: [configDir],
      rescanDelayMs: 40,
      maxRescanWaitMs: 200,
    });
    await service.start();
    const ws = service.workspaces().workspaces[0];
    expect(ws).toBeDefined();
    const unsubscribe = service.subscribe(() => {}, ws!.id);
    await service.workspaceAtlasJson(ws!.id);

    let configEvents = 0;
    const workspaceEvents: string[] = [];
    watcher = new Watcher(() => service.scheduleRefresh(), {
      config: () => {
        configEvents += 1;
      },
      workspace: (id) => {
        workspaceEvents.push(id);
      },
    });
    const rewatch = () => {
      watcher?.reconfigure(service.watchSpecs());
      watcher?.follow(service.linkedFolders());
    };
    rewatch();
    service.onRefresh(rewatch);

    try {
      // Editing the config file inside ~/.config must still trigger the config handler.
      await fs.writeFile(customConfigFile, '{"version": 1, "disabledChecks": []}\n', "utf8");
      await waitFor(() => configEvents > 0);

      // Editing a file in the ~/.config workspace must still trigger the workspace handler.
      await fs.writeFile(path.join(configDir, "AGENTS.md"), "# Updated workspace\n", "utf8");
      await waitFor(() => workspaceEvents.length > 0);

      // Creating ~/.config/opencode must still trigger live OpenCode discovery.
      await fixture.write(
        ".config/opencode/opencode.json",
        JSON.stringify({ mcp: { merged_oc: { type: "local", command: ["node", "oc.js"] } } }),
      );
      await waitFor(() => service.atlas().nodes.some((n) => n.id === "mcp:merged_oc"));
      expect(configEvents).toBeGreaterThan(0);
      expect(workspaceEvents.length).toBeGreaterThan(0);
      expect(service.atlas().nodes.some((n) => n.id === "mcp:merged_oc")).toBe(true);
    } finally {
      unsubscribe();
    }
  });
});
