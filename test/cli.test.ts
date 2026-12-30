import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCommand, parsePort } from "../src/cli/args.ts";
import { launchdPlist, systemdUnit, windowsTaskXml } from "../src/cli/autostart/templates.ts";
import { mechanismFor } from "../src/cli/commands/autostart.ts";
import { chooseDataDir, choosePort } from "../src/cli/commands/serve.ts";
import { diff, getAt, setAt } from "../src/cli/jsonPointer.ts";
import {
  acquireLock,
  dataDirId,
  instanceFile,
  liveInstance,
  readInstance,
  writeInstance,
  type Instance,
} from "../src/cli/instance.ts";
import { UsageError } from "../src/cli/output.ts";
import { ConfigStore, mergePatch } from "../src/server/features/config/store.ts";
import { createFixture, SECRETS, writeFakeCli, type Fixture } from "./fixture.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("argument parsing", () => {
  it("runs serve when the first word is a flag or missing", () => {
    expect(parseCommand([])).toMatchObject({ name: "serve", flags: { port: undefined } });
    expect(parseCommand(["--port", "0", "--json-ready"])).toMatchObject({
      name: "serve",
      flags: { port: { kind: "fixed", port: 0 }, jsonReady: true, attach: true },
    });
    expect(parseCommand(["serve", "--no-attach", "--no-open"])).toMatchObject({
      flags: { attach: false, open: false },
    });
  });

  it("accepts auto, 0 and unprivileged ports only", () => {
    expect(parsePort("auto")).toEqual({ kind: "auto" });
    expect(parsePort("0")).toEqual({ kind: "fixed", port: 0 });
    expect(parsePort("4717")).toEqual({ kind: "fixed", port: 4717 });
    for (const bad of ["80", "70000", "x", "1.5"]) expect(() => parsePort(bad)).toThrow(UsageError);
  });

  it("refuses a host beyond this computer", () => {
    expect(() => parseCommand(["serve", "--host", "0.0.0.0"])).toThrow(UsageError);
    expect(parseCommand(["serve", "--host", "localhost"])).toMatchObject({
      flags: { host: "127.0.0.1" },
    });
  });

  it("parses config, skill and autostart commands", () => {
    expect(parseCommand(["config", "set", "/roots/skills", "[]", "--dry-run"])).toMatchObject({
      name: "config",
      action: "set",
      args: ["/roots/skills", "[]"],
      dryRun: true,
    });
    expect(() => parseCommand(["config", "get", "/a", "/b"])).toThrow(UsageError);
    expect(parseCommand(["skill", "path", "--json"])).toMatchObject({
      name: "skill-path",
      common: { json: true },
    });
    expect(parseCommand(["autostart", "status"])).toMatchObject({ port: 4717, keepRunning: false });
    expect(parseCommand(["autostart", "remove", "--keep-running"])).toMatchObject({
      action: "remove",
      keepRunning: true,
    });
    expect(() => parseCommand(["autostart", "install", "--keep-running"])).toThrow(UsageError);
    expect(() => parseCommand(["autostart", "status", "--keep-running"])).toThrow(UsageError);
    expect(() => parseCommand(["autostart", "install", "--port", "auto"])).toThrow(UsageError);
    expect(() => parseCommand(["autostart", "install", "--name", "a b"])).toThrow(UsageError);
    expect(() => parseCommand(["nope"])).toThrow(UsageError);
  });
});

describe("port and data folder choice", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("prefers the flag, then SKILL_ATLAS_PORT, then auto", () => {
    expect(choosePort({ kind: "fixed", port: 5000 }, "6000", false)).toEqual({
      kind: "fixed",
      port: 5000,
    });
    expect(choosePort(undefined, "6000", false)).toEqual({ kind: "fixed", port: 6000 });
    expect(choosePort(undefined, undefined, false)).toEqual({ kind: "auto" });
    expect(choosePort(undefined, undefined, true)).toEqual({ kind: "fixed", port: 4719 });
  });

  it("keeps a dev or SKILL_ATLAS_PORT server out of the owner's folder", () => {
    delete process.env["SKILL_ATLAS_DATA"];
    delete process.env["SKILL_ATLAS_PORT"];
    process.env["LOCALAPPDATA"] = path.join(os.tmpdir(), "local");
    process.env["XDG_DATA_HOME"] = path.join(os.tmpdir(), "local");
    const owner = chooseDataDir(undefined, { kind: "auto" }, false);
    const expectedOwner =
      process.platform === "darwin" ? owner : path.join(os.tmpdir(), "local", "skill-atlas");
    expect(owner).toBe(expectedOwner);
    expect(path.basename(owner)).toBe("skill-atlas");
    expect(chooseDataDir(undefined, { kind: "fixed", port: 5000 }, false)).toBe(owner);
    expect(chooseDataDir(undefined, { kind: "fixed", port: 4719 }, true)).toBe(`${owner}-4719`);
    process.env["SKILL_ATLAS_PORT"] = "5000";
    expect(chooseDataDir(undefined, { kind: "fixed", port: 5000 }, false)).toBe(`${owner}-5000`);
    process.env["SKILL_ATLAS_DATA"] = path.join(os.tmpdir(), "explicit");
    expect(chooseDataDir(undefined, { kind: "auto" }, true)).toBe(
      path.join(os.tmpdir(), "explicit"),
    );
    expect(chooseDataDir("flag-dir", { kind: "auto" }, false)).toBe(path.resolve("flag-dir"));
  });

  it("keeps --port 0 on the owner's folder, and SKILL_ATLAS_PORT=0 on its own", () => {
    delete process.env["SKILL_ATLAS_DATA"];
    delete process.env["SKILL_ATLAS_PORT"];
    process.env["LOCALAPPDATA"] = path.join(os.tmpdir(), "local");
    process.env["XDG_DATA_HOME"] = path.join(os.tmpdir(), "local");
    const owner = chooseDataDir(undefined, { kind: "auto" }, false);
    expect(path.basename(owner)).toBe("skill-atlas");
    expect(chooseDataDir(undefined, choosePort(parsePort("0"), undefined, false), false)).toBe(
      owner,
    );
    process.env["SKILL_ATLAS_PORT"] = "0";
    const fromEnv = choosePort(undefined, process.env["SKILL_ATLAS_PORT"], false);
    expect(chooseDataDir(undefined, fromEnv, false)).toBe(`${owner}-0`);
  });
});

describe("instance.json and the lock", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-atlas-instance-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const instance = (overrides: Partial<Instance> = {}): Instance => ({
    app: "skill-atlas",
    version: "0.1.0",
    apiVersion: 1,
    pid: process.pid,
    port: 1,
    url: "http://127.0.0.1:1",
    startedAt: new Date().toISOString(),
    controlToken: "token",
    dataDirId: dataDirId(dir),
    ...overrides,
  });

  it("names a data folder without revealing it", () => {
    expect(dataDirId(dir)).toMatch(/^[0-9a-f]{12}$/);
    expect(dataDirId(dir)).not.toBe(dataDirId(`${dir}-other`));
  });

  it("round-trips instance.json and ignores a damaged one", async () => {
    await writeInstance(dir, instance());
    expect(await readInstance(dir)).toEqual(instance({ startedAt: expect.any(String) as string }));
    await fs.writeFile(instanceFile(dir), "{not json");
    expect(await readInstance(dir)).toBeNull();
  });

  it("treats an instance whose server does not answer as gone", async () => {
    await writeInstance(dir, instance());
    expect(await liveInstance(dir)).toBeNull();
  });

  it("ignores an instance.json whose process or address cannot be a server's", async () => {
    const bad: Partial<Instance>[] = [
      { pid: -1 },
      { pid: 0 },
      { pid: 1.5 },
      { port: 0 },
      { port: 70_000 },
      { port: 2 },
      { url: "http://127.0.0.1:2" },
      { url: "http://localhost:1" },
      { url: "http://127.0.0.1:1@evil.example:1" },
      { url: "https://127.0.0.1:1" },
      { url: "http://::1:1" },
      { url: "http://[::1]:2" },
      { url: "http://[::2]:1" },
      { url: "http://[::1]:1@evil.example:1" },
    ];
    for (const overrides of bad) {
      await writeInstance(dir, instance(overrides));
      expect({ overrides, read: await readInstance(dir) }).toEqual({ overrides, read: null });
    }
  });

  it("trusts a server only when its process and data folder match instance.json", async () => {
    let answer: Record<string, unknown> = {};
    const server = http.createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ app: "skill-atlas", ...answer }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;
    const id = dataDirId(dir);
    try {
      await writeInstance(dir, instance({ port, url }));
      answer = { pid: process.pid, dataDirId: id };
      expect(await liveInstance(dir)).toMatchObject({ port, pid: process.pid });
      for (const other of [
        { dataDirId: id },
        { pid: process.pid + 1, dataDirId: id },
        { pid: process.pid, dataDirId: dataDirId(`${dir}-other`) },
      ]) {
        answer = other;
        expect(await liveInstance(dir)).toBeNull();
      }
      const gone = 2 ** 22 + 7;
      answer = { pid: gone, dataDirId: id };
      await writeInstance(dir, instance({ port, url, pid: gone }));
      expect(await liveInstance(dir)).toBeNull();
      // A real address beside a made-up process and port.
      answer = { pid: process.pid, dataDirId: id };
      await writeInstance(dir, instance({ pid: -1, port: 1, url }));
      expect(await liveInstance(dir)).toBeNull();
    } finally {
      server.close();
    }
  });

  it("lets one holder at a time take the lock, and frees it on release", async () => {
    const first = await acquireLock(dir);
    expect(first.held).toBe(true);
    expect((await acquireLock(dir)).held).toBe(false);
    if (first.held) await first.release();
    const again = await acquireLock(dir);
    expect(again.held).toBe(true);
    if (again.held) await again.release();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("replaces a lock left by a process that is gone", async () => {
    await fs.writeFile(path.join(dir, "server.lock"), JSON.stringify({ pid: 2 ** 22 + 7, at: 0 }));
    const lock = await acquireLock(dir);
    expect(lock.held).toBe(true);
    if (lock.held) await lock.release();
  });

  it("replaces an old lock from a live process that never wrote a live instance", async () => {
    let now = 1_000_000;
    await fs.writeFile(
      path.join(dir, "server.lock"),
      JSON.stringify({ pid: process.pid, at: now }),
    );
    expect((await acquireLock(dir, () => now)).held).toBe(false);
    now += 60_000;
    const lock = await acquireLock(dir, () => now);
    expect(lock.held).toBe(true);
    if (lock.held) await lock.release();
  });
});

describe("autostart templates", () => {
  const launch = {
    node: "C:\\Program Files\\nodejs\\node.exe",
    cli: "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\skill-atlas\\dist\\cli.mjs",
    args: ["serve", "--port", "4717", "--no-open", "--no-attach"],
    logFile: "C:\\Users\\me\\AppData\\Local\\skill-atlas\\server.log",
  };

  it("registers a logon task that runs hidden, once, with no time limit", () => {
    const xml = windowsTaskXml(launch, "PC\\me", "Serves <Skill Atlas> & more");
    expect(xml).toContain("<LogonTrigger>");
    expect(xml).toContain("<UserId>PC\\me</UserId>");
    expect(xml).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).toContain("Serves &lt;Skill Atlas&gt; &amp; more");
    expect(xml).toContain(
      "<Arguments>--headless cmd.exe /d /s /c &quot;&quot;C:\\Program Files\\nodejs\\node.exe&quot; &quot;C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\skill-atlas\\dist\\cli.mjs&quot; &quot;serve&quot; &quot;--port&quot; &quot;4717&quot; &quot;--no-open&quot; &quot;--no-attach&quot; &gt;&gt; &quot;C:\\Users\\me\\AppData\\Local\\skill-atlas\\server.log&quot; 2&gt;&amp;1&quot;</Arguments>",
    );
  });

  it("refuses a path that would break cmd quoting", () => {
    expect(() => windowsTaskXml({ ...launch, cli: 'C:\\a"b' }, "PC\\me", "x")).toThrow(
      "holds a quote",
    );
  });

  it("writes a LaunchAgent that restarts only after a crash", () => {
    const plist = launchdPlist("dev.skillatlas.server", { ...launch, node: "/usr/local/bin/node" });
    expect(plist).toContain("<string>dev.skillatlas.server</string>");
    expect(plist).toContain("<string>/usr/local/bin/node</string>\n    <string>");
    expect(plist).toMatch(/<key>SuccessfulExit<\/key>\s*<false\/>/);
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
  });

  it("quotes every word of a systemd ExecStart", () => {
    const unit = systemdUnit("Skill Atlas", {
      ...launch,
      node: "/home/me/.nvm/node 24/bin/node",
      cli: '/opt/a"b%c/cli.mjs',
    });
    expect(unit).toContain(
      'ExecStart="/home/me/.nvm/node 24/bin/node" "/opt/a\\"b%%c/cli.mjs" "serve"',
    );
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).toContain("Restart=on-failure");
  });

  it("removes registrations without stopping a running server under keepRunning", async () => {
    const record = () => {
      const commands: string[] = [];
      const removed: string[] = [];
      return {
        commands,
        removed,
        deps: {
          run: async (file: string, args: readonly string[]) => {
            commands.push([file, ...args].join(" "));
            return { code: 0, stdout: "" };
          },
          removeFile: async (target: string) => {
            removed.push(target);
          },
        },
      };
    };

    const win = record();
    await mechanismFor("win32", "skill-atlas", win.deps).remove({ keepRunning: true });
    expect(win.commands).toEqual(["schtasks /Delete /TN skill-atlas /F"]);

    const macKeep = record();
    await mechanismFor("darwin", "skill-atlas", macKeep.deps).remove({ keepRunning: true });
    expect(macKeep.commands).toEqual([]);
    expect(macKeep.removed).toHaveLength(1);

    const macStop = record();
    await mechanismFor("darwin", "skill-atlas", macStop.deps).remove({ keepRunning: false });
    expect(macStop.commands[0]).toMatch(/^launchctl bootout gui\/\d+\/dev\.skillatlas\.server$/);
    expect(macStop.removed).toHaveLength(1);

    const linuxKeep = record();
    await mechanismFor("linux", "skill-atlas", linuxKeep.deps).remove({ keepRunning: true });
    expect(linuxKeep.commands).toEqual([
      "systemctl --user disable skill-atlas.service",
      "systemctl --user daemon-reload",
    ]);
    expect(linuxKeep.removed).toHaveLength(1);

    const linuxStop = record();
    await mechanismFor("linux", "skill-atlas", linuxStop.deps).remove({ keepRunning: false });
    expect(linuxStop.commands).toEqual([
      "systemctl --user disable --now skill-atlas.service",
      "systemctl --user daemon-reload",
    ]);
    expect(linuxStop.removed).toHaveLength(1);
  });
});

describe("config edits", () => {
  it("reads and writes by JSON Pointer without changing the original", () => {
    const doc = { roots: { skills: ["~/a"] }, "a/b": { "c~d": 1 } };
    expect(getAt(doc, "/roots/skills/0")).toBe("~/a");
    expect(getAt(doc, "/a~1b/c~0d")).toBe(1);
    const next = setAt(doc, "/roots/skills/-", "~/b");
    expect(next).toEqual({ roots: { skills: ["~/a", "~/b"] }, "a/b": { "c~d": 1 } });
    expect(doc.roots.skills).toEqual(["~/a"]);
    expect(setAt({}, "/rules/x", "off")).toEqual({ rules: { x: "off" } });
    expect(() => setAt({}, "roots", 1)).toThrow("A JSON Pointer starts with");
  });

  it("applies a JSON Merge Patch and reports the changed pointers", () => {
    const before = { version: 1, rules: { a: "on", b: "off" }, groups: [1] };
    const after = mergePatch(before, { rules: { a: null, c: "info" }, groups: [2] });
    expect(after).toEqual({ version: 1, rules: { b: "off", c: "info" }, groups: [2] });
    expect(diff(before, after)).toEqual([
      { pointer: "/groups", before: [1], after: [2] },
      { pointer: "/rules/a", before: "on", after: undefined },
      { pointer: "/rules/c", before: undefined, after: "info" },
    ]);
  });
});

describe("serve", () => {
  let fixture: Fixture;
  beforeEach(async () => {
    fixture = await createFixture();
  });
  afterEach(async () => {
    await fixture.remove();
  });

  function start(...extra: string[]) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SKILL_ATLAS_HOME: fixture.home,
      SKILL_ATLAS_DATA: fixture.roots.dataDir,
    };
    delete env["SKILL_ATLAS_PORT"];
    const child = spawn(
      process.execPath,
      ["src/cli/index.ts", "serve", "--port", "0", "--json-ready", "--no-open", ...extra],
      { cwd: ROOT, env },
    );
    const line = new Promise<Record<string, unknown>>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        const first = out.split("\n", 1)[0];
        if (out.includes("\n") && first !== undefined) resolve(JSON.parse(first));
      });
      child.once("exit", () => reject(new Error(`exited before a line:\n${out}`)));
    });
    return { child, line };
  }

  it("prints one ready line, lets a second launch join it, and stops when stdin closes", async () => {
    const first = start("--exit-with-stdin");
    const ready = await first.line;
    expect(ready).toMatchObject({ event: "ready", app: "skill-atlas", attached: false });
    const health = (await (await fetch(`${String(ready["url"])}/api/health`)).json()) as Record<
      string,
      unknown
    >;
    expect(health).toMatchObject({
      app: "skill-atlas",
      dataDirId: dataDirId(fixture.roots.dataDir),
      pid: ready["pid"],
    });
    expect(JSON.stringify(health)).not.toContain(fixture.roots.dataDir.replaceAll("\\", "\\\\"));

    const second = start();
    expect(await second.line).toMatchObject({
      attached: true,
      url: ready["url"],
      pid: ready["pid"],
    });
    const [code] = (await once(second.child, "exit")) as [number];
    expect(code).toBe(0);

    const exited = once(first.child, "exit");
    first.child.stdin.end();
    expect(((await exited) as [number])[0]).toBe(0);
    const left = await fs.readdir(fixture.roots.dataDir).catch(() => []);
    expect(left.filter((file) => file === "instance.json" || file === "server.lock")).toEqual([]);
  }, 20_000);

  it("serves on the IPv6 loopback address, and is found there", async () => {
    const { dataDir } = fixture.roots;
    const first = start("--host", "::1", "--exit-with-stdin");
    const ready = await first.line;
    const url = `http://[::1]:${String(ready["port"])}`;
    expect(ready["url"]).toBe(url);
    const response = await fetch(`${url}/api/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ app: "skill-atlas", pid: ready["pid"] });
    expect(await readInstance(dataDir)).toMatchObject({ url, pid: ready["pid"] });
    expect(await liveInstance(dataDir)).toMatchObject({ url, pid: ready["pid"] });

    const second = start();
    expect(await second.line).toMatchObject({ attached: true, url });
    await once(second.child, "exit");

    const exited = once(first.child, "exit");
    first.child.stdin.end();
    expect(((await exited) as [number])[0]).toBe(0);
    expect(await readInstance(dataDir)).toBeNull();
    expect(await fs.readdir(dataDir)).not.toContain("server.lock");
  }, 20_000);

  it("maps each --project folder as a workspace for the session", async () => {
    await fixture.write("code/app/AGENTS.md", "# App\n");
    await fixture.write(
      "code/app/.claude/skills/app-skill/SKILL.md",
      "---\nname: app-skill\ndescription: A project skill.\n---\n\n# App\n",
    );
    const server = start("--exit-with-stdin", "--project", path.join(fixture.home, "code", "app"));
    const url = String((await server.line)["url"]);
    try {
      const list = (await (await fetch(`${url}/api/workspaces`)).json()) as {
        workspaces: { id: string; source: string; exists: boolean }[];
      };
      expect(list.workspaces).toMatchObject([{ id: "app", source: "cli", exists: true }]);
      const atlas = (await (await fetch(`${url}/api/atlas?workspace=app`)).json()) as {
        scope: { id: string };
        nodes: { id: string }[];
      };
      expect(atlas.scope.id).toBe("app");
      expect(atlas.nodes.some((node) => node.id === "skill:@app/app-skill")).toBe(true);
      expect((await fetch(`${url}/api/atlas?workspace=other`)).status).toBe(404);
    } finally {
      const exited = once(server.child, "exit");
      server.child.stdin.end();
      await exited;
    }
  }, 20_000);

  it("refuses shutdown without the control token", async () => {
    const server = start("--exit-with-stdin");
    const url = String((await server.line)["url"]);
    const post = (headers: Record<string, string>) =>
      fetch(`${url}/api/shutdown`, { method: "POST", headers });
    expect((await post({ "x-skill-atlas": "1" })).status).toBe(403);
    expect((await post({ "x-skill-atlas": "1", authorization: "Bearer wrong" })).status).toBe(403);
    const instance = await readInstance(fixture.roots.dataDir);
    expect(instance).not.toBeNull();
    // A page cannot send the custom header without a preflight this server never approves.
    expect((await post({ authorization: `Bearer ${instance?.controlToken}` })).status).toBe(403);
    const exited = once(server.child, "exit");
    expect(
      (await post({ "x-skill-atlas": "1", authorization: `Bearer ${instance?.controlToken}` }))
        .status,
    ).toBe(200);
    expect(((await exited) as [number])[0]).toBe(0);
  }, 20_000);
});

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the CLI from source on a fixture: its own home, data folder and environment. */
async function runCli(
  fixture: Fixture,
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<CliRun> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SKILL_ATLAS_HOME: fixture.home,
    SKILL_ATLAS_DATA: fixture.roots.dataDir,
    SKILL_ATLAS_PORT: "0",
    ...extraEnv,
  };
  delete env["SKILL_ATLAS_CONFIG"];
  const child = spawn(process.execPath, ["src/cli/index.ts", ...args], { cwd: ROOT, env });
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  const [code] = (await once(child, "exit")) as [number];
  return { code, stdout, stderr };
}

describe("config command", () => {
  let fixture: Fixture;
  beforeEach(async () => {
    fixture = await createFixture();
    await fixture.write("work/skills/w1/SKILL.md", "---\nname: w1\ndescription: Work.\n---\n");
  });
  afterEach(async () => {
    await fixture.remove();
  });

  it("prints the real schema and validates with JSON Pointers", async () => {
    const schema = await runCli(fixture, ["config", "schema"]);
    expect(schema.code).toBe(0);
    expect(JSON.parse(schema.stdout)).toMatchObject({
      properties: {
        chat: { properties: { backend: { enum: expect.arrayContaining(["codex", "gemini"]) } } },
      },
    });
    expect((await runCli(fixture, ["config", "validate"])).stdout.trim()).toBe("ok");
    const candidate = path.join(fixture.home, "candidate.json");
    await fs.writeFile(candidate, JSON.stringify({ version: 1, roots: { skills: ["rel"] } }));
    const bad = await runCli(fixture, ["config", "validate", candidate, "--json"]);
    expect(bad.code).toBe(2);
    expect(JSON.parse(bad.stdout)).toMatchObject({
      valid: false,
      issues: [{ pointer: "/roots/skills/0" }],
    });
  }, 30_000);

  it("previews, applies and reverts a change through the store the server uses", async () => {
    const file = path.join(fixture.roots.dataDir, "config.json");
    const patch = JSON.stringify({
      roots: { skills: ["~/work/skills"] },
      chat: { backend: "codex" },
    });
    const dry = await runCli(fixture, ["config", "set", patch, "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({
      applied: false,
      dryRun: true,
      changes: [{ pointer: "/chat" }, { pointer: "/roots" }],
    });
    await expect(fs.access(file)).rejects.toThrow("ENOENT");

    const applied = await runCli(fixture, ["config", "set", patch]);
    expect(JSON.parse(applied.stdout)).toMatchObject({ applied: true });
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({
      version: 1,
      roots: { skills: ["~/work/skills"] },
      chat: { backend: "codex" },
    });
    expect((await runCli(fixture, ["config", "set", "/chat/model", '"gpt-5"'])).code).toBe(0);
    expect((await runCli(fixture, ["config", "get", "/chat/model"])).stdout.trim()).toBe("gpt-5");

    const unsafe = await runCli(fixture, ["config", "set", "/roots/notes", '["~"]']);
    expect(unsafe.code).toBe(2);
    expect(JSON.parse(unsafe.stdout)).toMatchObject({ applied: false, field: "roots.notes" });
    const invalid = await runCli(fixture, ["config", "set", '{"chat":{"backend":"vim"}}']);
    expect(invalid.code).toBe(2);
    expect(JSON.parse(invalid.stdout)).toMatchObject({ issues: [{ pointer: "/chat/backend" }] });
    const stale = await runCli(fixture, [
      "config",
      "set",
      "/chat/model",
      '"x"',
      "--if-match",
      "old",
      "--json",
    ]);
    expect(stale.code).toBe(3);
    expect(JSON.parse(stale.stdout)).toMatchObject({ error: { code: "CONFIG_CONFLICT" } });

    expect((await runCli(fixture, ["config", "revert", "--json"])).code).toBe(0);
    expect((await runCli(fixture, ["config", "get", "/chat/model"])).code).toBe(2);
    expect((await runCli(fixture, ["config", "revert"])).code).toBe(0);
    await expect(fs.access(file)).rejects.toThrow("ENOENT");
    const nothing = await runCli(fixture, ["config", "revert", "--json"]);
    expect(nothing.code).toBe(2);
    expect(JSON.parse(nothing.stdout)).toMatchObject({ reverted: false });
  }, 60_000);

  it("repairs a file with a rejected key without keeping the key anywhere", async () => {
    const secret = SECRETS[0] ?? "";
    const { dataDir } = fixture.roots;
    const file = path.join(dataDir, "config.json");
    await fixture.write(
      "atlas-data/config.json",
      JSON.stringify({ version: 1, apiKey: secret, chat: { model: "opus" } }),
    );
    const repaired = await runCli(fixture, ["config", "set", '{"apiKey":null}']);
    expect(repaired.code).toBe(0);
    expect(repaired.stdout + repaired.stderr).not.toContain(secret);
    const text = await fs.readFile(file, "utf8");
    for (const entry of await fs.readdir(dataDir)) {
      expect(await fs.readFile(path.join(dataDir, entry), "utf8")).not.toContain(secret);
    }
    expect((await runCli(fixture, ["config", "revert"])).code).toBe(2);
    expect(await fs.readFile(file, "utf8")).toBe(text);
  }, 30_000);

  it("has nothing to undo after a repair, so the repaired file stays", async () => {
    const file = path.join(fixture.roots.dataDir, "config.json");
    expect((await runCli(fixture, ["config", "set", "/chat/model", '"opus"'])).code).toBe(0);
    const byHand = { version: 1, groups: { alpha: "By hand" }, colour: "blue" };
    await fs.writeFile(file, JSON.stringify(byHand), "utf8");
    expect((await runCli(fixture, ["config", "set", '{"colour":null}'])).code).toBe(0);
    const undone = await runCli(fixture, ["config", "revert", "--json"]);
    expect(undone.code).toBe(2);
    expect(JSON.parse(undone.stdout)).toEqual({
      reverted: false,
      error: "There is no change to undo",
    });
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      version: 1,
      groups: { alpha: "By hand" },
    });
  }, 30_000);

  it("waits out a writer that has been paused for a minute, and never takes its lock", async () => {
    const { dataDir } = fixture.roots;
    const file = path.join(dataDir, "config.json");
    await fixture.write("atlas-data/config.json", '{ "version": 1 }\n');
    const store = new ConfigStore(file, false);
    await store.load();
    const paused = Promise.withResolvers<null>();
    const reached = Promise.withResolvers<null>();
    const writing = store.patch({ chat: { model: "opus" } }, store.snapshot().etag, () => {
      reached.resolve(null);
      return paused.promise;
    });
    await reached.promise;
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(path.join(dataDir, "config.lock"), old, old);
    const other = await runCli(fixture, ["config", "set", "/groups/alpha", '"Mine"', "--json"]);
    paused.resolve(null);
    expect(await writing).toMatchObject({ ok: true });
    expect(other.code).toBe(3);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      version: 1,
      chat: { model: "opus" },
    });
    expect(
      JSON.parse(await fs.readFile(path.join(dataDir, "config.history.json"), "utf8")),
    ).toEqual({ version: 1, entries: ['{ "version": 1 }\n'] });
    expect(await fs.readdir(dataDir)).not.toContain("config.lock");
    expect((await runCli(fixture, ["config", "set", "/groups/alpha", '"Mine"'])).code).toBe(0);
  }, 30_000);

  it("refuses to undo over a newer or a broken file", async () => {
    const file = path.join(fixture.roots.dataDir, "config.json");
    expect((await runCli(fixture, ["config", "set", "/chat/model", '"opus"'])).code).toBe(0);
    const stale = await runCli(fixture, ["config", "revert", "--if-match", "old", "--json"]);
    expect(stale.code).toBe(3);
    expect(JSON.parse(stale.stdout)).toMatchObject({ error: { code: "CONFIG_CONFLICT" } });
    await fs.writeFile(file, '{ "version": 1, ', "utf8");
    expect((await runCli(fixture, ["config", "revert"])).code).toBe(2);
    expect(await fs.readFile(file, "utf8")).toBe('{ "version": 1, ');
  }, 30_000);

  it("loses no change when several processes write at once", async () => {
    const { dataDir } = fixture.roots;
    const names = ["one", "two", "three", "four"];
    const runs = await Promise.all(
      names.map((name) => runCli(fixture, ["config", "set", `/groups/${name}`, '"Coding"'])),
    );
    const applied = names.filter((_, at) => runs[at]?.code === 0);
    expect(applied.length).toBeGreaterThan(0);
    expect(runs.every((run) => run.code === 0 || run.code === 3)).toBe(true);
    const saved = JSON.parse(await fs.readFile(path.join(dataDir, "config.json"), "utf8")) as {
      groups: object;
    };
    expect(Object.keys(saved.groups).toSorted()).toEqual(applied.toSorted());
    const history = JSON.parse(
      await fs.readFile(path.join(dataDir, "config.history.json"), "utf8"),
    ) as { entries: unknown[] };
    expect(history.entries).toHaveLength(applied.length);
    expect(await fs.readdir(dataDir)).not.toContain("config.lock");
  }, 60_000);
});

describe("doctor", () => {
  let fixture: Fixture;
  beforeEach(async () => {
    fixture = await createFixture();
  });
  afterEach(async () => {
    await fixture.remove();
  });

  it("reports providers, folders, workspaces, chat CLIs and config without a secret", async () => {
    const codex = await writeFakeCli(path.join(fixture.home, "tools"), "codex", "9.8.7");
    await fixture.write("code/app/AGENTS.md", "# App\n");
    await fixture.write(
      "atlas-data/config.json",
      JSON.stringify({
        version: 1,
        workspaces: [{ id: "app", path: "~/code/app" }],
        chat: { backend: "codex", cliPaths: { codex } },
      }),
    );
    const run = await runCli(fixture, ["doctor", "--json"], {
      // Nothing real is found: no PATH, and every install folder lies inside the fixture.
      PATH: "",
      HOME: fixture.home,
      USERPROFILE: fixture.home,
      APPDATA: path.join(fixture.home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(fixture.home, "AppData", "Local"),
      SKILL_ATLAS_TEST_ENV: "ENV-VALUE-123",
    });
    const report = JSON.parse(run.stdout) as {
      providers: { id: string; detected: boolean }[];
      skillRoots: { id: string; exists: boolean }[];
      chat: { configured: unknown; backends: { id: string }[] };
      checks: { id: string }[];
    };
    expect(report).toMatchObject({
      os: { platform: process.platform },
      config: { status: "ok", valid: true, issues: [] },
      hub: { path: "~/.agents", skillsFolder: true },
      workspaces: [{ id: "app", path: "~/code/app", exists: true }],
      instance: { running: false },
    });
    expect(report.providers.find((provider) => provider.id === "claude")?.detected).toBe(true);
    expect(report.skillRoots[0]).toMatchObject({ id: "hub", exists: true });
    expect(report.chat.configured).toEqual({ backend: "codex", model: null });
    expect(report.chat.backends.find((backend) => backend.id === "codex")).toMatchObject({
      installed: true,
      supported: true,
      version: "9.8.7",
      source: "config",
      command: `~/tools/${path.basename(codex)}`,
    });
    expect(report.checks.some((check) => check.id === "chat:codex")).toBe(true);
    for (const secret of [...SECRETS, "ENV-VALUE-123"]) expect(run.stdout).not.toContain(secret);
    expect(run.stdout).not.toContain(fixture.home.replaceAll("\\", "\\\\"));
  }, 30_000);
});

describe("skill status and uninstall-skill", () => {
  let fixture: Fixture;
  beforeEach(async () => {
    fixture = await createFixture();
  });
  afterEach(async () => {
    await fixture.remove();
  });

  it("reports per-provider status, installs, detects local edits, and refuses deleting edited copies", async () => {
    const before = await runCli(fixture, ["skill", "status", "--json"]);
    expect(before.code).toBe(0);
    const beforeData = JSON.parse(before.stdout) as {
      providers: { id: string; detected: boolean; status: string; targetDir: string }[];
    };
    expect(beforeData.providers.find((item) => item.id === "claude")).toMatchObject({
      detected: true,
      status: "not-connected",
    });

    const installed = await runCli(fixture, ["install-skill", "--provider", "claude", "--json"]);
    expect(installed.code).toBe(0);

    const connected = await runCli(fixture, ["skill", "status", "--json"]);
    expect(connected.code).toBe(0);
    const connectedData = JSON.parse(connected.stdout) as {
      providers: { id: string; status: string }[];
    };
    expect(connectedData.providers.find((item) => item.id === "claude")?.status).toBe("connected");

    const removed = await runCli(fixture, ["uninstall-skill", "--provider", "claude", "--json"]);
    expect(removed.code).toBe(0);
    const afterRemove = JSON.parse(
      (await runCli(fixture, ["skill", "status", "--json"])).stdout,
    ) as { providers: { id: string; status: string }[] };
    expect(afterRemove.providers.find((item) => item.id === "claude")?.status).toBe(
      "not-connected",
    );

    // Reinstall, modify SKILL.md locally, and verify status = modified and uninstall refuses with exit 3.
    expect((await runCli(fixture, ["install-skill", "--provider", "claude"])).code).toBe(0);
    const skillMd = path.join(fixture.home, ".claude", "skills", "skill-atlas-setup", "SKILL.md");
    await fs.appendFile(skillMd, "\nCustom owner edit.\n", "utf8");
    const modified = JSON.parse((await runCli(fixture, ["skill", "status", "--json"])).stdout) as {
      providers: { id: string; status: string }[];
    };
    expect(modified.providers.find((item) => item.id === "claude")?.status).toBe("modified");
    const refused = await runCli(fixture, ["uninstall-skill", "--provider", "claude", "--json"]);
    expect(refused.code).toBe(3);
  }, 30_000);

  it("handles dangling skill links and refuses deleting another agent's shared skills directory", async () => {
    const linkType = process.platform === "win32" ? "junction" : "dir";
    // Layout 1: ~/.claude/skills/skill-atlas-setup linked to ~/.agents/skills/skill-atlas-setup, then Shared removed.
    expect((await runCli(fixture, ["install-skill", "--provider", "agents"])).code).toBe(0);
    const sharedCopy = path.join(fixture.home, ".agents", "skills", "skill-atlas-setup");
    const claudeSkills = path.join(fixture.home, ".claude", "skills");
    const claudeLink = path.join(claudeSkills, "skill-atlas-setup");
    await fs.mkdir(claudeSkills, { recursive: true });
    await fs.rm(claudeLink, { recursive: true, force: true });
    await fs.symlink(sharedCopy, claudeLink, linkType);

    expect((await runCli(fixture, ["uninstall-skill", "--provider", "agents"])).code).toBe(0);
    const danglingStatus = await runCli(fixture, ["skill", "status", "--json"]);
    expect(danglingStatus.code).toBe(0);
    const parsed = JSON.parse(danglingStatus.stdout) as {
      providers: { id: string; status: string }[];
    };
    expect(parsed.providers.find((item) => item.id === "claude")?.status).toBe("not-connected");
    // Installing over the dangling link repairs it cleanly.
    expect((await runCli(fixture, ["install-skill", "--provider", "claude"])).code).toBe(0);

    // Layout 2: ~/.codex/skills itself is a link to ~/.agents/skills; disconnecting codex must not delete agents.
    expect((await runCli(fixture, ["install-skill", "--provider", "agents"])).code).toBe(0);
    const codexSkills = path.join(fixture.home, ".codex", "skills");
    await fs.rm(codexSkills, { recursive: true, force: true });
    await fs.mkdir(path.dirname(codexSkills), { recursive: true });
    await fs.symlink(path.join(fixture.home, ".agents", "skills"), codexSkills, linkType);

    const blocked = await runCli(fixture, ["uninstall-skill", "--provider", "codex", "--json"]);
    expect(blocked.code).toBe(3);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ error: { code: "SHARED_SKILLS_DIR" } });
    const afterBlocked = JSON.parse(
      (await runCli(fixture, ["skill", "status", "--json"])).stdout,
    ) as { providers: { id: string; status: string }[] };
    expect(afterBlocked.providers.find((item) => item.id === "agents")?.status).toBe("connected");

    // Layout 3: whole ~/.cursor directory linked to ~/.agents; disconnecting cursor is blocked.
    const cursorDir = path.join(fixture.home, ".cursor");
    await fs.rm(cursorDir, { recursive: true, force: true });
    await fs.symlink(path.join(fixture.home, ".agents"), cursorDir, linkType);
    const wholeBlocked = await runCli(fixture, [
      "uninstall-skill",
      "--provider",
      "cursor",
      "--json",
    ]);
    expect(wholeBlocked.code).toBe(3);
    expect(JSON.parse(wholeBlocked.stdout)).toMatchObject({ error: { code: "SHARED_SKILLS_DIR" } });

    // Layout 4: real codex skills folder with both agents and claude linked to it; uninstalling agents must block.
    const realCodexSkills = path.join(fixture.home, ".codex", "skills");
    await fs.rm(realCodexSkills, { recursive: true, force: true });
    await fs.mkdir(realCodexSkills, { recursive: true });
    const agentsSkills = path.join(fixture.home, ".agents", "skills");
    await fs.rm(agentsSkills, { recursive: true, force: true });
    await fs.symlink(realCodexSkills, agentsSkills, linkType);
    await fs.rm(claudeSkills, { recursive: true, force: true });
    await fs.symlink(realCodexSkills, claudeSkills, linkType);
    expect((await runCli(fixture, ["install-skill", "--provider", "codex"])).code).toBe(0);
    const agentsBlocked = await runCli(fixture, [
      "uninstall-skill",
      "--provider",
      "agents",
      "--json",
    ]);
    expect(agentsBlocked.code).toBe(3);
    expect(JSON.parse(agentsBlocked.stdout)).toMatchObject({
      error: { code: "SHARED_SKILLS_DIR" },
    });
    const codexAfter = JSON.parse(
      (await runCli(fixture, ["skill", "status", "--json"])).stdout,
    ) as { providers: { id: string; status: string }[] };
    expect(codexAfter.providers.find((item) => item.id === "codex")?.status).toBe("connected");

    // Layout 5: ~/.agents/skills is a junction to a dotfiles folder holding user skills; uninstalling must keep the junction.
    const dotfiles = path.join(fixture.home, "dotfiles-skills");
    await fs.mkdir(path.join(dotfiles, "notes"), { recursive: true });
    await fs.writeFile(
      path.join(dotfiles, "notes", "SKILL.md"),
      "---\nname: notes\ndescription: Notes.\n---\n",
    );
    await fs.rm(agentsSkills, { recursive: true, force: true });
    await fs.rm(claudeSkills, { recursive: true, force: true });
    await fs.symlink(dotfiles, agentsSkills, linkType);
    expect((await runCli(fixture, ["install-skill", "--provider", "agents"])).code).toBe(0);
    expect((await runCli(fixture, ["uninstall-skill", "--provider", "agents"])).code).toBe(0);
    expect((await fs.lstat(agentsSkills)).isSymbolicLink()).toBe(true);
    await expect(fs.access(path.join(agentsSkills, "notes", "SKILL.md"))).resolves.toBeUndefined();
  }, 30_000);
});
