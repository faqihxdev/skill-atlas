import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import type { ConfigIssue } from "../../../shared/atlas.ts";
import { configSchema, EMPTY_CONFIG, type AtlasConfig } from "../../../shared/config.ts";
import { LockBusyError, withFileLock } from "../../shared/lock.ts";
import { isMissing, reportError } from "../../shared/log.ts";

export type ConfigStatus = "missing" | "ok" | "invalid" | "unsupported";

export interface ConfigSnapshot {
  status: ConfigStatus;
  /** The config in effect: the file's when it is valid, else the last good one. */
  config: AtlasConfig;
  /** True when status is invalid/unsupported and no earlier valid config was loaded in this session. */
  usingDefaults: boolean;
  /** Identifies the file's text; `missing` before the first save. */
  etag: string;
  issues: ConfigIssue[];
  /** The file lives outside the data folder, so the app never writes it. */
  managed: boolean;
  file: string;
}

export interface WriteRefusal {
  ok: false;
  status: 400 | 403 | 409 | 412 | 428;
  error: string;
  issues?: ConfigIssue[];
  field?: string;
}

export type WriteResult =
  | { ok: true; config: AtlasConfig; etag: string; changed: boolean }
  | WriteRefusal;

export type ResetResult = { ok: true; damagedCopy: string } | WriteRefusal;

const MISSING_ETAG = "missing";
const HISTORY = 20;
const RENAME_RETRIES = [50, 100, 200];
const NEEDS_ETAG: WriteRefusal = {
  ok: false,
  status: 428,
  error: "Send the config's etag in If-Match",
};
const CHANGED: WriteRefusal = {
  ok: false,
  status: 412,
  error: "config.json changed. Reload and try again.",
};
const BUSY: WriteRefusal = {
  ok: false,
  status: 409,
  error: "Another Skill Atlas process is changing config.json. Try again.",
};

/** Sees the whole next config and returns a problem, such as a path that does not exist, or null. */
export type ConfigCheck = (next: AtlasConfig, previous: AtlasConfig) => Promise<WriteResult | null>;

/** Stable JSON string with sorted object keys, so semantic no-ops keep hand-formatted files intact. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function etagOf(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/** Writes through a temporary file so a reader never sees half a file. */
async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, text, "utf8");
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(temp, file);
      return;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      const wait = RENAME_RETRIES[attempt];
      // An editor or a virus scanner can hold the file for a moment on Windows.
      if (wait === undefined || !["EPERM", "EBUSY", "EACCES"].includes(code)) {
        await fs.rm(temp, { force: true });
        throw error;
      }
      await setTimeout(wait);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Line and column of a JSON syntax error. The parser's message can quote the file, so only its numbers are kept. */
function syntaxIssue(text: string, error: unknown): ConfigIssue {
  const message = error instanceof Error ? error.message : "";
  const lineColumn = /line (\d+) column (\d+)/.exec(message);
  let where = "";
  if (lineColumn) where = ` at line ${lineColumn[1]}, column ${lineColumn[2]}`;
  else {
    const position = /position (\d+)/.exec(message);
    if (position) {
      const before = text.slice(0, Number(position[1]));
      const line = before.split("\n").length;
      where = ` at line ${line}, column ${before.length - before.lastIndexOf("\n")}`;
    }
  }
  return { path: "", code: "invalid_json", message: `Not valid JSON${where}` };
}

/** A config issue that also names its place as an RFC 6901 JSON Pointer, for the CLI. */
export interface LocatedIssue extends ConfigIssue {
  pointer: string;
}

interface SchemaError {
  issues: readonly {
    path: readonly PropertyKey[];
    code: string;
    message: string;
    keys?: readonly string[];
  }[];
}

/** Zod 4 messages never echo the input value; `unrecognized_keys` lists names only. */
function locatedIssues(error: SchemaError): LocatedIssue[] {
  return error.issues.map((issue) => {
    const keys = issue.path.map(String);
    return {
      path: keys.join("."),
      pointer: keys.map((key) => `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`).join(""),
      code: issue.code,
      message:
        issue.code === "unrecognized_keys" && issue.keys
          ? `Unknown field ${issue.keys.map((key) => `"${key}"`).join(", ")}`
          : issue.message,
    };
  });
}

function issuesOf(error: SchemaError): ConfigIssue[] {
  return locatedIssues(error).map(({ pointer: _pointer, ...issue }) => issue);
}

function isNewerVersion(raw: unknown): boolean {
  return isRecord(raw) && typeof raw["version"] === "number" && raw["version"] > 1;
}

/** Checks a whole config document against the schema, the way the server reads config.json. */
export function validateConfig(raw: unknown): LocatedIssue[] {
  if (isNewerVersion(raw)) {
    return [
      {
        path: "version",
        pointer: "/version",
        code: "unsupported",
        message: "Made by a newer Skill Atlas; this one only reads it",
      },
    ];
  }
  const parsed = configSchema.safeParse(raw);
  return parsed.success ? [] : locatedIssues(parsed.error);
}

/** Text the owner may get back with an undo: a config this version accepts, or no file at all. */
function isRestorable(text: string | null): boolean {
  if (text === null) return true;
  try {
    return configSchema.safeParse(JSON.parse(text.replace(/^\uFEFF/, ""))).success;
  } catch {
    return false;
  }
}

/** RFC 7386: objects merge, arrays and scalars replace, null deletes. */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isRecord(patch)) return patch;
  const out: Record<string, unknown> = isRecord(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(out[key], value);
  }
  return out;
}

const PATCHABLE: Record<string, true | Record<string, true | Record<string, true>>> = {
  roots: {
    hub: true,
    skills: true,
    tools: true,
    notes: true,
    registry: true,
    syncList: true,
    providerSkills: true,
  },
  workspaces: true,
  groups: true,
  audit: true,
  preferences: true,
  chat: { backend: true, model: true },
  providers: {},
};

/**
 * The first field a patch touches that only the file may set. Fields that name an executable or a
 * provider's config folder stay out of reach of any page, so a script on the page cannot use them.
 */
export function fileOnlyField(patch: unknown): string | null {
  if (!isRecord(patch)) return "";
  for (const [key, value] of Object.entries(patch)) {
    const allowed = PATCHABLE[key];
    if (allowed === undefined) return key;
    if (allowed === true) continue;
    if (key === "providers") {
      if (value === null) return key;
      if (!isRecord(value)) continue;
      for (const [id, override] of Object.entries(value)) {
        if (override === null || !isRecord(override)) continue;
        for (const field of Object.keys(override)) {
          if (field !== "enabled" && field !== "core") return `providers.${id}.${field}`;
        }
      }
      continue;
    }
    if (!isRecord(value)) continue;
    for (const field of Object.keys(value)) {
      if (!allowed[field]) return `${key}.${field}`;
    }
  }
  return null;
}

/**
 * config.json, kept in the app's own data folder. A hand-edited file that does not validate is
 * never moved or overwritten on its own: the last good config stays in effect until it is fixed
 * or the owner asks to set it aside.
 */
export class ConfigStore {
  readonly file: string;
  readonly managed: boolean;
  private status: ConfigStatus = "missing";
  private config: AtlasConfig = EMPTY_CONFIG;
  private etag = MISSING_ETAG;
  private issues: ConfigIssue[] = [];
  private text: string | null = null;
  private loaded = false;
  private hasWorkingConfig = false;
  /** A write found an edit made outside this store, which `load` has yet to tell its caller about. */
  private unreported = false;
  /** Earlier texts of config.json, kept beside it so the server and the CLI undo the same changes. */
  private readonly historyFile: string;
  /** Held around every write, so the server and the CLI never write at the same time. */
  private readonly lockFile: string;
  private historyLength = 0;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(file: string, managed: boolean) {
    this.file = file;
    this.managed = managed;
    this.historyFile = path.join(path.dirname(file), "config.history.json");
    this.lockFile = path.join(path.dirname(file), "config.lock");
  }

  snapshot(): ConfigSnapshot {
    return {
      status: this.status,
      config: this.config,
      usingDefaults:
        !this.hasWorkingConfig && (this.status === "invalid" || this.status === "unsupported"),
      etag: this.etag,
      issues: this.issues,
      managed: this.managed,
      file: this.file,
    };
  }

  get current(): AtlasConfig {
    return this.config;
  }

  get canRevert(): boolean {
    return this.historyLength > 0;
  }

  private async readHistory(): Promise<(string | null)[]> {
    if (this.managed) return [];
    let text: string;
    try {
      text = await fs.readFile(this.historyFile, "utf8");
    } catch (error) {
      if (!isMissing(error)) reportError("read-config-history", error, { file: this.historyFile });
      return [];
    }
    try {
      const raw: unknown = JSON.parse(text);
      const entries = isRecord(raw) && Array.isArray(raw["entries"]) ? raw["entries"] : [];
      return entries
        .filter((entry): entry is string | null => entry === null || typeof entry === "string")
        .filter(isRestorable)
        .slice(-HISTORY);
    } catch {
      // The parser's message can quote the file, so only the fact is logged.
      reportError("read-config-history", "config.history.json is not valid JSON", {
        file: this.historyFile,
      });
      return [];
    }
  }

  private async writeHistory(entries: readonly (string | null)[]): Promise<void> {
    const kept = entries.slice(-HISTORY);
    if (kept.length === 0) await fs.rm(this.historyFile, { force: true });
    else await writeAtomic(this.historyFile, `${JSON.stringify({ version: 1, entries: kept })}\n`);
    this.historyLength = kept.length;
  }

  private async readText(): Promise<string | null> {
    try {
      return await fs.readFile(this.file, "utf8");
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  private apply(text: string | null): void {
    this.text = text;
    if (text === null) {
      this.status = "missing";
      this.config = EMPTY_CONFIG;
      this.hasWorkingConfig = false;
      this.etag = MISSING_ETAG;
      this.issues = [];
      return;
    }
    this.etag = etagOf(text);
    let raw: unknown;
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch (error) {
      this.status = "invalid";
      this.issues = [syntaxIssue(text, error)];
      return;
    }
    if (isNewerVersion(raw)) {
      this.status = "unsupported";
      this.issues = [
        {
          path: "version",
          code: "unsupported",
          message: "Made by a newer Skill Atlas; this one only reads it",
        },
      ];
      return;
    }
    const parsed = configSchema.safeParse(raw);
    if (!parsed.success) {
      this.status = "invalid";
      this.issues = issuesOf(parsed.error);
      return;
    }
    this.status = "ok";
    this.config = parsed.data;
    this.hasWorkingConfig = true;
    this.issues = [];
  }

  /**
   * Reads the file again. Returns true when it holds something this store neither wrote nor
   * reported before, even if a refused write was the first to see it.
   */
  load(): Promise<boolean> {
    return this.serialize(async () => {
      await this.reload();
      const changed = this.unreported;
      this.unreported = false;
      return changed;
    });
  }

  private async reload(): Promise<void> {
    this.historyLength = (await this.readHistory()).length;
    let text: string | null;
    try {
      text = await this.readText();
    } catch (error) {
      reportError("read-config", error, { file: this.file });
      return;
    }
    if (this.loaded && text === this.text) return;
    this.loaded = true;
    this.unreported = true;
    this.apply(text);
    if (this.status === "invalid") {
      reportError("read-config", "config.json is not valid", { file: this.file });
    }
  }

  private serialize<T>(op: () => Promise<T>): Promise<T> {
    const run = this.writing.catch(() => undefined).then(op);
    this.writing = run;
    return run;
  }

  /**
   * Runs a write with the lock held and the file freshly read. `ready` answers a refusal when the
   * lock was lost, or the file edited, while the write was being checked. A preview writes nothing,
   * so it takes no lock.
   */
  private locked<T>(
    op: (ready: () => Promise<WriteRefusal | null>) => Promise<T>,
    preview = false,
  ): Promise<T | WriteRefusal> {
    if (this.managed) {
      return Promise.resolve({
        ok: false,
        status: 409,
        error: "config.json is managed outside Skill Atlas",
      });
    }
    return this.serialize(async () => {
      if (preview) {
        await this.reload();
        return op(async () => null);
      }
      try {
        return await withFileLock(this.lockFile, async (held) => {
          await this.reload();
          return op(async () => {
            if (!(await held())) return BUSY;
            return (await this.readText()) === this.text ? null : CHANGED;
          });
        });
      } catch (error) {
        if (error instanceof LockBusyError) return BUSY;
        throw error;
      }
    });
  }

  /** Saves the text with the undo entries that go with it. */
  private async commit(text: string | null, history: readonly (string | null)[]): Promise<void> {
    if (text === null) await fs.rm(this.file, { force: true });
    else await writeAtomic(this.file, text);
    this.apply(text);
    await this.writeHistory(history);
  }

  private refuseWrite(allowInvalid = false): WriteRefusal | null {
    const repairable =
      allowInvalid && this.status === "invalid" && this.issues[0]?.code !== "invalid_json";
    if ((this.status === "invalid" && !repairable) || this.status === "unsupported") {
      return {
        ok: false,
        status: 409,
        error: "Fix config.json, or set it aside, before changing settings here",
        issues: this.issues,
      };
    }
    return null;
  }

  /**
   * Applies a JSON Merge Patch. `check` sees the whole next config and returns a problem, such as a
   * path that does not exist, or null.
   */
  patch(
    body: unknown,
    ifMatch: string | null,
    check: ConfigCheck,
    options: { allowFileOnly?: boolean } = {},
  ): Promise<WriteResult> {
    if (!options.allowFileOnly) {
      const field = fileOnlyField(body);
      if (field !== null) {
        return Promise.resolve({
          ok: false,
          status: 403,
          error: "That setting can only be changed in config.json",
          field,
        });
      }
    }
    return this.update((base) => mergePatch(base, body), ifMatch, check);
  }

  /**
   * Writes the document `build` makes from the file's current one, after the same etag, schema and
   * `check` tests as a patch, and records the old text so `revert` can put it back. `build` may
   * set a value to null, which a merge patch cannot.
   */
  update(
    build: (current: Record<string, unknown>) => unknown,
    ifMatch: string | null,
    check: ConfigCheck,
    /**
     * `allowInvalid`: a file that is valid JSON but fails the schema may be changed, so a command
     * run by the owner can repair it. The result must still pass the schema.
     */
    options: { dryRun?: boolean; allowInvalid?: boolean } = {},
  ): Promise<WriteResult> {
    return this.locked(async (ready): Promise<WriteResult> => {
      if (ifMatch === null) return NEEDS_ETAG;
      if (ifMatch !== this.etag) return CHANGED;
      const refused = this.refuseWrite(options.allowInvalid);
      if (refused) return refused;
      const previous = this.text;
      const base: Record<string, unknown> =
        previous === null
          ? { $schema: "./config.schema.json", version: 1 }
          : (JSON.parse(previous.replace(/^\uFEFF/, "")) as Record<string, unknown>);
      const next = build(structuredClone(base));
      const parsed = configSchema.safeParse(next);
      if (!parsed.success) {
        return {
          ok: false,
          status: 400,
          error: "Invalid settings",
          issues: issuesOf(parsed.error),
        };
      }
      const problem = await check(parsed.data, this.config);
      if (problem) return problem;
      const text = `${JSON.stringify(next, null, 2)}\n`;
      if (
        previous === text ||
        (this.status === "ok" && canonicalJson(base) === canonicalJson(next))
      ) {
        return { ok: true, config: this.config, etag: this.etag, changed: false };
      }
      if (options.dryRun) {
        return { ok: true, config: parsed.data, etag: this.etag, changed: true };
      }
      // A file that failed the schema can hold anything, a key included, so no copy of it is kept.
      // Undoing past it would drop what was written by hand, so the older entries go too.
      const repair = this.status === "invalid";
      const history = repair ? [] : [...(await this.readHistory()), previous];
      const late = await ready();
      if (late) return late;
      if (repair) await this.writeHistory([]);
      await this.commit(text, history);
      return { ok: true, config: this.config, etag: this.etag, changed: true };
    }, options.dryRun);
  }

  /**
   * Puts back the text from before the last change made by this app or its CLI. A file the owner
   * broke by hand is theirs to fix, so it is left alone.
   */
  revert(ifMatch: string | null): Promise<WriteResult> {
    return this.locked(async (ready): Promise<WriteResult> => {
      if (ifMatch === null) return NEEDS_ETAG;
      if (this.status === "invalid" || this.status === "unsupported") {
        return {
          ok: false,
          status: 409,
          error: "config.json is not valid; fix it or reset to defaults",
          issues: this.issues,
        };
      }
      if (ifMatch !== this.etag) return CHANGED;
      const history = await this.readHistory();
      const previous = history.pop();
      if (previous === undefined) {
        return { ok: false, status: 409, error: "There is no change to undo" };
      }
      const late = await ready();
      if (late) return late;
      await this.commit(previous, history);
      return { ok: true, config: this.config, etag: this.etag, changed: true };
    });
  }

  /** Moves a broken file aside, the only way the app ever moves it, and starts from defaults. */
  reset(ifMatch: string | null): Promise<ResetResult> {
    return this.locked(async (ready): Promise<ResetResult> => {
      if (ifMatch === null) return NEEDS_ETAG;
      if (ifMatch !== this.etag) return CHANGED;
      if (this.status !== "invalid" && this.status !== "unsupported") {
        return { ok: false, status: 409, error: "config.json is not broken" };
      }
      const late = await ready();
      if (late) return late;
      const folder = path.join(
        path.dirname(this.file),
        `damaged-${new Date().toISOString().replace(/\D/g, "")}`,
      );
      await fs.mkdir(folder, { recursive: true });
      await fs.rename(this.file, path.join(folder, path.basename(this.file)));
      this.apply(null);
      await this.writeHistory([]);
      return { ok: true, damagedCopy: folder };
    });
  }
}
