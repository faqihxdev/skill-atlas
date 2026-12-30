import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigStore,
  fileOnlyField,
  mergePatch,
  validateConfig,
} from "../src/server/features/config/store.ts";
import { LockBusyError, withFileLock } from "../src/server/shared/lock.ts";
import { configJsonSchema, configSchema } from "../src/shared/config.ts";

const ok = async () => null;
const dirs: string[] = [];

async function tempStore(text?: string, managed = false) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skill-atlas-config-"));
  dirs.push(dir);
  const file = path.join(dir, "config.json");
  if (text !== undefined) await fs.writeFile(file, text, "utf8");
  const store = new ConfigStore(file, managed);
  await store.load();
  return { dir, file, store };
}

const lockOf = (pid: number, at = Date.now()) => JSON.stringify({ pid, at, token: "another" });

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe("config schema", () => {
  it("accepts a full config and refuses unknown fields by name", () => {
    expect(
      configSchema.safeParse({
        version: 1,
        roots: { hub: "~/.agents", skills: ["~/more-skills"], providerSkills: "include" },
        workspaces: [{ id: "app", path: "~/code/app" }],
        providers: { gemini: { enabled: "off" } },
        groups: { "ui-*": "Design / UI", alpha: "Coding" },
        audit: { disabledRules: ["mac-sync-mismatch"], thresholds: { skillLines: 800 } },
        chat: { model: "sonnet" },
        preferences: { defaultWorkspace: "app" },
      }).success,
    ).toBe(true);
    const unknown = configSchema.safeParse({ version: 1, rootz: {} });
    expect(unknown.success).toBe(false);
    expect(JSON.stringify(unknown.error?.issues)).toContain("rootz");
  });

  it("refuses reserved and duplicate workspace IDs, and other versions", () => {
    const ws = (id: string) => ({ id, path: "~/code/x" });
    expect(configSchema.safeParse({ version: 1, workspaces: [ws("global")] }).success).toBe(false);
    expect(configSchema.safeParse({ version: 1, workspaces: [ws("claude")] }).success).toBe(false);
    expect(configSchema.safeParse({ version: 1, workspaces: [ws("root-1")] }).success).toBe(false);
    expect(configSchema.safeParse({ version: 1, workspaces: [ws("a"), ws("a")] }).success).toBe(
      false,
    );
    expect(configSchema.safeParse({ version: 2 }).success).toBe(false);
    expect(
      configSchema.safeParse({ version: 1, roots: { skills: ["relative/dir"] } }).success,
    ).toBe(false);
  });

  it("matches the committed JSON Schema", async () => {
    const committed: unknown = JSON.parse(
      await fs.readFile(path.join(import.meta.dirname, "../schema/config.schema.json"), "utf8"),
    );
    expect(committed).toEqual(configJsonSchema());
    expect(JSON.stringify(committed)).toContain('"additionalProperties":false');
  });
});

describe("merge patch", () => {
  it("merges objects, replaces arrays and deletes on null", () => {
    expect(
      mergePatch(
        { a: { b: 1, c: 2 }, list: [1, 2], gone: true },
        { a: { c: 3 }, list: [3], gone: null },
      ),
    ).toEqual({ a: { b: 1, c: 3 }, list: [3] });
  });

  it("keeps executables and provider folders out of a general patch", () => {
    expect(fileOnlyField({ chat: { cliPaths: { claude: "/bin/sh" } } })).toBe("chat.cliPaths");
    expect(fileOnlyField({ providers: { claude: { home: "/tmp" } } })).toBe(
      "providers.claude.home",
    );
    expect(fileOnlyField({ version: 2 })).toBe("version");
    expect(fileOnlyField({ providers: { claude: { enabled: "off", core: true } } })).toBeNull();
    expect(fileOnlyField({ roots: { skills: ["~/x"] }, chat: { model: "opus" } })).toBeNull();
  });
});

describe("ConfigStore", () => {
  it("needs the current etag for every write", async () => {
    const { store, file } = await tempStore();
    expect(store.snapshot().status).toBe("missing");
    expect(await store.patch({ chat: { model: "opus" } }, null, ok)).toMatchObject({ status: 428 });
    expect(await store.patch({ chat: { model: "opus" } }, "stale", ok)).toMatchObject({
      status: 412,
    });
    const first = await store.patch({ chat: { model: "opus" } }, store.snapshot().etag, ok);
    expect(first).toMatchObject({ ok: true, changed: true });
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      $schema: "./config.schema.json",
      version: 1,
      chat: { model: "opus" },
    });
    expect(await store.patch({ chat: { model: "haiku" } }, "missing", ok)).toMatchObject({
      status: 412,
    });
  });

  it("refuses file-only fields and invalid values", async () => {
    const { store } = await tempStore();
    const etag = store.snapshot().etag;
    expect(
      await store.patch({ chat: { cliPaths: { claude: "C:/evil.exe" } } }, etag, ok),
    ).toMatchObject({ status: 403, field: "chat.cliPaths" });
    expect(await store.patch({ audit: { thresholds: { skillLines: 1 } } }, etag, ok)).toMatchObject(
      { status: 400 },
    );
  });

  it("keeps the last good config while the file is broken, and quotes none of it", async () => {
    const { store, file, dir } = await tempStore('{ "version": 1, "chat": { "model": "opus" } }');
    expect(store.current.chat?.model).toBe("opus");
    await fs.writeFile(file, '{ "version": 1, "chat": { "model": "SECRET-TOKEN-1" ', "utf8");
    expect(await store.load()).toBe(true);
    const broken = store.snapshot();
    expect(broken.status).toBe("invalid");
    expect(broken.config.chat?.model).toBe("opus");
    expect(JSON.stringify(broken.issues)).not.toContain("SECRET-TOKEN-1");
    expect(broken.issues[0]?.message).toMatch(/^Not valid JSON/);
    expect(await store.patch({ chat: { model: "haiku" } }, broken.etag, ok)).toMatchObject({
      status: 409,
    });

    expect(await store.reset(null)).toMatchObject({ status: 428 });
    expect(await store.reset("stale")).toMatchObject({ status: 412 });
    const reset = await store.reset(broken.etag);
    expect(reset.ok).toBe(true);
    expect(store.snapshot().status).toBe("missing");
    const moved = await fs.readdir(dir);
    expect(moved.some((name) => name.startsWith("damaged-"))).toBe(true);
    expect(
      await fs.readFile(path.join(reset.ok ? reset.damagedCopy : "", "config.json"), "utf8"),
    ).toContain("SECRET-TOKEN-1");
  });

  it("reports unknown fields by name and a newer version as unsupported", async () => {
    const unknown = await tempStore('{ "version": 1, "colour": "blue" }');
    expect(unknown.store.snapshot().status).toBe("invalid");
    expect(unknown.store.snapshot().issues[0]?.message).toContain('"colour"');
    const newer = await tempStore('{ "version": 7 }');
    expect(newer.store.snapshot().status).toBe("unsupported");
  });

  it("undoes each change in turn", async () => {
    const { store, file } = await tempStore('{ "version": 1 }\n');
    await store.patch({ chat: { model: "opus" } }, store.snapshot().etag, ok);
    await store.patch({ chat: { model: "haiku" } }, store.snapshot().etag, ok);
    expect(store.canRevert).toBe(true);
    await store.revert(store.snapshot().etag);
    expect(store.current.chat?.model).toBe("opus");
    await store.revert(store.snapshot().etag);
    expect(await fs.readFile(file, "utf8")).toBe('{ "version": 1 }\n');
    expect(await store.revert(store.snapshot().etag)).toMatchObject({ status: 409 });
  });

  it("undoes only the change whose etag it is given", async () => {
    const { store, file } = await tempStore('{ "version": 1 }\n');
    await store.patch({ chat: { model: "opus" } }, store.snapshot().etag, ok);
    const mine = store.snapshot().etag;
    await store.patch({ groups: { alpha: "Coding" } }, mine, ok);
    const text = await fs.readFile(file, "utf8");
    expect(await store.revert(null)).toMatchObject({ status: 428 });
    expect(await store.revert(mine)).toMatchObject({ status: 412 });
    expect(await fs.readFile(file, "utf8")).toBe(text);
  });

  it("leaves a config broken by hand alone when asked to undo", async () => {
    const { store, file } = await tempStore('{ "version": 1 }\n');
    await store.patch({ chat: { model: "opus" } }, store.snapshot().etag, ok);
    for (const broken of ['{ "version": 1, "chat": ', '{ "version": 7 }', '{ "colour": "blue" }']) {
      await fs.writeFile(file, broken, "utf8");
      for (const etag of [store.snapshot().etag, "stale"]) {
        expect(await store.revert(etag)).toMatchObject({
          ok: false,
          status: 409,
          error: "config.json is not valid; fix it or reset to defaults",
        });
      }
      expect(await fs.readFile(file, "utf8")).toBe(broken);
    }
  });

  it("lets one of two racing stores write, and refuses the other", async () => {
    const { store, file, dir } = await tempStore('{ "version": 1 }\n');
    const other = new ConfigStore(file, false);
    await other.load();
    const { etag } = store.snapshot();
    const results = await Promise.all([
      store.patch({ chat: { model: "opus" } }, etag, ok),
      other.patch({ groups: { alpha: "Coding" } }, etag, ok),
    ]);
    expect(results.map((result) => (result.ok ? 200 : result.status)).toSorted()).toEqual([
      200, 412,
    ]);
    const history: unknown = JSON.parse(
      await fs.readFile(path.join(dir, "config.history.json"), "utf8"),
    );
    expect(history).toEqual({ version: 1, entries: ['{ "version": 1 }\n'] });
    expect(await fs.readdir(dir)).not.toContain("config.lock");
  });

  it("keeps every change when many stores write and retry", async () => {
    const { file, dir } = await tempStore('{ "version": 1 }\n');
    const names = Array.from({ length: 8 }, (_, at) => `group-${at}`);
    await Promise.all(
      names.map(async (name) => {
        const store = new ConfigStore(file, false);
        for (;;) {
          await store.load();
          const { etag } = store.snapshot();
          const result = await store.patch({ groups: { [name]: "Coding" } }, etag, ok);
          if (result.ok) return;
          expect(result.status).toBe(412);
        }
      }),
    );
    const saved = JSON.parse(await fs.readFile(file, "utf8")) as { groups: object };
    expect(Object.keys(saved.groups).toSorted()).toEqual(names);
    const history = JSON.parse(
      await fs.readFile(path.join(dir, "config.history.json"), "utf8"),
    ) as {
      entries: unknown[];
    };
    expect(history.entries).toHaveLength(names.length);
    expect(history.entries.every((entry) => typeof entry === "string")).toBe(true);
  }, 30_000);

  it("waits for a live writer's lock and clears one whose process is gone", async () => {
    const { store, file, dir } = await tempStore('{ "version": 1 }\n');
    const lock = path.join(dir, "config.lock");
    await fs.writeFile(lock, lockOf(2 ** 22 + 7), "utf8");
    expect(await store.patch({ chat: { model: "opus" } }, store.snapshot().etag, ok)).toMatchObject(
      { ok: true },
    );
    const alive = lockOf(process.pid);
    await fs.writeFile(lock, alive, "utf8");
    await expect(withFileLock(lock, async () => "ran", 100)).rejects.toThrow(LockBusyError);
    expect(await fs.readFile(lock, "utf8")).toBe(alive);
    await fs.rm(lock);
    expect(await fs.readFile(file, "utf8")).toContain("opus");
  });

  it("never takes the lock of a live process, however old it is", async () => {
    const { dir } = await tempStore();
    const lock = path.join(dir, "config.lock");
    const old = new Date(Date.now() - 60_000);
    const text = lockOf(process.pid, old.getTime());
    await fs.writeFile(lock, text, "utf8");
    await fs.utimes(lock, old, old);
    await expect(withFileLock(lock, async () => "ran", 200)).rejects.toThrow(LockBusyError);
    expect(await fs.readFile(lock, "utf8")).toBe(text);
  });

  it("clears an unreadable lock only once its writer has had time to finish it", async () => {
    const { dir } = await tempStore();
    const lock = path.join(dir, "config.lock");
    for (const text of ["", "{ half", '{ "pid": -1 }']) {
      await fs.writeFile(lock, text, "utf8");
      await expect(withFileLock(lock, async () => "ran", 100)).rejects.toThrow(LockBusyError);
      const old = new Date(Date.now() - 10_000);
      await fs.utimes(lock, old, old);
      expect(await withFileLock(lock, async () => "ran", 1000)).toBe("ran");
    }
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("releases only its own lock", async () => {
    const { dir } = await tempStore();
    const lock = path.join(dir, "config.lock");
    const other = lockOf(process.pid);
    await withFileLock(lock, async (held) => {
      expect(await held()).toBe(true);
      await fs.writeFile(lock, other, "utf8");
      expect(await held()).toBe(false);
    });
    expect(await fs.readFile(lock, "utf8")).toBe(other);
  });

  it("never writes a managed file", async () => {
    const { store } = await tempStore('{ "version": 1 }', true);
    expect(await store.patch({ chat: { model: "opus" } }, store.snapshot().etag, ok)).toMatchObject(
      {
        status: 409,
      },
    );
  });

  it("keeps its undo history beside the file, so another process can undo a change", async () => {
    const { store, file, dir } = await tempStore('{ "version": 1 }\n');
    await store.patch({ chat: { model: "opus" } }, store.snapshot().etag, ok);
    expect(await fs.readdir(dir)).toContain("config.history.json");
    const other = new ConfigStore(file, false);
    await other.load();
    expect(other.canRevert).toBe(true);
    expect(await other.revert(other.snapshot().etag)).toMatchObject({ ok: true });
    expect(await fs.readFile(file, "utf8")).toBe('{ "version": 1 }\n');
    expect(await fs.readdir(dir)).not.toContain("config.history.json");
    await store.load();
    expect(store.canRevert).toBe(false);
  });

  it("writes a whole next document, can preview it, and can turn the hub off", async () => {
    const { store, file } = await tempStore('{ "version": 1, "roots": { "hub": "~/.agents" } }\n');
    const build = (doc: Record<string, unknown>) => ({ ...doc, roots: { hub: null } });
    const preview = await store.update(build, store.snapshot().etag, ok, { dryRun: true });
    expect(preview).toMatchObject({ ok: true, changed: true, config: { roots: { hub: null } } });
    expect(await fs.readFile(file, "utf8")).toContain('"~/.agents"');
    expect(await store.update(build, store.snapshot().etag, ok)).toMatchObject({ ok: true });
    expect(store.current.roots?.hub).toBeNull();
  });

  it("lets only an explicit repair change a file that fails the schema", async () => {
    const { store } = await tempStore('{ "version": 1, "chat": { "model": "-bad" } }');
    expect(store.snapshot().status).toBe("invalid");
    const fix = (doc: Record<string, unknown>) => ({ ...doc, chat: { model: "opus" } });
    expect(await store.update(fix, store.snapshot().etag, ok)).toMatchObject({ status: 409 });
    expect(
      await store.update(fix, store.snapshot().etag, ok, { allowInvalid: true }),
    ).toMatchObject({ ok: true });
    expect(store.snapshot().status).toBe("ok");
    const { store: broken } = await tempStore("{ not json");
    expect(
      await broken.update(fix, broken.snapshot().etag, ok, { allowInvalid: true }),
    ).toMatchObject({ status: 409 });
  });

  it("keeps no copy of a file it repaired, and never puts an invalid one back", async () => {
    const rejected = '{ "version": 1, "apiKey": "SECRET-TOKEN-1", "chat": { "model": "opus" } }';
    const { store, file, dir } = await tempStore(rejected);
    const repair = ({ apiKey: _apiKey, ...rest }: Record<string, unknown>) => rest;
    expect(
      await store.update(repair, store.snapshot().etag, ok, { allowInvalid: true }),
    ).toMatchObject({ ok: true });
    const repaired = await fs.readFile(file, "utf8");
    for (const name of await fs.readdir(dir)) {
      expect(await fs.readFile(path.join(dir, name), "utf8")).not.toContain("SECRET-TOKEN-1");
    }
    expect(await store.revert(store.snapshot().etag)).toMatchObject({ status: 409 });

    // History an earlier version saved can still hold one.
    const history = path.join(dir, "config.history.json");
    await fs.writeFile(history, JSON.stringify({ version: 1, entries: [rejected] }), "utf8");
    await store.load();
    expect(store.canRevert).toBe(false);
    expect(await store.revert(store.snapshot().etag)).toMatchObject({ status: 409 });
    expect(await fs.readFile(file, "utf8")).toBe(repaired);
    await store.patch({ chat: { model: "haiku" } }, store.snapshot().etag, ok);
    expect(await fs.readFile(history, "utf8")).not.toContain("SECRET-TOKEN-1");
  });

  it("drops the undo history from before a repair, which would delete what was fixed", async () => {
    const { store, file, dir } = await tempStore();
    await store.patch({ chat: { model: "opus" } }, store.snapshot().etag, ok);
    expect(store.canRevert).toBe(true);
    const broken = { version: 1, groups: { alpha: "By hand" }, colour: "blue" };
    await fs.writeFile(file, JSON.stringify(broken), "utf8");
    await store.load();
    const repair = ({ colour: _colour, ...rest }: Record<string, unknown>) => rest;
    expect(
      await store.update(repair, store.snapshot().etag, ok, { allowInvalid: true }),
    ).toMatchObject({ ok: true, changed: true });
    expect(store.canRevert).toBe(false);
    expect(await fs.readdir(dir)).toEqual(["config.json"]);
    expect(await store.revert(store.snapshot().etag)).toMatchObject({
      status: 409,
      error: "There is no change to undo",
    });
    expect(store.current.groups).toEqual({ alpha: "By hand" });

    // A change after the repair can be undone, back to the repaired file.
    await store.patch({ chat: { model: "haiku" } }, store.snapshot().etag, ok);
    expect(await store.revert(store.snapshot().etag)).toMatchObject({ ok: true });
    expect(store.current).toEqual({ version: 1, groups: { alpha: "By hand" } });
  });

  it("names each schema issue by JSON Pointer without quoting the value", () => {
    expect(
      validateConfig({ version: 1, groups: { "a/b": "x" }, chat: { model: "SECRET value" } }),
    ).toEqual([
      expect.objectContaining({ pointer: "/groups/a~1b", path: "groups.a/b" }),
      expect.objectContaining({ pointer: "/chat/model", path: "chat.model" }),
    ]);
    expect(
      JSON.stringify(validateConfig({ version: 1, chat: { model: "SECRET value" } })),
    ).not.toContain("SECRET");
    expect(validateConfig({ version: 2 })).toMatchObject([{ code: "unsupported" }]);
    expect(
      validateConfig({
        version: 1,
        chat: { backend: "gemini", cliPaths: { opencode: "~/bin/opencode" } },
      }),
    ).toEqual([]);
  });

  it("ignores its own write but notices an edit by hand", async () => {
    const { store, file } = await tempStore('{ "version": 1 }');
    await store.patch({ chat: { model: "opus" } }, store.snapshot().etag, ok);
    expect(await store.load()).toBe(false);
    await fs.writeFile(file, '{ "version": 1, "chat": { "model": "haiku" } }', "utf8");
    expect(await store.load()).toBe(true);
    expect(store.current.chat?.model).toBe("haiku");
  });

  it("notices its own earlier text put back by hand", async () => {
    const { store, file } = await tempStore('{ "version": 1 }');
    await store.patch({ chat: { model: "opus" } }, store.snapshot().etag, ok);
    const saved = await fs.readFile(file, "utf8");
    await fs.writeFile(file, '{ "version": 1 }', "utf8");
    expect(await store.load()).toBe(true);
    await fs.writeFile(file, saved, "utf8");
    expect(await store.load()).toBe(true);
    expect(store.current.chat?.model).toBe("opus");
    expect(await store.load()).toBe(false);
  });

  it("treats semantically identical writes as unchanged even on hand-formatted JSON", async () => {
    const compact = '{"chat":{"backend":"codex"},"roots":{"skills":["~/work/skills"]},"version":1}';
    const { store, file } = await tempStore(compact);
    const { etag } = store.snapshot();
    const res = await store.patch(
      { roots: { skills: ["~/work/skills"] }, chat: { backend: "codex" } },
      etag,
      ok,
    );
    expect(res).toMatchObject({ ok: true, changed: false, etag });
    expect(store.canRevert).toBe(false);
    expect(await fs.readFile(file, "utf8")).toBe(compact);
  });

  it("still reports an edit by hand that a refused write saw first", async () => {
    const { store, file } = await tempStore('{ "version": 1 }');
    const { etag } = store.snapshot();
    await fs.writeFile(file, '{ "version": 1, "chat": { "model": "haiku" } }', "utf8");
    expect(await store.patch({ chat: { model: "opus" } }, etag, ok)).toMatchObject({ status: 412 });
    expect(await store.load()).toBe(true);
  });
});
