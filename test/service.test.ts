import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HostGuard } from "../src/server/app/hosts.ts";
import { createApp } from "../src/server/app/http.ts";
import { AtlasService } from "../src/server/app/service.ts";
import { atlasSchema, chatBackendsSchema } from "../src/shared/atlas.ts";
import { API_PORT, DEV_WEB_PORT } from "../src/shared/ports.ts";
import { createFixture, SECRETS, writeFakeCli, type Fixture } from "./fixture.ts";

const HOST = `127.0.0.1:${API_PORT}`;

let fixture: Fixture;
let service: AtlasService;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  fixture = await createFixture();
  service = new AtlasService(fixture.roots);
  await service.start();
  app = createApp(service, null);
});

afterAll(async () => {
  await fixture.remove();
});

function get(url: string, headers: Record<string, string> = {}) {
  return app.request(url, { headers: { host: HOST, ...headers } });
}

function send(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(url, {
    method,
    headers: { host: HOST, "content-type": "application/json", "x-skill-atlas": "1", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("dismissal memory", () => {
  it("serves an atlas that matches the shared schema", async () => {
    const response = await get("/api/atlas");
    expect(response.status).toBe(200);
    const atlas = atlasSchema.parse(await response.json());
    expect(atlas.damagedCopy).toBeNull();
  });

  it("omits intra-node file-ref edges from /api/atlas while keeping audit findings that use them", async () => {
    const response = await get("/api/atlas");
    expect(response.status).toBe(200);
    const atlas = atlasSchema.parse(await response.json());
    expect(atlas.edges.length).toBeGreaterThan(0);
    expect(atlas.edges.some((edge) => edge.kind === "file-ref")).toBe(false);
    const unreferencedAlpha = atlas.findings
      .filter((finding) => finding.rule === "unreferenced-file" && finding.nodeId === "skill:alpha")
      .map((finding) => finding.file)
      .sort();
    expect(unreferencedAlpha).toEqual(["references/orphan.md", "scripts/tool.ps1"]);
  });

  it("keeps dismissals across a restart", async () => {
    const id = service.atlas().findings[0]?.id ?? "";
    expect((await send("PUT", `/api/findings/${id}/dismissed`)).status).toBe(200);

    const restarted = new AtlasService(fixture.roots);
    await restarted.start();
    const atlas = restarted.atlas();
    expect(atlas.findings.find((finding) => finding.id === id)?.dismissed).toBe(true);

    expect((await send("DELETE", `/api/findings/${id}/dismissed`)).status).toBe(200);
    expect(service.atlas().findings.find((finding) => finding.id === id)?.dismissed).toBe(false);
  });

  it("reads v1 state files that carry old review fields and leaves unused folders alone", async () => {
    const legacy = await createFixture();
    const { dataDir } = legacy.roots;
    const first = new AtlasService(legacy.roots);
    await first.start();
    const ids = first
      .atlas()
      .findings.slice(0, 2)
      .map((finding) => finding.id);
    const [firstId, secondId] = ids;
    expect(firstId).toBeTruthy();
    expect(secondId).toBeTruthy();

    const oldSnapshots = path.join(dataDir, "snapshots");
    await fs.mkdir(oldSnapshots, { recursive: true });
    await fs.writeFile(path.join(oldSnapshots, "keep-me"), "old copy", "utf8");

    const cases = [
      {
        version: 1,
        reviews: {},
        revisions: {},
        nextRevision: 1,
        history: {},
        dismissed: { [firstId ?? ""]: "2026-12-10T00:00:00.000Z" },
      },
      {
        version: 1,
        reviews: {
          "skill:alpha": {
            reviewedAt: "2026-12-10T00:00:00.000Z",
            files: { "SKILL.md": "a".repeat(64) },
          },
        },
        revisions: { "skill:alpha": 2 },
        nextRevision: 3,
        history: { "skill:alpha": [{ review: null, revision: 0 }] },
        dismissed: {
          [firstId ?? ""]: "2026-12-10T00:00:00.000Z",
          [secondId ?? ""]: "2026-12-11T00:00:00.000Z",
        },
      },
    ];

    for (const saved of cases) {
      await fs.writeFile(path.join(dataDir, "state.json"), JSON.stringify(saved, null, 2), "utf8");
      const loaded = new AtlasService(legacy.roots);
      await loaded.start();
      const atlas = loaded.atlas();
      expect(atlas.damagedCopy).toBeNull();
      for (const id of Object.keys(saved.dismissed)) {
        expect(atlas.findings.find((finding) => finding.id === id)?.dismissed).toBe(true);
      }
      expect(await fs.readFile(path.join(oldSnapshots, "keep-me"), "utf8")).toBe("old copy");
    }

    await legacy.remove();
  });

  it("sets damaged saved data aside instead of overwriting it", async () => {
    const damaged = await createFixture();
    const { dataDir } = damaged.roots;
    const first = new AtlasService(damaged.roots);
    await first.start();
    const id = first.atlas().findings[0]?.id ?? "";
    await first.setDismissed(id, true);
    const stateFile = path.join(dataDir, "state.json");
    const cut = (await fs.readFile(stateFile, "utf8")).slice(0, -20);
    await fs.writeFile(stateFile, cut);

    const restarted = new AtlasService(damaged.roots);
    await restarted.start();
    const secondId = restarted.atlas().findings[1]?.id ?? "";
    await restarted.setDismissed(secondId, true);
    const folder = restarted.atlas().damagedCopy ?? "";
    expect(await fs.readFile(path.join(folder, "state.json"), "utf8")).toBe(cut);
    await damaged.remove();
  });

  it("never writes into the folders it audits", async () => {
    const entries = await fs.readdir(path.join(fixture.home, ".agents"), { recursive: true });
    expect(entries.some((entry) => /state\.json/.test(String(entry)))).toBe(false);
    expect(await fs.readdir(fixture.roots.dataDir)).toEqual(["state.json"]);
  });
});

describe("request guards", () => {
  it("refuses a request whose Host header is not this server", async () => {
    expect((await get("/api/atlas", { host: "evil.example" })).status).toBe(403);
    expect((await get("/api/atlas", { host: `evil.example:${API_PORT}` })).status).toBe(403);
  });

  it("refuses a dev page, so development never touches the owner's dismissals", async () => {
    expect((await get("/api/atlas", { host: `127.0.0.1:${DEV_WEB_PORT}` })).status).toBe(403);
  });

  it("refuses writes without the custom header or from another origin", async () => {
    expect((await send("POST", "/api/rescan", undefined, { "x-skill-atlas": "" })).status).toBe(
      403,
    );
    expect(
      (await send("POST", "/api/rescan", undefined, { origin: "https://evil.example" })).status,
    ).toBe(403);
    expect(
      (await send("POST", "/api/rescan", undefined, { origin: `http://${HOST}` })).status,
    ).toBe(200);
  });

  it("serves only files the scan found", async () => {
    expect((await get("/api/file?node=skill:alpha&path=SKILL.md")).status).toBe(200);
    expect((await get("/api/file?node=skill:alpha&path=../beta/SKILL.md")).status).toBe(404);
    expect((await get("/api/file?node=skill:alpha&path=../../../.claude.json")).status).toBe(404);
    expect((await get("/api/file?node=mcp:demo_mcp&path=SKILL.md")).status).toBe(404);
  });

  it("rejects malformed bodies and unknown IDs", async () => {
    expect((await send("POST", "/api/client-errors", { operation: 123 })).status).toBe(400);
    expect((await send("PUT", "/api/findings/zzzzzzzzzzzz/dismissed")).status).toBe(404);
  });
});

describe("incremental scan cache and serialized atlas", () => {
  it("never returns stale content across rapid equal-length edits", async () => {
    const isolated = await createFixture();
    try {
      const svc = new AtlasService(isolated.roots);
      await svc.start();
      // Let initial files age past the NTFS timestamp race window so the cache warms up.
      await new Promise((resolve) => setTimeout(resolve, 120));
      await svc.refresh();

      for (let i = 0; i < 6; i += 1) {
        const marker = `EqualTick${String(i).padStart(2, "0")}`;
        const prevVersion = svc.version;
        await isolated.write(".agents/notes/setup.md", `# Setup\n\n${marker}\n`);
        await svc.refresh();
        expect(svc.version).toBe(prevVersion + 1);
        const hits = svc.search(marker).hits;
        expect(hits).toHaveLength(1);
        expect(hits[0]).toMatchObject({ nodeId: "doc:notes/setup.md", path: "setup.md" });
      }
    } finally {
      await isolated.remove();
    }
  });

  it("skips SSE notifications on unchanged rescans and invalidates cached /api/atlas on dismissals", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-atlas-cache-"));
    try {
      const svc = new AtlasService({ ...fixture.roots, dataDir });
      await svc.start();
      const isolatedApp = createApp(svc, null);

      const fetchAtlas = () => isolatedApp.request("/api/atlas", { headers: { host: HOST } });

      const first = await fetchAtlas();
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toBe("application/json; charset=utf-8");
      const firstBody = await first.text();
      expect(firstBody).toBe(JSON.stringify(svc.atlas()));

      // Repeated GET /api/atlas serves the cached buffer without calling JSON.stringify again.
      const stringifySpy = vi.spyOn(JSON, "stringify");
      try {
        for (let i = 0; i < 5; i += 1) {
          const res = await fetchAtlas();
          expect(res.status).toBe(200);
          expect(await res.text()).toBe(firstBody);
        }
        expect(stringifySpy).not.toHaveBeenCalled();
      } finally {
        stringifySpy.mockRestore();
      }

      // Unchanged rescan keeps contentVersion stable and sends zero SSE notifications,
      // while still running onRefresh listeners so file watchers can reattach.
      let notifications = 0;
      let refreshes = 0;
      svc.subscribe(() => {
        notifications += 1;
      });
      svc.onRefresh(() => {
        refreshes += 1;
      });
      const versionBefore = svc.version;
      await svc.refresh();
      expect(notifications).toBe(0);
      expect(refreshes).toBe(1);
      expect(svc.version).toBe(versionBefore);

      // Dismissing and restoring a finding invalidates the cached JSON and notifies listeners.
      const findingId = svc.atlas().findings[0]?.id ?? "";
      expect(findingId).toBeTruthy();

      expect(await svc.setDismissed(findingId, true)).toBe(true);
      expect(notifications).toBe(1);
      expect(svc.version).toBe(versionBefore + 1);
      const afterDismiss = atlasSchema.parse(await (await fetchAtlas()).json());
      expect(afterDismiss.findings.find((f) => f.id === findingId)?.dismissed).toBe(true);

      expect(await svc.setDismissed(findingId, false)).toBe(true);
      expect(notifications).toBe(2);
      expect(svc.version).toBe(versionBefore + 2);
      const afterRestore = atlasSchema.parse(await (await fetchAtlas()).json());
      expect(afterRestore.findings.find((f) => f.id === findingId)?.dismissed).toBe(false);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("rolls back failed dismissals so retrying updates cached /api/atlas, version and SSE", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-atlas-retry-dismiss-"));
    try {
      const svc = new AtlasService({ ...fixture.roots, dataDir });
      await svc.start();
      const isolatedApp = createApp(svc, null);
      const findingId = svc.atlas().findings[0]?.id ?? "";
      expect(findingId).toBeTruthy();

      let notifications = 0;
      svc.subscribe(() => {
        notifications += 1;
      });
      const versionBefore = svc.version;

      // Obstruct state.json with a directory so concurrent PUT + DELETE both fail cleanly.
      const otherFindingId = svc.atlas().findings[1]?.id ?? "";
      expect(otherFindingId).toBeTruthy();
      const statePath = path.join(dataDir, "state.json");
      await fs.mkdir(statePath);
      const [putResult, delResult] = await Promise.allSettled([
        svc.setDismissed(findingId, true),
        svc.setDismissed(findingId, false),
      ]);
      expect(putResult.status).toBe("rejected");
      expect(delResult.status).toBe("rejected");
      expect(notifications).toBe(0);
      expect(svc.version).toBe(versionBefore);

      // Remove obstruction, rescan, and dismiss an unrelated finding: the first must stay open.
      await fs.rm(statePath, { recursive: true, force: true });
      await svc.refresh();
      expect(await svc.setDismissed(otherFindingId, true)).toBe(true);
      expect(svc.atlas().findings.find((f) => f.id === findingId)?.dismissed).toBe(false);
      expect(svc.atlas().findings.find((f) => f.id === otherFindingId)?.dismissed).toBe(true);

      // Retrying the original finding now updates cached /api/atlas, version and listeners.
      expect(await svc.setDismissed(findingId, true)).toBe(true);
      expect(notifications).toBe(2);
      expect(svc.version).toBe(versionBefore + 2);
      const res = await isolatedApp.request("/api/atlas", { headers: { host: HOST } });
      const body = atlasSchema.parse(await res.json());
      expect(body.findings.find((f) => f.id === findingId)?.dismissed).toBe(true);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps cached /api/atlas and listeners in sync across concurrent dismiss and restore", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-atlas-concurrent-ok-"));
    try {
      const svc = new AtlasService({ ...fixture.roots, dataDir });
      await svc.start();
      const isolatedApp = createApp(svc, null);
      const findingId = svc.atlas().findings[0]?.id ?? "";
      expect(findingId).toBeTruthy();

      // Concurrent dismiss -> restore starting from open must leave both store and /api/atlas open.
      const firstPair = await Promise.all([
        svc.setDismissed(findingId, true),
        svc.setDismissed(findingId, false),
      ]);
      expect(firstPair).toEqual([true, true]);
      expect(svc.atlas().findings.find((f) => f.id === findingId)?.dismissed).toBe(false);
      const afterFirst = atlasSchema.parse(
        await (await isolatedApp.request("/api/atlas", { headers: { host: HOST } })).json(),
      );
      expect(afterFirst.findings.find((f) => f.id === findingId)?.dismissed).toBe(false);

      // Start dismissed, then concurrent restore -> dismiss must leave both store and /api/atlas dismissed.
      expect(await svc.setDismissed(findingId, true)).toBe(true);
      const secondPair = await Promise.all([
        svc.setDismissed(findingId, false),
        svc.setDismissed(findingId, true),
      ]);
      expect(secondPair).toEqual([true, true]);
      expect(svc.atlas().findings.find((f) => f.id === findingId)?.dismissed).toBe(true);
      const afterSecond = atlasSchema.parse(
        await (await isolatedApp.request("/api/atlas", { headers: { host: HOST } })).json(),
      );
      expect(afterSecond.findings.find((f) => f.id === findingId)?.dismissed).toBe(true);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("settings API", () => {
  const ORIGIN = `http://${HOST}`;
  let home: Fixture;
  let settings: AtlasService;
  let api: ReturnType<typeof createApp>;
  const call = (
    method: string,
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    api.request(url, {
      method,
      headers: {
        host: HOST,
        origin: ORIGIN,
        "content-type": "application/json",
        "x-skill-atlas": "1",
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const etag = async () =>
    (
      (await (await api.request("/api/config", { headers: { host: HOST } })).json()) as {
        etag: string;
      }
    ).etag;

  beforeAll(async () => {
    home = await createFixture();
    await home.write("code/app/AGENTS.md", "# App\n");
    await home.write(
      "code/app/.claude/skills/app-skill/SKILL.md",
      "---\nname: app-skill\ndescription: A project skill.\n---\n\n# App\n",
    );
    settings = new AtlasService(home.roots, { projects: [path.join(home.home, "code", "app")] });
    await settings.start();
    api = createApp(settings, null);
  });

  afterAll(async () => {
    await settings.close();
    await home.remove();
  });

  it("needs this app's Origin and the current etag to change settings", async () => {
    const body = { chat: { model: "opus" } };
    expect((await call("PATCH", "/api/config", body, { origin: "" })).status).toBe(403);
    const noOrigin = await api.request("/api/config", {
      method: "PATCH",
      headers: { host: HOST, "content-type": "application/json", "x-skill-atlas": "1" },
      body: JSON.stringify(body),
    });
    expect(noOrigin.status).toBe(403);
    expect((await call("PATCH", "/api/config", body)).status).toBe(428);
    expect((await call("PATCH", "/api/config", body, { "if-match": '"nope"' })).status).toBe(412);
    const tag = await etag();
    const saved = await call("PATCH", "/api/config", body, { "if-match": `"${tag}"` });
    expect(saved.status).toBe(200);
    expect(await fs.readdir(home.roots.dataDir)).toContain("config.schema.json");
    const again = await call("PATCH", "/api/config", { ...body, etag: tag });
    expect(again.status).toBe(412);
  });

  it("refuses an executable path in a general patch", async () => {
    const response = await call("PATCH", "/api/config", {
      etag: await etag(),
      chat: { cliPaths: { claude: "C:/Windows/System32/cmd.exe" } },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ field: "chat.cliPaths" });
  });

  it("refuses a drive, the home folder or a missing folder as a skills root", async () => {
    for (const bad of [path.parse(home.home).root, home.home, path.join(home.home, "nope")]) {
      const response = await call("PATCH", "/api/config", {
        etag: await etag(),
        roots: { skills: [bad] },
      });
      expect(response.status).toBe(400);
    }
    const inside = await call("PATCH", "/api/config", {
      etag: await etag(),
      roots: { skills: [home.roots.dataDir] },
    });
    expect(inside.status).toBe(400);
  });

  it("adds a workspace and serves its atlas", async () => {
    const response = await call("PATCH", "/api/config", {
      etag: await etag(),
      workspaces: [{ id: "web", path: path.join(home.home, "code", "app") }],
    });
    expect(response.status).toBe(200);
    const list = (await (
      await api.request("/api/workspaces", { headers: { host: HOST } })
    ).json()) as {
      workspaces: { id: string; source: string }[];
    };
    expect(list.workspaces.map((ws) => ws.id)).toEqual(["web"]);
    const atlas = atlasSchema.parse(
      await (await api.request("/api/atlas?workspace=web", { headers: { host: HOST } })).json(),
    );
    expect(atlas.scope?.id).toBe("web");
    expect(atlas.nodes.some((node) => node.id === "skill:@web/app-skill")).toBe(true);
    expect(
      (await api.request("/api/atlas?workspace=zzz", { headers: { host: HOST } })).status,
    ).toBe(404);
    expect(
      (await api.request("/api/events?workspace=zzz", { headers: { host: HOST } })).status,
    ).toBe(404);
  });

  it("refuses a workspace folder no agent would treat as a project", async () => {
    await fs.mkdir(path.join(home.home, "plain"), { recursive: true });
    const response = await call("PATCH", "/api/config", {
      etag: await etag(),
      workspaces: [{ id: "plain", path: path.join(home.home, "plain") }],
    });
    expect(response.status).toBe(400);
  });

  it("undoes a change", async () => {
    const before = await etag();
    await call("PATCH", "/api/config", { etag: before, chat: { model: "haiku" } });
    expect((await call("POST", "/api/config/revert", { etag: await etag() })).status).toBe(200);
    expect(await etag()).toBe(before);
  });

  it("needs the current etag to revert, reset or save a CLI path", async () => {
    const before = await etag();
    for (const url of ["/api/config/revert", "/api/config/reset", "/api/config/cli-path"]) {
      const body = { backend: "claude", path: null };
      expect((await call("POST", url, body)).status).toBe(428);
      expect((await call("POST", url, body, { "if-match": '"stale"' })).status).toBe(412);
      expect((await call("POST", url, { ...body, etag: "stale" })).status).toBe(412);
    }
    expect(await etag()).toBe(before);
  });

  it("refuses to undo over a config.json broken by hand", async () => {
    const file = path.join(home.roots.dataDir, "config.json");
    await call("PATCH", "/api/config", { etag: await etag(), chat: { model: "haiku" } });
    const good = await fs.readFile(file, "utf8");
    const broken = '{ "version": 1, "chat": ';
    await fs.writeFile(file, broken, "utf8");
    const response = await call("POST", "/api/config/revert", { etag: await etag() });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "config.json is not valid; fix it or reset to defaults",
    });
    expect(await fs.readFile(file, "utf8")).toBe(broken);
    await fs.writeFile(file, good, "utf8");
    await settings.reloadConfig();
    expect((await call("POST", "/api/config/revert", { etag: await etag() })).status).toBe(200);
  });

  it("refuses a link to the home or data folder wherever a folder is named", async () => {
    const kind = process.platform === "win32" ? "junction" : "dir";
    const toHome = path.join(home.home, "alias-home");
    const toData = path.join(home.home, "alias-data");
    await fs.symlink(home.home, toHome, kind);
    await fs.symlink(home.roots.dataDir, toData, kind);
    try {
      for (const bad of [toHome, toData, path.join(toHome, "atlas-data")]) {
        const saved = await call("PATCH", "/api/config", {
          etag: await etag(),
          roots: { skills: [bad] },
        });
        expect(saved.status).toBe(400);
      }
      expect((await call("POST", "/api/config/probe-path", { path: toHome })).status).toBe(400);
    } finally {
      await fs.rm(toHome);
      await fs.rm(toData);
    }
  });

  it("maps a skills folder again when an earlier save is put back by hand", async () => {
    const file = path.join(home.roots.dataDir, "config.json");
    await home.write("more/skills/late/SKILL.md", "---\nname: late\ndescription: Late.\n---\n");
    const mapped = () => settings.atlas().nodes.some((node) => node.id === "skill:late");
    const saved = await call("PATCH", "/api/config", {
      etag: await etag(),
      roots: { skills: [path.join(home.home, "more", "skills")] },
    });
    expect(saved.status).toBe(200);
    expect(mapped()).toBe(true);
    const text = await fs.readFile(file, "utf8");
    await fs.writeFile(file, '{ "version": 1 }', "utf8");
    await settings.reloadConfig();
    expect(mapped()).toBe(false);
    await fs.writeFile(file, text, "utf8");
    await settings.reloadConfig();
    expect(mapped()).toBe(true);
    await fs.rm(path.join(home.home, "more"), { recursive: true });
    await fs.writeFile(file, '{ "version": 1 }', "utf8");
    await settings.reloadConfig();
  });

  it("probes a folder read-only and refuses home or a drive", async () => {
    const response = await call("POST", "/api/config/probe-path", { path: home.roots.skillsRoot });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ kind: "skills-folder" });
    const project = await call("POST", "/api/config/probe-path", {
      path: path.join(home.home, "code", "app"),
    });
    expect(await project.json()).toMatchObject({ kind: "project", skills: 1 });
    expect((await call("POST", "/api/config/probe-path", { path: home.home })).status).toBe(400);
    expect(
      (await call("POST", "/api/config/probe-path", { path: path.parse(home.home).root })).status,
    ).toBe(400);
  });

  it("suggests the parent for a single skill folder and a nested skills child one level down", async () => {
    const singleSkill = path.join(home.roots.skillsRoot, "alpha");
    const up = await call("POST", "/api/config/probe-path", { path: singleSkill });
    expect(up.status).toBe(200);
    expect(await up.json()).toMatchObject({
      kind: "folder",
      suggestion: {
        path: "~/.agents/skills",
        kind: "skills-folder",
      },
    });

    await home.write(
      "bundle/skills/nested/SKILL.md",
      "---\nname: nested\ndescription: Nested.\n---\n",
    );
    const down = await call("POST", "/api/config/probe-path", {
      path: path.join(home.home, "bundle"),
    });
    expect(down.status).toBe(200);
    expect(await down.json()).toMatchObject({
      kind: "folder",
      suggestion: {
        path: "~/bundle/skills",
        kind: "skills-folder",
        skills: 1,
      },
    });

    // A folder holding only Skill Atlas's bundled setup skill does not count as user skills.
    await home.write(
      "bundled-only/skill-atlas-setup/SKILL.md",
      "---\nname: skill-atlas-setup\ndescription: Setup.\n---\n",
    );
    await home.write(
      "bundled-only/skill-atlas-setup/.skill-atlas-install.json",
      JSON.stringify({ version: "0.1.0", files: {} }),
    );
    const bundledOnly = await call("POST", "/api/config/probe-path", {
      path: path.join(home.home, "bundled-only"),
    });
    expect(bundledOnly.status).toBe(200);
    expect(await bundledOnly.json()).toMatchObject({
      kind: "folder",
      skills: 0,
    });
  });

  it("saves a CLI path only for a file named like Claude Code that answers --version", async () => {
    const bin = path.join(home.home, "bin");
    await fs.mkdir(bin, { recursive: true });
    const name = process.platform === "win32" ? "claude.exe" : "claude";
    await fs
      .link(process.execPath, path.join(bin, name))
      .catch(() => fs.copyFile(process.execPath, path.join(bin, name)));
    const save = async (file: string | null) =>
      call("POST", "/api/config/cli-path", { path: file, etag: await etag() });
    const wrong = await save(process.execPath);
    expect(wrong.status).toBe(400);
    const missing = await save(path.join(home.home, name));
    expect(missing.status).toBe(400);
    const saved = await save(path.join(bin, name));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      config: { chat: { cliPaths: { claude: path.join(bin, name) } } },
    });
    expect((await save(null)).status).toBe(200);
  }, 20_000);

  it("refuses to change a broken config.json until it is reset", async () => {
    const file = path.join(home.roots.dataDir, "config.json");
    await fs.writeFile(file, `{ "version": 1, "chat": { "model": "${SECRETS[0]}" `, "utf8");
    await settings.reloadConfig();
    const view = (await (await api.request("/api/config", { headers: { host: HOST } })).json()) as {
      status: string;
      etag: string;
    };
    expect(view.status).toBe("invalid");
    expect(JSON.stringify(view)).not.toContain(SECRETS[0]);
    expect(
      (await call("PATCH", "/api/config", { etag: view.etag, chat: { model: "opus" } })).status,
    ).toBe(409);
    const atlas = atlasSchema.parse(
      await (await api.request("/api/atlas", { headers: { host: HOST } })).json(),
    );
    expect(atlas.configError?.issues.length).toBeGreaterThan(0);
    expect(atlas.findings.some((finding) => finding.rule === "setup-config-invalid")).toBe(true);
    expect((await call("POST", "/api/config/reset", { etag: view.etag })).status).toBe(200);
    expect((await call("POST", "/api/config/reset", { etag: await etag() })).status).toBe(409);
  });

  it("reports what it sees without a secret or an environment value", async () => {
    process.env["SKILL_ATLAS_TEST_ENV"] = "ENV-VALUE-123";
    try {
      const doctor = await (await api.request("/api/doctor", { headers: { host: HOST } })).json();
      const text = JSON.stringify(doctor);
      expect(doctor).toMatchObject({ app: "skill-atlas", os: { platform: process.platform } });
      for (const secret of [...SECRETS, "ENV-VALUE-123"]) expect(text).not.toContain(secret);
      expect(text).not.toContain(home.home.replaceAll("\\", "\\\\"));
    } finally {
      delete process.env["SKILL_ATLAS_TEST_ENV"];
    }
  });

  it("follows the bound port when it is only known after listening", async () => {
    const hosts = new HostGuard([]);
    const dynamic = createApp(settings, null, { hosts });
    const health = () => dynamic.request("/api/health", { headers: { host: "127.0.0.1:5123" } });
    expect((await health()).status).toBe(403);
    hosts.allowPort(5123);
    expect((await health()).status).toBe(200);
  });

  it("answers the IPv6 loopback address by Host and Origin, and no other one", async () => {
    const rescan = (host: string, origin: string) =>
      send("POST", "/api/rescan", undefined, { host, origin });
    const own = `[::1]:${API_PORT}`;
    expect((await get("/api/health", { host: own })).status).toBe(200);
    expect((await rescan(own, `http://${own}`)).status).toBe(200);
    expect((await rescan(own, "http://[::1]:5123")).status).toBe(403);
    for (const host of [`[::2]:${API_PORT}`, `::1:${API_PORT}`, "[::1]", "[::1]:5123"]) {
      expect({ host, status: (await get("/api/health", { host })).status }).toEqual({
        host,
        status: 403,
      });
    }
  });
});

describe("project workspaces", () => {
  const skill = (name: string, body: string) =>
    `---\nname: ${name}\ndescription: A project skill.\n---\n\n${body}\n`;
  let home: Fixture;
  let projects: AtlasService;
  let api: ReturnType<typeof createApp>;
  const read = async (url: string) => {
    const response = await api.request(url, { headers: { host: HOST } });
    return { status: response.status, body: (await response.json()) as unknown };
  };
  const fileUrl = (node: string, file: string) =>
    `/api/file?${new URLSearchParams({ node, path: file }).toString()}`;
  const patch = async (body: Record<string, unknown>) => {
    const { etag } = (await read("/api/config")).body as { etag: string };
    return api.request("/api/config", {
      method: "PATCH",
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        "content-type": "application/json",
        "x-skill-atlas": "1",
        "if-match": `"${etag}"`,
      },
      body: JSON.stringify(body),
    });
  };

  beforeEach(async () => {
    home = await createFixture();
    await home.write("code/app/AGENTS.md", "# App\n\nThe zanzibar rule.\n");
    await home.write("code/app/.claude/skills/app-skill/SKILL.md", skill("app-skill", "# App"));
    await home.write(
      "atlas-data/config.json",
      JSON.stringify({
        version: 1,
        workspaces: [{ id: "app", path: "~/code/app" }],
        preferences: { defaultWorkspace: "app" },
      }),
    );
    projects = new AtlasService(home.roots);
    await projects.start();
    api = createApp(projects, null);
  });

  afterEach(async () => {
    await projects.close();
    await home.remove();
  });

  it("reads an edited project again on a rescan, with nobody watching it", async () => {
    const before = atlasSchema.parse((await read("/api/atlas?workspace=app")).body);
    const doc = "doc:@app/AGENTS.md";
    const sizes = (atlas: typeof before) => {
      const node = atlas.nodes.find((item) => item.id === doc);
      return node && "files" in node ? node.files.map((file) => file.bytes) : [];
    };
    const longer = `# App\n\n${"A much longer rule. ".repeat(40)}\n`;
    await home.write("code/app/AGENTS.md", longer);
    await projects.refresh();
    const after = atlasSchema.parse((await read("/api/atlas?workspace=app")).body);
    expect(sizes(before)).toEqual([Buffer.byteLength("# App\n\nThe zanzibar rule.\n")]);
    expect(sizes(after)).toEqual([Buffer.byteLength(longer)]);
    expect((await read(fileUrl(doc, "AGENTS.md"))).body).toEqual({
      text: longer,
      truncated: false,
    });
  });

  it("reads a project again when it is reopened, after an edit nobody was watching for", async () => {
    const doc = "doc:@app/AGENTS.md";
    const seen = async () => {
      const atlas = atlasSchema.parse((await read("/api/atlas?workspace=app")).body);
      const node = atlas.nodes.find((item) => item.id === doc);
      return node && "files" in node ? node.files[0]?.bytes : null;
    };
    const finds = async (word: string) => {
      const { body } = await read(`/api/search?q=${word}&workspace=app`);
      return (body as { hits: { nodeId: string }[] }).hits.some((hit) => hit.nodeId === doc);
    };
    const open = async (workspace: string) => {
      const stream = await api.request(`/api/events?workspace=${workspace}`, {
        headers: { host: HOST },
      });
      expect(stream.status).toBe(200);
      return () => stream.body?.cancel();
    };
    const edit = async (word: string) => {
      const text = `# App\n\nThe ${word} rule, and more of it.\n`;
      await home.write("code/app/AGENTS.md", text);
      return Buffer.byteLength(text);
    };

    const closeProject = await open("app");
    await seen();
    expect(await finds("zanzibar")).toBe(true);
    const closeGlobal = await open("global");
    await closeProject();
    const first = await edit("madagascar");
    // The stream can reopen before or after the map is read; both must see the edit.
    const reopened = await open("app");
    expect(await seen()).toBe(first);
    expect(await finds("madagascar")).toBe(true);
    await reopened();

    const second = await edit("mauritius");
    expect(await finds("mauritius")).toBe(true);
    expect(await seen()).toBe(second);
    const third = await edit("seychelles");
    const last = await open("app");
    expect(await finds("seychelles")).toBe(true);
    expect(await seen()).toBe(third);
    await last();
    await closeGlobal();
  });

  it("never answers for an unwatched project from a read that began before the edit", async () => {
    const reached = Promise.withResolvers<null>();
    const paused = Promise.withResolvers<null>();
    const open = fs.open.bind(fs);
    // The project servers are read last, so by then the first read holds the old rule file.
    const spy = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
      if (String(file).endsWith(path.join("app", ".mcp.json"))) {
        reached.resolve(null);
        await paused.promise;
      }
      return open(file, flags, mode);
    });
    try {
      const early = read("/api/search?q=madagascar&workspace=app");
      await reached.promise;
      await home.write("code/app/AGENTS.md", "# App\n\nThe madagascar rule.\n");
      const late = read("/api/search?q=madagascar&workspace=app");
      paused.resolve(null);
      expect(JSON.stringify((await early).body)).not.toContain("doc:@app/AGENTS.md");
      expect(JSON.stringify((await late).body)).toContain("doc:@app/AGENTS.md");
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps an open project's files readable while others are searched", async () => {
    const ids = ["one", "two", "three", "four", "five"];
    for (const id of ids) await home.write(`code/${id}/AGENTS.md`, `# ${id}\n\nThe rule.\n`);
    const listed = ids.map((id) => ({ id, path: `~/code/${id}` }));
    const patched = await patch({ workspaces: listed, preferences: { defaultWorkspace: null } });
    expect(patched.status).toBe(200);
    const loaded = () =>
      (projects.doctor()["workspaces"] as { id: string; loaded: boolean }[])
        .filter((item) => item.loaded)
        .map((item) => item.id);
    const file = async (id: string) =>
      (await read(fileUrl(`doc:@${id}/AGENTS.md`, "AGENTS.md"))).status;

    // A file can be asked for before its project's map was ever read.
    expect(await file("five")).toBe(200);
    expect(await file("nope")).toBe(404);

    const stop = projects.subscribe(() => undefined, "one");
    expect((await read("/api/atlas?workspace=one")).status).toBe(200);
    for (const id of ["two", "three", "four", "five"]) {
      expect((await read(`/api/search?q=rule&workspace=${id}`)).status).toBe(200);
    }
    expect(loaded()).toEqual(["one", "three", "four", "five"]);
    expect(await file("one")).toBe(200);
    stop();
    expect(loaded()).toEqual(["one", "four", "five"]);
    expect(await file("three")).toBe(200);
  });

  it("stops serving a project's files once it is removed, by the page or by hand", async () => {
    const url = fileUrl("doc:@app/AGENTS.md", "AGENTS.md");
    expect((await read("/api/atlas?workspace=app")).status).toBe(200);
    expect((await read(url)).status).toBe(200);
    const removed = await patch({ workspaces: [], preferences: { defaultWorkspace: null } });
    expect(removed.status).toBe(200);
    expect((await read("/api/atlas?workspace=app")).status).toBe(404);
    expect((await read(url)).status).toBe(404);

    expect((await patch({ workspaces: [{ id: "app", path: "~/code/app" }] })).status).toBe(200);
    expect((await read("/api/atlas?workspace=app")).status).toBe(200);
    expect((await read(url)).status).toBe(200);
    await home.write("atlas-data/config.json", '{ "version": 1 }');
    await projects.reloadConfig();
    expect((await read(url)).status).toBe(404);
  });

  it("keeps a project's duplicate skill ID separate from another workspace named <id>-2", async () => {
    await home.write(
      "code/app/.claude/skills/build/SKILL.md",
      skill("build", "# App Claude build"),
    );
    await home.write("code/app/.codex/skills/build/SKILL.md", skill("build", "# App Codex build"));
    await home.write("code/app-2/AGENTS.md", "# App 2\n");
    await home.write("code/app-2/.claude/skills/build/SKILL.md", skill("build", "# App-2 build"));
    expect(
      (
        await patch({
          workspaces: [
            { id: "app", path: "~/code/app" },
            { id: "app-2", path: "~/code/app-2" },
          ],
        })
      ).status,
    ).toBe(200);

    const appAtlas = atlasSchema.parse((await read("/api/atlas?workspace=app")).body);
    const appBuildIds = appAtlas.nodes
      .filter((node) => node.kind === "skill" && node.name === "build")
      .map((node) => node.id)
      .sort();
    expect(appBuildIds).toEqual(["skill:@app/build", "skill:@app/build~2"]);

    const secondFromApp = await read(`${fileUrl("skill:@app/build~2", "SKILL.md")}&workspace=app`);
    expect(secondFromApp.status).toBe(200);
    expect((secondFromApp.body as { text: string }).text).toContain("App Codex build");
    expect((secondFromApp.body as { text: string }).text).not.toContain("App-2 build");

    const secondUnscoped = await read(fileUrl("skill:@app/build~2", "SKILL.md"));
    expect(secondUnscoped.status).toBe(200);
    expect((secondUnscoped.body as { text: string }).text).toContain("App Codex build");

    const fromApp2 = await read(`${fileUrl("skill:@app-2/build", "SKILL.md")}&workspace=app-2`);
    expect(fromApp2.status).toBe(200);
    expect((fromApp2.body as { text: string }).text).toContain("App-2 build");

    const crossScope = await read(`${fileUrl("skill:@app-2/build", "SKILL.md")}&workspace=app`);
    expect(crossScope.status).toBe(404);

    const explicitGlobal = await read(
      `${fileUrl("skill:@app-2/build", "SKILL.md")}&workspace=global`,
    );
    expect(explicitGlobal.status).toBe(404);
  });

  it("names the configured default in every atlas, until its workspace is gone", async () => {
    for (const url of ["/api/atlas", "/api/atlas?workspace=app"]) {
      expect((await read(url)).body).toMatchObject({ defaultWorkspace: "app" });
    }
    expect((await patch({ workspaces: [] })).status).toBe(400);
    const both = await patch({ workspaces: [], preferences: { defaultWorkspace: null } });
    expect(both.status).toBe(200);
    expect((await read("/api/atlas")).body).toMatchObject({
      defaultWorkspace: "global",
      workspaces: [],
    });
  });

  it("searches a project's files only in its own workspace", async () => {
    const hits = async (query: string) => {
      const { status, body } = await read(`/api/search?q=zanzibar${query}`);
      return {
        status,
        nodes: ((body as { hits?: { nodeId: string }[] }).hits ?? []).map((hit) => hit.nodeId),
      };
    };
    expect(await hits("")).toEqual({ status: 200, nodes: [] });
    expect(await hits("&workspace=global")).toEqual({ status: 200, nodes: [] });
    expect(await hits("&workspace=app")).toEqual({ status: 200, nodes: ["doc:@app/AGENTS.md"] });
    expect((await hits("&workspace=zzz")).status).toBe(404);
    expect((await hits("&workspace=..%2F")).status).toBe(404);
    const alpha = await read("/api/search?q=alpha&workspace=app");
    expect(JSON.stringify(alpha.body)).toContain('"skill:alpha"');
    // An edit reaches the project's index too.
    await home.write("code/app/AGENTS.md", "# App\n");
    await projects.refresh();
    expect(await hits("&workspace=app")).toEqual({ status: 200, nodes: [] });
  });
});

describe("chat settings without a restart", () => {
  const ORIGIN = `http://${HOST}`;
  let home: Fixture;
  let chat: AtlasService;
  let api: ReturnType<typeof createApp>;
  const call = (method: string, url: string, body?: unknown) =>
    api.request(url, {
      method,
      headers: {
        host: HOST,
        origin: ORIGIN,
        "content-type": "application/json",
        "x-skill-atlas": "1",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const backends = async () =>
    chatBackendsSchema.parse(
      await (await api.request("/api/chat/backends", { headers: { host: HOST } })).json(),
    );
  const etag = async () =>
    (
      (await (await api.request("/api/config", { headers: { host: HOST } })).json()) as {
        etag: string;
      }
    ).etag;

  beforeAll(async () => {
    home = await createFixture();
    // Nothing real is found: no PATH, and every install folder lies inside the fixture.
    const env = {
      PATH: "",
      HOME: home.home,
      USERPROFILE: home.home,
      APPDATA: path.join(home.home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(home.home, "AppData", "Local"),
    };
    chat = new AtlasService(home.roots, { env });
    await chat.start();
    api = createApp(chat, null);
  });

  afterAll(async () => {
    await chat.close();
    await home.remove();
  });

  it("saves a CLI path for any backend, checked by name and --version, and finds it at once", async () => {
    const bin = path.join(home.home, "tools");
    const codex = await writeFakeCli(bin, "codex", "9.8.7");
    const opencode = await writeFakeCli(bin, "opencode", "1.2.3");
    const before = await backends();
    expect(before.backends.find((item) => item.id === "codex")?.installed).toBe(false);

    const save = async (backend: string, file: string | null) =>
      call("POST", "/api/config/cli-path", { backend, path: file, etag: await etag() });
    const misnamed = await save("opencode", codex);
    expect(misnamed.status).toBe(400);
    expect(await misnamed.json()).toMatchObject({ field: "path" });
    const unknown = await save("vim", codex);
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ field: "backend" });

    for (const [backend, file] of [
      ["codex", codex],
      ["opencode", opencode],
    ] as const) {
      const saved = await save(backend, file);
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({
        config: { chat: { cliPaths: { [backend]: file } } },
      });
    }
    const after = new Map((await backends()).backends.map((item) => [item.id, item]));
    expect(after.get("codex")).toMatchObject({
      installed: true,
      supported: true,
      source: "config",
      version: "9.8.7",
    });
    expect(after.get("opencode")).toMatchObject({ installed: true, version: "1.2.3" });

    expect((await save("codex", null)).status).toBe(200);
    expect((await backends()).backends.find((item) => item.id === "codex")?.installed).toBe(false);
  }, 30_000);

  it("uses a changed backend and model on the next look, from the page or the file", async () => {
    const saved = await call("PATCH", "/api/config", {
      etag: await etag(),
      chat: { backend: "opencode", model: "provider/model-a" },
    });
    expect(saved.status).toBe(200);
    expect((await backends()).active).toEqual({ backend: "opencode", model: "provider/model-a" });
    expect((await chat.chatModels("opencode")).default).toBe("provider/model-a");

    const file = path.join(home.roots.dataDir, "config.json");
    const text = JSON.parse(await fs.readFile(file, "utf8")) as { chat: Record<string, unknown> };
    text.chat["backend"] = "claude";
    text.chat["model"] = "opus";
    await fs.writeFile(file, JSON.stringify(text), "utf8");
    await chat.reloadConfig();
    expect((await backends()).active).toEqual({ backend: "claude", model: "opus" });
  }, 30_000);
});
