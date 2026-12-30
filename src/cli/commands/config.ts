import fs from "node:fs/promises";
import { text } from "node:stream/consumers";
import {
  configChecks,
  mergePatch,
  validateConfig,
  type ConfigSnapshot,
  type ConfigStore,
  type LocatedIssue,
  type WriteResult,
} from "../../server/app/cliSupport.ts";
import { configJsonSchema } from "../../shared/config.ts";
import type { Command } from "../args.ts";
import { diff, getAt, setAt, type Change, type ConfigDoc } from "../jsonPointer.ts";
import {
  BlockedError,
  EXIT,
  print,
  printJson,
  isSecretPointer,
  redact,
  UsageError,
  type ExitCode,
} from "../output.ts";

type ConfigCommand = Extract<Command, { name: "config" }>;

/** What the commands read and check against. */
export interface ConfigContext {
  store: ConfigStore;
  /** The mapped home folder, which `~/` paths resolve against. */
  home: string;
  dataDir: string;
}

class NotJsonError extends Error {}

async function readSource(source: string): Promise<string> {
  if (source === "-") return text(process.stdin);
  if (source.startsWith("@")) return fs.readFile(source.slice(1), "utf8");
  return source;
}

function parseJson(raw: string, what: string): unknown {
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw new UsageError(`${what} is not valid JSON.`);
  }
}

/** The file as the store sees it, plus its parsed document; null when it is not JSON. */
async function current(store: ConfigStore): Promise<{ snap: ConfigSnapshot; doc: unknown }> {
  await store.load();
  const snap = store.snapshot();
  // What the app writes first, so a change to defaults is a complete file.
  if (snap.status === "missing")
    return { snap, doc: { $schema: "./config.schema.json", version: 1 } };
  try {
    return {
      snap,
      doc: JSON.parse((await fs.readFile(store.file, "utf8")).replace(/^\uFEFF/, "")),
    };
  } catch {
    return { snap, doc: null };
  }
}

function redactChange(change: Change): unknown {
  if (!isSecretPointer(change.pointer)) return redact(change);
  const hide = (value: unknown) => (value === undefined ? undefined : "[redacted]");
  return { pointer: change.pointer, before: hide(change.before), after: hide(change.after) };
}

function show(value: unknown, json: boolean): void {
  if (json || typeof value !== "string") printJson(value);
  else print(value);
}

function printIssues(issues: readonly Pick<LocatedIssue, "pointer" | "message">[]): void {
  print(issues.map((issue) => `${issue.pointer || "/"}: ${issue.message}`).join("\n"));
}

/** A refused write: blocked (exit 3) when someone else must act, a failed check otherwise. */
function refused(result: Extract<WriteResult, { ok: false }>, changes: unknown[]): ExitCode {
  if (result.status === 412) throw new BlockedError("CONFIG_CONFLICT", result.error);
  if (result.status === 409) throw new BlockedError("CONFIG_BLOCKED", result.error);
  printJson({
    applied: false,
    error: result.error,
    ...(result.field ? { field: result.field } : {}),
    ...(result.issues ? { issues: result.issues } : {}),
    changes,
  });
  return EXIT.failed;
}

function notJson(snap: ConfigSnapshot): NotJsonError {
  return new NotJsonError(`${snap.file}: ${snap.issues[0]?.message ?? "Not valid JSON"}.`);
}

export async function runConfig(command: ConfigCommand, ctx: ConfigContext): Promise<ExitCode> {
  const { action, args, common } = command;
  const { store } = ctx;
  try {
    switch (action) {
      case "path":
        if (common.json) printJson({ file: store.file, managed: store.managed });
        else print(store.managed ? `${store.file} (managed, read-only)` : store.file);
        return EXIT.ok;
      case "schema":
        printJson(configJsonSchema());
        return EXIT.ok;
      case "show": {
        const { snap, doc } = await current(store);
        printJson({
          file: store.file,
          managed: store.managed,
          status: snap.status,
          etag: snap.etag,
          issues: snap.issues,
          canRevert: store.canRevert,
          config: doc === null ? null : redact(doc),
        });
        return EXIT.ok;
      }
      case "get": {
        const { snap, doc } = await current(store);
        if (doc === null) throw notJson(snap);
        const value = getAt(doc, args[0] ?? "");
        if (value === undefined) {
          if (common.json) printJson(null);
          return EXIT.failed;
        }
        show(isSecretPointer(args[0] ?? "") ? "[redacted]" : redact(value), common.json);
        return EXIT.ok;
      }
      case "validate": {
        let candidate: unknown;
        if (args[0] === undefined) {
          const { snap, doc } = await current(store);
          if (doc === null) throw notJson(snap);
          candidate = doc;
        } else {
          const raw = await readSource(args[0] === "-" ? "-" : `@${args[0]}`);
          try {
            candidate = JSON.parse(raw.replace(/^\uFEFF/, ""));
          } catch {
            throw new NotJsonError(`${args[0]} is not valid JSON.`);
          }
        }
        const issues = validateConfig(candidate);
        if (common.json) printJson({ valid: issues.length === 0, issues });
        else if (issues.length === 0) print("ok");
        else printIssues(issues);
        return issues.length === 0 ? EXIT.ok : EXIT.failed;
      }
      case "set": {
        if (store.managed) {
          throw new BlockedError(
            "CONFIG_MANAGED",
            `${store.file} is managed by SKILL_ATLAS_CONFIG and read-only.`,
          );
        }
        const { snap, doc } = await current(store);
        if (doc === null) throw notJson(snap);
        const base = doc as ConfigDoc;
        let next: unknown;
        if (args.length === 2) {
          next = setAt(
            base,
            args[0] ?? "",
            parseJson(await readSource(args[1] ?? ""), "The value"),
          );
        } else {
          const patch = parseJson(await readSource(args[0] ?? ""), "The merge patch");
          if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
            throw new UsageError("A merge patch for the config must be a JSON object.");
          }
          next = mergePatch(base, patch);
        }
        const changes = diff(base, next).map(redactChange);
        const issues = validateConfig(next);
        if (issues.length > 0) {
          printJson({ applied: false, issues, changes });
          return EXIT.failed;
        }
        const result = await store.update(
          () => next,
          command.ifMatch ?? snap.etag,
          configChecks({ home: ctx.home, dataDir: ctx.dataDir }),
          { dryRun: command.dryRun, allowInvalid: true },
        );
        if (!result.ok) return refused(result, changes);
        if (command.dryRun) {
          printJson({ applied: false, dryRun: true, etag: snap.etag, changes });
        } else {
          printJson({ applied: result.changed, etag: result.etag, changes });
        }
        return EXIT.ok;
      }
      case "revert": {
        await store.load();
        const result = await store.revert(command.ifMatch ?? store.snapshot().etag);
        if (!result.ok) {
          if (result.status === 412) throw new BlockedError("CONFIG_CONFLICT", result.error);
          if (result.status === 409 && store.managed) {
            throw new BlockedError("CONFIG_MANAGED", result.error);
          }
          if (common.json) printJson({ reverted: false, error: result.error });
          else print(result.error);
          return EXIT.failed;
        }
        if (common.json) printJson({ reverted: true, etag: result.etag });
        else print(`Reverted ${store.file}`);
        return EXIT.ok;
      }
    }
  } catch (error) {
    if (error instanceof NotJsonError) {
      if (common.json) {
        printJson({
          valid: false,
          issues: [{ pointer: "", code: "invalid_json", message: error.message }],
        });
      } else print(error.message);
      return EXIT.failed;
    }
    throw error;
  }
}
